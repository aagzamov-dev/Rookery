//! Encrypted vault (docs/04-DATA-SYNC-SECURITY.md §2).
//!
//! - Master password → Argon2id → KEK, which wraps a random 32-byte vault key (VK).
//! - Every secret is sealed with XChaCha20-Poly1305 under VK, `aad = secret id`.
//! - The PIN never encrypts the vault file. It wraps VK into an entry stored in the
//!   OS keychain, so a copied `vault.bin` is useless without the master password.
//! - VK lives only in memory and is zeroized on lock.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::db::{Db, CREDENTIAL_COMMIT_KEY};
use crate::model::VaultStatus;
use crate::{now_ms, Error, Result};

#[derive(Deserialize, ts_rs::TS)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub enum PinCredential {
    Pin(String),
    Master(String),
}

/// Wrong PINs before a cooldown, and before the PIN is disabled.
pub const PIN_COOLDOWN_AFTER: u32 = 5;
pub const PIN_DISABLE_AFTER: u32 = 10;
pub const PIN_COOLDOWN_MS: i64 = 30_000;

const MASTER_KDF: KdfParams = KdfParams { m_kib: 64 * 1024, t: 3, p: 1 };
const PIN_KDF: KdfParams = KdfParams { m_kib: 19 * 1024, t: 2, p: 1 };

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct KdfParams {
    m_kib: u32,
    t: u32,
    p: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Sealed {
    nonce: String,
    ct: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct VaultFile {
    version: u32,
    vault_id: String,
    salt: String,
    kdf: KdfParams,
    wrapped_vk: Sealed,
    secrets: BTreeMap<String, Sealed>,
}

/// The old vault contains only sealed secrets. SQLite records which side committed.
#[derive(Serialize, Deserialize)]
struct CredentialJournal {
    previous_commit: Option<String>,
    commit: String,
    before: VaultFile,
    after_hash: [u8; 32],
}

/// Stored in the OS keychain, never on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PinEntry {
    salt: String,
    kdf: KdfParams,
    wrapped_vk: Sealed,
    len: u8,
    failures: u32,
    last_fail_ms: i64,
}

/// Where the PIN entry lives. Real builds use the OS keychain; tests use memory.
pub trait PinStore: Send + Sync {
    fn get(&self, vault_id: &str) -> Result<Option<String>>;
    fn set(&self, vault_id: &str, value: &str) -> Result<()>;
    fn delete(&self, vault_id: &str) -> Result<()>;
}

pub struct KeyringPinStore;

const KEYCHAIN_SERVICE: &str = "app.rookery";
/// Keychain service used while the app was called "Rook".
const LEGACY_KEYCHAIN_SERVICE: &str = "app.rook";

impl KeyringPinStore {
    fn entry_in(service: &str, vault_id: &str) -> Result<keyring::Entry> {
        keyring::Entry::new(service, &format!("pin:{vault_id}")).map_err(|e| Error::Keychain(e.to_string()))
    }
    fn entry(vault_id: &str) -> Result<keyring::Entry> {
        Self::entry_in(KEYCHAIN_SERVICE, vault_id)
    }
    fn read(entry: keyring::Entry) -> Result<Option<String>> {
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(Error::Keychain(e.to_string())),
        }
    }
}

impl PinStore for KeyringPinStore {
    fn get(&self, vault_id: &str) -> Result<Option<String>> {
        if let Some(v) = Self::read(Self::entry(vault_id)?)? {
            return Ok(Some(v));
        }
        // First start after the rename: move the PIN entry to the new service name.
        let legacy = Self::entry_in(LEGACY_KEYCHAIN_SERVICE, vault_id)?;
        let Some(v) = Self::read(Self::entry_in(LEGACY_KEYCHAIN_SERVICE, vault_id)?)? else { return Ok(None) };
        if self.set(vault_id, &v).is_ok() {
            let _ = legacy.delete_credential();
        }
        Ok(Some(v))
    }
    fn set(&self, vault_id: &str, value: &str) -> Result<()> {
        Self::entry(vault_id)?
            .set_password(value)
            .map_err(|e| Error::Keychain(e.to_string()))
    }
    fn delete(&self, vault_id: &str) -> Result<()> {
        // A failed migration cleanup may have left a second, older PIN.
        // Remove the fallback first so a failed clear cannot reactivate it.
        for service in [LEGACY_KEYCHAIN_SERVICE, KEYCHAIN_SERVICE] {
            match Self::entry_in(service, vault_id)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(e) => return Err(Error::Keychain(e.to_string())),
            }
        }
        Ok(())
    }
}

pub struct Vault {
    path: PathBuf,
    file: Option<VaultFile>,
    vk: Option<Zeroizing<[u8; 32]>>,
    pins: Box<dyn PinStore>,
    defer_save: bool,
    recovery_required: bool,
}

impl Vault {
    pub fn load_or_new(path: impl AsRef<Path>) -> Result<Self> {
        Self::with_pin_store(path, Box::new(KeyringPinStore))
    }

    pub fn with_pin_store(path: impl AsRef<Path>, pins: Box<dyn PinStore>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let _writer = lock_writer(&path)?;
        require_no_journal(&path)?;
        let file = read_optional(&path)?.map(|bytes| serde_json::from_slice(&bytes)).transpose()?;
        Ok(Self { path, file, vk: None, pins, defer_save: false, recovery_required: false })
    }

    pub(crate) fn load_profile(path: PathBuf, db: &Db) -> Result<Self> {
        let _writer = lock_writer(&path)?;
        let file = recover_file(&path, db)?;
        Ok(Self { path, file, vk: None, pins: Box::new(KeyringPinStore), defer_save: false, recovery_required: false })
    }

    #[cfg(target_os = "android")]
    pub fn use_android_pins(&mut self, pins: Box<dyn PinStore>) {
        self.pins = pins;
    }

    // The authenticator wraps the vault key with a per-use Keystore key.
    // Only the native adapter sees this material, never the webview.
    #[cfg(target_os = "android")]
    pub fn biometric_id(&self) -> Result<String> {
        Ok(self.vault_id()?.to_owned())
    }

    #[cfg(target_os = "android")]
    pub fn enroll_biometric(&self, master: &str) -> Result<String> {
        self.verify_master(master)?;
        Ok(B64.encode(self.vk.as_ref().ok_or(Error::VaultLocked)?.as_ref()))
    }

    #[cfg(target_os = "android")]
    pub fn unlock_biometric(&mut self, id: &str, value: &str) -> Result<()> {
        self.check_recovery()?;
        if self.vault_id()? != id { return Err(Error::Crypto); }
        let key = Zeroizing::new(B64.decode(value).map_err(|_| Error::Crypto)?);
        self.vk = Some(to_key(&key)?);
        Ok(())
    }

    pub fn is_initialised(&self) -> bool {
        self.file.is_some()
    }

    pub fn is_unlocked(&self) -> bool {
        self.vk.is_some()
    }

    pub fn status(&self) -> VaultStatus {
        let pin = self.pin_entry().ok().flatten();
        VaultStatus {
            initialised: self.is_initialised(),
            unlocked: self.is_unlocked(),
            pin_set: pin.is_some(),
            pin_disabled: pin.as_ref().map(|p| p.failures >= PIN_DISABLE_AFTER).unwrap_or(false),
            pin_length: pin.as_ref().map(|p| p.len),
            pin_attempts_left: pin.as_ref().map(|p| PIN_DISABLE_AFTER.saturating_sub(p.failures)),
        }
    }

    // ----------------------------------------------------------- master

    /// First-run: create the vault with a master password. Leaves it unlocked.
    pub fn create(&mut self, master: &str) -> Result<()> {
        if self.file.is_some() {
            return Err(Error::Other("vault already exists".into()));
        }
        if master.chars().count() < 8 {
            return Err(Error::Other("master password must be at least 8 characters".into()));
        }
        let salt = random::<16>();
        let kek = derive(master.as_bytes(), &salt, MASTER_KDF)?;
        let vk = Zeroizing::new(random::<32>());
        let file = VaultFile {
            version: 1,
            vault_id: crate::new_id(),
            salt: B64.encode(salt),
            kdf: MASTER_KDF,
            wrapped_vk: seal(&kek, vk.as_ref(), b"vk")?,
            secrets: BTreeMap::new(),
        };
        self.publish(None, &file)?;
        self.file = Some(file);
        self.vk = Some(vk);
        Ok(())
    }

    pub fn unlock_master(&mut self, master: &str) -> Result<()> {
        self.check_recovery()?;
        let file = self.file.as_ref().ok_or(Error::VaultNotInitialised)?;
        let salt = B64.decode(&file.salt).map_err(|_| Error::Crypto)?;
        let kek = derive(master.as_bytes(), &salt, file.kdf)?;
        let vk = open(&kek, &file.wrapped_vk, b"vk").map_err(|_| Error::WrongPassword)?;
        self.vk = Some(to_key(&vk)?);
        Ok(())
    }

    /// Check the master password without changing anything (for "copy credentials").
    /// The vault must already be unlocked; a wrong password gives [`Error::WrongPassword`].
    pub fn verify_master(&self, master: &str) -> Result<()> {
        if self.vk.is_none() {
            return Err(Error::VaultLocked);
        }
        let file = self.file.as_ref().ok_or(Error::VaultNotInitialised)?;
        let salt = B64.decode(&file.salt).map_err(|_| Error::Crypto)?;
        let kek = derive(master.as_bytes(), &salt, file.kdf)?;
        open(&kek, &file.wrapped_vk, b"vk").map_err(|_| Error::WrongPassword)?;
        let _profile = self.lock_current_file()?;
        Ok(())
    }

    pub fn lock(&mut self) {
        self.vk = None; // Zeroizing wipes on drop
    }

    // -------------------------------------------------------------- PIN

    pub fn set_pin(&mut self, pin: &str) -> Result<()> {
        validate_pin(pin)?;
        if self.pin_entry()?.is_some() {
            return Err(Error::Other("Use Change PIN with your current PIN or master password to replace an existing PIN.".into()));
        }
        self.write_pin(pin)
    }

    pub fn change_pin(&mut self, pin: &str, credential: &PinCredential) -> Result<()> {
        validate_pin(pin)?;
        let previous_key = self.vk.clone();
        let result = match credential {
            PinCredential::Pin(current) => self.unlock_pin(current),
            PinCredential::Master(master) => self.unlock_master(master),
        }
        .and_then(|_| self.write_pin(pin));
        if result.is_err() {
            self.vk = previous_key;
        }
        result
    }

    fn write_pin(&mut self, pin: &str) -> Result<()> {
        let vk = self.vk.as_ref().ok_or(Error::VaultLocked)?;
        let vault_id = self.vault_id()?.to_string();
        let salt = random::<16>();
        let pk = derive(pin.as_bytes(), &salt, PIN_KDF)?;
        let entry = PinEntry {
            salt: B64.encode(salt),
            kdf: PIN_KDF,
            wrapped_vk: seal(&pk, vk.as_ref(), vault_id.as_bytes())?,
            len: pin.len() as u8,
            failures: 0,
            last_fail_ms: 0,
        };
        self.pins.set(&vault_id, &serde_json::to_string(&entry)?)
    }

    pub fn clear_pin(&mut self) -> Result<()> {
        let id = self.vault_id()?.to_string();
        self.pins.delete(&id)
    }

    pub fn unlock_pin(&mut self, pin: &str) -> Result<()> {
        self.check_recovery()?;
        let vault_id = self.vault_id()?.to_string();
        let mut entry = self.pin_entry()?.ok_or(Error::PinNotSet)?;
        if entry.failures >= PIN_DISABLE_AFTER {
            return Err(Error::PinDisabled);
        }
        let now = now_ms();
        if entry.failures >= PIN_COOLDOWN_AFTER && now - entry.last_fail_ms < PIN_COOLDOWN_MS {
            let seconds = ((PIN_COOLDOWN_MS - (now - entry.last_fail_ms)) / 1000).max(1) as u32;
            return Err(Error::PinCooldown { seconds });
        }
        let salt = B64.decode(&entry.salt).map_err(|_| Error::Crypto)?;
        let pk = derive(pin.as_bytes(), &salt, entry.kdf)?;
        match open(&pk, &entry.wrapped_vk, vault_id.as_bytes()) {
            Ok(vk) => {
                let key = to_key(&vk)?;
                if entry.failures != 0 {
                    entry.failures = 0;
                    entry.last_fail_ms = 0;
                    self.pins.set(&vault_id, &serde_json::to_string(&entry)?)?;
                }
                self.vk = Some(key);
                Ok(())
            }
            Err(_) => {
                entry.failures += 1;
                entry.last_fail_ms = now;
                self.pins.set(&vault_id, &serde_json::to_string(&entry)?)?;
                if entry.failures >= PIN_DISABLE_AFTER {
                    Err(Error::PinDisabled)
                } else {
                    Err(Error::WrongPin { attempts_left: PIN_DISABLE_AFTER - entry.failures })
                }
            }
        }
    }

    // ---------------------------------------------------------- secrets

    pub fn has(&self, id: &str) -> bool {
        self.file.as_ref().map(|f| f.secrets.contains_key(id)).unwrap_or(false)
    }

    pub fn get(&self, id: &str) -> Result<Option<Zeroizing<String>>> {
        let vk = self.vk.as_ref().ok_or(Error::VaultLocked)?;
        let file = self.file.as_ref().ok_or(Error::VaultNotInitialised)?;
        let Some(sealed) = file.secrets.get(id) else { return Ok(None) };
        let plain = open(vk, sealed, id.as_bytes())?;
        let s = String::from_utf8(plain.to_vec()).map_err(|_| Error::Crypto)?;
        Ok(Some(Zeroizing::new(s)))
    }

    pub fn set(&mut self, id: &str, value: &str) -> Result<()> {
        let vk = self.vk.as_ref().ok_or(Error::VaultLocked)?;
        let sealed = seal(vk, value.as_bytes(), id.as_bytes())?;
        self.update_secrets(|secrets| {
            secrets.insert(id.to_string(), sealed);
        })
    }

    pub fn delete(&mut self, id: &str) -> Result<()> {
        if self.vk.is_none() {
            return Err(Error::VaultLocked);
        }
        let file = self.file.as_ref().ok_or(Error::VaultNotInitialised)?;
        if !file.secrets.contains_key(id) {
            return Ok(());
        }
        self.update_secrets(|secrets| {
            secrets.remove(id);
        })
    }

    /// Remove every secret whose id starts with `prefix` (e.g. `identity:<id>:`).
    pub fn delete_prefix(&mut self, prefix: &str) -> Result<()> {
        if self.vk.is_none() {
            return Err(Error::VaultLocked);
        }
        let file = self.file.as_ref().ok_or(Error::VaultNotInitialised)?;
        if !file.secrets.keys().any(|id| id.starts_with(prefix)) {
            return Ok(());
        }
        self.update_secrets(|secrets| secrets.retain(|id, _| !id.starts_with(prefix)))
    }

    fn update_secrets(&mut self, update: impl FnOnce(&mut BTreeMap<String, Sealed>)) -> Result<()> {
        let work = |vault: &mut Self| {
            let file = vault.file.as_mut().ok_or(Error::VaultNotInitialised)?;
            update(&mut file.secrets);
            Ok(())
        };
        if self.defer_save {
            // The surrounding batch owns rollback and persistence.
            work(self)
        } else {
            self.atomic(work)
        }
    }

    /// Every secret whose id starts with `prefix`, decrypted (backup export).
    pub fn secrets_with_prefix(&self, prefix: &str) -> Result<Vec<(String, Zeroizing<String>)>> {
        let file = self.file.as_ref().ok_or(Error::VaultNotInitialised)?;
        let ids: Vec<String> = file.secrets.keys().filter(|k| k.starts_with(prefix)).cloned().collect();
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(v) = self.get(&id)? {
                out.push((id, v));
            }
        }
        Ok(out)
    }

    /// Replace all secrets under `prefix` with `entries`, in one write (backup import).
    pub fn replace_prefix(&mut self, prefix: &str, entries: &[(String, Zeroizing<String>)]) -> Result<()> {
        let vk = self.vk.as_ref().ok_or(Error::VaultLocked)?;
        let mut sealed = Vec::with_capacity(entries.len());
        for (id, value) in entries {
            if id.starts_with(prefix) {
                sealed.push((id.clone(), seal(vk, value.as_bytes(), id.as_bytes())?));
            }
        }
        self.update_secrets(|secrets| {
            secrets.retain(|k, _| !k.starts_with(prefix));
            secrets.extend(sealed);
        })
    }

    pub(crate) fn update_credentials<T>(&mut self, db: &Db, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.check_recovery()?;
        if !self.is_unlocked() { return Err(Error::VaultLocked); }
        let _writer = lock_writer(&self.path)?;
        let current = recover_file(&self.path, db)?;
        check_current(self.file.as_ref(), current.as_ref())?;
        let before = self.file.clone().ok_or(Error::VaultNotInitialised)?;
        let previous_commit = db.credential_commit()?;
        let mut journal_started = false;
        self.defer_save = true;
        let result = db.atomic(|| {
            let value = work(self)?;
            let after = self.file.as_ref().ok_or(Error::VaultNotInitialised)?;
            if after != &before {
                let bytes = serde_json::to_vec_pretty(after)?;
                let commit = crate::new_id();
                let journal = CredentialJournal {
                    previous_commit,
                    commit: commit.clone(),
                    before: before.clone(),
                    after_hash: Sha256::digest(&bytes).into(),
                };
                journal_started = true;
                write_durable(&journal_path(&self.path), &serde_json::to_vec(&journal)?)?;
                #[cfg(test)]
                if INTERRUPT_CREDENTIAL_TEST.get() == Some(CredentialTestPhase::FailVaultWrite) {
                    INTERRUPT_CREDENTIAL_TEST.set(None);
                    return Err(std::io::Error::other("interrupted vault write").into());
                }
                write_durable(&self.path, &bytes)?;
                db.set_setting(CREDENTIAL_COMMIT_KEY, &commit)?;
                #[cfg(test)]
                interrupt_credential_test(CredentialTestPhase::BeforeCommit);
            }
            Ok(value)
        });
        self.defer_save = false;

        match result {
            Ok(value) => {
                if journal_started {
                    #[cfg(test)]
                    interrupt_credential_test(CredentialTestPhase::AfterCommit);
                    if let Err(error) = remove_journal(&self.path) {
                        tracing::warn!("could not remove committed credential recovery journal: {error}");
                    }
                }
                Ok(value)
            }
            Err(error) => {
                self.file = Some(before);
                if journal_started {
                    match recover_file(&self.path, db) {
                        Ok(file) => self.file = file,
                        Err(recovery) => {
                            self.recovery_required = true;
                            self.lock();
                            return Err(Error::Other(format!("{error}. Credential recovery must finish on restart: {recovery}")));
                        }
                    }
                }
                Err(error)
            }
        }
    }

    pub(crate) fn atomic<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        if !self.is_unlocked() { return Err(Error::VaultLocked); }
        let before = self.file.clone();
        self.defer_save = true;
        let result = work(self);
        self.defer_save = false;
        match result {
            Ok(value) if self.file == before => Ok(value),
            Ok(value) => match self.publish(before.as_ref(), self.file.as_ref().ok_or(Error::VaultNotInitialised)?) {
                Ok(()) => Ok(value),
                Err(error) => { self.file = before; Err(error) }
            },
            Err(error) => { self.file = before; Err(error) }
        }
    }

    pub(crate) fn lock_current_file(&self) -> Result<VaultWriter> {
        lock_current(&self.path, self.file.as_ref())
    }

    // ---------------------------------------------------------- internal

    fn vault_id(&self) -> Result<&str> {
        Ok(&self.file.as_ref().ok_or(Error::VaultNotInitialised)?.vault_id)
    }

    fn pin_entry(&self) -> Result<Option<PinEntry>> {
        let Ok(id) = self.vault_id() else { return Ok(None) };
        match self.pins.get(id)? {
            Some(s) => Ok(serde_json::from_str(&s).ok()),
            None => Ok(None),
        }
    }

    fn check_recovery(&self) -> Result<()> {
        if self.recovery_required {
            return Err(Error::Other("Restart Rookery to finish credential recovery.".into()));
        }
        Ok(())
    }

    fn publish(&self, before: Option<&VaultFile>, file: &VaultFile) -> Result<()> {
        let _writer = lock_current(&self.path, before)?;
        write_durable(&self.path, &serde_json::to_vec_pretty(file)?)
    }
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum CredentialTestPhase {
    FailVaultWrite,
    BeforeCommit,
    AfterCommit,
}

#[cfg(test)]
thread_local! {
    pub(crate) static INTERRUPT_CREDENTIAL_TEST: std::cell::Cell<Option<CredentialTestPhase>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn interrupt_credential_test(phase: CredentialTestPhase) {
    if INTERRUPT_CREDENTIAL_TEST.get() == Some(phase) {
        // Exit without rolling back SQLite or dropping the vault lock in Rust.
        std::process::exit(83);
    }
}

pub(crate) fn journal_path(path: &Path) -> PathBuf {
    path.with_extension("bin.credentials")
}

pub(crate) struct VaultWriter(File);

impl Drop for VaultWriter {
    fn drop(&mut self) {
        // A concurrently launched child may still hold a duplicate until exec.
        // Closing our descriptor alone would leave the profile locked meanwhile.
        let _ = self.0.unlock();
    }
}

fn lock_writer(path: &Path) -> Result<VaultWriter> {
    let lock = OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(path.with_extension("bin.lock"))?;
    match lock.try_lock() {
        Ok(()) => Ok(VaultWriter(lock)),
        Err(TryLockError::WouldBlock) => Err(Error::Other("Another Rookery instance is updating the vault. Try again shortly.".into())),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

fn require_no_journal(path: &Path) -> Result<()> {
    if journal_path(path).try_exists()? {
        return Err(Error::Other("Reopen Rookery to finish credential recovery.".into()));
    }
    Ok(())
}

fn lock_current(path: &Path, expected: Option<&VaultFile>) -> Result<VaultWriter> {
    let writer = lock_writer(path)?;
    require_no_journal(path)?;
    let current: Option<VaultFile> = read_optional(path)?.map(|bytes| serde_json::from_slice(&bytes)).transpose()?;
    check_current(expected, current.as_ref())?;
    Ok(writer)
}

fn check_current(expected: Option<&VaultFile>, current: Option<&VaultFile>) -> Result<()> {
    if expected != current {
        return Err(Error::Other("The vault changed in another Rookery instance. Reopen Rookery before saving changes.".into()));
    }
    Ok(())
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Called while holding the vault writer lock, after SQLite resolved its transaction.
fn recover_file(path: &Path, db: &Db) -> Result<Option<VaultFile>> {
    let bytes = read_optional(path)?;
    let current: Option<VaultFile> = bytes.as_deref().map(serde_json::from_slice).transpose()?;
    let Some(journal) = read_optional(&journal_path(path))? else { return Ok(current) };
    let journal: CredentialJournal = serde_json::from_slice(&journal)?;
    let mismatched = || Error::Other("The credential recovery journal does not match this database and vault. Keep all three files together for recovery.".into());
    let current = current.ok_or_else(mismatched)?;
    if current.vault_id != journal.before.vault_id {
        return Err(mismatched());
    }
    let commit = db.credential_commit()?;
    let is_after = bytes.is_some_and(|bytes| <[u8; 32]>::from(Sha256::digest(bytes)) == journal.after_hash);
    let recovered = if commit.as_deref() == Some(journal.commit.as_str()) && is_after {
        current
    } else if commit == journal.previous_commit && (current == journal.before || is_after) {
        if current != journal.before {
            write_durable(path, &serde_json::to_vec_pretty(&journal.before)?)?;
        }
        journal.before
    } else {
        return Err(mismatched());
    };
    remove_journal(path)?;
    Ok(Some(recovered))
}

fn remove_journal(path: &Path) -> Result<()> {
    fs::remove_file(journal_path(path))?;
    sync_parent(path)
}

fn write_durable(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    sync_parent(path)
}

fn sync_parent(_path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new(".")))?.sync_all()?;
    Ok(())
}

fn validate_pin(pin: &str) -> Result<()> {
    if !(4..=6).contains(&pin.len()) || !pin.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::Other("PIN must be 4 to 6 digits".into()));
    }
    Ok(())
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    OsRng.fill_bytes(&mut b);
    b
}

fn derive(secret: &[u8], salt: &[u8], p: KdfParams) -> Result<Zeroizing<[u8; 32]>> {
    let params = Params::new(p.m_kib, p.t, p.p, Some(32)).map_err(|_| Error::Crypto)?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    argon.hash_password_into(secret, salt, out.as_mut()).map_err(|_| Error::Crypto)?;
    Ok(out)
}

fn to_key(bytes: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    let arr: [u8; 32] = bytes.try_into().map_err(|_| Error::Crypto)?;
    Ok(Zeroizing::new(arr))
}

fn seal(key: &[u8; 32], plain: &[u8], aad: &[u8]) -> Result<Sealed> {
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    let nonce = random::<24>();
    let ct = cipher
        .encrypt(XNonce::from_slice(&nonce), Payload { msg: plain, aad })
        .map_err(|_| Error::Crypto)?;
    Ok(Sealed { nonce: B64.encode(nonce), ct: B64.encode(ct) })
}

fn open(key: &[u8; 32], s: &Sealed, aad: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    let nonce = B64.decode(&s.nonce).map_err(|_| Error::Crypto)?;
    let ct = B64.decode(&s.ct).map_err(|_| Error::Crypto)?;
    if nonce.len() != 24 {
        return Err(Error::Crypto);
    }
    let pt = cipher
        .decrypt(XNonce::from_slice(&nonce), Payload { msg: &ct, aad })
        .map_err(|_| Error::Crypto)?;
    Ok(Zeroizing::new(pt))
}

#[cfg(test)]
mod tests {
    #[test]
    fn verify_master_checks_without_changing_state() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = Vault::load_or_new(dir.path().join("v.bin")).unwrap();
        assert!(v.verify_master("whatever").is_err());
        v.create("correct horse").unwrap();
        assert!(v.verify_master("correct horse").is_ok());
        assert!(matches!(v.verify_master("wrong one"), Err(Error::WrongPassword)));
        assert!(v.is_unlocked(), "a wrong password does not lock or unlock anything");
        v.lock();
        assert!(matches!(v.verify_master("correct horse"), Err(Error::VaultLocked)));
        assert!(!v.is_unlocked());
    }

    use super::*;
    use parking_lot::Mutex;
    use std::collections::HashMap;
    use std::sync::Arc;

    #[derive(Default, Clone)]
    struct MemPins(Arc<Mutex<HashMap<String, String>>>);
    impl PinStore for MemPins {
        fn get(&self, id: &str) -> Result<Option<String>> {
            Ok(self.0.lock().get(id).cloned())
        }
        fn set(&self, id: &str, v: &str) -> Result<()> {
            self.0.lock().insert(id.into(), v.into());
            Ok(())
        }
        fn delete(&self, id: &str) -> Result<()> {
            self.0.lock().remove(id);
            Ok(())
        }
    }

    fn new_vault(dir: &tempfile::TempDir, pins: MemPins) -> Vault {
        Vault::with_pin_store(dir.path().join("vault.bin"), Box::new(pins)).unwrap()
    }

    #[test]
    fn freshness_rejects_stale_reads_and_writes_with_same_size_and_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let pins = MemPins::default();
        let mut writer = new_vault(&dir, pins.clone());
        let id = "identity:a:password";
        writer.create("test master password").unwrap();
        writer.set(id, "original").unwrap();
        let original = fs::metadata(&writer.path).unwrap();
        let modified = original.modified().unwrap();
        let mut stale = new_vault(&dir, pins.clone());
        stale.unlock_master("test master password").unwrap();

        writer.set(id, "replaced").unwrap();
        File::options()
            .write(true)
            .open(&writer.path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let replacement = fs::metadata(&writer.path).unwrap();
        assert_eq!(replacement.len(), original.len());
        assert_eq!(replacement.modified().unwrap(), modified);
        let published = fs::read(&writer.path).unwrap();

        assert!(
            matches!(stale.lock_current_file(), Err(Error::Other(message)) if message.contains("vault changed"))
        );
        assert!(
            matches!(stale.set(id, "stale"), Err(Error::Other(message)) if message.contains("vault changed"))
        );
        assert_eq!(stale.get(id).unwrap().unwrap().as_str(), "original");
        assert_eq!(fs::read(&writer.path).unwrap(), published);
        let mut reopened = new_vault(&dir, pins);
        reopened.unlock_master("test master password").unwrap();
        assert_eq!(reopened.get(id).unwrap().unwrap().as_str(), "replaced");
    }

    #[test]
    fn freshness_blocks_reads_and_writes_while_credential_journal_exists() {
        let dir = tempfile::tempdir().unwrap();
        let pins = MemPins::default();
        let mut vault = new_vault(&dir, pins.clone());
        vault.create("test master password").unwrap();
        vault.set("identity:a:password", "saved password").unwrap();
        let published = fs::read(&vault.path).unwrap();
        let journal = journal_path(&vault.path);
        let before = vault.file.clone().unwrap();
        let mut after = before.clone();
        after.secrets.remove("identity:a:password");
        let pending = serde_json::to_vec(&CredentialJournal {
            previous_commit: None,
            commit: crate::new_id(),
            before,
            after_hash: Sha256::digest(serde_json::to_vec_pretty(&after).unwrap()).into(),
        })
        .unwrap();
        fs::write(&journal, &pending).unwrap();

        assert!(
            matches!(vault.lock_current_file(), Err(Error::Other(message)) if message.contains("credential recovery"))
        );
        assert!(
            matches!(vault.set("identity:b:password", "unsaved"), Err(Error::Other(message)) if message.contains("credential recovery"))
        );
        assert!(
            matches!(Vault::with_pin_store(&vault.path, Box::new(pins)), Err(Error::Other(message)) if message.contains("credential recovery"))
        );
        assert!(!vault.has("identity:b:password"));
        assert_eq!(fs::read(&vault.path).unwrap(), published);
        assert_eq!(fs::read(&journal).unwrap(), pending);

        fs::remove_file(journal).unwrap();
        let _profile = vault.lock_current_file().unwrap();
    }

    // Run this test alone with --ignored --nocapture to measure warm-file latency.
    #[test]
    #[ignore = "reports timing for synthetic profiles; run explicitly"]
    fn benchmark_ssh_vault_freshness() {
        use std::hint::black_box;

        let key_text = "synthetic key-sized payload\n".repeat(90);
        let identity_id = |index| format!("00000000-0000-4000-8000-{index:012x}");
        for identity_count in [10, 100, 1_000] {
            let dir = tempfile::tempdir().unwrap();
            let mut vault = new_vault(&dir, MemPins::default());
            vault.create("test master password").unwrap();
            vault
                .atomic(|vault| {
                    for index in 0..identity_count {
                        let id = identity_id(index);
                        if index % 4 == 0 {
                            vault.set(&format!("identity:{id}:key"), &key_text)?;
                            vault.set(&format!("identity:{id}:passphrase"), "test passphrase")?;
                        } else {
                            vault.set(&format!("identity:{id}:password"), "test password")?;
                        }
                        if index % 3 == 0 {
                            vault.set(&format!("identity:{id}:sudo"), "test sudo password")?;
                        }
                        if index % 5 == 0 {
                            vault
                                .set(&crate::model::db_secret_id(&id), "test database password")?;
                        }
                    }
                    Ok(())
                })
                .unwrap();
            println!(
                "{identity_count} identities, {} secrets, {} bytes",
                vault.file.as_ref().unwrap().secrets.len(),
                fs::metadata(&vault.path).unwrap().len(),
            );

            let password_identity = identity_id(1);
            let read_credentials = || {
                for kind in ["password", "key", "passphrase"] {
                    let id = format!("identity:{password_identity}:{kind}");
                    black_box(vault.get(&id).unwrap());
                }
            };
            report_latency("freshness guard", || {
                drop(vault.lock_current_file().unwrap())
            });
            report_latency("password credential lookup baseline", read_credentials);
            report_latency("guard and password credential lookup", || {
                let _profile = vault.lock_current_file().unwrap();
                read_credentials();
            });
        }
    }

    fn report_latency(label: &str, operation: impl Fn()) {
        for _ in 0..10 {
            operation();
        }
        let mut samples: Vec<_> = (0..100)
            .map(|_| {
                let start = std::time::Instant::now();
                operation();
                start.elapsed()
            })
            .collect();
        samples.sort_unstable();
        let micros = |percentile: usize| samples[percentile - 1].as_secs_f64() * 1_000_000.0;
        println!(
            "  {label}: p50 {:.1} µs, p95 {:.1} µs",
            micros(50),
            micros(95)
        );
    }

    #[test]
    fn failed_set_keeps_existing_secrets() {
        failed_secret_write(|vault| vault.set("identity:a:password", "replacement"));
    }

    #[test]
    fn failed_delete_keeps_existing_secrets() {
        failed_secret_write(|vault| vault.delete("identity:a:password"));
    }

    #[test]
    fn failed_delete_prefix_keeps_existing_secrets() {
        failed_secret_write(|vault| vault.delete_prefix("identity:a:"));
    }

    fn failed_secret_write(change: impl FnOnce(&mut Vault) -> Result<()>) {
        let dir = tempfile::tempdir().unwrap();
        let mut vault = new_vault(&dir, MemPins::default());
        vault.create("test master password").unwrap();
        vault.set("identity:a:password", "test password").unwrap();
        vault.set("identity:a:sudo", "test sudo").unwrap();
        vault.set("identity:b:password", "other test password").unwrap();
        let original = std::fs::read(&vault.path).unwrap();
        let original_path = vault.path.clone();
        vault.path = dir.path().join("missing").join("vault.bin");

        assert!(change(&mut vault).is_err());
        assert_eq!(vault.get("identity:a:password").unwrap().as_deref().map(String::as_str), Some("test password"));
        assert_eq!(vault.get("identity:a:sudo").unwrap().as_deref().map(String::as_str), Some("test sudo"));
        assert_eq!(vault.get("identity:b:password").unwrap().as_deref().map(String::as_str), Some("other test password"));
        assert_eq!(std::fs::read(&original_path).unwrap(), original);
    }

    #[test]
    fn failed_batch_save_restores_in_memory_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let mut vault = new_vault(&dir, MemPins::default());
        vault.create("master password").unwrap();
        vault.set("old", "original").unwrap();
        let original_path = vault.path.clone();
        vault.path = dir.path().join("missing").join("vault.bin");
        assert!(vault.atomic(|vault| { vault.delete("old")?; vault.set("new", "changed") }).is_err());
        assert_eq!(vault.get("old").unwrap().unwrap().as_str(), "original");
        assert!(!vault.has("new"));
        vault.path = original_path;
        vault.lock();
        vault.unlock_master("master password").unwrap();
        assert_eq!(vault.get("old").unwrap().unwrap().as_str(), "original");
    }

    #[test]
    fn master_roundtrip_and_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let pins = MemPins::default();
        let mut v = new_vault(&dir, pins.clone());
        v.create("correct horse battery").unwrap();
        v.set("identity:a:password", "s3cret").unwrap();
        v.lock();
        assert!(matches!(v.get("identity:a:password"), Err(Error::VaultLocked)));

        // reload from disk
        let mut v = new_vault(&dir, pins);
        assert!(matches!(v.unlock_master("wrong password"), Err(Error::WrongPassword)));
        v.unlock_master("correct horse battery").unwrap();
        assert_eq!(v.get("identity:a:password").unwrap().unwrap().as_str(), "s3cret");
        assert!(v.has("identity:a:password"));
        assert!(!v.has("nope"));
    }

    #[test]
    fn file_on_disk_has_no_plaintext() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = new_vault(&dir, MemPins::default());
        v.create("correct horse battery").unwrap();
        v.set("x", "PLAINTEXT-MARKER").unwrap();
        let raw = std::fs::read_to_string(dir.path().join("vault.bin")).unwrap();
        assert!(!raw.contains("PLAINTEXT-MARKER"));
    }

    #[test]
    fn durable_writes_leave_foreign_temporary_files_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().join("vault.bin");
        for path in [vault.clone(), journal_path(&vault)] {
            let sentinel = dir.path().join(format!("{}.tmp", path.file_name().unwrap().to_string_lossy()));
            fs::write(&sentinel, b"unrelated").unwrap();
            write_durable(&path, b"first").unwrap();
            write_durable(&path, b"second").unwrap();
            assert_eq!(fs::read(&sentinel).unwrap(), b"unrelated");
            assert_eq!(fs::read(&path).unwrap(), b"second");
        }
    }

    #[test]
    fn writer_unlocks_even_when_a_child_still_holds_a_duplicate_descriptor() {
        let profile = tempfile::tempdir().unwrap();
        let path = profile.path().join("vault.bin");
        let writer = lock_writer(&path).unwrap();
        let _inherited = writer.0.try_clone().unwrap();
        assert!(lock_writer(&path).is_err());
        drop(writer);
        let _next = lock_writer(&path).unwrap();
    }

    #[test]
    fn pin_unlock_cooldown_and_disable() {
        let dir = tempfile::tempdir().unwrap();
        let pins = MemPins::default();
        let mut v = new_vault(&dir, pins.clone());
        v.create("correct horse battery").unwrap();
        v.set_pin("1234").unwrap();
        v.lock();

        v.unlock_pin("1234").unwrap();
        assert!(v.is_unlocked());
        v.lock();

        for i in 1..PIN_COOLDOWN_AFTER {
            match v.unlock_pin("0000") {
                Err(Error::WrongPin { attempts_left }) => assert_eq!(attempts_left, PIN_DISABLE_AFTER - i),
                other => panic!("unexpected {other:?}"),
            }
        }
        // 5th wrong → still WrongPin, then cooldown on the next try
        assert!(matches!(v.unlock_pin("0000"), Err(Error::WrongPin { .. })));
        assert!(matches!(v.unlock_pin("1234"), Err(Error::PinCooldown { .. })));

        // Simulate the cooldown passing and hit the disable limit.
        let id = v.vault_id().unwrap().to_string();
        let mut e: PinEntry = serde_json::from_str(&pins.get(&id).unwrap().unwrap()).unwrap();
        e.failures = PIN_DISABLE_AFTER - 1;
        e.last_fail_ms = 0;
        pins.set(&id, &serde_json::to_string(&e).unwrap()).unwrap();
        assert!(matches!(v.unlock_pin("0000"), Err(Error::PinDisabled)));
        assert!(matches!(v.unlock_pin("1234"), Err(Error::PinDisabled)));
        assert!(v.status().pin_disabled);

        // Master password still works; setting the PIN again re-enables it.
        v.unlock_master("correct horse battery").unwrap();
        v.change_pin("4321", &PinCredential::Master("correct horse battery".into())).unwrap();
        v.lock();
        v.unlock_pin("4321").unwrap();
    }

    #[test]
    fn pin_validation() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = new_vault(&dir, MemPins::default());
        v.create("correct horse battery").unwrap();
        assert!(v.set_pin("12").is_err());
        assert!(v.set_pin("12a4").is_err());
        assert!(v.set_pin("1234567").is_err());
        assert!(v.set_pin("123456").is_ok());
    }

    #[test]
    fn pin_change_requires_verification_and_preserves_saved_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = new_vault(&dir, MemPins::default());
        v.create("correct horse battery").unwrap();
        v.set("identity:a:password", "secret").unwrap();
        v.set_pin("1234").unwrap();
        let original = std::fs::read(&v.path).unwrap();
        assert!(v.set_pin("4321").is_err());
        assert!(matches!(v.change_pin("4321", &PinCredential::Pin("0000".into())), Err(Error::WrongPin { .. })));
        assert!(v.is_unlocked());
        assert!(matches!(v.change_pin("4321", &PinCredential::Master("wrong password".into())), Err(Error::WrongPassword)));
        assert!(v.is_unlocked());
        assert_eq!(v.get("identity:a:password").unwrap().unwrap().as_str(), "secret");
        v.change_pin("43210", &PinCredential::Pin("1234".into())).unwrap();
        assert_eq!(std::fs::read(&v.path).unwrap(), original);
        v.lock();
        assert!(matches!(v.unlock_pin("1234"), Err(Error::WrongPin { .. })));
        v.unlock_pin("43210").unwrap();
        assert_eq!(v.get("identity:a:password").unwrap().unwrap().as_str(), "secret");
    }

    #[test]
    fn failed_pin_recovery_stays_locked_and_validates_new_pin_first() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = new_vault(&dir, MemPins::default());
        v.create("correct horse battery").unwrap();
        v.set_pin("1234").unwrap();
        v.lock();
        assert!(v.set_pin("4321").is_err());
        assert!(v.change_pin("12a", &PinCredential::Pin("0000".into())).is_err());
        assert_eq!(v.status().pin_attempts_left, Some(PIN_DISABLE_AFTER));
        assert!(matches!(v.change_pin("4321", &PinCredential::Pin("0000".into())), Err(Error::WrongPin { .. })));
        assert!(!v.is_unlocked());
        assert_eq!(v.status().pin_attempts_left, Some(PIN_DISABLE_AFTER - 1));
        assert!(matches!(v.change_pin("4321", &PinCredential::Master("wrong password".into())), Err(Error::WrongPassword)));
        assert!(!v.is_unlocked());
        v.unlock_pin("1234").unwrap();
        v.lock();
        v.change_pin("654321", &PinCredential::Master("correct horse battery".into())).unwrap();
        assert!(v.is_unlocked());
        v.lock();
        v.unlock_pin("654321").unwrap();
    }

    #[test]
    fn changing_pin_obeys_cooldown_and_master_recovers_disabled_pin() {
        let dir = tempfile::tempdir().unwrap();
        let pins = MemPins::default();
        let mut v = new_vault(&dir, pins.clone());
        v.create("correct horse battery").unwrap();
        v.set_pin("1234").unwrap();
        for _ in 0..PIN_COOLDOWN_AFTER {
            assert!(matches!(v.change_pin("4321", &PinCredential::Pin("0000".into())), Err(Error::WrongPin { .. })));
        }
        assert!(matches!(v.change_pin("4321", &PinCredential::Pin("1234".into())), Err(Error::PinCooldown { .. })));
        let id = v.vault_id().unwrap().to_string();
        let mut entry: PinEntry = serde_json::from_str(&pins.get(&id).unwrap().unwrap()).unwrap();
        entry.failures = PIN_DISABLE_AFTER;
        pins.set(&id, &serde_json::to_string(&entry).unwrap()).unwrap();
        v.lock();
        assert!(matches!(v.change_pin("4321", &PinCredential::Pin("1234".into())), Err(Error::PinDisabled)));
        assert!(!v.is_unlocked());
        v.change_pin("4321", &PinCredential::Master("correct horse battery".into())).unwrap();
        assert!(!v.status().pin_disabled);
        assert_eq!(v.status().pin_attempts_left, Some(PIN_DISABLE_AFTER));
        v.lock();
        v.unlock_pin("4321").unwrap();
    }

    #[test]
    #[ignore = "requires a disposable native keychain"]
    fn native_keychain_pin_survives_restart_and_clears_legacy_copy() {
        assert_eq!(std::env::var("ROOKERY_TEST_NATIVE_KEYCHAIN").as_deref(), Ok("1"),
            "run with the isolated native keychain fixture");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.bin");
        let mut v = Vault::load_or_new(&path).unwrap();
        v.create("fixture master password").unwrap();
        v.set("fixture", "saved").unwrap();
        v.set_pin("1234").unwrap();
        let id = v.vault_id().unwrap().to_owned();
        let legacy = KeyringPinStore::entry_in(LEGACY_KEYCHAIN_SERVICE, &id).unwrap();
        // Simulate a completed migration whose old keychain entry could not be deleted.
        legacy.set_password(&KeyringPinStore.get(&id).unwrap().unwrap()).unwrap();
        v.change_pin("5678", &PinCredential::Pin("1234".into())).unwrap();
        drop(v);

        let mut reopened = Vault::load_or_new(&path).unwrap();
        assert!(matches!(reopened.unlock_pin("1234"), Err(Error::WrongPin { .. })));
        reopened.unlock_pin("5678").unwrap();
        assert_eq!(reopened.get("fixture").unwrap().unwrap().as_str(), "saved");
        reopened.clear_pin().unwrap();
        reopened.lock();
        assert!(matches!(reopened.unlock_pin("1234"), Err(Error::PinNotSet)));
        assert!(!reopened.is_unlocked());
    }

    #[test]
    fn pin_write_failure_keeps_existing_pin_and_lock_state() {
        struct FailingPins { pins: MemPins, fail: Arc<std::sync::atomic::AtomicBool> }
        impl PinStore for FailingPins {
            fn get(&self, id: &str) -> Result<Option<String>> { self.pins.get(id) }
            fn set(&self, id: &str, value: &str) -> Result<()> {
                if self.fail.load(std::sync::atomic::Ordering::Relaxed) { return Err(Error::Keychain("unavailable".into())); }
                self.pins.set(id, value)
            }
            fn delete(&self, id: &str) -> Result<()> { self.pins.delete(id) }
        }
        let dir = tempfile::tempdir().unwrap();
        let fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut v = Vault::with_pin_store(dir.path().join("vault.bin"), Box::new(FailingPins { pins: MemPins::default(), fail: fail.clone() })).unwrap();
        v.create("correct horse battery").unwrap();
        v.set_pin("1234").unwrap();
        v.lock();
        assert!(matches!(v.unlock_pin("9999"), Err(Error::WrongPin { .. })));
        fail.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(matches!(v.change_pin("4321", &PinCredential::Master("correct horse battery".into())), Err(Error::Keychain(_))));
        assert!(!v.is_unlocked());
        assert!(matches!(v.unlock_pin("1234"), Err(Error::Keychain(_))));
        assert!(!v.is_unlocked(), "failed keychain reset must leave the vault locked");
        assert!(matches!(v.get("fixture"), Err(Error::VaultLocked)));
        fail.store(false, std::sync::atomic::Ordering::Relaxed);
        v.unlock_pin("1234").unwrap();
    }
}
