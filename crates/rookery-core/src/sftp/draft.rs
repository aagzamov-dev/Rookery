use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::fs::{self, File, OpenOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

use crate::ssh::SshTarget;
use crate::{new_id, Error, Result};

use super::local_edit_name;

const MANIFEST: &str = "draft.json";
const MANIFEST_LIMIT: u64 = 1024 * 1024;
const CREATING: &str = ".creating-";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Baseline {
    pub(super) mtime: Option<u32>,
    size: u64,
    hash: [u8; 32],
}

impl Baseline {
    pub(super) fn new(bytes: &[u8], mtime: Option<u32>) -> Self {
        Self {
            mtime,
            size: bytes.len() as u64,
            hash: Sha256::digest(bytes).into(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Manifest {
    host_id: String,
    remote: String,
    pub(super) target: SshTarget,
    pub(super) canonical_remote: String,
    pub(super) baseline: Baseline,
    pub(super) conflict: Option<String>,
}

impl Manifest {
    pub(super) fn can_overwrite(&self, version: &str) -> bool {
        version != "missing" && self.conflict.as_deref() == Some(version)
    }
}

pub(super) struct Draft {
    pub(super) local: PathBuf,
    cache: PathBuf,
    dir: PathBuf,
    pub(super) metadata: Mutex<Manifest>,
}

impl Draft {
    pub(super) async fn recover(cache: &Path, host_id: &str, remote: &str) -> Result<Option<Self>> {
        let Some(bucket) = draft_bucket(cache, host_id, remote, false).await? else {
            return Ok(None);
        };
        let mut entries = match fs::read_dir(&bucket).await {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let mut recovered = None;
        while let Some(entry) = entries.next_entry().await? {
            let dir = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // An interrupted first download cannot have been returned to an editor.
            if name
                .strip_prefix(CREATING)
                .is_some_and(|id| uuid::Uuid::try_parse(id).is_ok())
            {
                continue;
            }
            if uuid::Uuid::try_parse(&name).is_err() {
                return Err(unavailable(&dir));
            }
            if !is_safe_dir(&fs::symlink_metadata(&dir).await?) {
                return Err(unavailable(&dir));
            }
            let mut json = Vec::new();
            open_regular(&dir.join(MANIFEST))
                .await?
                .take(MANIFEST_LIMIT + 1)
                .read_to_end(&mut json)
                .await?;
            if json.len() as u64 > MANIFEST_LIMIT {
                return Err(unavailable(&dir));
            }
            let meta: Manifest = serde_json::from_slice(&json).map_err(|_| unavailable(&dir))?;
            if meta.host_id != host_id || meta.remote != remote {
                return Err(unavailable(&dir));
            }
            let local = dir.join("file").join(local_edit_name(remote));
            let draft = Self {
                local,
                cache: cache.to_path_buf(),
                dir,
                metadata: Mutex::new(meta.clone()),
            };
            if !draft.pending(&meta).await? {
                continue;
            }
            if recovered.is_some() {
                return Err(Error::Other(format!(
                    "Multiple local drafts need review. Find the copies in {}",
                    bucket.display()
                )));
            }
            recovered = Some(draft);
        }
        Ok(recovered)
    }

    pub(super) async fn create(
        cache: &Path,
        host_id: &str,
        remote: &str,
        target: SshTarget,
        canonical_remote: String,
        bytes: &[u8],
        mtime: Option<u32>,
    ) -> Result<Self> {
        let bucket = draft_bucket(cache, host_id, remote, true)
            .await?
            .ok_or_else(|| unavailable(cache))?;
        let id = new_id();
        let staging = bucket.join(format!("{CREATING}{id}"));
        let files = staging.join("file");
        private_dir(&staging).await?;
        private_dir(&files).await?;
        let name = local_edit_name(remote);
        write_new(&files.join(&name), bytes).await?;
        let meta = Manifest {
            host_id: host_id.to_owned(),
            remote: remote.to_owned(),
            target,
            canonical_remote,
            baseline: Baseline::new(bytes, mtime),
            conflict: None,
        };
        write_new(&staging.join(MANIFEST), &serialize(&meta, &staging)?).await?;
        let dir = bucket.join(id);
        fs::rename(staging, &dir).await?;
        Ok(Self {
            local: dir.join("file").join(name),
            cache: cache.to_path_buf(),
            dir,
            metadata: Mutex::new(meta),
        })
    }

    async fn check_path(&self) -> Result<()> {
        // The application data directory is the trusted root. Check each child
        // before resolving the next component.
        let mut ancestors = self
            .local
            .ancestors()
            .skip(1)
            .take_while(|p| p.starts_with(&self.cache))
            .collect::<Vec<_>>();
        while let Some(path) = ancestors.pop() {
            if !check_dir(path, false).await? {
                return Err(unavailable(path));
            }
        }
        Ok(())
    }

    pub(super) async fn pending(&self, meta: &Manifest) -> Result<bool> {
        self.check_path().await?;
        let file = open_regular(&self.local).await?;
        if meta.conflict.is_some() || file.metadata().await?.len() != meta.baseline.size {
            return Ok(true);
        }
        let mut file = file.take(meta.baseline.size.saturating_add(1));
        let mut hash = Sha256::new();
        let mut buffer = vec![0; super::CHUNK];
        loop {
            let n = file.read(&mut buffer).await?;
            if n == 0 {
                break;
            }
            hash.update(&buffer[..n]);
        }
        let hash: [u8; 32] = hash.finalize().into();
        Ok(hash != meta.baseline.hash)
    }

    pub(super) async fn read(&self) -> Result<Vec<u8>> {
        self.check_path().await?;
        let mut data = Vec::new();
        let file = open_regular(&self.local).await?;
        let too_large = || Error::Other("Local draft exceeds 20 MiB. Use file upload instead.".into());
        if file.metadata().await?.len() > super::EDIT_MAX_BYTES {
            return Err(too_large());
        }
        file.take(super::EDIT_MAX_BYTES + 1).read_to_end(&mut data).await?;
        if data.len() as u64 > super::EDIT_MAX_BYTES {
            return Err(too_large());
        }
        Ok(data)
    }

    pub(super) async fn modified(&self) -> Result<SystemTime> {
        self.check_path().await?;
        let meta = fs::symlink_metadata(&self.local)
            .await
            .map_err(|_| unavailable(&self.local))?;
        if !is_regular(&meta) {
            return Err(unavailable(&self.local));
        }
        Ok(meta.modified()?)
    }

    pub(super) async fn save_metadata(&self, meta: &Manifest) -> Result<()> {
        self.check_path().await?;
        let temporary = self.dir.join(new_id());
        write_new(&temporary, &serialize(meta, &self.dir)?).await?;
        fs::rename(&temporary, self.dir.join(MANIFEST)).await?;
        Ok(())
    }

    pub(super) async fn note_conflict(&self, meta: &mut Manifest, version: &str) -> Result<()> {
        if meta.conflict.as_deref() != Some(version) {
            let mut updated = meta.clone();
            updated.conflict = Some(version.to_owned());
            self.save_metadata(&updated).await?;
            *meta = updated;
        }
        Ok(())
    }
}

fn serialize(meta: &Manifest, dir: &Path) -> Result<Vec<u8>> {
    serde_json::to_vec(meta).map_err(|_| unavailable(dir))
}

async fn draft_bucket(
    cache: &Path,
    host_id: &str,
    remote: &str,
    create: bool,
) -> Result<Option<PathBuf>> {
    let root = cache.join("edit-drafts-v1");
    let mut key = Sha256::new();
    key.update((host_id.len() as u64).to_le_bytes());
    key.update(host_id);
    key.update(remote);
    let bucket = root.join(format!("{:x}", key.finalize()));
    for dir in [cache, &root, &bucket] {
        if !check_dir(dir, create).await? {
            return Ok(None);
        }
    }
    Ok(Some(bucket))
}

async fn check_dir(path: &Path, create: bool) -> Result<bool> {
    let meta = match fs::symlink_metadata(path).await {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound && create => {
            match private_dir(path).await {
                Ok(()) => (),
                Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e.into()),
            }
            fs::symlink_metadata(path).await?
        }
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    if !is_safe_dir(&meta) {
        return Err(unavailable(path));
    }
    Ok(true)
}

async fn private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(path).await
}

fn is_safe_dir(meta: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o022 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return false;
        }
    }
    meta.is_dir() && !is_link(meta)
}

fn is_regular(meta: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 || meta.mode() & 0o022 != 0 || meta.uid() != unsafe { libc::geteuid() }
        {
            return false;
        }
    }
    meta.is_file() && !is_link(meta)
}

fn is_link(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points can redirect I/O as well.
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

async fn open_regular(path: &Path) -> Result<File> {
    let meta = fs::symlink_metadata(path)
        .await
        .map_err(|_| unavailable(path))?;
    if !is_regular(&meta) {
        return Err(unavailable(path));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    let file = options.open(path).await?;
    if !is_regular(&file.metadata().await?) {
        return Err(unavailable(path));
    }
    Ok(file)
}

async fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await?;
    file.write_all(bytes).await?;
    file.sync_all().await?;
    Ok(())
}

fn unavailable(path: &Path) -> Error {
    Error::Other(format!(
        "Could not verify the local editing copy at {}",
        path.display()
    ))
}
