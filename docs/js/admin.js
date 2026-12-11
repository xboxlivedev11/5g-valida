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

let me = null, devices = [], view = 'overview', map, gridLayer, dotLayer, outLayer;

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
// ---------- coverage map overlays ----------
// Two overlays at once: 1st = square fill (blue ramp), 2nd = dot in the square (orange ramp).
// Ramps are one hue light→dark = less→more (validated ordinal ramps). Bins are a visual scale only, not a verdict.
const RAMP1 = ['#84b9f3', '#519ced', '#257de0', '#1b64be', '#0e3d7e'];
const RAMP2 = ['#f7a072', '#f47230', '#d2581c', '#a8410f', '#6e2a06'];
const MAP_METRICS = {
  rtt: { label: 'Latência mediana (ms)', bins: [20, 40, 80, 150] },
  rtt_p95: { label: 'Latência p95 (ms)', bins: [20, 40, 80, 150] },
  loss: { label: 'Perda de pacotes média (%)', bins: [0.1, 1, 3, 10] },
  drops: { label: 'Quedas curtas (nº; 3+ pings seguidos perdidos)', bins: [1, 2, 5, 10] },
  dl: { label: 'Download mediano (Mbps)', bins: [10, 30, 100, 300] },
  dl_min: { label: 'Download mínimo (Mbps)', bins: [10, 30, 100, 300] },
  ul: { label: 'Upload mediano (Mbps)', bins: [3, 6, 20, 50] },
  ul_min: { label: 'Upload mínimo (Mbps)', bins: [3, 6, 20, 50] },
  spd: { label: 'Velocidade mediana do aparelho (km/h)', bins: [5, 10, 20, 40] },
  no_data: { label: 'Quedas de dados (nº)', bins: [1, 2, 5, 10] },
  rsrp: { label: 'RSRP mediano (dBm)', bins: [-110, -100, -90, -80] },
  rsrp_min: { label: 'RSRP mínimo (dBm)', bins: [-110, -100, -90, -80] },
  sinr: { label: 'SINR mediano (dB)', bins: [0, 5, 13, 20] },
  sinr_min: { label: 'SINR mínimo (dB)', bins: [0, 5, 13, 20] },
  rsrq: { label: 'RSRQ mediano (dB)', bins: [-15, -12, -9, -6] },
  no_service: { label: '% amostras de rádio sem serviço', bins: [1, 5, 20, 50] },
  n_active: { label: 'Nº de medições de desempenho', bins: null },
  count: { label: 'Nº de amostras de rádio', bins: null },
};
function metricVal(k, c) {
  if (k === 'no_service') return c.count ? c.no_service / c.count * 100 : null;
  if (k === 'drops') return c.pings ? c.drops : null;
  if (k === 'no_data') return c.n_active || c.no_data ? c.no_data : null;
  if (k === 'count' || k === 'n_active') return c[k] || null;
  return c[k] ?? null;
}
function binsFor(k, cells) {
  const m = MAP_METRICS[k];
  if (m.bins) return m.bins;
  const v = cells.map(c => metricVal(k, c)).filter(x => x != null).sort((a, b) => a - b); // counts: quintiles of what is on screen
  if (!v.length) return [1, 2, 3, 4];
  return [0.2, 0.4, 0.6, 0.8].map(p => v[Math.min(v.length - 1, Math.floor(v.length * p))]);
}
function binIndex(bins, v) { if (v == null || Number.isNaN(v)) return -1; let i = 0; while (i < bins.length && v >= bins[i]) i++; return i; }
function legendHtml(k, bins, ramp, shape) {
  const f = x => fnum(x, Math.abs(x) < 1 && x !== 0 ? 1 : 0);
  const labels = ramp.map((_, i) => i === 0 ? `< ${f(bins[0])}` : i === ramp.length - 1 ? `≥ ${f(bins[i - 1])}` : `${f(bins[i - 1])}–${f(bins[i])}`);
  return `<div class="lg"><b>${shape === 'sq' ? 'Camada 1 (quadrado)' : 'Camada 2 (ponto)'}: ${esc(MAP_METRICS[k].label)}</b>`
    + ramp.map((c, i) => `<span class="it"><span class="sw ${shape}" style="background:${c}"></span>${labels[i]}</span>`).join('') + '</div>';
}
function cellPopup(c) {
  const rats = Object.entries(c.rats || {}).map(([k, n]) => `${esc(k)}: ${n}`).join(', ');
  return `<b>Medições de desempenho: ${c.n_active}</b>${c.pings ? ` · pings: ${c.pings} (${c.lost} perdidos)` : ''}<br>Latência mediana ${fnum(c.rtt)} ms · p95 ${fnum(c.rtt_p95)} ms<br>Perda ${fnum(c.loss)}% · quedas curtas: ${c.drops}<br>Velocidade mediana: ${c.spd != null ? fnum(c.spd, 0) + ' km/h' : '–'}`
    + `<br>Download med ${fnum(c.dl)} / mín ${fnum(c.dl_min)} Mbps<br>Upload med ${fnum(c.ul)} / mín ${fnum(c.ul_min)} Mbps<br>Quedas de dados: ${c.no_data}`
    + (c.count ? `<hr><b>Amostras de rádio: ${c.count}</b><br>RSRP med ${fnum(c.rsrp)} / mín ${fnum(c.rsrp_min)} dBm<br>SINR med ${fnum(c.sinr)} / mín ${fnum(c.sinr_min)} dB<br>RSRQ med ${fnum(c.rsrq)} dB<br>Sem serviço: ${c.no_service} (${fnum(c.no_service / c.count * 100)}%)<br>Tecnologia: ${rats || '–'}` : '');
}
const DROP_ICON = L.divIcon({ className: 'drop-ic', html: '<span></span>', iconSize: [10, 10], iconAnchor: [5, 5] });
const OUT_ICON = L.divIcon({ className: 'out-ic', html: '<span>!</span>', iconSize: [18, 18], iconAnchor: [9, 9] });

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
      const base = {
        street: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 19, maxZoom: 21, attribution: 'Esri' }),
        sat: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 19, maxZoom: 21, attribution: 'Esri, Maxar' }),
      };
      const setBase = () => { Object.values(base).forEach(l => map.removeLayer(l)); base[$('m-base').value].addTo(map).bringToBack(); };
      gridLayer = L.layerGroup().addTo(map); dotLayer = L.layerGroup().addTo(map); outLayer = L.layerGroup().addTo(map);
      const opts = Object.entries(MAP_METRICS).map(([k, m]) => `<option value="${k}">${esc(m.label)}</option>`).join('');
      $('m-l1').innerHTML = opts; $('m-l2').innerHTML = '<option value="">nenhuma</option>' + opts;
      for (const [id, def] of [['m-l1', 'rtt'], ['m-l2', 'loss'], ['m-base', 'sat'], ['m-cell', '10']]) {
        $(id).value = localStorage.getItem('vm.' + id) ?? def;
        $(id).addEventListener('change', () => { localStorage.setItem('vm.' + id, $(id).value); id === 'm-base' ? setBase() : refresh(); });
      }
      $('m-outages').addEventListener('change', refresh); $('m-vis').addEventListener('change', refresh);
      setBase();
    }
    setTimeout(() => map.invalidateSize(), 50);
    const [cov, outs] = await Promise.all([api('GET', '/api/coverage?' + filt({ cell: $('m-cell').value, ...($('m-vis').checked ? { visible: 1 } : {}) })), api('GET', '/api/outages?' + filt())]);
    const k1 = $('m-l1').value, k2 = $('m-l2').value;
    const b1 = binsFor(k1, cov.cells), b2 = k2 ? binsFor(k2, cov.cells) : null;
    gridLayer.clearLayers(); dotLayer.clearLayers(); outLayer.clearLayers();
    const bounds = [];
    for (const c of cov.cells) {
      const b = [[c.s, c.w], [c.n, c.e]]; bounds.push(...b);
      const v1 = metricVal(k1, c), i1 = binIndex(b1, v1);
      const popup = cellPopup(c);
      // first overlay: the square. No value for this metric there = gray outline only (location known, metric not measured)
      L.rectangle(b, i1 < 0 ? { weight: 1, color: '#8a8a8a', dashArray: '3 3', fill: true, fillOpacity: 0 } : { weight: 0, fillColor: RAMP1[i1], fillOpacity: 0.8 })
        .addTo(gridLayer).bindPopup(popup);
      // second overlay: a dot in the middle of the square, with a white ring so it separates from the fill
      if (k2) {
        const i2 = binIndex(b2, metricVal(k2, c));
        if (i2 >= 0) L.circle([(c.s + c.n) / 2, (c.w + c.e) / 2], { radius: cov.cell_m * 0.28, weight: 2, color: '#ffffff', fillColor: RAMP2[i2], fillOpacity: 1 })
          .addTo(dotLayer).bindPopup(popup);
      }
    }
    if ($('m-outages').checked) for (const d of cov.drops || []) {
      L.marker([d.lat, d.lng], { icon: DROP_ICON, zIndexOffset: 900 }).addTo(outLayer)
        .bindPopup(`<b>Queda curta</b><br>${esc(devName(d.device_id))}<br>${fdt(d.ts)}<br>${d.lost} pings seguidos sem resposta${d.ms != null ? ` (${fdur(d.ms)})` : ''}${d.page_hidden ? '<br><b>Página em segundo plano</b> durante a queda: pode ter sido o navegador/sistema' : '<br>Página visível durante a queda'}`);
    }
    const outsShown = $('m-vis').checked ? outs.filter(o => pageCtx(o).ok) : outs;
    if ($('m-outages').checked) for (const o of outsShown) {
      // moving devices: draw the path driven while the connection was down, from where it started to where it came back
      const path = (o.track || []).map(p => [p[1], p[2]]);
      if (o.lat != null) path.unshift([o.lat, o.lng]);
      if (o.end_lat != null) path.push([o.end_lat, o.end_lng]);
      if (path.length > 1) L.polyline(path, { color: '#dc3c3d', weight: 4, opacity: 0.9, dashArray: '8 6' }).addTo(outLayer)
        .bindPopup(`<b>Trajeto durante a queda</b><br>${esc(devName(o.device_id))}<br>${fdt(o.start)} · ${fdur(o.duration_ms)}${o.speed ? `<br>Velocidade média ${fnum(o.speed.avg, 0)} km/h` : ''}`);
    }
    if ($('m-outages').checked) for (const o of outsShown.filter(o => o.lat != null)) {
      L.marker([o.lat, o.lng], { icon: OUT_ICON, zIndexOffset: 1000 }).addTo(outLayer)
        .bindPopup(`<b>Queda de ${esc(o.type === 'service' ? 'rádio' : o.type === 'data' ? 'dados' : o.type)}</b><br>${esc(devName(o.device_id))}<br>${fdt(o.start)}<br>Duração: ${fdur(o.duration_ms)}<br>Página: ${esc(pageCtx(o).text)}`);
    }
    $('m-legend').innerHTML = legendHtml(k1, b1, RAMP1, 'sq') + (k2 ? legendHtml(k2, b2, RAMP2, 'dot') : '')
      + `<div class="lg"><span class="sw sq none"></span>sem medição desta métrica</div>`
      + ($('m-outages').checked ? `<div class="lg"><span class="sw out"></span>início de queda (rádio ou dados)</div><div class="lg"><span class="sw path"></span>trajeto durante a queda</div><div class="lg"><span class="sw drop"></span>queda curta (3+ pings perdidos seguidos)</div>` : '');
    if (bounds.length && !VIEWS.map.fitted) { map.fitBounds(bounds, { padding: [30, 30], maxZoom: 19 }); VIEWS.map.fitted = true; }
  },

  async outages() {
    if (!VIEWS.outages.wired) { VIEWS.outages.wired = true; $('out-vis').addEventListener('change', refresh); }
    const [outs, gaps] = await Promise.all([api('GET', '/api/outages?' + filt()), api('GET', '/api/gaps?' + filt())]);
    $('out-table').innerHTML = outTable(outs);
    const EV = { app_closed: 'coletor fechado / página não aberta', app_paused: 'app pausado pelo sistema', page_closed: 'página fechada', page_state: 'mudança de estado da página' };
    const RS = { visibility_hidden: 'foi para segundo plano', visibility_visible: 'voltou para a frente', freeze: 'congelada pelo sistema', resume: 'descongelada', online: 'sistema voltou a ter rede', offline: 'sistema ficou sem rede', pageshow: 'página aberta' };
    $('gap-table').innerHTML = table(['Quando', 'Dispositivo', 'O que aconteceu', 'Duração'], gaps.map(g => `<tr><td>${fdt(g.ts)}</td><td>${esc(devName(g.device_id))}</td><td>${esc(EV[g.event] || g.event)}${g.reason ? ': ' + esc(RS[g.reason] || g.reason) : ''}</td><td>${g.ms != null ? fdur(g.ms) : '–'}</td></tr>`));
  },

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
    $('st-table').innerHTML = table(['Início', 'Dispositivo', 'Duração', 'Intervalo', 'Carga', 'Amostras', 'Perda %', 'Perda % c/ página visível', 'Em 2º plano', 'Quedas', 'Maior lacuna', 'p50 ms', 'p95 ms', 'Máx ms', 'Jitter ms', 'Vazão média', ''],
      list.map((s, i) => {
        const st = s.summary?.stats || sessionStats(s);
        return `<tr><td>${fdt(s.start)}</td><td>${esc(devName(s.device_id))}</td><td>${s.summary ? fdur(s.summary.duration_s * 1000) : '<span class="bad">sem encerramento</span>'}</td><td>${s.interval} ms</td><td>${esc(s.load === 'down' ? 'download' : s.load === 'up' ? 'upload' : '–')}</td>
          <td class="num">${st.n}</td><td class="num">${fnum(st.loss)}</td><td class="num">${fnum(st.lossVisible)}</td><td class="num">${st.hiddenS != null ? fdur(st.hiddenS * 1000) : '–'}</td><td class="num">${st.drops}</td><td class="num">${fnum(st.longestGapMs / 1000)} s</td><td class="num">${fnum(st.p50)}</td><td class="num">${fnum(st.p95)}</td><td class="num">${fnum(st.max)}</td><td class="num">${fnum(st.jitter)}</td><td class="num">${st.dlAvg != null ? fnum(st.dlAvg) + ' Mbps' : '–'}</td>
          <td><button class="btn sm" data-st="${i}">Ver gráfico</button></td></tr>`;
      }));
    document.querySelectorAll('[data-st]').forEach(b => b.addEventListener('click', () => showSession(VIEWS.stability.list[+b.dataset.st])));
  },
};

function sessionSamples(s) {
  const samples = [], mbps = [], pauses = [];
  for (const c of s.chunks.slice().sort((a, b) => a.ts - b.ts)) {
    for (const [dt, rtt, f] of c.data.samples || []) samples.push({ t: c.ts + dt, rtt, f: f || 0 });
    (c.data.mbps || []).forEach((v, i) => mbps.push({ t: c.ts + (i + 1) * 1000, v }));
    for (const [dt, dur] of c.data.pauses || []) pauses.push([c.ts + dt, c.ts + dt + dur]);
  }
  samples.sort((a, b) => a.t - b.t);
  return { samples, mbps, pauses };
}
function sessionStats(s) { const { samples, mbps } = sessionSamples(s); return TSChart.stats(samples, s.interval, mbps.map(m => m.v)); }
let stCharts = [];
function showSession(s) {
  stCharts.forEach(c => c.destroy()); stCharts = [];
  const { samples, mbps, pauses } = sessionSamples(s);
  $('st-detail').hidden = false;
  $('st-title').textContent = `${devName(s.device_id)} · ${fdt(s.start)} · intervalo ${s.interval} ms`;
  const lat = TSChart.create($('st-lat'), { unit: 'ms', label: 'Latência até a Cloudflare', height: 220, gapMs: s.interval * 4 });
  lat.set(samples.filter(x => x.rtt != null).map(x => ({ t: x.t, v: x.rtt })), samples.filter(x => x.rtt == null).map(x => x.t), pauses, TSChart.hiddenRanges(samples, s.interval));
  stCharts.push(lat);
  $('st-tp').hidden = !mbps.length;
  if (mbps.length) { const tp = TSChart.create($('st-tp'), { unit: 'Mbps', losses: false, label: s.load === 'up' ? 'Vazão de upload por segundo' : 'Vazão de download por segundo', height: 180, gapMs: 4000 }); tp.set(mbps, [], pauses, TSChart.hiddenRanges(samples, s.interval)); stCharts.push(tp); }
  $('st-detail').scrollIntoView({ behavior: 'smooth' }); setTimeout(() => { $('st-table').scrollLeft = 0; }, 400);
}

// Page context of an outage: was the collector page in the foreground? (web collector only; native apps have none)
function pageCtx(o) {
  const p = o.page, d = o.page_during;
  if (!p && !d) return { ok: true, text: '–' };
  const parts = [];
  const hidden = (p && p.visible === false) || (d && d.hidden_s > 0), paused = d && d.paused_s > 0;
  parts.push(hidden ? 'em segundo plano' + (d && d.hidden_s ? ` (${fdur(d.hidden_s * 1000)})` : '') : 'visível');
  if (paused) parts.push(`app pausado ${fdur(d.paused_s * 1000)}`);
  if ((p && p.online === false) || (d && d.offline_s > 0)) parts.push('sistema sem rede');
  return { ok: !hidden && !paused, text: parts.join(' · ') };
}
function outTable(outs) {
  if ($('out-vis')?.checked) outs = outs.filter(o => pageCtx(o).ok);
  return table(['Início', 'Fim', 'Duração', 'Tipo', 'Página do coletor', 'Dispositivo', 'Última célula', 'Local'], outs.map(o => {
    const c = o.last_cell;
    return `<tr><td>${fdt(o.start)}</td><td>${o.end ? fdt(o.end) : '<span class="bad">em andamento</span>'}</td><td>${fdur(o.duration_ms)}</td>
      <td>${esc(o.type === 'service' ? 'rádio' : o.type === 'data' ? 'dados' : o.type)}</td><td class="${pageCtx(o).ok ? '' : 'warnc'}">${esc(pageCtx(o).text)}</td><td>${esc(o.device || o.device_id)}</td>
      <td>${c ? `${esc(c.rat ?? '')} PCI ${esc(c.pci ?? '–')} ${c.rsrp != null ? fnum(c.rsrp) + ' dBm' : ''}` : '–'}</td>
      <td>${o.lat != null ? `${fnum(o.lat, 5)}, ${fnum(o.lng, 5)}` : '–'}</td></tr>`;
  }));
}

// ---------- web collector link (admin) ----------
$('web-show').addEventListener('click', async () => {
  const { token } = await api('GET', '/api/enroll-token');
  $('web-link').value = new URL('index.html', location.href).href + '#token=' + encodeURIComponent(token);
  $('auto-link').value = $('web-link').value + '&auto=1&name=NOME';
});
$('auto-copy').addEventListener('click', () => { if ($('auto-link').value) { $('auto-link').select(); navigator.clipboard?.writeText($('auto-link').value); } });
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
