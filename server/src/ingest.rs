//! Device enrollment and signed record upload.
//!
//! Protocol (device side):
//! 1. Generate an ECDSA P-256 key pair once (hardware-backed where possible), keep it forever.
//! 2. `POST /api/v1/enroll` {device_id, pubkey (base64 SPKI DER), token (from MDM), name, platform, model, os, app_version}
//! 3. `POST /api/v1/ingest` with body = JSON batch, headers `x-device-id` and
//!    `x-signature` = base64 DER ECDSA-SHA256 signature over the exact body bytes.
//!    Batch: {"device_id", "created_ms", "info"?: {...}, "records": [{"seq", "ts", "kind", ...}]}
//!    `seq` is a per-device counter starting at 1 that never repeats; resending is safe (deduplicated).
//!
//! Every accepted body is stored verbatim with its signature in the hash-chained `ledger`,
//! so any later edit of the database is detectable (`/api/ledger/verify`).

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::HeaderMap,
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use p256::ecdsa::{DerSignature, VerifyingKey, signature::Verifier};
use p256::pkcs8::DecodePublicKey;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{ApiResult, AppState, bad, now_ms};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/enroll", post(enroll))
        .route("/api/v1/ingest", post(ingest))
}

#[derive(Deserialize)]
struct Enroll {
    device_id: String,
    pubkey: String,
    token: String,
    name: Option<String>,
    platform: Option<String>,
    model: Option<String>,
    os: Option<String>,
    app_version: Option<String>,
}

fn clip(s: Option<String>, n: usize) -> Option<String> {
    s.map(|s| s.chars().take(n).collect())
}

fn valid_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn enroll(State(st): State<AppState>, Json(e): Json<Enroll>) -> ApiResult<Json<Value>> {
    if !crate::auth::ct_eq(e.token.as_bytes(), st.cfg.enroll_token.as_bytes()) {
        return Err(bad(401, "token de cadastro inválido"));
    }
    if !valid_id(&e.device_id) {
        return Err(bad(400, "device_id inválido"));
    }
    let der = B64.decode(e.pubkey.trim()).map_err(|_| bad(400, "pubkey não é base64"))?;
    VerifyingKey::from_public_key_der(&der).map_err(|_| bad(400, "pubkey não é uma chave P-256 SPKI"))?;

    st.db
        .call(move |c| {
            let existing: Option<(Vec<u8>, i64)> = c
                .query_row("SELECT pubkey, revoked FROM devices WHERE id = ?1", [&e.device_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            match existing {
                // re-enrolling with the same key is idempotent (device lost its "enrolled" flag)
                Some((k, 0)) if k == der => return Ok(Ok(())),
                Some((_, 1)) => return Ok(Err(bad(403, "dispositivo revogado"))),
                // a different key for an existing id would let someone impersonate the device
                Some(_) => return Ok(Err(bad(409, "device_id já cadastrado com outra chave; um admin precisa remover o cadastro antigo"))),
                None => {}
            }
            c.execute(
                "INSERT INTO devices (id, pubkey, name, platform, model, os, app_version, enrolled_ms) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                params![e.device_id, der, clip(e.name, 80), clip(e.platform, 20), clip(e.model, 80), clip(e.os, 80), clip(e.app_version, 40), now_ms()],
            )?;
            crate::db::audit(c, None, "device.enroll", &e.device_id)?;
            Ok(Ok(()))
        })
        .await??;
    Ok(Json(json!({ "ok": true })))
}

/// Extracted columns for indexing; the full record is kept as JSON.
#[derive(Default)]
struct Cols {
    lat: Option<f64>,
    lng: Option<f64>,
    acc: Option<f64>,
    rat: Option<String>,
    pci: Option<i64>,
    arfcn: Option<i64>,
    rsrp: Option<f64>,
    rsrq: Option<f64>,
    sinr: Option<f64>,
    rtt: Option<f64>,
    loss: Option<f64>,
    dl: Option<f64>,
    ul: Option<f64>,
    event: Option<String>,
}

fn f(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite())
}
fn s(v: &Value, k: &str, n: usize) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(|x| x.chars().take(n).collect())
}

fn columns(r: &Value) -> Cols {
    let mut c = Cols::default();
    if let Some(l) = r.get("loc") {
        c.lat = f(l, "lat").filter(|x| x.abs() <= 90.0);
        c.lng = f(l, "lng").filter(|x| x.abs() <= 180.0);
        c.acc = f(l, "acc");
    }
    c.rat = s(r, "rat", 16);
    c.event = s(r, "event", 40);
    // serving cell = first cell marked registered, else the first one
    if let Some(cells) = r.get("cells").and_then(Value::as_array) {
        if let Some(cell) = cells.iter().find(|x| x.get("reg").and_then(Value::as_bool) == Some(true)).or(cells.first()) {
            c.pci = cell.get("pci").and_then(Value::as_i64);
            c.arfcn = cell.get("arfcn").and_then(Value::as_i64);
            c.rsrp = f(cell, "rsrp");
            c.rsrq = f(cell, "rsrq");
            c.sinr = f(cell, "sinr");
        }
    }
    if let Some(l) = r.get("latency") {
        c.rtt = f(l, "p50");
        c.loss = f(l, "loss");
    }
    if let Some(t) = r.get("throughput") {
        c.dl = f(t, "dl");
        c.ul = f(t, "ul");
    }
    c
}

pub fn chain_hash(prev: &[u8], id: i64, device_id: &str, received_ms: i64, body: &[u8], sig: &[u8]) -> Vec<u8> {
    let mut h = Sha256::new();
    h.update(prev);
    h.update(id.to_le_bytes());
    h.update(device_id.as_bytes());
    h.update(received_ms.to_le_bytes());
    h.update(Sha256::digest(body));
    h.update(sig);
    h.finalize().to_vec()
}

/// Accepts DER (Java/.NET/OpenSSL) or raw 64-byte r‖s (WebCrypto / IEEE P1363) ECDSA-SHA256 signatures.
pub fn verify_sig(pubkey_der: &[u8], body: &[u8], sig: &[u8]) -> bool {
    let Ok(vk) = VerifyingKey::from_public_key_der(pubkey_der) else { return false };
    if sig.len() == 64 {
        return p256::ecdsa::Signature::from_slice(sig).is_ok_and(|s| vk.verify(body, &s).is_ok());
    }
    DerSignature::from_bytes(sig).is_ok_and(|s| vk.verify(body, &s).is_ok())
}

async fn ingest(State(st): State<AppState>, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let device_id = headers.get("x-device-id").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let sig = headers
        .get("x-signature")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| B64.decode(v.trim()).ok())
        .ok_or_else(|| bad(401, "assinatura ausente"))?;
    if !valid_id(&device_id) {
        return Err(bad(400, "x-device-id inválido"));
    }
    let batch: Value = serde_json::from_slice(&body).map_err(|_| bad(400, "JSON inválido"))?;
    if batch.get("device_id").and_then(Value::as_str) != Some(device_id.as_str()) {
        return Err(bad(400, "device_id do corpo difere do cabeçalho"));
    }
    match batch.get("records").and_then(Value::as_array) {
        None => return Err(bad(400, "records ausente")),
        Some(r) if r.len() > 10_000 => return Err(bad(413, "lote grande demais")),
        _ => {}
    }

    let body = body.to_vec();
    st.db
        .call(move |c| {
            let dev: Option<(Vec<u8>, i64)> = c
                .query_row("SELECT pubkey, revoked FROM devices WHERE id = ?1", [&device_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let Some((pubkey, revoked)) = dev else { return Ok(Err(bad(401, "dispositivo não cadastrado"))) };
            if revoked != 0 {
                return Ok(Err(bad(403, "dispositivo revogado")));
            }
            if !verify_sig(&pubkey, &body, &sig) {
                return Ok(Err(bad(401, "assinatura inválida")));
            }

            let records = batch["records"].as_array().expect("checked above");
            let now = now_ms();
            let tx = c.transaction()?;
            let (last_id, prev): (i64, Vec<u8>) = tx
                .query_row("SELECT id, hash FROM ledger ORDER BY id DESC LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?
                .unwrap_or((0, vec![0u8; 32]));
            let id = last_id + 1;
            let hash = chain_hash(&prev, id, &device_id, now, &body, &sig);
            tx.execute(
                "INSERT INTO ledger (id, device_id, received_ms, body, sig, prev_hash, hash) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![id, device_id, now, body, sig, prev, hash],
            )?;

            let (mut added, mut dup, mut rejected) = (0u32, 0u32, 0u32);
            let (mut max_seq, mut max_ts) = (0i64, 0i64);
            {
                let mut ins = tx.prepare_cached(
                    "INSERT OR IGNORE INTO records (device_id, seq, ledger_id, ts, kind, lat, lng, acc, rat, pci, arfcn, rsrp, rsrq, sinr, rtt, loss, dl, ul, event, data)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)",
                )?;
                for r in records {
                    let (Some(seq), Some(ts), Some(kind)) = (
                        r.get("seq").and_then(Value::as_i64).filter(|x| *x > 0),
                        r.get("ts").and_then(Value::as_i64),
                        r.get("kind").and_then(Value::as_str).filter(|k| !k.is_empty() && k.len() <= 20),
                    ) else {
                        rejected += 1;
                        continue;
                    };
                    let k = columns(r);
                    let n = ins.execute(params![
                        device_id, seq, id, ts, kind, k.lat, k.lng, k.acc, k.rat, k.pci, k.arfcn, k.rsrp, k.rsrq, k.sinr,
                        k.rtt, k.loss, k.dl, k.ul, k.event, r.to_string()
                    ])?;
                    if n == 1 {
                        added += 1;
                        max_seq = max_seq.max(seq);
                        max_ts = max_ts.max(ts);
                    } else {
                        dup += 1;
                    }
                }
            }
            let info = batch.get("info");
            tx.execute(
                "UPDATE devices SET last_seen_ms = ?2,
                    max_seq = MAX(max_seq, ?3), record_count = record_count + ?4,
                    last_record_ms = MAX(COALESCE(last_record_ms, 0), ?5),
                    app_version = COALESCE(?6, app_version), os = COALESCE(?7, os), model = COALESCE(?8, model), name = COALESCE(?9, name)
                 WHERE id = ?1",
                params![
                    device_id, now, max_seq, added, max_ts,
                    info.and_then(|i| s(i, "app_version", 40)),
                    info.and_then(|i| s(i, "os", 80)),
                    info.and_then(|i| s(i, "model", 80)),
                    info.and_then(|i| s(i, "name", 80)),
                ],
            )?;
            tx.commit()?;
            Ok(Ok(json!({ "ok": true, "ledger_id": id, "added": added, "duplicates": dup, "rejected": rejected })))
        })
        .await?
        .map(Json)
}
