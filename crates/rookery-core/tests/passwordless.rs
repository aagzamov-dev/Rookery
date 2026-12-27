#![cfg(unix)]

use rookery_core::{
    model::{AuthKind, Host, Identity, KnownHost},
    Core, Error,
};
use russh::{
    keys::{
        agent::{client::AgentClient, server::serve},
        ssh_key::LineEnding,
        Algorithm, HashAlg, PrivateKey, PublicKeyBase64,
    },
    server::{self, ChannelOpenHandle, Server, Session, VerifiedPublicKey},
    Channel, ChannelId,
};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        Arc,
    },
    time::Duration,
};

#[derive(Clone, Default)]
struct Fixture {
    allow: Arc<AtomicBool>,
    drop_key_reply: Arc<AtomicBool>,
    password_attempts: Arc<AtomicUsize>,
    installs: Arc<AtomicUsize>,
    installed: Arc<std::sync::Mutex<String>>,
}

impl Server for Fixture {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for Fixture {
    type Error = russh::Error;

    async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<server::Auth, Self::Error> {
        if self.drop_key_reply.swap(false, SeqCst) {
            return Err(russh::Error::Disconnect);
        }
        Ok(
            if user == "deploy"
                && self.allow.load(SeqCst)
                && self
                    .installed
                    .lock()
                    .unwrap()
                    .contains(&key.public_key.public_key_base64())
            {
                server::Auth::Accept
            } else {
                server::Auth::reject()
            },
        )
    }

    async fn auth_password(&mut self, user: &str, pw: &str) -> Result<server::Auth, Self::Error> {
        self.password_attempts.fetch_add(1, SeqCst);
        Ok(if user == "deploy" && pw == "test-password" {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        })
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<server::Msg>,
        reply: ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(&mut self, id: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        self.installs.fetch_add(1, SeqCst);
        *self.installed.lock().unwrap() = String::from_utf8(data.to_vec()).unwrap();
        session.channel_success(id)?;
        session.exit_status_request(id, 0)?;
        session.close(id)
    }
}

#[tokio::test]
async fn passwordless_only_switches_the_verified_host() {
    // Give the entire child process a disposable home without changing other tests' environment.
    if std::env::var_os("ROOKERY_FIXTURE_HOME").is_none() {
        // Keep the Unix socket path short even on macOS, where TMPDIR can be long.
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "passwordless_only_switches_the_verified_host"])
            .env("HOME", dir.path())
            .env("ROOKERY_FIXTURE_HOME", dir.path())
            .env("SSH_AUTH_SOCK", dir.path().join("agent.sock"))
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let home = std::path::PathBuf::from(std::env::var_os("ROOKERY_FIXTURE_HOME").unwrap());
    assert_eq!(dirs::home_dir().unwrap(), home);
    let core = Core::init(&home).unwrap();
    core.vault.lock().create("master password").unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let host_key = PrivateKey::random(&mut rand_ssh::rng(), Algorithm::Ed25519).unwrap();
    let fingerprint = host_key.public_key().fingerprint(HashAlg::Sha256).to_string();
    let known_hosts = home.join("known_hosts");
    std::fs::write(
        &known_hosts,
        format!("[127.0.0.1]:{port} {}\n", host_key.public_key().to_openssh().unwrap()),
    )
    .unwrap();
    let mut config = server::Config::default();
    config.keys = vec![host_key];
    config.auth_rejection_time = Duration::ZERO;
    let config = Arc::new(config);
    let state = Fixture::default();
    let mut server = state.clone();
    tokio::spawn(async move { server.run_on_socket(config, &listener).await.unwrap() });
    let old: Identity = serde_json::from_value(serde_json::json!({
        "id":"shared", "name":"Shared", "username":"deploy", "auth":"password"
    }))
    .unwrap();
    core.db.save_identity(old.clone()).unwrap();
    core.vault
        .lock()
        .set(&old.secret_id("password"), "test-password")
        .unwrap();
    let save = |id: &str| {
        let h: Host = serde_json::from_value(serde_json::json!({
            "id":id, "name":id, "address":"127.0.0.1", "port":port, "identity_id":"shared"
        }))
        .unwrap();
        core.db.save_host(h).unwrap()
    };
    let host = save("target");
    save("other");
    let setup = |key| {
        core.connections.setup_passwordless(
            &host.id,
            host.updated_at,
            "shared",
            "deploy",
            key,
            String::new(),
            String::new(),
        )
    };
    assert!(matches!(core.connections.acquire("target").await,
        Err(Error::UnknownHostKey { fingerprint: seen, .. }) if seen == fingerprint));
    assert!(setup(None).await.is_err());
    assert!(!home.join(".ssh").exists());
    assert!(core.db.get_known_host("target").unwrap().is_none());
    let old_fingerprint = PrivateKey::random(&mut rand_ssh::rng(), Algorithm::Ed25519)
        .unwrap()
        .public_key()
        .fingerprint(HashAlg::Sha256)
        .to_string();
    core.db
        .put_known_host(&KnownHost {
            host_id: host.id.clone(),
            key_type: "ssh-ed25519".into(),
            fingerprint: old_fingerprint.clone(),
            first_seen: 1,
            last_seen: 1,
        })
        .unwrap();
    assert!(matches!(core.connections.acquire("target").await,
        Err(Error::HostKeyChanged { expected, actual, .. }) if expected == old_fingerprint && actual == fingerprint));
    assert_eq!(
        core.db.get_known_host("target").unwrap().unwrap().fingerprint,
        old_fingerprint
    );
    assert_eq!(state.password_attempts.load(SeqCst), 0);
    core.connections.trust_pending_key("target", &fingerprint).unwrap();
    assert!(setup(None).await.is_err());
    assert_eq!(state.installs.load(SeqCst), 1);
    assert_eq!(
        core.db.get_host("target").unwrap().identity_id.as_deref(),
        Some("shared")
    );
    assert_eq!(core.db.list_identities().unwrap().len(), 1);
    use std::os::unix::fs::PermissionsExt;
    let path = home.join(".ssh/id_ed25519");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    let error = setup(Some("id_ed25519".into())).await.unwrap_err();
    assert!(error.to_string().contains("chmod 600"), "{error}");
    assert_eq!(state.installs.load(SeqCst), 1);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    state.allow.store(true, SeqCst);
    let id = setup(Some("id_ed25519".into())).await.unwrap();
    assert_eq!(state.installs.load(SeqCst), 1);
    assert_eq!(core.db.get_host("target").unwrap().identity_id.as_ref(), Some(&id));
    assert_eq!(
        core.db.get_host("other").unwrap().identity_id.as_deref(),
        Some("shared")
    );
    assert_eq!(core.db.get_identity("shared").unwrap().auth, AuthKind::Password);
    let login = core.db.get_identity(&id).unwrap();
    assert_eq!(login.auth, AuthKind::KeyFile);
    assert_eq!(login.key_path.as_deref(), Some("~/.ssh/id_ed25519"));
    assert!(core.vault.lock().has(&login.secret_id("sudo")));
    let _lease = core.connections.acquire("target").await.unwrap();
    assert_eq!(state.password_attempts.load(SeqCst), 1);

    // Reuse the authorized key in a protected file and an isolated agent.
    let key = russh::keys::load_secret_key(&path, None).unwrap();
    let protected = key.encrypt(&mut rand_ssh::rng(), "test passphrase").unwrap();
    let protected_path = home.join(".ssh/protected_key");
    std::fs::write(
        &protected_path,
        protected.to_openssh(LineEnding::LF).unwrap().as_bytes(),
    )
    .unwrap();
    std::fs::set_permissions(&protected_path, std::fs::Permissions::from_mode(0o600)).unwrap();

    let agent_listener = tokio::net::UnixListener::bind(home.join("agent.sock")).unwrap();
    let streams = futures_util::stream::poll_fn(move |cx| {
        agent_listener
            .poll_accept(cx)
            .map(|result| Some(result.map(|(stream, _)| stream)))
    });
    tokio::spawn(async move { serve(streams, ()).await.unwrap() });
    let mut agent = AgentClient::connect_env().await.unwrap();

    for (host_id, passphrase) in [("protected-file", "test passphrase"), ("agent", "")] {
        let host = save(host_id);
        core.db
            .put_known_host(&KnownHost {
                host_id: host.id.clone(),
                key_type: "ssh-ed25519".into(),
                fingerprint: fingerprint.clone(),
                first_seen: 1,
                last_seen: 1,
            })
            .unwrap();
        let setup = || {
            core.connections.setup_passwordless(
                &host.id,
                host.updated_at,
                "shared",
                "deploy",
                Some("protected_key".into()),
                passphrase.into(),
                String::new(),
            )
        };
        if passphrase.is_empty() {
            assert!(matches!(setup().await, Err(Error::SecretRequired(_))));
            agent.add_identity(&key, &[]).await.unwrap();
        }
        // A lost key verification reply must never trigger password-based installation.
        state.drop_key_reply.store(true, SeqCst);
        let interrupted = setup().await;
        assert!(!state.drop_key_reply.load(SeqCst));
        assert_eq!(state.password_attempts.load(SeqCst), 1);
        assert_eq!(state.installs.load(SeqCst), 1);
        assert_eq!(core.db.get_host(host_id).unwrap().identity_id.as_deref(), Some("shared"));
        assert!(matches!(interrupted, Err(Error::Ssh(_) | Error::SshIo(_))));

        let id = setup().await.unwrap();
        let login = core.db.get_identity(&id).unwrap();
        assert_eq!(
            core.vault.lock().has(&login.secret_id("passphrase")),
            !passphrase.is_empty()
        );
        let _lease = core.connections.acquire(&host.id).await.unwrap();
    }
    assert_eq!(state.password_attempts.load(SeqCst), 1);
    assert_eq!(state.installs.load(SeqCst), 1);

    // Check the same file with the system client, isolated from real config, keys and agents.
    if std::path::Path::new("/usr/bin/ssh").exists() {
        let output = tokio::process::Command::new("/usr/bin/ssh")
            .args([
                "-F",
                "/dev/null",
                "-oBatchMode=yes",
                "-oIdentitiesOnly=yes",
                "-oIdentityAgent=none",
                "-oStrictHostKeyChecking=yes",
                "-oGlobalKnownHostsFile=/dev/null",
                "-oConnectTimeout=5",
            ])
            .arg(format!("-oUserKnownHostsFile={}", known_hosts.display()))
            .arg("-i")
            .arg(home.join(".ssh/id_ed25519"))
            .args(["-p", &port.to_string(), "deploy@127.0.0.1", "true"])
            .output()
            .await
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
}
