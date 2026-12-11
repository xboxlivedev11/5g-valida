'use strict';
// 5G Valida dashboard. Plain JS, no inline handlers (strict CSP). UI text in pt-BR.
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fdt = ms => ms == null ? '–' : new Date(ms).toLocaleString('pt-BR');
const fnum = (n, d = 1) => n == null ? '–' : Number(n).toFixed(d);
const fdur = ms => {
  if (ms == null) return 'em andamento';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min`;
};
const ago = ms => ms == null ? 'nunca' : fdur(Date.now() - ms) + ' atrás';

let me = null, devices = [], view = 'overview', map, gridLayer, outLayer;

// Session token in sessionStorage, sent as a Bearer header (works cross-origin: GitHub Pages -> tunnel).
const tok = () => sessionStorage.getItem('vt');
const authHdr = () => (tok() ? { Authorization: 'Bearer ' + tok() } : {});
async function api(method, url, body) {
  const r = await apiFetch(url, { method, headers: { ...authHdr(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && url !== '/api/auth/login') { showLogin(); throw new Error('sessão expirada'); }
  if (!r.ok) throw Object.assign(new Error(d.error || 'HTTP ' + r.status), { status: r.status });
  return d;
}

function table(cols, rows) {
  return `<table><tr>${cols.map(c => `<th>${esc(c)}</th>`).join('')}</tr>${rows.length ? rows.join('') : `<tr><td colspan="${cols.length}">Sem dados no período</td></tr>`}</table>`;
}

// ---------- auth ----------
function showLogin() { sessionStorage.removeItem('vt'); $('app').hidden = true; $('login').hidden = false; $('lu').focus(); }
$('login-form').addEventListener('submit', async e => {
  e.preventDefault(); $('lerr').textContent = '';
  try { const r = await api('POST', '/api/auth/login', { username: $('lu').value, password: $('lp').value }); sessionStorage.setItem('vt', r.token); $('lp').value = ''; start(); }
  catch (err) { $('lerr').textContent = err.message; }
});
$('logout').addEventListener('click', async () => { await api('POST', '/api/auth/logout').catch(() => {}); sessionStorage.removeItem('vt'); location.reload(); });

async function start() {
  try { me = await api('GET', '/api/auth/me'); } catch (e) { return; }
  $('login').hidden = true; $('app').hidden = false;
  document.body.classList.toggle('is-admin', me.role === 'admin');
  $('who').textContent = (me.display || me.username) + (me.role === 'admin' ? ' (admin)' : '');
  setRange(24);
  await loadDevices();
  show(location.hash.slice(1) || 'overview');
}

// ---------- filters ----------
const toLocal = ms => { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
function setRange(h) { $('f-to').value = toLocal(Date.now()); $('f-from').value = toLocal(Date.now() - h * 3600e3); }
function filt(extra = {}) {
  const p = new URLSearchParams({ from: +new Date($('f-from').value), to: +new Date($('f-to').value) + 59999, ...extra });
  if ($('f-device').value) p.set('device', $('f-device').value);
  if ($('f-rat').value) p.set('rat', $('f-rat').value);
  return p.toString();
}
$('f-range').addEventListener('change', e => { if (e.target.value) { setRange(+e.target.value); refresh(); } });
$('f-apply').addEventListener('click', () => { $('f-range').value = ''; refresh(); });
['f-device', 'f-rat'].forEach(id => $(id).addEventListener('change', refresh));

async function loadDevices() {
  devices = await api('GET', '/api/devices');
  const cur = $('f-device').value;
  $('f-device').innerHTML = '<option value="">Todos os dispositivos</option>' + devices.map(d => `<option value="${esc(d.id)}">${esc(d.name || d.id)}</option>`).join('');
  $('f-device').value = cur;
}
const devName = id => { const d = devices.find(x => x.id === id); return d ? (d.name || d.id) : id; };

// ---------- navigation ----------
document.querySelectorAll('[data-v]').forEach(a => a.addEventListener('click', () => show(a.dataset.v)));
function show(v) {
  if (!$('v-' + v)) v = 'overview';
  view = v; location.hash = v;
  document.querySelectorAll('main > section').forEach(s => s.hidden = s.id !== 'v-' + v);
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('sel', a.dataset.v === v));
  $('filters').hidden = ['users', 'audit', 'integrity', 'account', 'devices'].includes(v);
  refresh();
}
function refresh() { (VIEWS[view] || (() => {}))().catch(e => console.error(e)); }

// ---------- views ----------
const VIEWS = {
  async overview() {
    const [s, outs] = await Promise.all([api('GET', '/api/summary'), api('GET', '/api/outages?' + filt())]);
    await loadDevices();
    const total = outs.reduce((a, o) => a + (o.duration_ms ?? (Date.now() - o.start)), 0);
    $('ov-stats').innerHTML = [
      [s.devices, 'Dispositivos cadastrados'], [s.online, 'Enviaram nos últimos 5 min'], [s.records_24h.toLocaleString('pt-BR'), 'Medições nas últimas 24 h'],
      [outs.length, 'Quedas no período'], [fdur(total), 'Tempo total de queda (somado)'], [outs.filter(o => o.end == null).length, 'Quedas em andamento'],
    ].map(([a, b]) => `<div class="stat"><b>${esc(a)}</b><span>${esc(b)}</span></div>`).join('');
    $('ov-outages').innerHTML = outTable(outs.slice(0, 15));
    const stale = devices.filter(d => !d.revoked && (d.last_seen_ms == null || Date.now() - d.last_seen_ms > 15 * 60e3));
    $('ov-stale').innerHTML = table(['Dispositivo', 'Último envio', 'Última medição'], stale.map(d => `<tr><td>${esc(d.name || d.id)}</td><td>${ago(d.last_seen_ms)}</td><td>${fdt(d.last_record_ms)}</td></tr>`));
  },

  async map() {
    if (!map) {
      map = L.map('map', { center: [-23.9615, -46.292], zoom: 16, maxZoom: 21 });
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 18, maxZoom: 21, attribution: 'Esri, Maxar' }).addTo(map);
      gridLayer = L.layerGroup().addTo(map); outLayer = L.layerGroup().addTo(map);
      ['m-metric', 'm-cell', 'm-outages'].forEach(id => $(id).addEventListener('change', refresh));
    }
    setTimeout(() => map.invalidateSize(), 50);
    const [cov, outs] = await Promise.all([api('GET', '/api/coverage?' + filt({ cell: $('m-cell').value })), api('GET', '/api/outages?' + filt())]);
    const metric = $('m-metric').value;
    const val = c => metric === 'no_service' ? c.no_service / c.count * 100 : c[metric];
    const maxCount = Math.max(1, ...cov.cells.map(c => c.count));
    // purely visual scales (typical NR ranges), not a pass/fail threshold
    const SCALE = { rsrp: [-130, -70], rsrp_min: [-130, -70], sinr: [-5, 25], sinr_min: [-5, 25], rsrq: [-20, -5], no_service: [100, 0], count: [0, maxCount] }[metric];
    const color = v => { if (v == null) return '#888'; const t = Math.min(1, Math.max(0, (v - SCALE[0]) / (SCALE[1] - SCALE[0]))); return `hsl(${Math.round(t * 130)},85%,45%)`; };
    $('m-legend').innerHTML = `${SCALE[0]}<span class="bar" style="background:linear-gradient(90deg,hsl(0,85%,45%),hsl(65,85%,45%),hsl(130,85%,45%))"></span>${fnum(SCALE[1], 0)}`;
    gridLayer.clearLayers(); outLayer.clearLayers();
    const bounds = [];
    for (const c of cov.cells) {
      const b = [[c.s, c.w], [c.n, c.e]]; bounds.push(...b);
      const rats = Object.entries(c.rats).map(([k, n]) => `${esc(k)}: ${n}`).join(', ');
      L.rectangle(b, { weight: 0, fillColor: color(val(c)), fillOpacity: 0.65 }).addTo(gridLayer)
        .bindPopup(`<b>${c.count} amostras</b><br>RSRP med ${fnum(c.rsrp)} / mín ${fnum(c.rsrp_min)} dBm<br>SINR med ${fnum(c.sinr)} / mín ${fnum(c.sinr_min)} dB<br>RSRQ med ${fnum(c.rsrq)} dB<br>Sem serviço: ${c.no_service} (${fnum(c.no_service / c.count * 100)}%)<br>Tecnologia: ${rats || '–'}`);
    }
    if ($('m-outages').checked) for (const o of outs.filter(o => o.lat != null)) {
      L.circleMarker([o.lat, o.lng], { radius: 7, color: '#fff', weight: 2, fillColor: '#c62828', fillOpacity: 1 }).addTo(outLayer)
        .bindPopup(`<b>Queda de ${esc(o.type === 'service' ? 'rádio' : o.type === 'data' ? 'dados' : o.type)}</b><br>${esc(devName(o.device_id))}<br>${fdt(o.start)}<br>Duração: ${fdur(o.duration_ms)}`);
    }
    if (bounds.length && !VIEWS.map.fitted) { map.fitBounds(bounds, { padding: [30, 30], maxZoom: 19 }); VIEWS.map.fitted = true; }
  },

  async outages() { $('out-table').innerHTML = outTable(await api('GET', '/api/outages?' + filt())); },

  async devices() {
    await loadDevices();
    const adm = me.role === 'admin';
    $('dev-table').innerHTML = table(['Nome', 'Plataforma', 'Modelo', 'SO', 'App', 'Último envio', 'Última medição', 'Último rádio', 'Registros', 'Faltando', 'Situação', ...(adm ? [''] : [])],
      devices.map(d => {
        const r = d.last_radio;
        return `<tr><td>${esc(d.name || '–')}<br><small>${esc(d.id)}</small></td><td>${esc(d.platform)}</td><td>${esc(d.model)}</td><td>${esc(d.os)}</td><td>${esc(d.app_version)}</td>
          <td>${ago(d.last_seen_ms)}</td><td>${fdt(d.last_record_ms)}</td>
          <td>${r ? `${esc(r.rat)} PCI ${esc(r.pci ?? '–')} · ${fnum(r.rsrp)} dBm · SINR ${fnum(r.sinr)}` : '–'}</td>
          <td class="num">${d.records.toLocaleString('pt-BR')}</td><td class="num ${d.missing ? 'bad' : ''}" title="registros numerados pelo aparelho que nunca chegaram">${d.missing}</td>
          <td>${d.revoked ? '<span class="bad">revogado</span>' : 'ativo'}</td>
          ${adm ? `<td><button class="btn sm" data-ren="${esc(d.id)}">Renomear</button> <button class="btn sm danger" data-rev="${esc(d.id)}" data-to="${!d.revoked}">${d.revoked ? 'Reativar' : 'Revogar'}</button></td>` : ''}</tr>`;
      }));
    document.querySelectorAll('[data-ren]').forEach(b => b.addEventListener('click', async () => {
      const n = prompt('Novo nome do dispositivo:'); if (n) { await api('PUT', '/api/devices/' + encodeURIComponent(b.dataset.ren), { name: n }); refresh(); }
    }));
    document.querySelectorAll('[data-rev]').forEach(b => b.addEventListener('click', async () => {
      const to = b.dataset.to === 'true';
      if (confirm(to ? 'Revogar este dispositivo? Ele não poderá mais enviar dados.' : 'Reativar este dispositivo?')) { await api('PUT', '/api/devices/' + encodeURIComponent(b.dataset.rev), { revoked: to }); refresh(); }
    }));
  },

  async data() {
    const q = filt({ kind: $('d-kind').value, limit: 2000 });
    const d = await api('GET', '/api/records?' + q);
    const ci = Object.fromEntries(d.columns.map((c, i) => [c, i]));
    $('d-table').innerHTML = table(['Quando', 'Dispositivo', 'Seq', 'Tipo', 'Evento', 'Tecnologia', 'PCI', 'ARFCN', 'RSRP', 'RSRQ', 'SINR', 'RTT ms', 'Perda %', '↓ Mbps', '↑ Mbps', 'Lat', 'Lng'],
      d.rows.map(r => `<tr><td>${fdt(r[ci.ts])}</td><td>${esc(devName(r[ci.device_id]))}</td><td class="num">${r[ci.seq]}</td><td>${esc(r[ci.kind])}</td><td>${esc(r[ci.event] ?? '')}</td><td>${esc(r[ci.rat] ?? '')}</td>
        <td class="num">${r[ci.pci] ?? ''}</td><td class="num">${r[ci.arfcn] ?? ''}</td><td class="num">${fnum(r[ci.rsrp])}</td><td class="num">${fnum(r[ci.rsrq])}</td><td class="num">${fnum(r[ci.sinr])}</td>
        <td class="num">${fnum(r[ci.rtt])}</td><td class="num">${fnum(r[ci.loss])}</td><td class="num">${fnum(r[ci.dl])}</td><td class="num">${fnum(r[ci.ul])}</td><td class="num">${fnum(r[ci.lat], 6)}</td><td class="num">${fnum(r[ci.lng], 6)}</td></tr>`));
  },

  async users() {
    const us = await api('GET', '/api/users');
    $('u-table').innerHTML = table(['Usuário', 'Nome', 'Perfil', 'Criado', 'Situação', ''], us.map(u => `<tr><td>${esc(u.username)}</td><td>${esc(u.display)}</td>
      <td>${u.role === 'admin' ? 'Administrador' : 'Visualização'}</td><td>${fdt(u.created_ms)}</td><td>${u.disabled ? '<span class="bad">desativado</span>' : 'ativo'}</td>
      <td>${u.username === me.username ? '' : `<button class="btn sm" data-role="${esc(u.username)}" data-to="${u.role === 'admin' ? 'viewer' : 'admin'}">${u.role === 'admin' ? 'Tornar visualização' : 'Tornar admin'}</button>
        <button class="btn sm" data-pw="${esc(u.username)}">Redefinir senha</button>
        <button class="btn sm" data-dis="${esc(u.username)}" data-to="${!u.disabled}">${u.disabled ? 'Ativar' : 'Desativar'}</button>
        <button class="btn sm danger" data-del="${esc(u.username)}">Excluir</button>`}</td></tr>`));
    const run = async fn => { $('u-err').textContent = ''; try { await fn(); refresh(); } catch (e) { $('u-err').textContent = e.message; } };
    const put = (u, b) => api('PUT', '/api/users/' + encodeURIComponent(u), b);
    document.querySelectorAll('[data-role]').forEach(b => b.addEventListener('click', () => run(() => put(b.dataset.role, { role: b.dataset.to }))));
    document.querySelectorAll('[data-dis]').forEach(b => b.addEventListener('click', () => run(() => put(b.dataset.dis, { disabled: b.dataset.to === 'true' }))));
    document.querySelectorAll('[data-pw]').forEach(b => b.addEventListener('click', () => { const p = prompt('Nova senha (mín. 10 caracteres):'); if (p) run(() => put(b.dataset.pw, { password: p })); }));
    document.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => confirm(`Excluir o usuário ${b.dataset.del}?`) && run(() => api('DELETE', '/api/users/' + encodeURIComponent(b.dataset.del)))));
  },

  async audit() {
    const a = await api('GET', '/api/audit');
    $('a-table').innerHTML = table(['Quando', 'Usuário', 'Ação', 'Detalhe'], a.map(x => `<tr><td>${fdt(x.ts)}</td><td>${esc(x.username ?? '–')}</td><td>${esc(x.action)}</td><td>${esc(x.detail)}</td></tr>`));
  },
  async integrity() {}, async account() {},

  // continuous-test sessions, replayed from the signed per-minute records
  async stability() {
    const recs = await api('GET', '/api/stability?' + filt());
    const sessions = new Map();
    for (const r of recs) {
      const k = r.data.session; if (!k) continue;
      const s = sessions.get(k) || sessions.set(k, { id: k, device_id: r.device_id, chunks: [], summary: null, start: null, interval: r.data.interval_ms, load: r.data.load }).get(k);
      if (r.data.test === 'stability') s.chunks.push(r);
      if (r.data.test === 'stability_summary') s.summary = r.data;
      if (r.data.test === 'stability_start' || s.start == null || r.ts < s.start) s.start = Math.min(s.start ?? r.ts, r.ts);
    }
    const list = [...sessions.values()].sort((a, b) => b.start - a.start);
    VIEWS.stability.list = list;
    $('st-table').innerHTML = table(['Início', 'Dispositivo', 'Duração', 'Intervalo', 'Carga', 'Amostras', 'Perda %', 'Quedas', 'Maior lacuna', 'p50 ms', 'p95 ms', 'Máx ms', 'Jitter ms', 'Vazão média', ''],
      list.map((s, i) => {
        const st = s.summary?.stats || sessionStats(s);
        return `<tr><td>${fdt(s.start)}</td><td>${esc(devName(s.device_id))}</td><td>${s.summary ? fdur(s.summary.duration_s * 1000) : '<span class="bad">sem encerramento</span>'}</td><td>${s.interval} ms</td><td>${esc(s.load === 'down' ? 'download' : s.load === 'up' ? 'upload' : '–')}</td>
          <td class="num">${st.n}</td><td class="num">${fnum(st.loss)}</td><td class="num">${st.drops}</td><td class="num">${fnum(st.longestGapMs / 1000)} s</td><td class="num">${fnum(st.p50)}</td><td class="num">${fnum(st.p95)}</td><td class="num">${fnum(st.max)}</td><td class="num">${fnum(st.jitter)}</td><td class="num">${st.dlAvg != null ? fnum(st.dlAvg) + ' Mbps' : '–'}</td>
          <td><button class="btn sm" data-st="${i}">Ver gráfico</button></td></tr>`;
      }));
    document.querySelectorAll('[data-st]').forEach(b => b.addEventListener('click', () => showSession(VIEWS.stability.list[+b.dataset.st])));
  },
};

function sessionSamples(s) {
  const samples = [], mbps = [];
  for (const c of s.chunks.slice().sort((a, b) => a.ts - b.ts)) {
    for (const [dt, rtt] of c.data.samples || []) samples.push({ t: c.ts + dt, rtt });
    (c.data.mbps || []).forEach((v, i) => mbps.push({ t: c.ts + (i + 1) * 1000, v }));
  }
  samples.sort((a, b) => a.t - b.t);
  return { samples, mbps };
}
function sessionStats(s) { const { samples, mbps } = sessionSamples(s); return TSChart.stats(samples, s.interval, mbps.map(m => m.v)); }
let stCharts = [];
function showSession(s) {
  stCharts.forEach(c => c.destroy()); stCharts = [];
  const { samples, mbps } = sessionSamples(s);
  $('st-detail').hidden = false;
  $('st-title').textContent = `${devName(s.device_id)} · ${fdt(s.start)} · intervalo ${s.interval} ms`;
  const lat = TSChart.create($('st-lat'), { unit: 'ms', label: 'Latência até a Cloudflare', height: 220 });
  lat.set(samples.filter(x => x.rtt != null).map(x => ({ t: x.t, v: x.rtt })), samples.filter(x => x.rtt == null).map(x => x.t));
  stCharts.push(lat);
  $('st-tp').hidden = !mbps.length;
  if (mbps.length) { const tp = TSChart.create($('st-tp'), { unit: 'Mbps', losses: false, label: s.load === 'up' ? 'Vazão de upload por segundo' : 'Vazão de download por segundo', height: 180 }); tp.set(mbps, []); stCharts.push(tp); }
  $('st-detail').scrollIntoView({ behavior: 'smooth' });
}

function outTable(outs) {
  return table(['Início', 'Fim', 'Duração', 'Tipo', 'Dispositivo', 'Última célula', 'Local'], outs.map(o => {
    const c = o.last_cell;
    return `<tr><td>${fdt(o.start)}</td><td>${o.end ? fdt(o.end) : '<span class="bad">em andamento</span>'}</td><td>${fdur(o.duration_ms)}</td>
      <td>${esc(o.type === 'service' ? 'rádio' : o.type === 'data' ? 'dados' : o.type)}</td><td>${esc(o.device || o.device_id)}</td>
      <td>${c ? `${esc(c.rat ?? '')} PCI ${esc(c.pci ?? '–')} ${c.rsrp != null ? fnum(c.rsrp) + ' dBm' : ''}` : '–'}</td>
      <td>${o.lat != null ? `${fnum(o.lat, 5)}, ${fnum(o.lng, 5)}` : '–'}</td></tr>`;
  }));
}

// ---------- web collector link (admin) ----------
$('web-show').addEventListener('click', async () => {
  const { token } = await api('GET', '/api/enroll-token');
  $('web-link').value = new URL('index.html', location.href).href + '#token=' + encodeURIComponent(token);
});
$('web-copy').addEventListener('click', () => { if ($('web-link').value) { $('web-link').select(); navigator.clipboard?.writeText($('web-link').value); } });

// ---------- forms ----------
$('d-load').addEventListener('click', refresh);
$('d-csv').addEventListener('click', async () => {
  const r = await apiFetch('/api/records.csv?' + filt({ kind: $('d-kind').value, limit: 200000 }), { headers: authHdr() });
  if (!r.ok) return alert('Falha ao exportar: HTTP ' + r.status);
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(await r.blob()), download: '5g-valida.csv' });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});
$('u-form').addEventListener('submit', async e => {
  e.preventDefault(); $('u-err').textContent = '';
  try { await api('POST', '/api/users', { username: $('u-name').value, display: $('u-display').value || null, role: $('u-role').value, password: $('u-pw').value }); e.target.reset(); refresh(); }
  catch (err) { $('u-err').textContent = err.message; }
});
$('i-run').addEventListener('click', async () => {
  $('i-out').innerHTML = '<p>Verificando…</p>';
  try {
    const r = await api('POST', '/api/ledger/verify');
    $('i-out').innerHTML = `<p class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓ Íntegro' : '✗ Problemas encontrados'} — ${r.entries} envios verificados.</p>
      <p class="note">Hash atual da cadeia: <code>${esc(r.head || '–')}</code><br>Guarde este valor (ex.: em ata ou e-mail): ele prova o estado do banco nesta data.</p>` +
      (r.problems.length ? table(['Entrada', 'Problema'], r.problems.map(p => `<tr><td>${p.id}</td><td>${esc(p.problem)}</td></tr>`)) : '');
  } catch (e) { $('i-out').innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
});
$('pw-form').addEventListener('submit', async e => {
  e.preventDefault(); $('pw-err').textContent = '';
  try { await api('POST', '/api/auth/password', { current: $('pw-cur').value, new: $('pw-new').value }); e.target.reset(); $('pw-err').textContent = 'Senha alterada.'; }
  catch (err) { $('pw-err').textContent = err.message; }
});

start().catch(() => showLogin()); // /api/auth/me answers 401 when logged out, which shows the login form
