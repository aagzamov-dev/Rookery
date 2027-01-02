//! Backup files and device sync (docs/04 §5).
//!
//! One file format for both:
//! - **Backup file**: "Save as…", send it anywhere (Telegram, USB…), import on another device.
//! - **Sync folder**: each device writes its own file into a folder that Google Drive /
//!   OneDrive / Dropbox keeps in sync, and merges the other devices' files. One file per
//!   device means the cloud never sees two devices writing the same file.
//!
//! File: `RKRYBK1\n` + header JSON + `\n` + XChaCha20-Poly1305 ciphertext of the payload JSON.
//! The header (device name, time, salt, nonce) is readable without the password and is
//! authenticated as AAD. Key = Argon2id(sync password, salt), cached in memory per salt, so
//! only the first sync after unlocking pays for the key derivation.
//!
//! Merge: per item, newest version wins; deletions travel as tombstones.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::aead::{Aead, KeyInit, Payload as AeadPayload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use parking_lot::Mutex;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;
use zeroize::Zeroizing;

use crate::db::Db;
use crate::model::*;
use crate::vault::Vault;
use crate::{new_id, now_ms, CoreEvent, Error, Result};

const MAGIC: &[u8] = b"RKRYBK1\n";
pub const EXTENSION: &str = "rookerybackup";
const FORMAT: &str = "rookery-data";
const PASSWORD_SECRET: &str = "backup:password";
const CONFIG_KEY: &str = "backup.config";
const SALT_KEY: &str = "backup.salt";
const KDF: Kdf = Kdf { m_kib: 64 * 1024, t: 3, p: 1 };
const TICK: Duration = Duration::from_secs(10);
const MAX_FILE: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Kdf {
    m_kib: u32,
    t: u32,
    p: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Header {
    v: u32,
    kdf: Kdf,
    salt: String,
    nonce: String,
    device_id: String,
    device_name: String,
    created_at: i64,
}

// ------------------------------------------------------------------ payload

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdentityRecord {
    #[serde(flatten)]
    pub identity: Identity,
    /// kind (password | key | passphrase | sudo) → value.
    #[serde(default)]
    pub secrets: BTreeMap<String, String>,
}

/// A database connection and its password (vault `dbconn:<id>:password`), if one is saved.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DbConnRecord {
    #[serde(flatten)]
    pub conn: DbConnection,
    #[serde(default)]
    pub password: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Payload {
    pub format: String,
    pub version: u32,
    #[serde(default)]
    pub groups: Vec<Group>,
    #[serde(default)]
    pub hosts: Vec<Host>,
    #[serde(default)]
    pub identities: Vec<IdentityRecord>,
    #[serde(default)]
    pub snippets: Vec<Snippet>,
    #[serde(default)]
    pub known_hosts: Vec<KnownHost>,
    #[serde(default)]
    pub settings: Vec<SettingRecord>,
    #[serde(default)]
    pub tombstones: Vec<Tombstone>,
    /// SQL connections (v0.7). Older files have none; older apps ignore the field.
    #[serde(default)]
    pub db_connections: Vec<DbConnRecord>,
}

/// Everything that syncs, secrets included (they only ever leave the process encrypted).
pub fn collect(db: &Db, vault: &Vault) -> Result<Payload> {
    // Another instance must not change credential metadata while we read the vault.
    let _vault_file = vault.lock_current_file()?;
    let mut secrets: HashMap<String, BTreeMap<String, String>> = HashMap::new();
    for (id, value) in vault.secrets_with_prefix("identity:")? {
        // identity:<uuid>:<kind>
        let mut it = id.splitn(3, ':').skip(1);
        if let (Some(ident), Some(kind)) = (it.next(), it.next()) {
            secrets.entry(ident.to_string()).or_default().insert(kind.to_string(), value.to_string());
        }
    }
    let mut db_passwords: HashMap<String, String> = HashMap::new();
    for (id, value) in vault.secrets_with_prefix("dbconn:")? {
        // dbconn:<uuid>:password
        if let Some(conn) = id.strip_prefix("dbconn:").and_then(|r| r.strip_suffix(":password")) {
            db_passwords.insert(conn.to_string(), value.to_string());
        }
    }
    Ok(Payload {
        format: FORMAT.into(),
        version: 1,
        db_connections: db
            .list_db_connections()?
            .into_iter()
            .map(|mut conn| {
                conn.has_password = false;
                let password = db_passwords.remove(&conn.id);
                DbConnRecord { conn, password }
            })
            .collect(),
        groups: db.list_groups()?,
        hosts: db.list_hosts()?,
        identities: db
            .list_identities()?
            .into_iter()
            .map(|identity| {
                let secrets = secrets.remove(&identity.id).unwrap_or_default();
                IdentityRecord { identity, secrets }
            })
            .collect(),
        snippets: db.list_snippets()?,
        known_hosts: db.list_known_hosts()?,
        settings: db.list_synced_settings()?,
        tombstones: db.list_tombstones()?,
    })
}

/// What to do with an identity's vault secrets after a merge.
pub enum SecretOp {
    Replace { identity_id: String, secrets: BTreeMap<String, String> },
    Delete { identity_id: String },
    /// A database connection's password travels with it (None = no password saved there).
    DbPassword { conn_id: String, password: Option<String> },
    DbDelete { conn_id: String },
}

/// Merge `remote` into the database: newest version wins per item, tombstones delete.
/// Vault changes are returned so the caller applies them under the vault lock.
pub fn merge(db: &Db, remote: &Payload) -> Result<(MergeSummary, Vec<SecretOp>)> {
    if remote.format != FORMAT {
        return Err(Error::Other("not a Rookery data file".into()));
    }
    let mut sum = MergeSummary::default();
    let mut ops = Vec::new();
    let local_tomb: HashMap<(String, String), i64> =
        db.list_tombstones()?.into_iter().map(|t| ((t.kind, t.id), t.deleted_at)).collect();
    let remote_tomb: HashMap<(&str, &str), i64> =
        remote.tombstones.iter().map(|t| ((t.kind.as_str(), t.id.as_str()), t.deleted_at)).collect();
    // Should a remote record (kind, id, version) be written here? None = no; Some(true) = new.
    let decide = |kind: &str, id: &str, ver: i64, local_ver: Option<i64>| -> Option<bool> {
        if remote_tomb.get(&(kind, id)).is_some_and(|d| *d >= ver) {
            return None;
        }
        match local_ver {
            Some(l) => (ver > l).then_some(false),
            None => {
                let deleted_here = local_tomb.get(&(kind.to_string(), id.to_string())).is_some_and(|d| *d >= ver);
                (!deleted_here).then_some(true)
            }
        }
    };
    let count = |sum: &mut MergeSummary, new: bool| if new { sum.added += 1 } else { sum.updated += 1 };

    // Groups, parents first (a child cannot point at a parent that does not exist yet).
    let local_groups: HashMap<String, Group> = db.list_groups()?.into_iter().map(|g| (g.id.clone(), g)).collect();
    let mut known_groups: HashSet<String> = local_groups.keys().cloned().collect();
    let mut pending: Vec<&Group> = remote.groups.iter().collect();
    let mut accepted: Vec<(Group, bool)> = Vec::new();
    while !pending.is_empty() {
        let before = pending.len();
        pending.retain(|g| {
            let parent_ready = g.parent_id.as_ref().map(|p| known_groups.contains(p)).unwrap_or(true)
                || !remote.groups.iter().any(|x| Some(&x.id) == g.parent_id.as_ref());
            if !parent_ready {
                return true;
            }
            let local = local_groups.get(&g.id);
            if let Some(new) = decide("group", &g.id, g.updated_at, local.map(|l| l.updated_at)) {
                let mut g = (*g).clone();
                // The Dashboard auto-sync switch belongs to each device.
                g.auto_sync_enabled = local.map(|l| l.auto_sync_enabled).unwrap_or(false);
                accepted.push((g, new));
            }
            known_groups.insert(g.id.clone());
            false
        });
        if pending.len() == before {
            break; // cycle: write the rest without parents
        }
    }
    for g in pending {
        if let Some(new) = decide("group", &g.id, g.updated_at, local_groups.get(&g.id).map(|l| l.updated_at)) {
            let mut g = g.clone();
            g.parent_id = None;
            g.auto_sync_enabled = local_groups.get(&g.id).map(|l| l.auto_sync_enabled).unwrap_or(false);
            accepted.push((g, new));
        }
    }
    let existing_groups: HashSet<String> = local_groups.keys().cloned().chain(accepted.iter().map(|(g, _)| g.id.clone())).collect();
    for (mut g, new) in accepted {
        if g.parent_id.as_ref().is_some_and(|p| !existing_groups.contains(p)) {
            g.parent_id = None;
        }
        db.put_group(&g)?;
        db.clear_tombstone("group", &g.id)?;
        count(&mut sum, new);
    }

    // Identities (+ their secrets).
    let local_ids: HashMap<String, i64> = db.list_identities()?.into_iter().map(|i| (i.id, i.updated_at)).collect();
    for r in &remote.identities {
        let i = &r.identity;
        if let Some(new) = decide("identity", &i.id, i.updated_at, local_ids.get(&i.id).copied()) {
            db.put_identity(i)?;
            db.clear_tombstone("identity", &i.id)?;
            ops.push(SecretOp::Replace { identity_id: i.id.clone(), secrets: r.secrets.clone() });
            count(&mut sum, new);
        }
    }

    // Hosts.
    let all_groups: HashSet<String> = db.list_groups()?.into_iter().map(|g| g.id).collect();
    let local_hosts: HashMap<String, i64> = db.list_hosts()?.into_iter().map(|h| (h.id, h.updated_at)).collect();
    for h in &remote.hosts {
        if let Some(new) = decide("host", &h.id, h.updated_at, local_hosts.get(&h.id).copied()) {
            let mut h = h.clone();
            if h.group_id.as_ref().is_some_and(|g| !all_groups.contains(g)) {
                h.group_id = None;
            }
            db.put_host(&h)?;
            db.clear_tombstone("host", &h.id)?;
            count(&mut sum, new);
        }
    }

    // SQL connections, after hosts: a connection through a server needs that server here.
    let all_hosts: HashSet<String> = db.list_hosts()?.into_iter().map(|h| h.id).collect();
    let local_conns: HashMap<String, i64> = db.list_db_connections()?.into_iter().map(|c| (c.id, c.updated_at)).collect();
    for r in &remote.db_connections {
        let c = &r.conn;
        if let Some(new) = decide("db_connection", &c.id, c.updated_at, local_conns.get(&c.id).copied()) {
            let mut c = c.clone();
            if c.host_id.as_ref().is_some_and(|h| !all_hosts.contains(h)) {
                c.host_id = None;
                if c.via == DbVia::Ssh {
                    sum.notes.push(format!("Database \"{}\": its server is not on this device; edit it and pick one", c.name));
                }
            }
            if c.group_id.as_ref().is_some_and(|g| !all_groups.contains(g)) {
                c.group_id = None;
            }
            db.put_db_connection(&c)?;
            db.clear_tombstone("db_connection", &c.id)?;
            ops.push(SecretOp::DbPassword { conn_id: c.id.clone(), password: r.password.clone() });
            count(&mut sum, new);
        }
    }

    // Snippets (an alias can exist only once).
    let local_snips: HashMap<String, i64> = db.list_snippets()?.into_iter().map(|s| (s.id, s.updated_at)).collect();
    for s in &remote.snippets {
        if let Some(new) = decide("snippet", &s.id, s.updated_at, local_snips.get(&s.id).copied()) {
            if db.put_snippet(s).is_err() {
                let mut s2 = s.clone();
                if let Some(a) = s2.alias.take() {
                    sum.notes.push(format!("Snippet \"{}\": alias \"{a}\" is already used here, saved without it", s.name));
                }
                db.put_snippet(&s2)?;
            }
            db.clear_tombstone("snippet", &s.id)?;
            count(&mut sum, new);
        }
    }

    // Trusted host keys (version = when it was trusted).
    let local_known: HashMap<String, i64> = db.list_known_hosts()?.into_iter().map(|k| (k.host_id, k.first_seen)).collect();
    for k in &remote.known_hosts {
        if decide("known_host", &k.host_id, k.first_seen, local_known.get(&k.host_id).copied()).is_some() {
            db.put_known_host(k)?;
            db.clear_tombstone("known_host", &k.host_id)?;
        }
    }

    // Settings (shortcuts, themes, terminal prefs, dashboard defaults…).
    let local_settings: HashMap<String, i64> = db.list_synced_settings()?.into_iter().map(|s| (s.key, s.updated_at)).collect();
    for s in &remote.settings {
        if local_settings.get(&s.key).map(|l| s.updated_at > *l).unwrap_or(true) {
            db.put_setting(s)?;
            sum.updated += 1;
        }
    }

    // Deletions.
    let versions: HashMap<(&str, String), i64> = db
        .list_groups()?
        .into_iter()
        .map(|g| (("group", g.id), g.updated_at))
        .chain(db.list_hosts()?.into_iter().map(|h| (("host", h.id), h.updated_at)))
        .chain(db.list_identities()?.into_iter().map(|i| (("identity", i.id), i.updated_at)))
        .chain(db.list_snippets()?.into_iter().map(|s| (("snippet", s.id), s.updated_at)))
        .chain(db.list_known_hosts()?.into_iter().map(|k| (("known_host", k.host_id), k.first_seen)))
        .chain(db.list_db_connections()?.into_iter().map(|c| (("db_connection", c.id), c.updated_at)))
        .collect();
    for t in &remote.tombstones {
        let kind: &str = match t.kind.as_str() {
            "group" => "group",
            "host" => "host",
            "identity" => "identity",
            "snippet" => "snippet",
            "known_host" => "known_host",
            "db_connection" => "db_connection",
            _ => continue,
        };
        match versions.get(&(kind, t.id.clone())) {
            Some(v) if *v > t.deleted_at => {} // edited here after it was deleted there: keep
            Some(_) => {
                db.apply_delete(t)?;
                if kind == "identity" {
                    ops.push(SecretOp::Delete { identity_id: t.id.clone() });
                }
                if kind == "db_connection" {
                    ops.push(SecretOp::DbDelete { conn_id: t.id.clone() });
                }
                if kind != "known_host" {
                    sum.deleted += 1;
                }
            }
            None => db.apply_delete(t)?, // just remember it
        }
    }

    Ok((sum, ops))
}

pub fn apply_secret_ops(vault: &mut Vault, ops: Vec<SecretOp>) -> Result<()> {
    for op in ops {
        match op {
            SecretOp::Replace { identity_id, secrets } => {
                let prefix = format!("identity:{identity_id}:");
                let entries: Vec<(String, Zeroizing<String>)> =
                    secrets.into_iter().map(|(k, v)| (format!("{prefix}{k}"), Zeroizing::new(v))).collect();
                vault.replace_prefix(&prefix, &entries)?;
            }
            SecretOp::Delete { identity_id } => vault.delete_prefix(&format!("identity:{identity_id}:"))?,
            SecretOp::DbPassword { conn_id, password: Some(p) } => vault.set(&db_secret_id(&conn_id), &p)?,
            SecretOp::DbPassword { conn_id, password: None } | SecretOp::DbDelete { conn_id } => vault.delete(&db_secret_id(&conn_id))?,
        }
    }
    Ok(())
}

// --------------------------------------------------------------- file crypto

fn derive(password: &str, salt: &[u8], k: Kdf) -> Result<Zeroizing<[u8; 32]>> {
    let params = Params::new(k.m_kib, k.t, k.p, Some(32)).map_err(|_| Error::Crypto)?;
    let mut out = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, out.as_mut())
        .map_err(|_| Error::Crypto)?;
    Ok(out)
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    OsRng.fill_bytes(&mut b);
    b
}

fn seal_file(plain: &[u8], key: &[u8; 32], salt: &str, device_id: &str, device_name: &str) -> Result<Vec<u8>> {
    let nonce = random::<24>();
    let header = Header {
        v: 1,
        kdf: KDF,
        salt: salt.to_string(),
        nonce: B64.encode(nonce),
        device_id: device_id.to_string(),
        device_name: device_name.to_string(),
        created_at: now_ms(),
    };
    let header_bytes = serde_json::to_vec(&header)?;
    let ct = XChaCha20Poly1305::new(Key::from_slice(key))
        .encrypt(XNonce::from_slice(&nonce), AeadPayload { msg: plain, aad: &header_bytes })
        .map_err(|_| Error::Crypto)?;
    let mut out = Vec::with_capacity(MAGIC.len() + header_bytes.len() + 1 + ct.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&header_bytes);
    out.push(b'\n');
    out.extend_from_slice(&ct);
    Ok(out)
}

fn split_file(bytes: &[u8]) -> Result<(Header, &[u8], &[u8])> {
    let rest = bytes.strip_prefix(MAGIC).ok_or_else(|| Error::Other("not a Rookery backup file".into()))?;
    let nl = rest.iter().position(|b| *b == b'\n').ok_or_else(|| Error::Other("damaged backup file".into()))?;
    let (header_bytes, ct) = (&rest[..nl], &rest[nl + 1..]);
    let header: Header = serde_json::from_slice(header_bytes).map_err(|_| Error::Other("damaged backup file".into()))?;
    if header.v != 1 {
        return Err(Error::Other("this backup was made by a newer Rookery; update first".into()));
    }
    Ok((header, header_bytes, ct))
}

fn open_file(header: &Header, header_bytes: &[u8], ct: &[u8], key: &[u8; 32]) -> Result<Payload> {
    let nonce = B64.decode(&header.nonce).map_err(|_| Error::Crypto)?;
    if nonce.len() != 24 {
        return Err(Error::Crypto);
    }
    let plain = Zeroizing::new(
        XChaCha20Poly1305::new(Key::from_slice(key))
            .decrypt(XNonce::from_slice(&nonce), AeadPayload { msg: ct, aad: header_bytes })
            .map_err(|_| Error::WrongPassword)?,
    );
    Ok(serde_json::from_slice(&plain)?)
}

fn check_file_size(len: u64) -> Result<()> {
    if len > MAX_FILE {
        return Err(Error::Other("file is too large to be a Rookery backup".into()));
    }
    Ok(())
}

fn open_limited(path: &Path) -> Result<(File, u64)> {
    let file = File::open(path)?;
    let len = file.metadata()?.len();
    check_file_size(len)?;
    Ok((file, len))
}

fn read_limited_file(file: File) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(MAX_FILE + 1).read_to_end(&mut bytes)?;
    check_file_size(bytes.len() as u64)?;
    Ok(bytes)
}

fn read_limited(path: &Path) -> Result<Vec<u8>> {
    read_limited_file(open_limited(path)?.0)
}

fn digest_limited(file: &mut File) -> Result<[u8; 32]> {
    let mut digest = Sha256::new();
    let len = std::io::copy(&mut file.take(MAX_FILE + 1), &mut digest)?;
    check_file_size(len)?;
    Ok(digest.finalize().into())
}

/// Atomic write next to the target (cloud clients never upload a half-written file).
fn write_atomic(path: &Path, bytes: &[u8], sync_device: Option<&str>) -> Result<()> {
    check_file_size(bytes.len() as u64)?;
    let tmp = path.with_file_name(format!(".rookery-{}.tmp", new_id()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let published = written.map_err(Error::from).and_then(|_| match sync_device {
        Some(device_id) => publish_sync_backup(&tmp, path, device_id),
        None => std::fs::rename(&tmp, path).map_err(Error::from),
    });
    if let Err(error) = published {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    Ok(())
}

fn publish_sync_backup(stage: &Path, path: &Path, device_id: &str) -> Result<()> {
    let read_error = |error: Error| Error::Other(format!(
        "Could not read the existing sync backup at {} ({error}). Nothing was replaced. Check access and retry.",
        path.display(),
    ));
    let existing = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(any(target_os = "macos", target_os = "linux", windows))]
            return crate::computer::rename_exclusive(stage, path);
            #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
            {
                std::fs::hard_link(stage, path)?;
                std::fs::remove_file(stage)?;
                return Ok(());
            }
        }
        Err(error) => return Err(read_error(error.into())),
    };
    // The name contains only a prefix of the device ID. Check the full ID in
    // the file header, which remains readable after a sync password rotation.
    if existing.is_file() {
        let bytes = read_limited(path).map_err(read_error)?;
        if split_file(&bytes).is_ok_and(|(header, _, encrypted)| header.device_id == device_id && encrypted.len() >= 16) {
            return std::fs::rename(stage, path).map_err(Error::from);
        }
    }
    Err(Error::Other(format!(
        "The sync backup path already contains an unrecognized file at {} and nothing was replaced. Move the existing file to another name, then retry.",
        path.display(),
    )))
}

fn is_sync_backup_name(name: &str) -> bool {
    if !name.starts_with("rookery-") {
        return false;
    }
    let Some((stem, suffix)) = name.rsplit_once('.') else { return false };
    if suffix == EXTENSION {
        return true;
    }
    // rclone bisync appends its default numbered conflict suffix after the extension.
    stem.rsplit_once('.').is_some_and(|(_, ext)| ext == EXTENSION)
        && suffix.strip_prefix("conflict").is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|digit| digit.is_ascii_digit())
        })
}

fn slug(s: &str) -> String {
    let out: String = s.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
    let out = out.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    if out.is_empty() { "device".into() } else { out.chars().take(32).collect() }
}

fn default_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "This device".into())
}

// ------------------------------------------------------------------- engine

#[derive(Default)]
struct State {
    last_sync_at: Option<i64>,
    last_error: Option<String>,
    last_summary: Option<MergeSummary>,
    peers: Vec<SyncPeer>,
    /// Validated peer details and content digests of files already merged.
    seen: HashMap<PathBuf, SeenPeer>,
    /// Data revision written to our own file.
    pushed: Option<String>,
}

struct SeenPeer {
    len: u64,
    digest: [u8; 32],
    peer: SyncPeer,
}

pub struct Backup {
    db: Arc<Db>,
    vault: Arc<Mutex<Vault>>,
    events: broadcast::Sender<CoreEvent>,
    state: Mutex<State>,
    keys: Mutex<HashMap<String, Zeroizing<[u8; 32]>>>,
    busy: tokio::sync::Mutex<()>,
    syncing: AtomicBool,
}

impl Backup {
    pub fn new(db: Arc<Db>, vault: Arc<Mutex<Vault>>, events: broadcast::Sender<CoreEvent>) -> Self {
        Self {
            db,
            vault,
            events,
            state: Mutex::new(State::default()),
            keys: Mutex::new(HashMap::new()),
            busy: tokio::sync::Mutex::new(()),
            syncing: AtomicBool::new(false),
        }
    }

    pub fn config(&self) -> Result<BackupConfig> {
        if let Some(c) = self.db.get_setting::<BackupConfig>(CONFIG_KEY)? {
            return Ok(c);
        }
        let c = BackupConfig { device_id: new_id(), device_name: default_device_name(), folder: None, auto: true };
        self.db.set_setting(CONFIG_KEY, &c)?;
        Ok(c)
    }

    pub fn set_config(&self, folder: Option<String>, auto: bool, device_name: String) -> Result<BackupStatus> {
        let mut c = self.config()?;
        let name = device_name.trim();
        c.device_name = if name.is_empty() { default_device_name() } else { name.chars().take(48).collect() };
        c.folder = folder.map(|f| f.trim().to_string()).filter(|f| !f.is_empty());
        c.auto = auto;
        if let Some(f) = &c.folder {
            if !Path::new(f).is_dir() {
                return Err(Error::Other("that folder does not exist".into()));
            }
        }
        self.db.set_setting(CONFIG_KEY, &c)?;
        {
            let mut st = self.state.lock();
            st.seen.clear();
            st.pushed = None;
            st.peers.clear();
        }
        self.emit_status();
        self.status()
    }

    pub fn status(&self) -> Result<BackupStatus> {
        let config = self.config()?;
        let has_password = self.vault.lock().has(PASSWORD_SECRET);
        let st = self.state.lock();
        Ok(BackupStatus {
            config,
            has_password,
            syncing: self.syncing.load(Ordering::SeqCst),
            last_sync_at: st.last_sync_at,
            last_error: st.last_error.clone(),
            last_summary: st.last_summary.clone(),
            peers: st.peers.clone(),
        })
    }

    fn emit_status(&self) {
        if let Ok(status) = self.status() {
            let _ = self.events.send(CoreEvent::BackupStatus { status });
        }
    }

    /// Set the sync password (same on every device). Stored in this device's vault.
    pub fn set_password(&self, password: &str) -> Result<()> {
        if password.chars().count() < 8 {
            return Err(Error::Other("use at least 8 characters".into()));
        }
        self.vault.lock().set(PASSWORD_SECRET, password)?;
        self.db.set_setting(SALT_KEY, &B64.encode(random::<16>()))?;
        self.keys.lock().clear();
        {
            let mut st = self.state.lock();
            st.seen.clear();
            st.pushed = None;
        }
        self.emit_status();
        Ok(())
    }

    /// Forget derived keys (app locked).
    pub fn lock(&self) {
        self.keys.lock().clear();
    }

    fn saved_password(&self) -> Result<Zeroizing<String>> {
        self.vault
            .lock()
            .get(PASSWORD_SECRET)?
            .ok_or_else(|| Error::Other("set a sync password first".into()))
    }

    /// Derived key for a salt, cached (only the first use pays for Argon2id).
    fn key_for(&self, password: Option<&str>, salt_b64: &str, kdf: Kdf) -> Result<Zeroizing<[u8; 32]>> {
        if password.is_none() {
            if let Some(k) = self.keys.lock().get(salt_b64) {
                return Ok(k.clone());
            }
        }
        let salt = B64.decode(salt_b64).map_err(|_| Error::Crypto)?;
        let pw = match password {
            Some(p) => Zeroizing::new(p.to_string()),
            None => self.saved_password()?,
        };
        if kdf.m_kib > 1024 * 1024 || kdf.t > 20 {
            return Err(Error::Other("backup file asks for unreasonable key settings".into()));
        }
        let key = derive(&pw, &salt, kdf)?;
        if password.is_none() {
            self.keys.lock().insert(salt_b64.to_string(), key.clone());
        }
        Ok(key)
    }

    fn own_salt(&self) -> Result<String> {
        if let Some(s) = self.db.get_setting::<String>(SALT_KEY)? {
            return Ok(s);
        }
        let s = B64.encode(random::<16>());
        self.db.set_setting(SALT_KEY, &s)?;
        Ok(s)
    }

    fn encrypt_payload(&self, password: Option<&str>) -> Result<Vec<u8>> {
        let payload = {
            let v = self.vault.lock();
            if !v.is_unlocked() {
                return Err(Error::VaultLocked);
            }
            collect(&self.db, &v)?
        };
        let plain = Zeroizing::new(serde_json::to_vec(&payload)?);
        check_file_size(plain.len() as u64)?;
        let cfg = self.config()?;
        let salt = match password {
            Some(_) => B64.encode(random::<16>()),
            None => self.own_salt()?,
        };
        let key = self.key_for(password, &salt, KDF)?;
        seal_file(&plain, &key, &salt, &cfg.device_id, &cfg.device_name)
    }

    fn decrypt(&self, bytes: &[u8], password: Option<&str>) -> Result<(Header, Payload)> {
        let (header, header_bytes, ct) = split_file(bytes)?;
        let key = self.key_for(password, &header.salt, header.kdf)?;
        let payload = open_file(&header, header_bytes, ct, &key)?;
        Ok((header, payload))
    }

    fn apply(&self, payload: &Payload) -> Result<MergeSummary> {
        let sum = crate::update_credentials(&self.db, &self.vault, |vault| {
            let (sum, ops) = merge(&self.db, payload)?;
            apply_secret_ops(vault, ops)?;
            Ok(sum)
        })?;
        if sum.changed() || !sum.notes.is_empty() {
            let _ = self.events.send(CoreEvent::DataChanged { summary: sum.clone() });
        }
        Ok(sum)
    }

    // ----------------------------------------------------------- backup files

    /// Write a full backup. `password` None = the saved sync password.
    pub fn export_file(&self, path: &Path, password: Option<&str>) -> Result<()> {
        let bytes = self.encrypt_payload(password)?;
        write_atomic(path, &bytes, None)
    }

    /// Peek into a backup before importing. Fails with `WrongPassword` when the password does not fit.
    pub fn inspect_file(&self, path: &Path, password: Option<&str>) -> Result<BackupInfo> {
        let (h, p) = self.decrypt(&read_limited(path)?, password)?;
        Ok(BackupInfo {
            device_name: h.device_name.clone(),
            created_at: h.created_at,
            hosts: p.hosts.len() as u32,
            groups: p.groups.len() as u32,
            identities: p.identities.len() as u32,
            snippets: p.snippets.len() as u32,
            db_connections: p.db_connections.len() as u32,
        })
    }

    /// Phone restore adds records only. A desktop backup cannot grant SSH trust,
    /// replace a phone login, propagate deletions or change device settings.
    #[cfg(any(target_os = "android", test))]
    pub fn restore_phone(&self, path: &Path, password: &str) -> Result<MergeSummary> {
        let (_, mut payload) = self.decrypt(&read_limited(path)?, Some(password))?;
        if payload.format != FORMAT || payload.version != 1 {
            return Err(Error::Other("Unsupported backup format".into()));
        }
        payload.known_hosts.clear();
        payload.db_connections.clear();
        payload.settings.clear();
        payload.tombstones.clear();
        crate::update_credentials(&self.db, &self.vault, |vault| {
            let hosts = self.db.list_hosts()?;
            let groups = self.db.list_groups()?;
            let snippets = self.db.list_snippets()?;
            let logins: HashMap<_, _> = std::mem::take(&mut payload.identities)
                .into_iter().map(|r| (r.identity.id.clone(), r)).collect();
            let mut skipped = 0;
            {
                // Resolve inherited credentials against the source profile before
                // dropping duplicate groups. Each imported server owns its login.
                let ancestry: HashMap<_, _> = payload.groups.iter().map(|g| (g.id.as_str(), g)).collect();
                let mut imported = Vec::new();
                for mut h in std::mem::take(&mut payload.hosts) {
                    if hosts.iter().any(|l| l.id == h.id || l.name == h.name) { continue; }
                    let mut login = h.identity_id.as_deref();
                    let mut parent = h.group_id.as_deref();
                    let mut unsupported = h.jump_host_id.is_some();
                    for _ in 0..32 {
                        let Some(g) = parent.and_then(|id| ancestry.get(id)) else { break };
                        login = login.or(g.identity_id.as_deref());
                        unsupported |= g.jump_host_id.is_some();
                        parent = g.parent_id.as_deref();
                    }
                    let Some(record) = login.and_then(|id| logins.get(id)) else {
                        skipped += 1;
                        continue;
                    };
                    if unsupported || parent.is_some() || !matches!(record.identity.auth, AuthKind::Password | AuthKind::KeyInVault) {
                        skipped += 1;
                        continue;
                    }
                    let mut private = record.clone();
                    private.identity.id = Identity::new_private_id();
                    private.identity.key_path = None;
                    h.identity_id = Some(private.identity.id.clone());
                    h.auto_reconnect = false;
                    h.log_session = false;
                    h.restore_terminals = false;
                    payload.identities.push(private);
                    imported.push(h);
                }
                payload.hosts = imported;
            }
            payload.groups.retain(|g| !groups.iter().any(|l| l.id == g.id || l.name == g.name));
            for g in &mut payload.groups {
                g.identity_id = None;
                g.jump_host_id = None;
            }
            payload.snippets.retain(|s| !snippets.iter().any(|l| l.id == s.id || l.name == s.name));
            let (mut sum, ops) = merge(&self.db, &payload)?;
            if skipped > 0 {
                sum.notes.push(format!("Skipped {skipped} servers with missing logins or unsupported routes or authentication."));
            }
            apply_secret_ops(vault, ops)?;
            Ok(sum)
        })
    }

    pub fn import_file(&self, path: &Path, password: Option<&str>, mode: ImportMode) -> Result<MergeSummary> {
        let (_, payload) = self.decrypt(&read_limited(path)?, password)?;
        if payload.format != FORMAT {
            return Err(Error::Other("not a Rookery data file".into()));
        }
        let sum = crate::update_credentials(&self.db, &self.vault, |vault| {
            if mode == ImportMode::Replace {
                self.db.wipe_synced()?;
                vault.delete_prefix("identity:")?;
                vault.delete_prefix("dbconn:")?;
            }
            let (sum, ops) = merge(&self.db, &payload)?;
            apply_secret_ops(vault, ops)?;
            Ok(sum)
        })?;
        let _ = self.events.send(CoreEvent::DataChanged { summary: sum.clone() });
        self.state.lock().pushed = None; // our sync file should reflect the import
        Ok(sum)
    }

    // ------------------------------------------------------------- sync folder

    /// Merge the other devices' files, then write ours if anything changed.
    pub async fn sync_now(&self, force_push: bool) -> Result<BackupStatus> {
        let _guard = self.busy.lock().await;
        let cfg = self.config()?;
        let Some(folder) = cfg.folder.clone() else { return Err(Error::Other("choose a sync folder first".into())) };
        self.syncing.store(true, Ordering::SeqCst);
        self.emit_status();
        // Key derivation and file IO are blocking: keep them off the async workers.
        let result = tokio::task::block_in_place(|| self.sync_inner(Path::new(&folder), &cfg, force_push));
        self.syncing.store(false, Ordering::SeqCst);
        {
            let mut st = self.state.lock();
            match &result {
                Ok(sum) => {
                    st.last_sync_at = Some(now_ms());
                    st.last_error = None;
                    if let Some(s) = sum {
                        st.last_summary = Some(s.clone());
                    }
                }
                Err(e) => st.last_error = Some(e.to_string()),
            }
        }
        self.emit_status();
        result.map(|_| ())?;
        self.status()
    }

    fn sync_inner(&self, folder: &Path, cfg: &BackupConfig, force_push: bool) -> Result<Option<MergeSummary>> {
        if !self.vault.lock().is_unlocked() {
            return Err(Error::VaultLocked);
        }
        self.saved_password()?;
        let own_name = format!("rookery-{}-{}.{EXTENSION}", slug(&cfg.device_name), &cfg.device_id[..8.min(cfg.device_id.len())]);
        let own_path = folder.join(&own_name);

        // Pull: every device file but ours. Only decrypt files that changed since last time.
        let mut total = MergeSummary::default();
        let mut merged_any = false;
        let mut peers = Vec::new();
        let mut seen_paths = HashSet::new();
        for entry in std::fs::read_dir(folder)? {
            let path = entry?.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            if !is_sync_backup_name(name) || path == own_path {
                continue;
            }
            let Ok((mut file, len)) = open_limited(&path) else { continue };
            let seen_len = self.state.lock().seen.get(&path).map(|seen| seen.len);
            // A cloud client can replace a file without changing its timestamp or size.
            if seen_len == Some(len) {
                let Ok(digest) = digest_limited(&mut file) else { continue };
                let unchanged_peer = self.state.lock().seen.get(&path)
                    .filter(|seen| seen.digest == digest).map(|seen| seen.peer.clone());
                if let Some(peer) = unchanged_peer {
                    if peer.device_id != cfg.device_id {
                        seen_paths.insert(path);
                        peers.push(peer);
                    }
                    continue;
                }
                // Keep the same handle across both reads, even if the path is
                // replaced. Hash the bytes we actually decrypt after rewinding.
                if file.rewind().is_err() {
                    continue;
                }
            }
            let Ok(bytes) = read_limited_file(file) else { continue };
            let Ok((header, _, _)) = split_file(&bytes) else { continue };
            if header.device_id == cfg.device_id {
                // Renamed exports and cloud conflict copies can carry our device ID.
                continue;
            }
            let digest = Sha256::digest(&bytes).into();
            let unchanged = self.state.lock().seen.get(&path).is_some_and(|seen| seen.digest == digest);
            let mut peer = SyncPeer {
                device_id: header.device_id.clone(),
                device_name: header.device_name.clone(),
                written_at: header.created_at,
                error: None,
            };
            if !unchanged {
                match self.decrypt(&bytes, None) {
                    Ok((_, payload)) => match self.apply(&payload) {
                        Ok(sum) => {
                            merged_any = true;
                            total.added += sum.added;
                            total.updated += sum.updated;
                            total.deleted += sum.deleted;
                            total.notes.extend(sum.notes);
                            self.state.lock().seen.insert(path.clone(), SeenPeer {
                                len: bytes.len() as u64,
                                digest,
                                peer: peer.clone(),
                            });
                        }
                        Err(e) => peer.error = Some(e.to_string()),
                    },
                    Err(Error::WrongPassword) => peer.error = Some("uses a different sync password".into()),
                    Err(e) => peer.error = Some(e.to_string()),
                }
            }
            if peer.error.is_none() {
                seen_paths.insert(path);
            }
            peers.push(peer);
        }
        peers.sort_by(|a, b| a.device_name.cmp(&b.device_name));
        {
            let mut state = self.state.lock();
            state.peers = peers;
            state.seen.retain(|path, _| seen_paths.contains(path));
        }
        // Push: our file, when our data changed (or it is missing).
        let rev = self.db.data_revision()?;
        let need = force_push || !own_path.exists() || self.state.lock().pushed.as_deref() != Some(rev.as_str());
        if need {
            let bytes = self.encrypt_payload(None)?;
            write_atomic(&own_path, &bytes, Some(&cfg.device_id))?;
            self.state.lock().pushed = Some(rev);
        }
        Ok(merged_any.then_some(total))
    }

    /// Auto-sync: compare peer file contents and check the local data revision every few seconds.
    pub async fn run_scheduler(self: Arc<Self>) {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let ready = (|| -> Result<bool> {
                let cfg = self.config()?;
                let v = self.vault.lock();
                Ok(cfg.auto && cfg.folder.is_some() && v.is_unlocked() && v.has(PASSWORD_SECRET))
            })()
            .unwrap_or(false);
            if !ready || self.syncing.load(Ordering::SeqCst) {
                continue;
            }
            if let Err(e) = self.sync_now(false).await {
                tracing::debug!("auto sync: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(id: &str, name: &str, updated_at: i64) -> Host {
        Host {
            id: id.into(),
            group_id: None,
            name: name.into(),
            address: "10.0.0.1".into(),
            port: 22,
            env_label: EnvLabel::default(),
            tags: vec![],
            identity_id: None,
            jump_host_id: None,
            theme: None,
            start_view: StartView::default(),
            start_folder: None,
            auto_reconnect: true,
            keepalive_s: 30,
            terminal_mode: Default::default(),
            restore_terminals: true,
            log_session: false,
            refresh: RefreshSetting::default(),
            sort: 0,
            created_at: 1,
            updated_at,
        }
    }

    fn payload(db: &Db) -> Payload {
        Payload {
            format: FORMAT.into(),
            version: 1,
            groups: db.list_groups().unwrap(),
            hosts: db.list_hosts().unwrap(),
            identities: vec![],
            snippets: db.list_snippets().unwrap(),
            known_hosts: db.list_known_hosts().unwrap(),
            settings: db.list_synced_settings().unwrap(),
            tombstones: db.list_tombstones().unwrap(),
            db_connections: db.list_db_connections().unwrap().into_iter().map(|conn| DbConnRecord { conn, password: None }).collect(),
        }
    }

    #[test]
    fn failed_restore_rolls_back_database_and_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        let core = crate::Core::init(tmp.path()).unwrap();
        core.vault.lock().create("master password").unwrap();
        core.vault.lock().set("identity:existing:password", "original").unwrap();
        core.db.put_host(&host("existing", "original", 1)).unwrap();
        let mut vault = core.vault.lock();
        let result: Result<()> = vault.update_credentials(&core.db, |vault| {
            core.db.wipe_synced()?;
            vault.delete_prefix("identity:")?;
            core.db.put_host(&host("incoming", "new", 2))?;
            vault.set("identity:new:password", "new")?;
            Err(Error::Other("injected late restore failure".into()))
        });
        assert!(result.is_err());
        assert_eq!(core.db.list_hosts().unwrap().len(), 1);
        assert_eq!(core.db.get_host("existing").unwrap().name, "original");
        assert_eq!(vault.get("identity:existing:password").unwrap().unwrap().as_str(), "original");
        assert!(!vault.has("identity:new:password"));
        vault.lock();
        vault.unlock_master("master password").unwrap();
        assert_eq!(vault.get("identity:existing:password").unwrap().unwrap().as_str(), "original");
    }

    #[test]
    fn two_devices_converge_newest_wins_and_deletes_travel() {
        let pc = Db::open_in_memory().unwrap();
        let laptop = Db::open_in_memory().unwrap();
        pc.put_host(&host("a", "web", 100)).unwrap();
        pc.put_host(&host("b", "db", 100)).unwrap();
        laptop.put_host(&host("a", "web-renamed", 200)).unwrap(); // newer edit
        laptop.put_host(&host("c", "cache", 150)).unwrap();

        // laptop → pc
        let (sum, _) = merge(&pc, &payload(&laptop)).unwrap();
        assert_eq!((sum.added, sum.updated), (1, 1));
        assert_eq!(pc.get_host("a").unwrap().name, "web-renamed");

        // pc deletes "b"; pc → laptop brings "b"'s deletion and keeps the rest
        let (sum, _) = merge(&laptop, &payload(&pc)).unwrap();
        assert_eq!(sum.added, 1); // b
        pc.delete_host("b").unwrap();
        let (sum, _) = merge(&laptop, &payload(&pc)).unwrap();
        assert_eq!(sum.deleted, 1);
        assert!(laptop.get_host("b").is_err());

        // the old laptop file (still has "b") must not bring it back on the pc
        let old = Payload { hosts: vec![host("b", "db", 100)], ..payload(&laptop) };
        let (sum, _) = merge(&pc, &old).unwrap();
        assert_eq!(sum.added, 0);
        assert!(pc.get_host("b").is_err());

        let names = |db: &Db| {
            let mut v: Vec<String> = db.list_hosts().unwrap().into_iter().map(|h| h.name).collect();
            v.sort();
            v
        };
        assert_eq!(names(&pc), names(&laptop));
    }

    #[test]
    fn edit_after_delete_wins() {
        let pc = Db::open_in_memory().unwrap();
        let laptop = Db::open_in_memory().unwrap();
        pc.put_host(&host("a", "web", 100)).unwrap();
        pc.delete_host("a").unwrap(); // deleted "now"
        laptop.put_host(&host("a", "web", now_ms() + 60_000)).unwrap(); // edited later
        let (sum, _) = merge(&laptop, &payload(&pc)).unwrap();
        assert_eq!(sum.deleted, 0);
        assert!(laptop.get_host("a").is_ok());
    }

    #[test]
    fn child_groups_arrive_after_parents_and_switch_stays_local() {
        let pc = Db::open_in_memory().unwrap();
        let laptop = Db::open_in_memory().unwrap();
        let g = |id: &str, parent: Option<&str>| Group {
            id: id.into(),
            parent_id: parent.map(String::from),
            name: id.into(),
            color: "#8AB4FF".into(),
            sort: 0,
            identity_id: None,
            jump_host_id: None,
            theme: None,
            start_folder: None,
            refresh: RefreshSetting::default(),
            auto_sync_enabled: true,
            updated_at: 10,
        };
        // child listed first on purpose
        let p = Payload { groups: vec![g("child", Some("parent")), g("parent", None)], ..payload(&pc) };
        let (sum, _) = merge(&laptop, &p).unwrap();
        assert_eq!(sum.added, 2);
        let child = laptop.get_group("child").unwrap().unwrap();
        assert_eq!(child.parent_id.as_deref(), Some("parent"));
        assert!(!child.auto_sync_enabled, "dashboard switch is per device");
    }

    #[tokio::test]
    async fn phone_restore_requires_password_and_preserves_local_hosts_and_trust() {
        let tmp = tempfile::tempdir().unwrap();
        let source = crate::Core::init(tmp.path().join("desktop")).unwrap();
        let phone = crate::Core::init(tmp.path().join("phone")).unwrap();
        for core in [&source, &phone] {
            core.vault.lock().create("test master password").unwrap();
        }
        source.db.put_host(&host("a", "existing", 20)).unwrap();
        let login = Identity {
            id: "shared".into(), name: "ops".into(), username: "ops".into(), auth: AuthKind::Password,
            key_path: None, has_password: true, has_key: false, has_passphrase: false, has_sudo: false, updated_at: 10,
        };
        for (core, secret) in [(&source, "desktop credential"), (&phone, "phone credential")] {
            core.db.put_identity(&login).unwrap();
            core.vault.lock().set(&login.secret_id("password"), secret).unwrap();
        }
        let group = Group {
            id: "team".into(), name: "Team".into(), parent_id: None, identity_id: Some(login.id.clone()),
            jump_host_id: None, color: "#8AB4FF".into(), sort: 0, theme: None, start_folder: None,
            refresh: RefreshSetting::default(), auto_sync_enabled: false, updated_at: 1,
        };
        source.db.put_group(&group).unwrap();
        phone.db.put_group(&Group {id: "other".into(), identity_id: None, ..group}).unwrap();
        let mut imported = host("b", "new", 20);
        imported.group_id = Some("team".into());
        source.db.put_host(&imported).unwrap();
        source.db.put_known_host(&KnownHost {
            host_id: "b".into(), key_type: "ssh-ed25519".into(),
            fingerprint: "fixture".into(), first_seen: 1, last_seen: 1,
        }).unwrap();
        phone.db.put_host(&host("local", "existing", 1)).unwrap();
        let file = tmp.path().join("phone.rookerybackup");
        source.backup.export_file(&file, Some("test backup password")).unwrap();
        assert!(phone.backup.restore_phone(&file, "wrong").is_err());
        assert_eq!(phone.db.list_hosts().unwrap().len(), 1);
        let result = phone.backup.restore_phone(&file, "test backup password").unwrap();
        assert_eq!((result.added, result.updated, result.deleted), (2, 0, 0));
        let id = phone.db.get_host("b").unwrap().identity_id.unwrap();
        assert!(Identity::is_private_id(&id));
        let imported = phone.db.get_identity(&id).unwrap();
        assert_eq!(phone.vault.lock().get(&imported.secret_id("password")).unwrap().unwrap().as_str(), "desktop credential");
        assert_eq!(phone.vault.lock().get(&login.secret_id("password")).unwrap().unwrap().as_str(), "phone credential");
        assert_eq!(phone.backup.restore_phone(&file, "test backup password").unwrap().added, 0);
        assert!(phone.db.list_hosts().unwrap().iter().any(|h| h.id == "local"));
        assert!(phone.db.list_known_hosts().unwrap().is_empty());
    }

    #[test]
    fn file_roundtrip_wrong_password_and_tamper() {
        let payload = Payload { format: FORMAT.into(), version: 1, hosts: vec![host("a", "web", 1)], ..Default::default() };
        let plain = serde_json::to_vec(&payload).unwrap();
        let salt = B64.encode(random::<16>());
        let fast = Kdf { m_kib: 8, t: 1, p: 1 };
        let key = derive("correct horse", &B64.decode(&salt).unwrap(), fast).unwrap();
        // seal with test params by patching the header kdf
        let mut bytes = seal_file(&plain, &key, &salt, "dev1", "PC").unwrap();
        let (h, hb, ct) = split_file(&bytes).unwrap();
        assert_eq!(h.device_name, "PC");
        let back = open_file(&h, hb, ct, &key).unwrap();
        assert_eq!(back.hosts[0].name, "web");
        let wrong = derive("wrong", &B64.decode(&salt).unwrap(), fast).unwrap();
        assert!(matches!(open_file(&h, hb, ct, &wrong), Err(Error::WrongPassword)));
        // flip one ciphertext byte
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        let (h, hb, ct) = split_file(&bytes).unwrap();
        assert!(open_file(&h, hb, ct, &key).is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sudo_secret_sync_rotates_and_clears_without_metadata_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let shared = tmp.path().join("shared");
        std::fs::create_dir(&shared).unwrap();
        let device = |name: &str| {
            let core = crate::Core::init(tmp.path().join(name)).unwrap();
            core.vault.lock().create("test master password").unwrap();
            core.backup.set_password("test sync password").unwrap();
            core.backup.set_config(Some(shared.to_string_lossy().into()), false, name.into()).unwrap();
            core
        };
        let pc = device("PC");
        let laptop = device("Laptop");

        let mut login = pc
            .save_identity(
                Identity {
                    id: String::new(),
                    name: "Test login".into(),
                    username: "tester".into(),
                    auth: AuthKind::Password,
                    key_path: None,
                    has_password: false,
                    has_key: false,
                    has_passphrase: false,
                    has_sudo: false,
                    updated_at: 0,
                },
                Some("test SSH password"),
                None,
                None,
                Some("original test sudo"),
            )
            .unwrap();
        // Model versions received from a device with a faster clock. The other identity
        // stays newer than the login across both changes.
        login.updated_at += 3_600_000;
        pc.db.put_identity(&login).unwrap();
        pc.db
            .put_identity(&Identity {
                id: "unrelated".into(),
                name: "Unrelated login".into(),
                updated_at: login.updated_at + 3_600_000,
                ..login.clone()
            })
            .unwrap();
        let mut server = host("server", "Server", 0);
        server.identity_id = Some(login.id.clone());
        pc.db.save_host(server).unwrap();
        let sudo_id = login.secret_id("sudo");
        pc.backup.sync_now(false).await.unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        assert_eq!(laptop.vault.lock().get(&sudo_id).unwrap().unwrap().as_str(), "original test sudo");

        laptop.sudo.set("server", true, Some("rotated test sudo".into()), Some(&login.id)).unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        pc.backup.sync_now(false).await.unwrap();
        assert_eq!(pc.vault.lock().get(&sudo_id).unwrap().unwrap().as_str(), "rotated test sudo");
        assert_eq!(pc.db.get_identity(&login.id).unwrap().name, "Test login");
        assert!(!pc.sudo.enabled("server"));

        let login = pc.db.get_identity(&login.id).unwrap();
        pc.save_identity(login.clone(), None, None, None, Some("")).unwrap();
        pc.backup.sync_now(false).await.unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        pc.backup.sync_now(false).await.unwrap();
        for core in [&pc, &laptop] {
            let vault = core.vault.lock();
            assert!(!vault.has(&sudo_id));
            assert_eq!(vault.get(&login.secret_id("password")).unwrap().unwrap().as_str(), "test SSH password");
        }

        pc.delete_identity(&login.id).unwrap();
        pc.backup.sync_now(false).await.unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        assert!(laptop.db.get_identity(&login.id).is_err());
        assert!(!laptop.vault.lock().has(&login.secret_id("password")));
    }

    /// Two app instances ("PC" and "Laptop") sharing one sync folder, like Google Drive would.
    #[tokio::test(flavor = "multi_thread")]
    async fn pc_and_laptop_sync_through_a_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let shared = tmp.path().join("Google Drive").join("Rookery");
        std::fs::create_dir_all(&shared).unwrap();
        let device = |name: &str| {
            let core = crate::Core::init(tmp.path().join(name)).unwrap();
            core.vault.lock().create("master password").unwrap();
            core.backup.set_password("same sync password").unwrap();
            core.backup.set_config(Some(shared.to_string_lossy().into()), true, name.into()).unwrap();
            core
        };
        let pc = device("PC");
        let laptop = device("Laptop");

        // PC has 2 servers and a login with a password; laptop adds its own server.
        let ident = pc
            .db
            .save_identity(Identity {
                id: String::new(),
                name: "root".into(),
                username: "root".into(),
                auth: AuthKind::Password,
                key_path: None,
                has_password: false,
                has_key: false,
                has_passphrase: false,
                has_sudo: false,
                updated_at: 0,
            })
            .unwrap();
        pc.vault.lock().set(&ident.secret_id("password"), "hunter2").unwrap();
        pc.db.save_host(host("", "web", 0)).unwrap();
        let db_host = pc.db.save_host(host("", "db", 0)).unwrap();
        laptop.db.save_host(host("", "laptop-only", 0)).unwrap();

        pc.backup.sync_now(false).await.unwrap();
        let st = laptop.backup.sync_now(false).await.unwrap();
        assert_eq!(st.peers.len(), 1);
        assert_eq!(st.peers[0].device_name, "PC");
        assert_eq!(laptop.db.list_hosts().unwrap().len(), 3);
        // the password came along, encrypted in transit, into the laptop's own vault
        assert_eq!(laptop.vault.lock().get(&ident.secret_id("password")).unwrap().unwrap().as_str(), "hunter2");

        // PC picks up the laptop's server
        pc.backup.sync_now(false).await.unwrap();
        assert_eq!(pc.db.list_hosts().unwrap().len(), 3);

        // delete on the laptop → gone on the PC too
        laptop.db.delete_host(&db_host.id).unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        pc.backup.sync_now(false).await.unwrap();
        let names: Vec<String> = pc.db.list_hosts().unwrap().into_iter().map(|h| h.name).collect();
        assert!(!names.contains(&"db".to_string()), "{names:?}");

        // Model backups from a faster clock and an unrelated connection with an even newer version.
        let mut conn = pc.save_db_connection(crate::db::tests::db_conn("shop prod"), Some("db-secret")).unwrap();
        conn.updated_at += 3_600_000;
        pc.db.put_db_connection(&conn).unwrap();
        let mut unrelated = pc.save_db_connection(crate::db::tests::db_conn("other db"), Some("other-secret")).unwrap();
        unrelated.updated_at = conn.updated_at + 3_600_000;
        pc.db.put_db_connection(&unrelated).unwrap();
        pc.backup.sync_now(false).await.unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        assert_eq!(laptop.db.get_db_connection(&conn.id).unwrap().name, "shop prod");
        assert_eq!(laptop.vault.lock().get(&conn.secret_id()).unwrap().unwrap().as_str(), "db-secret");
        // Rotate the saved password without changing any connection details.
        let settings = laptop.db.get_db_connection(&conn.id).unwrap();
        laptop.save_db_connection(settings, Some("rotated")).unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        pc.backup.sync_now(false).await.unwrap();
        assert_eq!(pc.vault.lock().get(&conn.secret_id()).unwrap().unwrap().as_str(), "rotated");
        // Removing only the password also syncs.
        let settings = pc.db.get_db_connection(&conn.id).unwrap();
        pc.save_db_connection(settings, Some("")).unwrap();
        pc.backup.sync_now(false).await.unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        assert!(laptop.vault.lock().get(&conn.secret_id()).unwrap().is_none());
        assert_eq!(laptop.db.get_db_connection(&conn.id).unwrap().name, "shop prod");

        // Deleting the other connection removes both its metadata and its password.
        assert!(laptop.vault.lock().has(&unrelated.secret_id()));
        pc.delete_db_connection(&unrelated.id).unwrap();
        pc.backup.sync_now(false).await.unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        assert!(laptop.db.get_db_connection(&unrelated.id).is_err());
        assert!(!laptop.vault.lock().has(&unrelated.secret_id()));

        // one file per device, nothing else left behind
        let mut files: Vec<String> = std::fs::read_dir(&shared)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        files.sort();
        assert_eq!(files.len(), 2, "{files:?}");
        assert!(files.iter().all(|f| f.ends_with(".rookerybackup")));

        // a device with another password sees the file but cannot read it
        let other = crate::Core::init(tmp.path().join("Other")).unwrap();
        other.vault.lock().create("other master password").unwrap();
        other.backup.set_password("a different password").unwrap();
        other.backup.set_config(Some(shared.to_string_lossy().into()), true, "Other".into()).unwrap();
        let st = other.backup.sync_now(false).await.unwrap();
        assert!(st.peers.iter().all(|p| p.error.as_deref() == Some("uses a different sync password")));
        assert!(other.db.list_hosts().unwrap().is_empty());
    }

    #[test]
    fn db_connection_whose_server_is_missing_keeps_coming_but_without_server() {
        let laptop = Db::open_in_memory().unwrap();
        let mut c = crate::db::tests::db_conn("via ssh");
        c.id = "c1".into();
        c.via = DbVia::Ssh;
        c.host_id = Some("not-here".into());
        c.group_id = Some("no-such-group".into());
        c.updated_at = 10;
        let p = Payload { db_connections: vec![DbConnRecord { conn: c, password: Some("pw".into()) }], ..payload(&laptop) };
        let (sum, ops) = merge(&laptop, &p).unwrap();
        assert_eq!(sum.added, 1);
        assert!(sum.notes.iter().any(|n| n.contains("via ssh") && n.contains("server")), "{:?}", sum.notes);
        let got = laptop.get_db_connection("c1").unwrap();
        assert_eq!((got.via, got.host_id, got.group_id), (DbVia::Ssh, None, None));
        assert!(ops.iter().any(|o| matches!(o, SecretOp::DbPassword { conn_id, password: Some(_) } if conn_id == "c1")));
        // an older copy does not overwrite a newer edit
        let mut newer = laptop.get_db_connection("c1").unwrap();
        newer.name = "renamed here".into();
        newer.updated_at = 20;
        laptop.put_db_connection(&newer).unwrap();
        let (sum, _) = merge(&laptop, &p).unwrap();
        assert_eq!(sum.updated, 0);
        assert_eq!(laptop.get_db_connection("c1").unwrap().name, "renamed here");
    }

    #[test]
    fn oversized_backup_does_not_replace_existing_file() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("previous.rookerybackup");
        std::fs::write(&path, b"keep this backup").unwrap();
        let too_large = vec![0; MAX_FILE as usize + 1];
        assert!(write_atomic(&path, &too_large, None).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"keep this backup");
    }

    #[test]
    fn backup_size_limit_includes_its_boundary() {
        assert!(check_file_size(MAX_FILE - 1).is_ok());
        assert!(check_file_size(MAX_FILE).is_ok());
        assert!(check_file_size(MAX_FILE + 1).is_err());
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("too-large.rookerybackup");
        File::create(&path).unwrap().set_len(MAX_FILE + 1).unwrap();
        assert!(read_limited(&path).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "measures process memory with one test running"]
    fn unchanged_peer_scan_uses_bounded_memory() {
        fn proc_value(path: &str, key: &str) -> u64 {
            std::fs::read_to_string(path).unwrap().lines()
                .find_map(|line| line.strip_prefix(key)).unwrap()
                .split_whitespace().next().unwrap().parse().unwrap()
        }

        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("sync");
        std::fs::create_dir(&folder).unwrap();
        let core = crate::Core::init(tmp.path().join("profile")).unwrap();
        core.vault.lock().create("test master password").unwrap();
        core.backup.set_password("test sync password").unwrap();
        core.backup.set_config(None, false, "Test".into()).unwrap();
        let cfg = core.backup.config().unwrap();
        let own_path = folder.join(format!("rookery-test-{}.{EXTENSION}", &cfg.device_id[..8]));
        File::create(own_path).unwrap();

        // Seed the cache as if the peer had already merged. A sparse body keeps
        // fixture setup from allocating a file-sized buffer or running decryption.
        let path = folder.join("rookery-peer.rookerybackup");
        let mut file = File::create(&path).unwrap();
        let bytes = seal_file(b"fixture", &[0; 32], "fixture", "peer-id", "Peer").unwrap();
        file.write_all(&bytes).unwrap();
        file.set_len(MAX_FILE).unwrap();
        let (header, _, _) = split_file(&bytes).unwrap();
        let mut digest = Sha256::new();
        std::io::copy(&mut File::open(&path).unwrap(), &mut digest).unwrap();
        {
            let mut state = core.backup.state.lock();
            state.seen.insert(path, SeenPeer {
                len: MAX_FILE,
                digest: digest.finalize().into(),
                peer: SyncPeer {
                    device_id: header.device_id,
                    device_name: header.device_name,
                    written_at: header.created_at,
                    error: None,
                },
            });
            state.pushed = Some(core.db.data_revision().unwrap());
        }

        let rss = || proc_value("/proc/self/status", "VmRSS:");
        let before_rss = rss();
        let before_read = proc_value("/proc/thread-self/io", "rchar:");
        let start = std::time::Instant::now();
        let (result, peak_rss) = std::thread::scope(|scope| {
            let (done, stop) = std::sync::mpsc::channel();
            let sampler = scope.spawn(move || {
                let mut peak = rss();
                while stop.recv_timeout(Duration::from_millis(2))
                    == Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                {
                    peak = peak.max(rss());
                }
                peak.max(rss())
            });
            let result = core.backup.sync_inner(&folder, &cfg, false);
            done.send(()).unwrap();
            (result, sampler.join().unwrap())
        });
        let elapsed = start.elapsed();
        let bytes_read = proc_value("/proc/thread-self/io", "rchar:") - before_read;
        let extra_kib = peak_rss.saturating_sub(before_rss);
        eprintln!("unchanged 64 MiB peer: {elapsed:?}, {extra_kib} KiB extra peak RSS, {bytes_read} bytes read");
        assert!(result.unwrap().is_none());
        let peers = core.backup.status().unwrap().peers;
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].device_id, "peer-id");
        assert!(peers[0].error.is_none());
        assert!(extra_kib < 16 * 1024, "unchanged scan retained a file-sized buffer");
    }

    #[test]
    fn backup_publication_leaves_unrelated_staging_file_intact() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("export.rookerybackup");
        let other = path.with_extension("rookery-tmp");
        std::fs::write(&path, b"old backup").unwrap();
        std::fs::write(&other, b"other work").unwrap();
        write_atomic(&path, b"new backup", None).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new backup");
        assert_eq!(std::fs::read(&other).unwrap(), b"other work");
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 2);
    }

    #[test]
    fn sync_preserves_the_reason_when_an_existing_backup_cannot_be_read() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("device.rookerybackup");
        // Sparse length triggers the read limit before allocating a payload.
        File::create(&path).unwrap().set_len(MAX_FILE + 1).unwrap();
        let error = write_atomic(&path, b"new", Some("device")).unwrap_err().to_string();
        assert!(error.contains("too large"), "{error}");
        assert!(!error.contains("Move the existing file"), "{error}");
        assert_eq!(path.metadata().unwrap().len(), MAX_FILE + 1);
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn sync_retries_after_windows_reader_releases_the_destination() {
        use std::os::windows::fs::OpenOptionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("sync");
        std::fs::create_dir(&folder).unwrap();
        let core = crate::Core::init(tmp.path().join("app")).unwrap();
        core.vault.lock().create("master password").unwrap();
        core.backup.set_password("sync password").unwrap();
        let cfg = core.backup.config().unwrap();
        core.backup.sync_inner(&folder, &cfg, false).unwrap();
        let path = std::fs::read_dir(&folder).unwrap().next().unwrap().unwrap().path();
        let previous = std::fs::read(&path).unwrap();
        // A reader can hold its file without sharing any access with other processes.
        let reader = File::options().read(true).share_mode(0).open(&path).unwrap();

        let error = core.backup.sync_inner(&folder, &cfg, true).unwrap_err().to_string();
        assert!(error.contains("retry"), "{error}");
        assert!(!error.contains("Move the existing file"), "{error}");
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);

        drop(reader);
        assert_eq!(std::fs::read(&path).unwrap(), previous);
        core.backup.sync_inner(&folder, &cfg, true).unwrap();
        assert_ne!(std::fs::read(&path).unwrap(), previous);
        assert!(core.backup.inspect_file(&path, None).is_ok());
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
    }

    #[test]
    fn sync_preserves_same_device_backups_when_publication_fails_and_succeeds() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("sync");
        std::fs::create_dir(&folder).unwrap();
        let core = crate::Core::init(tmp.path().join("app")).unwrap();
        core.vault.lock().create("master password").unwrap();
        core.backup.set_password("sync password").unwrap();
        core.backup.set_config(None, false, "Before".into()).unwrap();
        let before = core.backup.config().unwrap();
        core.backup.sync_inner(&folder, &before, false).unwrap();
        let previous = std::fs::read_dir(&folder).unwrap().next().unwrap().unwrap().path();
        let archive = folder.join("rookery-manual.rookerybackup");
        std::fs::copy(&previous, &archive).unwrap();
        let original = std::fs::read(&previous).unwrap();

        core.backup.set_config(None, false, "After".into()).unwrap();
        let after = core.backup.config().unwrap();
        let destination = folder.join(format!("rookery-after-{}.rookerybackup", &after.device_id[..8]));
        std::fs::create_dir(&destination).unwrap();
        assert!(core.backup.sync_inner(&folder, &after, true).is_err());
        assert_eq!(std::fs::read(&previous).unwrap(), original);
        assert_eq!(std::fs::read(&archive).unwrap(), original);
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 3);

        std::fs::remove_dir(&destination).unwrap();
        core.backup.sync_inner(&folder, &after, true).unwrap();
        assert_eq!(core.backup.inspect_file(&destination, None).unwrap().device_name, "After");
        assert_eq!(std::fs::read(&previous).unwrap(), original);
        assert_eq!(std::fs::read(&archive).unwrap(), original);
    }

    #[test]
    fn sync_keeps_unrecognized_files_at_the_device_backup_path() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("sync");
        std::fs::create_dir(&folder).unwrap();
        let core = crate::Core::init(tmp.path().join("app")).unwrap();
        core.vault.lock().create("master password").unwrap();
        core.backup.set_password("sync password").unwrap();
        let cfg = core.backup.config().unwrap();
        let path = folder.join(format!("rookery-{}-{}.rookerybackup", slug(&cfg.device_name), &cfg.device_id[..8]));
        let foreign = crate::Core::init(tmp.path().join("other-app")).unwrap();
        foreign.vault.lock().create("other master password").unwrap();
        let foreign_file = tmp.path().join("foreign.rookerybackup");
        foreign.backup.export_file(&foreign_file, Some("sync password")).unwrap();
        let foreign_bytes = std::fs::read(&foreign_file).unwrap();

        for bytes in [b"unrecognized file".as_slice(), foreign_bytes.as_slice()] {
            std::fs::write(&path, bytes).unwrap();
            let error = core.backup.sync_inner(&folder, &cfg, true).unwrap_err();
            assert!(error.to_string().contains("nothing was replaced"), "{error}");
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
        }

        std::fs::rename(&path, folder.join("rookery-preserved.rookerybackup")).unwrap();
        core.backup.sync_inner(&folder, &cfg, false).unwrap();
        core.backup.set_password("rotated sync password").unwrap();
        core.backup.sync_inner(&folder, &cfg, false).unwrap();
        assert!(core.backup.inspect_file(&path, Some("rotated sync password")).is_ok());
        assert_eq!(std::fs::read(folder.join("rookery-preserved.rookerybackup")).unwrap(), foreign_bytes);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn independent_sync_folders_merge_replaced_peer_file_and_preserve_conflict_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let device = |name: &str| {
            let folder = tmp.path().join(format!("{name}-cloud"));
            std::fs::create_dir(&folder).unwrap();
            let core = crate::Core::init(tmp.path().join(name)).unwrap();
            core.vault.lock().create("test master password").unwrap();
            core.backup.set_password("test sync password").unwrap();
            core.backup.set_config(Some(folder.to_string_lossy().into()), false, name.into()).unwrap();
            (core, folder)
        };
        let (pc, pc_cloud) = device("PC");
        let (laptop, laptop_cloud) = device("Laptop");
        let key = "sync.test.theme";
        let set_theme = |value: &str, updated_at| {
            pc.db.put_setting(&SettingRecord { key: key.into(), value: value.into(), updated_at }).unwrap();
        };

        set_theme("blue", 10);
        pc.backup.sync_now(false).await.unwrap();
        let pc_file = std::fs::read_dir(&pc_cloud).unwrap().next().unwrap().unwrap().path();
        let peer_file = laptop_cloud.join(pc_file.file_name().unwrap());
        std::fs::copy(&pc_file, &peer_file).unwrap();
        let modified = std::fs::metadata(&peer_file).unwrap().modified().unwrap();
        let initial = std::fs::read(&peer_file).unwrap();
        laptop.db.set_setting("sync.test.shortcut", &"laptop-only").unwrap();
        laptop.backup.sync_now(false).await.unwrap();
        assert_eq!(laptop.db.get_setting::<String>(key).unwrap().as_deref(), Some("blue"));
        let cfg = laptop.backup.config().unwrap();
        assert!(laptop.backup.sync_inner(&laptop_cloud, &cfg, false).unwrap().is_none());

        // A failed read of a peer payload must clear its previously merged digest.
        let replace_peer = |bytes: &[u8]| {
            std::fs::write(&peer_file, bytes).unwrap();
            File::options().write(true).open(&peer_file).unwrap()
                .set_times(std::fs::FileTimes::new().set_modified(modified)).unwrap();
            assert_eq!(std::fs::metadata(&peer_file).unwrap().modified().unwrap(), modified);
        };
        let mut damaged = initial.clone();
        *damaged.last_mut().unwrap() ^= 1;
        replace_peer(&damaged);
        let status = laptop.backup.sync_now(false).await.unwrap();
        assert_eq!(status.peers[0].error.as_deref(), Some("uses a different sync password"));
        replace_peer(&initial);
        assert!(laptop.backup.sync_inner(&laptop_cloud, &cfg, false).unwrap().is_some());
        assert!(laptop.backup.status().unwrap().peers[0].error.is_none());

        let laptop_file = std::fs::read_dir(&laptop_cloud).unwrap().map(|entry| entry.unwrap().path())
            .find(|path| path != &peer_file).unwrap();
        let laptop_publication = std::fs::read(&laptop_file).unwrap();

        set_theme("pink", 20);
        pc.backup.sync_now(false).await.unwrap();
        let replacement = std::fs::read(&pc_file).unwrap();
        assert_eq!(initial.len(), replacement.len(), "fixture must keep the backup file size");
        assert_ne!(initial, replacement);

        // Model a cloud client retaining the older version under a conflict name,
        // then delivering a same-size update with the original timestamp.
        let conflict_name = format!("{} (conflicted copy).{EXTENSION}", pc_file.file_stem().unwrap().to_string_lossy());
        let laptop_conflict = laptop_cloud.join(&conflict_name);
        let pc_conflict = pc_cloud.join(&conflict_name);
        std::fs::rename(&peer_file, &laptop_conflict).unwrap();
        std::fs::copy(&laptop_conflict, &pc_conflict).unwrap();
        replace_peer(&replacement);

        let status = laptop.backup.sync_now(false).await.unwrap();
        assert_eq!(laptop.db.get_setting::<String>(key).unwrap().as_deref(), Some("pink"));
        assert_eq!(status.peers.len(), 2);
        assert!(status.peers.iter().all(|peer| peer.device_name == "PC" && peer.error.is_none()));

        let laptop_on_pc = pc_cloud.join(laptop_file.file_name().unwrap());
        std::fs::write(&laptop_on_pc, &laptop_publication).unwrap();
        let status = pc.backup.sync_now(true).await.unwrap();
        assert_eq!(status.peers.len(), 1);
        assert_eq!(status.peers[0].device_name, "Laptop");
        assert_eq!(pc.db.get_setting::<String>(key).unwrap().as_deref(), Some("pink"));
        assert_eq!(pc.db.get_setting::<String>("sync.test.shortcut").unwrap().as_deref(), Some("laptop-only"));
        assert_eq!(std::fs::read(&laptop_conflict).unwrap(), initial);
        assert_eq!(std::fs::read(&pc_conflict).unwrap(), initial);
        assert_eq!(std::fs::read(&peer_file).unwrap(), replacement);
        assert_eq!(std::fs::read(&laptop_on_pc).unwrap(), laptop_publication);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires a disposable loopback rclone fixture"]
    async fn sync_recovers_rclone_conflict_copies_and_retries_a_foreign_destination() {
        use std::process::{Child, Command, Stdio};
        use std::time::UNIX_EPOCH;

        struct Server(Child);
        impl Drop for Server {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let rclone = PathBuf::from(std::env::var_os("ROOKERY_TEST_RCLONE").expect("set ROOKERY_TEST_RCLONE"));
        assert!(rclone.is_absolute());
        let tmp = tempfile::tempdir_in("/tmp").unwrap();
        let socket = tmp.path().join("cloud.sock");
        let command = |name: &str| {
            let mut cmd = Command::new(&rclone);
            cmd.env_clear()
                .env("TMPDIR", tmp.path())
                .arg("--cache-dir").arg(tmp.path().join(name));
            cmd
        };
        let storage = tmp.path().join("storage");
        std::fs::create_dir(&storage).unwrap();
        let mut server = Server(command("server-cache").args([
            "--config", "/dev/null", "serve", "webdav",
        ]).arg(&storage).args([
            "--addr", &format!("unix://{}", socket.display()), "--dir-cache-time", "0", "--poll-interval", "0",
        ]).stdout(Stdio::null()).spawn().unwrap());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !socket.exists() {
            assert!(server.0.try_wait().unwrap().is_none(), "WebDAV fixture exited");
            assert!(std::time::Instant::now() < deadline, "WebDAV fixture did not start");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let config = tmp.path().join("rclone.conf");
        std::fs::write(&config, format!(
            "[fixture]\ntype = webdav\nurl = http://localhost/\nunix_socket = {}\nvendor = rclone\n",
            socket.display(),
        )).unwrap();
        let device = |name: &str| {
            let folder = tmp.path().join(format!("{name}-sync"));
            std::fs::create_dir(&folder).unwrap();
            let core = crate::Core::init(tmp.path().join(name)).unwrap();
            core.vault.lock().create("test master password").unwrap();
            core.backup.set_password("test sync password").unwrap();
            core.backup.set_config(Some(folder.to_string_lossy().into()), false, name.into()).unwrap();
            (core, folder)
        };
        let bisync = |folder: &Path, name: &str, first: bool| {
            let mut client = command(&format!("{name}-cache"));
            client.arg("--config").arg(&config).arg("bisync").arg(folder)
                .args(["fixture:", "--workdir"]).arg(tmp.path().join(format!("{name}-state")))
                .args(["--compare", "size,modtime", "--contimeout", "2s", "--timeout", "3s", "--retries", "1", "--low-level-retries", "1"]);
            if first {
                client.arg("--resync");
            }
            let result = client.output().unwrap();
            assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        };
        let set_modified = |path: &Path, seconds: u64| {
            File::options().write(true).open(path).unwrap().set_times(
                std::fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000 + seconds)),
            ).unwrap();
        };
        let (left, left_folder) = device("Left");
        let (right, right_folder) = device("Right");
        let theme = "sync.test.theme";
        let set_theme = |value: &str, updated_at| {
            left.db.put_setting(&SettingRecord { key: theme.into(), value: value.into(), updated_at }).unwrap();
        };

        set_theme("blue", 10);
        left.backup.sync_now(false).await.unwrap();
        let canonical = std::fs::read_dir(&left_folder).unwrap().next().unwrap().unwrap().path();
        let peer = right_folder.join(canonical.file_name().unwrap());
        set_modified(&canonical, 0);
        // A stable entry keeps rclone's all-files-changed safety check active.
        std::fs::write(left_folder.join("fixture-marker"), b"disposable").unwrap();
        bisync(&left_folder, "left", true);
        bisync(&right_folder, "right", true);

        right.backup.sync_now(false).await.unwrap();
        assert_eq!(right.db.get_setting::<String>(theme).unwrap().as_deref(), Some("blue"));
        let foreign = tmp.path().join("foreign.rookerybackup");
        right.backup.export_file(&foreign, None).unwrap();
        let foreign_bytes = std::fs::read(&foreign).unwrap();

        // Right is offline when left publishes. Right receives a foreign copy
        // under the same name and both clients later deliver their changes.
        set_theme("pink", 20);
        left.backup.sync_now(false).await.unwrap();
        set_modified(&canonical, 5);
        let newest = std::fs::read(&canonical).unwrap();
        std::fs::copy(&foreign, &peer).unwrap();
        set_modified(&peer, 10);
        bisync(&left_folder, "left", false);
        bisync(&right_folder, "right", false);
        assert!(!peer.exists(), "rclone should preserve both conflicts under new names");
        let conflict = |suffix| peer.with_extension(format!("{EXTENSION}.{suffix}"));
        assert_eq!(std::fs::read(conflict("conflict1")).unwrap(), foreign_bytes);
        assert_eq!(std::fs::read(conflict("conflict2")).unwrap(), newest);

        right.backup.sync_now(false).await.unwrap();
        assert_eq!(right.db.get_setting::<String>(theme).unwrap().as_deref(), Some("pink"));
        assert_eq!(std::fs::read(conflict("conflict2")).unwrap(), newest);

        // Recreate the original name with the foreign file and deliver it.
        std::fs::copy(&foreign, &peer).unwrap();
        set_modified(&peer, 15);
        bisync(&right_folder, "right", false);
        bisync(&left_folder, "left", false);
        assert_eq!(std::fs::read(&canonical).unwrap(), foreign_bytes);
        let error = left.backup.sync_now(true).await.unwrap_err();
        assert!(error.to_string().contains("nothing was replaced"), "{error}");
        assert_eq!(std::fs::read(&canonical).unwrap(), foreign_bytes);

        let preserved = left_folder.join(format!("rookery-preserved.{EXTENSION}"));
        std::fs::rename(&canonical, &preserved).unwrap();
        left.backup.sync_now(true).await.unwrap();
        assert_ne!(std::fs::read(&canonical).unwrap(), foreign_bytes);
        assert_eq!(std::fs::read(&preserved).unwrap(), foreign_bytes);
        bisync(&left_folder, "left", false);
        bisync(&right_folder, "right", false);
        assert_eq!(std::fs::read(&peer).unwrap(), std::fs::read(&canonical).unwrap());
        assert_eq!(std::fs::read(right_folder.join(preserved.file_name().unwrap())).unwrap(), foreign_bytes);
    }

    #[test]
    fn sync_backup_names_accept_numbered_rclone_conflict_copies() {
        for valid in [
            "rookery-device.rookerybackup",
            "rookery-device (conflicted copy).rookerybackup",
            "rookery-device.rookerybackup.conflict12",
        ] {
            assert!(is_sync_backup_name(valid), "{valid}");
        }
        for unrelated in [
            "other-device.rookerybackup.conflict1",
            "rookery-device.rookerybackup.conflict",
            "rookery-device.rookerybackup.conflict-notes",
            "rookery-device.rookerybackup.tmp",
        ] {
            assert!(!is_sync_backup_name(unrelated), "{unrelated}");
        }
    }

    #[test]
    fn device_file_names_are_safe() {
        assert_eq!(slug("Abdurashid's Laptop (2)"), "abdurashid-s-laptop-2");
        assert_eq!(slug("..."), "device");
    }
}
