use super::*;
use crate::model::{Host, SessionState};
use ring::digest::{Context, SHA256};
use std::future::Future;
use std::io::SeekFrom;
use tokio::io::{AsyncRead, AsyncSeekExt};

const CHECKPOINT_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) enum UploadProgress {
    Sending(u64),
    Paused(u64),
    Verifying,
}

struct Staging {
    owner: u32,
    total: u64,
}

fn stopped(cancel: &AtomicBool) -> bool {
    cancel.load(Ordering::SeqCst)
}

async fn wait_for_cancel(cancel: &AtomicBool) {
    while !stopped(cancel) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn cancellable<T>(
    cancel: &AtomicBool,
    operation: impl Future<Output = Result<T>>,
) -> Result<T> {
    tokio::select! {
        biased;
        _ = wait_for_cancel(cancel) => Err(Error::Other("Upload cancelled".into())),
        result = operation => result,
    }
}

async fn upload_io<T>(operation: impl Future<Output = std::io::Result<T>>) -> Result<T> {
    tokio::time::timeout(Duration::from_secs(15), operation)
        .await
        .map_err(|_| Error::Ssh("SFTP write timed out".into()))?
        .map_err(sftp_err)
}

async fn hash_reader(
    reader: &mut (impl AsyncRead + Unpin),
    limit: u64,
) -> std::io::Result<([u8; 32], u64)> {
    let mut reader = reader.take(limit);
    let mut digest = Context::new(&SHA256);
    let mut bytes = 0;
    let mut buffer = vec![0; CHUNK];
    loop {
        let n = reader.read(&mut buffer).await?;
        if n == 0 {
            let mut hash = [0; 32];
            hash.copy_from_slice(digest.finish().as_ref());
            return Ok((hash, bytes));
        }
        digest.update(&buffer[..n]);
        bytes += n as u64;
    }
}

fn transport_failed(error: &Error) -> bool {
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

async fn staged_size(c: &Conn, path: &str, staging: &Staging) -> Result<u64> {
    let attrs = c.s.symlink_metadata(path).await.map_err(|err| {
        if matches!(&err, russh_sftp::client::error::Error::Status(status) if status.status_code == StatusCode::NoSuchFile) {
            Error::Other("The partial upload is missing. Start the upload again.".into())
        } else {
            sftp_err(err)
        }
    })?;
    if !attrs.is_regular()
        || attrs.uid != Some(staging.owner)
        || attrs.permissions.is_none_or(|mode| mode & 0o077 != 0)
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

async fn remote_matches(c: &Conn, path: &str, digest: [u8; 32], size: u64) -> Result<bool> {
    let command = format!(
        "digest=$(sha256sum < {}) && printf 'ROOKERY-SHA256:%s\n' \"$digest\"",
        shell_quote(path),
    );
    match exec(&c.handle, &command, Duration::from_secs(300)).await {
        Ok(out) if out.exit == Some(0) => {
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
        }
        Err(error) if c.handle.is_closed() => return Err(error),
        // A busy server can take longer than the command deadline on a large archive.
        _ => {}
    }
    let mut remote = c.s.open(path).await.map_err(sftp_err)?;
    let (found, bytes) = hash_reader(&mut remote, size.saturating_add(1))
        .await
        .map_err(sftp_err)?;
    Ok(bytes == size && found == digest)
}

impl Sftp {
    pub fn has_uploads(&self) -> bool {
        !self.uploads.lock().is_empty()
    }

    pub fn stop_uploads(&self) {
        let uploads = self.uploads.lock();
        self.stopping_uploads.store(true, Ordering::SeqCst);
        for cancel in uploads.values() {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    pub fn allow_uploads(&self) {
        self.stopping_uploads.store(false, Ordering::SeqCst);
    }

    pub async fn wait_uploads(&self, max: Duration) {
        let deadline = Instant::now() + max;
        while self.has_uploads() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub(crate) async fn wait_for_upload_connection(
        &self,
        host_id: &str,
        cancel: &AtomicBool,
    ) -> Result<bool> {
        while !stopped(cancel) {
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
            error: None,
        };
        let permit = self
            .transfer_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                Error::Other("Four transfers are already running; wait for one to finish".into())
            })?;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut uploads = self.uploads.lock();
            if self.stopping_uploads.load(Ordering::SeqCst) || !self.vault.lock().is_unlocked() {
                return Err(Error::VaultLocked);
            }
            uploads.insert(id.clone(), cancel.clone());
        }
        let service = self.clone();
        self.emit(&t);
        tokio::spawn(async move {
            let _permit = permit;
            let mut recovery = None;
            let result = service
                .upload_regular(&destination, &local, &cancel, &mut t, &mut recovery)
                .await;
            t.state = match &result {
                Ok(()) => TransferState::Done,
                Err(_) if stopped(&cancel) => TransferState::Cancelled,
                Err(_) => TransferState::Failed,
            };
            t.error = result.err().map(|e| e.to_string());
            if let Some(path) = recovery {
                let host_id = &destination.host.id;
                let same_host = destination.matches(&service.db);
                if !same_host
                    || !service.conns.has_live_transport(host_id)
                    || !matches!(
                        tokio::time::timeout(
                            Duration::from_secs(5),
                            service.remove_file_best_effort(host_id, &path)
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
            service.uploads.lock().remove(&t.id);
        });
        Ok(id)
    }

    async fn upload_regular(
        &self,
        destination: &UploadDestination,
        local: &Path,
        cancel: &AtomicBool,
        t: &mut Transfer,
        recovery: &mut Option<String>,
    ) -> Result<()> {
        let host_id = &destination.host.id;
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
        let c = cancellable(cancel, self.conn(host_id)).await?;
        if !destination.matches(&self.db) {
            return Err(Error::Other(
                "The SSH destination changed before upload.".into(),
            ));
        }
        let (staging, original) = cancellable(cancel, prepare_upload(&c, &t.remote)).await?;
        self.put_verified_file(host_id, local, &staging, digest, cancel, |progress| {
            match progress {
                UploadProgress::Sending(bytes) => {
                    if bytes == 0 {
                        *recovery = Some(staging.clone());
                    }
                    t.bytes = bytes;
                    t.state = TransferState::Running;
                }
                UploadProgress::Paused(bytes) => {
                    t.bytes = bytes;
                    t.state = TransferState::Paused;
                }
                UploadProgress::Verifying => t.state = TransferState::Verifying,
            }
            self.emit(t);
        })
        .await?;
        if stopped(cancel) {
            return Err(Error::Other("Upload cancelled".into()));
        }
        if !self.conns.has_live_transport(host_id) {
            t.state = TransferState::Paused;
            self.emit(t);
            if !self.wait_for_upload_connection(host_id, cancel).await? {
                return Err(Error::Other("Upload cancelled before publication".into()));
            }
        }
        if !destination.matches(&self.db) {
            return Err(Error::Other(
                "The server settings changed during upload.".into(),
            ));
        }
        let current = cancellable(cancel, self.conn(host_id)).await?;
        if !destination.matches(&self.db) {
            return Err(Error::Other(
                "The SSH destination changed before publication.".into(),
            ));
        }
        let guard = tokio::select! {
            _ = wait_for_cancel(cancel) => return Err(Error::Other("Upload cancelled before publication".into())),
            guard = crate::git::host_write_lock(host_id) => guard,
        };
        if stopped(cancel) || !destination.matches(&self.db) {
            return Err(Error::Other("Upload stopped before publication.".into()));
        }
        let published = finish_upload(&current, &staging, &t.remote, &original).await;
        drop(guard);
        match published {
            Ok(()) => *recovery = None,
            Err(err) if current.handle.is_closed() || transport_failed(&err) => {
                t.state = TransferState::Paused;
                self.emit(t);
                if !self.wait_for_upload_connection(host_id, cancel).await?
                    || !destination.matches(&self.db)
                {
                    return Err(Error::Other("The connection was lost while publishing the file. Check the destination before retrying.".into()));
                }
                let current = cancellable(cancel, self.conn(host_id)).await?;
                let matches = cancellable(cancel, async {
                    let target = current
                        .s
                        .symlink_metadata(&t.remote)
                        .await
                        .map_err(sftp_err)?;
                    if !target.is_regular() || target.size != Some(t.total) {
                        return Ok(false);
                    }
                    remote_matches(&current, &t.remote, digest, t.total).await
                })
                .await;
                if !matches.unwrap_or(false) {
                    return Err(Error::Other(
                        "The upload could not be confirmed. Check the destination before retrying."
                            .into(),
                    ));
                }
            }
            Err(err) => return Err(err),
        }
        Ok(())
    }

    pub(crate) async fn put_verified_file(
        &self,
        host_id: &str,
        local: &Path,
        remote: &str,
        expected: [u8; 32],
        cancel: &AtomicBool,
        mut progress: impl FnMut(UploadProgress) + Send,
    ) -> Result<bool> {
        let destination = UploadDestination::capture(&self.db, host_id)?;
        let mut source = tokio::fs::File::open(local).await?;
        let source_metadata = source.metadata().await?;
        let total = source_metadata.len();
        let mut conn = cancellable(cancel, self.conn(host_id)).await?;
        if stopped(cancel) {
            return Ok(false);
        }
        if !destination.matches(&self.db) {
            return Err(Error::Other(
                "The SSH destination changed before upload.".into(),
            ));
        }
        let file = create_staging(&conn, remote).await.map_err(|err| {
            if transport_failed(&err) {
                Error::Other(format!("The connection was lost while creating {remote}. Check for a leftover file before restarting."))
            } else {
                err
            }
        })?;
        progress(UploadProgress::Sending(0));
        let attrs = cancellable(cancel, async { file.metadata().await.map_err(sftp_err) }).await?;
        let owner = attrs.uid.ok_or_else(|| {
            Error::Other("The server did not report who owns the staging file.".into())
        })?;
        let staging = Staging { owner, total };
        let mut file = Some(file);
        let mut offset = 0;
        let mut verified = 0;
        let mut attempt = 0;
        loop {
            let start_offset = verified;
            let result = cancellable(cancel, async {
                if !destination.matches(&self.db) {
                    return Err(Error::Other("The server settings changed during upload.".into()));
                }
                if file.is_none() {
                    conn = self.conn(host_id).await?;
                    if !destination.matches(&self.db) {
                        return Err(Error::Other("The server settings changed during upload.".into()));
                    }
                    offset = staged_size(&conn, remote, &staging).await?;
                    let current_source = tokio::fs::metadata(local).await?;
                    if current_source.len() != total || current_source.modified()? != source_metadata.modified()? {
                        return Err(Error::Other("The source file changed. Start the upload again.".into()));
                    }
                    source = tokio::fs::File::open(local).await?;
                    let (prefix, bytes) = hash_reader(&mut source, offset).await?;
                    if bytes != offset || !remote_matches(&conn, remote, prefix, offset).await? {
                        return Err(Error::Other("The partial upload no longer matches the source. Start the upload again.".into()));
                    }
                    verified = offset;
                    let mut resumed = conn.s.open_with_flags(remote, OpenFlags::WRITE).await.map_err(sftp_err)?;
                    resumed.seek(SeekFrom::Start(offset)).await.map_err(sftp_err)?;
                    file = Some(resumed);
                    progress(UploadProgress::Sending(offset));
                }
                let mut dst = file.take().ok_or_else(|| Error::Other("Upload staging is unavailable".into()))?;
                let mut buffer = vec![0; CHUNK];
                let mut last = Instant::now();
                while offset < total {
                    let limit = (total - offset).min(CHUNK as u64) as usize;
                    let n = source.read(&mut buffer[..limit]).await?;
                    if n == 0 {
                        return Err(Error::Other("The source file changed. Start the upload again.".into()));
                    }
                    upload_io(dst.write_all(&buffer[..n])).await?;
                    offset += n as u64;
                    if offset - verified >= CHECKPOINT_BYTES || last.elapsed() >= PROGRESS_EVERY {
                        upload_io(dst.flush()).await?;
                        verified = offset;
                        progress(UploadProgress::Sending(offset));
                        if conn.handle.is_closed() || self.conns.info(host_id).state != SessionState::Connected {
                            return Err(Error::Ssh("SSH connection lost during upload".into()));
                        }
                        last = Instant::now();
                    }
                }
                upload_io(dst.shutdown()).await?;
                verified = total;
                progress(UploadProgress::Sending(total));
                progress(UploadProgress::Verifying);
                if staged_size(&conn, remote, &staging).await? != total
                    || !remote_matches(&conn, remote, expected, total).await? {
                    return Err(Error::Other("The uploaded bytes did not match the approved file. Start the upload again.".into()));
                }
                Ok(())
            }).await;
            match result {
                Ok(()) => return Ok(true),
                Err(_) if stopped(cancel) => return Ok(false),
                Err(err)
                    if transport_failed(&err)
                        || (matches!(err, Error::Ssh(_)) && conn.handle.is_closed()) =>
                {
                    if verified > start_offset {
                        attempt = 0;
                    }
                    attempt += 1;
                    progress(UploadProgress::Paused(verified));
                    file = None;
                    self.forget_session(host_id).await;
                    if !self.wait_for_upload_connection(host_id, cancel).await? {
                        return Ok(false);
                    }
                    // A broken SFTP channel can leave SSH up. Back off while reopening the channel.
                    let delay = Duration::from_secs((1u64 << attempt.min(5)).min(30));
                    cancellable(cancel, async {
                        tokio::time::sleep(delay).await;
                        Ok(())
                    })
                    .await?;
                }
                Err(err) => return Err(err),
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
    fn distinguishes_transport_errors_from_server_rejections() {
        assert!(transport_failed(&sftp_err("Connection lost")));
        assert!(transport_failed(&sftp_err("Timeout")));
        assert!(!transport_failed(&sftp_err("Permission denied")));
        assert!(!transport_failed(&sftp_err("No space left on device")));
        assert!(!transport_failed(&Error::AuthFailed));
    }
}
