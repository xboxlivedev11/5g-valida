//! TLS setup and the embedded dashboard (single binary: no files to deploy besides the executable).

use std::path::Path;

use axum::{
    Router,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use axum_server::tls_rustls::RustlsConfig;
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use sha2::{Digest, Sha256};
use tracing::info;

use crate::AppState;

/// Loads `<dir>/cert.pem` + `key.pem`, generating a self-signed pair on first run.
/// Devices pin the certificate by its SHA-256 fingerprint (pushed via MDM), so no CA is needed.
pub async fn tls_config(dir: &Path, names: &[String]) -> RustlsConfig {
    let (cert, key) = (dir.join("cert.pem"), dir.join("key.pem"));
    if !cert.exists() || !key.exists() {
        std::fs::create_dir_all(dir).expect("tls dir");
        let ck = rcgen::generate_simple_self_signed(names.to_vec()).expect("generate certificate");
        std::fs::write(&cert, ck.cert.pem()).expect("write cert");
        std::fs::write(&key, ck.signing_key.serialize_pem()).expect("write key");
        info!("generated self-signed certificate for {names:?}");
    }
    let pem = std::fs::read_to_string(&cert).expect("read cert");
    let b64: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
    if let Ok(der) = B64.decode(b64) {
        let fp = Sha256::digest(&der).iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":");
        info!("certificate SHA-256 fingerprint (pin this on devices): {fp}");
    }
    RustlsConfig::from_pem_file(cert, key).await.expect("load TLS certificate")
}

macro_rules! asset {
    ($path:literal, $mime:literal) => {
        (include_bytes!(concat!("../web/", $path)).as_slice(), $mime)
    };
}

fn asset(name: &str) -> Option<(&'static [u8], &'static str)> {
    Some(match name {
        "index.html" => asset!("index.html", "text/html; charset=utf-8"),
        "app.js" => asset!("app.js", "text/javascript; charset=utf-8"),
        "app.css" => asset!("app.css", "text/css; charset=utf-8"),
        "leaflet.js" => asset!("vendor/leaflet.js", "text/javascript; charset=utf-8"),
        "leaflet.css" => asset!("vendor/leaflet.css", "text/css; charset=utf-8"),
        // web collector (backup client for any device with a browser)
        "m/index.html" => asset!("m/index.html", "text/html; charset=utf-8"),
        "m/app.js" => asset!("m/app.js", "text/javascript; charset=utf-8"),
        "m/app.css" => asset!("m/app.css", "text/css; charset=utf-8"),
        "m/sw.js" => asset!("m/sw.js", "text/javascript; charset=utf-8"),
        "m/manifest.json" => asset!("m/manifest.json", "application/manifest+json"),
        _ => return None,
    })
}

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
    img-src 'self' data: https://server.arcgisonline.com; connect-src 'self'; worker-src 'self'; manifest-src 'self'; \
    frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

async fn serve(name: &str) -> Response {
    match asset(name) {
        Some((body, mime)) => {
            let mut r = body.into_response();
            let h = r.headers_mut();
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
            h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
            h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
            h.insert(header::STRICT_TRANSPORT_SECURITY, HeaderValue::from_static("max-age=31536000"));
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            r
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/", get(|| serve("index.html")))
        .route("/app.js", get(|| serve("app.js")))
        .route("/app.css", get(|| serve("app.css")))
        .route("/vendor/leaflet.js", get(|| serve("leaflet.js")))
        .route("/vendor/leaflet.css", get(|| serve("leaflet.css")))
        .route("/m", get(|| async { axum::response::Redirect::permanent("/m/") }))
        .route("/m/", get(|| serve("m/index.html")))
        .route("/m/app.js", get(|| serve("m/app.js")))
        .route("/m/app.css", get(|| serve("m/app.css")))
        .route("/m/sw.js", get(|| serve("m/sw.js")))
        .route("/m/manifest.json", get(|| serve("m/manifest.json")))
}
