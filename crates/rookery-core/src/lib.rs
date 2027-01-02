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
mod shutdown;
#[cfg(test)]
mod recovery_checks;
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

fn prepare_profile_cache(path: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
        builder.mode(0o700).create(path)?;
        // Older profiles inherited the umask. Never follow a link or change another user's directory.
        let dir = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(path)?;
        let meta = dir.metadata()?;
        if meta.uid() != unsafe { libc::geteuid() } {
            return Err(Error::Other("The Rookery cache belongs to another user.".into()));
        }
        if meta.mode() & 0o077 != 0 {
            dir.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        }
    }
    #[cfg(not(unix))]
    builder.create(path)?;
    Ok(())
}

impl Core {
    /// Open (or create) the data directory, database and vault file.
    /// Does **not** unlock the vault and does **not** open any connection.
    pub fn init(data_dir: impl AsRef<Path>) -> Result<Self> {
        let data_dir = data_dir.as_ref().to_path_buf();
        std::fs::create_dir_all(&data_dir)?;
        prepare_profile_cache(&data_dir.join("cache"))?;

        let db_path = data_dir.join(DB_FILE);
        let vault_path = data_dir.join("vault.bin");
        if !db_path.try_exists()? && vault::journal_path(&vault_path).try_exists()? {
            return Err(Error::Other("Credential recovery needs the matching Rookery database. Restore it alongside the vault and recovery journal before reopening.".into()));
        }
        migrate_legacy_db(&data_dir)?;
        let db = Arc::new(db::Db::open(db_path)?);
        let vault = Arc::new(Mutex::new(vault::Vault::load_profile(vault_path, &db)?));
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
        let backup = Arc::new(backup::Backup::new(db.clone(), vault.clone(), events.clone(), data_dir.join("merge-recovery")));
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
        update_credentials(&self.db, &self.vault, |vault| {
            let saved = self.db.save_identity(identity)?;
            for (kind, value) in updates {
                apply_secret(vault, &saved.secret_id(kind), value)?;
            }
            Ok(saved)
        })
    }

    /// Save a server and its login together. A copy reads the saved credentials entirely in the vault.
    #[allow(clippy::too_many_arguments)]
    pub fn save_host_login(
        &self,
        mut host: model::Host,
        source_id: Option<&str>,
        source_version: Option<i64>,
        identity: model::Identity,
        password: Option<&str>,
        key: Option<&str>,
        passphrase: Option<&str>,
        sudo: Option<&str>,
        copy: bool,
        allow_shared: bool,
        private_login: bool,
    ) -> Result<(model::Host, model::Identity)> {
        if host.name.trim().is_empty() || host.address.trim().is_empty() {
            return Err(Error::Other("name and address are required".into()));
        }
        if host.port == 0 {
            return Err(Error::Other("port must be between 1 and 65535".into()));
        }
        if source_id.is_none() && (copy || source_version.is_some()) {
            return Err(Error::Other("a saved login is required".into()));
        }
        let updates = [("password", password), ("key", key), ("passphrase", passphrase), ("sudo", sudo)];
        let has_updates = updates.iter().any(|(_, value)| value.is_some());
        update_credentials(&self.db, &self.vault, |vault| {
            let current_host = self.db.current_host_for_edit(&host)?;
            if let Some(current) = &current_host {
                host.created_at = current.created_at;
            }
            let source = if let Some(id) = source_id {
                let source = self.db.get_identity(id)?;
                if Some(source.updated_at) != source_version {
                    return Err(Error::Other("the saved login changed. Reopen the server and try again.".into()));
                }
                if model::Identity::is_private_id(id)
                    && current_host.as_ref().and_then(|host| host.identity_id.as_deref()) != Some(id)
                {
                    let duplicating = copy && private_login && host.id.is_empty() && self.db.identity_linked_to_host(id)?;
                    if !duplicating {
                        return Err(Error::Other("a server-specific login cannot be linked to another server".into()));
                    }
                }
                Some(source)
            } else {
                None
            };

            let new_login_id = || if private_login { model::Identity::new_private_id() } else { String::new() };
            let mut saved = match &source {
                None => {
                    if identity.name.trim().is_empty() {
                        return Err(Error::Other("login name is required".into()));
                    }
                    validate_login_metadata(&identity)?;
                    let mut new_login = identity;
                    new_login.id = new_login_id();
                    self.db.save_identity(new_login)?
                }
                Some(source) if copy => {
                    if identity.name.trim().is_empty() {
                        return Err(Error::Other("a name is required for the login copy".into()));
                    }
                    let mut new_login = source.clone();
                    new_login.id = new_login_id();
                    if model::Identity::is_private_id(&source.id) && !private_login {
                        validate_login_metadata(&identity)?;
                        new_login.username = identity.username;
                        new_login.auth = identity.auth;
                        new_login.key_path = identity.key_path;
                    }
                    new_login.name = identity.name;
                    self.db.save_identity(new_login)?
                }
                Some(source) => {
                    let metadata_changed = identity.username != source.username
                        || identity.auth != source.auth
                        || identity.key_path != source.key_path;
                    if !metadata_changed && !has_updates {
                        source.clone()
                    } else {
                        let shared = self.db.identity_used_outside_host(&source.id, &host.id)?;
                        let mut updated = source.clone();
                        if metadata_changed {
                            let linked = current_host.as_ref().and_then(|host| host.identity_id.as_deref())
                                == Some(source.id.as_str());
                            if !linked || shared {
                                return Err(Error::Other("only a login dedicated to this server can change its username or authentication here".into()));
                            }
                            validate_login_metadata(&identity)?;
                            updated.username = identity.username;
                            updated.auth = identity.auth;
                            updated.key_path = identity.key_path;
                        }
                        if shared && !allow_shared {
                            return Err(Error::Other("this login is shared. Confirm the update or save a copy.".into()));
                        }
                        self.db.save_identity(updated)?
                    }
                }
            };

            for (kind, value) in updates {
                let target = saved.secret_id(kind);
                if let Some(source) = source.as_ref().filter(|_| copy && value.is_none()) {
                    if let Some(secret) = vault.get(&source.secret_id(kind))? {
                        vault.set(&target, &secret)?;
                    }
                } else {
                    apply_secret(vault, &target, value)?;
                }
            }
            saved.has_password = vault.has(&saved.secret_id("password"));
            saved.has_key = vault.has(&saved.secret_id("key"));
            saved.has_passphrase = vault.has(&saved.secret_id("passphrase"));
            saved.has_sudo = vault.has(&saved.secret_id("sudo"));
            host.identity_id = Some(saved.id.clone());
            Ok((self.db.save_host(host)?, saved))
        })
    }

    pub fn delete_identity(&self, id: &str) -> Result<()> {
        update_credentials(&self.db, &self.vault, |vault| {
            if model::Identity::is_private_id(id) && self.db.identity_used_outside_host(id, "")? {
                return Err(Error::Other("this server-specific login is still in use".into()));
            }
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
        update_credentials(&self.db, &self.vault, |vault| {
            let mut saved = self.db.save_db_connection(connection)?;
            apply_secret(vault, &saved.secret_id(), password)?;
            saved.has_password = vault.has(&saved.secret_id());
            Ok(saved)
        })
    }

    pub fn delete_db_connection(&self, id: &str) -> Result<()> {
        update_credentials(&self.db, &self.vault, |vault| {
            self.db.delete_db_connection(id)?;
            vault.delete(&model::db_secret_id(id))
        })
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
        self.connections.clear_pending_keys();
        self.sudo.clear();
        // A cancelled import deletes the file it uploaded (SFTP / `rm`, no vault or sudo needed) over
        // its session, which is still open: wait for that before the connections close.
        self.wait_for_transfers().await;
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

/// Apply a recoverable credential change to the vault and SQLite together.
pub(crate) fn update_credentials<T>(
    db: &db::Db,
    vault: &Mutex<vault::Vault>,
    update: impl FnOnce(&mut vault::Vault) -> Result<T>,
) -> Result<T> {
    vault.lock().update_credentials(db, update)
}

fn apply_secret(vault: &mut vault::Vault, id: &str, value: Option<&str>) -> Result<()> {
    match value {
        None => Ok(()),
        Some("") => vault.delete(id),
        Some(value) => vault.set(id, value),
    }
}

fn validate_login_metadata(identity: &model::Identity) -> Result<()> {
    if identity.username.trim().is_empty() {
        return Err(Error::Other("username is required".into()));
    }
    if identity.auth == model::AuthKind::KeyFile
        && identity.key_path.as_deref().is_none_or(|path| path.trim().is_empty())
    {
        return Err(Error::Other("private key path is required".into()));
    }
    Ok(())
}

pub const DATA_DIR: &str = "Rookery";
const DB_FILE: &str = "rookery.db";
/// The app was called "Rook" before it became Rookery.
const LEGACY_DIR: &str = "Rook";
const LEGACY_DB_FILE: &str = "rook.db";
const LEGACY_DB_MIGRATED: &str = ".rook.db-migrated";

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
        Err(_) if new.exists() => new.to_path_buf(), // another startup moved it meanwhile
        Err(e) => {
            tracing::warn!("could not move {} ({e}); using it as is", old.display());
            old.to_path_buf()
        }
    }
}

/// Snapshot the old database, including committed WAL frames, before opening
/// the current name. Leaving the source files in place makes recovery possible.
fn migrate_legacy_db(dir: &Path) -> Result<()> {
    let legacy = dir.join(LEGACY_DB_FILE);
    let current = dir.join(DB_FILE);
    let marker = dir.join(LEGACY_DB_MIGRATED);
    let migrated = marker.try_exists()?;
    let has_legacy = legacy.try_exists()?;
    let has_current = current.try_exists()?;

    for (name, has_db) in [(LEGACY_DB_FILE, has_legacy), (DB_FILE, has_current)] {
        if !has_db
            && (dir.join(format!("{name}-wal")).try_exists()? || dir.join(format!("{name}-journal")).try_exists()?)
            && !dir.join(name).try_exists()?
        {
            return Err(Error::Other(format!(
                "The SQLite log for {name} is present but its database file is missing in {}. Keep these files together and recover the matching database before reopening Rookery.",
                dir.display(),
            )));
        }
    }
    if !has_current && migrated {
        return Err(Error::Other(format!(
            "The migrated database {DB_FILE} is missing in {}. Restore the current database from backup before reopening Rookery.",
            dir.display(),
        )));
    }
    if !has_legacy || migrated {
        return Ok(());
    }

    if !has_current {
        copy_legacy_database(dir, &legacy, &current).map_err(|e| Error::Other(format!(
            "Could not migrate {} ({e}). Keep the legacy database and its logs together, close any older copy of Rookery, and retry.",
            legacy.display(),
        )))?;
        #[cfg(test)]
        interrupt_legacy_migration_at(LegacyMigrationTestPhase::AfterPublication);
    }
    // Remember which path is authoritative even if the current database later
    // goes missing. The retained legacy database is only a recovery copy.
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    #[cfg(all(test, unix))]
    interrupt_legacy_migration_at(LegacyMigrationTestPhase::AfterDirectorySync);
    match std::fs::File::create_new(&marker) {
        Ok(file) => {
            file.sync_all()?;
            #[cfg(unix)]
            std::fs::File::open(dir)?.sync_all()?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

fn copy_legacy_database(dir: &Path, legacy: &Path, current: &Path) -> Result<()> {
    let stage = dir.join(format!(".{DB_FILE}-migration-{}", new_id()));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&stage)?;
    let result = (|| {
        use rusqlite::backup::{Backup, StepResult};
        use rusqlite::{Connection, OpenFlags};

        let staged = stage.join(DB_FILE);
        let source = Connection::open_with_flags(legacy, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&staged)?;
        }
        let mut destination = Connection::open(&staged)?;
        if !matches!(Backup::new(&source, &mut destination)?.step(-1)?, StepResult::Done) {
            return Err(Error::Other("The legacy database is busy.".into()));
        }
        destination.pragma_update(None, "journal_mode", "DELETE")?;
        drop(destination);
        std::fs::OpenOptions::new().write(true).open(&staged)?.sync_all()?;
        #[cfg(test)]
        interrupt_legacy_migration_at(LegacyMigrationTestPhase::BeforePublication);

        // Publish a complete file without replacing a concurrent startup's copy.
        #[cfg(any(target_os = "macos", target_os = "linux", windows))]
        let published = computer::rename_exclusive(&staged, current);
        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        let published = std::fs::hard_link(&staged, current).map_err(Error::from);
        match published {
            Ok(()) => Ok(()),
            Err(Error::Io(e)) if e.kind() == std::io::ErrorKind::AlreadyExists && current.is_file() => Ok(()),
            Err(e) => Err(e),
        }
    })();
    if let Err(e) = std::fs::remove_dir_all(&stage) {
        tracing::warn!("could not remove migration staging directory {}: {e}", stage.display());
    }
    result
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum LegacyMigrationTestPhase {
    BeforePublication,
    AfterPublication,
    AfterDirectorySync,
}

#[cfg(test)]
thread_local! {
    static PAUSE_LEGACY_MIGRATION: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INTERRUPT_LEGACY_MIGRATION: std::cell::Cell<Option<LegacyMigrationTestPhase>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn interrupt_legacy_migration_at(phase: LegacyMigrationTestPhase) {
    if INTERRUPT_LEGACY_MIGRATION.get() == Some(phase) {
        if PAUSE_LEGACY_MIGRATION.get() {
            let phase = match phase {
                LegacyMigrationTestPhase::BeforePublication => "before",
                LegacyMigrationTestPhase::AfterPublication => "after",
                LegacyMigrationTestPhase::AfterDirectorySync => "durable",
            };
            println!("ROOKERY_MIGRATION_POWER_CUT {phase}");
            loop {
                std::thread::park();
            }
        }
        std::process::exit(84);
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

    pub(crate) fn identity(name: &str) -> model::Identity {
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
    fn private_host_login_cannot_be_attached_to_another_host_or_group() {
        let (_tmp, core) = credential_store();
        let (_, source) = core.save_host_login(
            db::tests::host("Owner", None), None, None, identity("Server login"),
            Some("original"), None, None, None, false, false, true,
        ).unwrap();
        assert!(model::Identity::is_private_id(&source.id));

        let mut other = db::tests::host("Other server", None);
        other.identity_id = Some(source.id.clone());
        let direct_attach = core.db.save_host_if_current(other.clone(), false);
        let login_attach = core.save_host_login(
            other, Some(&source.id), Some(source.updated_at), source.clone(),
            None, None, None, None, false, false, false,
        );
        let mut group = db::tests::group("Other group", None);
        group.identity_id = Some(source.id);
        let group_attach = core.db.save_group(group);

        assert!(direct_attach.is_err(), "a private login cannot be bound through host_save");
        assert!(login_attach.is_err(), "a private login cannot be linked from another server");
        assert!(group_attach.is_err(), "a private login cannot become a group default");
        assert_eq!(core.db.list_hosts().unwrap().len(), 1);
        assert!(core.db.list_groups().unwrap().is_empty());
    }

    #[test]
    fn private_host_login_edit_duplicate_and_promotion_keep_credential_ownership() {
        let (_tmp, core) = credential_store();
        let (owner, source) = core.save_host_login(
            db::tests::host("Owner", None), None, None, identity("Server login"),
            Some("original"), None, None, Some("sudo"), false, false, true,
        ).unwrap();
        assert!(core.delete_identity(&source.id).is_err());
        let (owner, edited) = core.save_host_login(
            owner, Some(&source.id), Some(source.updated_at),
            model::Identity { username: "deploy".into(), ..source.clone() },
            Some("replacement"), None, None, None, false, false, false,
        ).unwrap();
        assert_eq!(edited.id, source.id);
        assert_eq!(edited.username, "deploy");
        let owner = core.db.save_host_if_current(owner, false).unwrap();

        let new_host = db::tests::host("Duplicate", None);
        assert!(core.save_host_login(
            new_host.clone(), Some(&edited.id), Some(edited.updated_at), identity("Copy"),
            None, None, None, None, true, false, false,
        ).is_err());
        let (duplicate, copy) = core.save_host_login(
            new_host, Some(&edited.id), Some(edited.updated_at), identity("Copy"),
            None, None, None, None, true, false, true,
        ).unwrap();
        assert!(model::Identity::is_private_id(&copy.id));
        assert_ne!(copy.id, edited.id);
        assert_eq!(copy.username, edited.username);
        assert_eq!(duplicate.identity_id.as_deref(), Some(copy.id.as_str()));

        let (owner, promoted) = core.save_host_login(
            owner, Some(&edited.id), Some(edited.updated_at),
            model::Identity { name: "Reusable".into(), username: "admin".into(), ..edited.clone() },
            Some("promoted password"), None, None, None, true, false, false,
        ).unwrap();
        assert!(uuid::Uuid::parse_str(&promoted.id).is_ok());
        assert_eq!(promoted.username, "admin");
        assert_eq!(owner.identity_id.as_deref(), Some(promoted.id.as_str()));
        let vault = core.vault.lock();
        for (login, password) in [(&edited, "replacement"), (&copy, "replacement"), (&promoted, "promoted password")] {
            assert_eq!(vault.get(&login.secret_id("password")).unwrap().unwrap().as_str(), password);
            assert_eq!(vault.get(&login.secret_id("sudo")).unwrap().unwrap().as_str(), "sudo");
        }
    }

    #[test]
    fn private_host_login_backup_preserves_owner_and_retained_credentials() {
        let (tmp, core) = credential_store();
        let (host, login) = core.save_host_login(
            db::tests::host("Owner", None), None, None, identity("Server login"),
            Some("original"), None, None, None, false, false, true,
        ).unwrap();
        let path = tmp.path().join("login-backup");
        core.backup.export_file(&path, Some("backup password")).unwrap();
        let (_restore_dir, restored) = credential_store();
        restored.backup.import_file(&path, Some("backup password"), model::ImportMode::Merge).unwrap();
        assert_eq!(restored.db.get_host(&host.id).unwrap().identity_id.as_deref(), Some(login.id.as_str()));
        assert_eq!(restored.vault.lock().get(&login.secret_id("password")).unwrap().unwrap().as_str(), "original");
        assert!(restored.delete_identity(&login.id).is_err());

        core.db.delete_host(&host.id).unwrap();
        core.backup.export_file(&path, Some("backup password")).unwrap();
        restored.backup.import_file(&path, Some("backup password"), model::ImportMode::Merge).unwrap();
        assert!(restored.db.get_host(&host.id).is_err());
        assert!(restored.db.get_identity(&login.id).is_ok());
        assert!(restored.vault.lock().has(&login.secret_id("password")));
        assert!(restored.save_host_login(
            db::tests::host("Copy of orphan", None), Some(&login.id), Some(login.updated_at), identity("Copy"),
            None, None, None, None, true, false, true,
        ).is_err());
        restored.delete_identity(&login.id).unwrap();
        assert!(restored.db.get_identity(&login.id).is_err());
        assert!(!restored.vault.lock().has(&login.secret_id("password")));
    }

    #[test]
    fn host_login_creates_a_fresh_identity_for_the_host() {
        let (_tmp, core) = credential_store();
        let original = core.save_identity(identity("Existing"), Some("old password"), None, None, None).unwrap();
        let mut draft = original.clone();
        draft.name = "New login".into();
        let (host, saved) = core.save_host_login(
            db::tests::host("New server", None), None, None, draft,
            Some("new password"), None, None, None, false, false, false,
        ).unwrap();
        assert_ne!(saved.id, original.id);
        assert!(uuid::Uuid::parse_str(&saved.id).is_ok());
        assert!(saved.has_password);
        assert_eq!(core.db.get_host(&host.id).unwrap().identity_id.as_deref(), Some(saved.id.as_str()));
        let vault = core.vault.lock();
        assert_eq!(vault.get(&original.secret_id("password")).unwrap().unwrap().as_str(), "old password");
        assert_eq!(vault.get(&saved.secret_id("password")).unwrap().unwrap().as_str(), "new password");
    }

    #[test]
    fn host_login_clones_all_stored_secrets_after_reopening_the_vault() {
        let (tmp, core) = credential_store();
        let mut draft = identity("Existing");
        draft.auth = model::AuthKind::KeyFile;
        draft.key_path = Some("/example/key".into());
        let original = core.save_identity(draft, Some("password"), Some("key"), Some("passphrase"), Some("sudo")).unwrap();
        let mut source_host = db::tests::host("Original server", None);
        source_host.identity_id = Some(original.id.clone());
        let source_host = core.db.save_host(source_host).unwrap();
        drop(core);

        let core = Core::init(tmp.path()).unwrap();
        core.vault.lock().unlock_master("test master password").unwrap();
        let (host, copy) = core.save_host_login(
            db::tests::host("New server", None), Some(&original.id), Some(original.updated_at),
            identity("Copy"), None, None, None, None, true, false, false,
        ).unwrap();
        assert_ne!(copy.id, original.id);
        assert_eq!(copy.name, "Copy");
        assert_eq!(copy.auth, original.auth);
        assert_eq!(copy.username, original.username);
        assert_eq!(copy.key_path, original.key_path);
        assert!(copy.has_password && copy.has_key && copy.has_passphrase && copy.has_sudo);
        assert_eq!(core.db.get_host(&source_host.id).unwrap().identity_id.as_deref(), Some(original.id.as_str()));
        assert_eq!(core.db.get_host(&host.id).unwrap().identity_id.as_deref(), Some(copy.id.as_str()));
        {
            let vault = core.vault.lock();
            for kind in ["password", "key", "passphrase", "sudo"] {
                assert_eq!(vault.get(&copy.secret_id(kind)).unwrap().unwrap().as_str(), kind);
            }
        }

        let (_, edited) = core.save_host_login(
            host, Some(&copy.id), Some(copy.updated_at), model::Identity { name: "Ignored".into(), ..copy.clone() },
            Some(""), None, None, Some("replacement"), false, false, false,
        ).unwrap();
        assert_eq!(edited.name, "Copy");
        assert!(!edited.has_password);
        assert!(edited.has_key && edited.has_passphrase && edited.has_sudo);
        drop(core);

        let reopened = Core::init(tmp.path()).unwrap();
        let mut vault = reopened.vault.lock();
        vault.unlock_master("test master password").unwrap();
        assert!(!vault.has(&copy.secret_id("password")));
        assert_eq!(vault.get(&copy.secret_id("key")).unwrap().unwrap().as_str(), "key");
        assert_eq!(vault.get(&copy.secret_id("passphrase")).unwrap().unwrap().as_str(), "passphrase");
        assert_eq!(vault.get(&original.secret_id("password")).unwrap().unwrap().as_str(), "password");
        assert_eq!(vault.get(&original.secret_id("sudo")).unwrap().unwrap().as_str(), "sudo");
        assert_eq!(vault.get(&copy.secret_id("sudo")).unwrap().unwrap().as_str(), "replacement");
    }

    #[test]
    fn host_login_links_a_saved_identity_without_updating_its_record() {
        let (_tmp, core) = credential_store();
        let source = core.save_identity(identity("Existing"), Some("original"), None, None, None).unwrap();
        let host = db::tests::host("Server", None);
        assert!(matches!(core.save_host_login(
            host.clone(), Some(&source.id), Some(source.updated_at - 1), source.clone(),
            None, None, None, None, false, false, false,
        ), Err(Error::Other(message)) if message.contains("login changed")));
        assert!(core.db.list_hosts().unwrap().is_empty());
        let (host, saved) = core.save_host_login(
            host, Some(&source.id), Some(source.updated_at), source.clone(),
            None, None, None, None, false, false, false,
        ).unwrap();
        assert_eq!(host.identity_id.as_deref(), Some(source.id.as_str()));
        assert_eq!(saved.updated_at, source.updated_at);
        assert!(saved.has_password);
    }

    #[test]
    fn host_login_updates_dedicated_metadata_and_preserves_omitted_secrets() {
        let (_tmp, core) = credential_store();
        let saved = core.save_identity(identity("Dedicated"), Some("original"), None, None, None).unwrap();
        let mut host = db::tests::host("Server", None);
        host.identity_id = Some(saved.id.clone());
        let host = core.db.save_host(host).unwrap();
        assert_eq!(core.sudo.password(&host.id).unwrap().unwrap().as_str(), "original");

        let mut draft = saved.clone();
        draft.username = "deploy".into();
        draft.auth = model::AuthKind::KeyFile;
        assert!(matches!(core.save_host_login(
            host.clone(), Some(&saved.id), Some(saved.updated_at), draft.clone(),
            None, None, None, None, false, false, false,
        ), Err(Error::Other(message)) if message.contains("private key path")));
        draft.key_path = Some("/example/first-key".into());
        let (host, updated) = core.save_host_login(
            host, Some(&saved.id), Some(saved.updated_at), draft,
            None, None, Some("test passphrase"), None, false, false, false,
        ).unwrap();
        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.name, saved.name);
        assert!(updated.updated_at > saved.updated_at);
        assert!(updated.has_password && updated.has_passphrase);
        assert!(core.sudo.password(&host.id).unwrap().is_none());

        let mut draft = updated.clone();
        draft.key_path = Some("/example/other-key".into());
        let (_, updated) = core.save_host_login(
            host, Some(&updated.id), Some(updated.updated_at), draft,
            None, None, None, None, false, false, false,
        ).unwrap();
        let current = core.db.get_identity(&updated.id).unwrap();
        assert_eq!(current.username, "deploy");
        assert_eq!(current.auth, model::AuthKind::KeyFile);
        assert_eq!(current.key_path.as_deref(), Some("/example/other-key"));
        let vault = core.vault.lock();
        assert_eq!(vault.get(&saved.secret_id("password")).unwrap().unwrap().as_str(), "original");
        assert_eq!(vault.get(&saved.secret_id("passphrase")).unwrap().unwrap().as_str(), "test passphrase");
    }

    #[test]
    fn host_login_rejects_metadata_edits_to_shared_or_unattached_logins() {
        let (_tmp, core) = credential_store();
        let source = core.save_identity(identity("Existing"), Some("original"), None, None, None).unwrap();
        let mut draft = source.clone();
        draft.username = "changed".into();
        let host = core.db.save_host(db::tests::host("Existing server", None)).unwrap();
        assert!(core.save_host_login(
            host.clone(), Some(&source.id), Some(source.updated_at), draft.clone(),
            None, None, None, None, false, true, false,
        ).is_err());
        let mut host = host;
        host.identity_id = Some(source.id.clone());
        let host = core.db.save_host(host).unwrap();
        let mut other = db::tests::host("Another server", None);
        other.identity_id = Some(source.id.clone());
        core.db.save_host(other).unwrap();

        assert!(matches!(core.save_host_login(
            host.clone(), Some(&source.id), Some(source.updated_at), draft,
            Some("replacement"), None, None, None, false, true, false,
        ), Err(Error::Other(message)) if message.contains("dedicated")));
        let current = core.db.get_identity(&source.id).unwrap();
        assert_eq!(current.username, source.username);
        assert_eq!(current.updated_at, source.updated_at);
        assert_eq!(core.db.get_host(&host.id).unwrap().updated_at, host.updated_at);
        assert_eq!(core.vault.lock().get(&source.secret_id("password")).unwrap().unwrap().as_str(), "original");
    }

    #[test]
    fn host_login_rejects_stale_edits_and_unconfirmed_shared_updates() {
        let (_tmp, core) = credential_store();
        let existing = core.save_identity(identity("Shared"), Some("original"), None, None, None).unwrap();
        let mut host = db::tests::host("Original server", None);
        host.identity_id = Some(existing.id.clone());
        let host = core.db.save_host(host).unwrap();
        let mut draft = host.clone();
        draft.name = "Changed server".into();
        let current = core.db.save_host(host.clone()).unwrap();
        assert!(current.updated_at > host.updated_at);
        let result = core.save_host_login(
            draft.clone(), Some(&existing.id), Some(existing.updated_at), identity("Ignored"),
            Some("replacement"), None, None, None, false, false, false,
        );
        assert!(matches!(result, Err(Error::Other(message)) if message.contains("server changed")));
        draft.updated_at = current.updated_at;
        let result = core.save_host_login(
            draft.clone(), Some(&existing.id), Some(existing.updated_at - 1), identity("Ignored"),
            Some("replacement"), None, None, None, false, true, false,
        );
        assert!(matches!(result, Err(Error::Other(message)) if message.contains("login changed")));

        let mut other = db::tests::host("Another server", None);
        other.identity_id = Some(existing.id.clone());
        core.db.save_host(other).unwrap();
        let result = core.save_host_login(
            draft.clone(), Some(&existing.id), Some(existing.updated_at), identity("Ignored"),
            Some("replacement"), None, None, None, false, false, false,
        );
        assert!(matches!(result, Err(Error::Other(message)) if message.contains("shared")));
        assert_eq!(core.db.get_host(&host.id).unwrap().name, "Original server");
        assert_eq!(core.vault.lock().get(&existing.secret_id("password")).unwrap().unwrap().as_str(), "original");

        let (_, saved) = core.save_host_login(
            draft, Some(&existing.id), Some(existing.updated_at), identity("Ignored"),
            Some("replacement"), None, None, None, false, true, false,
        ).unwrap();
        assert_eq!(saved.id, existing.id);
        assert_eq!(saved.name, "Shared");
        assert!(saved.updated_at > existing.updated_at);
        assert_eq!(core.vault.lock().get(&existing.secret_id("password")).unwrap().unwrap().as_str(), "replacement");
    }

    #[test]
    fn host_login_rolls_back_host_identity_and_secrets_on_failure() {
        let (tmp, core) = credential_store();
        let existing = core.save_identity(identity("Existing"), Some("original"), None, None, None).unwrap();
        let path = tmp.path().join("vault.bin");
        let before = std::fs::read(&path).unwrap();
        let mut invalid = db::tests::host("Server", Some("missing group"));
        assert!(core.save_host_login(
            invalid.clone(), None, None, identity("Login"), Some("new password"), None, None, None, false, false, false,
        ).is_err());
        invalid.group_id = None;
        invalid.address.clear();
        assert!(core.save_host_login(
            invalid, None, None, identity("Login"), Some("new password"), None, None, None, false, false, false,
        ).is_err());

        let mut host = db::tests::host("Original server", None);
        host.identity_id = Some(existing.id.clone());
        let mut draft = core.db.save_host(host).unwrap();
        draft.name = "Changed server".into();
        vault::INTERRUPT_CREDENTIAL_TEST.set(Some(vault::CredentialTestPhase::FailVaultWrite));
        assert!(core.save_host_login(
            draft.clone(), Some(&existing.id), Some(existing.updated_at), identity("Copy"),
            None, None, None, None, true, false, false,
        ).is_err());
        let conn = rusqlite::Connection::open(tmp.path().join(DB_FILE)).unwrap();
        conn.execute_batch(
            "CREATE TABLE host_login_parent(id INTEGER PRIMARY KEY);
             CREATE TABLE host_login_child(parent_id INTEGER REFERENCES host_login_parent(id) DEFERRABLE INITIALLY DEFERRED);
             CREATE TRIGGER fail_host_login AFTER UPDATE ON hosts
             BEGIN INSERT INTO host_login_child VALUES (42); END;",
        ).unwrap();
        assert!(matches!(core.save_host_login(
            draft.clone(), Some(&existing.id), Some(existing.updated_at), identity("Copy"),
            None, None, None, None, true, false, false,
        ), Err(Error::Db(_))));
        core.vault.lock().lock();
        assert!(matches!(core.save_host_login(
            draft.clone(), Some(&existing.id), Some(existing.updated_at), identity("Copy"),
            None, None, None, None, true, false, false,
        ), Err(Error::VaultLocked)));
        drop(core);
        let core = Core::init(tmp.path()).unwrap();
        assert_eq!(core.db.list_hosts().unwrap().len(), 1);
        assert_eq!(core.db.list_identities().unwrap().len(), 1);
        assert_eq!(core.db.get_host(&draft.id).unwrap().name, "Original server");
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn credential_restart_reconciles_interrupted_vault_changes() {
        use sha2::{Digest, Sha256};

        for committed in [false, true] {
            let (tmp, core) = credential_store();
            let mut login = core.save_identity(identity("Original"), Some("old password"), None, None, None).unwrap();
            let path = tmp.path().join("vault.bin");
            let journal = path.with_extension("bin.credentials");
            let before: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let previous = core.db.credential_commit().unwrap();
            let commit = new_id();
            core.vault.lock().set(&login.secret_id("password"), "new password").unwrap();
            let after_hash: [u8; 32] = Sha256::digest(std::fs::read(&path).unwrap()).into();
            std::fs::write(&journal, serde_json::to_vec(&serde_json::json!({
                "previous_commit": previous,
                "commit": commit,
                "before": before,
                "after_hash": after_hash,
            })).unwrap()).unwrap();
            if committed {
                core.db.atomic(|| {
                    login.name = "Updated".into();
                    core.db.save_identity(login.clone())?;
                    core.db.set_setting(db::CREDENTIAL_COMMIT_KEY, &commit)
                }).unwrap();
            }
            drop(core);

            let reopened = Core::init(tmp.path()).unwrap();
            assert!(!reopened.vault.lock().is_unlocked());
            assert_eq!(reopened.db.get_identity(&login.id).unwrap().name, if committed { "Updated" } else { "Original" });
            let mut vault = reopened.vault.lock();
            vault.unlock_master("test master password").unwrap();
            let saved = vault.get(&login.secret_id("password")).unwrap().unwrap();
            assert_eq!(saved.as_str(), if committed { "new password" } else { "old password" });
            assert!(!journal.exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn credential_profile_can_use_a_legacy_group_writable_cache_safely() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        std::fs::create_dir(&cache).unwrap();
        std::fs::set_permissions(&cache, std::fs::Permissions::from_mode(0o775)).unwrap();
        Core::init(tmp.path()).unwrap();
        assert_eq!(std::fs::metadata(cache).unwrap().permissions().mode() & 0o777, 0o700);
    }

    #[cfg(unix)]
    #[test]
    fn credential_profile_rejects_a_redirected_cache_without_changing_its_target() {
        use std::os::unix::fs::PermissionsExt;
        let profile = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        std::fs::set_permissions(target.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(target.path(), profile.path().join("cache")).unwrap();
        assert!(Core::init(profile.path()).is_err());
        assert_eq!(target.path().metadata().unwrap().permissions().mode() & 0o777, 0o755);
    }

    #[tokio::test]
    async fn credential_stale_readers_stop_before_connecting() {
        let (tmp, core) = credential_store();
        let login = core.save_identity(identity("Login"), Some("old"), None, None, None).unwrap();
        let mut host = db::tests::host("server", None);
        host.address = "127.0.0.1".into();
        host.port = 0;
        host.identity_id = Some(login.id.clone());
        let host = core.db.save_host(host).unwrap();
        let mut conn = core.save_db_connection(db::tests::db_conn("database"), Some("old")).unwrap();
        let stale = Core::init(tmp.path()).unwrap();
        stale.vault.lock().unlock_master("test master password").unwrap();
        conn.port = 1;
        assert!(matches!(core.sql.test(&conn, None).await, Err(Error::SecretRequired(_))));
        core.save_db_connection(conn.clone(), Some("new")).unwrap();
        core.save_identity(login, Some("new"), None, None, None).unwrap();
        assert!(stale.vault.lock().verify_master("test master password").is_err());
        let errors = [
            stale.sudo.password(&host.id).err(),
            stale.connections.acquire(&host.id).await.err(),
            stale.sql.open(sql::SqlTarget::Saved { id: conn.id }).await.err(),
        ];
        for error in errors {
            assert!(error.is_some_and(|e| e.to_string().contains("vault changed")));
        }
    }

    #[test]
    fn credential_overlapping_profile_edits_reject_stale_vault() {
        let (tmp, core) = credential_store();
        let login = core.save_identity(identity("Original"), Some("old password"), None, None, None).unwrap();
        let second = Core::init(tmp.path()).unwrap();
        second.vault.lock().unlock_master("test master password").unwrap();
        let mut updated = login.clone();
        updated.name = "Updated".into();
        core.save_identity(updated, Some("new password"), None, None, None).unwrap();
        assert!(second.save_identity(login.clone(), Some("stale password"), None, None, None).is_err());
        assert_eq!(second.db.get_identity(&login.id).unwrap().name, "Updated");
        assert!(second.vault.lock().set("backup:password", "stale").is_err());
        assert!(!second.vault.lock().has("backup:password"));
        let backup = tmp.path().join("stale.rookery");
        assert!(second.backup.export_file(&backup, Some("test backup password")).is_err());
        assert!(!backup.exists());
        let reopened = Core::init(tmp.path()).unwrap();
        let mut vault = reopened.vault.lock();
        vault.unlock_master("test master password").unwrap();
        assert_eq!(vault.get(&login.secret_id("password")).unwrap().unwrap().as_str(), "new password");
    }

    #[test]
    fn credential_backup_restart_recovers_both_commit_boundaries() {
        let tmp = tempfile::Builder::new().prefix("rookery-credential-crash-").tempdir().unwrap();
        let backup_file = tmp.path().join("replacement.rookery");
        let source = Core::init(tmp.path().join("source")).unwrap();
        source.vault.lock().create("test master password").unwrap();
        let replacement = source.save_identity(identity("Incoming"), Some("replacement fixture password"), None, None, None).unwrap();
        source.backup.export_file(&backup_file, Some("test backup password")).unwrap();

        for (phase, committed) in [("before", false), ("after", true)] {
            let target = tmp.path().join(phase);
            let core = Core::init(&target).unwrap();
            core.vault.lock().create("test master password").unwrap();
            let original = core.save_identity(identity("Existing"), Some("original fixture password"), None, None, None).unwrap();
            drop(core);

            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "tests::credential_backup_crash_child"])
                .current_dir(tmp.path())
                .env("ROOKERY_TEST_CREDENTIAL_CRASH", phase)
                .output().unwrap();
            assert_eq!(child.status.code(), Some(83), "{}", String::from_utf8_lossy(&child.stdout));
            let journal = target.join("vault.bin.credentials");
            let bytes = std::fs::read(&journal).unwrap();
            for plaintext in [b"original fixture password".as_slice(), b"replacement fixture password"] {
                assert!(!bytes.windows(plaintext.len()).any(|window| window == plaintext));
            }

            if !committed {
                let foreign = source.data_dir.join("vault.bin.credentials");
                let source_vault = source.data_dir.join("vault.bin");
                let original_bytes = std::fs::read(&source_vault).unwrap();
                std::fs::write(&foreign, &bytes).unwrap();
                let Err(error) = Core::init(&source.data_dir) else { panic!("foreign journal was accepted") };
                assert!(error.to_string().contains("does not match"));
                assert_eq!(std::fs::read(&source_vault).unwrap(), original_bytes);
                assert_eq!(std::fs::read(&foreign).unwrap(), bytes);

                let missing_db = tmp.path().join("missing-db");
                std::fs::create_dir(&missing_db).unwrap();
                std::fs::copy(target.join("vault.bin"), missing_db.join("vault.bin")).unwrap();
                std::fs::copy(&journal, missing_db.join("vault.bin.credentials")).unwrap();
                let Err(error) = Core::init(&missing_db) else { panic!("missing recovery database was accepted") };
                assert!(error.to_string().contains("matching Rookery database"));
                assert!(!missing_db.join(DB_FILE).exists());
            }

            let reopened = Core::init(&target).unwrap();
            assert!(!journal.exists());
            let (kept, discarded, expected_password) = if committed {
                (&replacement, &original, "replacement fixture password")
            } else {
                (&original, &replacement, "original fixture password")
            };
            let identities = reopened.db.list_identities().unwrap();
            assert_eq!(identities.len(), 1);
            assert_eq!(identities[0].id, kept.id);
            assert!(reopened.db.get_identity(&discarded.id).is_err());
            let mut vault = reopened.vault.lock();
            vault.unlock_master("test master password").unwrap();
            assert_eq!(vault.get(&kept.secret_id("password")).unwrap().unwrap().as_str(), expected_password);
            assert!(!vault.has(&discarded.secret_id("password")));
            assert!(reopened.db.list_synced_settings().unwrap().iter().all(|setting| setting.key != db::CREDENTIAL_COMMIT_KEY));
        }
    }

    #[test]
    fn credential_backup_crash_child() {
        let Ok(phase) = std::env::var("ROOKERY_TEST_CREDENTIAL_CRASH") else { return };
        let boundary = match phase.as_str() {
            "before" => vault::CredentialTestPhase::BeforeCommit,
            "after" => vault::CredentialTestPhase::AfterCommit,
            _ => panic!("unexpected crash boundary"),
        };
        let cwd = std::env::current_dir().unwrap();
        assert!(cwd.file_name().and_then(|name| name.to_str()).unwrap().starts_with("rookery-credential-crash-"));
        let core = Core::init(cwd.join(phase)).unwrap();
        core.vault.lock().unlock_master("test master password").unwrap();
        vault::INTERRUPT_CREDENTIAL_TEST.set(Some(boundary));
        let result = core.backup.import_file(&cwd.join("replacement.rookery"), Some("test backup password"), model::ImportMode::Replace);
        panic!("backup returned before reaching the credential interruption: {result:?}");
    }

    #[test]
    fn credential_save_failure_rolls_back_identity_metadata() {
        let (tmp, core) = credential_store();
        let mut login = core.save_identity(identity("Original"), Some("test login"), None, None, None).unwrap();
        let id = login.id.clone();
        let vault_file = tmp.path().join("vault.bin");
        let original = std::fs::read(&vault_file).unwrap();
        vault::INTERRUPT_CREDENTIAL_TEST.set(Some(vault::CredentialTestPhase::FailVaultWrite));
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
        vault::INTERRUPT_CREDENTIAL_TEST.set(Some(vault::CredentialTestPhase::FailVaultWrite));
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
        db::Db::open(old.join(LEGACY_DB_FILE)).unwrap().set_setting("migration.test", &"old data").unwrap();
        std::fs::write(old.join("vault.bin"), b"v").unwrap();

        let dir = migrate_legacy_dir(&old, &new);
        assert_eq!(dir, new);
        assert!(!old.exists());
        migrate_legacy_db(&dir).unwrap();
        let db = db::Db::open(dir.join(DB_FILE)).unwrap();
        assert_eq!(db.get_setting::<String>("migration.test").unwrap().as_deref(), Some("old data"));
        assert!(dir.join("vault.bin").exists());

        // second start: nothing to do, new folder wins
        std::fs::create_dir_all(&old).unwrap();
        assert_eq!(migrate_legacy_dir(&old, &new), new);
    }

    #[test]
    fn legacy_db_migration_recovers_committed_wal_after_interrupted_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let legacy = tmp.path().join(LEGACY_DB_FILE);
        db::Db::open(&legacy).unwrap().set_setting("migration.test", &"checkpointed").unwrap();
        let writer = rusqlite::Connection::open(&legacy).unwrap();
        writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        writer.execute(
            "UPDATE settings SET value_json = ?1 WHERE key = 'migration.test'",
            [r#""committed in WAL""#],
        ).unwrap();
        let wal = tmp.path().join("rook.db-wal");
        assert!(std::fs::metadata(&wal).unwrap().len() > 32);
        let partial = tmp.path().join(".rookery.db-migration-interrupted");
        std::fs::create_dir(&partial).unwrap();
        std::fs::write(partial.join(DB_FILE), b"incomplete copy").unwrap();

        let core = Core::init(tmp.path()).unwrap();
        assert_eq!(core.db.get_setting::<String>("migration.test").unwrap().as_deref(), Some("committed in WAL"));
        assert!(legacy.exists() && wal.exists());
        assert_eq!(std::fs::read(partial.join(DB_FILE)).unwrap(), b"incomplete copy");

        core.db.set_setting("migration.test", &"current copy").unwrap();
        drop(core);
        let core = Core::init(tmp.path()).unwrap();
        assert_eq!(core.db.get_setting::<String>("migration.test").unwrap().as_deref(), Some("current copy"));
        drop(core);
        std::fs::rename(tmp.path().join(DB_FILE), tmp.path().join("saved-current.db")).unwrap();
        assert!(Core::init(tmp.path()).is_err());
        assert!(!tmp.path().join(DB_FILE).exists());
    }

    #[test]
    fn legacy_db_migration_rejects_split_files_before_opening_current_db() {
        let tmp = tempfile::tempdir().unwrap();
        let current = tmp.path().join(DB_FILE);
        db::Db::open(&current).unwrap();
        let old_wal = tmp.path().join("rook.db-wal");
        std::fs::write(&old_wal, b"orphaned write-ahead log").unwrap();
        let current_bytes = std::fs::read(&current).unwrap();

        assert!(Core::init(tmp.path()).is_err());
        assert_eq!(std::fs::read(&current).unwrap(), current_bytes);
        assert_eq!(std::fs::read(&old_wal).unwrap(), b"orphaned write-ahead log");
    }

    #[test]
    fn legacy_db_migration_restarts_after_abrupt_exit_at_publication_boundaries() {
        for (phase, published) in [("before", false), ("after", true)] {
            let tmp = tempfile::Builder::new().prefix("rookery-migration-crash-").tempdir().unwrap();
            let legacy = tmp.path().join(LEGACY_DB_FILE);
            let current = tmp.path().join(DB_FILE);
            let marker = tmp.path().join(LEGACY_DB_MIGRATED);
            db::Db::open(&legacy).unwrap().set_setting("migration.test", &"checkpointed").unwrap();
            let writer = rusqlite::Connection::open(&legacy).unwrap();
            writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
            writer.execute(
                "UPDATE settings SET value_json = ?1 WHERE key = 'migration.test'",
                [r#""committed in WAL""#],
            ).unwrap();
            let wal = tmp.path().join("rook.db-wal");
            let legacy_bytes = std::fs::read(&legacy).unwrap();
            let wal_bytes = std::fs::read(&wal).unwrap();
            assert!(wal_bytes.len() > 32);

            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "tests::legacy_db_migration_crash_child"])
                .current_dir(tmp.path())
                .env("ROOKERY_TEST_MIGRATION_CRASH", phase)
                .output().unwrap();
            assert_eq!(child.status.code(), Some(84), "{phase}: {}", String::from_utf8_lossy(&child.stdout));
            assert_eq!(current.exists(), published);
            assert!(!marker.exists());
            let stages: Vec<_> = std::fs::read_dir(tmp.path()).unwrap().map(|entry| entry.unwrap())
                .filter(|entry| entry.file_name().to_string_lossy().starts_with(".rookery.db-migration-")).collect();
            assert_eq!(stages.len(), usize::from(!published));
            assert_eq!(std::fs::read(&legacy).unwrap(), legacy_bytes);
            assert_eq!(std::fs::read(&wal).unwrap(), wal_bytes);

            if published {
                // The published snapshot stays authoritative even if the old app
                // commits to the legacy WAL before Rookery writes its marker.
                writer.execute(
                    "UPDATE settings SET value_json = ?1 WHERE key = 'migration.test'",
                    [r#""committed after publication""#],
                ).unwrap();
            }
            let recovery_wal = std::fs::read(&wal).unwrap();
            let core = Core::init(tmp.path()).unwrap();
            assert_eq!(core.db.get_setting::<String>("migration.test").unwrap().as_deref(), Some("committed in WAL"));
            assert!(marker.is_file());
            assert_eq!(std::fs::read(&legacy).unwrap(), legacy_bytes);
            assert_eq!(std::fs::read(&wal).unwrap(), recovery_wal);
            for stage in stages {
                assert!(stage.path().join(DB_FILE).is_file());
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires a disposable QEMU guest"]
    fn legacy_db_migration_vm_fixture() {
        let mode = std::env::var("ROOKERY_MIGRATION_VM").unwrap();
        let profile = Path::new("/mnt/rookery-migration-crash-vm");
        let legacy = profile.join(LEGACY_DB_FILE);
        let wal = profile.join("rook.db-wal");
        let current = profile.join(DB_FILE);
        let marker = profile.join(LEGACY_DB_MIGRATED);
        let main_copy = profile.join("expected-main");
        let wal_copy = profile.join("expected-wal");
        if mode == "recover" {
            assert!(!marker.exists(), "power cut must precede the migration marker");
            let was_published = current.exists();
            let expected_main = std::fs::read(main_copy).unwrap();
            let expected_wal = std::fs::read(wal_copy).unwrap();
            assert_eq!(std::fs::read(&legacy).unwrap(), expected_main);
            assert_eq!(std::fs::read(&wal).unwrap(), expected_wal);

            let core = Core::init(profile).unwrap();
            assert_eq!(core.db.get_setting::<String>("migration.test").unwrap().as_deref(), Some("committed in WAL"));
            assert_eq!(std::fs::read(&legacy).unwrap(), expected_main);
            assert_eq!(std::fs::read(&wal).unwrap(), expected_wal);
            assert!(marker.is_file());
            let check = rusqlite::Connection::open(&current).unwrap();
            let integrity: String = check.query_row("PRAGMA integrity_check", [], |row| row.get(0)).unwrap();
            assert_eq!(integrity, "ok");
            println!("ROOKERY_MIGRATION_RECOVERED published={was_published}");
            return;
        }

        let boundary = match mode.as_str() {
            "before" => LegacyMigrationTestPhase::BeforePublication,
            "after" => LegacyMigrationTestPhase::AfterPublication,
            "durable" => LegacyMigrationTestPhase::AfterDirectorySync,
            _ => panic!("unexpected migration crash boundary"),
        };
        std::fs::create_dir(profile).unwrap();
        db::Db::open(&legacy).unwrap().set_setting("migration.test", &"checkpointed").unwrap();
        let writer = rusqlite::Connection::open(&legacy).unwrap();
        writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        writer.pragma_update(None, "synchronous", "FULL").unwrap();
        writer.execute(
            "UPDATE settings SET value_json = ?1 WHERE key = 'migration.test'",
            [r#""committed in WAL""#],
        ).unwrap();
        for (path, copy) in [(&legacy, main_copy), (&wal, wal_copy)] {
            std::fs::copy(path, &copy).unwrap();
            std::fs::File::open(&copy).unwrap().sync_all().unwrap();
        }
        assert!(std::fs::metadata(&wal).unwrap().len() > 32);
        std::fs::File::open(profile).unwrap().sync_all().unwrap();
        std::fs::File::open(profile.parent().unwrap()).unwrap().sync_all().unwrap();

        PAUSE_LEGACY_MIGRATION.set(true);
        INTERRUPT_LEGACY_MIGRATION.set(Some(boundary));
        let result = migrate_legacy_db(profile);
        panic!("migration returned before reaching the VM interruption: {result:?}");
    }

    #[test]
    fn legacy_db_migration_crash_child() {
        let Ok(phase) = std::env::var("ROOKERY_TEST_MIGRATION_CRASH") else { return };
        let boundary = match phase.as_str() {
            "before" => LegacyMigrationTestPhase::BeforePublication,
            "after" => LegacyMigrationTestPhase::AfterPublication,
            _ => panic!("unexpected migration crash boundary"),
        };
        let cwd = std::env::current_dir().unwrap();
        assert!(cwd.file_name().unwrap().to_string_lossy().starts_with("rookery-migration-crash-"));
        INTERRUPT_LEGACY_MIGRATION.set(Some(boundary));
        let result = migrate_legacy_db(&cwd);
        panic!("migration returned before reaching the interruption: {result:?}");
    }
}
