//! One-off import of results from the first web tool (Node backend, `backend/data/db.json`).
//! Those results were never signed by the devices that produced them, so they are imported under a
//! dedicated device `legacy-import` whose key the server generates and signs with. The dashboard and the
//! ledger therefore show them honestly as "imported by the server", not as device-signed evidence.

use p256::ecdsa::{DerSignature, SigningKey, signature::Signer};
use p256::pkcs8::EncodePublicKey;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::now_ms;

const DEVICE: &str = "legacy-import";

/// Parses `YYYY-MM-DDTHH:MM:SS[.fff]Z` (what the old backend wrote) into epoch ms.
fn iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[10] != b'T' || !s.ends_with('Z') {
        return None;
    }
    let n = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0, 4)?, n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    let ms = if b.get(19) == Some(&b'.') { s[20..s.len() - 1].get(..3).and_then(|x| x.parse().ok()).unwrap_or(0) } else { 0 };
    // days from civil (Howard Hinnant)
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (mo + if mo > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + h) * 60 + mi) * 60_000 + se * 1000 + ms)
}

pub fn import(c: &mut Connection, json_text: &str, key_path: &std::path::Path) -> rusqlite::Result<usize> {
    let db: Value = serde_json::from_str(json_text).expect("legacy db.json is not valid JSON");
    let results = db.get("results").and_then(Value::as_array).cloned().unwrap_or_default();

    // key: reuse if this device already exists (import is re-runnable and deduplicated by seq)

    let sk = match std::fs::read_to_string(key_path).ok().and_then(|h| hex::decode(h.trim()).ok()).and_then(|b| SigningKey::from_slice(&b).ok()) {
        Some(k) => k,
        None => {
            let k = loop {
                if let Ok(k) = SigningKey::from_slice(&rand::random::<[u8; 32]>()) { break k; }
            };
            std::fs::write(key_path, hex::encode(k.to_bytes())).expect("write legacy key");
            k
        }
    };
    let pub_der = sk.verifying_key().to_public_key_der().expect("encode public key").as_bytes().to_vec();
    let existing: Option<Vec<u8>> = c.query_row("SELECT pubkey FROM devices WHERE id = ?1", [DEVICE], |r| r.get(0)).optional()?;
    match existing {
        None => {
            c.execute(
                "INSERT INTO devices (id, pubkey, name, platform, model, os, app_version, enrolled_ms) VALUES (?1, ?2, 'Testes da versão web antiga (importados)', 'legacy', '', '', 'legacy', ?3)",
                params![DEVICE, pub_der, now_ms()],
            )?;
        }
        Some(k) if k != pub_der => panic!("device {DEVICE} exists with another key; keep the original {}", key_path.display()),
        _ => {}
    }

    let records: Vec<Value> = results
        .iter()
        .filter_map(|r| {
            let seq = r.get("id")?.as_i64()?;
            let ts = r.get("ts").and_then(Value::as_str).and_then(iso_ms)?;
            let mut rec = json!({
                "seq": seq, "ts": ts, "kind": "active",
                "latency": { "target": r.get("target").cloned().unwrap_or(json!("cloudflare")), "p50": r.get("ping"), "jitter": r.get("jitter"), "loss": r.get("loss") },
                "throughput": { "dl": r.get("download"), "ul": r.get("upload"), "target": r.get("target") },
                "net": { "type": r.get("netType"), "eff": r.get("connection") },
                "legacy": r,
            });
            if let (Some(lat), Some(lng)) = (r.get("lat").and_then(Value::as_f64), r.get("lng").and_then(Value::as_f64)) {
                rec["loc"] = json!({ "lat": lat, "lng": lng });
            }
            if r.get("failed").and_then(Value::as_bool) == Some(true) {
                rec["event"] = json!("test_failed");
            }
            Some(rec)
        })
        .collect();
    let n = records.len();
    let batch = json!({ "device_id": DEVICE, "created_ms": now_ms(), "info": { "note": "importado do backend Node antigo" }, "records": records });
    let body = serde_json::to_vec(&batch).unwrap();
    let sig: DerSignature = sk.sign(&body);
    let res = crate::ingest::store_batch(c, DEVICE, body, sig.as_bytes().to_vec(), &batch)?;
    crate::db::audit(c, None, "legacy.import", &res.to_string())?;
    Ok(n)
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso() {
        assert_eq!(super::iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(super::iso_ms("2026-12-02T18:21:39.123Z"), Some(1_796_235_699_123));
    }
}
