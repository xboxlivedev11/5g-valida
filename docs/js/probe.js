'use strict';
// 24/7 availability probe. One sample per wall-clock minute:
//   reachability of 3 independent destinations (Cloudflare, Google, own backend) → minute is DOWN only if all fail;
//   every SPEED_EVERY minutes also a short download/upload test against the contract minimum.
// Samples are queued in localStorage (timestamped) and uploaded when possible, so outages are recorded, not lost.
const $ = id => document.getElementById(id);
const SPEED_EVERY = 30;            // minutes between speed tests
const SPEED = { down: { maxMs: 5000, capBytes: 30 * 1024 * 1024 }, up: { maxMs: 5000, capBytes: 15 * 1024 * 1024 } };
const CFG = 'probeCfg', Q = 'probeQueue', DAY = 'probeDay', MAXQ = 30000; // ~20 days of minutes
const GOOGLE = () => `https://www.google.com/generate_204?_=${Math.random()}`;

let cfg = JSON.parse(localStorage.getItem(CFG) || 'null');
const hashKey = new URLSearchParams(location.hash.slice(1)).get('key');
if (hashKey) { history.replaceState(null, '', location.pathname); }

const readQ = () => { try { return JSON.parse(localStorage.getItem(Q)) || []; } catch (e) { return []; } };
const writeQ = q => localStorage.setItem(Q, JSON.stringify(q.length > MAXQ ? q.slice(-MAXQ) : q));
const hhmm = sec => new Date(sec * 1000).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const f1 = n => n == null ? '–' : n.toFixed(1);
function log(msg) { const p = $('plog'); const d = document.createElement('div'); d.textContent = new Date().toLocaleTimeString('pt-BR') + '  ' + msg; p.prepend(d); while (p.childNodes.length > 40) p.lastChild.remove(); }

// ---------- setup ----------
async function showSetup() {
  $('run').hidden = true; $('setup').hidden = false;
  $('pkey').value = hashKey || cfg?.key || ''; $('pname').value = cfg?.name || '';
  try {
    const zones = await API.req('GET', '/api/zones');
    $('pzone').innerHTML = '<option value="">(sem zona)</option>' + zones.map(z => `<option value="${z.id}">${esc(z.name)}</option>`).join('');
    if (cfg?.zoneId) $('pzone').value = cfg.zoneId;
  } catch (e) { $('perr').textContent = 'Zonas indisponíveis (sem conexão?)'; }
}
$('pstart').onclick = () => {
  const name = $('pname').value.trim(), key = $('pkey').value.trim();
  if (!name || !key) { $('perr').textContent = 'Preencha nome e chave'; return; }
  cfg = { pid: cfg?.pid || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)), name, key, zoneId: $('pzone').value ? +$('pzone').value : null };
  localStorage.setItem(CFG, JSON.stringify(cfg));
  start();
};
$('pstop').onclick = () => { if (confirm('Parar a sonda? As medições param até você iniciar de novo.')) { localStorage.removeItem('probeRunning'); location.reload(); } };

// ---------- wake lock (keep screen on, otherwise Android throttles/suspends the page) ----------
let wake = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; $('i-wake').textContent = 'NÃO (toque na tela)'; }); } $('i-wake').textContent = wake ? 'sim' : 'não suportado'; }
  catch (e) { $('i-wake').textContent = 'NÃO (toque na tela)'; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keepAwake(); tick(); } });
document.addEventListener('click', keepAwake);

// ---------- measurement ----------
async function reach(url, opts, tries = 2) {
  for (let i = 0; i < tries; i++) { try { await ST.probe(url, opts); return true; } catch (e) {} }
  return false;
}
let lastMin = 0, running = false, lastSpeedMin = Number(localStorage.getItem('probeLastSpeed') || 0);
async function cycle(t) {
  const T = ST.TARGETS;
  const [cf, gg, be] = await Promise.all([
    ST.ping(T.cloudflare, 6),
    reach(GOOGLE(), { noCors: true }),
    reach(T.backend.ping(), { hdr: T.backend.hdr }),
  ]);
  const s = { t, ok: cf.ok || gg || be, cf: cf.ok, gg, be, rtt: cf.ping, jit: cf.jitter, loss: cf.loss, dl: null, ul: null, nt: ST.netInfo().netType, ec: ST.netInfo().connection, err: null };
  if (!s.ok) s.err = 'sem conexão (Cloudflare, Google e backend inacessíveis)';
  if (s.ok && t / 60 - lastSpeedMin >= SPEED_EVERY) {
    const tgt = cf.ok ? T.cloudflare : be ? T.backend : null;
    if (tgt) {
      try { s.dl = await ST.down(tgt, SPEED.down); s.ul = await ST.up(tgt, SPEED.up); } catch (e) { s.err = 'velocidade: ' + e.message; }
      lastSpeedMin = t / 60; localStorage.setItem('probeLastSpeed', lastSpeedMin);
    }
  }
  return s;
}
async function tick() {
  const t = Math.floor(Date.now() / 60000) * 60;
  if (running || t === lastMin) return;
  running = true; lastMin = t;
  try {
    const s = await cycle(t);
    const q = readQ(); q.push(s); writeQ(q);
    show(s);
    await flush();
  } catch (e) { log('erro: ' + e.message); }
  finally { running = false; }
}

// ---------- upload ----------
let flushing = false;
async function flush() {
  if (flushing) return; flushing = true;
  try {
    for (let guard = 0; guard < 100; guard++) {
      const q = readQ(); if (!q.length) break;
      const batch = q.slice(0, 500);
      const r = await fetch(APP_CONFIG.API_BASE + '/api/probe', { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'x-probe-key': cfg.key, 'ngrok-skip-browser-warning': 'true' },
        body: JSON.stringify({ pid: cfg.pid, name: cfg.name, zoneId: cfg.zoneId, userAgent: navigator.userAgent, samples: batch }) });
      if (r.status === 401) { log('CHAVE INVÁLIDA — reconfigure a sonda'); showWarn(); break; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const rest = readQ(); rest.splice(0, batch.length); writeQ(rest);
    }
  } catch (e) { /* offline or backend down: keep queued */ }
  finally { flushing = false; $('i-queue').textContent = readQ().length; }
}

// ---------- UI ----------
function show(s) {
  const st = $('pstate');
  st.className = 'pbig ' + (s.ok ? 'up' : 'down');
  st.textContent = s.ok ? 'REDE OK' : 'SEM REDE';
  $('p-rtt').textContent = f1(s.rtt); $('p-loss').textContent = f1(s.loss);
  if (s.dl != null) { $('p-dl').textContent = f1(s.dl); $('p-ul').textContent = f1(s.ul); $('i-speed').textContent = `${hhmm(s.t)} — ${f1(s.dl)}↓ / ${f1(s.ul)}↑ ${s.dl < CONTRACT.down || s.ul < CONTRACT.up ? '(FORA DO CONTRATO)' : '(ok)'}`; }
  $('i-last').textContent = hhmm(s.t) + (s.ok ? '' : ' — falha');
  // today's tally (kept locally, independent of upload)
  const today = new Date().toDateString(); let d = JSON.parse(localStorage.getItem(DAY) || 'null');
  if (!d || d.day !== today) d = { day: today, up: 0, down: 0 };
  s.ok ? d.up++ : d.down++; localStorage.setItem(DAY, JSON.stringify(d));
  $('i-today').textContent = `${d.up + d.down} min medidos, ${d.down} sem rede (${f1(d.up / (d.up + d.down) * 100)}% disponível)`;
  log(`${s.ok ? 'ok' : 'FALHA'}  cf:${s.cf ? '✓' : '✗'} google:${s.gg ? '✓' : '✗'} backend:${s.be ? '✓' : '✗'}  ping ${f1(s.rtt)}  perda ${f1(s.loss)}%` + (s.dl != null ? `  ↓${f1(s.dl)} ↑${f1(s.ul)}` : ''));
  showWarn(s);
}
function showWarn(s) {
  const w = [];
  if (s && s.nt === 'wifi') w.push('⚠ Aparelho no Wi-Fi! Desligue o Wi-Fi — a sonda deve medir o 5G privado.');
  if (!wake) w.push('⚠ Tela pode desligar: toque na tela para manter a sonda ativa.');
  $('pwarn').hidden = !w.length; $('pwarn').innerHTML = w.map(esc).join('<br>');
}

function start() {
  localStorage.setItem('probeRunning', '1');
  $('setup').hidden = true; $('run').hidden = false; $('i-name').textContent = cfg.name;
  $('i-queue').textContent = readQ().length;
  keepAwake(); log('sonda iniciada');
  tick(); setInterval(tick, 5000); // checks every 5s, measures once per wall-clock minute
  setInterval(flush, 60000);
}

if (hashKey && (!cfg || cfg.key !== hashKey)) showSetup();
else if (cfg && localStorage.getItem('probeRunning')) start();
else showSetup();
