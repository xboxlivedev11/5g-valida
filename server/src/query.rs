//! Dashboard read APIs. The server never judges results: it aggregates and shows raw measurements.

use std::collections::HashMap;

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use rusqlite::{OptionalExtension, params, params_from_iter, types::Value as Sql};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    ApiResult, AppState,
    auth::{Admin, User},
    bad,
    db::audit,
    ingest::{chain_hash, verify_sig},
    now_ms,
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/summary", get(summary))
        .route("/api/devices", get(devices))
        .route("/api/devices/{id}", put(update_device).delete(delete_device))
        .route("/api/records", get(records))
        .route("/api/records.csv", get(records_csv))
        .route("/api/coverage", get(coverage))
        .route("/api/outages", get(outages))
        .route("/api/ledger/verify", post(verify_ledger))
        .route("/api/enroll-token", get(enroll_token))
        .route("/api/stability", get(stability))
        .route("/api/gaps", get(gaps))
}

/// Periods without collection: browser/page closed (app_closed), page frozen by the OS (app_paused), page closed (page_closed).
/// These are not network failures; listed so they are never mistaken for one.
async fn gaps(State(st): State<AppState>, _u: User, Query(f): Query<Filter>) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(move |c| {
            let f = Filter { kind: Some("heartbeat".into()), rat: None, ..f };
            let (w, p) = f.sql("event IN ('app_closed', 'app_paused', 'page_closed', 'page_state')");
            let mut q = c.prepare(&format!("SELECT device_id, ts, event, data FROM records WHERE {w} ORDER BY ts DESC LIMIT 5000"))?;
            let rows = q.query_map(params_from_iter(p), |r| {
                let d: Value = serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or(Value::Null);
                Ok(json!({
                    "device_id": r.get::<_, String>(0)?, "ts": r.get::<_, i64>(1)?, "event": r.get::<_, String>(2)?,
                    "ms": d.get("closed_ms").or(d.get("paused_ms")).cloned().unwrap_or(Value::Null),
                    "reason": d.get("reason").cloned().unwrap_or(Value::Null), "page": d.get("page").cloned().unwrap_or(Value::Null),
                }))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(Value::Array(v)))
}

/// Continuous-test records (start / per-minute chunks with raw samples / summary) in the window.
async fn stability(State(st): State<AppState>, _u: User, Query(f): Query<Filter>) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(move |c| {
            let f = Filter { kind: Some("active".into()), rat: None, ..f };
            let (w, p) = f.sql("json_extract(data, '$.test') LIKE 'stability%'");
            let mut q = c.prepare(&format!("SELECT device_id, ts, data FROM records WHERE {w} ORDER BY ts LIMIT 20000"))?;
            let rows = q.query_map(params_from_iter(p), |r| {
                let data: String = r.get(2)?;
                Ok(json!({ "device_id": r.get::<_, String>(0)?, "ts": r.get::<_, i64>(1)?, "data": serde_json::from_str::<Value>(&data).unwrap_or(Value::Null) }))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(Value::Array(v)))
}

/// Admin-only: the enrollment code, to build the web collector setup link (also what SOTI pushes to the apps).
async fn enroll_token(State(st): State<AppState>, Admin(a): Admin) -> ApiResult<Json<Value>> {
    let tok = st.cfg.enroll_token.clone();
    st.db.call(move |c| audit(c, Some(&a.username), "enroll.token.view", "")).await?;
    Ok(Json(json!({ "token": tok })))
}

/// Common filters: time window (ms, device clock), device, kind, rat.
#[derive(Deserialize, Default, Clone)]
struct Filter {
    from: Option<i64>,
    to: Option<i64>,
    device: Option<String>,
    kind: Option<String>,
    rat: Option<String>,
    limit: Option<i64>,
    cell: Option<f64>,
    /// coverage: 1 = only samples taken with the page visible (drops what the browser/OS may have caused)
    visible: Option<u8>,
}

impl Filter {
    fn sql(&self, extra: &str) -> (String, Vec<Sql>) {
        let mut w = vec!["ts >= ?".to_string(), "ts <= ?".to_string()];
        let mut p: Vec<Sql> = vec![
            Sql::Integer(self.from.unwrap_or(now_ms() - 86_400_000)),
            Sql::Integer(self.to.unwrap_or(now_ms() + 600_000)),
        ];
        if let Some(d) = self.device.as_ref().filter(|d| !d.is_empty()) {
            w.push("device_id = ?".into());
            p.push(Sql::Text(d.clone()));
        }
        if let Some(k) = self.kind.as_ref().filter(|k| !k.is_empty()) {
            w.push("kind = ?".into());
            p.push(Sql::Text(k.clone()));
        }
        if let Some(r) = self.rat.as_ref().filter(|r| !r.is_empty()) {
            w.push("rat = ?".into());
            p.push(Sql::Text(r.clone()));
        }
        if !extra.is_empty() {
            w.push(extra.into());
        }
        (w.join(" AND "), p)
    }
}

async fn summary(State(st): State<AppState>, _u: User) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(|c| {
            let now = now_ms();
            let q = |sql: &str, p: i64| -> rusqlite::Result<i64> { c.query_row(sql, [p], |r| r.get(0)) };
            Ok(json!({
                "devices": q("SELECT COUNT(*) FROM devices WHERE revoked = 0 AND ?1 > 0", 1)?,
                "online": q("SELECT COUNT(*) FROM devices WHERE revoked = 0 AND last_seen_ms > ?1", now - 5 * 60_000)?,
                "records_24h": q("SELECT COUNT(*) FROM records WHERE ts > ?1", now - 86_400_000)?,
                "ledger": q("SELECT COUNT(*) FROM ledger WHERE ?1 > 0", 1)?,
                "now": now,
            }))
        })
        .await?;
    Ok(Json(v))
}

async fn devices(State(st): State<AppState>, _u: User) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(|c| {
            let mut q = c.prepare(
                "SELECT d.id, d.name, d.platform, d.model, d.os, d.app_version, d.enrolled_ms, d.last_seen_ms, d.last_record_ms,
                        d.max_seq, d.record_count, d.revoked,
                        (SELECT json_object('ts', ts, 'rat', rat, 'pci', pci, 'rsrp', rsrp, 'sinr', sinr, 'lat', lat, 'lng', lng)
                           FROM records r WHERE r.device_id = d.id AND r.kind = 'radio' ORDER BY ts DESC LIMIT 1)
                 FROM devices d ORDER BY d.name, d.id",
            )?;
            let rows = q.query_map([], |r| {
                let max_seq: i64 = r.get(9)?;
                let count: i64 = r.get(10)?;
                let last: Option<String> = r.get(12)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "name": r.get::<_, Option<String>>(1)?, "platform": r.get::<_, Option<String>>(2)?,
                    "model": r.get::<_, Option<String>>(3)?, "os": r.get::<_, Option<String>>(4)?, "app_version": r.get::<_, Option<String>>(5)?,
                    "enrolled_ms": r.get::<_, i64>(6)?, "last_seen_ms": r.get::<_, Option<i64>>(7)?, "last_record_ms": r.get::<_, Option<i64>>(8)?,
                    "max_seq": max_seq, "records": count,
                    // records the device numbered but the server never received (lost or withheld)
                    "missing": (max_seq - count).max(0),
                    "revoked": r.get::<_, i64>(11)? != 0,
                    "last_radio": last.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
                }))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(Value::Array(v)))
}

#[derive(Deserialize)]
struct UpdDevice {
    name: Option<String>,
    revoked: Option<bool>,
}
async fn update_device(State(st): State<AppState>, Admin(a): Admin, Path(id): Path<String>, Json(u): Json<UpdDevice>) -> ApiResult<Json<Value>> {
    st.db
        .call(move |c| {
            let n = c.execute(
                "UPDATE devices SET name = COALESCE(?2, name), revoked = COALESCE(?3, revoked) WHERE id = ?1",
                params![id, u.name.map(|n| n.chars().take(80).collect::<String>()), u.revoked.map(i64::from)],
            )?;
            if n == 0 {
                return Ok(Err(bad(404, "dispositivo não encontrado")));
            }
            audit(c, Some(&a.username), "device.update", &format!("{id} revoked={:?}", u.revoked))?;
            Ok(Ok(()))
        })
        .await??;
    Ok(Json(json!({ "ok": true })))
}

/// Removes the enrollment (so the device can enroll again with a new key). Its records and
/// ledger entries stay; the old key is kept in `retired_keys` so signatures remain verifiable.
async fn delete_device(State(st): State<AppState>, Admin(a): Admin, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    st.db
        .call(move |c| {
            let tx = c.transaction()?;
            let n = tx.execute(
                "INSERT INTO retired_keys (device_id, pubkey, retired_ms) SELECT id, pubkey, ?2 FROM devices WHERE id = ?1",
                params![id, now_ms()],
            )?;
            if n == 0 {
                return Ok(Err(bad(404, "dispositivo não encontrado")));
            }
            tx.execute("DELETE FROM devices WHERE id = ?1", [&id])?;
            audit(&tx, Some(&a.username), "device.delete", &id)?;
            tx.commit()?;
            Ok(Ok(()))
        })
        .await??;
    Ok(Json(json!({ "ok": true })))
}

const REC_COLS: &str = "device_id, seq, ts, kind, lat, lng, acc, rat, pci, arfcn, rsrp, rsrq, sinr, rtt, loss, dl, ul, event";

fn fetch_records(c: &rusqlite::Connection, f: &Filter, with_data: bool) -> rusqlite::Result<Vec<Vec<Sql>>> {
    let (w, p) = f.sql("");
    let limit = f.limit.unwrap_or(5000).clamp(1, 200_000);
    let sql = format!("SELECT {REC_COLS}{} FROM records WHERE {w} ORDER BY ts DESC LIMIT {limit}", if with_data { ", data" } else { "" });
    let mut q = c.prepare(&sql)?;
    let n = q.column_count();
    let rows = q.query_map(params_from_iter(p), |r| (0..n).map(|i| r.get::<_, Sql>(i)).collect())?;
    rows.collect()
}

fn sql_to_json(v: &Sql) -> Value {
    match v {
        Sql::Null => Value::Null,
        Sql::Integer(i) => json!(i),
        Sql::Real(f) => json!(f),
        Sql::Text(s) => json!(s),
        Sql::Blob(_) => Value::Null,
    }
}

async fn records(State(st): State<AppState>, _u: User, Query(f): Query<Filter>) -> ApiResult<Json<Value>> {
    let rows = st.db.call(move |c| fetch_records(c, &f, false)).await?;
    let cols: Vec<&str> = REC_COLS.split(", ").collect();
    Ok(Json(json!({
        "columns": cols,
        "rows": rows.iter().map(|r| r.iter().map(sql_to_json).collect::<Vec<_>>()).collect::<Vec<_>>(),
    })))
}

async fn records_csv(State(st): State<AppState>, u: User, Query(f): Query<Filter>) -> ApiResult<Response> {
    let who = u.username.clone();
    let rows = st
        .db
        .call(move |c| {
            let rows = fetch_records(c, &f, true)?;
            audit(c, Some(&who), "export.csv", &format!("{} linhas", rows.len()))?;
            Ok(rows)
        })
        .await?;
    let mut out = format!("{REC_COLS}, data\n").replace(", ", ",");
    for r in rows {
        let line: Vec<String> = r
            .iter()
            .map(|v| match v {
                Sql::Null => String::new(),
                Sql::Integer(i) => i.to_string(),
                Sql::Real(f) => f.to_string(),
                Sql::Text(s) => format!("\"{}\"", s.replace('"', "\"\"")),
                Sql::Blob(_) => String::new(),
            })
            .collect();
        out.push_str(&line.join(","));
        out.push('\n');
    }
    Ok((
        [(header::CONTENT_TYPE, "text/csv; charset=utf-8"), (header::CONTENT_DISPOSITION, "attachment; filename=\"5g-valida.csv\"")],
        out,
    )
        .into_response())
}

/// Coverage grid: radio samples bucketed into square cells of `cell` metres (default 10).
/// Position along a GPS track at time `t` (ms): linear interpolation between the surrounding fixes
/// (if both are within 30 s), else the nearest fix within 15 s. Fixes worse than 100 m are ignored.
/// Devices are moving (tablets in tractors): every sample is placed where it was taken, not where its minute record is.
struct Track(Vec<(i64, f64, f64, Option<f64>)>); // (t ms, lat, lng, speed km/h)
impl Track {
    fn parse(v: Option<&Value>, base: i64) -> Track {
        let mut pts: Vec<(i64, f64, f64, Option<f64>)> = v
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|p| {
                        let p = p.as_array()?;
                        let acc = p.get(3).and_then(Value::as_f64).unwrap_or(0.0);
                        if acc > 100.0 { return None; }
                        Some((base + p.first()?.as_f64()? as i64, p.get(1)?.as_f64()?, p.get(2)?.as_f64()?, p.get(4).and_then(Value::as_f64)))
                    })
                    .collect()
            })
            .unwrap_or_default();
        pts.sort_by_key(|p| p.0);
        Track(pts)
    }
    fn at(&self, t: i64) -> Option<(f64, f64, Option<f64>)> {
        let v = &self.0;
        if v.is_empty() { return None; }
        let i = v.partition_point(|p| p.0 <= t);
        let before = i.checked_sub(1).map(|k| v[k]);
        let after = v.get(i).copied();
        match (before, after) {
            (Some(a), Some(b)) if t - a.0 <= 30_000 && b.0 - t <= 30_000 && b.0 > a.0 => {
                let k = (t - a.0) as f64 / (b.0 - a.0) as f64;
                Some((a.1 + (b.1 - a.1) * k, a.2 + (b.2 - a.2) * k, a.3.or(b.3)))
            }
            (a, b) => {
                let best = [a, b].into_iter().flatten().min_by_key(|p| (p.0 - t).abs())?;
                ((best.0 - t).abs() <= 15_000).then_some((best.1, best.2, best.3))
            }
        }
    }
}

async fn coverage(State(st): State<AppState>, _u: User, Query(f): Query<Filter>) -> ApiResult<Json<Value>> {
    let cell_m = f.cell.unwrap_or(10.0).clamp(2.0, 500.0);
    let only_visible = f.visible == Some(1);
    let v = st
        .db
        .call(move |c| {
            let (w, p) = f.sql("lat IS NOT NULL AND lng IS NOT NULL AND kind IN ('radio', 'service', 'active')");
            let mut q = c.prepare(&format!(
                "SELECT lat, lng, rat, rsrp, rsrq, sinr, kind, event, rtt, loss, dl, ul, ts, device_id,
                        CASE WHEN json_type(data, '$.track') = 'array' THEN data END, json_extract(data, '$.stab')
                 FROM records WHERE {w} ORDER BY ts"
            ))?;
            #[derive(Default)]
            struct B {
                n: u32,
                no_service: u32,
                rsrp: Vec<f64>,
                rsrq: Vec<f64>,
                sinr: Vec<f64>,
                rats: HashMap<String, u32>,
                n_active: u32,
                no_data: u32,
                drops: u32,
                pings: u32,
                lost: u32,
                rtt: Vec<f64>,
                loss: Vec<f64>,
                dl: Vec<f64>,
                ul: Vec<f64>,
                spd: Vec<f64>,
            }
            let mut grid: HashMap<(i64, i64), B> = HashMap::new();
            let dlat = cell_m / 111_320.0;
            let key = |lat: f64, lng: f64| {
                let dlng = dlat / lat.to_radians().cos().max(0.01);
                ((lat / dlat).floor() as i64, (lng / dlng).floor() as i64)
            };
            let mut drop_pts: Vec<Value> = vec![];
            // runs of lost pings per device+session, carried across the per-minute records (a drop can straddle two minutes)
            struct Run { t0: i64, last: i64, lat: f64, lng: f64, n: u32, hidden: bool }
            let mut runs: HashMap<String, Run> = HashMap::new();
            let mut finish = |grid: &mut HashMap<(i64, i64), B>, dev: &str, r: Run, end: Option<i64>| {
                if r.n >= 3 {
                    grid.entry(key(r.lat, r.lng)).or_default().drops += 1;
                    drop_pts.push(json!({ "lat": r.lat, "lng": r.lng, "ts": r.t0, "device_id": dev, "lost": r.n, "ms": end.map(|e| e - r.t0), "page_hidden": r.hidden }));
                }
            };
            let mut rows = q.query(params_from_iter(p))?;
            while let Some(r) = rows.next()? {
                let (lat, lng): (f64, f64) = (r.get(0)?, r.get(1)?);
                let kind: String = r.get(6)?;
                let event: Option<String> = r.get(7)?;
                let ts: i64 = r.get(12)?;
                if kind == "active" {
                    // a probe minute recorded while a continuous test ran is already counted, sample by sample, by that test
                    if r.get::<_, Option<String>>(15)?.is_some() { continue; }
                    if let Some(data) = r.get::<_, Option<String>>(14)? {
                        let d: Value = serde_json::from_str(&data).unwrap_or(Value::Null);
                        let trk = Track::parse(d.get("track"), ts);
                        let samples = d.get("samples").and_then(Value::as_array).cloned().unwrap_or_default();
                        let dev: String = r.get(13)?;
                        let rk = format!("{dev}|{}", d.get("session").and_then(Value::as_str).unwrap_or(""));
                        let gap = d.get("interval_ms").and_then(Value::as_i64).unwrap_or(5000).max(1000) * 3;
                        for s in &samples {
                            let Some(s) = s.as_array() else { continue };
                            let t = ts + s.first().and_then(Value::as_f64).unwrap_or(0.0) as i64;
                            let rtt = s.get(1).and_then(Value::as_f64);
                            let flags = s.get(2).and_then(Value::as_u64).unwrap_or(0);
                            if only_visible && flags & 1 != 0 { continue; } // page hidden: possibly the browser, not the network
                            let (la, ln, sp) = trk.at(t).unwrap_or((lat, lng, None));
                            let b = grid.entry(key(la, ln)).or_default();
                            b.pings += 1;
                            match rtt {
                                Some(x) => {
                                    b.rtt.push(x);
                                    if let Some(r) = runs.remove(&rk) { finish(&mut grid, &dev, r, Some(t)); }
                                }
                                None => {
                                    b.lost += 1;
                                    match runs.get_mut(&rk) {
                                        Some(r) if t - r.last <= gap => { r.n += 1; r.last = t; r.hidden |= flags & 1 != 0; }
                                        _ => {
                                            if let Some(r) = runs.remove(&rk) { finish(&mut grid, &dev, r, None); }
                                            runs.insert(rk.clone(), Run { t0: t, last: t, lat: la, lng: ln, n: 1, hidden: flags & 1 != 0 });
                                        }
                                    }
                                }
                            }
                            if let Some(x) = sp { grid.entry(key(la, ln)).or_default().spd.push(x); }
                        }
                        // throughput per second under load, each second where it was measured
                        let up = d.get("load").and_then(Value::as_str) == Some("up");
                        if let Some(m) = d.get("mbps").and_then(Value::as_array) {
                            for (i, v) in m.iter().enumerate() {
                                let Some(v) = v.as_f64() else { continue };
                                let (la, ln, _) = trk.at(ts + (i as i64 + 1) * 1000).unwrap_or((lat, lng, None));
                                let b = grid.entry(key(la, ln)).or_default();
                                if up { b.ul.push(v) } else { b.dl.push(v) }
                            }
                        }
                        let b = grid.entry(key(lat, lng)).or_default();
                        b.n_active += 1;
                        if samples.is_empty() {
                            // e.g. a full test with a track: one value, at the position where it started
                            if let Some(x) = r.get::<_, Option<f64>>(8)? { b.rtt.push(x); }
                            if let Some(x) = r.get::<_, Option<f64>>(9)? { b.loss.push(x); }
                            if let Some(x) = r.get::<_, Option<f64>>(10)? { b.dl.push(x); }
                            if let Some(x) = r.get::<_, Option<f64>>(11)? { b.ul.push(x); }
                        }
                        continue;
                    }
                    let b = grid.entry(key(lat, lng)).or_default();
                    b.n_active += 1;
                    if let Some(x) = r.get::<_, Option<f64>>(8)? { b.rtt.push(x); }
                    if let Some(x) = r.get::<_, Option<f64>>(9)? { b.loss.push(x); }
                    if let Some(x) = r.get::<_, Option<f64>>(10)? { b.dl.push(x); }
                    if let Some(x) = r.get::<_, Option<f64>>(11)? { b.ul.push(x); }
                    continue;
                }
                let b = grid.entry(key(lat, lng)).or_default();
                if event.as_deref() == Some("data_lost") { b.no_data += 1; continue; }
                if kind == "service" && event.as_deref() != Some("service_lost") { continue; }
                b.n += 1;
                let rat: Option<String> = r.get(2)?;
                if rat.as_deref() == Some("NONE") || event.as_deref() == Some("service_lost") {
                    b.no_service += 1;
                }
                if let Some(x) = r.get::<_, Option<f64>>(3)? { b.rsrp.push(x); }
                if let Some(x) = r.get::<_, Option<f64>>(4)? { b.rsrq.push(x); }
                if let Some(x) = r.get::<_, Option<f64>>(5)? { b.sinr.push(x); }
                if let Some(rat) = rat { *b.rats.entry(rat).or_default() += 1; }
            }
            for (k, r) in runs.drain() {
                let dev = k.split('|').next().unwrap_or("").to_string();
                finish(&mut grid, &dev, r, None); // still lost at the end of the data
            }
            fn med(v: &mut [f64]) -> Option<f64> {
                if v.is_empty() { return None; }
                v.sort_by(|a, b| a.total_cmp(b));
                Some(v[v.len() / 2])
            }
            fn pct(v: &mut [f64], p: f64) -> Option<f64> {
                if v.is_empty() { return None; }
                v.sort_by(|a, b| a.total_cmp(b));
                Some(v[((v.len() as f64 * p) as usize).min(v.len() - 1)])
            }
            let min = |v: &[f64]| v.iter().copied().reduce(f64::min);
            let cells: Vec<Value> = grid
                .into_iter()
                .map(|((i, j), mut b)| {
                    let lat0 = i as f64 * dlat;
                    let dlng = dlat / (lat0 + dlat / 2.0).to_radians().cos().max(0.01);
                    // loss: individual pings where there are some, else the minute summaries (older records)
                    let loss = if b.pings > 0 {
                        Some(b.lost as f64 / b.pings as f64 * 100.0)
                    } else if b.loss.is_empty() {
                        None
                    } else {
                        Some(b.loss.iter().sum::<f64>() / b.loss.len() as f64)
                    };
                    json!({
                        "s": lat0, "w": j as f64 * dlng, "n": lat0 + dlat, "e": (j + 1) as f64 * dlng,
                        "count": b.n, "no_service": b.no_service,
                        "rsrp": med(&mut b.rsrp), "rsrp_min": min(&b.rsrp),
                        "rsrq": med(&mut b.rsrq), "sinr": med(&mut b.sinr), "sinr_min": min(&b.sinr),
                        "rats": b.rats,
                        "n_active": b.n_active, "no_data": b.no_data, "drops": b.drops, "pings": b.pings, "lost": b.lost,
                        "rtt": med(&mut b.rtt), "rtt_p95": pct(&mut b.rtt, 0.95), "loss": loss,
                        "dl": med(&mut b.dl), "dl_min": min(&b.dl), "ul": med(&mut b.ul), "ul_min": min(&b.ul),
                        "spd": med(&mut b.spd),
                    })
                })
                .collect();
            drop_pts.sort_by_key(|d| std::cmp::Reverse(d["ts"].as_i64().unwrap_or(0)));
            drop_pts.truncate(5000);
            Ok(json!({ "cell_m": cell_m, "cells": cells, "drops": drop_pts }))
        })
        .await?;
    Ok(Json(v))
}

/// Outages from paired `<x>_lost` / `<x>_restored` events (x = service: radio, data: data path).
async fn outages(State(st): State<AppState>, _u: User, Query(f): Query<Filter>) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(move |c| {
            let (w, p) = f.sql("kind = 'service' AND (event LIKE '%\\_lost' ESCAPE '\\' OR event LIKE '%\\_restored' ESCAPE '\\')");
            let mut q = c.prepare(&format!(
                "SELECT r.device_id, d.name, r.ts, r.event, r.lat, r.lng, r.data FROM records r LEFT JOIN devices d ON d.id = r.device_id
                 WHERE {} ORDER BY r.device_id, r.ts",
                w.replace("ts ", "r.ts ").replace("device_id =", "r.device_id =").replace("kind =", "r.kind =").replace("rat =", "r.rat =").replace("event", "r.event")
            ))?;
            let mut open: HashMap<(String, String), Value> = HashMap::new();
            let mut out = vec![];
            let mut rows = q.query(params_from_iter(p))?;
            while let Some(r) = rows.next()? {
                let (dev, name, ts, ev): (String, Option<String>, i64, String) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
                let (lat, lng): (Option<f64>, Option<f64>) = (r.get(4)?, r.get(5)?);
                let data: Value = serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or(Value::Null);
                if let Some(what) = ev.strip_suffix("_lost") {
                    open.entry((dev.clone(), what.to_string())).or_insert(json!({
                        "device_id": dev, "device": name, "type": what, "start": ts, "lat": lat, "lng": lng,
                        "last_cell": data.get("last_cell").cloned().unwrap_or(Value::Null),
                        "page": data.get("page").cloned().unwrap_or(Value::Null), // page visible/focused/online when it started
                    }));
                } else if let Some(what) = ev.strip_suffix("_restored") {
                    if let Some(mut o) = open.remove(&(dev.clone(), what.to_string())) {
                        let start = o["start"].as_i64().unwrap_or(ts);
                        o["end"] = json!(ts);
                        o["duration_ms"] = json!(ts - start);
                        // moving devices: where the outage ended and the path driven while it lasted
                        o["end_lat"] = json!(lat);
                        o["end_lng"] = json!(lng);
                        if let Some(t) = data.get("track") { o["track"] = t.clone(); o["track_base"] = json!(ts); } // track offsets are relative to the record ts
                        if let Some(sp) = data.get("speed") { o["speed"] = sp.clone(); }
                        if let Some(pd) = data.get("page_during") { o["page_during"] = pd.clone(); } // seconds hidden/offline/paused during it
                        out.push(o);
                    }
                }
            }
            for (_, mut o) in open {
                o["end"] = Value::Null; // still ongoing (or the device has not uploaded the recovery yet)
                out.push(o);
            }
            out.sort_by_key(|o| std::cmp::Reverse(o["start"].as_i64().unwrap_or(0)));
            Ok(Value::Array(out))
        })
        .await?;
    Ok(Json(v))
}

/// Re-walks the whole ledger: recomputes every chain hash and re-verifies every device signature.
async fn verify_ledger(State(st): State<AppState>, Admin(a): Admin) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(move |c| {
            let mut keys: HashMap<String, Vec<Vec<u8>>> = HashMap::new();
            {
                let mut q = c.prepare("SELECT id, pubkey FROM devices UNION ALL SELECT device_id, pubkey FROM retired_keys")?;
                let mut rows = q.query([])?;
                while let Some(r) = rows.next()? {
                    keys.entry(r.get(0)?).or_default().push(r.get(1)?);
                }
            }
            let mut q = c.prepare("SELECT id, device_id, received_ms, body, sig, prev_hash, hash FROM ledger ORDER BY id")?;
            let mut rec_q = c.prepare("SELECT data FROM records WHERE device_id = ?1 AND seq = ?2 AND ledger_id = ?3")?;
            let mut rows = q.query([])?;
            let (mut prev, mut expect_id, mut n, mut matched) = (vec![0u8; 32], 1i64, 0u64, 0i64);
            let mut problems: Vec<Value> = vec![];
            while let Some(r) = rows.next()? {
                let (id, dev, rx): (i64, String, i64) = (r.get(0)?, r.get(1)?, r.get(2)?);
                let (body, sig, p, h): (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>) = (r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?);
                n += 1;
                if id != expect_id { problems.push(json!({ "id": id, "problem": format!("faltam entradas antes de {id}") })); }
                if p != prev { problems.push(json!({ "id": id, "problem": "elo anterior não confere" })); }
                if chain_hash(&p, id, &dev, rx, &body, &sig) != h { problems.push(json!({ "id": id, "problem": "hash não confere (conteúdo alterado)" })); }
                if !keys.get(&dev).is_some_and(|ks| ks.iter().any(|k| verify_sig(k, &body, &sig))) {
                    problems.push(json!({ "id": id, "problem": "assinatura do dispositivo não confere" }));
                }
                // the queryable copy must match what the device signed
                if let Some(recs) = serde_json::from_slice::<Value>(&body).ok().and_then(|b| b.get("records").cloned()).and_then(|r| r.as_array().cloned()) {
                    for r in recs {
                        let Some(seq) = r.get("seq").and_then(Value::as_i64) else { continue };
                        if let Some(stored) = rec_q.query_row(params![dev, seq, id], |x| x.get::<_, String>(0)).optional()? {
                            matched += 1;
                            if stored != r.to_string() {
                                problems.push(json!({ "id": id, "problem": format!("registro seq {seq} difere do original assinado") }));
                            }
                        } else if c.query_row("SELECT 1 FROM records WHERE device_id = ?1 AND seq = ?2", params![dev, seq], |_| Ok(())).optional()?.is_none() {
                            // not stored under this entry is normal for a resend; missing entirely is not
                            problems.push(json!({ "id": id, "problem": format!("registro seq {seq} foi apagado do banco") }));
                        }
                    }
                }
                prev = h;
                expect_id = id + 1;
                if problems.len() > 100 { break; }
            }
            drop(rows);
            let total: i64 = c.query_row("SELECT COUNT(*) FROM records", [], |r| r.get(0))?;
            if total != matched && problems.len() <= 100 {
                problems.push(json!({ "id": null, "problem": format!("{} registro(s) no banco sem origem assinada (inseridos por fora)", total - matched) }));
            }
            let head: Option<String> = c.query_row("SELECT hex(hash) FROM ledger ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).optional()?;
            audit(c, Some(&a.username), "ledger.verify", &format!("{n} entradas, {} problemas", problems.len()))?;
            Ok(json!({ "entries": n, "ok": problems.is_empty(), "problems": problems, "head": head }))
        })
        .await?;
    Ok(Json(v))
}
