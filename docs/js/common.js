'use strict';
const API = {
  async req(method, url, body, pin) {
    const h = { 'ngrok-skip-browser-warning': 'true' };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (pin) h['x-admin-pin'] = pin;
    const r = await fetch(APP_CONFIG.API_BASE + url, { method, headers: h, cache: 'no-store', body: body !== undefined ? JSON.stringify(body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(data.error || ('HTTP ' + r.status)); e.status = r.status; throw e; }
    return data;
  }
};
const SANTOS = { center: [-23.9615, -46.2920], zoom: 16 };
function addSatellite(map) {
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxNativeZoom: 18, maxZoom: 21, attribution: 'Tiles © Esri — Maxar, Earthstar Geographics'
  }).addTo(map);
}
// Grading against the Vivo contract. Red is ONLY a contractual breach (defensible as evidence);
// latency/loss are not in the contract, so they can only make a passing test yellow.
const CONTRACT = { down: 30, up: 6, sla: 99.0 };
const HEALTH = { ping: 50, loss: 1 }; // "normal 5G" reference values, not contractual
function quality(r) {
  if (r.failed || r.download == null || r.upload == null || r.download < CONTRACT.down || r.upload < CONTRACT.up) return 'red';
  if (r.ping == null || r.ping > HEALTH.ping || (r.loss != null && r.loss > HEALTH.loss)) return 'yellow';
  return 'green';
}
const QCOLOR = { green: '#1a9c4a', yellow: '#e0a800', red: '#d62828' };
const QLABEL = { green: 'OK', yellow: 'Atenção', red: 'Fora do contrato' };
function deviceType() {
  const ua = navigator.userAgent, short = Math.min(screen.width, screen.height);
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua)) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'tablet';
  if (/Mobi|iPhone|Android/i.test(ua) || (navigator.maxTouchPoints > 0 && short < 600)) return 'phone';
  return 'desktop';
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
