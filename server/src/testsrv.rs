//! Active-test targets for the field devices.
//! - UDP echo (latency, jitter, real packet loss): every datagram ≤ 1400 bytes is sent back unchanged.
//!   No amplification: the reply is never larger than the request.
//! - Throughput over HTTPS: `GET /api/v1/tp/down?bytes=N`, `POST /api/v1/tp/up` (enrolled devices only).

use std::net::SocketAddr;

use axum::{
    Json, Router,
    body::Body,
    extract::{Query, State},
    http::{HeaderMap, header},
    response::Response,
    routing::{get, post},
};
use futures_util::StreamExt;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::UdpSocket;
use tracing::{error, info};

use crate::{ApiResult, AppState, bad, now_ms};

const MAX_DOWN: u64 = 200 * 1024 * 1024;
const MAX_UP: u64 = 100 * 1024 * 1024;

pub async fn udp_echo(addr: SocketAddr) {
    let sock = match UdpSocket::bind(addr).await {
        Ok(s) => s,
        Err(e) => return error!("UDP echo bind {addr}: {e}"),
    };
    info!("UDP echo listening on {addr}");
    let mut buf = [0u8; 1500];
    loop {
        match sock.recv_from(&mut buf).await {
            Ok((n, peer)) if n <= 1400 => {
                let _ = sock.send_to(&buf[..n], peer).await;
            }
            Ok(_) => {}
            Err(e) => error!("UDP echo: {e}"),
        }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/time", get(|| async { Json(json!({ "ms": now_ms() })) }))
        .route("/api/v1/tp/down", get(down))
        .route("/api/v1/tp/up", post(up).layer(axum::extract::DefaultBodyLimit::max(MAX_UP as usize)))
}

/// Throughput endpoints are reachable only by enrolled, non-revoked devices (cheap check, no signature:
/// these carry no evidence, the device signs the *result* it uploads).
async fn require_device(st: &AppState, headers: &HeaderMap) -> ApiResult<()> {
    let id = headers.get("x-device-id").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let ok = st
        .db
        .call(move |c| c.query_row("SELECT 1 FROM devices WHERE id = ?1 AND revoked = 0", [id], |_| Ok(())).optional())
        .await?;
    ok.ok_or_else(|| bad(401, "dispositivo não cadastrado"))
}

#[derive(Deserialize)]
struct Down {
    bytes: Option<u64>,
}

static CHUNK: std::sync::LazyLock<bytes::Bytes> = std::sync::LazyLock::new(|| {
    // incompressible payload so no middlebox can inflate results by compressing
    let mut v = vec![0u8; 256 * 1024];
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
    for b in v.iter_mut() {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        *b = x as u8;
    }
    bytes::Bytes::from(v)
});

async fn down(State(st): State<AppState>, headers: HeaderMap, Query(q): Query<Down>) -> ApiResult<Response> {
    require_device(&st, &headers).await?;
    let total = q.bytes.unwrap_or(10 * 1024 * 1024).clamp(1, MAX_DOWN);
    let stream = futures_util::stream::unfold(total, |left| async move {
        if left == 0 {
            return None;
        }
        let n = left.min(CHUNK.len() as u64);
        Some((Ok::<_, std::io::Error>(CHUNK.slice(..n as usize)), left - n))
    });
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, total)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(stream))
        .unwrap())
}

async fn up(State(st): State<AppState>, headers: HeaderMap, body: Body) -> ApiResult<Json<Value>> {
    require_device(&st, &headers).await?;
    let t0 = std::time::Instant::now();
    let mut n: u64 = 0;
    let mut s = body.into_data_stream();
    while let Some(chunk) = s.next().await {
        match chunk {
            Ok(c) => n += c.len() as u64,
            Err(_) => break, // client aborted (timed test): report what arrived
        }
    }
    Ok(Json(json!({ "received": n, "ms": t0.elapsed().as_millis() as u64 })))
}
