'use strict';
// 5G Valida collector (GitHub Pages). Protocol: server/README.md.
// - Device identity: non-extractable ECDSA P-256 key (WebCrypto, kept in IndexedDB); every upload is signed.
// - Every 5 s: reachability probe. Cloudflare first, Google as fallback. Never through the tunnel
//   (the tunnel has monthly request/bandwidth limits; only the batched uploads use it).
// - 3 consecutive failed rounds = 'data_lost' (stamped at the first failure); first success = 'data_restored'.
// - Every minute: 'active' record with p50/p95/loss of that minute + location + network type + note.
// - Full test (manual or every N min): 13 pings + 5 s download + 5 s upload against Cloudflare (default) or our server.
// - Records are queued locally and uploaded in signed, gzip-compressed batches every 30 min (and on demand / after an outage).
// - Unattended mode (opened silently by the MDM): everything is driven by the URL, no click needed:
//     index.html#token=<enroll code>&name=<device name>&auto=1[&int=1000][&up=30]
//   auto-enroll, start, continuous test "until stopped", self-update, resume after reload. See server/README.md.
// - Timers run in a worker (js/ticker.js) so a hidden tab keeps measuring; when the OS freezes the page anyway,
//   the gap is recorded as 'app_paused' (no measurement possible), never as a network loss.
const $ = id => document.getElementById(id);
const f1 = n => n == null ? '–' : n.toFixed(1);
const now = () => Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LS = { alive: 'vc.alive', lastFull: 'vc.lastFull', cfg: 'vc.cfg', seq: 'vc.seq', q: 'vc.queue', every: 'vc.every', target: 'vc.target', note: 'vc.note', auto: 'vc.auto', stab: 'vc.stab' };
const MAXQ = 12000;                 // ~8 days of minute records while the server is unreachable
const APP_VERSION = 'web-3';
const CF = 'https://speed.cloudflare.com';
// Which Cloudflare server answers (anycast: normally the nearest one). Only the airport-style code is kept.
const COLOS = { GRU: 'São Paulo', GIG: 'Rio de Janeiro', VCP: 'Campinas', CWB: 'Curitiba', POA: 'Porto Alegre', BSB: 'Brasília', FOR: 'Fortaleza', SSA: 'Salvador', REC: 'Recife', BEL: 'Belém', MAO: 'Manaus', FLN: 'Florianópolis', CNF: 'Belo Horizonte', SJP: 'São José do Rio Preto', SOD: 'Sorocaba', EZE: 'Buenos Aires', SCL: 'Santiago', MIA: 'Miami' };
let colo = null;
async function refreshColo() {
  try {
    const t = await (await fetch(`${CF}/cdn-cgi/trace?_=${Math.random()}`, { cache: 'no-store' })).text();
    const c = (t.match(/^colo=([A-Z]{3})$/m) || [])[1] || null; // the trace also lists the IP: deliberately not kept
    if (c && c !== colo) { if (colo) log(`servidor Cloudflare mudou: ${colo} → ${c}`); colo = c; }
  } catch (e) {}
  $('i-target').textContent = 'Cloudflare (speed.cloudflare.com)' + (colo ? ` · servidor ${colo}${COLOS[colo] ? ' – ' + COLOS[colo] : ''}` : '') + ' · reserva: Google';
}
const rnd = () => Math.random();

// ---------- scheduler (worker timers, survive background throttling) ----------
let ticker = null; const tickFns = {}; let tickId = 0;
try { ticker = new Worker('js/ticker.js'); ticker.onmessage = e => tickFns[e.data]?.(); } catch (e) { ticker = null; }
function every(ms, fn) {
  const id = ++tickId;
  if (ticker) { tickFns[id] = fn; ticker.postMessage({ id, ms }); } else tickFns[id] = setInterval(fn, ms);
  return id;
}
function cancel(id) { if (ticker) { delete tickFns[id]; ticker.postMessage({ clear: id }); } else clearInterval(tickFns[id]); }

// ---------- page state: was the page able to measure? ----------
// Separates real network failures from "the browser was in the background / frozen / closed".
// Flags on every sample: 1 = page hidden (background, minimized, screen off), 2 = page not focused,
// 4 = the system itself reports no network (navigator.onLine false), 8 = our own speed test was running.
const PF = { HIDDEN: 1, UNFOCUSED: 2, OFFLINE: 4, OWNTEST: 8 };
const ptl = []; // timeline of flag changes [{t, f}], last 2 h
function pageFlags() {
  return (document.visibilityState !== 'visible' ? PF.HIDDEN : 0) | (document.hasFocus() ? 0 : PF.UNFOCUSED)
    | (navigator.onLine === false ? PF.OFFLINE : 0) | (typeof testing !== 'undefined' && testing ? PF.OWNTEST : 0);
}
function notePageFlags() {
  const f = pageFlags(), last = ptl[ptl.length - 1];
  if (!last || last.f !== f) { ptl.push({ t: now(), f }); const cut = now() - 7200_000; while (ptl.length > 1 && ptl[1].t < cut) ptl.shift(); }
  return f;
}
function flagsAt(t) { let f = ptl.length ? ptl[0].f : pageFlags(); for (const x of ptl) { if (x.t > t) break; f = x.f; } return f; }
const pageObj = f => ({ visible: !(f & PF.HIDDEN), focused: !(f & PF.UNFOCUSED), online: !(f & PF.OFFLINE) });
// seconds spent in each state during [t0, t1]
function pageSummary(t0, t1) {
  const r = { visible_s: 0, hidden_s: 0, unfocused_s: 0, offline_s: 0, paused_s: Math.round(pausedSince(t0) / 1000) };
  let f = flagsAt(t0), t = t0;
  const add = (a, b) => { const d = Math.max(0, b - a) / 1000; if (f & PF.HIDDEN) r.hidden_s += d; else r.visible_s += d; if (f & PF.UNFOCUSED) r.unfocused_s += d; if (f & PF.OFFLINE) r.offline_s += d; };
  for (const x of ptl) { if (x.t <= t0) continue; if (x.t >= t1) break; add(t, x.t); t = x.t; f = x.f; }
  add(t, t1);
  for (const k in r) r[k] = Math.round(r[k]);
  return r;
}
function pageEvent(reason) {
  const f = notePageFlags();
  addRecord({ kind: 'heartbeat', event: 'page_state', reason, page: pageObj(f), loc: typeof freshLoc === 'function' ? freshLoc() : undefined });
}

// ---------- key storage ----------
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
  // counter first: a crash can only leave a gap (visible as "Faltando"), never reuse a seq (silent loss)
  const seq = Number(localStorage.getItem(LS.seq) || 0) + 1;
  localStorage.setItem(LS.seq, String(seq));
  const note = $('note').value.trim();
  const q = readQ(); q.push({ seq, ts: now(), ...(note ? { note } : {}), ...r }); writeQ(q);
  $('i-queue').textContent = q.length;
  if (q.length >= 300) upload();
}

async function api(method, path, body, headers = {}, ms = 20000) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try {
    const r = await apiFetch(path, { method, body, headers, signal: c.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status });
    return j;
  } finally { clearTimeout(t); }
}

let uploading = false;
async function upload() {
  if (uploading || !cfg || !keys) return; uploading = true;
  try {
    for (let i = 0; i < 50; i++) {
      const q = readQ(); if (!q.length) break;
      const batch = q.slice(0, 1000);
      const body = new TextEncoder().encode(JSON.stringify({ device_id: cfg.id, created_ms: now(), info: { app_version: APP_VERSION, os: navigator.userAgent.slice(0, 80), name: cfg.name }, records: batch }));
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, body); // signature covers the uncompressed JSON
      const hdr = { 'content-type': 'application/json', 'x-device-id': cfg.id, 'x-signature': b64(sig) };
      let wire = body;
      if (typeof CompressionStream === 'function') { // ~10x less traffic through the tunnel
        wire = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
        hdr['content-encoding'] = 'gzip';
      }
      await api('POST', '/api/v1/ingest', wire, hdr, 60000);
      const rest = readQ(); rest.splice(0, batch.length); writeQ(rest);
      $('i-sent').textContent = new Date().toLocaleTimeString('pt-BR');
    }
  } catch (e) {
    if (e.status === 401 || e.status === 403) warnFixed = 'Servidor recusou este aparelho: ' + e.message;
    else log('envio adiado (servidor inacessível)');
  } finally { uploading = false; $('i-queue').textContent = readQ().length; }
}

// ---------- setup ----------
const HP = new URLSearchParams(location.hash.slice(1));
const hashToken = HP.get('token');
if (location.hash) history.replaceState(null, '', location.pathname); // the enrollment code never stays in the address bar
// unattended settings come from the URL once and are remembered (a reload or reboot opens the bare page)
if (HP.get('auto') === '1') localStorage.setItem(LS.auto, JSON.stringify({ int: +HP.get('int') || 1000, up: +HP.get('up') || 30 }));
if (HP.get('auto') === '0') localStorage.removeItem(LS.auto);
const AUTO = JSON.parse(localStorage.getItem(LS.auto) || 'null');
const UPLOAD_MS = Math.max(5, AUTO?.up || 30) * 60_000;

async function enroll(token, name) {
  keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const id = 'web-' + crypto.randomUUID();
  const pub = b64(await crypto.subtle.exportKey('spki', keys.publicKey));
  name = name || 'Web ' + id.slice(4, 10);
  await api('POST', '/api/v1/enroll', JSON.stringify({ device_id: id, pubkey: pub, token, name, platform: 'web', model: navigator.platform || '', os: navigator.userAgent.slice(0, 80), app_version: APP_VERSION }), { 'content-type': 'application/json' });
  await idbPut('keys', keys);
  cfg = { id, name }; localStorage.setItem(LS.cfg, JSON.stringify(cfg)); localStorage.setItem(LS.seq, '0');
}
$('setup-form').addEventListener('submit', async e => {
  e.preventDefault(); $('s-err').textContent = '';
  try { await enroll($('s-token').value.trim(), $('s-name').value.trim()); start(); }
  catch (err) { $('s-err').textContent = 'Falha no cadastro: ' + err.message; }
});
async function autoEnroll() { // unattended: retry until the server answers (it may be unreachable right now)
  for (let i = 0; ; i++) {
    try { await enroll(hashToken, HP.get('name') || ''); return start(); }
    catch (err) {
      $('s-err').textContent = 'Cadastro automático falhou (' + err.message + '); nova tentativa em 1 min.';
      if (err.status === 401 || err.status === 403) return; // wrong code: waiting will not fix it
      await sleep(60_000);
    }
  }
}

// ---------- measurement ----------
let window_ = [], fails = 0, firstFail = null, lost = null, lastOk = null, loc = null, wake = null, lastSpeed = 0, warnFixed = '', testing = false;
function netInfo() { const c = navigator.connection; return c ? { type: c.type || null, eff: c.effectiveType || null } : null; }
// ---- position track. Devices are moving (tablets in tractors, ~20 km/h = 5.5 m/s): every event gets the position
// of the moment it happened (interpolated), and every record carries the GPS track of its period.
const trk = []; // {t, lat, lng, acc, spd km/h|null, hdg|null}
function addFix(p) {
  const c = p.coords, fix = { t: p.timestamp || now(), lat: c.latitude, lng: c.longitude, acc: c.accuracy, spd: c.speed != null && !Number.isNaN(c.speed) ? c.speed * 3.6 : null, hdg: c.heading ?? null };
  const last = trk[trk.length - 1];
  if (last && fix.t <= last.t) return;
  if (fix.spd == null && last && fix.t - last.t <= 10_000) // speed not reported by this browser: derive it from the last fix
    fix.spd = Math.hypot((fix.lat - last.lat) * 111_320, (fix.lng - last.lng) * 111_320 * Math.cos(fix.lat * Math.PI / 180)) / ((fix.t - last.t) / 1000) * 3.6;
  trk.push(fix);
  const cut = now() - 2 * 3600_000; while (trk.length && trk[0].t < cut) trk.shift();
}
function locAt(t) {
  if (!trk.length) return undefined;
  let i = trk.length; while (i > 0 && trk[i - 1].t > t) i--; // first fix after t
  const a = trk[i - 1], b = trk[i];
  const out = (p, k, q) => ({ lat: +(p.lat + (q ? (q.lat - p.lat) * k : 0)).toFixed(7), lng: +(p.lng + (q ? (q.lng - p.lng) * k : 0)).toFixed(7), acc: Math.round(Math.max(p.acc, q?.acc ?? 0)), ...(p.spd != null ? { spd: +p.spd.toFixed(1) } : {}) });
  if (a && b && t - a.t <= 30_000 && b.t - t <= 30_000) return out(a, (t - a.t) / (b.t - a.t), b);
  const n = [a, b].filter(Boolean).sort((x, y) => Math.abs(x.t - t) - Math.abs(y.t - t))[0];
  return Math.abs(n.t - t) <= 15_000 ? out(n) : undefined;
}
// track of [t0, t1] as [[offset ms from base, lat, lng, acc m, speed km/h|null]], thinned to >= 2 s or >= 5 m
function trackSlice(t0, t1, base) {
  const res = []; let prev = null;
  for (const p of trk) {
    if (p.t < t0 - 15_000 || p.t > t1 + 15_000) continue; // a little margin so the edges can be interpolated
    if (prev && p.t - prev.t < 2000 && Math.hypot((p.lat - prev.lat) * 111_320, (p.lng - prev.lng) * 111_320 * Math.cos(p.lat * Math.PI / 180)) < 5) continue;
    res.push([p.t - base, +p.lat.toFixed(7), +p.lng.toFixed(7), Math.round(p.acc), p.spd != null ? +p.spd.toFixed(1) : null]); prev = p;
  }
  return res.length ? res : undefined;
}
function speedStats(t0, t1) {
  const v = trk.filter(p => p.t >= t0 && p.t <= t1 && p.spd != null).map(p => p.spd);
  return v.length ? { avg: +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1), max: +Math.max(...v).toFixed(1) } : undefined;
}
function freshLoc() { return locAt(now()); }

async function timed(url, opts = {}, ms = 3000) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms), a = performance.now();
  try { const r = await fetch(url, { cache: 'no-store', signal: c.signal, ...opts }); if (opts.mode !== 'no-cors' && !r.ok) throw new Error('HTTP ' + r.status); await r.arrayBuffer(); return performance.now() - a; }
  finally { clearTimeout(t); }
}

async function probe() {
  if (testing) return; // don't measure latency while our own speed test saturates the link
  let rtt = null, via = null; const tProbe = now();
  try { rtt = await timed(`${CF}/__down?bytes=0&_=${rnd()}`, { mode: 'no-cors' }); via = 'cf'; }
  catch (e) { try { await timed(`https://www.google.com/generate_204?_=${rnd()}`, { mode: 'no-cors' }); via = 'gg'; } catch (e2) {} }
  if (via) {
    window_.push({ t: tProbe, rtt, via, f: flagsAt(tProbe) }); fails = 0; firstFail = null; lastOk = now();
    if (lost) {
      const t = now();
      addRecord({ ts: t, kind: 'service', event: 'data_restored', loc: locAt(t), lost_loc: lost.loc, page: pageObj(flagsAt(t)), page_during: pageSummary(lost.at, t), net: netInfo(), down_ms: t - lost.at, paused_ms: pausedSince(lost.at) || undefined,
        track: trackSlice(lost.at, t, t), speed: speedStats(lost.at, t) }); // path driven while the connection was down
      log(`conexão restabelecida após ${Math.round((now() - lost.at) / 1000)} s`); lost = null;
      setTimeout(upload, 5000 + rnd() * 55_000); // spread the uploads of many devices recovering together
    }
    showState(true, rtt);
  } else {
    window_.push({ t: tProbe, rtt: null, via: null, f: flagsAt(tProbe) }); fails++;
    if (fails === 1) firstFail = tProbe;
    if (fails === 3 && !lost) {
      lost = { at: firstFail, loc: locAt(firstFail) }; // where it started, not where we were 10 s later
      addRecord({ ts: lost.at, kind: 'service', event: 'data_lost', loc: lost.loc, page: pageObj(flagsAt(lost.at)), net: netInfo(), since_ok_ms: lastOk ? lost.at - lastOk : null, speed: locAt(lost.at)?.spd });
      log('SEM CONEXÃO (Cloudflare e Google inacessíveis)');
    }
    if (fails >= 3) showState(false);
  }
}

function minuteRecord() {
  if (!window_.length) return;
  const okR = window_.filter(x => x.via), rtts = okR.map(x => x.rtt).filter(x => x != null).sort((a, b) => a - b);
  const pct = p => rtts.length ? +rtts[Math.min(rtts.length - 1, Math.floor(rtts.length * p))].toFixed(1) : null;
  const latency = { target: 'cloudflare', colo, sent: window_.length, recv: okR.length, p50: pct(0.5), p95: pct(0.95), loss: +((1 - okR.length / window_.length) * 100).toFixed(1), via_google: okR.filter(x => x.via === 'gg').length };
  const t0 = window_[0].t, t1 = window_[window_.length - 1].t;
  const samples = window_.map(x => { const v = [x.t - t0, x.rtt == null ? null : +x.rtt.toFixed(1)]; if (x.f) v.push(x.f); return v; });
  window_ = [];
  addRecord({ ts: t0, kind: 'active', latency, samples, page: pageSummary(t0, t1 + 5000), loc: locAt((t0 + t1) / 2), track: trackSlice(t0, t1, t0), speed: speedStats(t0, t1), net: netInfo(),
    stab: typeof stab !== 'undefined' && stab ? stab.session : undefined }); // during a continuous test the map counts that test's samples instead
  $('g-loss').textContent = f1(latency.loss);
}

// ---------- full test ----------
const TARGETS = {
  cloudflare: { name: 'cloudflare', hdr: {}, ping: () => `${CF}/__down?bytes=0&_=${rnd()}`, down: b => `${CF}/__down?bytes=${b}&_=${rnd()}`, up: () => `${CF}/__up?_=${rnd()}`, fetch: (u, o) => fetch(u, o) },
  server: { name: 'server', hdr: () => ({ 'x-device-id': cfg.id }), ping: () => `/api/v1/time?_=${rnd()}`, down: b => `/api/v1/tp/down?bytes=${b}&_=${rnd()}`, up: () => `/api/v1/tp/up`, fetch: (u, o) => apiFetch(u, o) },
};
async function fullTest() {
  if (testing) return;
  testing = true; $('speed').disabled = true;
  const T = TARGETS[$('target').value] || TARGETS.cloudflare;
  const hdr = typeof T.hdr === 'function' ? T.hdr() : T.hdr;
  const tStart = now();
  const rec = { ts: tStart, kind: 'active', test: 'full', loc: locAt(tStart), net: netInfo() };
  try {
    log(`teste completo (${T.name})…`);
    // latency: 13 requests, the first one warms the connection
    const t = []; let lostN = 0;
    for (let i = 0; i < 13; i++) {
      const a = performance.now();
      try {
        const c = new AbortController(), to = setTimeout(() => c.abort(), 3000);
        const r = await T.fetch(T.ping(), { headers: hdr, cache: 'no-store', signal: c.signal }); await r.arrayBuffer(); clearTimeout(to);
        if (i > 0) t.push(performance.now() - a);
      } catch (e) { lostN++; }
    }
    const s = [...t].sort((a, b) => a - b);
    let jit = 0; for (let i = 1; i < t.length; i++) jit += Math.abs(t[i] - t[i - 1]);
    rec.latency = { target: T.name, colo: T.name === 'cloudflare' ? colo : undefined, sent: 13, recv: 13 - lostN, p50: s.length ? +s[Math.floor(s.length / 2)].toFixed(1) : null, p95: s.length ? +s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(1) : null, jitter: t.length > 1 ? +(jit / (t.length - 1)).toFixed(1) : null, loss: +(lostN / 13 * 100).toFixed(1) };
    $('g-rtt').textContent = f1(rec.latency.p50); $('g-loss').textContent = f1(rec.latency.loss);
    if (lostN >= 11) throw new Error('servidor de teste inacessível');

    const transfer = async (worker, ms) => {
      let bytes = 0, b0 = 0; const ctrl = new AbortController(), t0 = performance.now();
      const warm = setTimeout(() => { b0 = bytes; }, 800); // ignore TCP slow start
      const stop = setTimeout(() => ctrl.abort(), ms);
      await Promise.all([0, 1, 2, 3].map(() => worker(n => { bytes += n; }, ctrl.signal).catch(() => {})));
      clearTimeout(warm); clearTimeout(stop);
      const el = (performance.now() - t0) / 1000;
      return el > 1.3 ? (bytes - b0) * 8 / (el - 0.8) / 1e6 : bytes * 8 / el / 1e6;
    };
    const dl = await transfer(async (add, signal) => {
      while (!signal.aborted) {
        const r = await T.fetch(T.down(8_000_000) /* Cloudflare answers 429 at >= 10 MB */, { headers: hdr, cache: 'no-store', signal });
        const rd = r.body.getReader();
        for (;;) { const { done, value } = await rd.read(); if (done) break; add(value.length); }
      }
    }, 5000);
    $('g-dl').textContent = f1(dl);
    const blk = new Blob([crypto.getRandomValues(new Uint8Array(65536))]), chunk = new Blob(Array(32).fill(blk)); // 2 MiB
    const ul = await transfer((add, signal) => new Promise(resolve => {
      const send = () => {
        if (signal.aborted) return resolve();
        const x = new XMLHttpRequest(); let last = 0;
        x.open('POST', (T.name === 'server' ? APP_CONFIG.API_BASE : '') + T.up());
        for (const [k, v] of Object.entries({ ...hdr, ...(T.name === 'server' ? { 'ngrok-skip-browser-warning': '1' } : {}) })) x.setRequestHeader(k, v);
        x.upload.onprogress = e => { add(e.loaded - last); last = e.loaded; };
        x.onload = send; x.onerror = resolve;
        signal.addEventListener('abort', () => { x.abort(); resolve(); }, { once: true });
        x.send(chunk);
      };
      send();
    }), 5000);
    $('g-ul').textContent = f1(ul);
    rec.throughput = { target: T.name, dl: +dl.toFixed(1), ul: +ul.toFixed(1), secs: 5 };
    log(`↓ ${f1(dl)} ↑ ${f1(ul)} Mbps · latência ${f1(rec.latency.p50)} ms · perda ${f1(rec.latency.loss)}%`);
  } catch (e) {
    rec.event = 'test_failed'; rec.error = String(e.message || e).slice(0, 120);
    log('teste falhou: ' + rec.error);
  } finally {
    const tEnd = now();
    Object.assign(rec, { page: pageSummary(tStart, tEnd), loc_end: locAt(tEnd), track: trackSlice(tStart, tEnd, tStart), speed: speedStats(tStart, tEnd) }); // ~13 s of test = ~70 m at 20 km/h
    addRecord(rec);
    lastSpeed = now(); localStorage.setItem(LS.lastFull, String(lastSpeed)); nextFull = lastSpeed + (+$('every').value || 30) * 60_000; testing = false; $('speed').disabled = false;
  }
}

// ---------- UI ----------
function log(m) { const d = document.createElement('div'); d.textContent = new Date().toLocaleTimeString('pt-BR') + '  ' + m; $('log').prepend(d); while ($('log').childNodes.length > 80) $('log').lastChild.remove(); }
function showState(up, rtt) {
  $('state').className = 'state ' + (up ? 'up' : 'down');
  $('state').textContent = up ? 'CONECTADO' : 'SEM CONEXÃO';
  if (rtt != null) $('g-rtt').textContent = f1(rtt);
  const n = netInfo();
  $('i-net').textContent = n ? [n.type, n.eff].filter(Boolean).join(' · ') || 'desconhecida' : 'não informada pelo navegador';
  const pf = pageFlags();
  $('i-page').textContent = (pf & PF.HIDDEN ? 'em segundo plano' : pf & PF.UNFOCUSED ? 'visível, sem foco' : 'visível e em foco') + (pf & PF.OFFLINE ? ' · o sistema informa SEM REDE' : '');
  const w = warnFixed ? [warnFixed] : [];
  if (/Android/i.test(navigator.userAgent) && (pf & PF.HIDDEN)) w.push('⚠ Android: com a página em segundo plano o sistema congela o navegador em poucos minutos. Para medir sem falhas, mantenha esta página na frente (modo quiosque).');
  if (n?.type === 'wifi') w.push('⚠ Aparelho no Wi-Fi: as medições não representam o 5G.');
  if (!wake && 'wakeLock' in navigator) w.push('⚠ A tela pode desligar e pausar as medições' + (AUTO ? ' (configure a tela sempre ligada no MDM).' : ': toque na tela.'));
  if (!loc) w.push('⚠ Sem localização: permita o acesso à localização para mapear as quedas.');
  $('warn').hidden = !w.length; $('warn').textContent = w.join('\n');
}
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; $('i-wake').textContent = 'não'; }); } } catch (e) {}
  $('i-wake').textContent = wake ? 'sim' : ('wakeLock' in navigator ? 'não' : 'não suportado');
}
document.addEventListener('click', keepAwake);
for (const [tgt, ev] of [[document, 'visibilitychange'], [document, 'freeze'], [document, 'resume'], [window, 'online'], [window, 'offline'], [window, 'pageshow']])
  tgt.addEventListener(ev, () => { if (cfg && keys) pageEvent(ev === 'visibilitychange' ? 'visibility_' + document.visibilityState : ev); });
window.addEventListener('focus', notePageFlags); window.addEventListener('blur', notePageFlags);
// closing / navigating away: the record is written synchronously to the local queue, sent on the next start
window.addEventListener('pagehide', () => { if (cfg && keys) { addRecord({ kind: 'heartbeat', event: 'page_closed', page: pageObj(pageFlags()) }); localStorage.setItem(LS.alive, String(now())); } });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
for (const [id, key, def] of [['every', LS.every, '30'], ['target', LS.target, 'cloudflare'], ['note', LS.note, '']]) {
  $(id).value = localStorage.getItem(key) ?? def;
  $(id).addEventListener('change', () => localStorage.setItem(key, $(id).value));
}
$('speed').addEventListener('click', fullTest);
$('send-now').addEventListener('click', upload);

async function battery() { try { const b = await navigator.getBattery(); return { level: Math.round(b.level * 100), charging: b.charging }; } catch (e) { return null; } }
function showSetup() {
  $('run').hidden = true; $('setup').hidden = false;
  if (hashToken) $('s-token').value = hashToken;
  if (HP.get('name')) $('s-name').value = HP.get('name');
  if (AUTO && hashToken) autoEnroll();
}

// ---- pauses: the OS froze the page (screen off, tab discarded...). No measurement was possible in that time.
const pauses = []; // [from, to] of this page's life
function pausedSince(t) { return pauses.reduce((a, [f, e]) => a + Math.max(0, e - Math.max(f, t)), 0); }
const pauseHooks = [];
function notePause(from, to) {
  pauses.push([from, to]); if (pauses.length > 500) pauses.shift();
  addRecord({ ts: from, kind: 'heartbeat', event: 'app_paused', paused_ms: to - from, vis: document.visibilityState });
  log(`app pausado pelo sistema por ${Math.round((to - from) / 1000)} s (sem medição nesse intervalo)`);
  fails = 0; firstFail = null; window_ = []; // the probes that were in flight across the freeze say nothing about the network
  pauseHooks.forEach(h => h(from, to));
}

// ---- self-update: GitHub Pages deploys arrive without anyone touching the device
const WATCH = ['index.html', 'config.js', 'js/collector.js', 'js/stability.js', 'js/tschart.js', 'js/ticker.js'];
async function filesHash() {
  const parts = await Promise.all(WATCH.map(u => fetch(u, { cache: 'no-store' }).then(r => r.ok ? r.text() : '')));
  return b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\0'))));
}
let bootHash = null;
async function checkUpdate() {
  try {
    const h = await filesHash();
    if (!bootHash) { bootHash = h; return; }
    if (h !== bootHash && !testing) { addRecord({ kind: 'heartbeat', event: 'self_update' }); log('nova versão: recarregando'); await upload(); location.reload(); }
  } catch (e) {}
}

const fdurShort = ms => ms < 120_000 ? Math.round(ms / 1000) + ' s' : ms < 7200_000 ? Math.round(ms / 60000) + ' min' : (ms / 3600_000).toFixed(1) + ' h';
let nextFull = 0;
async function start() {
  keys = keys || await idbGet('keys').catch(() => null);
  if (!keys) { localStorage.removeItem(LS.cfg); cfg = null; return showSetup(); }
  $('setup').hidden = true; $('run').hidden = false; $('i-name').textContent = cfg.name;
  $('i-queue').textContent = readQ().length;
  if (navigator.geolocation) navigator.geolocation.watchPosition(
    p => { addFix(p); loc = { at: now() }; $('i-loc').textContent = `±${Math.round(p.coords.accuracy)} m` + (p.coords.speed != null ? ` · ${Math.round(p.coords.speed * 3.6)} km/h` : ''); },
    e => { $('i-loc').textContent = 'indisponível (' + e.message + ')'; }, { enableHighAccuracy: true, maximumAge: 0 });
  keepAwake();
  $('auto').hidden = !AUTO;
  const alive = +localStorage.getItem(LS.alive) || 0;
  if (alive && now() - alive > 30_000) { // nothing ran in between: browser closed, page not open, device off...
    addRecord({ ts: alive, kind: 'heartbeat', event: 'app_closed', closed_ms: now() - alive });
    log(`coletor ficou fechado por ${fdurShort(now() - alive)} (sem medição nesse período)`);
  }
  notePageFlags();
  addRecord({ kind: 'heartbeat', event: 'start', net: netInfo(), auto: !!AUTO, page: pageObj(pageFlags()) });
  refreshColo(); every(30 * 60_000, refreshColo);
  log('coletor iniciado' + (AUTO ? ' (modo automático)' : ''));
  probe(); every(5000, probe);
  let lastMin = Math.floor(now() / 60000), lastTick = now();
  // everything starts by itself: first full test ~20 s after opening, unless one ran in the last 10 min
  nextFull = Math.max(now() + 20_000, (+localStorage.getItem(LS.lastFull) || 0) + 10 * 60_000);
  every(1000, async () => {
    const t = now();
    if (t - lastTick > 15_000) notePause(lastTick, t); // no tick for 15 s: the page was frozen, not measuring
    lastTick = t; notePageFlags(); localStorage.setItem(LS.alive, String(t));
    const m = Math.floor(t / 60000);
    if (m !== lastMin) { lastMin = m; minuteRecord(); if (m % 5 === 0) addRecord({ kind: 'heartbeat', battery: await battery(), net: netInfo(), loc: freshLoc() }); }
    const ev = +$('every').value;
    if (ev && !lost && !testing && now() >= nextFull) fullTest(); // automatic full tests (every N min; 0 = off)
  });
  setTimeout(upload, 3000); every(UPLOAD_MS, upload);
  checkUpdate(); every(30 * 60_000, checkUpdate);
  stabResume(); // continuous test: resume "until stopped" sessions, or start one in unattended mode
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (!window.isSecureContext || !crypto.subtle) document.body.innerHTML = '<p style="padding:20px">Este coletor precisa de HTTPS.</p>';
else if (cfg) start(); else showSetup();
