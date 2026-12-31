use super::*;
use crate::model::{Host, SessionState};
use ring::digest::{Context, SHA256};
use std::future::Future;
use std::io::SeekFrom;
use tokio::io::{AsyncRead, AsyncSeekExt};

pub(super) const CHECKPOINT_BYTES: u64 = 8 * 1024 * 1024;
const MAX_STALLED_RETRIES: u32 = 8;
const UPLOAD_IO_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) enum UploadProgress {
    CreatingStage,
    StageNotCreated,
    Staged(Option<String>),
    StageUncertain,
    Sending(u64),
    Checkpoint(u64),
    Paused(u64, u32),
    Resuming,
    Verifying,
}

pub(crate) enum UploadStaging {
    Possible(String),
    Confirmed(String),
}

struct Staging {
    owner: u32,
    total: u64,
}

pub(crate) struct VerifiedUpload {
    staging: Staging,
    expected: [u8; 32],
    handle: Arc<crate::ssh::SshHandle>,
    modified: Option<u32>,
}

pub(super) fn stopped(cancel: &AtomicBool) -> bool {
    cancel.load(Ordering::SeqCst)
}

pub(super) async fn wait_for_cancel(cancel: &AtomicBool) {
    while !stopped(cancel) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

pub(super) async fn cancellable<T>(
    cancel: &AtomicBool,
    operation: impl Future<Output = Result<T>>,
) -> Result<T> {
    tokio::select! {
        biased;
        _ = wait_for_cancel(cancel) => Err(Error::Other("Upload cancelled".into())),
        result = operation => result,
    }
}

pub(super) async fn publish_if_running(
    cancel: &AtomicBool,
    publication: impl Future<Output = Result<()>>,
) -> Result<()> {
    if stopped(cancel) {
        return Err(Error::Other("Upload cancelled before publication".into()));
    }
    // A dispatched publication can change the destination even if the reply is lost.
    publication.await
}

async fn upload_io<T>(
    conn: &Conn,
    operation: impl Future<Output = std::io::Result<T>>,
) -> Result<T> {
    let disconnected = async {
        while !conn.handle.is_closed() {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    };
    tokio::select! {
        biased;
        _ = disconnected => Err(Error::Ssh("SSH connection lost during upload".into())),
        result = tokio::time::timeout(UPLOAD_IO_TIMEOUT, operation) => result
            .map_err(|_| Error::Ssh("SFTP write timed out".into()))?
            .map_err(sftp_err),
    }
}

async fn hash_reader(
    reader: &mut (impl AsyncRead + Unpin),
    limit: u64,
) -> std::io::Result<([u8; 32], u64)> {
    let mut digest = Context::new(&SHA256);
    let bytes = hash_into(reader, limit, &mut digest).await?;
    Ok((finish_hash(digest), bytes))
}

pub(super) fn finish_hash(digest: Context) -> [u8; 32] {
    let mut hash = [0; 32];
    hash.copy_from_slice(digest.finish().as_ref());
    hash
}

async fn hash_into(
    reader: &mut (impl AsyncRead + Unpin),
    limit: u64,
    digest: &mut Context,
) -> std::io::Result<u64> {
    let mut reader = reader.take(limit);
    let mut bytes = 0;
    let mut buffer = vec![0; CHUNK];
    loop {
        let n = reader.read(&mut buffer).await?;
        if n == 0 {
            return Ok(bytes);
        }
        digest.update(&buffer[..n]);
        bytes += n as u64;
    }
}

pub(crate) fn transport_failed(error: &Error) -> bool {
    if let Error::SshIo(io) = error {
        use std::io::ErrorKind::*;
        return matches!(
            io.kind(),
            ConnectionRefused
                | NetworkUnreachable
                | HostUnreachable
                | NetworkDown
                | ConnectionReset
                | ConnectionAborted
                | NotConnected
                | BrokenPipe
                | TimedOut
                | UnexpectedEof
        );
    }
    let Error::Ssh(message) = error else {
        return false;
    };
    let message = message.to_ascii_lowercase();
    [
        "timeout",
        "timed out",
        "no connection",
        "connection lost",
        "disconnected",
        "not connected",
        "connection closed",
        "connection reset",
        "broken pipe",
        "recverror",
        "senderror",
        "channel closed",
        "channel is closed",
        "session closed",
        "sender dropped",
        "channel send error",
        "command task stopped",
        "connection ended",
    ]
    .iter()
    .any(|reason| message.contains(reason))
}

#[derive(Clone)]
pub(crate) struct UploadDestination {
    host: Host,
    fingerprint: Option<String>,
    login: Option<(String, String)>,
}

impl UploadDestination {
    pub(crate) fn host_id(&self) -> &str {
        &self.host.id
    }

    pub(crate) fn validate(&self, db: &crate::db::Db) -> Result<()> {
        if self.matches(db) {
            Ok(())
        } else {
            Err(Error::Other(
                "The server settings changed during upload.".into(),
            ))
        }
    }

    pub(crate) fn capture(db: &crate::db::Db, host_id: &str) -> Result<Self> {
        let host = db.get_host(host_id)?;
        let fingerprint = db.get_known_host(host_id)?.map(|known| known.fingerprint);
        let login = db
            .resolve_identity_id(&host)?
            .map(|id| db.get_identity(&id).map(|identity| (id, identity.username)))
            .transpose()?;
        Ok(Self {
            host,
            fingerprint,
            login,
        })
    }

    pub(crate) fn matches(&self, db: &crate::db::Db) -> bool {
        Self::capture(db, &self.host.id).is_ok_and(|current| {
            self.host.address == current.host.address
                && self.host.port == current.host.port
                && self.host.group_id == current.host.group_id
                && self.host.jump_host_id == current.host.jump_host_id
                && self.host.env_label == current.host.env_label
                && self.fingerprint == current.fingerprint
                && self.login == current.login
        })
    }
}

async fn staging_attrs(c: &Conn, path: &str) -> Result<Option<FileAttributes>> {
    match c.s.symlink_metadata(path).await {
        Ok(attrs) => Ok(Some(attrs)),
        Err(russh_sftp::client::error::Error::Status(status))
            if status.status_code == StatusCode::NoSuchFile =>
        {
            Ok(None)
        }
        Err(err) => Err(sftp_err(err)),
    }
}

fn staging_size(attrs: &FileAttributes, staging: &Staging) -> Result<u64> {
    staging_size_with_mode(attrs, staging, None)
}

fn staging_size_with_mode(attrs: &FileAttributes, staging: &Staging, copied_mode: Option<u32>) -> Result<u64> {
    if !attrs.file_type().is_file()
        || attrs.uid != Some(staging.owner)
        || attrs.permissions.is_none_or(|mode| {
            mode & 0o077 != 0 && Some(mode & 0o7777) != copied_mode
        })
    {
        return Err(Error::Other(
            "The partial upload is not the original private staging file. Start the upload again."
                .into(),
        ));
    }
    attrs
        .size
        .filter(|len| *len <= staging.total)
        .ok_or_else(|| {
            Error::Other(
                "The partial upload has an unexpected size. Start the upload again.".into(),
            )
        })
}

async fn require_staging(c: &Conn, path: &str, staging: &Staging) -> Result<(u64, Option<u32>)> {
    let attrs = staging_attrs(c, path).await?.ok_or_else(|| {
        Error::Other("The partial upload is missing. Start the upload again.".into())
    })?;
    Ok((staging_size(&attrs, staging)?, attrs.mtime))
}

async fn validate_verified_upload(
    c: &Conn,
    path: &str,
    uploaded: &VerifiedUpload,
    rehash: bool,
) -> Result<()> {
    let (size, modified) = require_staging(c, path, &uploaded.staging).await?;
    if size != uploaded.staging.total
        || modified != uploaded.modified
        || (rehash && !remote_matches(c, path, uploaded.expected, size).await?)
    {
        return Err(Error::Other(
            "The verified upload changed before use. Start the upload again.".into(),
        ));
    }
    Ok(())
}

// Publication may change the stage's mode and group. Its inode and content metadata must survive.
const STAGING_VERSION_FORMAT: &str = "%d:%i:%u:%h:%s|%y";

pub(super) struct PublicationStage<'a> {
    pub(super) version: &'a str,
    pub(super) access: Option<(u32, u32)>,
}

impl PublicationStage<'_> {
    pub(super) fn guard(&self, path: &str) -> String {
        let access = self.access.map(|(gid, mode)| {
            format!(" && [ \"$(stat -c '%g:%a' -- {path})\" = {gid}:{mode:o} ]")
        }).unwrap_or_default();
        format!(
            "[ -f {path} ] && [ ! -L {path} ] && [ \"$(stat -c '{STAGING_VERSION_FORMAT}' -- {path})\" = {} ]{access}",
            shell_quote(self.version)
        )
    }
}

async fn capture_staging_identity(c: &Conn, path: &str, owner: u32) -> Result<String> {
    let path = shell_quote(path);
    let command = format!(
        "[ -f {path} ] && [ ! -L {path} ] && stat -c 'ROOKERY-OWNER:%d:%i:%u:%h' -- {path}",
    );
    let out = exec(&c.handle, &command, Duration::from_secs(30)).await?;
    if out.exit.is_none() {
        return Err(Error::Ssh("The connection ended while checking staging ownership".into()));
    }
    if out.exit == Some(0) {
        if let Some(identity) = out.stdout.lines().find_map(|line| line.strip_prefix("ROOKERY-OWNER:")) {
            if identity.ends_with(&format!(":{owner}:1")) {
                return Ok(identity.into());
            }
        }
    }
    Err(Error::Other("Could not verify staging ownership".into()))
}

pub(super) async fn folder_stage_version(c: &Conn, path: &str, owner: u32, total: u64, digest: [u8; 32]) -> Result<String> {
    let staging = Staging { owner, total };
    let version = capture_staging_version(c, path, &staging).await?;
    if require_staging(c, path, &staging).await?.0 != total || !remote_matches(c, path, digest, total).await? {
        return Err(Error::Other("The folder upload staging file changed before publication".into()));
    }
    Ok(version)
}

async fn capture_staging_version(c: &Conn, path: &str, staging: &Staging) -> Result<String> {
    let path = shell_quote(path);
    let command = format!(
        "[ -f {path} ] && [ ! -L {path} ] && stat -c 'ROOKERY-STAGE:{STAGING_VERSION_FORMAT}' -- {path}",
    );
    let out = exec(&c.handle, &command, Duration::from_secs(30)).await?;
    if out.exit.is_none() {
        return Err(Error::Ssh("The connection ended while checking the staging file".into()));
    }
    let metadata = format!(":{}:1:{}", staging.owner, staging.total);
    if out.exit == Some(0) {
        if let Some(version) = out.stdout.lines().find_map(|line| line.strip_prefix("ROOKERY-STAGE:")) {
            if version.split_once('|').is_some_and(|(attrs, _)| attrs.ends_with(&metadata)) {
                return Ok(version.into());
            }
        }
    }
    Err(Error::Other("Could not verify the original upload staging file".into()))
}

async fn recheck_replacement_stage(
    c: &Conn,
    path: &str,
    original: &str,
    version: &str,
    uploaded: &VerifiedUpload,
) -> Result<(u32, u32)> {
    let attrs = staging_attrs(c, path).await?.ok_or_else(|| {
        Error::Other("The partial upload is missing. Start the upload again.".into())
    })?;
    let mode = attrs.permissions.ok_or_else(|| {
        Error::Other("The server did not report the upload staging permissions".into())
    })? & 0o7777;
    let gid = attrs.gid.ok_or_else(|| Error::Other("The server did not report the upload staging group".into()))?;
    let copied_mode = if mode & 0o7077 == 0 {
        None
    } else {
        if mode & 0o7022 != 0 || original_destination_access(original)? != (gid, mode) {
            return Err(Error::Other("The upload staging file has unsafe permissions".into()));
        }
        Some(mode)
    };
    let size = staging_size_with_mode(&attrs, &uploaded.staging, copied_mode)?;
    if size != uploaded.staging.total
        || attrs.mtime != uploaded.modified
        || capture_staging_version(c, path, &uploaded.staging).await? != version
        || !remote_matches(c, path, uploaded.expected, size).await?
    {
        return Err(Error::Other("The verified upload changed before use. Start the upload again.".into()));
    }
    Ok((gid, mode))
}

async fn published_upload_matches(c: &Conn, path: &str, original: &str, uploaded: &VerifiedUpload) -> Result<bool> {
    let size = uploaded.staging.total;
    let Some(target) = staging_attrs(c, path).await? else { return Ok(false) };
    if !target.file_type().is_file() || target.uid != Some(uploaded.staging.owner) || target.size != Some(size) {
        return Ok(false);
    }
    if original != "missing" && target.gid.zip(target.permissions.map(|mode| mode & 0o7777)) != Some(original_destination_access(original)?) {
        return Ok(false);
    }
    remote_matches(c, path, uploaded.expected, size).await
}

fn has_subsecond_destination_timestamp(version: &str) -> bool {
    version.split('|').skip(1).any(|timestamp| {
        timestamp
            .split_once('.')
            .and_then(|(_, fraction)| fraction.split_whitespace().next())
            .is_some_and(|fraction| {
                fraction.bytes().all(|digit| digit.is_ascii_digit())
                    && fraction.bytes().any(|digit| digit != b'0')
            })
    })
}

async fn staging_owner(c: &Conn) -> Result<u32> {
    let out = exec(&c.handle, "id -u", Duration::from_secs(30)).await?;
    if out.exit.is_none() {
        return Err(Error::Ssh(
            "The connection ended while checking the upload owner".into(),
        ));
    }
    if out.exit == Some(0) {
        if let Ok(owner) = out.stdout.trim().parse() {
            return Ok(owner);
        }
    }
    Err(Error::Other(
        "Could not verify the staging file owner.".into(),
    ))
}

async fn remote_matches(c: &Conn, path: &str, digest: [u8; 32], size: u64) -> Result<bool> {
    let command = format!(
        "command -v sha256sum >/dev/null 2>&1 || exit 127; digest=$(sha256sum < {}) && printf 'ROOKERY-SHA256:%s\n' \"$digest\"",
        shell_quote(path),
    );
    let deadline = Duration::from_secs(300 + size / (1024 * 1024));
    let out = exec(&c.handle, &command, deadline).await?;
    match out.exit {
        Some(0) => {
            let expected: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
            if let Some(found) = out.stdout.lines().find_map(|line| {
                line.strip_prefix("ROOKERY-SHA256:")?
                    .split_whitespace()
                    .next()
            }) {
                if found.len() == 64 && found.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                    return Ok(found.eq_ignore_ascii_case(&expected));
                }
            }
            return Err(Error::Other(
                "The server did not return a valid upload checksum.".into(),
            ));
        }
        None => {
            return Err(Error::Ssh(
                "The connection ended while verifying the upload".into(),
            ))
        }
        Some(127) => {} // Hosts without sha256sum can still verify by reading over SFTP.
        Some(_) => {
            return Err(Error::Other(
                "The server could not read the file to verify its checksum.".into(),
            ))
        }
    }
    let mut remote = c.s.open(path).await.map_err(sftp_err)?;
    let (found, bytes) = hash_reader(&mut remote, size.saturating_add(1))
        .await
        .map_err(sftp_err)?;
    Ok(bytes == size && found == digest)
}

impl Sftp {
    pub fn has_uploads(&self) -> bool {
        !self.uploads.lock().running.is_empty()
    }

    pub fn stop_uploads(&self) {
        self.stop_uploads_with(Admission::Locking);
    }

    /// Permanently close upload admission once the native exit has been accepted.
    pub fn begin_upload_exit(&self) {
        self.stop_uploads_with(Admission::Exiting);
    }

    fn stop_uploads_with(&self, admission: Admission) {
        let mut uploads = self.uploads.lock();
        uploads.admission.stop(admission);
        for cancel in uploads.running.values() {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    pub fn allow_uploads(&self) {
        self.uploads.lock().admission.resume();
    }

    pub(super) fn register_upload(&self, id: &str) -> Result<Arc<AtomicBool>> {
        let mut uploads = self.uploads.lock();
        if uploads.admission != Admission::Open || !self.vault.lock().is_unlocked() {
            return Err(Error::VaultLocked);
        }
        let cancel = Arc::new(AtomicBool::new(false));
        uploads.running.insert(id.to_owned(), cancel.clone());
        Ok(cancel)
    }

    pub(super) fn complete_upload(&self, id: &str) {
        let mut uploads = self.uploads.lock();
        if uploads.running.remove(id).is_some() && uploads.running.is_empty() {
            drop(uploads);
            self.uploads_idle.notify_waiters();
        }
    }

    pub async fn wait_uploads(&self, max: Duration) {
        crate::shutdown::wait_for_idle(&self.uploads_idle, max, || self.has_uploads()).await;
    }

    pub(crate) async fn wait_for_upload_connection(
        &self,
        destination: &UploadDestination,
        cancel: &AtomicBool,
    ) -> Result<bool> {
        let host_id = destination.host_id();
        while !stopped(cancel) {
            destination.validate(&self.db)?;
            let info = self.conns.info(host_id);
            match info.state {
                SessionState::Connected if self.conns.has_live_transport(host_id) => {
                    return Ok(true)
                }
                SessionState::Error if self.conns.reconnect_requires_action(host_id) => {
                    return Err(Error::Other(
                        info.error.unwrap_or_else(|| "SSH reconnect failed".into()),
                    ));
                }
                _ => tokio::time::sleep(Duration::from_millis(250)).await,
            }
        }
        Ok(false)
    }

    pub(crate) async fn retry_upload_step(
        &self,
        destination: &UploadDestination,
        cancel: &AtomicBool,
        attempt: &mut u32,
        error: Error,
        on_retry: impl FnOnce(u32) + Send,
    ) -> Result<()> {
        if !transport_failed(&error) || *attempt >= MAX_STALLED_RETRIES {
            return Err(error);
        }
        on_retry(*attempt + 1);
        if !self.wait_for_upload_connection(destination, cancel).await? {
            return Err(Error::Other("Upload cancelled".into()));
        }
        let delay = Duration::from_millis(250 * (1u64 << (*attempt).min(5)));
        *attempt += 1;
        cancellable(cancel, async {
            tokio::time::sleep(delay).await;
            destination.validate(&self.db)
        })
        .await
    }

    pub(crate) async fn acquire_upload_lease(
        &self,
        destination: &UploadDestination,
        cancel: &AtomicBool,
        mut paused: impl FnMut(Option<u32>) + Send,
    ) -> Result<Arc<Lease>> {
        let host_id = destination.host_id();
        let mut attempt = 0;
        loop {
            destination.validate(&self.db)?;
            let host = self.db.get_host(host_id)?;
            let state = self.conns.info(host_id).state;
            if !host.auto_reconnect
                && state != SessionState::Idle
                && !self.conns.has_live_transport(host_id)
            {
                paused(None);
                if !self.wait_for_upload_connection(destination, cancel).await? {
                    return Err(Error::Other("Upload cancelled".into()));
                }
            }
            match cancellable(cancel, self.conns.acquire(host_id)).await {
                Ok(lease) => return Ok(Arc::new(lease)),
                Err(error) if transport_failed(&error) && attempt < MAX_STALLED_RETRIES => {
                    paused(Some(attempt + 1));
                    let delay = Duration::from_millis(250 * (1u64 << attempt.min(5)));
                    attempt += 1;
                    cancellable(cancel, async {
                        tokio::time::sleep(delay).await;
                        Ok(())
                    })
                    .await?;
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn remove_owned_stage(&self, host_id: &str, path: &str, identity: Option<&str>) -> Result<()> {
        let identity = identity.ok_or_else(|| Error::Other("Unconfirmed staging ownership".into()))?;
        let conn = self.conn(host_id).await?;
        let path = shell_quote(path);
        let command = format!(
            "[ -f {path} ] && [ ! -L {path} ] && [ \"$(stat -c '%d:%i:%u:%h' -- {path})\" = {} ] && rm -- {path}",
            shell_quote(identity)
        );
        let out = exec(&conn.handle, &command, Duration::from_secs(5)).await?;
        if out.exit != Some(0) {
            return Err(Error::Other("Could not confirm staging cleanup".into()));
        }
        Ok(())
    }

    pub async fn upload(
        self: &Arc<Self>,
        host_id: &str,
        local: PathBuf,
        remote_dir: &str,
    ) -> Result<String> {
        let name = local
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| Error::Other("not a file".into()))?;
        let metadata = tokio::fs::metadata(&local).await?;
        if !metadata.is_file() {
            return Err(Error::Other("Choose a file to upload".into()));
        }
        let destination = UploadDestination::capture(&self.db, host_id)?;
        let remote = format!("{}/{}", remote_dir.trim_end_matches('/'), name);
        let id = new_id();
        let mut t = Transfer {
            id: id.clone(),
            host_id: host_id.to_string(),
            name,
            upload: true,
            remote,
            bytes: 0,
            total: metadata.len(),
            state: TransferState::Running,
            upload_phase: Some("preparing".into()),
            retry_attempt: None,
            error: None,
        };
        let permit = self
            .transfer_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                Error::Other("Four transfers are already running; wait for one to finish".into())
            })?;
        let cancel = self.register_upload(&id)?;
        let service = self.clone();
        self.emit(&t);
        tokio::spawn(async move {
            let _permit = permit;
            let mut recovery = None;
            let mut identity = None;
            let result = service
                .upload_regular(&destination, &local, &cancel, &mut t, &mut recovery, &mut identity)
                .await;
            t.retry_attempt = None;
            t.upload_phase = None;
            t.state = match &result {
                Ok(()) => TransferState::Done,
                Err(_) if stopped(&cancel) => TransferState::Cancelled,
                Err(_) => TransferState::Failed,
            };
            t.error = result.err().map(|e| e.to_string());
            if let Some(UploadStaging::Possible(path)) = &recovery {
                let message = t.error.get_or_insert_with(String::new);
                message.push_str(&format!(" A staging file may remain at {path}."));
            }
            if let Some(UploadStaging::Confirmed(path)) = recovery {
                let host_id = &destination.host.id;
                let same_host = destination.matches(&service.db);
                if !same_host
                    || !service.conns.has_live_transport(host_id)
                    || !matches!(
                        tokio::time::timeout(
                            Duration::from_secs(5),
                            service.remove_owned_stage(host_id, &path, identity.as_deref())
                        )
                        .await,
                        Ok(Ok(()))
                    )
                {
                    let message = t.error.get_or_insert_with(String::new);
                    message.push_str(&format!(" Partial recovery file may remain at {path}."));
                }
            }
            service.emit(&t);
            service.complete_upload(&t.id);
        });
        Ok(id)
    }

    pub(super) fn upload_stage(&self, t: &mut Transfer, phase: &str) {
        t.state = TransferState::Running;
        t.upload_phase = Some(phase.into());
        t.retry_attempt = None;
        self.emit(t);
    }

    fn pause_upload(&self, t: &mut Transfer, attempt: Option<u32>) {
        t.state = TransferState::Paused;
        t.upload_phase = None;
        t.retry_attempt = attempt;
        self.emit(t);
    }

    async fn upload_regular(
        &self,
        destination: &UploadDestination,
        local: &Path,
        cancel: &AtomicBool,
        t: &mut Transfer,
        recovery: &mut Option<UploadStaging>,
        identity: &mut Option<String>,
    ) -> Result<()> {
        let host_id = &destination.host.id;
        let lease = self
            .acquire_upload_lease(destination, cancel, |attempt| self.pause_upload(t, attempt))
            .await?;
        if t.state == TransferState::Paused {
            self.upload_stage(t, "preparing");
        }
        let digest = cancellable(cancel, async {
            let mut src = tokio::fs::File::open(local).await?;
            let (hash, len) = hash_reader(&mut src, u64::MAX).await?;
            if len != t.total {
                return Err(Error::Other(
                    "The source file changed before upload. Start the upload again.".into(),
                ));
            }
            Ok(hash)
        })
        .await?;
        destination.validate(&self.db)?;
        let mut attempt = 0;
        let (staging, original) = loop {
            let result = cancellable(cancel, async {
                let conn = self.conn_with_lease(host_id, Some(&lease)).await?;
                destination.validate(&self.db)?;
                prepare_upload(&conn, &t.remote).await
            })
            .await;
            match result {
                Ok(prepared) => break prepared,
                Err(error) if transport_failed(&error) => {
                    self.retry_upload_step(destination, cancel, &mut attempt, error, |n| {
                        self.pause_upload(t, Some(n));
                    })
                    .await?;
                    self.upload_stage(t, "preparing");
                }
                Err(error) => return Err(error),
            }
        };
        let uploaded = self
            .put_verified_file(
                destination,
                &lease,
                local,
                &staging,
                digest,
                cancel,
                true,
                |progress| match progress {
                    UploadProgress::CreatingStage | UploadProgress::StageUncertain => {
                        *recovery = Some(UploadStaging::Possible(staging.clone()))
                    }
                    UploadProgress::StageNotCreated => *recovery = None,
                    UploadProgress::Staged(owner) => {
                        *identity = owner;
                        *recovery = Some(UploadStaging::Confirmed(staging.clone()));
                    }
                    UploadProgress::Resuming => self.upload_stage(t, "resuming"),
                    UploadProgress::Sending(bytes) | UploadProgress::Checkpoint(bytes) => {
                        t.bytes = bytes;
                        self.upload_stage(t, "uploading");
                    }
                    UploadProgress::Paused(bytes, attempt) => {
                        t.bytes = bytes;
                        self.pause_upload(t, Some(attempt));
                    }
                    UploadProgress::Verifying => {
                        t.state = TransferState::Verifying;
                        t.upload_phase = None;
                        t.retry_attempt = None;
                        self.emit(t);
                    }
                },
            )
            .await?
            .ok_or_else(|| Error::Other("Upload cancelled".into()))?;

        // The publication checks can reject a changed staging path. Leave the
        // complete file for inspection rather than deleting whatever is there.
        *recovery = Some(UploadStaging::Possible(staging.clone()));
        let mut attempt = 0;
        let (current, stage_version) = loop {
            let result = cancellable(cancel, async {
                let conn = self.upload_connection(destination, &lease).await?;
                let check = async {
                    let version = capture_staging_version(&conn, &staging, &uploaded.staging).await?;
                    if identity.as_ref().is_none_or(|id| !version.starts_with(&format!("{id}:"))) {
                        return Err(Error::Other("The verified upload changed before publication.".into()));
                    }
                    // A live SSH session does not guarantee the staging path still holds the verified bytes.
                    validate_verified_upload(&conn, &staging, &uploaded, true).await?;
                    Ok(version)
                }.await;
                if check.as_ref().is_err_and(transport_failed) {
                    self.forget_upload_session(host_id, &conn).await;
                }
                let version = check?;
                Ok((conn, version))
            }).await;
            match result {
                Ok(conn) => break conn,
                Err(error) if transport_failed(&error) => {
                    self.retry_upload_step(destination, cancel, &mut attempt, error, |n| {
                        self.pause_upload(t, Some(n));
                    })
                    .await?;
                    t.state = TransferState::Verifying;
                    t.retry_attempt = None;
                    self.emit(t);
                }
                Err(error) => return Err(error),
            }
        };
        destination.validate(&self.db)?;
        let version = stage_version.as_str();
        let initial_stage = Some(PublicationStage { version, access: None });
        let result = publish_if_running(cancel, async {
            // Once dispatched, publication errors already identify the stage.
            *recovery = None;
            self.upload_stage(t, "publishing");
            publish_upload(&current, &staging, &t.remote, &original, initial_stage).await
        }).await;
        match result {
            Ok(()) => *recovery = None,
            Err(error) if transport_failed(&error) => {
                self.forget_upload_session(host_id, &current).await;
                let reconciliation = async {
                    let mut attempt = 0;
                    let mut error = error;
                    loop {
                        self.retry_upload_step(destination, cancel, &mut attempt, error, |n| {
                            self.pause_upload(t, Some(n));
                        })
                        .await?;
                        self.upload_stage(t, "publishing");
                        let mut session = None;
                        let check = cancellable(cancel, async {
                            let conn = self.conn_with_lease(host_id, Some(&lease)).await?;
                            session = Some(conn.clone());
                            destination.validate(&self.db)?;
                            if published_upload_matches(&conn, &t.remote, &original, &uploaded).await? {
                                return Ok(None);
                            }
                            if upload_destination_version(&conn, &t.remote).await? != original {
                                return Err(Error::Other("The destination changed during publication".into()));
                            }
                            if original != "missing" && !has_subsecond_destination_timestamp(&original) {
                                return Err(Error::Other(
                                    "The server did not report a subsecond destination timestamp to safely retry replacement".into(),
                                ));
                            }
                            // A lost command reply can leave the transport open.
                            let stage = if original != "missing" {
                                // The original command may still rename the stage, so leave its mode alone.
                                let access = recheck_replacement_stage(&conn, &staging, &original, version, &uploaded).await?;
                                Some(PublicationStage { version, access: Some(access) })
                            } else {
                                if capture_staging_version(&conn, &staging, &uploaded.staging).await? != version {
                                    return Err(Error::Other("The upload staging file changed during publication".into()));
                                }
                                validate_verified_upload(&conn, &staging, &uploaded, true).await?;
                                Some(PublicationStage { version, access: None })
                            };
                            Ok(Some((conn, stage)))
                        })
                        .await;
                        let result = match check {
                            Ok(None) => {
                                // A link can succeed before removing the staging name. The
                                // destination confirms publication but says nothing about
                                // what currently occupies the staging path.
                                if original == "missing" {
                                    if let Some(conn) = session {
                                        let stage = tokio::time::timeout(
                                            Duration::from_secs(5),
                                            staging_attrs(&conn, &staging),
                                        ).await;
                                        if !matches!(stage, Ok(Ok(None))) {
                                            *recovery = Some(UploadStaging::Possible(staging.clone()));
                                        }
                                    }
                                }
                                return Ok(());
                            }
                            Ok(Some((conn, stage))) => {
                                destination.validate(&self.db)?;
                                if stopped(cancel) {
                                    return Err(Error::Other("Upload cancelled before publication".into()));
                                }
                                publish_upload(&conn, &staging, &t.remote, &original, stage).await
                            }
                            Err(error) => Err(error),
                        };
                        match result {
                            Ok(()) => return Ok(()),
                            Err(again) if transport_failed(&again) => {
                                if let Some(conn) = session {
                                    self.forget_upload_session(host_id, &conn).await;
                                }
                                error = again;
                            }
                            Err(error) => {
                                // A previous command could have finished while we checked the stage.
                                if let Some(conn) = session {
                                    destination.validate(&self.db)?;
                                    if matches!(cancellable(cancel, published_upload_matches(&conn, &t.remote, &original, &uploaded)).await, Ok(true)) {
                                        return Ok(());
                                    }
                                }
                                return Err(error);
                            }
                        }
                    }
                }
                .await;
                reconciliation.map_err(|error| Error::Other(format!(
                    "The upload publication could not be confirmed. {error}. Check the destination and the staging file at {staging} before retrying."
                )))?;
            }
            Err(error) => return Err(error),
        }
        Ok(())
    }

    async fn upload_connection(
        &self,
        destination: &UploadDestination,
        lease: &Arc<Lease>,
    ) -> Result<Arc<Conn>> {
        destination.validate(&self.db)?;
        let conn = self
            .conn_with_lease(destination.host_id(), Some(lease))
            .await?;
        destination.validate(&self.db)?;
        Ok(conn)
    }

    pub(crate) async fn check_verified_upload(
        &self,
        destination: &UploadDestination,
        lease: &Arc<Lease>,
        remote: &str,
        uploaded: &VerifiedUpload,
    ) -> Result<Arc<Conn>> {
        let conn = self.upload_connection(destination, lease).await?;
        let rehash = !Arc::ptr_eq(&uploaded.handle, &conn.handle);
        let check = validate_verified_upload(&conn, remote, uploaded, rehash).await;
        if check.as_ref().is_err_and(transport_failed) {
            self.forget_upload_session(destination.host_id(), &conn)
                .await;
        }
        check.map(|()| conn)
    }

    pub(crate) async fn put_verified_file(
        &self,
        destination: &UploadDestination,
        lease: &Arc<Lease>,
        local: &Path,
        remote: &str,
        expected: [u8; 32],
        cancel: &AtomicBool,
        track_identity: bool,
        mut progress: impl FnMut(UploadProgress) + Send,
    ) -> Result<Option<VerifiedUpload>> {
        let host_id = destination.host_id();
        let mut source = tokio::fs::File::open(local).await?;
        let source_metadata = source.metadata().await?;
        let total = source_metadata.len();
        let mut staging = None;
        let mut original_identity = None;
        let mut create_attempted = false;
        let mut create_confirmed = false;
        let mut checkpoint = (0, Context::new(&SHA256));
        let mut attempt = 0;
        loop {
            let mut session = None;
            let start_offset = checkpoint.0;
            let result = cancellable(cancel, async {
                destination.validate(&self.db)?;
                let conn = self.conn_with_lease(host_id, Some(lease)).await?;
                session = Some(conn.clone());
                destination.validate(&self.db)?;

                let mut new_file = None;
                if staging.is_none() {
                    if create_attempted {
                        // An exclusive create may have reached the server before SSH dropped.
                        // Only recover the empty, private file for this transfer's unique name.
                        if let Some(attrs) = staging_attrs(&conn, remote).await? {
                            let candidate = Staging { owner: staging_owner(&conn).await?, total };
                            if staging_size(&attrs, &candidate)? != 0 {
                                return Err(Error::Other("The upload staging file was changed during setup.".into()));
                            }
                            staging = Some(candidate);
                        }
                    }
                    if staging.is_none() {
                        create_attempted = true;
                        progress(UploadProgress::CreatingStage);
                        let file = match open_staging(&conn.s, remote).await {
                            Ok(file) => file,
                            Err(error) => {
                                if staging_create_rejected(&error) {
                                    progress(UploadProgress::StageNotCreated);
                                }
                                return Err(sftp_err(error));
                            }
                        };
                        let attrs = file.metadata().await.map_err(sftp_err)?;
                        let owner = attrs.uid.ok_or_else(|| Error::Other("The server did not report the upload staging owner.".into()))?;
                        let candidate = Staging { owner, total };
                        if staging_size(&attrs, &candidate)? != 0 {
                            return Err(Error::Other("The upload staging file was changed during setup.".into()));
                        }
                        create_confirmed = true;
                        let identity = if track_identity {
                            Some(capture_staging_identity(&conn, remote, owner).await?)
                        } else {
                            None
                        };
                        original_identity = identity.clone();
                        progress(UploadProgress::Staged(identity));
                        staging = Some(candidate);
                        new_file = Some(file);
                    }
                }
                let staging = staging.as_ref().expect("upload staging initialized");
                let mut offset = if new_file.is_some() {
                    0
                } else {
                    require_staging(&conn, remote, staging).await
                        .inspect_err(|_| progress(UploadProgress::StageUncertain))?.0
                };
                let current_source = tokio::fs::metadata(local).await?;
                if current_source.len() != total || current_source.modified()? != source_metadata.modified()? {
                    return Err(Error::Other("The source file changed. Start the upload again.".into()));
                }
                let mut digest = checkpoint.1.clone();
                if offset < checkpoint.0 {
                    progress(UploadProgress::StageUncertain);
                    return Err(Error::Other("The partial upload shrank since its last checkpoint. Start the upload again.".into()));
                }
                if offset > 0 && offset < total {
                    progress(UploadProgress::Resuming);
                    source.seek(SeekFrom::Start(checkpoint.0)).await?;
                    let tail = offset - checkpoint.0;
                    if hash_into(&mut source, tail, &mut digest).await? != tail
                        || !remote_matches(&conn, remote, finish_hash(digest.clone()), offset).await
                            .inspect_err(|_| progress(UploadProgress::StageUncertain))?
                    {
                        progress(UploadProgress::StageUncertain);
                        return Err(Error::Other("The partial upload no longer matches the source. Start the upload again.".into()));
                    }
                    checkpoint = (offset, digest.clone());
                }
                if offset < total {
                    if new_file.is_none() && track_identity {
                        let current = capture_staging_identity(&conn, remote, staging.owner).await
                            .inspect_err(|_| progress(UploadProgress::StageUncertain))?;
                        if original_identity.as_ref() != Some(&current) {
                            progress(UploadProgress::StageUncertain);
                            return Err(Error::Other("The partial upload no longer matches the original staging file.".into()));
                        }
                    }
                    progress(UploadProgress::Sending(offset));
                    let mut dst = match new_file {
                        Some(file) => file,
                        None => conn.s.open_with_flags(remote, OpenFlags::WRITE).await.map_err(sftp_err)?,
                    };
                    dst.seek(SeekFrom::Start(offset)).await.map_err(sftp_err)?;
                    source.seek(SeekFrom::Start(offset)).await?;
                    let mut buffer = vec![0; CHUNK];
                    let mut last = Instant::now();
                    while offset < total {
                        let limit = (total - offset).min(CHUNK as u64) as usize;
                        let n = source.read(&mut buffer[..limit]).await?;
                        if n == 0 {
                            return Err(Error::Other("The source file changed. Start the upload again.".into()));
                        }
                        upload_io(&conn, dst.write_all(&buffer[..n])).await?;
                        offset += n as u64;
                        digest.update(&buffer[..n]);
                        if offset >= checkpoint.0.saturating_add(CHECKPOINT_BYTES) && offset < total {
                            upload_io(&conn, dst.flush()).await?;
                            checkpoint = (offset, digest.clone());
                            progress(UploadProgress::Checkpoint(offset));
                            last = Instant::now();
                        } else if last.elapsed() >= PROGRESS_EVERY {
                            progress(UploadProgress::Sending(offset));
                            last = Instant::now();
                        }
                        if conn.handle.is_closed() {
                            return Err(Error::Ssh("SSH connection lost during upload".into()));
                        }
                    }
                    upload_io(&conn, dst.shutdown()).await?;
                    checkpoint = (total, digest);
                } else if let Some(mut file) = new_file {
                    upload_io(&conn, file.shutdown()).await?;
                }
                progress(UploadProgress::Sending(total));
                progress(UploadProgress::Verifying);
                let (size, modified) = require_staging(&conn, remote, staging).await
                    .inspect_err(|_| progress(UploadProgress::StageUncertain))?;
                if size != total || !remote_matches(&conn, remote, expected, total).await
                    .inspect_err(|_| progress(UploadProgress::StageUncertain))?
                {
                    progress(UploadProgress::StageUncertain);
                    return Err(Error::Other("The uploaded bytes did not match the approved file. Start the upload again.".into()));
                }
                if !create_confirmed {
                    // The empty candidate was ambiguous until the entire approved upload was verified.
                    progress(UploadProgress::Staged(None));
                }
                Ok(VerifiedUpload {
                    staging: Staging { owner: staging.owner, total },
                    expected,
                    handle: conn.handle.clone(),
                    modified,
                })
            }).await;
            match result {
                Ok(verified) => return Ok(Some(verified)),
                Err(_) if stopped(cancel) => return Ok(None),
                Err(error) if transport_failed(&error) => {
                    if checkpoint.0 > start_offset {
                        attempt = 0;
                    }
                    if let Some(conn) = session {
                        self.forget_upload_session(host_id, &conn).await;
                    }
                    self.retry_upload_step(destination, cancel, &mut attempt, error, |n| {
                        progress(UploadProgress::Paused(checkpoint.0, n));
                    })
                    .await?;
                }
                Err(error) => return Err(error),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[tokio::test]
    async fn hashes_only_the_verified_prefix() {
        let mut source = &b"abcdef"[..];
        let (digest, bytes) = hash_reader(&mut source, 3).await.unwrap();
        assert_eq!(bytes, 3);
        assert_eq!(digest, <[u8; 32]>::from(Sha256::digest(b"abc")));
        assert_eq!(source, b"def");
    }

    #[test]
    fn upload_retries_transient_ssh_io_by_kind_even_with_localized_messages() {
        use std::io::ErrorKind;

        for kind in [
            ErrorKind::ConnectionRefused,
            ErrorKind::NetworkUnreachable,
            ErrorKind::HostUnreachable,
            ErrorKind::ConnectionReset,
            ErrorKind::TimedOut,
            ErrorKind::PermissionDenied,
            ErrorKind::InvalidInput,
        ] {
            let io = std::io::Error::new(kind, "fixture");
            let error = Error::from(russh::Error::IO(io));
            assert_eq!(
                transport_failed(&error),
                !matches!(kind, ErrorKind::PermissionDenied | ErrorKind::InvalidInput),
                "{kind:?}"
            );
            assert_eq!(serde_json::to_value(error).unwrap()["kind"], "ssh");
        }
        assert!(!transport_failed(&Error::Io(ErrorKind::TimedOut.into())));
    }

    #[test]
    fn distinguishes_transport_errors_from_server_rejections() {
        assert!(transport_failed(&sftp_err("Connection lost")));
        assert!(transport_failed(&sftp_err("Timeout")));
        assert!(!transport_failed(&sftp_err("Permission denied")));
        assert!(!transport_failed(&sftp_err("No space left on device")));
        assert!(!transport_failed(&Error::AuthFailed));
    }

    #[test]
    fn stale_sftp_channels_are_recoverable() {
        for message in ["session closed", "sender dropped", "Channel send error"] {
            assert!(transport_failed(&sftp_err(message)), "{message}");
        }
    }

    #[test]
    fn rejects_staging_that_is_shared_reowned_or_oversized() {
        let expected = Staging {
            owner: 123,
            total: 10,
        };
        let mut attrs = FileAttributes::empty();
        attrs.uid = Some(123);
        attrs.permissions = Some(0o100600);
        attrs.size = Some(10);
        assert_eq!(staging_size(&attrs, &expected).unwrap(), 10);
        attrs.uid = Some(456);
        assert!(staging_size(&attrs, &expected).is_err());
        attrs.uid = Some(123);
        attrs.permissions = Some(0o100644);
        assert!(staging_size(&attrs, &expected).is_err());
        attrs.permissions = Some(0o120600);
        assert!(staging_size(&attrs, &expected).is_err());
        attrs.permissions = Some(0o100600);
        attrs.size = Some(11);
        assert!(staging_size(&attrs, &expected).is_err());
    }

    #[tokio::test]
    async fn upload_publication_waits_for_result_after_cancellation() {
        let cancel = Arc::new(AtomicBool::new(false));
        let (started, publishing) = tokio::sync::oneshot::channel();
        let (reply, response) = tokio::sync::oneshot::channel();
        let mut task = tokio::spawn({
            let cancel = cancel.clone();
            async move {
                publish_if_running(&cancel, async {
                    started.send(()).unwrap();
                    response.await.unwrap();
                    Ok(())
                }).await
            }
        });
        publishing.await.unwrap();
        cancel.store(true, Ordering::SeqCst);
        assert!(tokio::time::timeout(Duration::from_millis(250), &mut task).await.is_err());
        reply.send(()).unwrap();
        assert!(task.await.unwrap().is_ok());

        let next = publish_if_running(&cancel, async {
            panic!("cancellation should stop the next publication");
        }).await;
        assert!(matches!(next, Err(Error::Other(message)) if message.contains("cancelled")));
    }

    #[tokio::test]
    async fn cancelled_upload_does_not_poll_the_next_step() {
        let cancel = AtomicBool::new(true);
        let mut polled = false;
        let result = cancellable(&cancel, async {
            polled = true;
            Ok(())
        })
        .await;
        assert!(result.is_err());
        assert!(!polled);
    }
}
