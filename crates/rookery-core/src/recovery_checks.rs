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
