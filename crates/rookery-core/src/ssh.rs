//! SSH connection management (docs/01-ARCHITECTURE.md §4.1).
//!
//! - One SSH session per host; terminals, SFTP and collectors are channels on it.
//! - Consumers hold a [`Lease`]. No lease, no connection.
//! - When the last lease drops, the session closes after [`crate::SESSION_GRACE`].
//! - While leased, a watcher reconnects with exponential backoff if the link drops.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use russh::client::{self, Handle};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{kex, mac, ChannelMsg, Disconnect};
use tokio::sync::{broadcast, Notify};
use tokio::task::JoinHandle;

use crate::db::Db;
mod passwordless;
pub use passwordless::system_keys;
use crate::model::{AuthKind, Host, SessionInfo, SessionState};
use crate::vault::Vault;
use crate::{CoreEvent, Error, Result, SESSION_GRACE};

pub type SshHandle = Handle<ClientHandler>;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct SshTarget {
    pub(crate) address: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) fingerprint: String,
}

impl SshTarget {
    pub(crate) fn configured(db: &Db, host_id: &str) -> Result<Option<Self>> {
        let host = db.get_host(host_id)?;
        Connector::check_route(db, &host)?;
        let Some(known) = db.get_known_host(host_id)? else { return Ok(None) };
        let Some(identity) = db.resolve_identity_id(&host)? else { return Ok(None) };
        let username = db.get_identity(&identity)?.username;
        Ok(Some(Self { address: host.address, port: host.port, username, fingerprint: known.fingerprint }))
    }

    // A new tab can reuse a transport opened before the host was edited.
    pub(crate) fn check(&self, db: &Db, host_id: &str) -> Result<()> {
        if Self::configured(db, host_id)?.as_ref() != Some(self) {
            return Err(Error::Other("The SSH connection no longer matches the saved server. Disconnect and reconnect before using Files.".into()));
        }
        Ok(())
    }
}

#[derive(Clone)]
pub(crate) struct ConnectedSsh {
    pub(crate) handle: Arc<SshHandle>,
    pub(crate) target: SshTarget,
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const WATCH_EVERY: Duration = Duration::from_secs(2);
const BACKOFF_MAX: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------------------
// russh client handler: host-key verification
// ---------------------------------------------------------------------------

pub struct ClientHandler {
    expected: Option<String>,
    observed: Arc<Mutex<Option<(String, String)>>>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> std::result::Result<bool, Self::Error> {
        // This store pins plain host keys. It has no certificate authority policy.
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        let fp = key.fingerprint(HashAlg::Sha256).to_string();
        let kt = key.algorithm().to_string();
        *self.observed.lock() = Some((kt, fp.clone()));
        Ok(self.expected.as_deref() == Some(fp.as_str()))
    }

    async fn disconnected(
        &mut self,
        reason: client::DisconnectReason<Self::Error>,
    ) -> std::result::Result<(), Self::Error> {
        match reason {
            client::DisconnectReason::ReceivedDisconnect(info) => match info.reason_code {
                Disconnect::AuthCancelledByUser | Disconnect::IllegalUserName | Disconnect::NoMoreAuthMethodsAvailable => {
                    Err(russh::Error::NoAuthMethod)
                }
                // OpenSSH sends this instead of USERAUTH_FAILURE at MaxAuthTries.
                Disconnect::ProtocolError if info.message == "Too many authentication failures" => {
                    Err(russh::Error::NoAuthMethod)
                }
                _ => Ok(()),
            },
            client::DisconnectReason::Error(error) => Err(error),
        }
    }
}

async fn authenticate_password(handle: &mut SshHandle, user: &str, password: &str) -> Result<bool> {
    let result = handle.authenticate_password(user, password).await?;
    auth_succeeded(handle, result).await
}

async fn auth_succeeded(handle: &mut SshHandle, result: client::AuthResult) -> Result<bool> {
    if let client::AuthResult::Failure {
        remaining_methods,
        partial_success: false,
    } = &result
    {
        if remaining_methods.is_empty() && handle.is_closed() {
            // russh reports a lost reply as an empty failure. A real empty rejection
            // also ends the session, but its task exits with NoAuthMethod.
            return match handle.await {
                Err(russh::Error::NoAuthMethod) => Ok(false),
                _ => Err(Error::Ssh("SSH connection lost during authentication".into())),
            };
        }
    }
    Ok(result.success())
}

// ---------------------------------------------------------------------------
// Connector: everything needed to open a fresh session for a host
// ---------------------------------------------------------------------------

struct PendingHostKey {
    address: String,
    port: u16,
    previous: Option<String>,
    key_type: String,
    fingerprint: String,
}

#[derive(Clone)]
struct Connector {
    db: Arc<Db>,
    vault: Arc<Mutex<Vault>>,
    /// Host keys seen on a failed connect, waiting for the user to trust them.
    pending_keys: Arc<Mutex<HashMap<String, PendingHostKey>>>,
}

impl Connector {
    async fn connect(&self, host_id: &str) -> Result<(ConnectedSsh, u32)> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
        tokio::time::timeout_at(deadline, self.connect_inner(host_id, deadline)).await
            .map_err(|_| Error::Ssh("Connection or authentication timed out; check the network and retry".into()))?
    }

    fn check_route(db: &Db, host: &Host) -> Result<()> {
        if host.jump_host_id.is_some() {
            return Err(Error::Other("Jump hosts are not supported yet; this connection was not attempted directly".into()));
        }
        let mut group_id = host.group_id.clone();
        for _ in 0..32 {
            let Some(id) = group_id.take() else { break };
            let Some(group) = db.get_group(&id)? else { break };
            if group.jump_host_id.is_some() {
                return Err(Error::Other("This group requires an unsupported jump host; no direct connection was attempted".into()));
            }
            group_id = group.parent_id;
        }
        if group_id.is_some() { return Err(Error::Other("Group ancestry is cyclic or too deep; check the configured route".into())); }
        Ok(())
    }

    fn remember_key(&self, host: &Host, previous: Option<String>, key_type: String, fingerprint: String) {
        self.pending_keys.lock().insert(host.id.clone(), PendingHostKey {
            address: host.address.clone(), port: host.port, previous, key_type, fingerprint,
        });
    }

    async fn open(&self, host: &Host, known: Option<crate::model::KnownHost>) -> Result<(SshHandle, u32)> {
        let observed = Arc::new(Mutex::new(None));
        let handler = ClientHandler { expected: known.as_ref().map(|k| k.fingerprint.clone()), observed: observed.clone() };
        let mut config = client::Config::default();
        config.keepalive_interval = Some(Duration::from_secs(host.keepalive_s.max(5) as u64));
        config.keepalive_max = 3;
        config.inactivity_timeout = None;
        // Keep older server algorithms available after russh's preferred defaults.
        config.preferred.kex.to_mut().extend([
            kex::DH_G18_SHA512,
            kex::DH_G17_SHA512,
            kex::DH_G16_SHA512,
            kex::DH_G15_SHA512,
        ]);
        config.preferred.mac.to_mut().extend([mac::HMAC_SHA1_ETM, mac::HMAC_SHA1]);
        let config = Arc::new(config);

        let started = Instant::now();
        let connected =
            tokio::time::timeout(CONNECT_TIMEOUT, client::connect(config, (host.address.as_str(), host.port), handler))
                .await;

        let handle = match connected {
            Err(_) => return Err(Error::Ssh(format!("connection to {} timed out", host.address))),
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                if let Some((kt, fp)) = observed.lock().clone() {
                    match &known {
                        None => {
                            self.remember_key(host, None, kt, fp.clone());
                            return Err(Error::UnknownHostKey { host: host.name.clone(), fingerprint: fp });
                        }
                        Some(k) if k.fingerprint != fp => {
                            self.remember_key(host, Some(k.fingerprint.clone()), kt, fp.clone());
                            return Err(Error::HostKeyChanged {
                                host: host.name.clone(),
                                expected: k.fingerprint.clone(),
                                actual: fp,
                            });
                        }
                        _ => {}
                    }
                }
                return Err(e.into());
            }
        };
        let latency = started.elapsed().as_millis().min(u32::MAX as u128) as u32;

        Ok((handle, latency))
    }

    async fn connect_inner(&self, host_id: &str, deadline: tokio::time::Instant) -> Result<(ConnectedSsh, u32)> {
        // Resolve one coherent profile snapshot and release both locks before network I/O.
        let (host, ident, known, password, key_text, passphrase) = {
            let v = self.vault.lock();
            if !v.is_unlocked() { return Err(Error::VaultLocked); }
            let _profile = v.lock_current_file()?;
            let host = self.db.get_host(host_id)?;
            Self::check_route(&self.db, &host)?;
            let identity_id = self
                .db
                .resolve_identity_id(&host)?
                .ok_or_else(|| Error::SecretRequired("no login identity set for this host or its group".into()))?;
            let ident = self.db.get_identity(&identity_id)?;
            if ident.auth == AuthKind::Agent { return Err(Error::Other("SSH-agent authentication is not supported yet; choose a password or private key".into())); }

            let known = self.db.get_known_host(&host.id)?;
            let password = v.get(&ident.secret_id("password"))?;
            let key = v.get(&ident.secret_id("key"))?;
            let passphrase = v.get(&ident.secret_id("passphrase"))?;
            (host, ident, known, password, key, passphrase)
        };
        let fingerprint = known.as_ref().map(|key| key.fingerprint.clone());
        let (mut handle, latency) = self.open(&host, known).await?;
        let fingerprint = fingerprint.ok_or_else(|| Error::Ssh("The connected host key was not verified".into()))?;
        let user = ident.username.as_str();
        let ok = match ident.auth {
            AuthKind::Password => {
                let pw = password.ok_or_else(|| Error::SecretRequired(format!("password for {}", ident.name)))?;
                authenticate_password(&mut handle, user, pw.as_str()).await?
            }
            AuthKind::KeyFile => {
                let path = ident.key_path.as_deref()
                    .ok_or_else(|| Error::SecretRequired(format!("key file path for {}", ident.name)))?;
                // Local key errors need user action. Only transport failures should reconnect.
                let key = passwordless::FileKey::load(&expand_home(path), passphrase.as_ref().map(|p| p.as_str()))
                    .map_err(|error| match error {
                        Error::Ssh(reason) => Error::SecretRequired(format!("Could not load the private key. Check the key file and passphrase ({reason})")),
                        other => other,
                    })?;
                key.authenticate(&mut handle, user, deadline).await?
            }
            AuthKind::KeyInVault => {
                let text = key_text.ok_or_else(|| Error::SecretRequired(format!("private key for {}", ident.name)))?;
                let key = russh::keys::decode_secret_key(text.as_str(), passphrase.as_ref().map(|p| p.as_str()))
                    .map_err(|e| match e {
                        russh::keys::Error::KeyIsEncrypted => Error::SecretRequired(format!("key passphrase for {}", ident.name)),
                        other => Error::SecretRequired(format!("Could not decode the saved private key ({other})")),
                    })?;
                passwordless::FileKey::Local(Arc::new(key)).authenticate(&mut handle, user, deadline).await?
            }
            AuthKind::Agent => {
                return Err(Error::Other("SSH agent login arrives in a later version; use a key file or password".into()))
            }
        };
        if !ok {
            let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
            return Err(Error::AuthFailed);
        }
        let _ = self.db.touch_known_host(&host.id);
        // `handle` is only borrowed mutably during auth; from here on it is shared.
        let target = SshTarget { address: host.address, port: host.port, username: ident.username, fingerprint };
        Ok((ConnectedSsh { handle: Arc::new(handle), target }, latency))
    }
}

fn expand_home(p: &str) -> std::path::PathBuf {
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    std::path::PathBuf::from(p)
}

// ---------------------------------------------------------------------------
// Per-host entry
// ---------------------------------------------------------------------------

struct Entry {
    host_id: String,
    connector: Connector,
    events: broadcast::Sender<CoreEvent>,
    handle: tokio::sync::Mutex<Option<ConnectedSsh>>,
    leases: AtomicU32,
    search_open: Arc<tokio::sync::Mutex<()>>,
    grace: Mutex<Option<GraceTimer>>,
    info: Mutex<SessionInfo>,
    watcher: Mutex<Option<JoinHandle<()>>>,
    network_restored: Notify,
    reconnect_requires_action: AtomicBool,
}

impl Entry {
    fn set_state(&self, state: SessionState, latency: Option<u32>, error: Option<String>) {
        self.report_state(state, latency, error, None);
    }

    fn report_state(&self, state: SessionState, latency: Option<u32>, error: Option<String>, reconnect_attempt: Option<u32>) {
        let info = {
            let mut i = self.info.lock();
            i.state = state;
            i.reconnect_attempt = reconnect_attempt;
            if latency.is_some() {
                i.latency_ms = latency;
            }
            i.error = error;
            i.leases = self.leases.load(Ordering::SeqCst);
            i.clone()
        };
        let _ = self.events.send(CoreEvent::Session { info });
    }

    async fn ensure_connected(self: &Arc<Self>) -> Result<()> {
        let mut guard = self.handle.lock().await;
        if guard.as_ref().is_some_and(|connection| !connection.handle.is_closed()) {
            return Ok(());
        }
        self.set_state(SessionState::Connecting, None, None);
        match self.connector.connect(&self.host_id).await {
            Ok((h, latency)) => {
                *guard = Some(h);
                drop(guard);
                self.set_state(SessionState::Connected, Some(latency), None);
                self.start_watcher();
                Ok(())
            }
            Err(e) => {
                drop(guard);
                self.reconnect_requires_action.store(!e.is_ssh(), Ordering::SeqCst);
                self.set_state(SessionState::Error, None, Some(e.to_string()));
                Err(e)
            }
        }
    }

    /// Reconnect with backoff while there are leases and the host allows it.
    fn start_watcher(self: &Arc<Self>) {
        let mut slot = self.watcher.lock();
        if slot.as_ref().map(|h| !h.is_finished()).unwrap_or(false) {
            return;
        }
        let entry = self.clone();
        *slot = Some(tokio::spawn(async move {
            let mut backoff = Duration::from_secs(1);
            let mut attempt = 0u32;
            loop {
                let woke = tokio::select! {
                    _ = tokio::time::sleep(WATCH_EVERY) => false,
                    _ = entry.network_restored.notified() => true,
                };
                if entry.leases.load(Ordering::SeqCst) == 0 {
                    // A new lease can reuse this transport until the grace period closes it.
                    backoff = Duration::from_secs(1);
                    attempt = 0;
                    continue;
                }
                let mut guard = entry.handle.lock().await;
                if let Some(handle) = guard.as_ref().map(|c| &c.handle).filter(|h| !h.is_closed()).cloned() {
                    drop(guard);
                    if woke {
                        let _ = tokio::time::timeout(WATCH_EVERY, handle.send_keepalive(true)).await;
                    }
                    backoff = Duration::from_secs(1);
                    attempt = 0;
                    continue;
                }
                let auto = entry.connector.db.get_host(&entry.host_id).map(|h| h.auto_reconnect).unwrap_or(false);
                if !auto {
                    *guard = None;
                    entry.reconnect_requires_action.store(false, Ordering::SeqCst);
                    entry.set_state(SessionState::Error, None, Some("connection lost".into()));
                    return;
                }
                attempt = attempt.saturating_add(1);
                entry.report_state(SessionState::Reconnecting, None, Some("connection lost".into()), Some(attempt));
                drop(guard);
                if !woke {
                    tokio::select! {
                        _ = tokio::time::sleep(backoff) => {}
                        _ = entry.network_restored.notified() => {}
                    }
                }
                backoff = (backoff * 2).min(BACKOFF_MAX);
                let mut guard = entry.handle.lock().await;
                if entry.leases.load(Ordering::SeqCst) == 0
                    || guard.as_ref().is_some_and(|connection| !connection.handle.is_closed())
                {
                    attempt = 0;
                    backoff = Duration::from_secs(1);
                    continue;
                }
                match entry.connector.connect(&entry.host_id).await {
                    Ok((h, latency)) => {
                        *guard = Some(h);
                        drop(guard);
                        entry.set_state(SessionState::Connected, Some(latency), None);
                        attempt = 0;
                        backoff = Duration::from_secs(1);
                    }
                    Err(e) if !e.is_ssh() => {
                        *guard = None;
                        drop(guard);
                        entry.reconnect_requires_action.store(true, Ordering::SeqCst);
                        entry.set_state(SessionState::Error, None, Some(e.to_string()));
                        return;
                    }
                    Err(e) => {
                        drop(guard);
                        entry.report_state(SessionState::Reconnecting, None, Some(e.to_string()), Some(attempt));
                    }
                }
            }
        }));
    }

    fn schedule_close(self: &Arc<Self>, rt: &tokio::runtime::Handle) {
        let deadline = tokio::time::Instant::now() + SESSION_GRACE;
        let mut slot = self.grace.lock();
        if let Some(timer) = slot.as_mut().filter(|t| !t.task.is_finished()) {
            timer.deadline = deadline;
            return;
        }
        let weak = Arc::downgrade(self);
        let task = rt.spawn(async move {
            let mut next = deadline;
            loop {
                tokio::time::sleep_until(next).await;
                let Some(entry) = weak.upgrade() else { return };
                if let Some(extended) = entry.close_if_idle(Some(tokio::task::id())).await {
                    next = extended;
                } else {
                    return;
                }
            }
        });
        *slot = Some(GraceTimer { deadline, task });
    }

    // Serialize the last idle check with ensure_connected so a reopened tab
    // can never receive a transport that an old timer is about to close.
    async fn close_if_idle(&self, timer_id: Option<tokio::task::Id>) -> Option<tokio::time::Instant> {
        let mut handle = self.handle.lock().await;
        {
            let mut slot = self.grace.lock();
            if let Some(id) = timer_id {
                let timer = slot.as_ref().filter(|timer| timer.task.id() == id)?;
                if timer.deadline > tokio::time::Instant::now() {
                    return Some(timer.deadline);
                }
                slot.take();
            }
            if self.leases.load(Ordering::SeqCst) != 0 {
                return None;
            }
            if let Some(timer) = slot.take() {
                timer.task.abort();
            }
        }
        self.stop_watcher();
        self.disconnect(handle.take()).await;
        None
    }

    fn stop_watcher(&self) {
        if let Some(w) = self.watcher.lock().take() {
            w.abort();
        }
    }

    async fn close(&self) {
        self.stop_watcher();
        let mut handle = self.handle.lock().await;
        if let Some(timer) = self.grace.lock().take() {
            timer.task.abort();
        }
        self.disconnect(handle.take()).await;
    }

    async fn disconnect(&self, connection: Option<ConnectedSsh>) {
        if let Some(connection) = connection {
            let _ = tokio::time::timeout(Duration::from_secs(2), connection.handle.disconnect(Disconnect::ByApplication, "", "en")).await;
        }
        self.set_state(SessionState::Idle, None, None);
    }
}

struct GraceTimer {
    deadline: tokio::time::Instant,
    task: JoinHandle<()>,
}

// ---------------------------------------------------------------------------
// Lease
// ---------------------------------------------------------------------------

/// Keeps a host's session alive. Dropping the last lease starts the grace timer.
pub struct Lease {
    entry: Arc<Entry>,
    // Tab detachment can drop a lease on the synchronous desktop thread.
    runtime: tokio::runtime::Handle,
}

impl Lease {
    pub fn host_id(&self) -> &str {
        &self.entry.host_id
    }

    /// Current handle (may change after a reconnect — always fetch it per use).
    pub async fn handle(&self) -> Result<Arc<SshHandle>> {
        self.entry
            .handle
            .lock()
            .await
            .as_ref()
            .map(|connection| &connection.handle)
            .filter(|handle| !handle.is_closed())
            .cloned()
            .ok_or_else(|| Error::Ssh("not connected".into()))
    }

    /// russh queues a channel open before awaiting its confirmation. Keep an
    /// owner until the server replies, even if the caller cancels in the meantime.
    pub(crate) async fn search_stream(&self, cmd: String) -> Result<StreamReceiver> {
        // Bound abandoned opening requests to one per host. Running searches
        // release the permit immediately after setup and can stream concurrently.
        let opening = self.entry.search_open.clone().lock_owned().await;
        let handle = self.handle().await?;
        let (mut reply, result) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let _opening = opening;
            if reply.is_closed() {
                return;
            }
            let ch = match handle.channel_open_session().await {
                Ok(ch) => ch,
                Err(e) => {
                    let _ = reply.send(Err(Error::from(e)));
                    return;
                }
            };
            tokio::select! {
                biased;
                _ = reply.closed() => { let _ = ch.close().await; }
                started = request_command(&ch, &cmd, true) => {
                    let _ = reply.send(started.map(|()| stream_output(ch, None)));
                }
            }
        });
        result.await.map_err(|_| Error::Ssh("Search setup stopped.".into()))?
    }

    pub(crate) async fn file_connection(&self) -> Result<ConnectedSsh> {
        let connection = self.entry
            .handle
            .lock()
            .await
            .clone()
            .filter(|connection| !connection.handle.is_closed())
            .ok_or_else(|| Error::Ssh("not connected".into()))?;
        connection.target.check(&self.entry.connector.db, self.host_id())?;
        Ok(connection)
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let prev = self.entry.leases.fetch_sub(1, Ordering::SeqCst);
        if prev != 1 {
            return;
        }
        // Cancelling acquire() drops its lease without a connection result.
        // Keep Connecting if a different caller is still waiting for this host.
        {
            let mut info = self.entry.info.lock();
            if info.state == SessionState::Connecting && self.entry.leases.load(Ordering::SeqCst) == 0 {
                info.state = SessionState::Idle;
                info.leases = 0;
                let _ = self.entry.events.send(CoreEvent::Session { info: info.clone() });
            }
        }
        self.entry.schedule_close(&self.runtime);
    }
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

pub struct ConnectionManager {
    connector: Connector,
    events: broadcast::Sender<CoreEvent>,
    entries: Mutex<HashMap<String, Arc<Entry>>>,
}

impl ConnectionManager {
    pub fn new(db: Arc<Db>, vault: Arc<Mutex<Vault>>, events: broadcast::Sender<CoreEvent>) -> Self {
        Self {
            connector: Connector { db, vault, pending_keys: Default::default() },
            events,
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn entry(&self, host_id: &str) -> Arc<Entry> {
        self.entries
            .lock()
            .entry(host_id.to_string())
            .or_insert_with(|| {
                Arc::new(Entry {
                    host_id: host_id.to_string(),
                    connector: self.connector.clone(),
                    events: self.events.clone(),
                    handle: tokio::sync::Mutex::new(None),
                    leases: AtomicU32::new(0),
                    search_open: Default::default(),
                    grace: Mutex::new(None),
                    info: Mutex::new(SessionInfo {
                        host_id: host_id.to_string(),
                        state: SessionState::Idle,
                        reconnect_attempt: None,
                        latency_ms: None,
                        error: None,
                        leases: 0,
                    }),
                    watcher: Mutex::new(None),
                    network_restored: Notify::new(),
                    reconnect_requires_action: AtomicBool::new(false),
                })
            })
            .clone()
    }

    /// Take a lease, connecting if needed. Key setup uses separate short-lived connections for verification.
    pub async fn acquire(&self, host_id: &str) -> Result<Lease> {
        if host_id == crate::computer::ID { return Err(Error::Other("This computer uses native tools, without SSH.".into())); }
        let entry = self.entry(host_id);
        entry.leases.fetch_add(1, Ordering::SeqCst);
        let lease = Lease { entry: entry.clone(), runtime: tokio::runtime::Handle::current() };
        entry.ensure_connected().await?; // on error `lease` drops and the count is restored
        // Always report the state: reusing an already-open session emits no transition,
        // and a UI that (re)loaded meanwhile would otherwise never learn it is connected.
        let _ = self.events.send(CoreEvent::Session { info: self.info(host_id) });
        Ok(lease)
    }

    /// Wake existing watchers so they can recheck their SSH transport after a network change.
    pub fn network_restored(&self, host_ids: &[String]) {
        let entries = self.entries.lock();
        for host_id in host_ids {
            if let Some(entry) = entries.get(host_id) {
                if entry.leases.load(Ordering::SeqCst) > 0 {
                    entry.network_restored.notify_one();
                }
            }
        }
    }

    pub(crate) fn reconnect_requires_action(&self, host_id: &str) -> bool {
        self.entry(host_id).reconnect_requires_action.load(Ordering::SeqCst)
    }

    /// Read the current transport without opening a new connection.
    pub(crate) fn has_live_transport(&self, host_id: &str) -> bool {
        self.entry(host_id).handle.try_lock().is_ok_and(|handle| handle.as_ref().is_some_and(|c| !c.handle.is_closed()))
    }

    pub fn info(&self, host_id: &str) -> SessionInfo {
        let e = self.entry(host_id);
        let mut i = e.info.lock().clone();
        i.leases = e.leases.load(Ordering::SeqCst);
        i
    }

    pub fn all_info(&self) -> Vec<SessionInfo> {
        let entries: Vec<_> = self.entries.lock().values().cloned().collect();
        entries.iter().map(|e| self.info(&e.host_id)).collect()
    }

    /// Store the host key seen on the last failed connect, if it matches what the user approved.
    pub fn trust_pending_key(&self, host_id: &str, fingerprint: &str) -> Result<()> {
        let vault = self.connector.vault.lock();
        if !vault.is_unlocked() {
            return Err(Error::VaultLocked);
        }
        let stale = || Error::Other("No matching host key waiting for approval. Connect again.".into());
        let mut pending = self.connector.pending_keys.lock();
        let key = pending.get(host_id).filter(|key| key.fingerprint == fingerprint).ok_or_else(stale)?;
        let db = &self.connector.db;
        db.atomic(|| {
            let host = db.get_host(host_id)?;
            Connector::check_route(db, &host)?;
            if host.address != key.address || host.port != key.port
                || db.get_known_host(host_id)?.map(|pin| pin.fingerprint) != key.previous {
                return Err(stale());
            }
            db.trust_host_key(host_id, &key.key_type, &key.fingerprint)
        })?;
        pending.remove(host_id);
        Ok(())
    }

    pub(crate) fn clear_pending_keys(&self) {
        self.connector.pending_keys.lock().clear();
    }

    /// A session is open right now (a server tab or another user of it holds a lease).
    pub fn is_connected(&self, host_id: &str) -> bool {
        self.entries.lock().get(host_id).map(|e| e.info.lock().state == SessionState::Connected).unwrap_or(false)
    }

    /// Close a temporary session right away (Dashboard sync) instead of after the grace period,
    /// unless something else took a lease meanwhile.
    pub async fn close_if_unused(&self, host_id: &str) {
        let e = self.entries.lock().get(host_id).cloned();
        if let Some(e) = e {
            if e.leases.load(Ordering::SeqCst) == 0 {
                e.close_if_idle(None).await;
            }
        }
    }

    pub async fn close(&self, host_id: &str) {
        let e = self.entries.lock().get(host_id).cloned();
        if let Some(e) = e {
            e.close().await;
        }
    }

    pub async fn close_all(&self) {
        let all: Vec<_> = self.entries.lock().values().cloned().collect();
        for e in all {
            e.close().await;
        }
    }
}

// ---------------------------------------------------------------------------
// Streaming exec (docker events / stats / logs, tail -F)
// ---------------------------------------------------------------------------

pub enum StreamChunk {
    Data(Vec<u8>),
    Exit(Option<u32>),
}

/// What a streamed command gets on its input.
pub enum StreamInput {
    /// Sent once right after start, then EOF (no pty: `sudo -S` reads it from a pipe).
    Stdin(zeroize::Zeroizing<Vec<u8>>),
    /// Sent once when `prompt` appears in the output (pty: sending earlier would echo it).
    /// The prompt is removed from the output. A second prompt means the reply was refused:
    /// the stream reports [`PROMPT_REFUSED`] and closes instead of answering again.
    /// Only the start of the stream is watched (sudo asks before the program runs): later
    /// output is passed on untouched, so a program printing the prompt text never gets the reply.
    Prompt { prompt: &'static [u8], reply: zeroize::Zeroizing<Vec<u8>> },
}

/// Output line sent when a [`StreamInput::Prompt`] reply was refused.
pub const PROMPT_REFUSED: &str = "sudo: incorrect password attempt";

/// Run a long-lived command. Dropping the receiver closes the channel; with
/// `pty = true` the remote process gets SIGHUP, so nothing keeps running on the server.
pub async fn exec_stream(handle: &SshHandle, cmd: &str, pty: bool) -> Result<tokio::sync::mpsc::Receiver<StreamChunk>> {
    exec_stream_with(handle, cmd, pty, None).await
}

/// [`exec_stream`] with input: a password on stdin, or the reply to one prompt.
pub async fn exec_stream_with(handle: &SshHandle, cmd: &str, pty: bool, input: Option<StreamInput>) -> Result<tokio::sync::mpsc::Receiver<StreamChunk>> {
    let ch = handle.channel_open_session().await?;
    request_command(&ch, cmd, pty).await?;
    let answer = match input {
        Some(StreamInput::Stdin(bytes)) => {
            ch.data(&bytes[..]).await?;
            ch.eof().await?;
            None
        }
        Some(StreamInput::Prompt { prompt, reply }) => Some(PromptAnswer::new(prompt, reply)),
        None => None,
    };
    Ok(stream_output(ch, answer))
}

type StreamReceiver = tokio::sync::mpsc::Receiver<StreamChunk>;

async fn request_command(ch: &russh::Channel<client::Msg>, cmd: &str, pty: bool) -> Result<()> {
    if pty {
        // Wide, colourless terminal so lines don't wrap and tools don't add colours.
        ch.request_pty(false, "dumb", 1000, 50, 0, 0, &[]).await?;
    }
    ch.exec(true, cmd).await?;
    Ok(())
}

fn stream_output(mut ch: russh::Channel<client::Msg>, mut answer: Option<PromptAnswer>) -> StreamReceiver {
    let (tx, rx) = tokio::sync::mpsc::channel(256);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = tx.closed() => {
                    let _ = ch.close().await;
                    break;
                }
                msg = ch.wait() => match msg {
                    Some(ChannelMsg::Data { ref data }) | Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                        let (data, step) = match answer.as_mut() {
                            Some(a) => a.scan_at(data, std::time::Instant::now()),
                            None => (data.to_vec(), PromptStep::None),
                        };
                        if step == PromptStep::Reply {
                            if let Some(a) = answer.as_ref() {
                                if ch.data(&a.reply[..]).await.is_err() {
                                    let _ = ch.close().await;
                                    break;
                                }
                            }
                        }
                        if !data.is_empty() && tx.send(StreamChunk::Data(data)).await.is_err() {
                            let _ = ch.close().await;
                            break;
                        }
                        if step == PromptStep::Refused {
                            let _ = tx.send(StreamChunk::Data(format!("{PROMPT_REFUSED}\n").into_bytes())).await;
                            let _ = ch.close().await;
                            break;
                        }
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        if let Some(rest) = answer.as_mut().map(|a| std::mem::take(&mut a.carry)).filter(|c| !c.is_empty()) {
                            let _ = tx.send(StreamChunk::Data(rest)).await;
                        }
                        let _ = tx.send(StreamChunk::Exit(Some(exit_status))).await;
                    }
                    Some(ChannelMsg::Close) | None => break,
                    _ => {}
                },
            }
        }
    });
    rx
}

/// Output of [`exec_stream_binary`]: stdout and stderr kept apart.
pub enum BinChunk {
    Out(Vec<u8>),
    Err(Vec<u8>),
    Exit(Option<u32>),
}

/// Run a command whose stdout is binary (e.g. `docker save`). No pty, and stderr arrives as
/// [`BinChunk::Err`] instead of being mixed into the data, so nothing but the program's own
/// stdout can end up in the saved bytes. `stdin` is sent once, then EOF (a `sudo -S` password).
/// Dropping the receiver closes the channel.
pub async fn exec_stream_binary(handle: &SshHandle, cmd: &str, stdin: Option<zeroize::Zeroizing<Vec<u8>>>) -> Result<tokio::sync::mpsc::Receiver<BinChunk>> {
    let mut ch = handle.channel_open_session().await?;
    ch.exec(true, cmd).await?;
    if let Some(bytes) = stdin {
        ch.data(&bytes[..]).await?;
    }
    ch.eof().await?;
    let (tx, rx) = tokio::sync::mpsc::channel(64);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = tx.closed() => {
                    let _ = ch.close().await;
                    break;
                }
                msg = ch.wait() => match msg {
                    Some(ChannelMsg::Data { ref data }) => {
                        if tx.send(BinChunk::Out(data.to_vec())).await.is_err() {
                            let _ = ch.close().await;
                            break;
                        }
                    }
                    Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                        if tx.send(BinChunk::Err(data.to_vec())).await.is_err() {
                            let _ = ch.close().await;
                            break;
                        }
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        let _ = tx.send(BinChunk::Exit(Some(exit_status))).await;
                    }
                    Some(ChannelMsg::Close) | None => break,
                    _ => {}
                },
            }
        }
    });
    Ok(rx)
}

#[derive(Debug, PartialEq, Eq)]
enum PromptStep {
    None,
    /// Send the reply now.
    Reply,
    /// The prompt came back after the reply: stop.
    Refused,
}

/// How long after start, and how much output, a prompt is still expected (sudo's lecture
/// is ~300 bytes; a slow PAM module can take a few seconds).
const PROMPT_WINDOW: std::time::Duration = std::time::Duration::from_secs(15);
const PROMPT_WINDOW_BYTES: usize = 4096;

struct PromptAnswer {
    prompt: &'static [u8],
    started: std::time::Instant,
    /// Output passed on so far while watching.
    seen: usize,
    reply: zeroize::Zeroizing<Vec<u8>>,
    /// End of the last chunk that may be the start of a split prompt.
    carry: Vec<u8>,
    answered: bool,
    /// The newline the program prints after reading the reply.
    skip_newline: bool,
}

impl PromptAnswer {
    fn new(prompt: &'static [u8], reply: zeroize::Zeroizing<Vec<u8>>) -> Self {
        Self { prompt, started: std::time::Instant::now(), seen: 0, reply, carry: Vec::new(), answered: false, skip_newline: false }
    }

    /// Still at the start of the stream, where sudo's prompt (or its re-prompt) can appear.
    fn watching(&self, now: std::time::Instant) -> bool {
        self.seen <= PROMPT_WINDOW_BYTES && now.saturating_duration_since(self.started) <= PROMPT_WINDOW
    }

    /// Output to pass on (prompt removed) and what to do about the prompt.
    fn scan_at(&mut self, data: &[u8], now: std::time::Instant) -> (Vec<u8>, PromptStep) {
        let mut buf = std::mem::take(&mut self.carry);
        buf.extend_from_slice(data);
        if !self.watching(now) {
            // Past the start: the program's own output, passed on as is.
            return (buf, PromptStep::None);
        }
        let (out, step) = self.scan_buf(buf);
        self.seen += out.len();
        (out, step)
    }

    fn scan_buf(&mut self, mut buf: Vec<u8>) -> (Vec<u8>, PromptStep) {
        if self.skip_newline && !buf.is_empty() {
            self.skip_newline = false;
            let skip = if buf.starts_with(b"\r\n") { 2 } else if buf.starts_with(b"\n") { 1 } else { 0 };
            buf.drain(..skip);
        }
        if let Some(pos) = buf.windows(self.prompt.len()).position(|w| w == self.prompt) {
            let mut out = buf[..pos].to_vec();
            if self.answered {
                return (out, PromptStep::Refused);
            }
            self.answered = true;
            self.skip_newline = true;
            let rest = buf[pos + self.prompt.len()..].to_vec();
            let (more, step) = self.scan_buf(rest);
            out.extend(more);
            return (out, if step == PromptStep::Refused { PromptStep::Refused } else { PromptStep::Reply });
        }
        // Hold back a tail that could be the beginning of a prompt split over two chunks.
        let keep = (1..self.prompt.len().min(buf.len() + 1))
            .rev()
            .find(|&n| buf.ends_with(&self.prompt[..n]))
            .unwrap_or(0);
        self.carry = buf.split_off(buf.len() - keep);
        (buf, PromptStep::None)
    }
}

/// Splits a byte stream into lines, dropping `\r` and ANSI escape sequences.
#[derive(Default)]
pub struct LineSplitter {
    buf: Vec<u8>,
}

impl LineSplitter {
    pub fn finish(&mut self) -> Option<String> {
        if self.buf.is_empty() { None } else { Some(clean_line(&std::mem::take(&mut self.buf))) }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut out = Vec::new();
        for part in bytes.split_inclusive(|&byte| byte == b'\n') {
            if let Some(line) = part.strip_suffix(b"\n") {
                if self.buf.is_empty() {
                    out.push(clean_line(line));
                } else {
                    self.buf.extend_from_slice(line);
                    out.push(clean_line(&self.buf));
                    self.buf.clear();
                }
            } else {
                self.buf.extend_from_slice(part);
            }
        }
        // Guard against a producer that never sends a newline.
        if self.buf.len() > 256 * 1024 {
            let line: Vec<u8> = std::mem::take(&mut self.buf);
            out.push(format!("{} [line split at buffer limit]", clean_line(&line)));
        }
        out
    }
}

pub fn clean_line(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {}
            '\x1b' => {
                // CSI: ESC [ params final-byte ; OSC: ESC ] ... BEL/ST ; other: ESC + one char
                match chars.peek() {
                    Some('[') => {
                        chars.next();
                        for n in chars.by_ref() {
                            if ('@'..='~').contains(&n) {
                                break;
                            }
                        }
                    }
                    Some(']') => {
                        chars.next();
                        while let Some(n) = chars.next() {
                            if n == '\x07' {
                                break;
                            }
                            if n == '\x1b' {
                                chars.next();
                                break;
                            }
                        }
                    }
                    _ => {
                        chars.next();
                    }
                }
            }
            c => out.push(c),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// One-shot exec helper used by collectors
// ---------------------------------------------------------------------------

pub struct ExecOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit: Option<u32>,
}

pub(crate) const UNKNOWN_OUTCOME: &str =
    "Remote outcome is unknown. Check the server before retrying.";

/// For commands that change server state, partial stdout is never proof of success.
/// Keep explicit failures (including sudo refusals) distinct from a missing reply.
pub(crate) fn action_reply(result: Result<ExecOutput>) -> Result<ExecOutput> {
    match result {
        Ok(out) if out.exit.is_none() => Err(Error::Ssh(UNKNOWN_OUTCOME.into())),
        Err(e) if e.is_ssh() => Err(Error::Ssh(format!("{UNKNOWN_OUTCOME} {e}"))),
        other => other,
    }
}

pub const EXEC_OUTPUT_MAX: usize = 8 * 1024 * 1024;

fn append_output(target: &mut Vec<u8>, data: &[u8], other_len: usize) -> Result<()> {
    if data.len() > EXEC_OUTPUT_MAX.saturating_sub(target.len() + other_len) {
        return Err(Error::Ssh("command output exceeded 8 MiB; narrow the request".into()));
    }
    target.extend_from_slice(data);
    Ok(())
}

pub async fn exec(handle: &SshHandle, cmd: &str, timeout: Duration) -> Result<ExecOutput> {
    exec_bounded(handle, cmd, None, timeout, None).await
}

/// Like [`exec`], with input sent on stdin, then EOF.
pub async fn exec_with_input(handle: &SshHandle, cmd: &str, input: &[u8], timeout: Duration) -> Result<ExecOutput> {
    exec_bounded(handle, cmd, Some(input.to_vec()), timeout, None).await
}

pub async fn exec_with_input_progress(handle: &SshHandle, cmd: &str, input: &[u8], timeout: Duration, stderr: tokio::sync::mpsc::Sender<Vec<u8>>) -> Result<ExecOutput> {
    exec_bounded(handle, cmd, Some(input.to_vec()), timeout, Some(stderr)).await
}

async fn exec_bounded(handle: &SshHandle, cmd: &str, input: Option<Vec<u8>>, timeout: Duration, stderr: Option<tokio::sync::mpsc::Sender<Vec<u8>>>) -> Result<ExecOutput> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut ch = tokio::time::timeout_at(deadline, handle.channel_open_session()).await
        .map_err(|_| Error::Ssh("command timed out".into()))??;
    let command = cmd.to_string();
    let (mut tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let result = {
            let run = async {
                ch.exec(true, command).await?;
                if let Some(input) = input {
                    ch.data(input.as_slice()).await?;
                    ch.eof().await?;
                }
                let mut out = Vec::new();
                let mut err = Vec::new();
                let mut exit = None;
                while let Some(msg) = ch.wait().await {
                    match msg {
                        ChannelMsg::Data { ref data } => append_output(&mut out, data, err.len())?,
                        ChannelMsg::ExtendedData { ref data, .. } => {
                            append_output(&mut err, data, out.len())?;
                            if let Some(sender) = &stderr { let _ = sender.send(data.to_vec()).await; }
                        },
                        ChannelMsg::Failure => return Err(Error::Other("The SSH server refused the command.".into())),
                        ChannelMsg::ExitStatus { exit_status } => exit = Some(exit_status),
                        ChannelMsg::Close => break,
                        _ => {}
                    }
                }
                Ok::<_, Error>(ExecOutput {
                    stdout: String::from_utf8_lossy(&out).into_owned(),
                    stderr: String::from_utf8_lossy(&err).into_owned(),
                    exit,
                })
            };
            tokio::select! {
                result = run => Some(result),
                _ = tx.closed() => None,
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(1), ch.close()).await;
        if let Some(result) = result { let _ = tx.send(result); }
    });
    tokio::time::timeout_at(deadline, rx).await
        .map_err(|_| Error::Ssh("command timed out".into()))?
        .map_err(|_| Error::Ssh("command task stopped".into()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_approval_cannot_follow_a_changed_destination() {
        let tmp = tempfile::tempdir().unwrap();
        let core = crate::Core::init(tmp.path()).unwrap();
        core.vault.lock().create("master password").unwrap();
        let mut host = core.db.save_host(crate::db::tests::host("test", None)).unwrap();
        core.connections.connector.remember_key(&host, None, "ssh-ed25519".into(), "observed".into());
        host.port = 2222;
        core.db.save_host(host.clone()).unwrap();
        assert!(core.connections.trust_pending_key(&host.id, "observed").is_err());
        assert!(core.db.get_known_host(&host.id).unwrap().is_none());
    }

    #[tokio::test]
    async fn explicit_reauthentication_disconnect_reasons_are_denials() {
        let mut handler = ClientHandler {
            expected: None,
            observed: Default::default(),
        };
        for reason_code in [
            Disconnect::AuthCancelledByUser,
            Disconnect::IllegalUserName,
            Disconnect::NoMoreAuthMethodsAvailable,
        ] {
            let reason = client::DisconnectReason::ReceivedDisconnect(client::RemoteDisconnectInfo {
                reason_code,
                message: String::new(),
                lang_tag: "en".into(),
            });
            assert!(matches!(
                client::Handler::disconnected(&mut handler, reason).await,
                Err(russh::Error::NoAuthMethod),
            ));
        }
    }

    #[tokio::test]
    async fn unrelated_protocol_errors_and_disconnect_messages_are_not_denials() {
        let mut handler = ClientHandler {
            expected: None,
            observed: Default::default(),
        };
        for (reason_code, message) in [
            (Disconnect::ProtocolError, "unexpected message"),
            (Disconnect::ByApplication, "Too many authentication failures"),
        ] {
            let reason = client::DisconnectReason::ReceivedDisconnect(client::RemoteDisconnectInfo {
                reason_code,
                message: message.into(),
                lang_tag: String::new(),
            });
            assert!(client::Handler::disconnected(&mut handler, reason).await.is_ok());
        }
    }

    #[tokio::test]
    async fn rapid_reacquisition_keeps_only_one_grace_timer() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let metrics = tokio::runtime::Handle::current().metrics();
        let before = metrics.num_alive_tasks();
        // The missing profile exercises release after a failed acquisition without network access.
        for _ in 0..1000 {
            assert!(core.connections.acquire("unconfigured").await.is_err());
        }
        tokio::task::yield_now().await;
        let pending = metrics.num_alive_tasks().saturating_sub(before);
        println!("tasks retained after 1000 lease releases: {pending}");
        assert!(pending <= 1, "{pending} pending tasks");
        core.connections.close("unconfigured").await;
        tokio::task::yield_now().await;
        assert!(metrics.num_alive_tasks() <= before);
    }

    #[tokio::test]
    async fn synchronous_tab_detach_still_schedules_idle_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let entry = core.connections.entry("tab");
        entry.leases.store(1, Ordering::SeqCst);
        let lease = Lease { entry: entry.clone(), runtime: tokio::runtime::Handle::current() };
        std::thread::spawn(move || drop(lease)).join().unwrap();
        assert!(entry.grace.lock().is_some());
        entry.close().await;
    }

    #[tokio::test]
    async fn idle_cleanup_rechecks_ownership_after_waiting_for_the_transport() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let entry = core.connections.entry("tab");
        entry.set_state(SessionState::Connected, None, None);
        let transport = entry.handle.lock().await;
        let connections = core.connections.clone();
        let closing = tokio::spawn(async move { connections.close_if_unused("tab").await });
        tokio::task::yield_now().await;
        entry.leases.fetch_add(1, Ordering::SeqCst);
        drop(transport);
        closing.await.unwrap();
        assert_eq!(entry.info.lock().state, SessionState::Connected);
        entry.leases.fetch_sub(1, Ordering::SeqCst);
        core.connections.close_if_unused("tab").await;
        assert_eq!(entry.info.lock().state, SessionState::Idle);
    }

    #[test]
    fn output_cap_counts_stdout_and_stderr_before_allocation() {
        let mut out = vec![0; EXEC_OUTPUT_MAX - 2];
        assert!(append_output(&mut out, b"x", 1).is_ok());
        assert!(append_output(&mut out, b"x", 1).is_err());
        assert_eq!(out.len(), EXEC_OUTPUT_MAX - 1);
        assert!(append_output(&mut Vec::new(), b"x", EXEC_OUTPUT_MAX).is_err());
    }

    #[test]
    fn preserves_split_utf8_and_final_unterminated_line() {
        let mut splitter = LineSplitter::default();
        let text = "hello 🌍".as_bytes();
        assert!(splitter.push(&text[..8]).is_empty());
        assert!(splitter.push(&text[8..]).is_empty());
        assert_eq!(splitter.finish().as_deref(), Some("hello 🌍"));
        assert!(splitter.finish().is_none());
    }

    #[test]
    fn line_splitter_preserves_empty_lines_and_bounds_the_pending_tail() {
        let limit = 256 * 1024;
        let prefix = vec![b'x'; limit];
        let mut splitter = LineSplitter::default();
        assert!(splitter.push(&prefix).is_empty());
        let lines = splitter.push(b"\n\nshort\ntail");
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].as_bytes(), prefix);
        assert_eq!(lines[1..], ["", "short"]);
        assert_eq!(splitter.finish().as_deref(), Some("tail"));

        assert!(splitter.push(&prefix).is_empty());
        let lines = splitter.push(b"y");
        assert_eq!(lines.len(), 1);
        assert_eq!(&lines[0].as_bytes()[..limit], prefix);
        assert_eq!(&lines[0][limit..], "y [line split at buffer limit]");
        assert!(splitter.finish().is_none());
        assert_eq!(splitter.push(b"next\n"), ["next"]);
    }

    fn answer() -> PromptAnswer {
        PromptAnswer::new(b"[rookery-sudo]", zeroize::Zeroizing::new(b"pw\n".to_vec()))
    }

    impl PromptAnswer {
        fn scan(&mut self, data: &[u8]) -> (Vec<u8>, PromptStep) {
            self.scan_at(data, self.started)
        }
    }

    #[test]
    fn prompt_text_after_the_start_is_plain_output() {
        // Late: sudo did not ask (cached / NOPASSWD), a container prints the marker later.
        let mut a = answer();
        let late = a.started + PROMPT_WINDOW + std::time::Duration::from_secs(1);
        assert_eq!(a.scan_at(b"x [rookery-sudo] y\n", late), (b"x [rookery-sudo] y\n".to_vec(), PromptStep::None));
        // After enough output, too.
        let mut a = answer();
        let lots = vec![b'a'; PROMPT_WINDOW_BYTES + 1];
        assert_eq!(a.scan(&lots).1, PromptStep::None);
        assert_eq!(a.scan(b"[rookery-sudo]"), (b"[rookery-sudo]".to_vec(), PromptStep::None));
        // An answered stream is not closed by the marker showing up later.
        let mut a = answer();
        assert_eq!(a.scan(b"[rookery-sudo]").1, PromptStep::Reply);
        assert_eq!(a.scan_at(b"[rookery-sudo]\n", late), (b"[rookery-sudo]\n".to_vec(), PromptStep::None));
    }

    #[test]
    fn prompt_is_answered_once_and_removed_from_output() {
        let mut a = answer();
        assert_eq!(a.scan(b"[rookery-sudo]"), (Vec::new(), PromptStep::Reply));
        // sudo's newline after the (unechoed) password is dropped too.
        assert_eq!(a.scan(b"\r\n{\"a\":1}\n"), (b"{\"a\":1}\n".to_vec(), PromptStep::None));
        assert_eq!(a.scan(b"more\n"), (b"more\n".to_vec(), PromptStep::None));
    }

    #[test]
    fn prompt_split_over_chunks_is_still_found() {
        let mut a = answer();
        assert_eq!(a.scan(b"[rook"), (Vec::new(), PromptStep::None));
        assert_eq!(a.scan(b"ery-sudo]"), (Vec::new(), PromptStep::Reply));
        // A tail that only looks like the start is passed on once the next chunk shows otherwise.
        assert_eq!(a.scan(b"x ["), (b"x ".to_vec(), PromptStep::None));
        assert_eq!(a.scan(b"y]\n"), (b"[y]\n".to_vec(), PromptStep::None));
    }

    #[test]
    fn second_prompt_means_refused() {
        let mut a = answer();
        assert_eq!(a.scan(b"[rookery-sudo]").1, PromptStep::Reply);
        assert_eq!(a.scan(b"\nSorry, try again.\n[rookery-sudo]"), (b"Sorry, try again.\n".to_vec(), PromptStep::Refused));
    }

    #[test]
    fn no_prompt_passes_output_through() {
        let mut a = answer();
        assert_eq!(a.scan(b"{\"ID\":\"x\"}\n"), (b"{\"ID\":\"x\"}\n".to_vec(), PromptStep::None));
    }

    #[test]
    fn splits_lines_and_strips_escapes() {
        let mut s = LineSplitter::default();
        assert!(s.push(b"par").is_empty());
        let lines = s.push(b"tial\r\n\x1b[2J\x1b[H{\"a\":1}\r\nnext");
        assert_eq!(lines, vec!["partial".to_string(), "{\"a\":1}".to_string()]);
        assert_eq!(s.push(b"\n"), vec!["next".to_string()]);
        assert_eq!(clean_line(b"\x1b]7;file://h/var\x07ok\x1b[31m!\x1b[0m"), "ok!");
    }
}
