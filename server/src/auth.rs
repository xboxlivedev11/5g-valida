//! Dashboard users: individual accounts, roles `admin` / `viewer`, cookie sessions, audit log.

use std::{collections::HashMap, sync::Mutex};

use axum::{
    Json, Router,
    extract::{FromRequestParts, Path, State},
    http::{HeaderMap, HeaderValue, header, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tracing::warn;

use crate::{ApiError, ApiResult, AppState, bad, db::audit, now_ms};

const COOKIE: &str = "vs";

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/me", get(me))
        .route("/api/auth/password", post(change_own_password))
        .route("/api/users", get(list_users).post(create_user))
        .route("/api/users/{username}", put(update_user).delete(delete_user))
        .route("/api/audit", get(list_audit))
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ---------- password hashing (Argon2id) ----------
pub fn hash_password(pw: &str) -> String {
    use argon2::{Argon2, PasswordHasher};
    Argon2::default().hash_password(pw.as_bytes()).expect("argon2").to_string()
}
fn check_password(pw: &str, stored: &str) -> bool {
    use argon2::{Argon2, PasswordHash, PasswordVerifier};
    PasswordHash::new(stored).is_ok_and(|h| Argon2::default().verify_password(pw.as_bytes(), &h).is_ok())
}

static DUMMY_HASH: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| hash_password("x-dummy-password-x"));

fn random_password() -> String {
    const A: &[u8] = b"abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    rand::random::<[u8; 14]>().iter().map(|b| A[*b as usize % A.len()] as char).collect()
}

/// First run: create `admin` with a random password, shown once in the log and in data/initial-admin.txt.
pub fn bootstrap_admin(c: &mut Connection, note: &std::path::Path) -> rusqlite::Result<()> {
    let n: i64 = c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
    if n == 0 {
        let pw = random_password();
        c.execute(
            "INSERT INTO users (username, display, pw_hash, role, created_ms) VALUES ('admin', 'Administrador', ?1, 'admin', ?2)",
            params![hash_password(&pw), now_ms()],
        )?;
        audit(c, None, "user.bootstrap", "admin")?;
        let _ = std::fs::write(note,format!("usuario: admin\nsenha: {pw}\n(troque a senha no primeiro acesso e apague este arquivo)\n"));
        warn!("created initial user 'admin'; password written to {}", note.display());
    }
    Ok(())
}

// ---------- login throttling ----------
#[derive(Default)]
pub struct LoginGuard(Mutex<HashMap<String, (u32, i64)>>);
impl LoginGuard {
    fn blocked(&self, key: &str) -> bool {
        self.0.lock().unwrap().get(key).is_some_and(|(_, until)| *until > now_ms())
    }
    fn fail(&self, key: &str) {
        let mut m = self.0.lock().unwrap();
        let e = m.entry(key.to_string()).or_insert((0, 0));
        e.0 += 1;
        if e.0 >= 5 {
            *e = (0, now_ms() + 60_000);
        }
    }
    fn ok(&self, key: &str) {
        self.0.lock().unwrap().remove(key);
    }
}

// ---------- session extractors ----------
#[derive(Clone)]
pub struct User {
    pub username: String,
    pub role: String,
}
pub struct Admin(pub User);

/// Session token from `Authorization: Bearer <t>` (dashboard on GitHub Pages, cross-origin) or the
/// `vs` cookie (dashboard served by this server).
fn token_from(headers: &HeaderMap) -> Option<String> {
    if let Some(t) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")) {
        return Some(t.trim().to_string());
    }
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|kv| kv.trim().strip_prefix("vs=").map(str::to_string))
}
fn token_hash(t: &str) -> Vec<u8> {
    Sha256::digest(t.as_bytes()).to_vec()
}

impl FromRequestParts<AppState> for User {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, st: &AppState) -> Result<Self, Self::Rejection> {
        let Some(tok) = token_from(&parts.headers) else { return Err(bad(401, "não autenticado")) };
        let h = token_hash(&tok);
        st.db
            .call(move |c| {
                c.query_row(
                    "SELECT u.username, u.role FROM sessions s JOIN users u ON u.username = s.username
                     WHERE s.token_hash = ?1 AND s.expires_ms > ?2 AND u.disabled = 0",
                    params![h, now_ms()],
                    |r| Ok(User { username: r.get(0)?, role: r.get(1)? }),
                )
                .optional()
            })
            .await?
            .ok_or_else(|| bad(401, "sessão expirada"))
    }
}
impl FromRequestParts<AppState> for Admin {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, st: &AppState) -> Result<Self, Self::Rejection> {
        let u = User::from_request_parts(parts, st).await?;
        if u.role != "admin" {
            return Err(bad(403, "apenas administradores"));
        }
        Ok(Admin(u))
    }
}

// ---------- handlers ----------
#[derive(Deserialize)]
struct Login {
    username: String,
    password: String,
}

async fn login(State(st): State<AppState>, Json(l): Json<Login>) -> ApiResult<Response> {
    let username = l.username.trim().to_lowercase();
    if st.login_guard.blocked(&username) {
        return Err(bad(429, "muitas tentativas; aguarde 1 minuto"));
    }
    let hours = st.cfg.session_hours;
    let u2 = username.clone();
    let res = st
        .db
        .call(move |c| {
            let row: Option<(String, String, i64)> = c
                .query_row("SELECT pw_hash, role, disabled FROM users WHERE username = ?1", [&u2], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()?;
            // always run a hash check so timing doesn't reveal whether the user exists
            let ok = match &row {
                Some((h, _, 0)) => check_password(&l.password, h),
                _ => {
                    check_password(&l.password, &DUMMY_HASH);
                    false
                }
            };
            if !ok {
                audit(c, Some(&u2), "login.fail", "")?;
                return Ok(None);
            }
            let tok = hex::encode(rand::random::<[u8; 32]>());
            let now = now_ms();
            c.execute("DELETE FROM sessions WHERE expires_ms < ?1", [now])?;
            c.execute(
                "INSERT INTO sessions (token_hash, username, created_ms, expires_ms) VALUES (?1, ?2, ?3, ?4)",
                params![token_hash(&tok), u2, now, now + hours * 3_600_000],
            )?;
            audit(c, Some(&u2), "login.ok", "")?;
            Ok(Some((tok, row.unwrap().1)))
        })
        .await?;
    let Some((tok, role)) = res else {
        st.login_guard.fail(&username);
        return Err(bad(401, "usuário ou senha inválidos"));
    };
    st.login_guard.ok(&username);
    let cookie = format!("{COOKIE}={tok}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age={}", hours * 3600);
    let mut resp = Json(json!({ "username": username, "role": role, "token": tok })).into_response();
    resp.headers_mut().insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    Ok(resp)
}

async fn logout(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    if let Some(t) = token_from(&headers) {
        let h = token_hash(&t);
        st.db.call(move |c| c.execute("DELETE FROM sessions WHERE token_hash = ?1", [h])).await?;
    }
    let mut resp = Json(json!({ "ok": true })).into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_static("vs=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"));
    Ok(resp)
}

async fn me(State(st): State<AppState>, u: User) -> ApiResult<Json<Value>> {
    let name = u.username.clone();
    let display: Option<String> = st
        .db
        .call(move |c| c.query_row("SELECT display FROM users WHERE username = ?1", [name], |r| r.get(0)))
        .await?;
    Ok(Json(json!({ "username": u.username, "role": u.role, "display": display })))
}

fn check_new_password(pw: &str) -> ApiResult<()> {
    if pw.chars().count() < 10 {
        return Err(bad(400, "a senha precisa ter pelo menos 10 caracteres"));
    }
    Ok(())
}

#[derive(Deserialize)]
struct ChangePw {
    current: String,
    new: String,
}
async fn change_own_password(State(st): State<AppState>, u: User, Json(p): Json<ChangePw>) -> ApiResult<Json<Value>> {
    check_new_password(&p.new)?;
    st.db
        .call(move |c| {
            let h: String = c.query_row("SELECT pw_hash FROM users WHERE username = ?1", [&u.username], |r| r.get(0))?;
            if !check_password(&p.current, &h) {
                return Ok(Err(bad(400, "senha atual incorreta")));
            }
            c.execute("UPDATE users SET pw_hash = ?2 WHERE username = ?1", params![u.username, hash_password(&p.new)])?;
            audit(c, Some(&u.username), "user.password", "própria senha")?;
            Ok(Ok(()))
        })
        .await??;
    Ok(Json(json!({ "ok": true })))
}

async fn list_users(State(st): State<AppState>, _a: Admin) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(|c| {
            let mut q = c.prepare("SELECT username, display, role, created_ms, disabled FROM users ORDER BY username")?;
            let rows = q.query_map([], |r| {
                Ok(json!({ "username": r.get::<_, String>(0)?, "display": r.get::<_, Option<String>>(1)?, "role": r.get::<_, String>(2)?,
                           "created_ms": r.get::<_, i64>(3)?, "disabled": r.get::<_, i64>(4)? != 0 }))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(Value::Array(v)))
}

#[derive(Deserialize)]
struct NewUser {
    username: String,
    display: Option<String>,
    role: String,
    password: String,
}
fn valid_role(r: &str) -> ApiResult<()> {
    if r == "admin" || r == "viewer" { Ok(()) } else { Err(bad(400, "perfil deve ser admin ou viewer")) }
}
async fn create_user(State(st): State<AppState>, Admin(a): Admin, Json(n): Json<NewUser>) -> ApiResult<Json<Value>> {
    let username = n.username.trim().to_lowercase();
    if !(2..=40).contains(&username.len()) || !username.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return Err(bad(400, "usuário: 2–40 caracteres (letras, números, . _ -)"));
    }
    valid_role(&n.role)?;
    check_new_password(&n.password)?;
    st.db
        .call(move |c| {
            let r = c.execute(
                "INSERT INTO users (username, display, pw_hash, role, created_ms) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![username, n.display.map(|d| d.chars().take(80).collect::<String>()), hash_password(&n.password), n.role, now_ms()],
            );
            match r {
                Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation => {
                    return Ok(Err(bad(409, "usuário já existe")));
                }
                r => {
                    r?;
                }
            }
            audit(c, Some(&a.username), "user.create", &format!("{username} ({})", n.role))?;
            Ok(Ok(()))
        })
        .await??;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct UpdUser {
    display: Option<String>,
    role: Option<String>,
    disabled: Option<bool>,
    password: Option<String>,
}
async fn update_user(State(st): State<AppState>, Admin(a): Admin, Path(username): Path<String>, Json(u): Json<UpdUser>) -> ApiResult<Json<Value>> {
    if let Some(r) = &u.role {
        valid_role(r)?;
    }
    if let Some(p) = &u.password {
        check_new_password(p)?;
    }
    if username == a.username && (u.role.as_deref() == Some("viewer") || u.disabled == Some(true)) {
        return Err(bad(400, "você não pode rebaixar ou desativar a si mesmo"));
    }
    st.db
        .call(move |c| {
            let tx = c.transaction()?;
            let n = tx.execute(
                "UPDATE users SET display = COALESCE(?2, display), role = COALESCE(?3, role), disabled = COALESCE(?4, disabled),
                        pw_hash = COALESCE(?5, pw_hash) WHERE username = ?1",
                params![username, u.display, u.role, u.disabled.map(i64::from), u.password.as_deref().map(hash_password)],
            )?;
            if n == 0 {
                return Ok(Err(bad(404, "usuário não encontrado")));
            }
            if u.disabled == Some(true) || u.password.is_some() || u.role.is_some() {
                tx.execute("DELETE FROM sessions WHERE username = ?1", [&username])?;
            }
            let mut what = vec![];
            if let Some(r) = &u.role { what.push(format!("perfil={r}")); }
            if let Some(d) = u.disabled { what.push(format!("desativado={d}")); }
            if u.password.is_some() { what.push("senha redefinida".into()); }
            if u.display.is_some() { what.push("nome".into()); }
            audit(&tx, Some(&a.username), "user.update", &format!("{username}: {}", what.join(", ")))?;
            tx.commit()?;
            Ok(Ok(()))
        })
        .await??;
    Ok(Json(json!({ "ok": true })))
}

async fn delete_user(State(st): State<AppState>, Admin(a): Admin, Path(username): Path<String>) -> ApiResult<Json<Value>> {
    if username == a.username {
        return Err(bad(400, "você não pode excluir a si mesmo"));
    }
    st.db
        .call(move |c| {
            let n = c.execute("DELETE FROM users WHERE username = ?1", [&username])?;
            if n == 0 {
                return Ok(Err(bad(404, "usuário não encontrado")));
            }
            audit(c, Some(&a.username), "user.delete", &username)?;
            Ok(Ok(()))
        })
        .await??;
    Ok(Json(json!({ "ok": true })))
}

async fn list_audit(State(st): State<AppState>, _a: Admin) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .call(|c| {
            let mut q = c.prepare("SELECT ts, username, action, detail FROM audit ORDER BY id DESC LIMIT 1000")?;
            let rows = q.query_map([], |r| {
                Ok(json!({ "ts": r.get::<_, i64>(0)?, "username": r.get::<_, Option<String>>(1)?, "action": r.get::<_, String>(2)?, "detail": r.get::<_, Option<String>>(3)? }))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(Value::Array(v)))
}
