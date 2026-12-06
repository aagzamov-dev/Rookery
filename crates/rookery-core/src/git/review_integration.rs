use super::review::{GitReview, GitReviewInput, GitReviewState};
use super::{folder_command, run, shell_quote, status};
use crate::model::{AuthKind, EnvLabel, Host, Identity};
use crate::{Core, Error};
use std::path::Path;
use std::time::Duration;

fn local(folder: &Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .current_dir(folder)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

async fn test_host(core: &Core, target: &str) -> Host {
    let (credentials, address) = target.rsplit_once('@').unwrap();
    let (user, password) = credentials.split_once(':').unwrap();
    let (address, port) = address.rsplit_once(':').unwrap();
    core.vault
        .lock()
        .create("test-only master password")
        .unwrap();
    let identity = core
        .db
        .save_identity(Identity {
            id: String::new(),
            name: "Offline test".into(),
            username: user.into(),
            auth: AuthKind::Password,
            key_path: None,
            has_password: false,
            has_key: false,
            has_passphrase: false,
            has_sudo: false,
            updated_at: 0,
        })
        .unwrap();
    core.vault
        .lock()
        .set(&identity.secret_id("password"), password)
        .unwrap();
    let host = core
        .db
        .save_host(Host {
            id: String::new(),
            group_id: None,
            name: "Offline production fixture".into(),
            address: address.into(),
            port: port.parse().unwrap(),
            env_label: EnvLabel::Prod,
            tags: vec![],
            identity_id: Some(identity.id),
            jump_host_id: None,
            theme: None,
            start_view: Default::default(),
            start_folder: None,
            auto_reconnect: true,
            keepalive_s: 30,
            log_session: false,
            refresh: Default::default(),
            sort: 0,
            created_at: 0,
            updated_at: 0,
        })
        .unwrap();
    match core.connections.acquire(&host.id).await {
        Err(Error::UnknownHostKey { fingerprint, .. }) => core
            .connections
            .trust_pending_key(&host.id, &fingerprint)
            .unwrap(),
        Err(error) => panic!("{error}"),
        Ok(_) => {}
    }
    host
}

async fn wait_for_review(core: &Core, id: &str) -> GitReview {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let review = core.git_reviews.status(id).unwrap();
            if matches!(
                review.state,
                GitReviewState::Ready
                    | GitReviewState::Applied
                    | GitReviewState::Failed
                    | GitReviewState::Cancelled
            ) {
                break review;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("Git review did not settle")
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires an isolated ROOKERY_TEST_SSH fixture"]
async fn offline_git_review_over_ssh() {
    let target = std::env::var("ROOKERY_TEST_SSH").expect("supply the isolated SSH fixture");
    let data = tempfile::tempdir().unwrap();
    let computer = tempfile::tempdir().unwrap();
    let core = Core::init(data.path()).unwrap();
    let host = test_host(&core, &target).await;
    let lease = core.connections.acquire(&host.id).await.unwrap();
    let handle = lease.handle().await.unwrap();
    let remote = run(&handle, "mktemp -d /tmp/rookery-offline-test.XXXXXX", 10)
        .await
        .unwrap();
    let remote = remote.trim();
    run(&handle, &format!(
        "cd {} && git init -q -b main && git config user.name Server && git config user.email server@example.com && git config branch.main.mergeOptions '--squash --no-commit' && git remote add origin file:///no-offline-origin && printf 'FROM scratch\\n' > Dockerfile && git add Dockerfile && git commit -qm base",
        shell_quote(remote),
    ), 20).await.unwrap();

    let local_path = computer.path();
    local(local_path, &["init", "-q", "-b", "main"]);
    local(local_path, &["config", "user.name", "Laptop"]);
    local(local_path, &["config", "user.email", "laptop@example.com"]);
    std::fs::write(local_path.join("Dockerfile"), "FROM scratch\n").unwrap();
    local(local_path, &["add", "Dockerfile"]);
    local(local_path, &["commit", "-qm", "base"]);
    std::fs::write(local_path.join("compose.yaml"), "services: {}\n").unwrap();
    local(local_path, &["add", "compose.yaml"]);
    local(local_path, &["commit", "-qm", "Add compose file"]);
    std::fs::write(
        local_path.join("Dockerfile"),
        "FROM scratch\nLABEL test=one\n",
    )
    .unwrap();
    local(local_path, &["commit", "-qam", "Label image"]);

    let start = || {
        core.git_reviews
            .start(
                host.id.clone(),
                remote.into(),
                GitReviewInput::Compare {
                    source_folder: local_path.to_str().unwrap().into(),
                    source_tip: "main".into(),
                },
            )
            .unwrap()
    };

    let initial = status(&core.connections, &host.id, remote)
        .await
        .unwrap()
        .head
        .unwrap();
    let first = start();
    let review = wait_for_review(&core, &first).await;
    assert!(
        matches!(review.state, GitReviewState::Ready),
        "{:?}",
        review.message
    );
    assert_eq!(review.commits.len(), 2);
    assert!(review.source.unwrap().matched_by_tree);
    let files = core.git_reviews.files(&first, Some(0)).await.unwrap();
    assert_eq!(files[0].path, "compose.yaml");
    let diff = core.git_reviews.diff(&first, Some(0), 0).await.unwrap();
    assert_eq!(diff.left, "");
    assert_eq!(diff.right, "services: {}\n");
    assert_eq!(
        status(&core.connections, &host.id, remote)
            .await
            .unwrap()
            .head
            .unwrap(),
        initial
    );

    assert!(core
        .git_reviews
        .apply(&first, Some("Wrong host".into()))
        .is_err());
    core.git_reviews
        .apply(&first, Some(host.name.clone()))
        .unwrap();
    let applied = wait_for_review(&core, &first).await;
    assert!(
        matches!(applied.state, GitReviewState::Applied),
        "{:?}",
        applied.message
    );
    assert_eq!(
        status(&core.connections, &host.id, remote)
            .await
            .unwrap()
            .head
            .unwrap()
            .oid,
        applied.tip.unwrap()
    );

    std::fs::write(
        local_path.join("compose.yaml"),
        "services:\n  app:\n    build: .\n",
    )
    .unwrap();
    local(local_path, &["commit", "-qam", "Configure the app service"]);
    let second = start();
    let review = wait_for_review(&core, &second).await;
    assert!(
        matches!(review.state, GitReviewState::Ready),
        "{:?}",
        review.message
    );
    assert!(review.source.unwrap().matched_by_tree);
    assert_eq!(review.commits.len(), 1);
    let simulate_drop = std::env::var_os("ROOKERY_TEST_GIT_APPLY_PROBE").is_some();
    if simulate_drop {
        // Only the disposable SSH fixture installs the Git wrapper that delays the merge reply.
        run(&handle, "touch /tmp/rookery-test-drop-apply", 10)
            .await
            .unwrap();
    }
    core.git_reviews
        .apply(&second, Some(host.name.clone()))
        .unwrap();
    let handle = if simulate_drop {
        run(&handle, "i=0; until test -f /tmp/rookery-test-applied; do i=$((i+1)); test $i -lt 100 || exit 1; sleep 0.05; done", 10).await.unwrap();
        core.connections.close(&host.id).await;
        let connection = core.connections.acquire(&host.id).await.unwrap();
        connection.handle().await.unwrap()
    } else {
        handle
    };
    let applied = wait_for_review(&core, &second).await;
    assert!(
        matches!(applied.state, GitReviewState::Applied),
        "{:?}",
        applied.message
    );
    let target = status(&core.connections, &host.id, remote).await.unwrap();
    assert!(target.files.is_empty());
    assert_eq!(
        target.head.unwrap().tree,
        super::native::status(local_path.to_str().unwrap())
            .await
            .unwrap()
            .head
            .unwrap()
            .tree
    );

    let plain = computer.path().join("offline.patch");
    std::fs::write(&plain, "diff --git a/Dockerfile b/Dockerfile\n--- a/Dockerfile\n+++ b/Dockerfile\n@@ -1,2 +1,2 @@\n FROM scratch\n-LABEL test=one\n+LABEL test=two\n").unwrap();
    let upload = || {
        core.git_reviews
            .start(
                host.id.clone(),
                remote.into(),
                GitReviewInput::Upload {
                    path: plain.to_str().unwrap().into(),
                    message: Some("Apply configuration patch".into()),
                },
            )
            .unwrap()
    };

    let blocked_by_dirty_tree = upload();
    let review = wait_for_review(&core, &blocked_by_dirty_tree).await;
    assert!(
        matches!(review.state, GitReviewState::Ready),
        "{:?}",
        review.message
    );
    run(
        &handle,
        &folder_command(remote, "printf 'local draft\n' > local-draft.txt").unwrap(),
        10,
    )
    .await
    .unwrap();
    let before = status(&core.connections, &host.id, remote)
        .await
        .unwrap()
        .head
        .unwrap();
    if core
        .git_reviews
        .apply(&blocked_by_dirty_tree, Some(host.name.clone()))
        .is_ok()
    {
        assert!(matches!(
            wait_for_review(&core, &blocked_by_dirty_tree).await.state,
            GitReviewState::Failed
        ));
    } else {
        core.git_reviews.cancel(&blocked_by_dirty_tree).unwrap();
    }
    assert_eq!(
        status(&core.connections, &host.id, remote)
            .await
            .unwrap()
            .head
            .unwrap(),
        before
    );
    run(
        &handle,
        &folder_command(remote, "rm -- local-draft.txt").unwrap(),
        10,
    )
    .await
    .unwrap();

    let blocked_by_new_commit = upload();
    let review = wait_for_review(&core, &blocked_by_new_commit).await;
    assert!(
        matches!(review.state, GitReviewState::Ready),
        "{:?}",
        review.message
    );
    run(
        &handle,
        &folder_command(remote, "git commit --allow-empty -qm external-update").unwrap(),
        10,
    )
    .await
    .unwrap();
    let before = status(&core.connections, &host.id, remote)
        .await
        .unwrap()
        .head
        .unwrap();
    if core
        .git_reviews
        .apply(&blocked_by_new_commit, Some(host.name.clone()))
        .is_ok()
    {
        assert!(matches!(
            wait_for_review(&core, &blocked_by_new_commit).await.state,
            GitReviewState::Failed
        ));
    } else {
        core.git_reviews.cancel(&blocked_by_new_commit).unwrap();
    }
    assert_eq!(
        status(&core.connections, &host.id, remote)
            .await
            .unwrap()
            .head
            .unwrap(),
        before
    );

    let id = core
        .git_reviews
        .start(
            host.id.clone(),
            remote.into(),
            GitReviewInput::Upload {
                path: plain.to_str().unwrap().into(),
                message: Some("Apply configuration patch".into()),
            },
        )
        .unwrap();
    let review = wait_for_review(&core, &id).await;
    assert!(
        matches!(review.state, GitReviewState::Ready),
        "{:?}",
        review.message
    );
    assert_eq!(review.commits[0].subject, "Apply configuration patch");
    core.git_reviews
        .apply(&id, Some(host.name.clone()))
        .unwrap();
    assert!(matches!(
        wait_for_review(&core, &id).await.state,
        GitReviewState::Applied
    ));

    // A deployment-only ignored file must survive a patch that adds that path.
    run(&handle, &folder_command(remote, "printf '.env\\n' >> .git/info/exclude && printf 'private server configuration\\n' > .env").unwrap(), 10).await.unwrap();
    let before = status(&core.connections, &host.id, remote)
        .await
        .unwrap()
        .head
        .unwrap();
    std::fs::write(&plain, "diff --git a/.env b/.env\nnew file mode 100644\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+NEW_VALUE=fixture\n").unwrap();
    let id = core
        .git_reviews
        .start(
            host.id.clone(),
            remote.into(),
            GitReviewInput::Upload {
                path: plain.to_str().unwrap().into(),
                message: Some("Add deployment config".into()),
            },
        )
        .unwrap();
    let preview = wait_for_review(&core, &id).await;
    assert!(
        matches!(preview.state, GitReviewState::Ready),
        "{:?}",
        preview.message
    );
    let result = core.git_reviews.apply(&id, Some(host.name.clone()));
    if result.is_ok() {
        assert!(matches!(
            wait_for_review(&core, &id).await.state,
            GitReviewState::Failed
        ));
    }
    assert_eq!(
        status(&core.connections, &host.id, remote)
            .await
            .unwrap()
            .head
            .unwrap(),
        before
    );
    assert_eq!(
        run(&handle, &folder_command(remote, "cat .env").unwrap(), 10)
            .await
            .unwrap()
            .trim(),
        "private server configuration"
    );

    run(
        &handle,
        &folder_command(
            remote,
            r"printf '\377\n' > opaque.txt && git add opaque.txt && git commit -qm opaque",
        )
        .unwrap(),
        10,
    )
    .await
    .unwrap();
    std::fs::write(
        &plain,
        "diff --git a/opaque.txt b/opaque.txt\nold mode 100644\nnew mode 100755\n",
    )
    .unwrap();
    let id = upload();
    let invalid = wait_for_review(&core, &id).await;
    assert!(matches!(invalid.state, GitReviewState::Failed));
    assert!(invalid.message.unwrap().contains("UTF-8"));

    core.git_reviews.shutdown().await;
    assert!(remote.starts_with("/tmp/rookery-offline-test."));
    run(&handle, &format!("rm -rf -- {}", shell_quote(remote)), 10)
        .await
        .unwrap();
}
