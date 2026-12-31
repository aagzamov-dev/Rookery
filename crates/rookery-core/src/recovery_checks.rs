//! Extra checks in the existing disposable OpenSSH integration test.
use crate::editor::{Eol, SaveMode, SaveOutcome};
use crate::model::{AuthKind, TransferState};
use crate::{Core, CoreEvent};
use std::path::Path;
use std::time::Duration;

async fn expect_edit(core: &Core, host: &str, path: &str, state: &str) -> std::path::PathBuf {
    let mut events = core.subscribe_events();
    let local = core.sftp.edit_open(host, path).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let CoreEvent::EditSync {
                remote,
                state: actual,
                ..
            } = events.recv().await.unwrap()
            {
                if remote == path {
                    assert_eq!(actual, state);
                    return;
                }
            }
        }
    })
    .await
    .unwrap();
    local
}

pub(crate) async fn exercise_files(core: &Core, profile: &Path, host: &str) {
    let dir = format!("/tmp/rookery-recovery-{}", crate::new_id());
    core.sftp.mkdir(host, &dir).await.unwrap();
    let source = tempfile::tempdir().unwrap();
    let folder = source.path().join("project");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("test.txt"), "initial").unwrap();
    let id = core
        .sftp
        .upload_dir(host, folder.clone(), &dir)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        while core.sftp.has_uploads() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let status = core
        .sftp
        .transfer_status()
        .into_iter()
        .find(|t| t.id == id)
        .unwrap();
    assert_eq!(status.state, TransferState::Done, "{:?}", status.error);
    let path = format!("{dir}/project/test.txt");
    // Replace the staged file after the transfer finished and before the server's final check.
    let conn = core.sftp.conn(host).await.unwrap();
    conn.swap_before_publication.store(true, std::sync::atomic::Ordering::Relaxed);
    let mut events = core.subscribe_events();
    let id = core.sftp.upload_dir(host, folder.clone(), &dir).await.unwrap();
    let outcome = terminal_transfer(&mut events, &id).await;
    assert_eq!(outcome.state, TransferState::Failed, "{outcome:?}");
    assert!(!conn.swap_before_publication.load(std::sync::atomic::Ordering::Relaxed));
    drop(conn);
    let files = core.sftp.list(host, &format!("{dir}/project")).await.unwrap();
    let stage = files.iter().find(|entry| entry.name.ends_with(".part")).expect("preserve the unrelated file");
    assert_eq!(core.sftp.read_small(host, &format!("{dir}/project/{}", stage.name), 100).await.unwrap(), b"swapped");
    let opened = core.editor.open(host, &path).await.unwrap();
    assert_eq!(opened.content, "initial");
    let draft = core.sftp.edit_open(host, &path).await.unwrap();
    std::fs::write(&draft, "my draft").unwrap();
    core.sftp.close(host).await;

    // A new core must recover the local copy without publishing it.
    let reopened = Core::init(profile).unwrap();
    reopened
        .vault
        .lock()
        .unlock_master("master password")
        .unwrap();
    assert_eq!(expect_edit(&reopened, host, &path, "pending").await, draft);
    let winner = core
        .editor
        .save(
            host,
            &path,
            "changed",
            Eol::Lf,
            false,
            &opened.version,
            SaveMode::Normal,
            true,
        )
        .await
        .unwrap();
    assert!(matches!(winner, SaveOutcome::Saved { .. }));
    let stale = reopened
        .editor
        .save(
            host,
            &path,
            "stale",
            Eol::Lf,
            false,
            &opened.version,
            SaveMode::Normal,
            true,
        )
        .await
        .unwrap();
    assert!(matches!(stale, SaveOutcome::Conflict { theirs, .. } if theirs == "changed"));
    reopened
        .sftp
        .edit_upload(host, &path, false, true)
        .await
        .unwrap();
    reopened.sftp.close(host).await;
    assert_eq!(expect_edit(&reopened, host, &path, "conflict").await, draft);
    assert_eq!(
        core.sftp.read_small(host, &path, 100).await.unwrap(),
        b"changed"
    );
    assert_eq!(std::fs::read(&draft).unwrap(), b"my draft");
    reopened
        .sftp
        .edit_upload(host, &path, true, true)
        .await
        .unwrap();
    assert_eq!(
        core.sftp.read_small(host, &path, 100).await.unwrap(),
        b"my draft"
    );
    reopened.sftp.close(host).await;

    // Cancel a real folder transfer once bytes are moving. Never replace an existing file.
    std::fs::write(folder.join("test.txt"), vec![7u8; 8 * 1024 * 1024]).unwrap();
    let mut events = core.subscribe_events();
    let id = core.sftp.upload_dir(host, folder, &dir).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let CoreEvent::Transfer { transfer: t } = events.recv().await.unwrap() else {
                continue;
            };
            if t.id != id {
                continue;
            }
            match t.state {
                TransferState::Running if t.upload_phase.as_deref() == Some("uploading") => {
                    core.sftp.cancel(&id)
                }
                TransferState::Cancelled => break,
                TransferState::Failed | TransferState::Done => {
                    panic!("expected cancelled transfer: {t:?}")
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        core.sftp.read_small(host, &path, 100).await.unwrap(),
        b"my draft"
    );
    core.sftp.delete(host, &dir, true, true).await.unwrap();
    core.sftp.close(host).await;

    // Only exercise a key explicitly supplied for this disposable fixture.
    if let Ok(key) = std::env::var("ROOKERY_TEST_AGENT_KEY") {
        reopened.connections.close(host).await;
        let login = reopened.db.get_host(host).unwrap().identity_id.unwrap();
        let mut identity = reopened.db.get_identity(&login).unwrap();
        identity.auth = AuthKind::KeyFile;
        identity.key_path = Some(key);
        reopened.db.save_identity(identity).unwrap();
        let lease = reopened.connections.acquire(host).await.unwrap();
        let handle = lease.handle().await.unwrap();
        let out = crate::ssh::exec(&handle, "printf agent-ok", Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(out.stdout, "agent-ok");
    }
}

async fn terminal_transfer(
    events: &mut tokio::sync::broadcast::Receiver<CoreEvent>,
    id: &str,
) -> crate::model::Transfer {
    tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let CoreEvent::Transfer { transfer } = events.recv().await.unwrap() else { continue };
            if transfer.id == id && matches!(transfer.state, TransferState::Done | TransferState::Failed | TransferState::Cancelled) {
                break transfer;
            }
        }
    }).await.expect("transfer should report a terminal outcome")
}

/// Use the large file from the resumable upload so another writer can intervene
/// after the download starts and before publication.
pub(crate) async fn exercise_downloads(core: &Core, host: &str, remote: &str, bytes: &[u8]) {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("download.bin");
    let mut events = core.subscribe_events();
    for expected in [TransferState::Done, TransferState::Cancelled, TransferState::Failed] {
        let id = core.sftp.download(host, remote, target.clone()).await.unwrap();
        match expected {
            TransferState::Cancelled => core.sftp.cancel(&id),
            TransferState::Failed => std::fs::write(&target, b"other writer").unwrap(),
            _ => {}
        }
        let outcome = terminal_transfer(&mut events, &id).await;
        assert_eq!(outcome.state, expected, "{:?}", outcome.error);
        let content = std::fs::read(&target).unwrap();
        if expected == TransferState::Failed {
            assert_eq!(content, b"other writer");
            assert!(outcome.error.unwrap().contains("destination changed"));
        } else {
            assert!(content == bytes);
        }
    }
}

/// Observe the real destination over a second channel before disconnecting the
/// transport. The server delays its exit status so the client must reconcile.
pub(crate) async fn lost_publication_reply(core: &Core, host: &str) {
    let dir = format!("/tmp/rookery-reply-{}", crate::new_id());
    let remote = format!("{dir}/sample");
    let local = tempfile::tempdir().unwrap();
    let source = local.path().join("sample");
    let payload = b"replacement after interruption";
    std::fs::write(&source, payload).unwrap();
    core.sftp.mkdir(host, &dir).await.unwrap();
    core.sftp.create_file(host, &remote).await.unwrap();
    let conn = core.sftp.conn(host).await.unwrap();
    conn.delay_publication_reply
        .store(true, std::sync::atomic::Ordering::Relaxed);
    let mut events = core.subscribe_events();
    let id = core.sftp.upload(host, source, &dir).await.unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        while core.sftp.read_small(host, &remote, 128).await.unwrap() != payload {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("server did not install replacement");
    core.connections.close(host).await;
    let mut paused = false;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let CoreEvent::Transfer { transfer } = events.recv().await.unwrap() else {
                continue;
            };
            if transfer.id != id {
                continue;
            }
            match transfer.state {
                TransferState::Paused if !paused => {
                    paused = true;
                    core.connections.acquire(host).await.unwrap();
                }
                TransferState::Done => break,
                TransferState::Failed | TransferState::Cancelled => panic!("{transfer:?}"),
                _ => {}
            }
        }
    })
    .await
    .expect("publication did not reconcile");
    assert!(paused, "the upload finished without losing its reply");
    let current = core.sftp.conn(host).await.unwrap();
    assert!(!std::sync::Arc::ptr_eq(&conn.handle, &current.handle));
    assert_eq!(
        core.sftp.read_small(host, &remote, 128).await.unwrap(),
        payload
    );
    core.sftp.delete(host, &dir, true, true).await.unwrap();
    core.sftp.close(host).await;
}
