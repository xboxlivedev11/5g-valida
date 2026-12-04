'use strict';
// 5G Valida web collector: backup client for any device with a browser.
// Same protocol as the native apps (server/README.md): non-extractable ECDSA P-256 key (WebCrypto, kept in
// IndexedDB), signed batches, per-device seq, offline queue. No radio data (browsers can't read it).
//   every 5 s  : HTTPS probe to the server (latency / reachability)
//   every min  : 'active' record with p50/p95/loss of that minute + location + network type
//   lost/back  : 'service' events data_lost / data_restored (3 consecutive failures = lost)
//   every N min: throughput test (optional)
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f1 = n => n == null ? '–' : n.toFixed(1);
const now = () => Date.now();
const LS = { cfg: 'vm.cfg', seq: 'vm.seq', q: 'vm.queue', every: 'vm.every' };
const MAXQ = 12000; // ~8 days of minute records if the server is unreachable

// ---------- key storage (IndexedDB keeps the non-extractable CryptoKey) ----------
function idb() {
  return new Promise((res, rej) => { const r = indexedDB.open('valida', 1); r.onupgradeneeded = () => r.result.createObjectStore('k'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function idbGet(k) { const db = await idb(); return new Promise((res, rej) => { const r = db.transaction('k').objectStore('k').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function idbPut(k, v) { const db = await idb(); return new Promise((res, rej) => { const t = db.transaction('k', 'readwrite'); t.objectStore('k').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); }); }
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));

let cfg = JSON.parse(localStorage.getItem(LS.cfg) || 'null'), keys = null;

// ---------- record queue ----------
const readQ = () => { try { return JSON.parse(localStorage.getItem(LS.q)) || []; } catch (e) { return []; } };
const writeQ = q => localStorage.setItem(LS.q, JSON.stringify(q.length > MAXQ ? q.slice(-MAXQ) : q));
function addRecord(r) {
  // persist the counter before the record: a crash can only create a gap (visible), never reuse a seq (silent loss)
  const seq = Number(localStorage.getItem(LS.seq) || 0) + 1;
  localStorage.setItem(LS.seq, String(seq));
  const q = readQ(); q.push({ seq, ts: now(), ...r }); writeQ(q);
  $('i-queue').textContent = q.length;
}

async function req(method, path, body, headers = {}, ms = 15000) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(path, { method, body, headers, cache: 'no-store', signal: c.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status });
    return j;
  } finally { clearTimeout(t); }
}

let uploading = false;
async function upload() {
  if (uploading || !cfg) return; uploading = true;
  try {
    for (let i = 0; i < 50; i++) {
      const q = readQ(); if (!q.length) break;
      const batch = q.slice(0, 500);
      const body = JSON.stringify({ device_id: cfg.id, created_ms: now(), info: { app_version: 'web-1', os: navigator.userAgent.slice(0, 80), name: cfg.name }, records: batch });
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(body));
      await req('POST', '/api/v1/ingest', body, { 'content-type': 'application/json', 'x-device-id': cfg.id, 'x-signature': b64(sig) });
      const rest = readQ(); rest.splice(0, batch.length); writeQ(rest);
      $('i-sent').textContent = new Date().toLocaleTimeString('pt-BR');
    }
  } catch (e) {
    if (e.status === 401 || e.status === 403) warn('Servidor recusou este aparelho: ' + e.message);
  } finally { uploading = false; $('i-queue').textContent = readQ().length; }
}

// ---------- setup ----------
const hashToken = new URLSearchParams(location.hash.slice(1)).get('token');
if (hashToken) history.replaceState(null, '', location.pathname);

$('setup-form').addEventListener('submit', async e => {
  e.preventDefault(); $('s-err').textContent = '';
  try {
    keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const id = 'web-' + crypto.randomUUID();
    const pub = b64(await crypto.subtle.exportKey('spki', keys.publicKey));
    const name = $('s-name').value.trim();
    await req('POST', '/api/v1/enroll', JSON.stringify({ device_id: id, pubkey: pub, token: $('s-token').value.trim(), name, platform: 'web', model: navigator.platform || '', os: navigator.userAgent.slice(0, 80), app_version: 'web-1' }), { 'content-type': 'application/json' });
    await idbPut('keys', keys);
    cfg = { id, name }; localStorage.setItem(LS.cfg, JSON.stringify(cfg)); localStorage.setItem(LS.seq, '0');
    start();
  } catch (err) { $('s-err').textContent = 'Falha no cadastro: ' + err.message; }
});

// ---------- measurement ----------
let window_ = [], fails = 0, lost = null, lastOk = null, loc = null, wake = null, lastSpeed = 0;
function netInfo() { const c = navigator.connection; return c ? { type: c.type || null, eff: c.effectiveType || null } : null; }
function freshLoc() { return loc && now() - loc.at < 60_000 ? { lat: loc.lat, lng: loc.lng, acc: loc.acc } : undefined; }

async function probe() {
  const t = performance.now();
  try {
    await req('GET', '/api/v1/time?_=' + Math.random(), undefined, {}, 3000);
    const rtt = performance.now() - t;
    window_.push(rtt); fails = 0; lastOk = now();
    if (lost) {
      addRecord({ kind: 'service', event: 'data_restored', loc: freshLoc(), net: netInfo(), down_ms: now() - lost.at });
      log(`conexão restabelecida após ${Math.round((now() - lost.at) / 1000)} s`); lost = null; upload();
    }
    showState(true, rtt);
  } catch (e) {
    window_.push(null); fails++;
    if (fails === 3 && !lost) {
      lost = { at: now() - 10_000 }; // first of the 3 failed probes
      addRecord({ ts: lost.at, kind: 'service', event: 'data_lost', loc: freshLoc(), net: netInfo(), since_ok_ms: lastOk ? now() - lastOk : null });
      log('SEM CONEXÃO com o servidor');
    }
    if (fails >= 3) showState(false);
  }
}

function minuteRecord() {
  if (!window_.length) return;
  const ok = window_.filter(x => x != null).sort((a, b) => a - b);
  const pct = p => ok.length ? +ok[Math.min(ok.length - 1, Math.floor(ok.length * p))].toFixed(1) : null;
  const latency = { target: 'https', sent: window_.length, recv: ok.length, p50: pct(0.5), p95: pct(0.95), loss: +((1 - ok.length / window_.length) * 100).toFixed(1) };
  window_ = [];
  addRecord({ kind: 'active', latency, loc: freshLoc(), net: netInfo() });
  $('g-loss').textContent = f1(latency.loss);
  upload();
}

async function speedTest() {
  $('speed').disabled = true; log('teste de velocidade…');
  const hdr = { 'x-device-id': cfg.id };
  const timed = async (worker, ms) => {
    let bytes = 0; const ctrl = new AbortController(), t0 = performance.now();
    const stop = setTimeout(() => ctrl.abort(), ms);
    await Promise.all([0, 1, 2, 3].map(() => worker(n => { bytes += n; }, ctrl.signal).catch(() => {})));
    clearTimeout(stop);
    return bytes * 8 / ((performance.now() - t0) / 1000) / 1e6;
  };
  try {
    const dl = await timed(async (add, signal) => {
      while (!signal.aborted) {
        const r = await fetch(`/api/v1/tp/down?bytes=${8 * 1024 * 1024}&_=${Math.random()}`, { headers: hdr, cache: 'no-store', signal });
        const rd = r.body.getReader();
        for (;;) { const { done, value } = await rd.read(); if (done) break; add(value.length); }
      }
    }, 5000);
    const blob = new Blob([crypto.getRandomValues(new Uint8Array(65536))]); const chunk = new Blob(Array(32).fill(blob)); // 2 MiB
    const ul = await timed((add, signal) => new Promise(resolve => {
      const send = () => {
        if (signal.aborted) return resolve();
        const x = new XMLHttpRequest(); let last = 0;
        x.open('POST', '/api/v1/tp/up'); x.setRequestHeader('x-device-id', cfg.id);
        x.upload.onprogress = e => { add(e.loaded - last); last = e.loaded; };
        x.onload = send; x.onerror = resolve;
        signal.addEventListener('abort', () => { x.abort(); resolve(); }, { once: true });
        x.send(chunk);
      };
      send();
    }), 5000);
    addRecord({ kind: 'active', throughput: { dl: +dl.toFixed(1), ul: +ul.toFixed(1), secs: 5, target: 'server' }, loc: freshLoc(), net: netInfo() });
    $('g-dl').textContent = f1(dl); $('g-ul').textContent = f1(ul);
    log(`velocidade ↓ ${f1(dl)} ↑ ${f1(ul)} Mbps`);
  } catch (e) { log('teste de velocidade falhou: ' + e.message); }
  finally { lastSpeed = now(); $('speed').disabled = false; upload(); }
}

// ---------- UI ----------
function log(m) { const d = document.createElement('div'); d.textContent = new Date().toLocaleTimeString('pt-BR') + '  ' + m; $('log').prepend(d); while ($('log').childNodes.length > 60) $('log').lastChild.remove(); }
function warn(m) { $('warn').hidden = !m; $('warn').textContent = m || ''; }
function showState(up, rtt) {
  $('state').className = 'state ' + (up ? 'up' : 'down');
  $('state').textContent = up ? 'CONECTADO' : 'SEM CONEXÃO';
  if (rtt != null) $('g-rtt').textContent = f1(rtt);
  const n = netInfo();
  $('i-net').textContent = n ? [n.type, n.eff].filter(Boolean).join(' · ') || 'desconhecida' : 'não informada pelo navegador';
  const w = [];
  if (n?.type === 'wifi') w.push('⚠ Aparelho no Wi-Fi: as medições não representam o 5G.');
  if (!wake && 'wakeLock' in navigator) w.push('⚠ A tela pode desligar e pausar as medições: toque na tela.');
  if (!loc) w.push('⚠ Sem localização: permita o acesso à localização para mapear as quedas.');
  warn(w.join('\n'));
}
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; $('i-wake').textContent = 'não'; }); } } catch (e) {}
  $('i-wake').textContent = wake ? 'sim' : ('wakeLock' in navigator ? 'não' : 'não suportado');
}
document.addEventListener('click', keepAwake);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keepAwake(); upload(); } });
$('every').value = localStorage.getItem(LS.every) || '30';
$('every').addEventListener('change', () => localStorage.setItem(LS.every, $('every').value));
$('speed').addEventListener('click', speedTest);

async function start() {
  keys = keys || await idbGet('keys');
  if (!keys) { localStorage.removeItem(LS.cfg); cfg = null; return showSetup(); }
  $('setup').hidden = true; $('run').hidden = false; $('i-name').textContent = cfg.name;
  $('i-queue').textContent = readQ().length;
  if (navigator.geolocation) navigator.geolocation.watchPosition(
    p => { loc = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, at: now() }; $('i-loc').textContent = `±${Math.round(p.coords.accuracy)} m`; },
    e => { $('i-loc').textContent = 'indisponível (' + e.message + ')'; }, { enableHighAccuracy: true, maximumAge: 10_000 });
  keepAwake();
  addRecord({ kind: 'heartbeat', event: 'start', net: netInfo() });
  log('coletor iniciado');
  probe(); setInterval(probe, 5000);
  let lastMin = Math.floor(now() / 60000);
  setInterval(async () => {
    const m = Math.floor(now() / 60000);
    if (m !== lastMin) { lastMin = m; minuteRecord(); if (m % 5 === 0) addRecord({ kind: 'heartbeat', battery: await battery(), net: netInfo() }); }
    const every = +$('every').value;
    if (every && now() - lastSpeed > every * 60_000 && !lost && !$('speed').disabled) speedTest();
  }, 1000);
  lastSpeed = now(); // first automatic test after one interval
  setInterval(upload, 15_000); upload();
}
async function battery() { try { const b = await navigator.getBattery(); return { level: Math.round(b.level * 100), charging: b.charging }; } catch (e) { return null; } }
function showSetup() { $('run').hidden = true; $('setup').hidden = false; if (hashToken) $('s-token').value = hashToken; }

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' }).catch(() => {});
if (!window.isSecureContext || !crypto.subtle) { document.body.innerHTML = '<p style="padding:20px">Este coletor precisa de HTTPS.</p>'; }
else if (cfg) start(); else showSetup();
