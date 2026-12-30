//! Rookery core library.
//!
//! Everything that is not UI lives here: vault, SQLite storage, SSH
//! connection management, terminals, collectors and subscriptions.
//! `rookery-tauri` (desktop) and the future mobile shell are thin glue on top.
//!
//! Lazy-load contract (see docs/01-ARCHITECTURE.md §1, §4, §5):
//! - a host in the database never causes a connection;
//! - a connection is opened only when something takes a [`ssh::Lease`];
//! - collectors run only while there is an active subscription for them.

pub mod actions;
pub mod backup;
pub mod collectors;
pub mod db;
pub mod editor;
pub mod error;
pub mod events;
pub mod forward;
pub mod git;
pub mod computer;
pub mod imageexport;
pub mod imageimport;
pub mod images;
pub mod importers;
pub mod logexport;
pub mod search;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod local;
pub mod model;
pub mod sessionlog;
pub mod sftp;
pub mod sql;
pub mod ssh;
pub mod subscriptions;
pub mod sudo;
pub mod sync;
pub mod terminal;
pub mod tmux;
pub mod vault;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use tokio::sync::broadcast;

pub use error::{Error, Result};
pub use events::CoreEvent;

/// Grace period before an unleased SSH session is closed.
pub const SESSION_GRACE: std::time::Duration = std::time::Duration::from_secs(30);

/// Root object owned by the app shell. Cheap to clone (all `Arc`s).
#[derive(Clone)]
pub struct Core {
    pub data_dir: PathBuf,
    pub db: Arc<db::Db>,
    pub vault: Arc<Mutex<vault::Vault>>,
    pub connections: Arc<ssh::ConnectionManager>,
    pub terminals: Arc<terminal::Terminals>,
    pub subscriptions: Arc<subscriptions::Subscriptions>,
    pub sftp: Arc<sftp::Sftp>,
    pub sync: Arc<sync::SyncEngine>,
    pub backup: Arc<backup::Backup>,
    pub sql: Arc<sql::SqlManager>,
    pub database_files: Arc<sql::backup::DatabaseFiles>,
    pub editor: Arc<editor::Editor>,
    pub sudo: Arc<sudo::Sudo>,
    pub log_exports: Arc<logexport::LogExports>,
    pub image_exports: Arc<imageexport::ImageExports>,
    pub image_imports: Arc<imageimport::ImageImports>,
    pub search: Arc<search::Search>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub local: Arc<local::LocalTerminals>,
    pub events: broadcast::Sender<CoreEvent>,
}

impl Core {
    /// Open (or create) the data directory, database and vault file.
    /// Does **not** unlock the vault and does **not** open any connection.
    pub fn init(data_dir: impl AsRef<Path>) -> Result<Self> {
        let data_dir = data_dir.as_ref().to_path_buf();
        std::fs::create_dir_all(&data_dir)?;
        std::fs::create_dir_all(data_dir.join("cache"))?;

        migrate_legacy_db(&data_dir);
        let db = Arc::new(db::Db::open(data_dir.join(DB_FILE))?);
        let vault = Arc::new(Mutex::new(vault::Vault::load_or_new(data_dir.join("vault.bin"))?));
        let (events, _) = broadcast::channel(1024);

        let connections = Arc::new(ssh::ConnectionManager::new(
            db.clone(),
            vault.clone(),
            events.clone(),
        ));
        let sudo = Arc::new(sudo::Sudo::new(db.clone(), vault.clone()));
        let terminals = Arc::new(terminal::Terminals::new(connections.clone(), events.clone(), db.clone(), sudo.clone(), data_dir.join("logs")));
        let subscriptions = Arc::new(subscriptions::Subscriptions::new(
            connections.clone(),
            sudo.clone(),
            events.clone(),
        ));
        let sftp = Arc::new(sftp::Sftp::new(connections.clone(), db.clone(), vault.clone(), events.clone(), data_dir.join("cache")));
        let sync = Arc::new(sync::SyncEngine::new(db.clone(), vault.clone(), connections.clone(), sudo.clone(), events.clone()));
        let backup = Arc::new(backup::Backup::new(db.clone(), vault.clone(), events.clone()));
        let sql = Arc::new(sql::SqlManager::new(db.clone(), vault.clone(), connections.clone(), events.clone()));
        let database_files = Arc::new(sql::backup::DatabaseFiles::new(sql.clone(), db.clone(), sftp.clone(), connections.clone(), events.clone(), data_dir.join("database-jobs")));
        // Local copies of edited files: never synced, never in backups (they may hold secrets).
        let log_exports = Arc::new(logexport::LogExports::new(db.clone(), connections.clone(), sudo.clone(), events.clone()));
        let image_exports = Arc::new(imageexport::ImageExports::new(db.clone(), connections.clone(), sudo.clone(), events.clone()));
        let image_imports = Arc::new(imageimport::ImageImports::new(db.clone(), connections.clone(), sudo.clone(), sftp.clone(), events.clone()));
        let search = Arc::new(search::Search::new(connections.clone()));
        let editor = Arc::new(editor::Editor::new(sftp.clone(), db.clone(), sudo.clone(), data_dir.join("editor-backups")));

        Ok(Self {
            data_dir,
            db,
            vault,
            connections,
            terminals,
            subscriptions,
            sftp,
            sync,
            backup,
            sql,
            database_files,
            editor,
            sudo,
            log_exports,
            image_exports,
            image_imports,
            search,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            local: Arc::new(local::LocalTerminals::new(events.clone())),
            events,
        })
    }

    /// Default per-user data directory (`%APPDATA%/Rookery`, `~/Library/Application Support/Rookery`).
    /// Moves the folder of the old "Rook" builds the first time.
    pub fn default_data_dir() -> PathBuf {
        let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
        migrate_legacy_dir(&base.join(LEGACY_DIR), &base.join(DATA_DIR))
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<CoreEvent> {
        self.events.subscribe()
    }

    /// Save login metadata and apply supplied secrets. Empty values remove existing secrets.
    pub fn save_identity(
        &self,
        identity: model::Identity,
        password: Option<&str>,
        key: Option<&str>,
        passphrase: Option<&str>,
        sudo: Option<&str>,
    ) -> Result<model::Identity> {
        let updates = [("password", password), ("key", key), ("passphrase", passphrase), ("sudo", sudo)];
        if updates.iter().all(|(_, value)| value.is_none()) {
            return self.db.save_identity(identity);
        }
        self.update_credentials(|vault| {
            let saved = self.db.save_identity(identity)?;
            for (kind, value) in updates {
                apply_secret(vault, &saved.secret_id(kind), value)?;
            }
            Ok(saved)
        })
    }

    pub fn delete_identity(&self, id: &str) -> Result<()> {
        self.update_credentials(|vault| {
            self.db.delete_identity(id)?;
            vault.delete_prefix(&format!("identity:{id}:"))
        })
    }

    /// Save connection metadata and apply the password when supplied.
    pub fn save_db_connection(&self, connection: model::DbConnection, password: Option<&str>) -> Result<model::DbConnection> {
        if password.is_none() {
            let vault = self.vault.lock();
            let mut saved = self.db.save_db_connection(connection)?;
            saved.has_password = vault.has(&saved.secret_id());
            return Ok(saved);
        }
        self.update_credentials(|vault| {
            let mut saved = self.db.save_db_connection(connection)?;
            apply_secret(vault, &saved.secret_id(), password)?;
            saved.has_password = vault.has(&saved.secret_id());
            Ok(saved)
        })
    }

    pub fn delete_db_connection(&self, id: &str) -> Result<()> {
        self.update_credentials(|vault| {
            self.db.delete_db_connection(id)?;
            vault.delete(&model::db_secret_id(id))
        })
    }

    /// Take locks in the same order as backups. Compensate a failed SQLite
    /// commit after writing the vault file. This does not cover process crashes.
    fn update_credentials<T>(&self, update: impl FnOnce(&mut vault::Vault) -> Result<T>) -> Result<T> {
        let mut vault = self.vault.lock();
        vault.restore_on_error(|vault| self.db.atomic(|| vault.atomic(update)))
    }

    /// Lock the vault, stop every subscription and (optionally) close sessions.
    /// SQL sessions always close (an open transaction rolls back).
    pub async fn lock(&self, close_sessions: bool) {
        self.sync.cancel_all();
        self.backup.lock();
        self.database_files.cancel_all();
        self.log_exports.cancel_all();
        self.image_exports.cancel_all();
        // Locked first: nothing new can start (imports are refused), and the secrets are gone right away.
        self.image_imports.begin_shutdown();
        self.sftp.stop_uploads();
        self.vault.lock().lock();
        self.sudo.clear();
        // A cancelled import deletes the file it uploaded (SFTP / `rm`, no vault or sudo needed) over
        // its session, which is still open: wait for that before the connections close.
        let deadline = std::time::Duration::from_secs(30);
        tokio::join!(self.image_imports.wait_idle(deadline), self.sftp.wait_uploads(deadline));
        self.image_imports.allow_new();
        self.sftp.allow_uploads();
        self.sql.close_all().await;
        self.subscriptions.stop_all().await;
        if close_sessions {
            self.terminals.close_all().await;
            self.connections.close_all().await;
        }
        let _ = self.events.send(CoreEvent::VaultLocked);
    }
}

fn apply_secret(vault: &mut vault::Vault, id: &str, value: Option<&str>) -> Result<()> {
    match value {
        None => Ok(()),
        Some("") => vault.delete(id),
        Some(value) => vault.set(id, value),
    }
}

pub const DATA_DIR: &str = "Rookery";
const DB_FILE: &str = "rookery.db";
/// The app was called "Rook" before it became Rookery.
const LEGACY_DIR: &str = "Rook";
const LEGACY_DB_FILE: &str = "rook.db";

/// Move the old data folder to the new name once. If that fails (another copy still has
/// files open), keep using the old folder rather than starting empty.
pub fn migrate_legacy_dir(old: &Path, new: &Path) -> PathBuf {
    if new.exists() || !old.exists() {
        return new.to_path_buf();
    }
    match std::fs::rename(old, new) {
        Ok(()) => {
            tracing::info!("moved data folder {} -> {}", old.display(), new.display());
            new.to_path_buf()
        }
        Err(e) => {
            tracing::warn!("could not move {} ({e}); using it as is", old.display());
            old.to_path_buf()
        }
    }
}

/// Rename `rook.db` (with its WAL / SHM files) to `rookery.db`, before it is opened.
fn migrate_legacy_db(dir: &Path) {
    if dir.join(DB_FILE).exists() || !dir.join(LEGACY_DB_FILE).exists() {
        return;
    }
    for suffix in ["", "-wal", "-shm"] {
        let old = dir.join(format!("{LEGACY_DB_FILE}{suffix}"));
        if old.exists() {
            if let Err(e) = std::fs::rename(&old, dir.join(format!("{DB_FILE}{suffix}"))) {
                tracing::warn!("could not rename {}: {e}", old.display());
            }
        }
    }
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(name: &str) -> model::Identity {
        model::Identity {
            id: String::new(),
            name: name.into(),
            username: "example".into(),
            auth: model::AuthKind::Password,
            key_path: None,
            has_password: false,
            has_key: false,
            has_passphrase: false,
            has_sudo: false,
            updated_at: 0,
        }
    }

    fn credential_store() -> (tempfile::TempDir, Core) {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::init(tmp.path()).unwrap();
        core.vault.lock().create("test master password").unwrap();
        (tmp, core)
    }

    #[test]
    fn credential_save_failure_rolls_back_identity_metadata() {
        let (tmp, core) = credential_store();
        let mut login = core.save_identity(identity("Original"), Some("test login"), None, None, None).unwrap();
        let id = login.id.clone();
        let vault_file = tmp.path().join("vault.bin");
        let original = std::fs::read(&vault_file).unwrap();
        std::fs::create_dir(vault_file.with_extension("bin.tmp")).unwrap();
        login.name = "Changed".into();
        assert!(core.save_identity(login, Some("new login"), None, None, Some("test sudo")).is_err());
        assert_eq!(core.db.get_identity(&id).unwrap().name, "Original");
        let vault = core.vault.lock();
        assert_eq!(vault.get(&format!("identity:{id}:password")).unwrap().unwrap().as_str(), "test login");
        assert!(!vault.has(&format!("identity:{id}:sudo")));
        assert_eq!(std::fs::read(&vault_file).unwrap(), original);
    }

    #[test]
    fn credential_save_failure_rolls_back_connection_metadata() {
        let (tmp, core) = credential_store();
        let mut connection = core.save_db_connection(db::tests::db_conn("Original"), Some("test password")).unwrap();
        assert!(connection.has_password);
        let id = connection.id.clone();
        let secret_id = connection.secret_id();
        let vault_file = tmp.path().join("vault.bin");
        let original = std::fs::read(&vault_file).unwrap();
        std::fs::create_dir(vault_file.with_extension("bin.tmp")).unwrap();
        connection.name = "Changed".into();
        assert!(core.save_db_connection(connection, Some("")).is_err());
        assert_eq!(core.db.get_db_connection(&id).unwrap().name, "Original");
        assert_eq!(core.vault.lock().get(&secret_id).unwrap().unwrap().as_str(), "test password");
        assert_eq!(std::fs::read(&vault_file).unwrap(), original);
    }

    fn fail_credential_delete_on_commit(core: &Core, table: &str) {
        let conn = rusqlite::Connection::open(core.data_dir.join(DB_FILE)).unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE credential_parent(id INTEGER PRIMARY KEY);
             CREATE TABLE credential_child(parent_id INTEGER REFERENCES credential_parent(id) DEFERRABLE INITIALLY DEFERRED);
             CREATE TRIGGER fail_credential_delete AFTER DELETE ON {table}
             BEGIN INSERT INTO credential_child VALUES (42); END;"
        ))
        .unwrap();
    }

    #[test]
    fn credential_delete_failure_restores_identity_secrets() {
        let (tmp, core) = credential_store();
        let login = core.save_identity(identity("Original"), Some("test login"), None, None, Some("test sudo")).unwrap();
        let path = tmp.path().join("vault.bin");
        let original = std::fs::read(&path).unwrap();
        fail_credential_delete_on_commit(&core, "identities");
        assert!(core.delete_identity(&login.id).is_err());
        assert_eq!(core.db.get_identity(&login.id).unwrap().name, "Original");
        let vault = core.vault.lock();
        assert_eq!(vault.get(&login.secret_id("password")).unwrap().unwrap().as_str(), "test login");
        assert_eq!(vault.get(&login.secret_id("sudo")).unwrap().unwrap().as_str(), "test sudo");
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }

    #[test]
    fn credential_delete_failure_restores_connection_password() {
        let (tmp, core) = credential_store();
        let connection = core.save_db_connection(db::tests::db_conn("Original"), Some("test password")).unwrap();
        let path = tmp.path().join("vault.bin");
        let original = std::fs::read(&path).unwrap();
        fail_credential_delete_on_commit(&core, "db_connections");
        assert!(core.delete_db_connection(&connection.id).is_err());
        assert_eq!(core.db.get_db_connection(&connection.id).unwrap().name, "Original");
        assert_eq!(core.vault.lock().get(&connection.secret_id()).unwrap().unwrap().as_str(), "test password");
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }

    #[test]
    fn credential_metadata_only_saves_leave_locked_vault_untouched() {
        let (tmp, core) = credential_store();
        let mut login = core.save_identity(identity("Original"), Some("test login"), None, None, None).unwrap();
        let mut connection = core.save_db_connection(db::tests::db_conn("Original"), Some("test password")).unwrap();
        let path = tmp.path().join("vault.bin");
        let original = std::fs::read(&path).unwrap();
        core.vault.lock().lock();
        login.name = "Updated login".into();
        connection.name = "Updated connection".into();
        assert_eq!(core.save_identity(login, None, None, None, None).unwrap().name, "Updated login");
        let saved = core.save_db_connection(connection, None).unwrap();
        assert_eq!(saved.name, "Updated connection");
        assert!(saved.has_password);
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }

    #[test]
    fn old_rook_data_moves_to_rookery() {
        let tmp = tempfile::tempdir().unwrap();
        let (old, new) = (tmp.path().join(LEGACY_DIR), tmp.path().join(DATA_DIR));
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join(LEGACY_DB_FILE), b"db").unwrap();
        std::fs::write(old.join("rook.db-wal"), b"wal").unwrap();
        std::fs::write(old.join("vault.bin"), b"v").unwrap();

        let dir = migrate_legacy_dir(&old, &new);
        assert_eq!(dir, new);
        assert!(!old.exists());
        migrate_legacy_db(&dir);
        assert_eq!(std::fs::read(dir.join(DB_FILE)).unwrap(), b"db");
        assert_eq!(std::fs::read(dir.join("rookery.db-wal")).unwrap(), b"wal");
        assert!(dir.join("vault.bin").exists());

        // second start: nothing to do, new folder wins
        std::fs::create_dir_all(&old).unwrap();
        assert_eq!(migrate_legacy_dir(&old, &new), new);
    }
}
