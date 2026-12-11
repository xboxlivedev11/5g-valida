//! 5G Valida server: receives signed measurements from field devices (Android/Windows),
//! stores them tamper-evidently, serves active-test targets and the admin dashboard.

mod auth;
mod db;
mod ingest;
mod legacy;
mod query;
mod testsrv;
mod web;

use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use axum::{Router, extract::DefaultBodyLimit};
use serde::{Deserialize, Serialize};
use tracing::{error, info};

#[derive(Clone, Serialize, Deserialize)]
pub struct Config {
    /// HTTPS listener with the self-signed certificate (intranet use). Empty = disabled.
    #[serde(default)]
    pub https_addr: String,
    /// Plain HTTP listener for a TLS-terminating tunnel (ngrok) on the same machine. Empty = disabled.
    #[serde(default)]
    pub http_addr: String,
    /// Browser origins allowed to call the API (the GitHub Pages site).
    #[serde(default)]
    pub cors_origins: Vec<String>,
    pub udp_addr: String,
    /// Shared secret pushed to devices by the MDM; required to enroll a new device.
    pub enroll_token: String,
    /// Extra DNS names / IPs for the self-signed certificate.
    pub tls_names: Vec<String>,
    pub session_hours: i64,
    pub backup_keep: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            https_addr: String::new(),
            http_addr: "127.0.0.1:3000".into(),
            cors_origins: vec!["https://xboxlivedev11.github.io".into()],
            udp_addr: "0.0.0.0:8444".into(),
            enroll_token: hex::encode(rand::random::<[u8; 16]>()),
            tls_names: vec!["localhost".into(), "127.0.0.1".into()],
            session_hours: 12,
            backup_keep: 14,
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: db::Db,
    pub cfg: Arc<Config>,
    pub login_guard: Arc<auth::LoginGuard>,
    pub data_dir: Arc<PathBuf>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// JSON error responses with a Portuguese message for the dashboard.
pub struct ApiError(pub axum::http::StatusCode, pub String);
impl axum::response::IntoResponse for ApiError {
    fn into_response(self) -> axum::response::Response {
        (self.0, axum::Json(serde_json::json!({ "error": self.1 }))).into_response()
    }
}
impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        error!("db: {e}");
        ApiError(axum::http::StatusCode::INTERNAL_SERVER_ERROR, "erro interno (banco de dados)".into())
    }
}
pub type ApiResult<T> = Result<T, ApiError>;
pub fn bad(code: u16, msg: impl Into<String>) -> ApiError {
    ApiError(axum::http::StatusCode::from_u16(code).unwrap(), msg.into())
}

fn load_config(dir: &std::path::Path) -> Config {
    let p = dir.join("config.json");
    if let Ok(s) = std::fs::read_to_string(&p) {
        match serde_json::from_str(&s) {
            Ok(c) => return c,
            Err(e) => panic!("invalid {}: {e}", p.display()),
        }
    }
    let c = Config::default();
    std::fs::write(&p, serde_json::to_string_pretty(&c).unwrap()).expect("write config");
    info!("created {}", p.display());
    c
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt().with_target(false).init();
    // ring (not aws-lc-rs) so the server cross-compiles for Android without cmake/NASM.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let mut args = std::env::args().skip(1);
    let mut data_dir = PathBuf::from("data");
    let mut import: Option<PathBuf> = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--data" => data_dir = PathBuf::from(args.next().expect("--data <dir>")),
            "--import-legacy" => import = Some(PathBuf::from(args.next().expect("--import-legacy <db.json>"))),
            "-h" | "--help" => {
                println!("valida-server [--data <dir>] [--import-legacy <old backend db.json>]   (config: <dir>/config.json, created on first run)");
                return;
            }
            other => panic!("unknown argument {other}"),
        }
    }
    std::fs::create_dir_all(&data_dir).expect("create data dir");
    let cfg = load_config(&data_dir);
    let db = db::Db::open(&data_dir.join("valida.db")).expect("open database");
    { let note = data_dir.join("initial-admin.txt"); db.call(move |c| auth::bootstrap_admin(c, &note)).await }.expect("bootstrap admin");

    if let Some(p) = import {
        let json = std::fs::read_to_string(&p).expect("read legacy db");
        let key = data_dir.join("legacy-import-key.hex");
        let n = db.call(move |c| legacy::import(c, &json, &key)).await.expect("legacy import");
        info!("imported {n} legacy results from {}", p.display());
        return;
    }

    let state = AppState {
        db,
        cfg: Arc::new(cfg.clone()),
        login_guard: Arc::new(auth::LoginGuard::default()),
        data_dir: Arc::new(data_dir.clone()),
    };

    // UDP echo for latency / packet-loss tests
    let udp_addr: SocketAddr = cfg.udp_addr.parse().expect("udp_addr");
    tokio::spawn(testsrv::udp_echo(udp_addr));
    // daily backups
    tokio::spawn(db::backup_loop(state.db.clone(), data_dir.join("backups"), cfg.backup_keep));

    let cors = {
        use axum::http::{HeaderName, HeaderValue, Method};
        let origins: Vec<HeaderValue> = cfg.cors_origins.iter().filter_map(|o| o.parse().ok()).collect();
        tower_http::cors::CorsLayer::new()
            .allow_origin(origins)
            .allow_methods([Method::GET, Method::POST, Method::PUT, Method::DELETE])
            .allow_headers([
                HeaderName::from_static("content-type"),
                HeaderName::from_static("authorization"),
                HeaderName::from_static("x-device-id"),
                HeaderName::from_static("x-signature"),
                HeaderName::from_static("content-encoding"),
                HeaderName::from_static("ngrok-skip-browser-warning"),
            ])
            .expose_headers([HeaderName::from_static("content-disposition")])
            .max_age(Duration::from_secs(3600))
    };
    let app = Router::new()
        .merge(ingest::routes())
        .merge(testsrv::routes())
        .merge(auth::routes())
        .merge(query::routes())
        .merge(web::routes())
        // limit applies to the decompressed body, so a gzip bomb stops at 8 MiB
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
        .layer(tower_http::decompression::RequestDecompressionLayer::new())
        .layer(cors)
        .with_state(state);

    let handle = axum_server::Handle::new();
    let h2 = handle.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        info!("shutting down");
        h2.graceful_shutdown(Some(Duration::from_secs(5)));
    });
    let mut servers = tokio::task::JoinSet::new();
    if !cfg.http_addr.is_empty() {
        let addr: SocketAddr = cfg.http_addr.parse().expect("http_addr");
        info!("HTTP (for the tunnel) on http://{addr}");
        let (app, h) = (app.clone(), handle.clone());
        servers.spawn(async move { axum_server::bind(addr).handle(h).serve(app.into_make_service_with_connect_info::<SocketAddr>()).await });
    }
    if !cfg.https_addr.is_empty() {
        let tls = web::tls_config(&data_dir.join("tls"), &cfg.tls_names).await;
        let addr: SocketAddr = cfg.https_addr.parse().expect("https_addr");
        info!("HTTPS on https://{addr}");
        let (app, h) = (app.clone(), handle.clone());
        servers.spawn(async move { axum_server::bind_rustls(addr, tls).handle(h).serve(app.into_make_service_with_connect_info::<SocketAddr>()).await });
    }
    info!("5G Valida server ready (UDP echo on {udp_addr}, CORS: {:?})", cfg.cors_origins);
    while let Some(r) = servers.join_next().await {
        if let Ok(Err(e)) = r {
            error!("listener failed: {e}");
        }
    }
}
