use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use ring::digest::{digest, SHA256};
use tokio::io::AsyncWriteExt;
use tokio::sync::OwnedMutexGuard;

use super::patch::{self, PatchBase, PatchFormat, PatchMetadata, PatchRange};
use super::{check_path, folder_command, run, GitDiff, GitStatus, OUTPUT_LIMIT};
use crate::db::Db;
use crate::model::EnvLabel;
use crate::sftp::{Sftp, UploadDestination, UploadProgress};
use crate::ssh::{self, ConnectionManager, SshHandle};
use crate::terminal::shell_quote;
use crate::vault::Vault;
use crate::{new_id, Error, Result};

const REVIEW_LIFETIME: Duration = Duration::from_secs(15 * 60);
const MAX_REVIEWS: usize = 32;
const MAX_BLOB_BATCH: usize = 256;
const BLOB_RECORD_OVERHEAD: usize = 128;
const SAFE_GIT: &str = "export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_ALLOW_PROTOCOL=; git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c submodule.recurse=false -c protocol.allow=never \"$@\"; };";
const CHECK_CONFIG: &str = r#"
git config --list >/dev/null || exit 1
if git config --get-regexp '^filter\..*\.(clean|smudge|process|required)$' >/dev/null; then
    printf 'This repository uses Git filters. Review and apply this patch in the terminal.' >&2
    exit 1
fi
if [ "$(git config --bool --get commit.gpgSign)" = true ] || [ "$(git config --bool --get merge.verifySignatures)" = true ]; then
    printf 'This repository requires signing or signature verification. Apply this patch in the terminal.' >&2
    exit 1
fi
"#;

#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub enum GitReviewInput {
    Compare {
        source_folder: String,
        source_tip: String,
    },
    Upload {
        path: String,
        message: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub enum GitReviewState {
    Preparing,
    Uploading,
    Paused,
    Checking,
    Ready,
    Applying,
    CheckingApply,
    Applied,
    Failed,
    Cancelled,
}

impl GitReviewState {
    fn running(self) -> bool {
        matches!(
            self,
            Self::Preparing
                | Self::Uploading
                | Self::Paused
                | Self::Checking
                | Self::Applying
                | Self::CheckingApply
        )
    }
}

#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct GitReview {
    pub id: String,
    pub host_id: String,
    pub host_name: String,
    pub production: bool,
    pub root: String,
    pub branch: String,
    pub base: String,
    pub tip: Option<String>,
    pub source: Option<PatchRange>,
    pub declared_base: Option<String>,
    pub requires_message: bool,
    pub state: GitReviewState,
    pub message: Option<String>,
    #[ts(type = "number")]
    pub bytes: u64,
    #[ts(type = "number")]
    pub total: u64,
    pub commits: Vec<GitReviewCommit>,
    pub files: Vec<GitReviewFile>,
}

#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct GitReviewCommit {
    pub oid: String,
    pub author: String,
    pub subject: String,
    #[ts(type = "number")]
    pub time: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct GitReviewFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: GitReviewFileStatus,
    pub mode_changed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub enum GitReviewFileStatus {
    Added,
    Deleted,
    Modified,
    Renamed,
}

#[derive(Clone)]
struct ReviewEntry {
    review: GitReview,
    destination: UploadDestination,
    cancel: Arc<AtomicBool>,
    scratch: Option<String>,
    changes: Vec<Vec<GitReviewFile>>,
    expires: Instant,
}

pub struct GitPatchReviews {
    db: Arc<Db>,
    conns: Arc<ConnectionManager>,
    sftp: Arc<Sftp>,
    vault: Arc<Mutex<Vault>>,
    entries: Mutex<HashMap<String, ReviewEntry>>,
    stopping: AtomicBool,
    cleaning: AtomicUsize,
}

impl GitPatchReviews {
    pub fn new(
        db: Arc<Db>,
        conns: Arc<ConnectionManager>,
        sftp: Arc<Sftp>,
        vault: Arc<Mutex<Vault>>,
    ) -> Self {
        Self {
            db,
            conns,
            sftp,
            vault,
            entries: Mutex::new(HashMap::new()),
            stopping: AtomicBool::new(false),
            cleaning: AtomicUsize::new(0),
        }
    }

    fn check_open(&self) -> Result<()> {
        if self.stopping.load(Ordering::SeqCst) || !self.vault.lock().is_unlocked() {
            return Err(Error::VaultLocked);
        }
        Ok(())
    }

    pub async fn lock_repository(&self, host_id: &str) -> Result<OwnedMutexGuard<()>> {
        self.check_open()?;
        let guard = super::host_write_lock(host_id).await;
        self.check_open()?;
        Ok(guard)
    }

    pub fn start(
        self: &Arc<Self>,
        host_id: String,
        folder: String,
        input: GitReviewInput,
    ) -> Result<String> {
        self.check_open()?;
        let host = self.db.get_host(&host_id)?;
        let destination = UploadDestination::capture(&self.db, &host_id)?;
        let id = new_id();
        let entry = ReviewEntry {
            review: GitReview {
                id: id.clone(),
                host_id,
                host_name: host.name,
                production: host.env_label == EnvLabel::Prod,
                root: folder,
                branch: String::new(),
                base: String::new(),
                tip: None,
                source: None,
                declared_base: None,
                requires_message: false,
                state: GitReviewState::Preparing,
                message: None,
                bytes: 0,
                total: 0,
                commits: Vec::new(),
                files: Vec::new(),
            },
            destination,
            cancel: Arc::new(AtomicBool::new(false)),
            scratch: None,
            changes: Vec::new(),
            expires: Instant::now() + REVIEW_LIFETIME,
        };
        {
            let mut entries = self.entries.lock();
            self.check_open()?;
            entries.retain(|_, entry| {
                entry.scratch.is_some()
                    || entry.review.state.running()
                    || entry.expires > Instant::now()
            });
            if entries.len() >= MAX_REVIEWS {
                return Err(problem(
                    "Too many patch reviews. Dismiss a finished review and try again.",
                ));
            }
            entries.insert(id.clone(), entry.clone());
        }
        let service = self.clone();
        tokio::spawn(async move {
            let result = service.prepare(&entry, input).await;
            if let Err(error) = result {
                let cancelled = entry.cancel.load(Ordering::SeqCst);
                service
                    .finish(
                        &entry.review.id,
                        if cancelled {
                            GitReviewState::Cancelled
                        } else {
                            GitReviewState::Failed
                        },
                        (!cancelled).then(|| error.to_string()),
                    )
                    .await;
            }
        });
        Ok(id)
    }

    fn entry(&self, id: &str) -> Result<ReviewEntry> {
        self.entries.lock().get(id).cloned().ok_or_else(|| {
            problem("This patch review is no longer available. Start a fresh review.")
        })
    }

    fn update(&self, id: &str, change: impl FnOnce(&mut ReviewEntry)) {
        if let Some(entry) = self.entries.lock().get_mut(id) {
            change(entry);
        }
    }

    pub fn status(&self, id: &str) -> Result<GitReview> {
        self.check_open()?;
        Ok(self.entry(id)?.review)
    }

    async fn prepare(self: &Arc<Self>, item: &ReviewEntry, input: GitReviewInput) -> Result<()> {
        let id = &item.review.id;
        let host = &item.review.host_id;
        let lease = self.conns.acquire(host).await?;
        self.check_destination(item)?;
        let handle = lease.handle().await?;
        let status = safe_status(&handle, &item.review.root, None).await?;
        let head = checked_head(&status)?;
        if status.branch.is_empty() || status.branch == "(detached)" || status.branch == "HEAD" {
            return Err(problem(
                "Check out the target branch on the server before reviewing a patch.",
            ));
        }
        let root = status.root.clone();
        self.update(id, |entry| {
            entry.review.root = root.clone();
            entry.review.branch = status.branch.clone();
            entry.review.base = head.oid.clone();
        });

        let (metadata, bytes, message, source) = match input {
            GitReviewInput::Compare {
                source_folder,
                source_tip,
            } => {
                let base = PatchBase {
                    commit: head.oid.clone(),
                    tree: Some(head.tree.clone()),
                };
                let (range, bytes) = patch::generate(&source_folder, &source_tip, &base).await?;
                let metadata = PatchMetadata {
                    format: PatchFormat::Series,
                    base_commit: Some(range.base.clone()),
                    base_tree: Some(range.base_tree.clone()),
                    tip_tree: Some(range.tip_tree.clone()),
                };
                (metadata, bytes, None, Some(range))
            }
            GitReviewInput::Upload { path, message } => {
                let (metadata, bytes) = patch::read_upload(&path).await?;
                if metadata.format == PatchFormat::Plain
                    && message.as_ref().is_none_or(|m| m.trim().is_empty())
                {
                    self.update(id, |entry| entry.review.requires_message = true);
                    return Err(problem("Enter a commit message for this plain patch."));
                }
                (metadata, bytes, message, None)
            }
        };
        validate_base(&metadata, &head.oid, &head.tree)?;
        if message
            .as_ref()
            .is_some_and(|m| m.len() > 4096 || m.contains('\0'))
        {
            return Err(problem(
                "Enter a commit message of at most 4096 bytes without NUL characters.",
            ));
        }
        self.update(id, |entry| {
            entry.review.source = source;
            entry.review.declared_base =
                metadata.base_commit.clone().or(metadata.base_tree.clone());
        });

        self.check_destination(item)?;
        check_policy(&handle, &root).await?;
        let scratch = make_scratch(&handle, id).await?;
        self.update(id, |entry| entry.scratch = Some(scratch.clone()));
        self.check_destination(item)?;
        let uploaded = format!("{scratch}/incoming.patch");
        let local = LocalPatch::write(id, &bytes).await?;
        let checksum = digest(&SHA256, &bytes)
            .as_ref()
            .try_into()
            .expect("SHA-256 has a fixed length");
        self.update(id, |entry| {
            entry.review.state = GitReviewState::Uploading;
            entry.review.total = bytes.len() as u64;
        });
        let verified = self
            .sftp
            .put_verified_file(
                host,
                &local.0,
                &uploaded,
                checksum,
                &item.cancel,
                |progress| {
                    self.update(id, |entry| match progress {
                        UploadProgress::Sending(bytes) => {
                            entry.review.bytes = bytes;
                            entry.review.state = GitReviewState::Uploading;
                        }
                        UploadProgress::Paused(bytes) => {
                            entry.review.bytes = bytes;
                            entry.review.state = GitReviewState::Paused;
                        }
                        UploadProgress::Verifying => {
                            entry.review.state = GitReviewState::Checking;
                        }
                    });
                },
            )
            .await?;
        if !verified {
            return Err(problem("Patch upload cancelled."));
        }
        self.check_destination(item)?;
        let handle = lease.handle().await?;
        let worktree = format!("{scratch}/review");
        let add = format!(
            "git worktree add --quiet --detach {} {}",
            shell_quote(&worktree),
            shell_quote(&head.oid)
        );
        repo_run(&handle, &root, &format!("{CHECK_CONFIG}\n{add}"), 25).await?;
        let command = match metadata.format {
            PatchFormat::Plain => format!(
                "git apply --index --whitespace=nowarn -- {} && git commit --quiet -m {}",
                shell_quote(&uploaded),
                shell_quote(message.as_deref().unwrap_or_default().trim()),
            ),
            PatchFormat::Series => format!(
                "git am --no-verify --no-3way --patch-format=mbox --whitespace=nowarn -- {}",
                shell_quote(&uploaded),
            ),
        };
        repo_run(&handle, &worktree, &command, 25).await?;
        self.check_destination(item)?;
        let prepared = safe_status(&handle, &worktree, None).await?;
        let tip = checked_head(&prepared)?.clone();
        if metadata
            .tip_tree
            .as_ref()
            .is_some_and(|expected| expected != &tip.tree)
        {
            return Err(problem("The prepared files differ from the exported source. The server branch was not updated."));
        }
        if tip.tree == head.tree {
            return Err(problem("No changes to apply."));
        }
        let mut blobs = BlobChecks::default();
        let files = files_at(&handle, &root, &head.oid, &tip.oid, &mut blobs).await?;
        let commits = commits_at(&handle, &root, &head.oid, &tip.oid).await?;
        let mut changes = Vec::with_capacity(commits.len());
        let mut previous = &head.oid;
        for commit in &commits {
            self.check_destination(item)?;
            changes.push(files_at(&handle, &root, previous, &commit.oid, &mut blobs).await?);
            previous = &commit.oid;
        }
        blobs.verify(self, item, &handle, &root).await?;
        {
            let mut entries = self.entries.lock();
            if item.cancel.load(Ordering::SeqCst) || self.stopping.load(Ordering::SeqCst) {
                return Err(problem("Patch review cancelled."));
            }
            let entry = entries
                .get_mut(id)
                .ok_or_else(|| problem("Patch review cancelled."))?;
            entry.review.tip = Some(tip.oid);
            entry.review.commits = commits;
            entry.review.files = files;
            entry.changes = changes;
            entry.review.state = GitReviewState::Ready;
            entry.expires = Instant::now() + REVIEW_LIFETIME;
        }
        let service = Arc::downgrade(self);
        let id = id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(REVIEW_LIFETIME).await;
            if let Some(service) = service.upgrade() {
                let _ = service.cancel_ready(&id, true);
            }
        });
        Ok(())
    }

    fn check_destination(&self, item: &ReviewEntry) -> Result<()> {
        self.check_open()?;
        if item.cancel.load(Ordering::SeqCst) {
            return Err(problem("Patch review cancelled."));
        }
        if !item.destination.matches(&self.db) {
            return Err(problem(
                "The SSH destination changed. Start a fresh review.",
            ));
        }
        Ok(())
    }

    fn ready(&self, id: &str) -> Result<ReviewEntry> {
        self.check_open()?;
        let entry = self.entry(id)?;
        self.check_destination(&entry)?;
        if entry.review.state != GitReviewState::Ready || entry.expires <= Instant::now() {
            return Err(problem("The patch review is not ready or has expired."));
        }
        Ok(entry)
    }

    pub async fn files(&self, id: &str, commit: Option<usize>) -> Result<Vec<GitReviewFile>> {
        let entry = self.ready(id)?;
        Ok(files_for(&entry, commit)?.to_vec())
    }

    pub async fn diff(&self, id: &str, commit: Option<usize>, file: usize) -> Result<GitDiff> {
        let entry = self.ready(id)?;
        let file = files_for(&entry, commit)?
            .get(file)
            .ok_or_else(|| problem("Invalid review file."))?;
        let before = match commit {
            Some(index) if index > 0 => &entry.review.commits[index - 1].oid,
            _ => &entry.review.base,
        };
        let after = match commit {
            Some(index) => &entry.review.commits[index].oid,
            None => entry
                .review
                .tip
                .as_ref()
                .ok_or_else(|| problem("The review has no prepared commit."))?,
        };
        let old = if file.status == GitReviewFileStatus::Added {
            "printf ''".into()
        } else {
            format!(
                "git cat-file blob {}",
                shell_quote(&format!(
                    "{before}:{}",
                    file.old_path.as_deref().unwrap_or(&file.path)
                ))
            )
        };
        let new = if file.status == GitReviewFileStatus::Deleted {
            "printf ''".into()
        } else {
            format!(
                "git cat-file blob {}",
                shell_quote(&format!("{after}:{}", file.path))
            )
        };
        let lease = self.conns.acquire(&entry.review.host_id).await?;
        self.check_destination(&entry)?;
        let handle = lease.handle().await?;
        let output = repo_run(
            &handle,
            &entry.review.root,
            &format!("{old} && printf '\\0' && {new}"),
            15,
        )
        .await?;
        let (left, right) = output
            .split_once('\0')
            .ok_or_else(|| problem("Invalid review diff."))?;
        if right.contains('\0') {
            return Err(problem(
                "Binary files are outside the scope of Git patch review.",
            ));
        }
        Ok(GitDiff {
            left: left.into(),
            right: right.into(),
            notice: None,
        })
    }

    pub fn apply(self: &Arc<Self>, id: &str, confirmation: Option<String>) -> Result<()> {
        let entry = self.ready(id)?;
        self.check_confirmation(&entry, confirmation.as_deref())?;
        {
            let mut entries = self.entries.lock();
            self.check_open()?;
            let current = entries
                .get_mut(id)
                .ok_or_else(|| problem("The patch review has expired."))?;
            if current.review.state != GitReviewState::Ready
                || current.cancel.load(Ordering::SeqCst)
                || current.expires <= Instant::now()
            {
                return Err(problem("The patch review is not ready or has expired."));
            }
            current.review.state = GitReviewState::Applying;
        }
        let service = self.clone();
        tokio::spawn(async move {
            let result = service
                .apply_on_server(&entry, confirmation.as_deref())
                .await;
            let (state, message) = match result {
                Ok(()) => (GitReviewState::Applied, None),
                Err(error) => (GitReviewState::Failed, Some(error.to_string())),
            };
            service.finish(&entry.review.id, state, message).await;
        });
        Ok(())
    }

    fn check_confirmation(&self, entry: &ReviewEntry, confirmation: Option<&str>) -> Result<()> {
        let host = self.db.get_host(&entry.review.host_id)?;
        if host.env_label == EnvLabel::Prod && confirmation != Some(host.name.as_str()) {
            return Err(problem(
                "Type the production server name exactly before applying the patch.",
            ));
        }
        Ok(())
    }

    async fn apply_on_server(&self, item: &ReviewEntry, confirmation: Option<&str>) -> Result<()> {
        let review = &item.review;
        let _guard = self.lock_repository(&review.host_id).await?;
        self.check_destination(item)?;
        let lease = self.conns.acquire(&review.host_id).await?;
        let handle = lease.handle().await?;
        self.check_destination(item)?;
        self.check_confirmation(item, confirmation)?;
        let tip = review
            .tip
            .as_deref()
            .ok_or_else(|| problem("The review has no prepared commit."))?;
        let command = apply_command(&review.branch, &review.base, tip);
        let full_command = repo_command(&review.root, &command)?;
        self.check_destination(item)?;
        let output = ssh::exec(&handle, &full_command, Duration::from_secs(30)).await;
        let unknown = !matches!(&output, Ok(result) if result.exit.is_some());
        if unknown {
            self.update(&review.id, |entry| {
                entry.review.state = GitReviewState::CheckingApply
            });
            if !self
                .sftp
                .wait_for_upload_connection(&review.host_id, &item.cancel)
                .await
                .unwrap_or(false)
            {
                return Err(problem("The apply result is unknown. Reload the server’s Git status before making another update."));
            }
        }
        if !item.destination.matches(&self.db) {
            return Err(problem(
                "The SSH destination changed during apply. Check the branch before retrying.",
            ));
        }
        let handle = lease.handle().await.map_err(|_| {
            problem("The apply result is unknown. Reconnect and reload Git status before retrying.")
        })?;
        let observed = safe_status(&handle, &review.root, Some(&review.root))
            .await
            .map_err(|_| {
                problem(
                    "The apply result is unknown. Reload the server’s Git status before retrying.",
                )
            })?;
        if observed.branch == review.branch
            && observed.head.as_ref().is_some_and(|head| head.oid == tip)
            && observed.files.is_empty()
            && observed.operation.is_none()
        {
            return Ok(());
        }
        let observed_head = observed
            .head
            .as_ref()
            .map(|head| head.oid.as_str())
            .unwrap_or("no commit");
        let reason = match output {
            Ok(result) => result.stderr.trim().to_owned(),
            Err(error) => error.to_string(),
        };
        Err(problem(format!(
            "Server currently shows {} at {observed_head} ({}). Start a fresh review before retrying. {reason}",
            observed.branch,
            if observed.files.is_empty() { "clean files" } else { "local changes present" },
        ).trim().to_owned()))
    }

    pub fn cancel(self: &Arc<Self>, id: &str) -> Result<()> {
        self.cancel_ready(id, false)
    }

    fn cancel_ready(self: &Arc<Self>, id: &str, expired: bool) -> Result<()> {
        let mut entries = self.entries.lock();
        let entry = entries
            .get_mut(id)
            .ok_or_else(|| problem("The patch review is no longer available."))?;
        let state = entry.review.state;
        if expired && (state != GitReviewState::Ready || entry.expires > Instant::now()) {
            return Ok(());
        }
        match state {
            GitReviewState::Applying | GitReviewState::CheckingApply => {
                return Err(problem(
                    "The branch update is in progress. Wait for Git to report its result.",
                ));
            }
            GitReviewState::Ready => {}
            state if state.running() => {
                entry.cancel.store(true, Ordering::SeqCst);
                return Ok(());
            }
            _ => {
                entries.remove(id);
                return Ok(());
            }
        }
        entry.cancel.store(true, Ordering::SeqCst);
        entry.review.state = GitReviewState::Checking;
        self.cleaning.fetch_add(1, Ordering::SeqCst);
        drop(entries);
        let service = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            let note = expired.then(|| "Patch review expired. Start a fresh review.".into());
            service.finish(&id, GitReviewState::Cancelled, note).await;
            service.cleaning.fetch_sub(1, Ordering::SeqCst);
        });
        Ok(())
    }

    async fn finish(&self, id: &str, state: GitReviewState, mut message: Option<String>) {
        let Ok(entry) = self.entry(id) else { return };
        if let Some(scratch) = &entry.scratch {
            let cleanup = async {
                if !entry.destination.matches(&self.db) {
                    return Err(problem("SSH destination changed."));
                }
                let lease = self.conns.acquire(&entry.review.host_id).await?;
                let handle = lease.handle().await?;
                if !entry.destination.matches(&self.db) {
                    return Err(problem("SSH destination changed."));
                }
                let worktree = shell_quote(&format!("{scratch}/review"));
                let scratch = shell_quote(scratch);
                let command = format!(
                    "if test -e {worktree}/.git; then git worktree remove --force {worktree} || exit 1; fi; rm -rf -- {scratch}",
                );
                repo_run(&handle, &entry.review.root, &command, 10).await?;
                Ok(())
            };
            if !matches!(
                tokio::time::timeout(Duration::from_secs(12), cleanup).await,
                Ok(Ok(()))
            ) {
                let prior = message.take().unwrap_or_default();
                message = Some(
                    format!(
                        "{prior} Could not remove patch review files on the server at {scratch}."
                    )
                    .trim()
                    .into(),
                );
            }
        }
        self.update(id, |entry| {
            entry.scratch = None;
            entry.review.state = state;
            entry.review.message = message;
            entry.expires = Instant::now() + REVIEW_LIFETIME;
        });
    }

    pub fn has_running(&self) -> bool {
        self.cleaning.load(Ordering::SeqCst) > 0
            || self
                .entries
                .lock()
                .values()
                .any(|entry| entry.review.state.running() || entry.scratch.is_some())
    }

    pub fn allow_new(&self) {
        self.stopping.store(false, Ordering::SeqCst);
    }

    pub async fn shutdown(self: &Arc<Self>) {
        self.stopping.store(true, Ordering::SeqCst);
        let ready: Vec<_> = self
            .entries
            .lock()
            .iter()
            .filter_map(|(id, entry)| {
                entry.cancel.store(true, Ordering::SeqCst);
                (entry.review.state == GitReviewState::Ready).then(|| id.clone())
            })
            .collect();
        for id in ready {
            let _ = self.cancel_ready(&id, false);
        }
        while self.has_running() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

fn problem(message: impl Into<String>) -> Error {
    Error::Other(message.into())
}

fn oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn checked_head(status: &GitStatus) -> Result<&super::GitHead> {
    status
        .head
        .as_ref()
        .filter(|head| oid(&head.oid) && oid(&head.tree))
        .ok_or_else(|| problem("This repository has no current commit."))
}

fn validate_base(metadata: &PatchMetadata, commit: &str, tree: &str) -> Result<()> {
    if metadata
        .base_tree
        .as_deref()
        .is_some_and(|expected| expected != tree)
        || metadata
            .base_commit
            .as_deref()
            .is_some_and(|expected| expected != commit)
            && metadata.base_tree.as_deref() != Some(tree)
    {
        return Err(problem("The patch's declared base differs from the server’s current commit. Export a patch from the server’s base."));
    }
    Ok(())
}

fn files_for(entry: &ReviewEntry, commit: Option<usize>) -> Result<&[GitReviewFile]> {
    match commit {
        Some(index) => entry
            .changes
            .get(index)
            .map(Vec::as_slice)
            .ok_or_else(|| problem("Invalid review commit.")),
        None => Ok(&entry.review.files),
    }
}

fn repo_command(root: &str, command: &str) -> Result<String> {
    folder_command(
        root,
        &format!(
            "{SAFE_GIT} [ \"$root\" = {} ] && {{ {}; }}",
            shell_quote(root),
            command.trim_end()
        ),
    )
}

async fn repo_run(handle: &SshHandle, root: &str, command: &str, seconds: u64) -> Result<String> {
    run(handle, &repo_command(root, command)?, seconds).await
}

async fn safe_status(
    handle: &SshHandle,
    folder: &str,
    canonical: Option<&str>,
) -> Result<GitStatus> {
    let status = format!("{SAFE_GIT} {CHECK_CONFIG} {}", super::STATUS);
    let command = match canonical {
        Some(root) => repo_command(root, &format!("{CHECK_CONFIG} {}", super::STATUS))?,
        None => folder_command(folder, &status)?,
    };
    super::parse_status(&run(handle, &command, 20).await?)
}

async fn check_policy(handle: &SshHandle, root: &str) -> Result<()> {
    repo_run(handle, root, CHECK_CONFIG.trim(), 10)
        .await
        .map(|_| ())
}

async fn make_scratch(handle: &SshHandle, id: &str) -> Result<String> {
    let path = format!("/tmp/rookery-git-review-{id}");
    let command = format!("umask 077 && mkdir -m 700 -- {}", shell_quote(&path));
    let created = ssh::exec(handle, &command, Duration::from_secs(10)).await;
    match created {
        Ok(output) if output.exit == Some(0) => Ok(path),
        Ok(output) if output.exit.is_some() => Err(problem(format!(
            "Could not create the private review folder: {}", output.stderr.trim()
        ))),
        _ => Err(problem(format!(
            "SSH did not confirm creation of the temporary review folder. A leftover folder may exist at {path}."
        ))),
    }
}

fn apply_command(branch: &str, base: &str, tip: &str) -> String {
    let merge_options = shell_quote(&format!("branch.{branch}.mergeOptions="));
    let branch = shell_quote(&format!("refs/heads/{branch}"));
    let base = shell_quote(base);
    let tip = shell_quote(tip);
    format!(
        r#"{CHECK_CONFIG}
if [ "$(git symbolic-ref -q HEAD)" != {branch} ] || [ "$(git rev-parse --verify HEAD)" != {base} ]; then
    printf 'The branch or HEAD changed since review.' >&2
    exit 1
fi
for marker in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-apply rebase-merge sequencer BISECT_START; do
    marker_path=$(git rev-parse --git-path "$marker") || exit 1
    if [ -e "$marker_path" ]; then
        printf 'Finish the current Git operation before applying a patch.' >&2
        exit 1
    fi
done
changes=$(git status --porcelain --untracked-files=all) || exit 1
if [ -n "$changes" ]; then
    printf 'Commit or stash local changes before applying a patch.' >&2
    exit 1
fi
git merge-base --is-ancestor {base} {tip} &&
git -c {merge_options} merge --ff-only --commit --no-squash --no-autostash --no-overwrite-ignore --no-edit {tip}
"#
    )
}

async fn commits_at(
    handle: &SshHandle,
    root: &str,
    begin: &str,
    end: &str,
) -> Result<Vec<GitReviewCommit>> {
    let range = shell_quote(&format!("{begin}..{end}"));
    let out = repo_run(
        handle,
        root,
        &format!("git log --reverse --format=%H%x00%an%x00%s%x00%ct%x00 {range}"),
        15,
    )
    .await?;
    let mut fields = out.split('\0').peekable();
    let mut commits = Vec::new();
    while let Some(hash) = fields.next().map(str::trim) {
        if hash.is_empty() {
            break;
        }
        let author = fields
            .next()
            .ok_or_else(|| problem("Invalid review commit."))?;
        let subject = fields
            .next()
            .ok_or_else(|| problem("Invalid review commit."))?;
        let time = fields
            .next()
            .and_then(|time| time.parse().ok())
            .ok_or_else(|| problem("Invalid review commit time."))?;
        if !oid(hash) {
            return Err(problem("Invalid commit ID in the review."));
        }
        commits.push(GitReviewCommit {
            oid: hash.into(),
            author: author.into(),
            subject: subject.into(),
            time,
        });
    }
    if commits.is_empty() || commits.len() > 100 {
        return Err(problem("Review requires between one and 100 commits."));
    }
    Ok(commits)
}

#[derive(Default)]
struct BlobChecks {
    paths: BTreeMap<String, String>,
    pairs: HashSet<(Option<String>, Option<String>)>,
}

impl BlobChecks {
    fn add(
        &mut self,
        old_mode: &str,
        old_oid: &str,
        old_path: &str,
        new_mode: &str,
        new_oid: &str,
        new_path: &str,
    ) -> Result<()> {
        fn object(mode: &str, id: &str) -> Result<Option<String>> {
            if !oid(id) || (mode == "000000") != id.bytes().all(|byte| byte == b'0') {
                return Err(problem("Invalid patch blob identifier."));
            }
            Ok((mode != "000000").then(|| id.to_owned()))
        }
        let old = object(old_mode, old_oid)?;
        let new = object(new_mode, new_oid)?;
        if old.is_none() && new.is_none() {
            return Err(problem("The file change has no Git blob to review."));
        }
        if let Some(id) = &old {
            self.paths
                .entry(id.clone())
                .or_insert_with(|| old_path.to_owned());
        }
        if let Some(id) = &new {
            self.paths
                .entry(id.clone())
                .or_insert_with(|| new_path.to_owned());
        }
        self.pairs.insert((old, new));
        Ok(())
    }

    async fn verify(
        &self,
        service: &GitPatchReviews,
        item: &ReviewEntry,
        handle: &SshHandle,
        root: &str,
    ) -> Result<()> {
        let keys: Vec<_> = self.paths.keys().map(String::as_str).collect();
        let mut sizes = HashMap::with_capacity(keys.len());
        for group in keys.chunks(MAX_BLOB_BATCH) {
            service.check_destination(item)?;
            let response = blob_batch(handle, root, group, "--batch-check").await?;
            let mut lines = response.lines();
            for &id in group {
                let size = parse_blob_header(lines.next().unwrap_or_default(), id)?;
                if size > OUTPUT_LIMIT - BLOB_RECORD_OVERHEAD {
                    return Err(problem(format!(
                        "The review file {} exceeds the text preview limit.",
                        self.paths[id]
                    )));
                }
                sizes.insert(id, size);
            }
            if lines.next().is_some() {
                return Err(problem("Unexpected Git object metadata."));
            }
        }

        self.verify_pair_sizes(&sizes)?;

        // Never let an SSH response exceed the existing bounded Git runner, including batch headers.
        let mut batch = Vec::new();
        let mut batch_bytes = 0;
        for id in keys {
            let bytes = sizes[id] + BLOB_RECORD_OVERHEAD;
            if !batch.is_empty()
                && (batch_bytes + bytes > OUTPUT_LIMIT || batch.len() == MAX_BLOB_BATCH)
            {
                service.check_destination(item)?;
                self.verify_batch(handle, root, &batch, &sizes).await?;
                batch.clear();
                batch_bytes = 0;
            }
            batch.push(id);
            batch_bytes += bytes;
        }
        if !batch.is_empty() {
            service.check_destination(item)?;
            self.verify_batch(handle, root, &batch, &sizes).await?;
        }
        Ok(())
    }

    fn verify_pair_sizes(&self, sizes: &HashMap<&str, usize>) -> Result<()> {
        for (old, new) in &self.pairs {
            let left = old.as_deref().map_or(0, |id| sizes[id]);
            let right = new.as_deref().map_or(0, |id| sizes[id]);
            if left + right + 1 > OUTPUT_LIMIT {
                let id = new
                    .as_ref()
                    .or(old.as_ref())
                    .expect("a change has at least one file side");
                return Err(problem(format!(
                    "Both versions of {} exceed the combined text preview limit.",
                    self.paths[id]
                )));
            }
        }
        Ok(())
    }

    async fn verify_batch(
        &self,
        handle: &SshHandle,
        root: &str,
        batch: &[&str],
        sizes: &HashMap<&str, usize>,
    ) -> Result<()> {
        let response = blob_batch(handle, root, batch, "--batch")
            .await
            .map_err(|error| {
                problem(format!(
                    "Could not verify the changed files as readable UTF-8: {error}"
                ))
            })?;
        let mut remaining = response.as_str();
        for &id in batch {
            remaining = consume_blob(remaining, id, sizes[id])
                .map_err(|error| problem(format!("Cannot review {}: {error}", self.paths[id])))?;
        }
        if !remaining.is_empty() {
            return Err(problem(
                "Unexpected content after the reviewed Git objects.",
            ));
        }
        Ok(())
    }
}

async fn blob_batch(handle: &SshHandle, root: &str, ids: &[&str], option: &str) -> Result<String> {
    let list = ids
        .iter()
        .map(|id| shell_quote(id))
        .collect::<Vec<_>>()
        .join(" ");
    repo_run(
        handle,
        root,
        &format!("printf '%s\n' {list} | git cat-file {option}"),
        20,
    )
    .await
}

fn parse_blob_header(line: &str, expected: &str) -> Result<usize> {
    let mut fields = line.split_ascii_whitespace();
    match (fields.next(), fields.next(), fields.next(), fields.next()) {
        (Some(id), Some("blob"), Some(size), None) if id == expected => {
            size.parse().map_err(|_| problem("Invalid Git blob size."))
        }
        _ => Err(problem("Git did not return the expected text blob.")),
    }
}

fn consume_blob<'a>(response: &'a str, expected: &str, size: usize) -> Result<&'a str> {
    let (header, bytes) = response
        .split_once('\n')
        .ok_or_else(|| problem("Truncated Git blob."))?;
    if parse_blob_header(header, expected)? != size {
        return Err(problem("Git blob size changed during review."));
    }
    let body = bytes
        .get(..size)
        .ok_or_else(|| problem("Invalid UTF-8 or truncated Git blob."))?;
    if body.contains('\0') {
        return Err(problem("Binary content cannot be reviewed as text."));
    }
    bytes
        .get(size..)
        .and_then(|tail| tail.strip_prefix('\n'))
        .ok_or_else(|| problem("Missing Git blob separator."))
}

fn parse_files(raw: &str, blobs: &mut BlobChecks) -> Result<Vec<GitReviewFile>> {
    let mut records = raw.split('\0').filter(|s| !s.is_empty()).peekable();
    let mut files = Vec::new();
    while let Some(record) = records
        .peek()
        .filter(|record| record.starts_with(':'))
        .copied()
    {
        records.next();
        let fields: Vec<_> = record[1..].split_whitespace().collect();
        let [old_mode, new_mode, old_oid, new_oid, change] = fields[..] else {
            return Err(problem("Invalid patch file metadata."));
        };
        if ![old_mode, new_mode]
            .into_iter()
            .all(|mode| matches!(mode, "000000" | "100644" | "100755"))
        {
            return Err(problem("Git patch review supports regular text files only. Symlinks and submodules are outside its scope."));
        }
        let first = records
            .next()
            .ok_or_else(|| problem("Missing review file path."))?;
        check_path(first)?;
        let (path, old_path, status) = match change.as_bytes().first() {
            Some(b'A') => (first, None, GitReviewFileStatus::Added),
            Some(b'D') => (first, None, GitReviewFileStatus::Deleted),
            Some(b'M') => (first, None, GitReviewFileStatus::Modified),
            Some(b'R') => {
                let next = records
                    .next()
                    .ok_or_else(|| problem("Missing renamed file path."))?;
                check_path(next)?;
                (next, Some(first.into()), GitReviewFileStatus::Renamed)
            }
            _ => return Err(problem("Unsupported file change in patch review.")),
        };
        // Git's text viewer cannot faithfully display control characters in path names.
        if path.chars().any(char::is_control) || first.chars().any(char::is_control) {
            return Err(problem("A patch path contains a control character."));
        }
        blobs.add(old_mode, old_oid, first, new_mode, new_oid, path)?;
        files.push(GitReviewFile {
            path: path.into(),
            old_path,
            status,
            mode_changed: old_mode != new_mode && old_mode != "000000" && new_mode != "000000",
        });
    }
    // NUL-formatted numstat puts rename source/target after an empty path.
    while let Some(stat) = records.next() {
        let mut fields = stat.splitn(3, '\t');
        match (fields.next(), fields.next(), fields.next()) {
            (Some("-"), Some("-"), _) => {
                return Err(problem(
                    "Binary files are outside the scope of Git patch review.",
                ))
            }
            (Some(added), Some(removed), Some(path))
                if added.parse::<u64>().is_ok() && removed.parse::<u64>().is_ok() =>
            {
                if path.is_empty() {
                    records
                        .next()
                        .ok_or_else(|| problem("Invalid rename statistics."))?;
                    records
                        .next()
                        .ok_or_else(|| problem("Invalid rename statistics."))?;
                }
            }
            _ => return Err(problem("Invalid Git patch statistics.")),
        }
    }
    Ok(files)
}

async fn files_at(
    handle: &SshHandle,
    root: &str,
    begin: &str,
    end: &str,
    blobs: &mut BlobChecks,
) -> Result<Vec<GitReviewFile>> {
    let out = repo_run(
        handle,
        root,
        &format!(
            "git diff --raw --numstat --no-abbrev -z -M --no-ext-diff --no-textconv {} {}",
            shell_quote(begin),
            shell_quote(end),
        ),
        20,
    )
    .await?;
    parse_files(&out, blobs)
}

struct LocalPatch(PathBuf);

impl LocalPatch {
    async fn write(id: &str, bytes: &[u8]) -> Result<Self> {
        let path = std::env::temp_dir().join(format!("rookery-git-review-{id}.patch"));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&path).await?;
        let scratch = Self(path);
        file.write_all(bytes).await?;
        file.flush().await?;
        Ok(scratch)
    }
}

impl Drop for LocalPatch {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn apply_command_parses_as_a_single_shell_group() {
        let source = "a".repeat(40);
        let destination = "b".repeat(40);
        let command = repo_command(
            "/tmp/fixture",
            &apply_command("main", &source, &destination),
        )
        .unwrap();
        let checked = std::process::Command::new("sh")
            .args(["-n", "-c", &command])
            .output()
            .unwrap();
        assert!(
            checked.status.success(),
            "{}",
            String::from_utf8_lossy(&checked.stderr)
        );
    }

    #[test]
    fn review_file_modes_and_binary_are_checked() {
        let before = "a".repeat(40);
        let after = "b".repeat(40);
        let record = format!(":100644 100755 {before} {after} R100\0old name\0new name\x000\t0\t\0old name\0new name\0");
        let mut blobs = BlobChecks::default();
        let files = parse_files(&record, &mut blobs).unwrap();
        assert_eq!(
            files[0],
            GitReviewFile {
                path: "new name".into(),
                old_path: Some("old name".into()),
                status: GitReviewFileStatus::Renamed,
                mode_changed: true,
            }
        );
        assert_eq!(blobs.paths[&before], "old name");
        assert_eq!(blobs.paths[&after], "new name");
        assert!(parse_files(
            &format!(":100644 120000 {before} {after} M\0link\x000\t1\tlink\0"),
            &mut blobs
        )
        .is_err());
        assert!(parse_files(
            &format!(":100644 100644 {before} {after} M\0binary\0-\t-\tbinary\0"),
            &mut blobs
        )
        .is_err());
    }

    #[test]
    fn batch_reads_use_byte_lengths_and_reject_non_text() {
        let id = "a".repeat(40);
        let text = "é日";
        assert_eq!(
            consume_blob(
                &format!("{id} blob {}\n{text}\nrest", text.len()),
                &id,
                text.len()
            )
            .unwrap(),
            "rest"
        );
        assert!(consume_blob(&format!("{id} blob 1\n{text}\n"), &id, 1).is_err());
        assert!(consume_blob(&format!("{id} blob 3\na\0b\n"), &id, 3).is_err());
        assert!(parse_blob_header(&format!("{id} tree 6"), &id).is_err());
    }

    #[test]
    fn both_diff_sides_must_fit_the_preview() {
        let before = "a".repeat(40);
        let after = "b".repeat(40);
        let mut blobs = BlobChecks::default();
        blobs
            .add("100644", &before, "config", "100644", &after, "config")
            .unwrap();
        let full = HashMap::from([
            (before.as_str(), OUTPUT_LIMIT / 2),
            (after.as_str(), OUTPUT_LIMIT / 2),
        ]);
        assert!(blobs.verify_pair_sizes(&full).is_err());
        let within = HashMap::from([
            (before.as_str(), OUTPUT_LIMIT / 2),
            (after.as_str(), OUTPUT_LIMIT / 2 - 1),
        ]);
        blobs.verify_pair_sizes(&within).unwrap();
    }

    #[test]
    fn declared_tree_must_match_target_even_if_commit_hash_matches() {
        let patch = PatchMetadata {
            format: PatchFormat::Series,
            base_commit: Some("original".into()),
            base_tree: Some("same-tree".into()),
            tip_tree: None,
        };
        assert!(validate_base(&patch, "original", "different").is_err());
        assert!(validate_base(&patch, "rewritten", "same-tree").is_ok());
    }
}
