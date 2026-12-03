'use strict';
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---- config (env or backend/.env) ----
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
    }
  }
} catch (_) {}

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PIN = String(process.env.ADMIN_PIN || '');
if (!ADMIN_PIN) { console.error('ADMIN_PIN not set (backend/.env)'); process.exit(1); }
const ALLOWED = (process.env.ALLOWED_ORIGINS || 'https://xboxlivedev11.github.io')
  .split(',').map(s => s.trim()).filter(Boolean);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const MAX_DL = 60 * 1024 * 1024, MAX_UL = 30 * 1024 * 1024;

// ---- tiny JSON store (atomic writes) ----
let saveTimer = null;
fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
let db = { zones: [], results: [], nextZone: 1, nextResult: 1 };
if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
else {
  for (const n of ['Armazém', 'Ponto 1', 'Ponto 2', 'Ponto 1.1', 'Ponto 1.2'])
    db.zones.push({ id: db.nextZone++, name: n });
  save();
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  }, 100);
}
process.on('SIGINT', () => { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); process.exit(0); });

// ---- app ----
const app = express();
app.disable('x-powered-by');
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (ALLOWED.includes(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
    cb(null, false);
  },
  allowedHeaders: ['Content-Type', 'x-admin-pin', 'x-probe-key', 'ngrok-skip-browser-warning'],
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  maxAge: 600,
}));
app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// speed test endpoints (before json parser)
const CHUNK = crypto.randomBytes(256 * 1024);
app.get('/api/ping', (req, res) => res.json({ t: Date.now() }));
app.get('/api/download', (req, res) => {
  let left = Math.min(Math.max(parseInt(req.query.bytes) || 1e6, 1), MAX_DL);
  res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(left), 'Content-Encoding': 'identity' });
  let closed = false;
  res.on('close', () => { closed = true; });
  (function pump() {
    while (!closed && left > 0) {
      const n = Math.min(left, CHUNK.length);
      left -= n;
      if (!res.write(n === CHUNK.length ? CHUNK : CHUNK.subarray(0, n))) return res.once('drain', pump);
    }
    if (!closed) res.end();
  })();
});
app.post('/api/upload', (req, res) => {
  let n = 0, dead = false;
  req.on('data', c => { n += c.length; if (n > MAX_UL && !dead) { dead = true; res.status(413).end(); req.destroy(); } });
  req.on('end', () => { if (!dead) res.json({ received: n }); });
  req.on('error', () => {});
});

// ---- 24/7 availability probe ----
// Samples (one per probe per minute) go to append-only monthly files data/probe/YYYY-MM.jsonl, not db.json.
// Auth: own key (data/probe-key.txt), so the static phone never holds the admin PIN.
const PROBE_DIR = path.join(path.dirname(DATA_FILE), 'probe');
fs.mkdirSync(PROBE_DIR, { recursive: true });
const KEY_FILE = path.join(path.dirname(DATA_FILE), 'probe-key.txt');
const PROBE_KEY = process.env.PROBE_KEY || (fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, 'utf8').trim()
  : (() => { const k = crypto.randomBytes(18).toString('base64url'); fs.writeFileSync(KEY_FILE, k); return k; })());
db.probes = db.probes || {};
const months = new Map(); // 'YYYY-MM' -> { rows: [], keys: Set }
function month(m) {
  if (!months.has(m)) {
    const f = path.join(PROBE_DIR, m + '.jsonl'), rows = [], keys = new Set();
    if (fs.existsSync(f)) for (const l of fs.readFileSync(f, 'utf8').split('\n')) { if (!l) continue; try { const s = JSON.parse(l); rows.push(s); keys.add(s.pid + '|' + s.t); } catch (_) {} }
    months.set(m, { rows, keys });
  }
  return months.get(m);
}
const monthOf = sec => new Date(sec * 1000).toISOString().slice(0, 7);
app.post('/api/probe', express.json({ limit: '1mb' }), (req, res) => {
  const given = Buffer.from(String(req.get('x-probe-key') || '')), want = Buffer.from(PROBE_KEY);
  if (!(given.length === want.length && crypto.timingSafeEqual(given, want))) return res.status(401).json({ error: 'Chave da sonda inválida' });
  const b = req.body || {}, pid = str(b.pid, 64);
  if (!pid || !Array.isArray(b.samples)) return res.status(400).json({ error: 'pid/samples' });
  const now = Date.now() / 1000, lines = {};
  let added = 0;
  for (const x of b.samples.slice(0, 2000)) {
    const t = Math.floor(Number(x.t) / 60) * 60;
    if (!Number.isFinite(t) || t > now + 300 || t < now - 60 * 864e2) continue;
    const m = monthOf(t), mm = month(m), k = pid + '|' + t;
    if (mm.keys.has(k)) continue;
    const s = { pid, t, ok: x.ok === true, cf: x.cf === true, gg: x.gg === true, be: x.be === true,
      rtt: num(x.rtt, 0, 60000), jit: num(x.jit, 0, 60000), loss: num(x.loss, 0, 100), dl: num(x.dl, 0, 100000), ul: num(x.ul, 0, 100000),
      nt: str(x.nt, 20), ec: str(x.ec, 20), err: str(x.err, 120) };
    mm.keys.add(k); mm.rows.push(s); (lines[m] = lines[m] || []).push(JSON.stringify(s)); added++;
  }
  for (const m in lines) fs.appendFileSync(path.join(PROBE_DIR, m + '.jsonl'), lines[m].join('\n') + '\n');
  const zone = db.zones.find(z => z.id === +b.zoneId);
  db.probes[pid] = { name: cleanName(b.name) || pid.slice(0, 8), zoneId: zone ? zone.id : null, zoneName: zone ? zone.name : null,
    lastSeen: new Date().toISOString(), ua: str(b.userAgent, 300) };
  save();
  res.json({ ok: true, added });
});

app.use(express.json({ limit: '20kb' }));

// admin auth
const failures = new Map();
function admin(req, res, next) {
  const ip = req.ip;
  const f = failures.get(ip) || { n: 0, until: 0 };
  if (Date.now() < f.until) return res.status(429).json({ error: 'Muitas tentativas. Aguarde.' });
  const given = Buffer.from(String(req.get('x-admin-pin') || ''));
  const want = Buffer.from(ADMIN_PIN);
  const ok = given.length === want.length && crypto.timingSafeEqual(given, want);
  if (!ok) {
    f.n++; if (f.n >= 5) { f.until = Date.now() + 60000; f.n = 0; }
    failures.set(ip, f);
    return res.status(401).json({ error: 'PIN inválido' });
  }
  failures.delete(ip);
  next();
}

// zones
const cleanName = v => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 60);
app.get('/api/zones', (req, res) => res.json(db.zones));
app.post('/api/zones', admin, (req, res) => {
  const name = cleanName(req.body.name);
  if (!name) return res.status(400).json({ error: 'Nome obrigatório' });
  if (db.zones.some(z => z.name.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: 'Zona já existe' });
  const z = { id: db.nextZone++, name }; db.zones.push(z); save(); res.json(z);
});
app.put('/api/zones/:id', admin, (req, res) => {
  const z = db.zones.find(z => z.id === +req.params.id);
  const name = cleanName(req.body.name);
  if (!z) return res.status(404).json({ error: 'Não encontrada' });
  if (!name) return res.status(400).json({ error: 'Nome obrigatório' });
  if (db.zones.some(o => o.id !== z.id && o.name.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: 'Zona já existe' });
  z.name = name;
  db.results.forEach(r => { if (r.zoneId === z.id) r.zoneName = name; });
  save(); res.json(z);
});
app.delete('/api/zones/:id', admin, (req, res) => {
  const i = db.zones.findIndex(z => z.id === +req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Não encontrada' });
  db.zones.splice(i, 1); save(); res.json({ ok: true }); // results keep their zoneName
});

// results
const num = (v, min, max) => { if (v == null || v === '' || typeof v === 'boolean') return null; v = Number(v); return Number.isFinite(v) ? Math.min(Math.max(v, min), max) : null; };
const str = (v, n) => (v == null ? null : String(v).slice(0, n));
app.post('/api/results', (req, res) => {
  const b = req.body || {};
  const lat = num(b.lat, -90, 90), lng = num(b.lng, -180, 180);
  const zone = db.zones.find(z => z.id === +b.zoneId);
  const uid = str(b.uid, 64);
  if (uid) { const dup = db.results.find(r => r.uid === uid); if (dup) return res.json({ ok: true, id: dup.id, dup: true }); }
  // tests queued offline arrive late: keep the time the test actually ran (client clock, sanity-checked)
  const now = Date.now(), ct = Date.parse(b.clientTs);
  const ts = Number.isFinite(ct) && ct <= now + 5 * 60000 && ct >= now - 30 * 864e5 ? new Date(ct).toISOString() : new Date(now).toISOString();
  const r = {
    id: db.nextResult++, uid,
    ts, receivedTs: new Date(now).toISOString(),
    failed: b.failed === true, error: str(b.error, 120), loss: num(b.loss, 0, 100),
    ping: num(b.ping, 0, 60000), jitter: num(b.jitter, 0, 60000),
    download: num(b.download, 0, 100000), upload: num(b.upload, 0, 100000),
    zoneId: zone ? zone.id : null, zoneName: zone ? zone.name : null,
    lat: lat != null && lng != null ? lat : null, lng: lat != null && lng != null ? lng : null,
    deviceType: ['phone', 'tablet', 'desktop'].includes(b.deviceType) ? b.deviceType : 'desktop',
    userAgent: str(b.userAgent, 300), screen: str(b.screen, 30),
    connection: str(b.connection, 20), netType: str(b.netType, 20), target: str(b.target, 20),
  };
  db.results.push(r); save(); res.json({ ok: true, id: r.id });
});
app.get('/api/results', admin, (req, res) => res.json(db.results));
app.delete('/api/results/:id', admin, (req, res) => {
  const i = db.results.findIndex(r => r.id === +req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Não encontrado' });
  db.results.splice(i, 1); save(); res.json({ ok: true });
});
app.get('/api/probe/key', admin, (req, res) => res.json({ key: PROBE_KEY }));
app.get('/api/probe/samples', admin, (req, res) => {
  const now = Date.now() / 1000;
  const from = Math.floor((Date.parse(req.query.from) || (now - 31 * 864e2) * 1000) / 1000), to = Math.floor((Date.parse(req.query.to) || now * 1000) / 1000);
  const out = [];
  for (let d = new Date(from * 1000); d <= new Date(to * 1000 + 31 * 864e5); d.setUTCMonth(d.getUTCMonth() + 1, 1)) {
    const m = d.toISOString().slice(0, 7);
    if (m > monthOf(to)) break;
    for (const s of month(m).rows) if (s.t >= from && s.t <= to) out.push(s);
  }
  out.sort((a, b) => a.t - b.t);
  res.json({ probes: db.probes, samples: out });
});
app.get('/api/auth', admin,(req, res) => res.json({ ok: true }));
app.get('/api/health', (req, res) => res.json({ ok: true }));

// serve the static frontend locally too (same files that go to GitHub Pages)
app.use(express.static(path.join(__dirname, '..', 'docs'), { setHeaders: r => r.setHeader('ngrok-skip-browser-warning', '1') }));

app.listen(PORT, () => console.log(`5G Valida backend on :${PORT} | CORS: ${ALLOWED.join(', ')}`));
