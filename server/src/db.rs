//! SQLite storage. One connection behind a mutex; all access goes through `Db::call`
//! on the blocking pool. Plenty for ~70 devices; WAL keeps readers cheap.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use rusqlite::Connection;
use tracing::{error, info};

#[derive(Clone)]
pub struct Db(Arc<Mutex<Connection>>);

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS devices (
    id            TEXT PRIMARY KEY,
    pubkey        BLOB NOT NULL,          -- SubjectPublicKeyInfo DER, ECDSA P-256
    name          TEXT,
    platform      TEXT,                   -- android | windows | server
    model         TEXT,
    os            TEXT,
    app_version   TEXT,
    enrolled_ms   INTEGER NOT NULL,
    last_seen_ms  INTEGER,                -- last upload received
    last_record_ms INTEGER,               -- newest record timestamp (device clock)
    max_seq       INTEGER NOT NULL DEFAULT 0,
    record_count  INTEGER NOT NULL DEFAULT 0,
    revoked       INTEGER NOT NULL DEFAULT 0
);

-- Append-only, hash-chained copy of every accepted upload, byte for byte as signed by the device.
CREATE TABLE IF NOT EXISTS ledger (
    id          INTEGER PRIMARY KEY,
    device_id   TEXT NOT NULL,
    received_ms INTEGER NOT NULL,
    body        BLOB NOT NULL,
    sig         BLOB NOT NULL,
    prev_hash   BLOB NOT NULL,
    hash        BLOB NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

-- Parsed records for querying (derived from the ledger; can be rebuilt from it).
CREATE TABLE IF NOT EXISTS records (
    device_id TEXT NOT NULL,
    seq       INTEGER NOT NULL,
    ledger_id INTEGER NOT NULL,
    ts        INTEGER NOT NULL,           -- device clock, ms
    kind      TEXT NOT NULL,              -- radio | service | active | heartbeat
    lat REAL, lng REAL, acc REAL,
    rat   TEXT,                           -- NR_SA | NR_NSA | LTE | ... | NONE
    pci INTEGER, arfcn INTEGER, rsrp REAL, rsrq REAL, sinr REAL,
    rtt REAL, loss REAL, dl REAL, ul REAL,
    event TEXT,
    data  TEXT NOT NULL,                  -- full record JSON
    PRIMARY KEY (device_id, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS records_ts   ON records (ts);
CREATE INDEX IF NOT EXISTS records_kind ON records (kind, ts);

-- Keys of removed enrollments, kept so old ledger signatures stay verifiable.
CREATE TABLE IF NOT EXISTS retired_keys (
    device_id  TEXT NOT NULL,
    pubkey     BLOB NOT NULL,
    retired_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    username   TEXT PRIMARY KEY,
    display    TEXT,
    pw_hash    TEXT NOT NULL,
    role       TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
    created_ms INTEGER NOT NULL,
    disabled   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash BLOB PRIMARY KEY,
    username   TEXT NOT NULL REFERENCES users (username) ON DELETE CASCADE,
    created_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
    id       INTEGER PRIMARY KEY,
    ts       INTEGER NOT NULL,
    username TEXT,
    action   TEXT NOT NULL,
    detail   TEXT
);
"#;

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let c = Connection::open(path)?;
        c.busy_timeout(Duration::from_secs(5))?;
        c.execute_batch(SCHEMA)?;
        Ok(Db(Arc::new(Mutex::new(c))))
    }

    /// Run a closure with the connection on the blocking pool.
    pub async fn call<T, F>(&self, f: F) -> rusqlite::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
    {
        let db = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let mut c = db.lock().unwrap_or_else(|p| p.into_inner());
            f(&mut c)
        })
        .await
        .expect("db task panicked")
    }
}

pub fn audit(c: &Connection, user: Option<&str>, action: &str, detail: &str) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO audit (ts, username, action, detail) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![crate::now_ms(), user, action, detail],
    )?;
    Ok(())
}

/// Daily consistent snapshot (`VACUUM INTO`), keeping the newest `keep` files.
pub async fn backup_loop(db: Db, dir: PathBuf, keep: usize) {
    let _ = std::fs::create_dir_all(&dir);
    loop {
        let day = crate::now_ms() / 86_400_000;
        let file = dir.join(format!("valida-{day}.db"));
        if !file.exists() {
            let target = file.to_string_lossy().into_owned();
            match db.call(move |c| c.execute("VACUUM INTO ?1", [target])).await {
                Ok(_) => info!("backup written: {}", file.display()),
                Err(e) => error!("backup failed: {e}"),
            }
            if let Ok(rd) = std::fs::read_dir(&dir) {
                let mut files: Vec<_> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "db")).collect();
                files.sort();
                while files.len() > keep {
                    let _ = std::fs::remove_file(files.remove(0));
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}
