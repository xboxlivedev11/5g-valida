'use strict';
const $ = id => document.getElementById(id);
let state, map, marker, zones = [];

function resetState() {
  state = { ping: null, jitter: null, download: null, upload: null, finished: false, failed: false, decided: false, zoneId: null, lat: null, lng: null, submitted: false, run: Math.random() };
  ['ping', 'jitter', 'down', 'up'].forEach(k => { $('m-' + k).firstElementChild.textContent = '–'; $('m-' + k).classList.remove('active'); });
  $('prog').style.width = '0'; $('status').textContent = 'Iniciando teste…';
  $('confirm').textContent = 'Confirmar'; $('skip').disabled = false;
  document.querySelectorAll('.chip').forEach(c => c.classList.remove('sel'));
  if (marker) { map.removeLayer(marker); marker = null; }
  updateConfirm();
  runTest(state);
}

// ---------- speed test ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Speed targets: Cloudflare edge (default) or own backend (fallback). Custom headers only for own backend (avoids CORS preflight on Cloudflare).
const CF = 'https://speed.cloudflare.com';
let T = { name: 'cloudflare', hdr: {}, ping: () => `${CF}/__down?bytes=0&_=${Math.random()}`, down: b => `${CF}/__down?bytes=${b}&_=${Math.random()}`, up: () => `${CF}/__up?_=${Math.random()}` };
const OWN = { name: 'backend', hdr: { 'ngrok-skip-browser-warning': 'true' }, ping: () => `${APP_CONFIG.API_BASE}/api/ping?_=${Math.random()}`, down: b => `${APP_CONFIG.API_BASE}/api/download?bytes=${b}&_=${Math.random()}`, up: () => `${APP_CONFIG.API_BASE}/api/upload?_=${Math.random()}` };
async function pickTarget() {
  try { const c = new AbortController(); setTimeout(() => c.abort(), 4000); const r = await fetch(T.ping(), { cache: 'no-store', signal: c.signal }); if (!r.ok) throw 0; }
  catch (e) { T = OWN; }
  const b = $('target'); b.hidden = false; b.className = 'tgt ' + T.name;
  b.textContent = T.name === 'cloudflare' ? 'Servidor: Cloudflare' : '⚠ Servidor: túnel ngrok (fallback)';
}
const setM = (k, v, d = 0) => { $('m-' + k).firstElementChild.textContent = v == null ? '–' : v.toFixed(d); };
const act = k => ['ping', 'jitter', 'down', 'up'].forEach(x => $('m-' + x).classList.toggle('active', x === k));

async function measurePing(s) {
  const t = [];
  for (let i = 0; i < 13; i++) {
    const a = performance.now();
    try { await fetch(T.ping(), { headers: T.hdr, cache: 'no-store' }).then(r => r.arrayBuffer()); }
    catch (e) { continue; }
    if (i > 0) t.push(performance.now() - a); // first = connection warm-up
    $('prog').style.width = (i / 13 * 20) + '%';
  }
  if (t.length < 3) throw new Error('sem conexão com o servidor');
  const sorted = [...t].sort((a, b) => a - b);
  s.ping = sorted[Math.floor(sorted.length / 2)];
  let j = 0; for (let i = 1; i < t.length; i++) j += Math.abs(t[i] - t[i - 1]);
  s.jitter = j / (t.length - 1);
  setM('ping', s.ping); setM('jitter', s.jitter, 1);
}

// generic timed multi-stream measurement
async function timedTransfer(worker, { streams, maxMs, capBytes, warmMs, onTick }) {
  let bytes = 0, b0 = 0, t0 = performance.now(), warmDone = false, stop = false;
  const ctrl = new AbortController();
  const add = n => { bytes += n; };
  const tick = setInterval(() => {
    const el = performance.now() - t0;
    if (!warmDone && el >= warmMs) { warmDone = true; b0 = bytes; }
    const rate = warmDone && el > warmMs + 200 ? (bytes - b0) * 8 / ((el - warmMs) / 1000) / 1e6 : (bytes * 8 / (el / 1000) / 1e6);
    onTick(rate, Math.min(1, el / maxMs));
    if (el >= maxMs || bytes >= capBytes) { stop = true; ctrl.abort(); }
  }, 150);
  const isStop = () => stop;
  await Promise.all(Array.from({ length: streams }, () => worker(add, ctrl, isStop).catch(() => {})));
  clearInterval(tick);
  const el = performance.now() - t0;
  if (warmDone && el > warmMs + 500) return (bytes - b0) * 8 / ((el - warmMs) / 1000) / 1e6;
  return bytes * 8 / (el / 1000) / 1e6;
}

async function measureDown(s) {
  const CH = 10 * 1024 * 1024;
  s.download = await timedTransfer(async (add, ctrl, isStop) => {
    while (!isStop()) {
      const r = await fetch(T.down(CH), { headers: T.hdr, cache: 'no-store', signal: ctrl.signal });
      const rd = r.body.getReader();
      for (;;) { const { done, value } = await rd.read(); if (done) break; add(value.length); }
    }
  }, { streams: 4, maxMs: 6000, capBytes: 80 * 1024 * 1024, warmMs: 800, onTick: (v, p) => { setM('down', v, 1); $('prog').style.width = (20 + p * 40) + '%'; } });
  setM('down', s.download, 1);
}

let upBlob;
async function measureUp(s) {
  if (!upBlob) { const a = new Uint8Array(3 * 1024 * 1024); for (let i = 0; i < a.length; i += 65536) crypto.getRandomValues(a.subarray(i, i + 65536)); upBlob = new Blob([a]); }
  s.upload = await timedTransfer((add, ctrl, isStop) => new Promise(resolve => {
    const send = () => {
      if (isStop()) return resolve();
      const x = new XMLHttpRequest(); let last = 0;
      x.open('POST', T.up());
      for (const k in T.hdr) x.setRequestHeader(k, T.hdr[k]);
      x.upload.onprogress = e => { add(e.loaded - last); last = e.loaded; };
      x.onload = send; x.onerror = () => resolve();
      ctrl.signal.addEventListener('abort', () => { x.abort(); resolve(); });
      x.send(upBlob);
    };
    send();
  }), { streams: 3, maxMs: 6000, capBytes: 40 * 1024 * 1024, warmMs: 800, onTick: (v, p) => { setM('up', v, 1); $('prog').style.width = (60 + p * 40) + '%'; } });
  setM('up', s.upload, 1);
}

async function runTest(s) {
  try {
    act('ping'); $('status').textContent = 'Medindo ping e jitter…'; await pickTarget(); await measurePing(s);
    if (s.run !== state.run) return;
    act('down'); $('status').textContent = 'Medindo download…'; await measureDown(s);
    if (s.run !== state.run) return;
    act('up'); $('status').textContent = 'Medindo upload…'; await measureUp(s);
    $('status').textContent = 'Teste concluído ✓';
  } catch (e) {
    s.failed = true; $('status').textContent = 'Falha no teste: ' + e.message;
  }
  act(null); $('prog').style.width = '100%'; s.finished = true;
  updateConfirm(); maybeSubmit();
}

// ---------- location ----------
function pinIcon() {
  return L.divIcon({ className: '', iconSize: [34, 46], iconAnchor: [17, 44],
    html: '<svg class="pin" viewBox="0 0 30 42" width="34" height="46"><path d="M15 1C7.3 1 1 7.2 1 14.8 1 25 15 41 15 41s14-16 14-26.2C29 7.2 22.7 1 15 1z" fill="#d62828" stroke="#fff" stroke-width="2"/><circle cx="15" cy="15" r="5.5" fill="#fff"/></svg>' });
}
function setPin(latlng) {
  if (!marker) {
    marker = L.marker(latlng, { draggable: true, icon: pinIcon(), keyboard: false }).addTo(map);
    marker.on('dragend', () => { state.lat = marker.getLatLng().lat; state.lng = marker.getLatLng().lng; updateConfirm(); });
  } else marker.setLatLng(latlng);
  state.lat = latlng.lat; state.lng = latlng.lng; updateConfirm();
}
function initMap() {
  map = L.map('map', { center: SANTOS.center, zoom: SANTOS.zoom, maxZoom: 21, zoomControl: true, tap: true, bounceAtZoomLimits: false });
  addSatellite(map);
  map.on('click', e => setPin(e.latlng));
  const gps = L.control({ position: 'topleft' });
  gps.onAdd = () => {
    const b = L.DomUtil.create('a', 'leaflet-bar'); b.href = '#'; b.title = 'Minha localização'; b.innerHTML = '◎';
    b.style.cssText = 'width:34px;height:34px;line-height:34px;text-align:center;font-size:22px;background:#fff;color:#14213d;display:block;text-decoration:none';
    L.DomEvent.disableClickPropagation(b);
    b.onclick = ev => { ev.preventDefault(); navigator.geolocation && navigator.geolocation.getCurrentPosition(p => { const ll = L.latLng(p.coords.latitude, p.coords.longitude); setPin(ll); map.setView(ll, 18); }, () => { $('hint').textContent = 'GPS indisponível — toque no mapa'; }, { enableHighAccuracy: true, timeout: 10000 }); };
    return b;
  };
  gps.addTo(map);
  new ResizeObserver(() => map.invalidateSize()).observe($('map'));
}
async function loadZones() {
  try { zones = await API.req('GET', '/api/zones'); } catch (e) { zones = []; $('hint').textContent = 'Zonas indisponíveis (sem conexão)'; }
  const c = $('chips'); c.innerHTML = '';
  zones.forEach(z => {
    const b = document.createElement('button'); b.className = 'chip'; b.textContent = z.name; b.dataset.id = z.id;
    b.onclick = () => { state.zoneId = state.zoneId === z.id ? null : z.id; document.querySelectorAll('.chip').forEach(x => x.classList.toggle('sel', +x.dataset.id === state.zoneId)); updateConfirm(); };
    c.appendChild(b);
  });
}
function updateConfirm() {
  const has = state.zoneId != null || state.lat != null;
  $('confirm').disabled = !has || state.decided;
  $('hint').textContent = state.decided ? (state.finished ? 'Enviando…' : 'Aguardando fim do teste…')
    : has ? [state.zoneId != null ? zones.find(z => z.id === state.zoneId)?.name : null, state.lat != null ? 'pin marcado' : null].filter(Boolean).join(' · ')
      : 'Escolha a zona e/ou toque no mapa';
}
function decide(withLocation) {
  state.decided = true;
  if (!withLocation) { state.zoneId = null; state.lat = state.lng = null; }
  $('skip').disabled = true; updateConfirm(); maybeSubmit();
}
$('skip').onclick = () => decide(false);
$('confirm').onclick = () => decide(true);

async function maybeSubmit() {
  const s = state;
  if (!s.finished || !s.decided || s.submitted) return;
  s.submitted = true;
  const body = { ping: s.ping, jitter: s.jitter, download: s.download, upload: s.upload, zoneId: s.zoneId, lat: s.lat, lng: s.lng,
    deviceType: deviceType(), userAgent: navigator.userAgent, screen: `${screen.width}x${screen.height}@${window.devicePixelRatio}`,
    connection: navigator.connection?.effectiveType || null, target: T.name };
  const f = n => n == null ? '–' : n.toFixed(1);
  let msg = '';
  for (let i = 0; i < 3; i++) {
    try { await API.req('POST', '/api/results', body); msg = ''; break; } catch (e) { msg = 'Não foi possível salvar: ' + e.message; await sleep(1000); }
  }
  const q = quality(s);
  $('sum').innerHTML = `<b style="color:${QCOLOR[q]}">${QLABEL[q]}</b><br>Servidor: ${T.name === 'cloudflare' ? 'Cloudflare' : 'túnel ngrok (fallback)'}<br>Ping ${f(s.ping)} ms · Jitter ${f(s.jitter)} ms<br>↓ ${f(s.download)} Mbps · ↑ ${f(s.upload)} Mbps` + (msg ? `<br><span style="color:#b00020">${esc(msg)}</span>` : '');
  $('done').classList.add('show');
}
$('again').onclick = () => { $('done').classList.remove('show'); resetState(); };

initMap();
resetState();
loadZones();
