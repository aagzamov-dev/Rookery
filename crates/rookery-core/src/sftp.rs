//! SFTP (docs/03-DESKTOP-FEATURES.md §4).
//!
//! One SFTP channel per host, opened the first time the Files view or panel needs it,
//! on the host's shared SSH session. Transfers stream in chunks with progress events.
//! "Edit locally" watches local saves and reports pending changes. Uploads are explicit
//! and preserve remote-version conflict checks.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{broadcast, OnceCell, Semaphore};
use tokio::task::JoinHandle;

use crate::model::{FileEntry, FileKind, Transfer, TransferState};
use crate::shutdown::Admission;
use crate::ssh::{exec, exec_stream, ConnectionManager, Lease, SshTarget, StreamChunk};
use crate::terminal::shell_quote;
use crate::{new_id, CoreEvent, Error, Result};

mod draft;
mod download;
mod upload;
use draft::{Baseline, Draft};
pub(crate) use upload::{transport_failed, UploadDestination, UploadProgress, UploadStaging};

const CHUNK: usize = 64 * 1024;
const PROGRESS_EVERY: Duration = Duration::from_millis(150);
const EDIT_MAX_BYTES: u64 = 20 * 1024 * 1024;
const EDIT_POLL: Duration = Duration::from_millis(800);

fn sftp_err(e: impl std::fmt::Display) -> Error {
    Error::Ssh(format!("sftp: {e}"))
}

pub(crate) struct Conn {
    /// Keeps the SSH session open; also used by the editor for remote commands.
    pub(crate) lease: Arc<Lease>,
    pub(crate) s: SftpSession,
    pub(crate) handle: Arc<crate::ssh::SshHandle>,
    target: SshTarget,
    #[cfg(test)]
    pub(crate) delay_publication_reply: AtomicBool,
    #[cfg(test)]
    pub(crate) swap_before_publication: AtomicBool,
}

struct EditWatch {
    task: JoinHandle<()>,
    draft: Arc<Draft>,
}

struct EditSource {
    bytes: Vec<u8>,
    mtime: Option<u32>,
    target: SshTarget,
    canonical_remote: String,
}

impl Drop for EditWatch {
    fn drop(&mut self) {
        self.task.abort();
    }
}

type EditKey = (String, String);

#[derive(Default)]
struct Uploads {
    admission: Admission,
    running: HashMap<String, Arc<AtomicBool>>,
}

pub struct Sftp {
    conns: Arc<ConnectionManager>,
    db: Arc<crate::db::Db>,
    vault: Arc<Mutex<crate::vault::Vault>>,
    events: broadcast::Sender<CoreEvent>,
    cache_dir: PathBuf,
    sessions: tokio::sync::Mutex<HashMap<String, Arc<Conn>>>,
    transfers: Mutex<HashMap<String, Arc<AtomicBool>>>,
    uploads: Mutex<Uploads>,
    uploads_idle: tokio::sync::Notify,
    edits: Mutex<HashMap<EditKey, Arc<OnceCell<EditWatch>>>>,
    transfer_slots: Arc<Semaphore>,
    status: Mutex<HashMap<String, Transfer>>,
    /// Running ZIP / tar.gz jobs by the id the UI gave them, for Cancel.
    archives: Mutex<HashMap<String, Arc<tokio::sync::Notify>>>,
}

/// Archive kinds `archive.py` understands.
pub const ARCHIVE_MODES: [&str; 4] = ["zip", "unzip", "targz", "untargz"];
const ARCHIVE_MAX: Duration = Duration::from_secs(3 * 3600);

/// Size of a file or folder and the free space beside it, for "this is big, continue?".
/// `None` when it could not be measured in time (huge folder, slow disk, no permission).
#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct PathUsage {
    #[ts(type = "number | null")]
    pub size: Option<u64>,
    #[ts(type = "number | null")]
    pub free: Option<u64>,
}

/// A single name for a new file or folder (no separators, not `.` / `..`). Names without
/// an extension (`Dockerfile`, `Makefile`) and dot files (`.env`) are fine.
pub fn check_new_name(name: &str) -> Result<()> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) || name.len() > 255 || name.trim() != name {
        return Err(Error::Other("Enter a name without slashes or spaces at the start or end.".into()));
    }
    Ok(())
}

fn check_new_path(path: &str) -> Result<&str> {
    let (parent, name) = path.rsplit_once('/').ok_or_else(|| Error::Other("Enter an absolute path.".into()))?;
    if !path.starts_with('/') || parent.contains('\0') {
        return Err(Error::Other("Enter an absolute path.".into()));
    }
    check_new_name(name)?;
    Ok(name)
}

struct ArchiveJob<'a>(&'a Mutex<HashMap<String, Arc<tokio::sync::Notify>>>, String);
impl Drop for ArchiveJob<'_> {
    fn drop(&mut self) {
        self.0.lock().remove(&self.1);
    }
}

impl Sftp {
    pub fn new(conns: Arc<ConnectionManager>, db: Arc<crate::db::Db>, vault: Arc<Mutex<crate::vault::Vault>>, events: broadcast::Sender<CoreEvent>, cache_dir: PathBuf) -> Self {
        Self {
            conns,
            db,
            vault,
            events,
            cache_dir,
            sessions: Default::default(),
            transfers: Default::default(),
            uploads: Default::default(),
            uploads_idle: Default::default(),
            edits: Default::default(),
            transfer_slots: Arc::new(Semaphore::new(4)),
            status: Default::default(),
            archives: Default::default(),
        }
    }

    pub(crate) async fn conn(&self, host_id: &str) -> Result<Arc<Conn>> {
        self.conn_with_lease(host_id, None).await
    }

    async fn conn_with_lease(&self, host_id: &str, upload_lease: Option<&Arc<Lease>>) -> Result<Arc<Conn>> {
        let mut map = self.sessions.lock().await;
        if let Some(c) = map.get(host_id) {
            if c.lease.handle().await.is_ok_and(|handle| Arc::ptr_eq(&handle, &c.handle)) {
                return Ok(c.clone());
            }
        }
        map.remove(host_id);
        let c = tokio::time::timeout(Duration::from_secs(30), async {
            let lease = match upload_lease {
                Some(lease) => lease.clone(),
                None => Arc::new(self.conns.acquire(host_id).await?),
            };
            let crate::ssh::ConnectedSsh { handle, target } = lease.connected().await?;
            let ch = handle.channel_open_session().await?;
            ch.request_subsystem(true, "sftp").await?;
            let s = SftpSession::new(ch.into_stream()).await.map_err(sftp_err)?;
            Ok::<_, Error>(Arc::new(Conn {
                lease, s, handle, target,
                #[cfg(test)]
                delay_publication_reply: AtomicBool::new(false),
                #[cfg(test)]
                swap_before_publication: AtomicBool::new(false),
            }))
        }).await.map_err(|_| Error::Ssh("SFTP connection timed out; retry after checking the network".into()))??;
        map.insert(host_id.to_string(), c.clone());
        Ok(c)
    }

    /// Drop a broken session so the next call reopens it (e.g. after a reconnect).
    pub(crate) async fn on_err<T>(&self, host_id: &str, r: std::result::Result<T, russh_sftp::client::error::Error>) -> Result<T> {
        match r {
            Ok(v) => Ok(v),
            Err(e) => {
                let msg = e.to_string();
                let broken = match &e {
                    russh_sftp::client::error::Error::Status(status) => matches!(status.status_code, StatusCode::NoConnection | StatusCode::ConnectionLost | StatusCode::BadMessage),
                    russh_sftp::client::error::Error::Limited(_) => false,
                    _ => true,
                };
                if broken { self.sessions.lock().await.remove(host_id); }
                Err(sftp_err(msg))
            }
        }
    }

    pub async fn home(&self, host_id: &str) -> Result<String> {
        let c = self.conn(host_id).await?;
        let r = c.s.canonicalize(".").await;
        self.on_err(host_id, r).await
    }

    pub async fn list(&self, host_id: &str, path: &str) -> Result<Vec<FileEntry>> {
        let c = self.conn(host_id).await?;
        let r = c.s.read_dir(path).await;
        let dir = self.on_err(host_id, r).await?;
        let base = path.trim_end_matches('/');
        let mut out: Vec<FileEntry> = dir
            .filter(|e| e.file_name() != "." && e.file_name() != "..")
            .map(|e| {
                let name = e.file_name();
                let ft = e.file_type();
                let meta = e.metadata();
                let kind = if ft.is_symlink() {
                    FileKind::Link
                } else if ft.is_dir() {
                    FileKind::Dir
                } else {
                    FileKind::File
                };
                FileEntry {
                    path: if base.is_empty() { format!("/{name}") } else { format!("{base}/{name}") },
                    name,
                    kind,
                    size: meta.size.unwrap_or(0),
                    mtime: meta.mtime.unwrap_or(0) as i64,
                    mode: meta.permissions,
                }
            })
            .collect();
        out.sort_by(|a, b| {
            (a.kind != FileKind::Dir)
                .cmp(&(b.kind != FileKind::Dir))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(out)
    }

    pub async fn mkdir(&self, host_id: &str, path: &str) -> Result<()> {
        check_new_path(path)?;
        let c = self.conn(host_id).await?;
        let r = c.s.create_dir(path).await;
        self.exists_err(host_id, &c, path, r).await
    }

    /// Create an empty file; never replaces an existing one (O_CREAT | O_EXCL on the server).
    pub async fn create_file(&self, host_id: &str, path: &str) -> Result<()> {
        check_new_path(path)?;
        let c = self.conn(host_id).await?;
        let r = c.s.open_with_flags_and_attributes(path, OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE, FileAttributes::empty()).await;
        let mut f = self.exists_err(host_id, &c, path, r).await?;
        f.shutdown().await?;
        Ok(())
    }

    /// Copy a regular file to `to` in the same folder (`cp -p`); never replaces anything.
    pub async fn duplicate(&self, host_id: &str, from: &str, to: &str) -> Result<()> {
        check_new_path(to)?;
        if !from.starts_with('/') || from.contains('\0') {
            return Err(Error::Other("Select a file.".into()));
        }
        let lease = self.conns.acquire(host_id).await?;
        let h = lease.handle().await?;
        let (src, dst) = (shell_quote(from), shell_quote(to));
        let command = format!(
            "if [ ! -f {src} ] || [ -L {src} ]; then echo 'Only regular files can be duplicated.'; exit 1; fi; \
             if [ -e {dst} ] || [ -L {dst} ]; then echo 'A file or folder with this name already exists; nothing was replaced.'; exit 1; fi; \
             cp -p -- {src} {dst} 2>&1"
        );
        let out = crate::ssh::action_reply(exec(&h, &command, Duration::from_secs(600)).await)?;
        if out.exit != Some(0) {
            return Err(Error::Other(out.stdout.trim().to_string()));
        }
        Ok(())
    }

    /// Set permission bits (`0o7777` at most) of one file or folder; never recursive.
    pub async fn chmod(&self, host_id: &str, path: &str, mode: u32) -> Result<()> {
        if !path.starts_with('/') || path == "/" || path.contains('\0') || mode > 0o7777 {
            return Err(Error::Other("Select a file or folder and valid permissions.".into()));
        }
        let c = self.conn(host_id).await?;
        let mut a = FileAttributes::empty();
        a.permissions = Some(mode);
        let r = c.s.set_metadata(path, a).await;
        self.on_err(host_id, r).await
    }

    /// Owner and group names of `path` (`stat`), for the permissions dialog.
    pub async fn owner(&self, host_id: &str, path: &str) -> Result<(String, String)> {
        if !path.starts_with('/') || path.contains('\0') {
            return Err(Error::Other("Select a file or folder.".into()));
        }
        let lease = self.conns.acquire(host_id).await?;
        let h = lease.handle().await?;
        let out = exec(&h, &format!("LC_ALL=C stat -c '%U %G' -- {} 2>&1", shell_quote(path)), Duration::from_secs(10)).await?;
        let mut it = out.stdout.split_whitespace();
        match (out.exit, it.next(), it.next()) {
            (Some(0), Some(u), Some(g)) => Ok((u.to_string(), g.to_string())),
            _ => Err(Error::Other(out.stdout.trim().to_string())),
        }
    }

    /// SFTP v3 reports "already exists" as a generic failure: say what happened.
    async fn exists_err<T>(&self, host_id: &str, c: &Conn, path: &str, r: std::result::Result<T, russh_sftp::client::error::Error>) -> Result<T> {
        if r.is_err() && c.s.symlink_metadata(path).await.is_ok() {
            return Err(Error::Other("A file or folder with this name already exists; nothing was replaced.".into()));
        }
        self.on_err(host_id, r).await
    }

    /// Size of `path` (du, at most ~20 s) and free space in its folder (df).
    pub async fn usage(&self, host_id: &str, path: &str) -> Result<PathUsage> {
        if !path.starts_with('/') || path.contains('\0') {
            return Err(Error::Other("Enter an absolute path.".into()));
        }
        let parent = match path.trim_end_matches('/').rsplit_once('/') {
            Some(("", _)) | None => "/",
            Some((p, _)) => p,
        };
        let lease = self.conns.acquire(host_id).await?;
        let h = lease.handle().await?;
        let command = format!(
            "export LC_ALL=C; if command -v timeout >/dev/null 2>&1; then T='timeout 20'; else T=; fi; $T du -sk -- {} 2>/dev/null | tail -n 1 | cut -f1; echo @@; df -Pk -- {} 2>/dev/null | awk 'NR==2{{print $4}}'",
            shell_quote(path),
            shell_quote(parent)
        );
        let Ok(out) = exec(&h, &command, Duration::from_secs(30)).await else {
            return Ok(PathUsage { size: None, free: None });
        };
        let (size, free) = out.stdout.split_once("@@").unwrap_or((&out.stdout, ""));
        let kb = |s: &str| s.trim().parse::<u64>().ok().map(|k| k.saturating_mul(1024));
        Ok(PathUsage { size: kb(size), free: kb(free) })
    }

    pub async fn rename(&self, host_id: &str, from: &str, to: &str) -> Result<()> {
        check_new_path(to)?;
        let c = self.conn(host_id).await?;
        if c.s.symlink_metadata(to).await.is_ok() {
            return Err(Error::Other("A file or folder with this name already exists; nothing was replaced.".into()));
        }
        let r = c.s.rename(from, to).await;
        self.on_err(host_id, r).await
    }

    /// ZIP / tar.gz a file or folder, or extract one, beside it (`archive.py`). Runs on a pty,
    /// so [`Self::archive_cancel`] (closing the channel) stops it on the server, and the
    /// script removes its temporary output: the result appears complete or not at all.
    pub async fn archive(&self, host_id: &str, path: &str, name: &str, mode: &str, job: &str) -> Result<()> {
        if !path.starts_with('/') || path == "/" || path.contains('\0') || check_new_name(name).is_err() {
            return Err(Error::Other("select a file or folder and enter a valid destination name".into()));
        }
        if !ARCHIVE_MODES.contains(&mode) {
            return Err(Error::Other("unknown archive type".into()));
        }
        if job.is_empty() || job.len() > 64 {
            return Err(Error::Other("invalid job id".into()));
        }
        let cancel = Arc::new(tokio::sync::Notify::new());
        {
            let mut jobs = self.archives.lock();
            if jobs.contains_key(job) {
                return Err(Error::Other("this archive job is already running".into()));
            }
            jobs.insert(job.to_string(), cancel.clone());
        }
        let _job = ArchiveJob(&self.archives, job.to_string());
        let lease = self.conns.acquire(host_id).await?;
        let h = lease.handle().await?;
        let command = format!(
            "command -v python3 >/dev/null 2>&1 || {{ echo 'ZIP, tar.gz and extracting need Python 3 on this server.'; exit 1; }}; exec python3 -c {} {} {} {} 2>&1",
            shell_quote(include_str!("archive.py")), shell_quote(path), shell_quote(name), mode,
        );
        let mut rx = exec_stream(&h, &command, true).await?;
        let mut output = Vec::new();
        let mut exit = None;
        let deadline = tokio::time::sleep(ARCHIVE_MAX);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                chunk = rx.recv() => match chunk {
                    Some(StreamChunk::Data(b)) => if output.len() < 16 * 1024 { output.extend_from_slice(&b) },
                    Some(StreamChunk::Exit(code)) => exit = code,
                    None => break,
                },
                // Dropping the receiver closes the channel: the server sends SIGHUP and the
                // script deletes its temporary file or folder.
                _ = cancel.notified() => return Err(Error::Other(format!("Cancelled. {}", crate::ssh::UNKNOWN_OUTCOME))),
                _ = &mut deadline => return Err(Error::Other(format!("Stopped after 3 hours. {}", crate::ssh::UNKNOWN_OUTCOME))),
            }
        }
        if exit.is_none() {
            return Err(Error::Ssh(crate::ssh::UNKNOWN_OUTCOME.into()));
        }
        if exit != Some(0) {
            let text = String::from_utf8_lossy(&output).replace('\r', "");
            let message = text.trim();
            return Err(Error::Other(if message.is_empty() { "The remote archive command failed.".into() } else { message.to_string() }));
        }
        Ok(())
    }

    /// Stop a running [`Self::archive`]; unknown or finished jobs are ignored.
    pub fn archive_cancel(&self, job: &str) {
        if let Some(n) = self.archives.lock().get(job) {
            n.notify_one();
        }
    }

    /// Delete a file or empty folder; `recursive` uses `rm -rf` on the server.
    pub async fn delete(&self, host_id: &str, path: &str, is_dir: bool, recursive: bool) -> Result<()> {
        let p = path.trim();
        if p.is_empty() || p == "/" || p == "~" || p == "." || p == ".." {
            return Err(Error::Other("refusing to delete this path".into()));
        }
        if recursive {
            let lease = self.conns.acquire(host_id).await?;
            let h = lease.handle().await?;
            let out = crate::ssh::action_reply(exec(&h, &format!("rm -rf -- {} 2>&1", shell_quote(p)), Duration::from_secs(120)).await)?;
            if out.exit != Some(0) {
                return Err(Error::Other(out.stdout.trim().to_string()));
            }
            return Ok(());
        }
        let c = self.conn(host_id).await?;
        let r = if is_dir { c.s.remove_dir(p).await } else { c.s.remove_file(p).await };
        self.on_err(host_id, r).await
    }

    // -------------------------------------------------------------- transfers

    pub fn transfer_status(&self) -> Vec<Transfer> {
        self.status.lock().values().cloned().collect()
    }

    fn emit(&self, t: &Transfer) {
        let mut status = self.status.lock();
        if status.len() >= 100 && !status.contains_key(&t.id) {
            if let Some(id) = status.iter().find(|(_, value)| !matches!(value.state, TransferState::Running | TransferState::Paused | TransferState::Verifying)).map(|(id, _)| id.clone()) {
                status.remove(&id);
            }
        }
        status.insert(t.id.clone(), t.clone());
        drop(status);
        let _ = self.events.send(CoreEvent::Transfer { transfer: t.clone() });
    }

    /// Forget the cached SFTP session of this server (the next call opens a new one), e.g. after
    /// an upload was abandoned in the middle of a write.
    pub(crate) async fn forget_session(&self, host_id: &str) {
        self.sessions.lock().await.remove(host_id);
    }

    async fn forget_upload_session(&self, host_id: &str, failed: &Arc<Conn>) {
        // Other transfers may still be using this channel. Let its last owner close it.
        let mut sessions = self.sessions.lock().await;
        if sessions.get(host_id).is_some_and(|current| Arc::ptr_eq(current, failed)) {
            sessions.remove(host_id);
        }
    }

    /// Delete a remote file over SFTP, falling back to `rm -f` (which also succeeds when the file
    /// was never created). `Err` = the file may still be there.
    pub(crate) async fn remove_file_best_effort(&self, host_id: &str, remote: &str) -> Result<()> {
        let sftp = async {
            let c = self.conn(host_id).await?;
            c.s.remove_file(remote).await.map_err(sftp_err)
        };
        match tokio::time::timeout(Duration::from_secs(30), sftp).await {
            Ok(Ok(())) => return Ok(()),
            // "No such file" is an answer, not a broken session.
            Ok(Err(e)) if e.to_string().to_ascii_lowercase().contains("no such file") => {}
            _ => self.forget_session(host_id).await,
        }
        let lease = self.conns.acquire(host_id).await?;
        let h = lease.handle().await?;
        let out = crate::ssh::action_reply(exec(&h, &format!("rm -f -- {} 2>&1", shell_quote(remote)), Duration::from_secs(30)).await)?;
        if out.exit == Some(0) { Ok(()) } else { Err(Error::Other(out.stdout.trim().chars().take(200).collect())) }
    }

    /// Upload a local folder (recursively) into `remote_dir` as one transfer.
    pub async fn upload_dir(self: &Arc<Self>, host_id: &str, local: PathBuf, remote_dir: &str) -> Result<String> {
        let name = local
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| Error::Other("not a folder".into()))?;
        let id = new_id();
        let mut t = Transfer {
            id: id.clone(),
            host_id: host_id.to_string(),
            name: format!("{name}/"),
            upload: true,
            remote: format!("{}/{}", remote_dir.trim_end_matches('/'), name),
            bytes: 0,
            total: 0,
            state: TransferState::Running,
            upload_phase: Some("preparing".into()),
            retry_attempt: None,
            error: None,
        };
        let permit = self.transfer_slots.clone().try_acquire_owned()
            .map_err(|_| Error::Other("Four transfers are already running; wait for one to finish".into()))?;
        let cancel = self.register_upload(&id)?;
        let me = self.clone();
        self.emit(&t);
        tokio::spawn(async move {
            let _permit = permit;
            let mut recovery = None;
            let mut session = None;
            let result = me.upload_folder(local, &cancel, &mut t, &mut session, &mut recovery).await;
            t.upload_phase = None;
            match result {
                Ok(()) => t.state = TransferState::Done,
                Err(error) => {
                    t.state = if upload::stopped(&cancel) { TransferState::Cancelled } else { TransferState::Failed };
                    if let Some(conn) = session {
                        me.forget_upload_session(&t.host_id, &conn).await;
                    }
                    t.error = Some(match recovery {
                        Some(path) => format!("{error}. Partial recovery file may remain at {path}."),
                        None => error.to_string(),
                    });
                }
            }
            me.emit(&t);
            me.complete_upload(&t.id);
        });
        Ok(id)
    }

    async fn upload_folder(
        &self,
        local: PathBuf,
        cancel: &AtomicBool,
        t: &mut Transfer,
        session: &mut Option<Arc<Conn>>,
        recovery: &mut Option<String>,
    ) -> Result<()> {
        use upload::{cancellable, publish_if_running, stopped};

        // Get the total before sending files. Dropping the walk stops waiting on local I/O.
        let (dirs, files) = cancellable(cancel, async {
            let mut dirs = vec![String::new()];
            let mut files = Vec::new();
            let mut stack = vec![(local, String::new())];
            while let Some((dir, rel)) = stack.pop() {
                let mut rd = tokio::fs::read_dir(dir).await?;
                while let Some(entry) = rd.next_entry().await? {
                    let kind = entry.file_type().await?;
                    let name = entry.file_name();
                    let child_rel = if rel.is_empty() {
                        name.to_string_lossy().into_owned()
                    } else {
                        format!("{rel}/{}", name.to_string_lossy())
                    };
                    if kind.is_dir() {
                        dirs.push(child_rel.clone());
                        stack.push((entry.path(), child_rel));
                    } else if kind.is_file() {
                        files.push((entry.path(), child_rel, entry.metadata().await?.len()));
                    }
                }
            }
            Ok((dirs, files))
        }).await?;
        t.name.push_str(&format!(" ({} files)", files.len()));
        t.total = files.iter().map(|file| file.2).sum();
        self.emit(t);

        let conn = cancellable(cancel, self.conn(&t.host_id)).await?;
        *session = Some(conn.clone());
        cancellable(cancel, async {
            for dir in dirs {
                let path = if dir.is_empty() { t.remote.clone() } else { format!("{}/{dir}", t.remote) };
                if conn.s.metadata(&path).await.is_err() {
                    conn.s.create_dir(&path).await.map_err(sftp_err)?;
                }
            }
            Ok(())
        }).await?;

        let mut buffer = vec![0; CHUNK];
        let mut last = Instant::now();
        for (path, rel, _) in files {
            if stopped(cancel) {
                return Err(Error::Other("Upload cancelled".into()));
            }
            self.upload_stage(t, "uploading");
            let remote = format!("{}/{rel}", t.remote);
            let (staging, original, version) = cancellable(cancel, async {
                let mut src = tokio::fs::File::open(path).await?;
                let (staging, original) = prepare_upload(&conn, &remote).await?;
                let mut dst = open_folder_staging(&conn.s, &staging, recovery).await?;
                let owner = dst.metadata().await.map_err(sftp_err)?.uid
                    .ok_or_else(|| Error::Other("Missing upload staging owner".into()))?;
                let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
                let mut total = 0;
                loop {
                    let n = src.read(&mut buffer).await?;
                    if n == 0 {
                        break;
                    }
                    dst.write_all(&buffer[..n]).await?;
                    digest.update(&buffer[..n]);
                    total += n as u64;
                    t.bytes += n as u64;
                    if last.elapsed() >= PROGRESS_EVERY {
                        self.emit(t);
                        last = Instant::now();
                    }
                }
                dst.shutdown().await?;
                let version = upload::folder_stage_version(&conn, &staging, owner, total, upload::finish_hash(digest)).await?;
                Ok((staging, original, version))
            }).await?;
            publish_if_running(cancel, async {
                self.upload_stage(t, "publishing");
                let stage = upload::PublicationStage { version: &version, access: None };
                publish_upload(&conn, &staging, &remote, &original, Some(stage)).await
            }).await.map_err(|error| {
                if transport_failed(&error) {
                    Error::Ssh(format!("{error}. Publication of {remote} could not be confirmed"))
                } else {
                    error
                }
            })?;
            *recovery = None;
        }
        Ok(())
    }

    pub async fn download(self: &Arc<Self>, host_id: &str, remote: &str, local: PathBuf) -> Result<String> {
        let original = download::snapshot(&local).await?;
        let c = self.conn(host_id).await?;
        let r = c.s.metadata(remote).await;
        let meta = self.on_err(host_id, r).await?;
        let expected = meta.size.ok_or_else(|| Error::Other("Cannot verify remote download size".into()))?;
        let id = new_id();
        let mut t = Transfer {
            id: id.clone(),
            host_id: host_id.to_string(),
            name: remote.rsplit('/').next().unwrap_or(remote).to_string(),
            upload: false,
            remote: remote.to_string(),
            bytes: 0,
            total: expected,
            state: TransferState::Running,
            upload_phase: None,
            retry_attempt: None,
            error: None,
        };
        let me = self.clone();
        let remote = remote.to_string();
        let permit = self.transfer_slots.clone().try_acquire_owned()
            .map_err(|_| Error::Other("Four transfers are already running; wait for one to finish".into()))?;
        self.emit(&t);
        let cancel = Arc::new(AtomicBool::new(false));
        self.transfers.lock().insert(id.clone(), cancel.clone());
        tokio::spawn(async move {
            let _permit = permit;
            let mut recovery = None;
            let tmp = local.with_file_name(format!(".{}.{}.rookerypart", local.file_name().unwrap_or_default().to_string_lossy(), t.id));
            let copy = async {
                use sha2::{Digest, Sha256};
                let mut hash = Sha256::new();
                let mut src = c.s.open(&remote).await.map_err(sftp_err)?;
                download::check_source(&meta, &src.metadata().await.map_err(sftp_err)?, expected)?;
                let mut dst = open_download_staging(&tmp, &mut recovery).await?;
                let mut buf = vec![0u8; CHUNK];
                let mut last = Instant::now();
                loop {
                    let n = src.read(&mut buf).await?;
                    if n == 0 {
                        break;
                    }
                    dst.write_all(&buf[..n]).await?;
                    hash.update(&buf[..n]);
                    t.bytes += n as u64;
                    if last.elapsed() >= PROGRESS_EVERY {
                        me.emit(&t);
                        last = Instant::now();
                    }
                }
                dst.flush().await?;
                download::check_source(&meta, &src.metadata().await.map_err(sftp_err)?, t.bytes)?;
                download::check_source(&meta, &c.s.metadata(&remote).await.map_err(sftp_err)?, t.bytes)?;
                Ok((dst, hash.finalize().into()))
            };
            let copied: Result<_> = tokio::select! {
                biased;
                _ = upload::wait_for_cancel(&cancel) => Ok(None),
                result = copy => result.map(Some),
            };
            let res = match copied {
                Ok(Some((dst, digest))) => download::publish(&tmp, &local, original, &dst, digest, &cancel).await,
                Ok(None) => Ok(TransferState::Cancelled),
                Err(e) => {
                    me.sessions.lock().await.remove(&t.host_id);
                    Err(e)
                }
            };
            match res {
                Ok(TransferState::Cancelled) => {
                    t.state = TransferState::Cancelled;
                    t.error = Some(match recovery {
                        Some(path) => format!("Cancelled. Check staging path before recovery: {}", path.display()),
                        None => "Cancelled. Check beside the destination for a partial download".into(),
                    });
                }
                Ok(state) => t.state = state,
                Err(e) => {
                    t.state = TransferState::Failed;
                    t.error = Some(match &recovery {
                        Some(path) => format!("{e}. Check staging path before recovery: {}", path.display()),
                        None => e.to_string(),
                    });
                }
            }
            me.emit(&t);
            me.transfers.lock().remove(&t.id);
        });
        Ok(id)
    }

    pub fn cancel(&self, transfer_id: &str) {
        if let Some(cancel) = self.uploads.lock().running.get(transfer_id) {
            cancel.store(true, Ordering::SeqCst);
            return;
        }
        if let Some(cancel) = self.transfers.lock().get(transfer_id) {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    // --------------------------------------------------------- edit locally

    fn edit_key(host_id: &str, remote: &str) -> EditKey {
        (host_id.to_owned(), remote.to_owned())
    }

    #[cfg(test)]
    async fn upload_bytes(&self, host_id: &str, remote: &str, bytes: &[u8]) -> Result<()> {
        let c = self.conn(host_id).await?;
        let (staging, original) = prepare_upload(&c, remote).await?;
        let mut f = create_staging(&c, &staging).await?;
        f.write_all(bytes).await?;
        f.shutdown().await?;
        finish_upload(&c, &staging, remote, &original).await?;
        Ok(())
    }

    /// Read a small file into memory (e.g. a Laravel `.env`). `~/x` is relative to the home folder.
    pub async fn read_small(&self, host_id: &str, remote: &str, max: u64) -> Result<Vec<u8>> {
        let remote = remote.strip_prefix("~/").unwrap_or(remote);
        let c = self.conn(host_id).await?;
        let r = c.s.metadata(remote).await;
        let meta = self.on_err(host_id, r).await?;
        if meta.size.unwrap_or(0) > max {
            return Err(Error::Other(format!("{remote} is larger than {} KB", max / 1024)));
        }
        let mut f = c.s.open(remote).await.map_err(sftp_err)?;
        let mut data = Vec::new();
        f.read_to_end(&mut data).await?;
        Ok(data)
    }

    /// Reopen a local draft or download a new copy, then watch for saves.
    pub async fn edit_open(self: &Arc<Self>, host_id: &str, remote: &str) -> Result<PathBuf> {
        if !self.vault.lock().is_unlocked() {
            return Err(Error::VaultLocked);
        }
        if !remote.starts_with('/') || remote.ends_with('/') || remote.contains('\0') {
            return Err(Error::Other("Enter an absolute file path".into()));
        }
        let target = self.configured_edit_target(host_id)?;
        self.open_edit_with(host_id, remote, target.as_ref(), || self.read_edit_source(host_id, remote)).await
    }

    fn configured_edit_target(&self, host_id: &str) -> Result<Option<SshTarget>> {
        let host = self.db.get_host(host_id)?;
        let Some(known) = self.db.get_known_host(host_id)? else { return Ok(None) };
        let Some(identity) = self.db.resolve_identity_id(&host)? else { return Ok(None) };
        let username = self.db.get_identity(&identity)?.username;
        Ok(Some(SshTarget { address: host.address, port: host.port, username, fingerprint: known.fingerprint }))
    }

    async fn read_edit_source(&self, host_id: &str, remote: &str) -> Result<EditSource> {
        let c = self.conn(host_id).await?;
        let canonical_remote = self.on_err(host_id, c.s.canonicalize(remote).await).await?;
        let (bytes, mtime) = self.read_edit_bytes(&c, host_id, &canonical_remote).await?;
        Ok(EditSource { bytes, mtime, target: c.target.clone(), canonical_remote })
    }

    async fn read_edit_bytes(&self, c: &Conn, host_id: &str, remote: &str) -> Result<(Vec<u8>, Option<u32>)> {
        let r = c.s.metadata(remote).await;
        let meta = self.on_err(host_id, r).await?;
        if meta.size.unwrap_or(0) > EDIT_MAX_BYTES {
            return Err(Error::Other("file is larger than 20 MB — download it instead".into()));
        }
        let src = c.s.open(remote).await.map_err(sftp_err)?;
        let mut data = Vec::new();
        src.take(EDIT_MAX_BYTES + 1).read_to_end(&mut data).await?;
        if data.len() as u64 > EDIT_MAX_BYTES { return Err(Error::Other("file is larger than 20 MB — download it or use Database → Import".into())); }
        Ok((data, meta.mtime))
    }

    async fn open_edit_with<F>(
        self: &Arc<Self>,
        host_id: &str,
        remote: &str,
        target: Option<&SshTarget>,
        read: impl FnOnce() -> F,
    ) -> Result<PathBuf>
    where
        F: Future<Output = Result<EditSource>>,
    {
        let key = Self::edit_key(host_id, remote);
        let entry = self.edits.lock().entry(key.clone()).or_default().clone();
        let is_current = || self.edits.lock().get(&key).is_some_and(|current| Arc::ptr_eq(current, &entry));
        let watch = entry.get_or_try_init(|| async {
            let recovered = Draft::recover(&self.cache_dir, host_id, remote).await?;
            let draft = match recovered {
                Some(draft) => {
                    self.check_edit_target(&draft, target).await?;
                    draft
                }
                None => {
                    let source = read().await?;
                    if Some(&source.target) != target {
                        return Err(Error::Other("The live SSH session differs from the saved server. Reconnect and try again.".into()));
                    }
                    if !is_current() {
                        return Err(Error::Other("Local editing was stopped".into()));
                    }
                    Draft::create(&self.cache_dir, host_id, remote, source.target, source.canonical_remote, &source.bytes, source.mtime).await?
                }
            };
            if !is_current() {
                return Err(Error::Other("Local editing was stopped".into()));
            }
            self.watch_edit(host_id, remote, draft).await
        }).await;
        match watch {
            Ok(watch) if is_current() => {
                self.check_edit_target(&watch.draft, target).await?;
                let meta = watch.draft.metadata.lock().await;
                if watch.draft.pending(&meta).await? {
                    let state = if meta.conflict.is_some() { "conflict" } else { "pending" };
                    emit_edit(&self.events, host_id, remote, state, None);
                }
                if !is_current() {
                    return Err(Error::Other("Local editing was stopped".into()));
                }
                Ok(watch.draft.local.clone())
            }
            Ok(_) => Err(Error::Other("Local editing was stopped".into())),
            Err(error) => {
                let mut edits = self.edits.lock();
                if Arc::strong_count(&entry) == 2 && edits.get(&key).is_some_and(|current| Arc::ptr_eq(current, &entry)) {
                    edits.remove(&key);
                }
                Err(error)
            }
        }
    }

    async fn check_edit_target(&self, draft: &Draft, target: Option<&SshTarget>) -> Result<()> {
        if Some(&draft.metadata.lock().await.target) != target {
            return Err(edit_target_changed(draft));
        }
        Ok(())
    }

    async fn watch_edit(&self, host_id: &str, remote: &str, draft: Draft) -> Result<EditWatch> {
        let draft = Arc::new(draft);
        let mut last_local = Some(draft.modified().await?);
        let events = self.events.clone();
        let (host, rem, watched) = (host_id.to_string(), remote.to_string(), draft.clone());
        let task = tokio::spawn(async move {
            loop {
                tokio::time::sleep(EDIT_POLL).await;
                let now = watched.modified().await.ok();
                if now.is_none() || now == last_local {
                    continue;
                }
                last_local = now;
                let state = if watched.metadata.lock().await.conflict.is_some() { "conflict" } else { "pending" };
                emit_edit(&events, &host, &rem, state, None);
            }
        });
        Ok(EditWatch { task, draft })
    }

    async fn sync_edit(&self, host_id: &str, remote: &str, draft: &Draft, force: bool, confirmed: bool) -> Result<()> {
        let emit = |state, message| emit_edit(&self.events, host_id, remote, state, message);
        let res: Result<()> = async {
            if !self.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
            crate::git::require_confirmation(&self.db, host_id, confirmed)?;
            let mut meta = draft.metadata.lock().await;
            if self.configured_edit_target(host_id)?.as_ref() != Some(&meta.target) {
                return Err(edit_target_changed(draft));
            }
            if Draft::recover(&self.cache_dir, host_id, remote).await?.is_some_and(|other| other.local != draft.local) {
                return Err(Error::Other("A separate draft needs review. Reopen this file from Files.".into()));
            }
            let c = self.conn(host_id).await?;
            if c.target != meta.target {
                return Err(edit_target_changed(draft));
            }
            let (staging, original) = prepare_upload(&c, remote).await?;
            // Force only applies to the destination seen when the conflict was raised.
            if original == "missing" || (force && !meta.can_overwrite(&original)) {
                draft.note_conflict(&mut meta, &original).await?;
                emit("conflict", None);
                return Ok(());
            }
            let canonical = self.on_err(host_id, c.s.canonicalize(remote).await).await?;
            if canonical != meta.canonical_remote {
                return Err(Error::Other("The remote path now points to a different file location. The draft is still on this computer.".into()));
            }
            if !force {
                if meta.conflict.is_some() {
                    emit("conflict", None);
                    return Ok(());
                }
                let (bytes, mtime) = self.read_edit_bytes(&c, host_id, &canonical).await?;
                if mtime.is_none() || Baseline::new(&bytes, mtime) != meta.baseline {
                    draft.note_conflict(&mut meta, &original).await?;
                    emit("conflict", None);
                    return Ok(());
                }
            }
            let bytes = draft.read().await?;
            let mut f = create_staging(&c, &staging).await?;
            f.write_all(&bytes).await?;
            f.shutdown().await?;
            // Record the timestamp of the staged file. Reading the destination
            // after publishing could accidentally record another writer's version.
            let staged = self.on_err(host_id, c.s.metadata(&staging).await).await?;
            finish_upload(&c, &staging, remote, &original).await?;
            let mut updated = meta.clone();
            updated.baseline = Baseline::new(&bytes, staged.mtime);
            updated.conflict = None;
            draft.save_metadata(&updated).await.map_err(|error| {
                Error::Other(format!("The server received the upload, but Rookery could not update the local draft: {error}"))
            })?;
            *meta = updated;
            emit("uploaded", None);
            Ok(())
        }
        .await;
        if let Err(e) = &res {
            emit("error", Some(e.to_string()));
        }
        res
    }

    /// Upload the local copy now. `force` overwrites a file that changed on the server.
    pub async fn edit_upload(&self, host_id: &str, remote: &str, force: bool, confirmed: bool) -> Result<()> {
        let draft = {
            let edits = self.edits.lock();
            let w = edits
                .get(&Self::edit_key(host_id, remote))
                .and_then(|entry| entry.get())
                .ok_or_else(|| Error::NotFound("this file is not open for editing".into()))?;
            w.draft.clone()
        };
        self.sync_edit(host_id, remote, &draft, force, confirmed).await
    }

    pub fn edit_stop(&self, host_id: &str, remote: &str) {
        self.edits.lock().remove(&Self::edit_key(host_id, remote));
    }

    /// Server tab closed: stop edit watchers and drop the SFTP channel.
    pub async fn close(&self, host_id: &str) {
        self.edits.lock().retain(|(host, _), _| host != host_id);
        self.sessions.lock().await.remove(host_id);
    }
}

async fn open_download_staging(path: &Path, recovery: &mut Option<PathBuf>) -> Result<tokio::fs::File> {
    let file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(path).await?;
    *recovery = Some(path.to_owned());
    Ok(file)
}

pub(crate) async fn create_staging(c: &Conn, path: &str) -> Result<russh_sftp::client::fs::File> {
    open_staging(&c.s, path).await.map_err(sftp_err)
}

async fn open_folder_staging(sftp: &SftpSession, path: &str, recovery: &mut Option<String>) -> Result<russh_sftp::client::fs::File> {
    *recovery = Some(path.to_owned());
    open_staging(sftp, path).await.map_err(|error| {
        // Keep the candidate path only if the server may have created the file.
        if staging_create_rejected(&error) {
            *recovery = None;
        }
        sftp_err(error)
    })
}

fn staging_create_rejected(error: &russh_sftp::client::error::Error) -> bool {
    use russh_sftp::client::error::Error as SftpError;

    matches!(error, SftpError::Status(status) if matches!(status.status_code,
        StatusCode::NoSuchFile | StatusCode::PermissionDenied | StatusCode::Failure
        | StatusCode::BadMessage | StatusCode::OpUnsupported))
}

async fn open_staging(sftp: &SftpSession, path: &str) -> std::result::Result<russh_sftp::client::fs::File, russh_sftp::client::error::Error> {
    let mut attributes = FileAttributes::empty();
    attributes.permissions = Some(0o600);
    sftp.open_with_flags_and_attributes(path, OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE, attributes).await
}

pub(crate) async fn prepare_upload(c: &Conn, remote: &str) -> Result<(String, String)> {
    let original = upload_destination_version(c, remote).await?;
    if original != "missing" {
        original_destination_access(&original)?;
    }
    let parent = remote.rsplit_once('/').map(|(dir, _)| dir).unwrap_or(".");
    Ok((format!("{parent}/.rookery-{}.part", new_id()), original))
}

const UPLOAD_DESTINATION_VERSION_FORMAT: &str = "%u:%g:%a:%h:%s:%Y:%i|%y|%z";

fn original_destination_access(version: &str) -> Result<(u32, u32)> {
    let mut fields = version.split(':').skip(1);
    let gid = fields.next().and_then(|value| value.parse().ok());
    let mode = fields.next().and_then(|value| u32::from_str_radix(value, 8).ok());
    let (gid, mode) = gid.zip(mode).filter(|(_, mode)| *mode <= 0o7777)
        .ok_or_else(|| Error::Other("Could not verify the destination group and permissions".into()))?;
    if mode & 0o6000 != 0 {
        return Err(Error::Other("Cannot safely replace a setuid or setgid file. Choose another destination.".into()));
    }
    Ok((gid, mode))
}

async fn upload_destination_version(c: &Conn, remote: &str) -> Result<String> {
    let target = shell_quote(remote);
    let command = format!("if [ -e {target} ] || [ -L {target} ]; then [ -f {target} ] && [ ! -L {target} ] && [ \"$(stat -c %u -- {target})\" = \"$(id -u)\" ] && [ \"$(stat -c %h -- {target})\" = 1 ] || {{ echo 'Cannot safely replace this file; use the built-in editor or another destination'; exit 1; }}; stat -c '{UPLOAD_DESTINATION_VERSION_FORMAT}' -- {target}; else echo missing; fi");
    let result = exec(&c.handle, &command, Duration::from_secs(30)).await?;
    if result.exit.is_none() {
        return Err(Error::Ssh("The connection ended while checking the upload destination".into()));
    }
    if result.exit != Some(0) { return Err(Error::Other(result.stdout.trim().into())); }
    Ok(result.stdout.trim().into())
}

pub(crate) async fn finish_upload(c: &Conn, staging: &str, remote: &str, original: &str) -> Result<()> {
    publish_upload(c, staging, remote, original, None).await
}

fn unchanged_upload_destination(target: &str, original: &str) -> String {
    if original == "missing" {
        format!("[ ! -e {target} ] && [ ! -L {target} ]")
    } else {
        format!("[ ! -L {target} ] && [ \"$(stat -c '{UPLOAD_DESTINATION_VERSION_FORMAT}' -- {target})\" = {} ]", shell_quote(original))
    }
}

async fn publish_upload(c: &Conn, staging: &str, remote: &str, original: &str, stage: Option<upload::PublicationStage<'_>>) -> Result<()> {
    let (temp, target) = (shell_quote(staging), shell_quote(remote));
    let target_check = unchanged_upload_destination(&target, original);
    let stage_check = stage.map(|stage| format!("{} && ", stage.guard(&temp))).unwrap_or_default();
    let install = if original == "missing" {
        format!("ln -T -- {temp} {target} && rm -- {temp}")
    } else {
        // Use the checked values even if the target changes between commands. Set the group while private.
        let (gid, mode) = original_destination_access(original)?;
        format!("chgrp -- +{gid} {temp} && chmod -- {mode:o} {temp} && mv -fT -- {temp} {target}")
    };
    let command = format!("{stage_check}{target_check} && {install}");
    #[cfg(test)]
    let command = if c.swap_before_publication.swap(false, Ordering::Relaxed) {
        format!("mv -- {temp} {temp}.saved && printf swapped > {temp} || exit 1; {command}")
    } else {
        command
    };
    #[cfg(test)]
    let command = if c.delay_publication_reply.swap(false, Ordering::Relaxed) {
        format!("{command} && sleep 10")
    } else {
        command
    };
    let result = exec(&c.handle, &command, Duration::from_secs(30)).await?;
    if result.exit.is_none() {
        return Err(Error::Ssh("The connection ended without confirming publication".into()));
    }
    if result.exit != Some(0) {
        return Err(Error::Other(format!("Upload was staged but could not safely replace the destination. Check {staging} before retrying")));
    }
    Ok(())
}

fn edit_target_changed(draft: &Draft) -> Error {
    Error::Other(format!("This draft belongs to a different SSH server or login. The local copy is at {}", draft.local.display()))
}

fn emit_edit(events: &broadcast::Sender<CoreEvent>, host_id: &str, remote: &str, state: &str, message: Option<String>) {
    let message = message.or_else(|| match state {
        "pending" => Some("Local changes await upload. Review and upload from Files.".into()),
        "conflict" => Some("The file changed on the server since you opened it.".into()),
        _ => None,
    });
    let _ = events.send(CoreEvent::EditSync { host_id: host_id.into(), remote: remote.into(), state: state.into(), message });
}

fn local_edit_name(remote: &str) -> String {
    let mut name = String::new();
    for c in remote.rsplit('/').next().unwrap_or_default().chars() {
        let c = if c.is_control() || "<>:\"\\|?*".contains(c) { '_' } else { c };
        if name.len() + c.len_utf8() > 240 {
            break;
        }
        name.push(c);
    }
    let name = name.trim_end_matches([' ', '.']);
    if name.is_empty() {
        return "file".into();
    }
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    let dos_device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|suffix| {
            matches!(suffix, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        });
    if dos_device { format!("edit-{name}") } else { name.into() }
}

#[cfg(test)]
pub(crate) async fn exercise_staged_uploads(core: &crate::Core, host_id: &str) {
    let dir = format!("/tmp/rookery-test-{}", new_id());
    core.sftp.mkdir(host_id, &dir).await.unwrap();
    let remote = format!("{dir}/unicode-文件.txt");
    core.sftp.upload_bytes(host_id, &remote, b"original").await.unwrap();
    let c = core.sftp.conn(host_id).await.unwrap();
    assert_eq!(c.s.metadata(&remote).await.unwrap().permissions.unwrap() & 0o777, 0o600);
    let (staging, original) = prepare_upload(&c, &remote).await.unwrap();
    let mut file = create_staging(&c, &staging).await.unwrap();
    file.write_all(b"replacement").await.unwrap();
    file.shutdown().await.unwrap();
    assert_eq!(core.sftp.read_small(host_id, &remote, 100).await.unwrap(), b"original");
    assert!(create_staging(&c, &staging).await.is_err());
    finish_upload(&c, &staging, &remote, &original).await.unwrap();
    assert_eq!(core.sftp.read_small(host_id, &remote, 100).await.unwrap(), b"replacement");
    let (staging, original) = prepare_upload(&c, &remote).await.unwrap();
    let mut file = create_staging(&c, &staging).await.unwrap();
    file.write_all(b"stale").await.unwrap();
    file.shutdown().await.unwrap();
    core.sftp.upload_bytes(host_id, &remote, b"external change").await.unwrap();
    assert!(finish_upload(&c, &staging, &remote, &original).await.is_err());
    assert_eq!(core.sftp.read_small(host_id, &remote, 100).await.unwrap(), b"external change");
    let link = format!("{dir}/link");
    c.s.symlink(&remote, &link).await.unwrap();
    assert!(prepare_upload(&c, &link).await.is_err());
    let mut download = c.s.open(&remote).await.unwrap();
    let mut bytes = [0; 15];
    download.read_exact(&mut bytes[..8]).await.unwrap();
    core.sftp.forget_upload_session(host_id, &c).await;
    let reopened = core.sftp.conn(host_id).await.unwrap();
    assert!(!Arc::ptr_eq(&c, &reopened));
    download.read_exact(&mut bytes[8..]).await.unwrap();
    assert_eq!(&bytes, b"external change");
    drop(download);
    drop(reopened);
    core.connections.close(host_id).await;
    let renewed = core.sftp.conn(host_id).await.unwrap();
    assert!(!Arc::ptr_eq(&c, &renewed));
    assert_eq!(core.sftp.read_small(host_id, &remote, 100).await.unwrap(), b"external change");
    exercise_resumable_upload(core, host_id, &dir, true).await;
    exercise_resumable_upload(core, host_id, &dir, false).await;
    core.sftp.delete(host_id, &dir, true, true).await.unwrap();
    drop(c);
    drop(renewed);
    core.sftp.close(host_id).await;
}

#[cfg(test)]
async fn exercise_resumable_upload(core: &crate::Core, host_id: &str, remote_dir: &str, replace_stage: bool) {
    use sha2::{Digest, Sha256};

    let mut host = core.db.get_host(host_id).unwrap();
    let auto_reconnect = host.auto_reconnect;
    host.auto_reconnect = false;
    core.db.save_host(host.clone()).unwrap();

    let local_dir = tempfile::tempdir().unwrap();
    let local = local_dir.path().join("resume.bin");
    let bytes = vec![0x5a; 24 * 1024 * 1024];
    tokio::fs::write(&local, &bytes).await.unwrap();
    let digest = Sha256::digest(&bytes).into();
    let stage_path = format!("{remote_dir}/staging-{replace_stage}");
    let interruptions = if replace_stage { 1 } else { 2 };
    let (paused_tx, mut paused_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut interrupted = 0;
    let mut resumed = 0;
    let cancel = AtomicBool::new(false);
    let destination = UploadDestination::capture(&core.db, host_id).unwrap();
    let original_lease = Arc::new(core.connections.acquire(host_id).await.unwrap());
    let mut last_paused = None;
    let send = core.sftp.put_verified_file(&destination, &original_lease, &local, &stage_path, digest, &cancel, true, |event| {
        match event {
            UploadProgress::Checkpoint(offset) if interrupted < interruptions => {
                interrupted += 1;
                eprintln!("Interrupting SFTP after {offset} acknowledged bytes");
                tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(core.connections.close(host_id));
                });
            }
            UploadProgress::Paused(offset, _) => {
                last_paused = Some(offset);
                paused_tx.send(offset).unwrap();
            }
            UploadProgress::Sending(offset) if last_paused.is_some() => {
                let paused = last_paused.take().unwrap();
                assert!(offset > 0 && offset >= paused);
                resumed += 1;
            }
            _ => {}
        }
    });
    let sent = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::pin!(send);
        for interruption in 0..interruptions {
            let offset = tokio::select! {
                _ = &mut send => panic!("upload ended before the disconnect pause"),
                offset = paused_rx.recv() => offset.unwrap(),
            };
            assert!(offset >= upload::CHECKPOINT_BYTES && offset < bytes.len() as u64);
            eprintln!("SFTP upload paused at {offset} bytes. Reconnecting");
            if !replace_stage && interruption == 0 {
                if let Ok(container) = std::env::var("ROOKERY_TEST_RESTART_SSH_CONTAINER") {
                    assert!(container.starts_with("rookery-validation-") && container.ends_with("-ssh"));
                    let result = tokio::process::Command::new("docker")
                        .args(["restart", "--time", "1", &container]).output().await.unwrap();
                    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
                    eprintln!("Disposable SSH container restarted");
                }
            }
            loop {
                match core.connections.acquire(host_id).await {
                    Ok(_) => break,
                    Err(e) if e.is_ssh() => tokio::time::sleep(Duration::from_millis(250)).await,
                    Err(error) => panic!("reconnect failed: {error}"),
                }
            }
            eprintln!("SSH transport reconnected");
            if replace_stage {
                // Keep the same prefix, permissions and timestamps, but change the inode.
                let conn = core.sftp.conn(host_id).await.unwrap();
                let path = shell_quote(&stage_path);
                let swap = format!("mv -- {path} {path}.old && cp -p -- {path}.old {path}");
                assert_eq!(exec(&conn.handle, &swap, Duration::from_secs(10)).await.unwrap().exit, Some(0));
            }
        }
        send.await
    }).await.expect("the paused upload should resume after each reconnect");
    if replace_stage {
        assert!(sent.is_err(), "the upload resumed into a replacement file");
        assert_eq!(resumed, 0);
        let conn = core.sftp.conn(host_id).await.unwrap();
        let path = shell_quote(&stage_path);
        assert_eq!(exec(&conn.handle, &format!("cmp -- {path}.old {path}"), Duration::from_secs(10)).await.unwrap().exit, Some(0));
        host.auto_reconnect = auto_reconnect;
        core.db.save_host(host).unwrap();
        return;
    }
    assert!(sent.unwrap().is_some());
    assert_eq!((interrupted, resumed), (2, 2));
    eprintln!("Verified SFTP upload resumed");
    let staged = core.sftp.read_small(host_id, &stage_path, bytes.len() as u64).await.unwrap();
    assert_eq!(Sha256::digest(&staged)[..], digest);

    let mut events = core.subscribe_events();
    let id = core.sftp.upload(host_id, local, remote_dir).await.unwrap();
    let finished = tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            if let CoreEvent::Transfer { transfer } = events.recv().await.unwrap() {
                if transfer.id == id && matches!(transfer.state, TransferState::Done | TransferState::Failed | TransferState::Cancelled) {
                    break transfer;
                }
            }
        }
    }).await.expect("the verified upload should publish");
    assert_eq!(finished.state, TransferState::Done, "{:?}", finished.error);
    let published = core.sftp.read_small(host_id, &finished.remote, bytes.len() as u64).await.unwrap();
    assert_eq!(Sha256::digest(&published)[..], digest);
    crate::recovery_checks::exercise_downloads(core, host_id, &finished.remote, &bytes).await;
    host.auto_reconnect = auto_reconnect;
    core.db.save_host(host).unwrap();
}

#[cfg(test)]
mod guard_tests {
    use super::*;
    use crate::model::{EnvLabel, Host, RefreshSetting, StartView};

    fn test_edit_target() -> SshTarget {
        SshTarget { address: "server.example".into(), port: 22, username: "user".into(), fingerprint: "test-fingerprint".into() }
    }

    async fn open_test_edit<F>(sftp: &Arc<Sftp>, host: &str, remote: &str, read: impl FnOnce() -> F) -> Result<PathBuf>
    where
        F: Future<Output = Result<(Vec<u8>, u32)>>,
    {
        let target = test_edit_target();
        sftp.open_edit_with(host, remote, Some(&target), || async {
            let (bytes, mtime) = read().await?;
            Ok(EditSource { bytes, mtime: Some(mtime), target: target.clone(), canonical_remote: remote.into() })
        }).await
    }

    #[tokio::test]
    async fn edit_copies_isolate_remote_paths_and_keep_legacy_files() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let legacy = core.sftp.cache_dir.join("edit/host/_a_b/config.toml");
        tokio::fs::create_dir_all(legacy.parent().unwrap()).await.unwrap();
        tokio::fs::write(&legacy, b"legacy draft").await.unwrap();
        let unbound = core.sftp.cache_dir.join("edit-copies").join(new_id()).join("config.toml");
        tokio::fs::create_dir_all(unbound.parent().unwrap()).await.unwrap();
        tokio::fs::write(&unbound, b"unbound draft").await.unwrap();
        let first = open_test_edit(&core.sftp, "host", "/a/b/config.toml", || async { Ok((b"first".to_vec(), 1)) }).await.unwrap();
        let second = open_test_edit(&core.sftp, "host", "/a_b/config.toml", || async { Ok((b"second".to_vec(), 1)) }).await.unwrap();
        let third = open_test_edit(&core.sftp, "other", "/a/b/config.toml", || async { Ok((b"third".to_vec(), 1)) }).await.unwrap();
        assert_ne!(first, second);
        assert_ne!(first, third);
        assert_eq!(first.file_name().unwrap(), "config.toml");
        assert_eq!(tokio::fs::read(first).await.unwrap(), b"first");
        assert_eq!(tokio::fs::read(second).await.unwrap(), b"second");
        assert_eq!(tokio::fs::read(third).await.unwrap(), b"third");
        assert_eq!(tokio::fs::read(legacy).await.unwrap(), b"legacy draft");
        assert_eq!(tokio::fs::read(unbound).await.unwrap(), b"unbound draft");
    }

    #[tokio::test]
    async fn edit_copies_reopen_without_resetting_the_active_watch_or_draft() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let remote = "/draft.txt";
        let path = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
        let key = Sftp::edit_key("host", remote);
        let task = core.sftp.edits.lock().get(&key).unwrap().get().unwrap().task.id();
        tokio::fs::write(&path, b"unsaved draft").await.unwrap();
        let reopened = open_test_edit(&core.sftp, "host", remote, || async { Err(Error::Other("reopen does not need the server".into())) }).await.unwrap();
        let edits = core.sftp.edits.lock();
        let watch = edits.get(&key).unwrap().get().unwrap();
        assert_eq!(watch.task.id(), task);
        assert_eq!(watch.draft.metadata.try_lock().unwrap().baseline.mtime, Some(1));
        assert_eq!(reopened, path);
        drop(edits);
        assert_eq!(tokio::fs::read(path).await.unwrap(), b"unsaved draft");
    }

    #[tokio::test]
    async fn edit_copies_recover_a_pending_draft_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let remote = "/draft.txt";
        let path = {
            let core = crate::Core::init(dir.path()).unwrap();
            let path = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
            tokio::fs::write(&path, b"edited").await.unwrap();
            path
        };
        let core = crate::Core::init(dir.path()).unwrap();
        let mut events = core.events.subscribe();
        let reopened = open_test_edit(&core.sftp, "host", remote, || async { Err(Error::Other("recovery should not download".into())) }).await.unwrap();
        assert_eq!(reopened, path);
        assert_eq!(tokio::fs::read(path).await.unwrap(), b"edited");
        assert!(matches!(events.try_recv(), Ok(CoreEvent::EditSync { state, .. }) if state == "pending"));
    }

    #[tokio::test]
    async fn edit_copies_reject_oversized_local_replacements_without_losing_the_draft() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let remote = "/draft.txt";
        let path = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
        let key = Sftp::edit_key("host", remote);
        let draft = core.sftp.edits.lock().get(&key).unwrap().get().unwrap().draft.clone();
        let file = tokio::fs::File::create(&path).await.unwrap();
        file.set_len(EDIT_MAX_BYTES + 1).await.unwrap();
        assert!(draft.read().await.is_err());
        assert_eq!(file.metadata().await.unwrap().len(), EDIT_MAX_BYTES + 1);
    }

    #[tokio::test]
    async fn edit_copies_reopen_with_the_saved_conflict_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let remote = "/draft.txt";
        let path = {
            let core = crate::Core::init(dir.path()).unwrap();
            let path = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
            tokio::fs::write(&path, b"unsent draft").await.unwrap();
            let key = Sftp::edit_key("host", remote);
            let draft = core.sftp.edits.lock().get(&key).unwrap().get().unwrap().draft.clone();
            let mut metadata = draft.metadata.lock().await;
            draft.note_conflict(&mut metadata, "reviewed").await.unwrap();
            path
        };
        let core = crate::Core::init(dir.path()).unwrap();
        let mut events = core.events.subscribe();
        let reopened = open_test_edit(&core.sftp, "host", remote, || async { panic!("conflict recovery should not download") }).await.unwrap();
        assert_eq!(reopened, path);
        assert_eq!(tokio::fs::read(path).await.unwrap(), b"unsent draft");
        let key = Sftp::edit_key("host", remote);
        let draft = core.sftp.edits.lock().get(&key).unwrap().get().unwrap().draft.clone();
        let metadata = draft.metadata.lock().await;
        assert!(metadata.can_overwrite("reviewed"));
        assert!(!metadata.can_overwrite("later change"));
        assert!(!metadata.can_overwrite("missing"));
        assert!(matches!(events.try_recv(), Ok(CoreEvent::EditSync { state, .. }) if state == "conflict"));
    }

    #[tokio::test]
    async fn edit_copies_preserve_drafts_when_the_server_identity_changes() {
        let dir = tempfile::tempdir().unwrap();
        let remote = "/draft.txt";
        let path = {
            let core = crate::Core::init(dir.path()).unwrap();
            let path = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
            tokio::fs::write(&path, b"draft for original server").await.unwrap();
            path
        };
        let core = crate::Core::init(dir.path()).unwrap();
        let original = test_edit_target();
        for replacement in [
            SshTarget { fingerprint: "replacement-key".into(), ..original.clone() },
            SshTarget { username: "different-user".into(), ..original.clone() },
            SshTarget { port: 2222, ..original.clone() },
            SshTarget { address: "replacement.example".into(), ..original },
        ] {
            let error = core.sftp.open_edit_with("host", remote, Some(&replacement), || async { panic!("identity mismatch should not download") }).await.unwrap_err();
            assert!(error.to_string().contains("different SSH server or login"));
            assert_eq!(tokio::fs::read(&path).await.unwrap(), b"draft for original server");
        }
    }

    #[tokio::test]
    async fn edit_copies_preserve_ambiguous_drafts() {
        let dir = tempfile::tempdir().unwrap();
        let remote = "/draft.txt";
        let core = crate::Core::init(dir.path()).unwrap();
        let first = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
        core.sftp.edit_stop("host", remote);
        let second = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"new remote".to_vec(), 2)) }).await.unwrap();
        assert_ne!(first, second);
        core.sftp.edit_stop("host", remote);
        tokio::fs::write(&first, b"first draft").await.unwrap();
        tokio::fs::write(&second, b"second draft").await.unwrap();
        let error = open_test_edit(&core.sftp, "host", remote, || async { panic!("ambiguous drafts should not download") }).await.unwrap_err();
        assert!(error.to_string().contains("Multiple local drafts"));
        assert_eq!(tokio::fs::read(first).await.unwrap(), b"first draft");
        assert_eq!(tokio::fs::read(second).await.unwrap(), b"second draft");
    }

    #[tokio::test]
    async fn edit_copies_preserve_an_interrupted_first_download() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let remote = "/draft.txt";
        let path = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
        core.sftp.edit_stop("host", remote);
        let bucket = path.ancestors().nth(3).unwrap();
        let interrupted = bucket.join(format!(".creating-{}", new_id()));
        tokio::fs::create_dir(&interrupted).await.unwrap();
        let interrupted_file = interrupted.join("partial");
        tokio::fs::write(&interrupted_file, b"partial").await.unwrap();
        let reopened = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"fresh".to_vec(), 2)) }).await.unwrap();
        assert_ne!(reopened, path);
        assert_eq!(tokio::fs::read(reopened).await.unwrap(), b"fresh");
        assert_eq!(tokio::fs::read(interrupted_file).await.unwrap(), b"partial");
        assert_eq!(tokio::fs::read(path).await.unwrap(), b"remote");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn edit_copies_reject_a_symlink_in_the_saved_path() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let remote = "/draft.txt";
        let path = open_test_edit(&core.sftp, "host", remote, || async { Ok((b"remote".to_vec(), 1)) }).await.unwrap();
        core.sftp.edit_stop("host", remote);
        let untracked = dir.path().join("untracked.txt");
        tokio::fs::write(&untracked, b"unrelated contents").await.unwrap();
        let original = path.with_extension("original");
        tokio::fs::rename(&path, &original).await.unwrap();
        tokio::fs::symlink(&untracked, &path).await.unwrap();
        let error = open_test_edit(&core.sftp, "host", remote, || async { panic!("unsafe drafts should not download") }).await.unwrap_err();
        assert!(error.to_string().contains("Could not verify the local editing copy"));
        assert_eq!(tokio::fs::read(untracked).await.unwrap(), b"unrelated contents");
        assert_eq!(tokio::fs::read(original).await.unwrap(), b"remote");
        assert!(tokio::fs::symlink_metadata(path).await.unwrap().is_symlink());
    }

    #[tokio::test]
    async fn edit_copies_concurrent_first_opens_share_one_download() {
        use std::sync::atomic::AtomicUsize;
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let calls = AtomicUsize::new(0);
        let read = || async {
            calls.fetch_add(1, Ordering::Relaxed);
            tokio::task::yield_now().await;
            Ok((b"remote".to_vec(), 1))
        };
        let (first, second) = tokio::join!(
            open_test_edit(&core.sftp, "host", "/draft.txt", read),
            open_test_edit(&core.sftp, "host", "/draft.txt", read),
        );
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert_eq!(first.unwrap(), second.unwrap());
        assert_eq!(core.sftp.edits.lock().len(), 1);
    }

    #[test]
    fn edit_copies_keep_a_portable_filename() {
        for (remote, expected) in [
            ("/root/.env", ".env"),
            ("/root/my file.json", "my file.json"),
            ("/root/..", "file"),
            ("/root/a:b\\file.json", "a_b_file.json"),
            ("/root/NUL.txt", "edit-NUL.txt"),
            ("/root/LPT¹.log", "edit-LPT¹.log"),
        ] {
            assert_eq!(local_edit_name(remote), expected);
        }
    }

    #[test]
    fn new_names_allow_no_extension_and_dot_files_only() {
        for ok in ["Dockerfile", "Makefile", ".env", "a.b.c", "файл", "with space"] {
            assert!(check_new_name(ok).is_ok(), "{ok}");
        }
        for bad in ["", ".", "..", "a/b", "a\\b", "a\0", " lead", "trail "] {
            assert!(check_new_name(bad).is_err(), "{bad:?}");
        }
        assert!(check_new_path("/srv/app/Dockerfile").is_ok());
        assert!(check_new_path("relative/x").is_err());
        assert!(check_new_path("/srv/app/").is_err());
    }

    #[tokio::test]
    async fn archive_rejects_bad_input_before_connecting() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        for (path, name, mode) in [("/", "x.zip", "zip"), ("rel", "x.zip", "zip"), ("/a", "../x", "zip"), ("/a", "x", "rm -rf"), ("/a", "", "unzip")] {
            assert!(core.sftp.archive("h", path, name, mode, "job").await.is_err());
        }
        assert!(core.connections.all_info().is_empty());
        core.sftp.archive_cancel("unknown");
    }

    #[tokio::test]
    async fn folder_upload_rejects_new_work_during_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        core.vault.lock().create("test master").unwrap();
        core.sftp.stop_uploads();
        let result = core.sftp.upload_dir("host", dir.path().into(), "/remote").await;
        assert!(matches!(result, Err(Error::VaultLocked)), "{result:?}");
        assert!(core.sftp.transfer_status().is_empty());
    }

    #[tokio::test]
    async fn last_upload_wakes_all_shutdown_waiters_after_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        core.vault.lock().create("test master").unwrap();
        let sftp = &core.sftp;
        sftp.register_upload("first").unwrap();
        let id = sftp.upload_dir("host", dir.path().into(), "/remote").await.unwrap();
        sftp.stop_uploads();
        sftp.begin_upload_exit();
        let lock = sftp.wait_uploads(Duration::from_secs(2));
        let exit = sftp.wait_uploads(Duration::from_secs(2));
        tokio::pin!(lock, exit);
        tokio::select! {
            biased;
            _ = &mut lock => panic!("lock returned before cleanup"),
            _ = &mut exit => panic!("exit returned before cleanup"),
            _ = std::future::ready(()) => {}
        }
        sftp.complete_upload("first");
        tokio::select! {
            biased;
            _ = &mut lock => panic!("lock returned with an upload pending"),
            _ = &mut exit => panic!("exit returned with an upload pending"),
            _ = std::future::ready(()) => {}
        }
        let mut events = core.subscribe_events();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let CoreEvent::Transfer { transfer } = events.recv().await.unwrap() {
                    if transfer.id == id && transfer.state == TransferState::Cancelled {
                        break;
                    }
                }
            }
        }).await.unwrap();
        assert!(!sftp.has_uploads());
        tokio::select! {
            biased;
            _ = async { tokio::join!(lock, exit); } => {}
            _ = std::future::ready(()) => panic!("shutdown still waiting after upload cleanup"),
        }
    }

    #[tokio::test]
    async fn folder_upload_can_be_cancelled_before_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        core.vault.lock().create("test master").unwrap();
        let id = core.sftp.upload_dir("host", dir.path().into(), "/remote").await.unwrap();
        assert!(core.sftp.has_uploads());
        let transfer = core.sftp.transfer_status().into_iter().find(|t| t.id == id).unwrap();
        assert_eq!(transfer.upload_phase.as_deref(), Some("preparing"));
        core.sftp.cancel(&id);
        core.sftp.wait_uploads(Duration::from_secs(2)).await;
        assert!(!core.sftp.has_uploads());
        let transfer = core.sftp.transfer_status().into_iter().find(|t| t.id == id).unwrap();
        assert_eq!(transfer.state, TransferState::Cancelled);
        assert!(core.connections.all_info().is_empty());
    }

    #[tokio::test]
    async fn folder_upload_cancels_while_waiting_to_connect_after_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        core.vault.lock().create("test master").unwrap();
        let local = dir.path().join("folder");
        tokio::fs::create_dir(&local).await.unwrap();
        tokio::fs::write(local.join("data"), b"example").await.unwrap();
        let sessions = core.sftp.sessions.lock().await;
        let mut events = core.subscribe_events();
        let id = core.sftp.upload_dir("host", local, "/remote").await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let CoreEvent::Transfer { transfer } = events.recv().await.unwrap() {
                    if transfer.id == id && transfer.total == 7 {
                        break;
                    }
                }
            }
        }).await.unwrap();
        core.sftp.cancel(&id);
        core.sftp.wait_uploads(Duration::from_secs(2)).await;
        drop(sessions);
        assert!(!core.sftp.has_uploads());
        let transfer = core.sftp.transfer_status().into_iter().find(|t| t.id == id).unwrap();
        assert_eq!(transfer.state, TransferState::Cancelled);
        assert!(core.connections.all_info().is_empty());
    }

    #[tokio::test]
    async fn folder_upload_lock_drains_work_before_reporting_locked() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        core.vault.lock().create("test master").unwrap();
        let id = core.sftp.upload_dir("host", dir.path().into(), "/remote").await.unwrap();
        assert!(core.sftp.has_uploads());
        core.lock(false).await;
        assert!(!core.sftp.has_uploads());
        let transfer = core.sftp.transfer_status().into_iter().find(|t| t.id == id).unwrap();
        assert_eq!(transfer.state, TransferState::Cancelled);
        let result = core.sftp.upload_dir("host", dir.path().into(), "/remote").await;
        assert!(matches!(result, Err(Error::VaultLocked)), "{result:?}");

        core.vault.lock().unlock_master("test master").unwrap();
        let id = core.sftp.upload_dir("host", dir.path().into(), "/remote").await.unwrap();
        core.sftp.cancel(&id);
        core.sftp.wait_uploads(Duration::from_secs(2)).await;
        assert!(!core.sftp.has_uploads());
    }

    #[tokio::test]
    async fn folder_upload_exit_admission_stays_closed_after_vault_reopens() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        core.vault.lock().create("test master").unwrap();
        let id = core.sftp.upload_dir("host", dir.path().into(), "/remote").await.unwrap();
        core.sftp.begin_upload_exit();
        core.lock(false).await;
        core.vault.lock().unlock_master("test master").unwrap();
        let result = core.sftp.upload_dir("host", dir.path().into(), "/remote").await;
        assert!(matches!(result, Err(Error::VaultLocked)), "{result:?}");
        let transfer = core.sftp.transfer_status().into_iter().find(|t| t.id == id).unwrap();
        assert_eq!(transfer.state, TransferState::Cancelled);
        assert!(!core.sftp.has_uploads());
    }

    #[tokio::test]
    async fn download_staging_only_reports_recovery_after_exclusive_creation() {
        let dir = tempfile::tempdir().unwrap();
        let sentinel = dir.path().join(".notes.collision.rookerypart");
        tokio::fs::write(&sentinel, b"other transfer").await.unwrap();
        let mut recovery = None;
        assert!(open_download_staging(&sentinel, &mut recovery).await.is_err());
        assert_eq!(tokio::fs::read(&sentinel).await.unwrap(), b"other transfer");
        assert_eq!(recovery, None);

        let owned = dir.path().join(".notes.owned.rookerypart");
        let mut staging = open_download_staging(&owned, &mut recovery).await.unwrap();
        staging.write_all(b"partial download").await.unwrap();
        staging.shutdown().await.unwrap();
        assert_eq!(recovery.as_deref(), Some(owned.as_path()));
        assert_eq!(tokio::fs::read(owned).await.unwrap(), b"partial download");
    }

    #[tokio::test]
    async fn folder_upload_exclusive_creation_preserves_an_unrelated_file() {
        use russh_sftp::protocol::Handle;

        struct StagingCollision(PathBuf);

        impl russh_sftp::server::Handler for StagingCollision {
            type Error = StatusCode;

            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }

            async fn open(&mut self, _: u32, name: String, flags: OpenFlags, _: FileAttributes) -> std::result::Result<Handle, Self::Error> {
                assert_eq!(name, "/remote/.rookery-collision.part");
                assert!(flags.contains(OpenFlags::CREATE | OpenFlags::EXCLUDE));
                let error = std::fs::OpenOptions::new().write(true).create_new(true).open(&self.0).unwrap_err();
                assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
                Err(StatusCode::Failure)
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let sentinel = dir.path().join("sentinel");
        std::fs::write(&sentinel, b"other transfer").unwrap();
        let (client, server) = tokio::io::duplex(4096);
        russh_sftp::server::run(server, StagingCollision(sentinel.clone())).await;
        let sftp = SftpSession::new(client).await.unwrap();
        let mut recovery = None;
        assert!(open_folder_staging(&sftp, "/remote/.rookery-collision.part", &mut recovery).await.is_err());
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"other transfer");
        assert_eq!(recovery, None);
    }

    #[tokio::test]
    async fn folder_upload_publication_keeps_lock_and_exit_waiting_for_the_reply() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        core.vault.lock().create("test master").unwrap();

        let cancel = core.sftp.register_upload("publishing").unwrap();
        let (started, publishing) = tokio::sync::oneshot::channel();
        let (reply, response) = tokio::sync::oneshot::channel();
        let sftp = core.sftp.clone();
        let transfer = tokio::spawn(async move {
            let result = upload::publish_if_running(&cancel, async {
                started.send(()).unwrap();
                response.await.unwrap();
                Ok(())
            }).await;
            sftp.complete_upload("publishing");
            result
        });
        publishing.await.unwrap();

        assert!(core.begin_transfer_exit());
        let exiting = core.wait_for_transfers();
        let locking = core.lock(true);
        tokio::pin!(exiting, locking);
        tokio::select! {
            biased;
            _ = &mut exiting => panic!("exit completed during publication"),
            _ = &mut locking => panic!("lock cleanup completed during publication"),
            _ = tokio::task::yield_now() => {}
        }
        assert!(core.sftp.has_uploads());
        assert!(!core.vault.lock().is_unlocked());
        reply.send(()).unwrap();
        assert!(transfer.await.unwrap().is_ok());
        tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(exiting, locking);
        }).await.unwrap();
        assert!(!core.sftp.has_uploads());

        core.vault.lock().unlock_master("test master").unwrap();
        let result = core.sftp.upload_dir("host", dir.path().to_owned(), "/remote").await;
        assert!(matches!(result, Err(Error::VaultLocked)), "{result:?}");
    }

    #[tokio::test]
    async fn external_upload_uses_saved_environment_and_lock_before_connecting() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let mut host = core.db.save_host(Host {
            id: String::new(), group_id: None, name: "server".into(), address: "unreachable.invalid".into(), port: 22,
            env_label: EnvLabel::Dev, tags: vec![], identity_id: None, jump_host_id: None, theme: None,
            start_view: StartView::Terminal, start_folder: None, auto_reconnect: false, keepalive_s: 30, terminal_mode: Default::default(), restore_terminals: true,
            log_session: false, refresh: RefreshSetting::default(), sort: 0, created_at: 0, updated_at: 0,
        }).unwrap();
        let remote = "/remote";
        let draft = Arc::new(Draft::create(&core.sftp.cache_dir, &host.id, remote, test_edit_target(), remote.into(), b"original", Some(1)).await.unwrap());
        let local = draft.local.clone();
        tokio::fs::write(&local, "local changes").await.unwrap();
        assert!(matches!(core.sftp.sync_edit(&host.id, remote, &draft, false, true).await, Err(Error::VaultLocked)));
        core.vault.lock().create("test master").unwrap();
        host.env_label = EnvLabel::Prod;
        core.db.save_host(host.clone()).unwrap();
        let error = core.sftp.sync_edit(&host.id, remote, &draft, false, false).await.unwrap_err();
        assert!(error.to_string().contains("production"));
        let error = core.sftp.sync_edit(&host.id, remote, &draft, true, true).await.unwrap_err();
        assert!(error.to_string().contains("different SSH server or login"));
        assert!(core.connections.all_info().is_empty());
        let watch = EditWatch { task: tokio::spawn(std::future::pending()), draft };
        core.sftp.edits.lock().insert(Sftp::edit_key(&host.id, "/remote"), Arc::new(OnceCell::new_with(Some(watch))));
        core.lock(false).await;
        assert!(core.sftp.edits.lock().contains_key(&Sftp::edit_key(&host.id, "/remote")));
        assert_eq!(tokio::fs::read_to_string(local).await.unwrap(), "local changes");
        assert!(core.connections.all_info().is_empty());
        core.sftp.edit_stop(&host.id, "/remote");
    }
}
