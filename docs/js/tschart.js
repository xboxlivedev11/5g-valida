'use strict';
// Minimal time-series chart (canvas) for stability views. One series per chart (never two y-axes).
// Loss/gap events are drawn as status-critical ticks on the baseline, labelled in the chart's own key.
// Hover: crosshair + tooltip (time, value, or "perdido").
// Colors: reference palette, light only (series slot 1 blue, status critical red). Square corners.
// Pauses (page frozen/hidden by the OS: no measurement possible) are shaded gray and break the line:
// a pause is never drawn as network loss.
window.TSChart = (() => {
  const th = { surface: '#ffffff', text: '#191919', text2: '#666666', grid: '#ececec', series: '#257de0', crit: '#dc3c3d', pause: '#e4e4e4', hidden: '#f3eedd' };
  const fmtT = t => new Date(t).toLocaleTimeString('pt-BR');

  function niceMax(v) { if (!(v > 0)) return 1; const p = 10 ** Math.floor(Math.log10(v)); return [1, 2, 2.5, 5, 10].map(m => m * p).find(m => m >= v); }

  /** el: container div. opts: { unit, label, height, losses:false, gapMs } → { set(points, losses, pauses), destroy } */
  function create(el, opts) {
    el.style.position = 'relative';
    const cv = document.createElement('canvas'); cv.style.width = '100%'; cv.style.height = (opts.height || 180) + 'px'; cv.style.display = 'block';
    cv.setAttribute('role', 'img'); cv.setAttribute('aria-label', opts.label);
    const tip = document.createElement('div');
    tip.style.cssText = `position:absolute;pointer-events:none;display:none;padding:4px 8px;font:12px system-ui,sans-serif;white-space:nowrap;background:${th.surface};color:${th.text};border:1px solid ${th.grid};box-shadow:0 2px 8px rgba(0,0,0,.25)`;
    const key = document.createElement('div');
    key.style.cssText = `font:12px system-ui,sans-serif;color:${th.text2};margin-top:4px`;
    key.innerHTML = opts.losses === false ? opts.label : `${opts.label} · <span style="display:inline-block;width:3px;height:10px;background:${th.crit};vertical-align:middle;margin:0 3px 0 6px"></span>perda / sem resposta`;
    key.innerHTML += ` · <span style="display:inline-block;width:14px;height:10px;background:${th.pause};vertical-align:middle;margin:0 3px 0 6px"></span>app pausado (sem medição)`
      + ` · <span style="display:inline-block;width:14px;height:10px;background:${th.hidden};vertical-align:middle;margin:0 3px 0 6px"></span>página em segundo plano`;
    el.append(cv, tip, key);
    let pts = [], losses = [], pauses = [], hidden = [], geo = null;

    function draw() {
      const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
      if (!W) return;
      cv.width = W * dpr; cv.height = H * dpr;
      const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = th.surface; g.fillRect(0, 0, W, H);
      const L = 44, R = 10, T = 20, B = 22, pw = W - L - R, ph = H - T - B;
      const all = pts.map(p => p.t).concat(losses);
      if (!all.length) { g.fillStyle = th.text2; g.font = '13px system-ui'; g.fillText('Aguardando dados…', L, T + ph / 2); geo = null; return; }
      const t0 = Math.min(...all), t1 = Math.max(t0 + 1000, ...all);
      const vals = pts.map(p => p.v);
      const vmax = niceMax(Math.max(...vals, 0) * 1.1);
      const x = t => L + (t - t0) / (t1 - t0) * pw, y = v => T + ph - v / vmax * ph;
      // background-page periods, then pauses (underneath everything)
      g.fillStyle = th.hidden;
      for (const [a, b] of hidden) { const xa = Math.max(L, x(a)), xb = Math.min(L + pw, x(b)); if (xb > xa) g.fillRect(xa, T, Math.max(1, xb - xa), ph); }
      g.fillStyle = th.pause;
      for (const [a, b] of pauses) { const xa = Math.max(L, x(a)), xb = Math.min(L + pw, x(b)); if (xb > xa) g.fillRect(xa, T, Math.max(1, xb - xa), ph); }
      // recessive grid + y labels
      g.strokeStyle = th.grid; g.lineWidth = 1; g.fillStyle = th.text2; g.font = '11px system-ui'; g.textAlign = 'right'; g.textBaseline = 'middle';
      for (let i = 0; i <= 4; i++) { const v = vmax * i / 4, yy = Math.round(y(v)) + .5; g.beginPath(); g.moveTo(L, yy); g.lineTo(L + pw, yy); g.stroke(); g.fillText(v >= 100 ? v.toFixed(0) : +v.toFixed(1), L - 6, yy); }
      g.textAlign = 'left'; g.textBaseline = 'top'; g.fillText(opts.unit, 2, 2);
      // x labels: start / middle / end
      g.textAlign = 'center'; g.textBaseline = 'top';
      [t0, (t0 + t1) / 2, t1].forEach((t, i) => { g.textAlign = ['left', 'center', 'right'][i]; g.fillText(fmtT(t), x(t), T + ph + 6); });
      // series: 2px line, broken across losses (a gap is a gap, not an interpolation)
      g.strokeStyle = th.series; g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath();
      const lossSet = losses.slice().sort((a, b) => a - b); let li = 0, pen = false, prevT = -Infinity;
      for (const p of pts) {
        while (li < lossSet.length && lossSet[li] < p.t) { if (lossSet[li] > prevT) pen = false; li++; }
        if (opts.gapMs && p.t - prevT > opts.gapMs) pen = false; // no data in between: do not interpolate
        const X = x(p.t), Y = y(p.v);
        pen ? g.lineTo(X, Y) : g.moveTo(X, Y); pen = true; prevT = p.t;
      }
      g.stroke();
      // losses: critical ticks on the baseline
      g.fillStyle = th.crit;
      for (const t of losses) g.fillRect(Math.round(x(t)) - 1, T + ph - 12, 3, 12);
      geo = { x, y, t0, t1, L, pw, T, ph };
    }

    cv.addEventListener('mousemove', e => {
      if (!geo) return;
      const r = cv.getBoundingClientRect(), mx = e.clientX - r.left;
      const t = geo.t0 + (mx - geo.L) / geo.pw * (geo.t1 - geo.t0);
      let best = null, bd = Infinity;
      for (const p of pts) { const d = Math.abs(p.t - t); if (d < bd) { bd = d; best = { t: p.t, v: p.v }; } }
      for (const l of losses) { const d = Math.abs(l - t); if (d < bd) { bd = d; best = { t: l, v: null }; } }
      if (!best) return;
      draw();
      const g = cv.getContext('2d'), X = geo.x(best.t);
      g.strokeStyle = th.text2; g.lineWidth = 1; g.beginPath(); g.moveTo(X, geo.T); g.lineTo(X, geo.T + geo.ph); g.stroke();
      if (best.v != null) { g.fillStyle = th.series; g.strokeStyle = th.surface; g.lineWidth = 2; g.beginPath(); g.arc(X, geo.y(best.v), 5, 0, 7); g.fill(); g.stroke(); }
      tip.textContent = `${fmtT(best.t)} · ${best.v == null ? 'perdido' : best.v.toFixed(1) + ' ' + opts.unit}`;
      tip.style.display = 'block';
      const tx = Math.min(Math.max(0, X + 10), cv.clientWidth - tip.offsetWidth);
      tip.style.left = tx + 'px'; tip.style.top = '4px';
    });
    cv.addEventListener('mouseleave', () => { tip.style.display = 'none'; draw(); });
    const ro = new ResizeObserver(draw); ro.observe(cv);

    return {
      set(points, lossTimes, pauseRanges, hiddenRanges) { pts = points; losses = lossTimes || []; pauses = pauseRanges || []; hidden = hiddenRanges || []; draw(); },
      destroy() { ro.disconnect(); el.innerHTML = ''; },
    };
  }

  /** Periods where the page was hidden, from per-sample flags (bit 1). */
  function hiddenRanges(samples, intervalMs) {
    const out = []; let cur = null;
    for (const s of samples) {
      if (s.f & 1) { if (cur && s.t - cur[1] <= intervalMs * 3) cur[1] = s.t; else { cur = [s.t, s.t]; out.push(cur); } }
    }
    return out.map(([a, b]) => [a - intervalMs / 2, b + intervalMs / 2]);
  }

  /** Stability statistics from 1-per-interval samples [{t, rtt|null}] (+ optional per-second Mbps). */
  function stats(samples, intervalMs, mbps) {
    const ok = samples.filter(s => s.rtt != null).map(s => s.rtt), sorted = ok.slice().sort((a, b) => a - b);
    const q = p => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;
    let jit = 0, jn = 0, prev = null, run = 0, maxRun = 0, drops = 0;
    for (const s of samples) {
      if (s.rtt == null) { run++; if (run === 3) drops++; maxRun = Math.max(maxRun, run); prev = null; continue; }
      run = 0; if (prev != null) { jit += Math.abs(s.rtt - prev); jn++; } prev = s.rtt;
    }
    const m = (mbps || []).filter(v => v != null);
    return {
      n: samples.length, lost: samples.length - ok.length, loss: samples.length ? (samples.length - ok.length) / samples.length * 100 : null,
      p50: q(0.5), p95: q(0.95), p99: q(0.99), max: sorted.length ? sorted[sorted.length - 1] : null, min: sorted[0] ?? null,
      jitter: jn ? jit / jn : null, drops, longestGapMs: maxRun * intervalMs,
      lossVisible: (() => { const v = samples.filter(s => !(s.f & 1)); return v.length ? v.filter(s => s.rtt == null).length / v.length * 100 : null; })(),
      hiddenS: samples.filter(s => s.f & 1).length * intervalMs / 1000,
      dlAvg: m.length ? m.reduce((a, b) => a + b, 0) / m.length : null, dlMin: m.length ? Math.min(...m) : null,
    };
  }
  return { create, stats, hiddenRanges };
})();
