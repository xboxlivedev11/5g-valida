'use strict';
const $ = id => document.getElementById(id);
let pin = sessionStorage.getItem('pin') || '', results = [], zones = [], map, layer;
const TGT = { cloudflare: 'Cloudflare', backend: 'Túnel ngrok' };
const DEV = { phone: 'Celular', tablet: 'Tablet', desktop: 'Desktop' };
const f1 = n => n == null ? '–' : n.toFixed(1);
const fdt = s => new Date(s).toLocaleString('pt-BR');
const avg = a => { a = a.filter(x => x != null); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; };

async function login(p) {
  try { await API.req('GET', '/api/auth', undefined, p); pin = p; sessionStorage.setItem('pin', p); $('login').hidden = true; $('app').hidden = false; init(); }
  catch (e) { $('lerr').textContent = e.status === 401 || e.status === 429 ? e.message : 'Servidor indisponível'; sessionStorage.removeItem('pin'); }
}
$('go').onclick = () => login($('pin').value.trim());
$('pin').onkeydown = e => { if (e.key === 'Enter') $('go').click(); };
$('out').onclick = () => { sessionStorage.removeItem('pin'); location.reload(); };
document.querySelectorAll('.tab[data-t]').forEach(t => t.onclick = () => {
  document.querySelectorAll('.tab[data-t]').forEach(x => x.classList.toggle('sel', x === t));
  ['map', 'data', 'avail', 'zones'].forEach(k => $('t-' + k).hidden = k !== t.dataset.t);
  const own = t.dataset.t === 'zones' || t.dataset.t === 'avail';
  $('filters').hidden = own; $('stats').hidden = own;
  if (t.dataset.t === 'map') setTimeout(() => map.invalidateSize(), 50);
  if (t.dataset.t === 'avail') loadAvail();
});

async function init() {
  map = L.map('amap', { center: SANTOS.center, zoom: SANTOS.zoom, maxZoom: 21 });
  addSatellite(map); layer = L.layerGroup().addTo(map);
  ['fz', 'fd', 'ft', 'fq', 'fh', 'fp'].forEach(i => $(i).onchange = render);
  $('refresh').onclick = load;
  await load();
}
async function load() {
  try {
    [results, zones] = await Promise.all([API.req('GET', '/api/results', undefined, pin), API.req('GET', '/api/zones')]);
  } catch (e) { if (e.status === 401) { sessionStorage.removeItem('pin'); location.reload(); } return; }
  results.sort((a, b) => a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0); // offline-queued tests arrive late; order by when they ran
  const cur = $('fz').value;
  $('fz').innerHTML = '<option value="">Todas as zonas</option><option value="none">Sem zona</option>' + zones.map(z => `<option value="${z.id}">${esc(z.name)}</option>`).join('');
  $('fz').value = cur;
  render(); renderZones();
}
function filtered() {
  const z = $('fz').value, d = $('fd').value, t = $('ft').value, q = $('fq').value, h = $('fh').value, p = $('fp').value;
  return results.filter(r => {
    if (z === 'none' ? r.zoneId != null : z && String(r.zoneId) !== z) return false;
    if (d && r.deviceType !== d) return false;
    if (t && r.target !== t) return false;
    if (q && quality(r) !== q) return false;
    if (h) { const [a, b] = h.split('-').map(Number), hr = new Date(r.ts).getHours(); if (hr < a || hr >= b) return false; }
    if (p && Date.now() - new Date(r.ts) > p * 864e5) return false;
    return true;
  });
}
function render() {
  const rs = filtered();
  const c = { green: 0, yellow: 0, red: 0 }; rs.forEach(r => c[quality(r)]++);
  $('stats').innerHTML = [['Testes', rs.length], ['Download médio', f1(avg(rs.map(r => r.download))) + ' Mbps'], ['Upload médio', f1(avg(rs.map(r => r.upload))) + ' Mbps'],
    ['Ping médio', f1(avg(rs.map(r => r.ping))) + ' ms'], ['Jitter médio', f1(avg(rs.map(r => r.jitter))) + ' ms'],
    ['Perda média', f1(avg(rs.map(r => r.loss))) + ' %'], ['Falhas', rs.filter(r => r.failed).length],
    ['OK', c.green], ['Atenção', c.yellow], ['Fora do contrato', c.red], ['% dentro do contrato', rs.length ? f1((c.green + c.yellow) / rs.length * 100) + ' %' : '–']].map(([a, b]) => `<div class="stat"><b>${b}</b><span>${a}</span></div>`).join('');
  // map
  layer.clearLayers(); const pts = [];
  rs.filter(r => r.lat != null).forEach(r => {
    const col = QCOLOR[quality(r)], ll = [r.lat, r.lng]; pts.push(ll);
    L.circle(ll, { radius: 22, stroke: false, fillColor: col, fillOpacity: .28, interactive: false }).addTo(layer);
    L.circleMarker(ll, { radius: 8, color: '#fff', weight: 2, fillColor: col, fillOpacity: 1 }).addTo(layer)
      .bindPopup(`<b style="color:${col}">${r.failed ? 'FALHA' : QLABEL[quality(r)]}</b> · ${esc(r.zoneName || 'sem zona')}${r.error ? '<br>' + esc(r.error) : ''}<br>↓ ${f1(r.download)} Mbps · ↑ ${f1(r.upload)} Mbps<br>Ping ${f1(r.ping)} ms · Jitter ${f1(r.jitter)} ms · Perda ${f1(r.loss)}%<br>${esc(DEV[r.deviceType])} · ${esc(r.screen || '')} ${r.connection ? '· ' + esc(r.connection) : ''}<br>Servidor: ${esc(TGT[r.target] || 'n/d')}<br><small>${fdt(r.ts)}</small>`);
  });
  if (pts.length && !render.fitted) { map.fitBounds(pts, { padding: [40, 40], maxZoom: 18 }); render.fitted = true; }
  // tables
  const group = (key, label) => {
    const m = new Map(); rs.forEach(r => { const k = key(r); (m.get(k) || m.set(k, []).get(k)).push(r); });
    const rows = [...m.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'pt-BR', { numeric: true })).map(([k, a]) => {
      const g = a.filter(r => quality(r) === 'green').length, y = a.filter(r => quality(r) === 'yellow').length, rd = a.length - g - y;
      return `<tr><td>${esc(k)}</td><td>${a.length}</td><td>${a.filter(r => r.failed).length}</td><td>${f1(avg(a.map(r => r.download)))}</td><td>${f1(avg(a.map(r => r.upload)))}</td><td>${f1(avg(a.map(r => r.ping)))}</td><td>${f1(avg(a.map(r => r.jitter)))}</td><td>${f1(avg(a.map(r => r.loss)))}</td><td><span style="color:${QCOLOR.green}">${g}</span> / <span style="color:${QCOLOR.yellow}">${y}</span> / <span style="color:${QCOLOR.red}">${rd}</span></td></tr>`;
    }).join('');
    return `<table><tr><th>${label}</th><th>Testes</th><th>Falhas</th><th>↓ Mbps</th><th>↑ Mbps</th><th>Ping ms</th><th>Jitter ms</th><th>Perda %</th><th>OK / Atenção / Fora</th></tr>${rows || '<tr><td colspan=9>Sem dados</td></tr>'}</table>`;
  };
  $('byzone').innerHTML = group(r => r.zoneName || '(sem zona)', 'Zona');
  $('bydev').innerHTML = group(r => DEV[r.deviceType], 'Dispositivo');
  $('byhour').innerHTML = group(r => String(new Date(r.ts).getHours()).padStart(2, '0') + 'h', 'Hora');
  $('list').innerHTML = `<table><tr><th>Quando</th><th>Zona</th><th>Qual.</th><th>↓</th><th>↑</th><th>Ping</th><th>Jitter</th><th>Perda</th><th>Disp.</th><th>Servidor</th><th>Pin</th><th></th></tr>` +
    rs.slice().reverse().slice(0, 500).map(r => `<tr><td>${fdt(r.ts)}</td><td>${esc(r.zoneName || '–')}</td><td title="${esc(r.error || '')}"><i class="dot" style="background:${QCOLOR[quality(r)]}"></i>${r.failed ? '<b>FALHA</b>' : QLABEL[quality(r)]}</td><td>${f1(r.download)}</td><td>${f1(r.upload)}</td><td>${f1(r.ping)}</td><td>${f1(r.jitter)}</td><td>${f1(r.loss)}</td><td>${esc(DEV[r.deviceType])}${r.netType === 'wifi' ? ' <b style="color:#d62828">Wi-Fi!</b>' : ''}</td><td>${r.target === 'backend' ? '<b style="color:#8a5a00">⚠ ngrok</b>' : esc(TGT[r.target] || 'n/d')}</td><td>${r.lat != null ? '✓' : '–'}</td><td><button class="btn sm danger" data-del="${r.id}">Excluir</button></td></tr>`).join('') + '</table>';
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => { if (confirm('Excluir este teste?')) { await API.req('DELETE', '/api/results/' + b.dataset.del, undefined, pin); load(); } });
}
function renderZones() {
  $('zlist').innerHTML = '<table><tr><th>Nome</th><th>Testes</th><th></th></tr>' + zones.map(z => `<tr><td><input class="field" value="${esc(z.name)}" data-name="${z.id}" maxlength="60"></td><td>${results.filter(r => r.zoneId === z.id).length}</td><td><button class="btn sm" data-save="${z.id}">Salvar</button> <button class="btn sm danger" data-zdel="${z.id}">Excluir</button></td></tr>`).join('') + '</table>';
  const run = async fn => { $('zerr').textContent = ''; try { await fn(); await load(); } catch (e) { $('zerr').textContent = e.message; } };
  document.querySelectorAll('[data-save]').forEach(b => b.onclick = () => run(() => API.req('PUT', '/api/zones/' + b.dataset.save, { name: document.querySelector(`[data-name="${b.dataset.save}"]`).value }, pin)));
  document.querySelectorAll('[data-zdel]').forEach(b => b.onclick = () => confirm('Excluir esta zona? Os testes antigos mantêm o nome.') && run(() => API.req('DELETE', '/api/zones/' + b.dataset.zdel, undefined, pin)));
}
$('zadd').onclick = async () => { $('zerr').textContent = ''; try { await API.req('POST', '/api/zones', { name: $('znew').value }, pin); $('znew').value = ''; await load(); } catch (e) { $('zerr').textContent = e.message; } };
if (pin) login(pin);
