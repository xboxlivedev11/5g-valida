'use strict';
// Continuous stability test (runs inside the collector; uses its addRecord/upload/log/freshLoc/netInfo).
// Pings Cloudflare every `interval` ms (independent of the previous reply, so a stall shows up as a run of
// losses instead of a slower cadence), optionally under continuous download/upload load measured per second.
// Every minute a 'stability' record with the raw samples is queued (signed and uploaded like everything else);
// a 'stability_summary' record closes the session. The dashboard replays sessions from these records.
let stab = null;
const ST_CF = 'https://speed.cloudflare.com';

$('st-load').addEventListener('change', () => { $('st-loadwarn').hidden = !$('st-load').value; });
$('st-go').addEventListener('click', () => (stab ? stabStop('parado pelo usuário') : stabStart()));

function stabStart() {
  const intervalMs = +$('st-int').value, durMin = +$('st-dur').value, load = $('st-load').value;
  stab = {
    session: crypto.randomUUID(), start: now(), intervalMs, durMin, load, ctrl: new AbortController(),
    samples: [], mbps: [], chunk: { start: now(), idx: 0, s: [], m: [] }, bytesSec: 0, inflight: 0, timers: [],
  };
  $('st-go').textContent = 'Parar teste contínuo';
  ['st-dur', 'st-int', 'st-load'].forEach(id => $(id).disabled = true);
  $('st-stats').hidden = false; $('st-lat').hidden = false; $('st-tp').hidden = !load;
  stab.latChart = TSChart.create($('st-lat'), { unit: 'ms', label: 'Latência até a Cloudflare', dark: true, height: 170 });
  if (load) stab.tpChart = TSChart.create($('st-tp'), { unit: 'Mbps', losses: false, label: load === 'down' ? 'Vazão de download por segundo' : 'Vazão de upload por segundo', dark: true, height: 150 });
  stab.timers.push(setInterval(stabPing, intervalMs), setInterval(stabSecond, 1000));
  if (load === 'down') for (let i = 0; i < 2; i++) stabDown(stab);
  if (load === 'up') for (let i = 0; i < 2; i++) stabUp(stab);
  addRecord({ kind: 'active', test: 'stability_start', session: stab.session, interval_ms: intervalMs, load: load || null, loc: freshLoc(), net: netInfo() });
  log(`teste contínuo iniciado (${intervalMs} ms${load ? ', carga ' + load : ''})`);
}

async function stabPing() {
  const s = stab; if (!s) return;
  const t = now(), a = performance.now();
  if (s.inflight >= 8) { stabSample(s, t, null); return; } // link stalled: count as lost, don't pile up requests
  s.inflight++;
  const c = new AbortController(), to = setTimeout(() => c.abort(), Math.max(2000, s.intervalMs * 2));
  try {
    const r = await fetch(`${ST_CF}/__down?bytes=0&_=${Math.random()}`, { mode: 'no-cors', cache: 'no-store', signal: c.signal }); // any reply = network answered (a 429 throttle is not a network loss)
    await r.arrayBuffer();
    stabSample(s, t, performance.now() - a);
  } catch (e) { stabSample(s, t, null); }
  finally { clearTimeout(to); s.inflight--; }
}
function stabSample(s, t, rtt) {
  const v = rtt == null ? null : Math.round(rtt * 10) / 10;
  s.samples.push({ t, rtt: v }); s.chunk.s.push([t - s.chunk.start, v]);
}

async function stabDown(s) {
  while (stab === s) {
    try {
      const r = await fetch(`${ST_CF}/__down?bytes=8000000&_=${Math.random()}`, { cache: 'no-store', signal: s.ctrl.signal });
      if (!r.ok) { await sleep(2000); continue; } // throttled by Cloudflare: back off, do not count as data
      const rd = r.body.getReader();
      for (;;) { const { done, value } = await rd.read(); if (done) break; s.bytesSec += value.length; }
    } catch (e) { if (stab !== s) return; await sleep(1000); } // network error: retry, the gap shows in the chart
  }
}
function stabUp(s) {
  const blk = new Blob([crypto.getRandomValues(new Uint8Array(65536))]), body = new Blob(Array(32).fill(blk)); // 2 MiB
  const send = () => {
    if (stab !== s) return;
    const x = new XMLHttpRequest(); let last = 0;
    x.open('POST', `${ST_CF}/__up?_=${Math.random()}`);
    x.upload.onprogress = e => { s.bytesSec += e.loaded - last; last = e.loaded; };
    x.onload = send; x.onerror = () => setTimeout(send, 1000);
    s.ctrl.signal.addEventListener('abort', () => x.abort(), { once: true });
    x.send(body);
  };
  send();
}

function stabSecond() {
  const s = stab; if (!s) return;
  const t = now();
  if (s.load) { const v = Math.round(s.bytesSec * 8 / 1e4) / 100; s.bytesSec = 0; s.mbps.push({ t, v }); s.chunk.m.push(v); }
  if (t - s.chunk.start >= 60_000) stabFlush(s);
  stabRender(s);
  if (s.durMin && t - s.start >= s.durMin * 60_000) stabStop('duração concluída');
}

function stabFlush(s) {
  const c = s.chunk; if (!c.s.length && !c.m.length) return;
  c.s.sort((a, b) => a[0] - b[0]);
  const st = TSChart.stats(c.s.map(([dt, rtt]) => ({ t: c.start + dt, rtt })), s.intervalMs, c.m);
  addRecord({
    ts: c.start, kind: 'active', test: 'stability', session: s.session, chunk: c.idx, interval_ms: s.intervalMs, load: s.load || null,
    samples: c.s, mbps: s.load ? c.m : undefined,       // raw evidence: [offset ms, rtt ms | null], Mbps per second
    latency: { target: 'cloudflare', sent: st.n, recv: st.n - st.lost, p50: st.p50, p95: st.p95, max: st.max, jitter: st.jitter, loss: st.loss },
    throughput: s.load ? { target: 'cloudflare', [s.load === 'down' ? 'dl' : 'ul']: st.dlAvg, min: st.dlMin, secs: c.m.length } : undefined,
    loc: freshLoc(), net: netInfo(),
  });
  s.chunk = { start: now(), idx: c.idx + 1, s: [], m: [] };
}

function stabStop(why) {
  const s = stab; if (!s) return;
  s.timers.forEach(clearInterval); s.ctrl.abort();
  stabFlush(s);
  const st = TSChart.stats(s.samples.slice().sort((a, b) => a.t - b.t), s.intervalMs, s.mbps.map(m => m.v));
  addRecord({ kind: 'active', test: 'stability_summary', session: s.session, interval_ms: s.intervalMs, load: s.load || null,
    duration_s: Math.round((now() - s.start) / 1000), stats: st, reason: why, loc: freshLoc(), net: netInfo() });
  stab = null;
  stabRender(s);
  $('st-go').textContent = 'Iniciar teste contínuo';
  ['st-dur', 'st-int', 'st-load'].forEach(id => $(id).disabled = false);
  log(`teste contínuo encerrado (${why}): ${st.n} amostras, perda ${f1(st.loss)}%, ${st.drops} queda(s), p95 ${f1(st.p95)} ms`);
  upload();
}

// draw at most ~2000 points: decimate by keeping each bucket's worst (max) latency; losses are always kept
function decimate(pts, max = 2000) {
  if (pts.length <= max) return pts;
  const k = Math.ceil(pts.length / max), out = [];
  for (let i = 0; i < pts.length; i += k) { let w = pts[i]; for (let j = i + 1; j < Math.min(i + k, pts.length); j++) if (pts[j].v > w.v) w = pts[j]; out.push(w); }
  return out;
}
function stabRender(s) {
  const samples = s.samples.slice().sort((a, b) => a.t - b.t);
  const st = TSChart.stats(samples, s.intervalMs, s.mbps.map(m => m.v));
  const el = Math.round((now() - s.start) / 1000);
  const cells = [
    [`${Math.floor(el / 60)}:${String(el % 60).padStart(2, '0')}`, 'tempo'], [st.n, 'amostras'], [`${f1(st.loss)}%`, 'perda'],
    [st.drops, 'quedas (≥3 seguidas)'], [st.longestGapMs ? (st.longestGapMs / 1000).toFixed(1) + ' s' : '0 s', 'maior lacuna sem resposta'],
    [f1(st.p50), 'latência p50 ms'], [f1(st.p95), 'p95 ms'], [f1(st.p99), 'p99 ms'], [f1(st.max), 'máx ms'], [f1(st.jitter), 'jitter ms'],
  ];
  if (s.load) cells.push([f1(st.dlAvg), `${s.load === 'down' ? '↓' : '↑'} média Mbps`], [f1(st.dlMin), 'mín Mbps']);
  $('st-stats').innerHTML = cells.map(([a, b]) => `<div><b>${a}</b><span>${b}</span></div>`).join('');
  s.latChart.set(decimate(samples.filter(x => x.rtt != null).map(x => ({ t: x.t, v: x.rtt }))), samples.filter(x => x.rtt == null).map(x => x.t));
  if (s.tpChart) s.tpChart.set(decimate(s.mbps), []);
}
