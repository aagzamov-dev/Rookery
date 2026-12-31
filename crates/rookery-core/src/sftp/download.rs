use super::*;
use sha2::{Digest, Sha256};
use tokio::fs;

pub(super) fn check_source(initial: &FileAttributes, current: &FileAttributes, bytes: u64) -> Result<()> {
    if initial.size != Some(bytes) || current.size != initial.size || current.mtime != initial.mtime {
        return Err(Error::Other("Remote file changed or download was incomplete. Check the source before retrying".into()));
    }
    Ok(())
}

#[derive(PartialEq)]
pub(super) struct Snapshot {
    size: u64,
    modified: std::time::SystemTime,
    created: Option<std::time::SystemTime>,
    #[cfg(any(unix, windows))]
    identity: (u64, u64),
}

pub(super) async fn snapshot(path: &Path) -> Result<Option<Snapshot>> {
    let meta = match fs::symlink_metadata(path).await {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() {
        return Err(Error::Other("Download requires a regular file".into()));
    }
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Ok(Some(Snapshot {
        size: meta.len(),
        modified: meta.modified()?,
        created: meta.created().ok(),
        #[cfg(unix)]
        identity: (meta.dev(), meta.ino()),
        #[cfg(windows)]
        identity: crate::computer::windows_path_id_async(path).await?,
    }))
}

pub(super) async fn publish(
    stage: &Path,
    target: &Path,
    original: Option<Snapshot>,
    owned: &fs::File,
    expected: [u8; 32],
    cancel: &AtomicBool,
) -> Result<TransferState> {
    let check = async {
        let staged = snapshot(stage).await?;
        let meta = owned.metadata().await?;
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        };
        #[cfg(windows)]
        let identity = crate::computer::windows_file_id(&owned.try_clone().await?.into_std().await)?;
        #[cfg(any(unix, windows))]
        if staged.as_ref().map(|s| s.identity) != Some(identity) {
            return Err(Error::Other("Download staging path was replaced".into()));
        }
        if staged.as_ref().map(|s| s.size) != Some(meta.len()) {
            return Err(Error::Other("Download staging size changed".into()));
        }
        let mut file = fs::File::open(stage).await?;
        let mut hash = Sha256::new();
        let mut buf = vec![0; CHUNK];
        loop {
            let n = file.read(&mut buf).await?;
            if n == 0 { break; }
            hash.update(&buf[..n]);
        }
        if hash.finalize()[..] != expected || snapshot(stage).await? != staged {
            return Err(Error::Other("Download staging file changed before publication".into()));
        }
        if snapshot(target).await? != original {
            return Err(Error::Other("Download destination changed before publication".into()));
        }
        Ok(())
    };
    tokio::select! {
        biased;
        _ = upload::wait_for_cancel(cancel) => return Ok(TransferState::Cancelled),
        result = check => result?,
    }
    if upload::stopped(cancel) { return Ok(TransferState::Cancelled); }
    // Once dispatched, wait for the actual filesystem outcome even after cancellation.
    if original.is_some() {
        fs::rename(stage, target).await?;
    } else {
        let stage = stage.to_owned();
        let target = target.to_owned();
        tokio::task::spawn_blocking(move || crate::computer::rename_exclusive(&stage, &target))
            .await.map_err(|e| Error::Other(format!("Check the download destination before retrying: {e}")))??;
    }
    Ok(TransferState::Done)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_rejects_short_reads_and_changed_remote_metadata() {
        let initial = FileAttributes { size: Some(8), mtime: Some(10), ..Default::default() };
        let mut current = initial.clone();
        assert!(check_source(&initial, &current, 8).is_ok());
        assert!(check_source(&initial, &current, 4).is_err());
        current.size = Some(4);
        assert!(check_source(&initial, &current, 8).is_err());
        current.size = Some(8);
        current.mtime = Some(11);
        assert!(check_source(&initial, &current, 8).is_err());
    }

    #[tokio::test]
    async fn download_preserves_competing_destination_and_replaced_stage() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        let stage = dir.path().join("stage");
        fs::write(&stage, b"download").await.unwrap();
        let owned = fs::File::open(&stage).await.unwrap();
        let digest = Sha256::digest(b"download").into();
        let running = AtomicBool::new(false);
        let absent = snapshot(&target).await.unwrap();
        fs::write(&target, b"competitor").await.unwrap();
        assert!(publish(&stage, &target, absent, &owned, digest, &running).await.is_err());
        let original = snapshot(&target).await.unwrap();
        fs::write(&target, b"changed").await.unwrap();
        assert!(publish(&stage, &target, original, &owned, digest, &running).await.is_err());
        fs::rename(&stage, dir.path().join("saved")).await.unwrap();
        fs::write(&stage, b"download").await.unwrap();
        let current = snapshot(&target).await.unwrap();
        assert!(publish(&stage, &target, current, &owned, digest, &running).await.is_err());
        fs::write(&stage, b"impostor").await.unwrap();
        let current = snapshot(&target).await.unwrap();
        assert!(publish(&stage, &target, current, &owned, digest, &running).await.is_err());
        assert_eq!(fs::read(&target).await.unwrap(), b"changed");
        assert_eq!(fs::read(&stage).await.unwrap(), b"impostor");
    }

    #[tokio::test]
    async fn download_cancel_before_dispatch_keeps_stage_and_success_installs_once() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        let stage = dir.path().join("stage");
        fs::write(&stage, b"download").await.unwrap();
        let owned = fs::File::open(&stage).await.unwrap();
        let digest = Sha256::digest(b"download").into();
        let cancel = AtomicBool::new(true);
        assert!(matches!(publish(&stage, &target, None, &owned, digest, &cancel).await.unwrap(), TransferState::Cancelled));
        assert!(!target.exists());
        cancel.store(false, Ordering::SeqCst);
        assert!(matches!(publish(&stage, &target, None, &owned, digest, &cancel).await.unwrap(), TransferState::Done));
        assert!(!stage.exists());
        assert_eq!(fs::read(&target).await.unwrap(), b"download");
    }
}
