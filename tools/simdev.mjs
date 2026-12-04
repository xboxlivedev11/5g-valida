// Device simulator for testing the server end to end (the reference for the device protocol).
// Usage: node tools/simdev.mjs <https://host:8443> <enroll_token> [devices=3] [hours=2]
// Uses a self-signed server cert, so it disables TLS verification: test use only.
// Each simulated device: P-256 key, enrollment, then signed batches of radio/service/active/heartbeat records
// while walking around the terminal; a dead zone produces service_lost / service_restored events.
import crypto from 'node:crypto';
import dgram from 'node:dgram';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const [base, token, nDev = '3', hours = '2'] = process.argv.slice(2);
if (!base || !token) { console.error('usage: node tools/simdev.mjs <https://host:8443> <enroll_token> [devices] [hours]'); process.exit(1); }

const GNB = [-23.9610, -46.2905];            // fake gNB position
const DEAD = { c: [-23.9628, -46.2945], r: 60 }; // fake coverage hole (m)
const metres = (a, b) => { const dy = (a[0] - b[0]) * 111320, dx = (a[1] - b[1]) * 111320 * Math.cos(a[0] * Math.PI / 180); return Math.hypot(dx, dy); };
const rnd = (a, b) => a + Math.random() * (b - a);

async function post(path, body, headers = {}) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path} ${r.status} ${j.error || ''}`);
  return j;
}

async function runDevice(i) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = `sim-${crypto.randomUUID()}`;
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  await post('/api/v1/enroll', JSON.stringify({ device_id: id, pubkey: pub, token, name: `Simulador ${i + 1}`, platform: i % 2 ? 'windows' : 'android', model: 'SIM', os: 'sim', app_version: '0.0.1' }));

  let seq = 0, pos = [rnd(-23.965, -23.958), rnd(-46.298, -46.287)], dir = rnd(0, 2 * Math.PI), inHole = false, lastCell = null;
  const recs = [];
  const t0 = Date.now() - hours * 3600e3;
  for (let t = t0; t < Date.now(); t += 10_000) {
    dir += rnd(-0.4, 0.4);
    pos = [pos[0] + Math.sin(dir) * 1.2 / 111320 * 10, pos[1] + Math.cos(dir) * 1.2 / 111320 * 10];
    if (pos[0] < -23.966 || pos[0] > -23.957 || pos[1] < -46.299 || pos[1] > -46.286) dir += Math.PI;
    const loc = { lat: pos[0], lng: pos[1], acc: rnd(3, 12) };
    const hole = metres(pos, DEAD.c) < DEAD.r;
    if (hole !== inHole) {
      recs.push({ seq: ++seq, ts: t, kind: 'service', event: hole ? 'service_lost' : 'service_restored', loc, last_cell: hole ? lastCell : undefined });
      inHole = hole;
    }
    if (hole) { recs.push({ seq: ++seq, ts: t, kind: 'radio', rat: 'NONE', loc, cells: [] }); continue; }
    const d = metres(pos, GNB);
    const rsrp = -60 - 22 * Math.log10(Math.max(d, 10)) + rnd(-6, 6);
    const cell = { reg: true, type: 'nr', pci: 101 + (d > 450 ? 1 : 0), arfcn: 650016, band: 'n78', rsrp: +rsrp.toFixed(1), rsrq: +(-10 + rnd(-3, 3)).toFixed(1), sinr: +((rsrp + 120) / 2 + rnd(-4, 4)).toFixed(1) };
    lastCell = { rat: 'NR_SA', pci: cell.pci, rsrp: cell.rsrp };
    recs.push({ seq: ++seq, ts: t, kind: 'radio', rat: 'NR_SA', loc, cells: [cell] });
    if ((t - t0) % 300_000 < 10_000) recs.push({ seq: ++seq, ts: t, kind: 'active', loc, latency: { target: 'udp', sent: 20, recv: 20, p50: +rnd(8, 25).toFixed(1), p95: +rnd(25, 60).toFixed(1), loss: 0 } });
    if ((t - t0) % 1_800_000 < 10_000) recs.push({ seq: ++seq, ts: t, kind: 'active', loc, throughput: { dl: +rnd(80, 600).toFixed(1), ul: +rnd(10, 80).toFixed(1), secs: 5 } });
    if ((t - t0) % 60_000 < 10_000) recs.push({ seq: ++seq, ts: t, kind: 'heartbeat', battery: 80, charging: false });
  }
  // simulate a lost record (seq gap) on device 0 so the "missing" counter is exercised
  if (i === 0) recs.splice(5, 1);
  for (let k = 0; k < recs.length; k += 500) {
    const body = JSON.stringify({ device_id: id, created_ms: Date.now(), info: { app_version: '0.0.1' }, records: recs.slice(k, k + 500) });
    const sig = crypto.sign('sha256', Buffer.from(body), privateKey).toString('base64'); // DER ECDSA
    await post('/api/v1/ingest', body, { 'x-device-id': id, 'x-signature': sig });
  }
  // resend one batch: must be fully deduplicated
  const body = JSON.stringify({ device_id: id, created_ms: Date.now(), records: recs.slice(0, 10) });
  const dup = await post('/api/v1/ingest', body, { 'x-device-id': id, 'x-signature': crypto.sign('sha256', Buffer.from(body), privateKey).toString('base64') });
  // tampered body with a valid-looking signature must be rejected
  const bad = await post('/api/v1/ingest', body.replace('"seq":1', '"seq":999999'), { 'x-device-id': id, 'x-signature': crypto.sign('sha256', Buffer.from(body), privateKey).toString('base64') }).then(() => 'ACCEPTED (bug!)', e => 'rejected: ' + e.message);
  console.log(`${id}: ${recs.length} records sent; resend → added ${dup.added}, dup ${dup.duplicates}; tampered → ${bad}`);
  return id;
}

async function activeTests(id) {
  const u = new URL(base);
  const sock = dgram.createSocket(u.hostname.includes(':') ? 'udp6' : 'udp4');
  const rtts = [];
  await new Promise(res => {
    let n = 0; const sent = new Map();
    sock.on('message', m => { const k = m.readUInt32BE(0); if (sent.has(k)) rtts.push(performance.now() - sent.get(k)); });
    const iv = setInterval(() => { const b = Buffer.alloc(64); b.writeUInt32BE(n); sent.set(n, performance.now()); sock.send(b, 8444, u.hostname); if (++n >= 20) { clearInterval(iv); setTimeout(res, 500); } }, 20);
  });
  sock.close();
  let t = performance.now();
  const r = await fetch(`${base}/api/v1/tp/down?bytes=${20 * 1024 * 1024}`, { headers: { 'x-device-id': id } });
  const got = (await r.arrayBuffer()).byteLength;
  const dl = got * 8 / ((performance.now() - t) / 1000) / 1e6;
  t = performance.now();
  const up = await fetch(`${base}/api/v1/tp/up`, { method: 'POST', headers: { 'x-device-id': id }, body: crypto.randomBytes(10 * 1024 * 1024) }).then(r => r.json());
  const ul = up.received * 8 / ((performance.now() - t) / 1000) / 1e6;
  const unauth = (await fetch(`${base}/api/v1/tp/down?bytes=10`)).status;
  console.log(`UDP echo: ${rtts.length}/20 replies, median ${rtts.sort((a, b) => a - b)[10]?.toFixed(2)} ms · down ${dl.toFixed(0)} Mbps (${got} B) · up ${ul.toFixed(0)} Mbps · unenrolled tp → HTTP ${unauth}`);
}

const ids = [];
for (let i = 0; i < +nDev; i++) ids.push(await runDevice(i));
await activeTests(ids[0]);
