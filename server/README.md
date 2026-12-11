# 5G Valida server

Rust server that receives signed measurements from the field devices, stores them tamper-evidently,
answers active tests and serves the pages (pt-BR). Single binary.

The pages live in `docs/`: GitHub Pages publishes them (collector `index.html`, dashboard `admin.html`)
and the server embeds the same files, so there is one copy. From GitHub Pages the pages call the server
through the ngrok tunnel (`docs/config.js`, `TUNNEL_URL`); served by the server itself they use same-origin.

Current deployment: haswell, `start.ps1` (server on `127.0.0.1:3000` + `ngrok http 3000`).
Also runs on the Android phone (ThinkPhone) or any Windows/Linux box.

## Run

```
cargo run -- --data ./data
```

First run creates in `data/`:
- `config.json`: `http_addr` (plain HTTP, default `127.0.0.1:3000`, behind ngrok), `https_addr` (empty = off),
  `cors_origins` (default the GitHub Pages origin), UDP echo address, `enroll_token` (pushed to devices via SOTI), TLS names, session length, backup retention
- `initial-admin.txt`: user `admin` with a random password (change it, then delete the file)
- `tls/cert.pem`, `tls/key.pem`: self-signed certificate; its SHA-256 fingerprint is logged at startup (devices pin it)
- `valida.db`: SQLite database (WAL); `backups/`: daily `VACUUM INTO` snapshots

Ports: HTTP `127.0.0.1:3000` (for the tunnel), optional HTTPS (`https_addr`, e.g. `0.0.0.0:8443`), UDP echo `8444/udp`.

Import the results of the old Node backend once: `valida-server --data data --import-legacy <db.json>`
(stored as device `legacy-import`, signed with a server key kept in `data/legacy-import-key.hex`).

Android build: `tools/build-server-android.ps1` gives `target/aarch64-linux-android/release/valida-server`.

Test without the apps: `node tools/simdev.mjs https://localhost:8443 <enroll_token> [devices] [hours]`
(`tools/simdev.mjs` is also the reference client implementation of the protocol below.)

## Device protocol (v1)

1. **Key.** On first run the device generates an ECDSA P-256 key pair, hardware-backed when possible
   (Android Keystore / Windows TPM via CNG), and keeps it for life. `device_id`: 8–64 chars `[A-Za-z0-9_-]`, stable.
2. **Enroll.** `POST /api/v1/enroll`
   `{"device_id", "pubkey": base64(SPKI DER), "token": <enroll_token>, "name", "platform": "android|windows", "model", "os", "app_version"}`.
   Re-enrolling with the same key is idempotent. A different key for an existing id is refused (409) until an admin removes the old enrollment.
3. **Upload.** `POST /api/v1/ingest`, body = UTF-8 JSON, headers
   `x-device-id: <id>`, `x-signature: base64(DER ECDSA-SHA256 over the exact body bytes)`.
   ```json
   {"device_id": "...", "created_ms": 1764800000000, "info": {"app_version": "...", "os": "...", "model": "...", "name": "..."},
    "records": [ { "seq": 1, "ts": 1764800000000, "kind": "radio", ... } ]}
   ```
   - `seq`: per-device counter from 1, never reused, never reset. Gaps show up as "Faltando" in the dashboard.
   - Records are queued on the device and uploaded when possible; resending is safe (deduplicated by `device_id+seq`).
   - Max 10 000 records / 8 MiB per batch.
4. **Record kinds** (`ts` = device clock in ms; `loc` = `{"lat","lng","acc"}` optional on any record):
   - `radio`: passive snapshot. `rat`: `NR_SA | NR_NSA | LTE | UMTS | GSM | NONE`;
     `cells: [{"reg": bool, "type": "nr|lte", "pci", "arfcn", "band", "rsrp", "rsrq", "sinr", "tac", "ci"}]`
     (the registered/serving cell is indexed).
   - `service`: event. `event`: `service_lost`, `service_restored` (radio), `data_lost`, `data_restored` (data path),
     `rat_change`, `cell_change`, ... Any `<x>_lost` / `<x>_restored` pair becomes an outage. `last_cell` on `*_lost`.
   - `active`: `latency: {"target", "sent", "recv", "p50", "p95", "loss"}` and/or `throughput: {"dl", "ul", "secs"}` (Mbps).
   - `heartbeat`: app alive (battery, charging, ...). Missing heartbeats mean the app or device was off, not a coverage problem.
5. **Active-test targets.** UDP echo on 8444 (≤1400-byte datagrams echoed back unchanged).
   `GET /api/v1/tp/down?bytes=N`, `POST /api/v1/tp/up`, with header `x-device-id` of an enrolled device. `GET /api/v1/time`.

## Web collector

`docs/index.html` (GitHub Pages): the browser client, today the main one.
Admins get the setup link (it carries the enrollment code) under *Dispositivos → Coletor web*.
It uses the same protocol, with a non-extractable WebCrypto P-256 key in IndexedDB and raw r‖s signatures
(the server accepts DER and raw). It measures reachability every 5 s against Cloudflare (Google as fallback; never through the tunnel,
which has request/bandwidth limits) (3 failed rounds = `data_lost`), uploads in signed batches every 10 min,
records a latency summary every minute, runs optional throughput tests, attaches GPS when allowed,
queues offline and can reopen inside a dead zone (service worker). Browsers expose no radio data,
so `radio` records and `service_lost` come only from the native apps.

**Continuous test** (*Teste contínuo · estabilidade*): a ping every 1 / 0.5 / 0.25 s to Cloudflare, each sent
on schedule (not after the previous reply, so a stall is a run of losses), optionally under continuous download
or upload load measured every second. One `active` record per minute (`test: "stability"`, raw `samples:
[[offset_ms, rtt|null]]`, `mbps: [...]`) plus `stability_start` / `stability_summary`; the dashboard tab
*Estabilidade* (`GET /api/stability`) replays every session with p50/p95/p99/max, jitter, loss,
drops (≥3 consecutive losses) and the longest gap. Pings use `no-cors`, so any HTTP reply counts as
received: a Cloudflare 429 throttle is not network loss. Cloudflare refuses `__down` ≥ 10 MB (429): use 8 MB chunks.

## Moving devices

Most devices move (tablets in tractors, ~20 km/h = 5.5 m/s, ~330 m per minute), so the `loc` of a record alone is not
enough. Records also carry `track: [[offset_ms_from_record_ts, lat, lng, acc_m, speed_kmh|null], ...]` (GPS fixes,
thinned to >= 2 s or >= 5 m) and `speed: {avg, max}`. Events take the position of the moment they happened:
`data_lost` at the first failed probe (not at detection), `data_restored` with `lost_loc` and the track driven
during the outage, full tests with `loc` (start) and `loc_end`. The coverage map places every individual ping and
every per-second throughput value at its interpolated position (fixes worse than 100 m ignored), joins runs of
lost pings across minute records into one short drop (3+ consecutive), and draws each outage as the path driven.
A probe minute recorded during a continuous test carries `stab` and is not counted twice.

## Page state (network failure or browser?)

Every web sample carries flags as a 3rd element (`[offset, rtt|null, flags]`, omitted when 0):
1 = page hidden (background, minimized, screen off), 2 = page not focused, 4 = the system reports no network
(`navigator.onLine` false), 8 = our own speed test was running. Minute records carry
`page: {visible_s, hidden_s, unfocused_s, offline_s, paused_s}`; `data_lost` carries `page` at the start and
`data_restored` carries `page_during`. Events: `page_state` (visibility, freeze/resume, online/offline, pageshow),
`page_closed` (pagehide; the open stability minute is flushed), `app_closed` (written at the next start with
`closed_ms`: nothing ran in between), `app_paused`. The dashboard marks outages that happened with the page in the
background, offers "visible only" filters (outages, map: `/api/coverage?visible=1`) and lists collection gaps
(`/api/gaps`). Android freezes background pages within minutes, so there the page must stay in front (kiosk);
desktop browsers keep measuring in the background (worker timers).

Ping and test target: Cloudflare `speed.cloudflare.com` (anycast, normally the nearest server; the server code,
e.g. GRU, is read from `/cdn-cgi/trace` and stored as `latency.colo`; the IP in that reply is not kept), Google
`generate_204` as fallback for reachability only.

The collector starts everything when opened: continuous test (1 s), first full test after ~20 s (unless one ran in
the last 10 min, then every 30 min), queue and uploads.

## Unattended collector (opened silently by the MDM)

Link (dashboard *Dispositivos → Coletor web automático*): `index.html#token=<code>&name=<device>&auto=1[&int=1000][&up=30]`.
The page enrolls itself (retrying every minute while the server is unreachable), removes the code from the
address bar, runs the continuous test "until stopped" (1 s, no load), uploads gzip batches every `up` minutes,
checks every 30 min whether the pages changed on GitHub Pages and reloads itself, and resumes after a
reload/reboot (settings remembered; `#auto=0` turns it off). Timers run in a worker (`js/ticker.js`) because
hidden-tab timers are throttled. When the OS freezes the page anyway (no tick for 15 s) the gap is recorded as
`heartbeat/app_paused` and as `pauses` in the stability chunk: shown gray, never counted as loss.

Device policies to push (SOTI / GPO), so nothing needs a tap:
- Chrome/Edge `IntensiveWakeUpThrottlingEnabled = false`; screen always on in kiosk/lockdown.
- Geolocation pre-allowed for the Pages origin (`GeolocationAllowedForUrls` / `DefaultGeolocationSetting`).
- Start page = the unattended link; the browser restarted if it closes.

## Integrity

Every accepted upload is appended to `ledger` byte-for-byte with its signature, hash-chained
(`hash = SHA256(prev ‖ id ‖ device_id ‖ received_ms ‖ SHA256(body) ‖ sig)`). Triggers block updates and deletes.
*Integridade → Verificar* recomputes the chain, re-verifies every signature and checks that every queryable record
matches the signed original (catches edited, deleted and injected rows). Record the chain head hash outside the
system (meeting minutes, e-mail) to pin the database state at a given date.
