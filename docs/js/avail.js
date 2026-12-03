'use strict';
// Admin "Disponibilidade" tab: SLA (availability) from the 24/7 probe samples. Uses $, pin, f1, esc, fdt from admin.js/common.js.
let availData = null;
(function initMonths() {
  const sel = $('amonth'), d = new Date();
  for (let i = 0; i < 12; i++) {
    const m = new Date(d.getFullYear(), d.getMonth() - i, 1);
    sel.add(new Option(m.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }), `${m.getFullYear()}-${m.getMonth()}`));
  }
  sel.onchange = loadAvail; $('aprobe').onchange = renderAvail; $('arefresh').onclick = loadAvail;
  $('acopy').onclick = () => { $('alink').select(); navigator.clipboard?.writeText($('alink').value); $('acopy').textContent = 'Copiado'; };
})();

async function loadAvail() {
  const [y, m] = $('amonth').value.split('-').map(Number);
  const from = new Date(y, m, 1), to = new Date(Math.min(Date.now(), +new Date(y, m + 1, 1)));
  try {
    const [d, k] = await Promise.all([
      API.req('GET', `/api/probe/samples?from=${from.toISOString()}&to=${to.toISOString()}`, undefined, pin),
      API.req('GET', '/api/probe/key', undefined, pin)]);
    availData = { ...d, from, to };
    $('alink').value = new URL('probe.html', location.href).href + '#key=' + encodeURIComponent(k.key);
  } catch (e) { $('astats').innerHTML = `<div class="err">${esc(e.message)}</div>`; return; }
  const cur = $('aprobe').value, ids = Object.keys(availData.probes).sort((a, b) => (availData.probes[b].lastSeen || '').localeCompare(availData.probes[a].lastSeen || ''));
  $('aprobe').innerHTML = ids.map(id => `<option value="${id}">${esc(availData.probes[id].name)}</option>`).join('') || '<option value="">(nenhuma sonda ainda)</option>';
  if (ids.includes(cur)) $('aprobe').value = cur;
  renderAvail();
}

function outagesOf(ss) {
  const out = []; let cur = null;
  for (const s of ss) {
    if (!s.ok) {
      if (cur && s.t - cur.last <= 120) { cur.last = s.t; cur.n++; }
      else { cur = { start: s.t, last: s.t, n: 1, partial: 0 }; out.push(cur); }
    }
  }
  return out;
}

function renderAvail() {
  const D = availData; if (!D) return;
  const pid = $('aprobe').value, ss = D.samples.filter(s => s.pid === pid);
  const fmtMin = n => n < 60 ? `${n} min` : `${Math.floor(n / 60)} h ${n % 60} min`;
  const pct = (a, b) => b ? a / b * 100 : null;
  // probes status
  $('aprobes').innerHTML = '<table><tr><th>Sonda</th><th>Zona</th><th>Último contato</th><th>Situação</th></tr>' + Object.values(D.probes).map(p => {
    const age = (Date.now() - Date.parse(p.lastSeen)) / 60000;
    return `<tr><td>${esc(p.name)}</td><td>${esc(p.zoneName || '–')}</td><td>${fdt(p.lastSeen)}</td><td>${age < 3 ? '<b style="color:#1a9c4a">ativa</b>' : `<b style="color:#d62828">sem contato há ${fmtMin(Math.round(age))}</b>`}</td></tr>`;
  }).join('') + '</table>';
  if (!ss.length) { $('astats').innerHTML = '<div class="stat"><b>–</b><span>Sem medições da sonda neste mês</span></div>'; $('aout').innerHTML = $('aday').innerHTML = ''; return; }

  const down = ss.filter(s => !s.ok).length, measured = ss.length, up = measured - down;
  const av = pct(up, measured), slaOk = av >= CONTRACT.sla;
  const startT = Math.max(D.from / 1000, ss[0].t), elapsed = Math.max(measured, Math.floor((D.to / 1000 - startT) / 60) + 1);
  const sp = ss.filter(s => s.dl != null), spBad = sp.filter(s => s.dl < CONTRACT.down || s.ul < CONTRACT.up);
  const outs = outagesOf(ss), allowed = Math.floor(measured * (100 - CONTRACT.sla) / 100);
  $('astats').innerHTML = [
    [`${f1(av)}%`, `Disponibilidade — ${slaOk ? 'dentro do SLA' : '<strong style="color:#d62828">SLA VIOLADO</strong>'} (${CONTRACT.sla}%)`, slaOk ? '#1a9c4a' : '#d62828'],
    [fmtMin(down), `Sem rede (limite do SLA até agora: ${fmtMin(allowed)})`],
    [outs.length, 'Quedas'],
    [outs.length ? fmtMin(Math.max(...outs.map(o => o.n))) : '–', 'Maior queda'],
    [`${f1(pct(measured, elapsed))}%`, `Cobertura de dados (${fmtMin(measured)} medidos de ${fmtMin(elapsed)})`],
    [`${spBad.length} / ${sp.length}`, `Testes de velocidade fora do contrato (<${CONTRACT.down}↓ ou <${CONTRACT.up}↑)`],
    [`${f1(avg(sp.map(s => s.dl)))} / ${f1(avg(sp.map(s => s.ul)))}`, 'Velocidade média ↓/↑ Mbps'],
    [`${f1(avg(ss.map(s => s.rtt)))} ms`, 'Ping médio'],
  ].map(([a, b, c]) => `<div class="stat"><b${c ? ` style="color:${c}"` : ''}>${a}</b><span>${b}</span></div>`).join('');

  $('aout').innerHTML = '<table><tr><th>Início</th><th>Fim</th><th>Duração</th></tr>' +
    (outs.slice().reverse().map(o => `<tr><td>${fdt(o.start * 1000)}</td><td>${fdt((o.last + 60) * 1000)}</td><td>${fmtMin(o.n)}</td></tr>`).join('') || '<tr><td colspan=3>Nenhuma queda registrada 🎉</td></tr>') + '</table>';

  const days = new Map();
  for (const s of ss) { const k = new Date(s.t * 1000).toLocaleDateString('pt-BR'); (days.get(k) || days.set(k, []).get(k)).push(s); }
  $('aday').innerHTML = '<table><tr><th>Dia</th><th>Min. medidos</th><th>Sem rede</th><th>Disponib.</th><th>Quedas</th><th>Ping médio</th><th>Perda média</th><th>Vel. testes</th><th>Fora contrato</th><th>↓ mín / méd</th><th>↑ mín / méd</th></tr>' +
    [...days.entries()].reverse().map(([k, a]) => {
      const dn = a.filter(s => !s.ok).length, p = pct(a.length - dn, a.length), v = a.filter(s => s.dl != null);
      const bad = v.filter(s => s.dl < CONTRACT.down || s.ul < CONTRACT.up).length, mn = x => x.length ? Math.min(...x) : null;
      return `<tr><td>${k}</td><td>${a.length}</td><td>${dn}</td><td style="color:${p >= CONTRACT.sla ? '#1a9c4a' : '#d62828'}"><b>${f1(p)}%</b></td><td>${outagesOf(a).length}</td><td>${f1(avg(a.map(s => s.rtt)))}</td><td>${f1(avg(a.map(s => s.loss)))}</td><td>${v.length}</td><td style="color:${bad ? '#d62828' : ''}">${bad}</td><td>${f1(mn(v.map(s => s.dl)))} / ${f1(avg(v.map(s => s.dl)))}</td><td>${f1(mn(v.map(s => s.ul)))} / ${f1(avg(v.map(s => s.ul)))}</td></tr>`;
    }).join('') + '</table>';
}
