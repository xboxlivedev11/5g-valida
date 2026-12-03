'use strict';
// Shared measurement engine (operator page + 24/7 probe). No DOM access here.
const ST = (() => {
  const CF = 'https://speed.cloudflare.com', rnd = () => Math.random();
  const TARGETS = {
    // Custom headers only for own backend (avoids CORS preflight on Cloudflare).
    cloudflare: { name: 'cloudflare', hdr: {}, ping: () => `${CF}/__down?bytes=0&_=${rnd()}`, down: b => `${CF}/__down?bytes=${b}&_=${rnd()}`, up: () => `${CF}/__up?_=${rnd()}` },
    backend: { name: 'backend', hdr: { 'ngrok-skip-browser-warning': 'true' }, ping: () => `${APP_CONFIG.API_BASE}/api/ping?_=${rnd()}`, down: b => `${APP_CONFIG.API_BASE}/api/download?bytes=${b}&_=${rnd()}`, up: () => `${APP_CONFIG.API_BASE}/api/upload?_=${rnd()}` },
  };

  // fetch with hard timeout; resolves to elapsed ms, throws on failure
  async function probe(url, { ms = 3000, hdr = {}, noCors = false } = {}) {
    const c = new AbortController(), to = setTimeout(() => c.abort(), ms), a = performance.now();
    try {
      const r = await fetch(url, { headers: hdr, cache: 'no-store', signal: c.signal, mode: noCors ? 'no-cors' : 'cors' });
      if (!noCors && !r.ok) throw new Error('HTTP ' + r.status);
      await r.arrayBuffer();
      return performance.now() - a;
    } finally { clearTimeout(to); }
  }

  async function pickTarget() {
    try { await probe(TARGETS.cloudflare.ping(), { ms: 4000 }); return TARGETS.cloudflare; } catch (e) { return TARGETS.backend; }
  }

  // n requests; first is a connection warm-up (counted for loss, not for latency)
  async function ping(T, n = 13, onStep) {
    const t = []; let lost = 0;
    for (let i = 0; i < n; i++) {
      try { const ms = await probe(T.ping(), { hdr: T.hdr }); if (i > 0) t.push(ms); } catch (e) { lost++; }
      onStep && onStep(i + 1, n);
    }
    const loss = lost / n * 100;
    if (t.length < Math.min(3, n - 1)) return { ping: null, jitter: null, loss, ok: false };
    const sorted = [...t].sort((a, b) => a - b);
    let j = 0; for (let i = 1; i < t.length; i++) j += Math.abs(t[i] - t[i - 1]);
    return { ping: sorted[Math.floor(sorted.length / 2)], jitter: t.length > 1 ? j / (t.length - 1) : 0, loss, ok: true };
  }

  // generic timed multi-stream measurement → Mbps
  async function timedTransfer(worker, { streams, maxMs, capBytes, warmMs, onTick }) {
    let bytes = 0, b0 = 0, t0 = performance.now(), warmDone = false, stop = false;
    const ctrl = new AbortController();
    const add = n => { bytes += n; };
    const tick = setInterval(() => {
      const el = performance.now() - t0;
      if (!warmDone && el >= warmMs) { warmDone = true; b0 = bytes; }
      const rate = warmDone && el > warmMs + 200 ? (bytes - b0) * 8 / ((el - warmMs) / 1000) / 1e6 : (bytes * 8 / (el / 1000) / 1e6);
      onTick && onTick(rate, Math.min(1, el / maxMs));
      if (el >= maxMs || bytes >= capBytes) { stop = true; ctrl.abort(); }
    }, 150);
    const isStop = () => stop;
    await Promise.all(Array.from({ length: streams }, () => worker(add, ctrl, isStop).catch(() => {})));
    clearInterval(tick);
    const el = performance.now() - t0;
    if (warmDone && el > warmMs + 500) return (bytes - b0) * 8 / ((el - warmMs) / 1000) / 1e6;
    return bytes * 8 / (el / 1000) / 1e6;
  }

  function down(T, { streams = 4, maxMs = 6000, capBytes = 80 * 1024 * 1024, chunk = 10 * 1024 * 1024, onTick } = {}) {
    return timedTransfer(async (add, ctrl, isStop) => {
      while (!isStop()) {
        const r = await fetch(T.down(chunk), { headers: T.hdr, cache: 'no-store', signal: ctrl.signal });
        const rd = r.body.getReader();
        for (;;) { const { done, value } = await rd.read(); if (done) break; add(value.length); }
      }
    }, { streams, maxMs, capBytes, warmMs: 800, onTick });
  }

  let upBlob;
  function up(T, { streams = 3, maxMs = 6000, capBytes = 40 * 1024 * 1024, onTick } = {}) {
    if (!upBlob) { const a = new Uint8Array(3 * 1024 * 1024); for (let i = 0; i < a.length; i += 65536) crypto.getRandomValues(a.subarray(i, i + 65536)); upBlob = new Blob([a]); }
    return timedTransfer((add, ctrl, isStop) => new Promise(resolve => {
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
    }), { streams, maxMs, capBytes, warmMs: 800, onTick });
  }

  // network info the browser exposes (type = 'cellular' | 'wifi' | ... on Android Chrome only)
  const netInfo = () => ({ connection: navigator.connection?.effectiveType || null, netType: navigator.connection?.type || null });

  return { TARGETS, probe, pickTarget, ping, down, up, netInfo };
})();
