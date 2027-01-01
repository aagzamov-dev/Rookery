#![cfg(unix)]

use rookery_core::{
    model::{AuthKind, Host, Identity, KnownHost},
    Core, Error,
};
use russh::{
    keys::{
        agent::client::AgentClient,
        ssh_key::LineEnding,
        Algorithm, HashAlg, PrivateKey, PublicKey, PublicKeyBase64,
    },
    server::{self, ChannelOpenHandle, Server, Session, VerifiedPublicKey},
    Channel, ChannelId,
};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixListener,
};

#[derive(Clone, Default)]
struct Fixture {
    allow: Arc<AtomicBool>,
    drop_key_reply: Arc<AtomicBool>,
    password_attempts: Arc<AtomicUsize>,
    slow_offer: Arc<AtomicBool>,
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

    async fn auth_publickey_offered(
        &mut self, _: &str, _: server::PublicKeyOffer<'_>,
    ) -> Result<server::Auth, Self::Error> {
        if self.slow_offer.swap(false, SeqCst) {
            tokio::time::sleep(Duration::from_secs(11)).await;
        }
        Ok(server::Auth::Accept)
    }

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
        // The system SSH client's connectivity probe must leave the installed key intact.
        if data != b"true" {
            self.installs.fetch_add(1, SeqCst);
            *self.installed.lock().unwrap() = String::from_utf8(data.to_vec()).unwrap();
        }
        session.channel_success(id)?;
        session.exit_status_request(id, 0)?;
        session.close(id)
    }
}

#[tokio::test]
async fn passwordless_only_switches_the_verified_host() {
    // Give the entire child process a disposable home without changing other tests' environment.
    if std::env::var_os("ROOKERY_FIXTURE_HOME").is_none() {
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let executable = std::env::current_exe().unwrap();
        let socket = dir.path().join("agent.sock");
        let mut child = if std::path::Path::new("/usr/bin/ssh-agent").exists() {
            // Agent exits with this child. Never add a fixture key to a user's agent.
            let mut agent = std::process::Command::new("/usr/bin/ssh-agent");
            agent.arg("-a").arg(&socket).arg(executable);
            agent
        } else {
            let mut command = std::process::Command::new(executable);
            command.env("SSH_AUTH_SOCK", &socket);
            command
        };
        let status = child
            .args(["--exact", "passwordless_only_switches_the_verified_host"])
            .env_remove("SSH_AGENT_PID")
            .env("HOME", dir.path())
            .env("ROOKERY_FIXTURE_HOME", dir.path())
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let home = std::path::PathBuf::from(std::env::var_os("ROOKERY_FIXTURE_HOME").unwrap());
    assert_eq!(dirs::home_dir().unwrap(), home);
    let socket = home.join("agent.sock");
    assert_eq!(std::env::var_os("SSH_AUTH_SOCK").unwrap(), socket.as_os_str());
    let core = Core::init(&home).unwrap();
    core.vault.lock().create("master password").unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let host_key = PrivateKey::random(&mut ssh_rand::rng(), Algorithm::Ed25519).unwrap();
    let fingerprint = host_key.public_key().fingerprint(HashAlg::Sha256).to_string();
    let known_hosts = home.join("known_hosts");
    std::fs::write(&known_hosts, format!("[127.0.0.1]:{port} {}\n", host_key.public_key().to_openssh().unwrap()))
        .unwrap();
    let mut config = server::Config::default();
    config.keys.push(host_key);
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
    let old_fingerprint = PrivateKey::random(&mut ssh_rand::rng(), Algorithm::Ed25519)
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
    assert!(uuid::Uuid::parse_str(&id).is_ok());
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
    let initial_lease = core.connections.acquire("target").await.unwrap();
    assert_eq!(state.password_attempts.load(SeqCst), 1);

    // Reuse the authorized key in a protected file and an isolated agent.
    let key = russh::keys::load_secret_key(&path, None).unwrap();
    let protected = key.encrypt(&mut ssh_rand::rng(), "test passphrase").unwrap();
    let protected_path = home.join(".ssh/protected_key");
    std::fs::write(
        &protected_path,
        protected.to_openssh(LineEnding::LF).unwrap().as_bytes(),
    )
    .unwrap();
    std::fs::set_permissions(&protected_path, std::fs::Permissions::from_mode(0o600)).unwrap();

    let has_agent = Path::new("/usr/bin/ssh-agent").exists();
    for (host_id, passphrase) in [("protected-file", "test passphrase"), ("agent", "")] {
        if passphrase.is_empty() && !has_agent {
            continue;
        }
        let host = save(host_id);
        let private = host_id == "protected-file";
        let host = if private {
            core.save_host_login(
                host, None, None, old.clone(), Some("test-password"), None, None, None, false, false, true,
            ).unwrap().0
        } else {
            host
        };
        let source_id = host.identity_id.as_deref().unwrap();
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
                source_id,
                "deploy",
                Some("protected_key".into()),
                passphrase.into(),
                String::new(),
            )
        };
        if passphrase.is_empty() {
            assert!(matches!(setup().await, Err(Error::SecretRequired(_))));
            let mut agent = AgentClient::connect_env().await.unwrap();
            agent.add_identity(&key, &[]).await.unwrap();
        }
        // A lost key verification reply must never trigger password-based installation.
        state.drop_key_reply.store(true, SeqCst);
        let interrupted = setup().await;
        assert!(!state.drop_key_reply.load(SeqCst));
        assert_eq!(state.password_attempts.load(SeqCst), 1);
        assert_eq!(state.installs.load(SeqCst), 1);
        assert_eq!(core.db.get_host(host_id).unwrap().identity_id.as_deref(), Some(source_id));
        assert!(matches!(interrupted, Err(Error::Ssh(_) | Error::SshIo(_))));

        let id = setup().await.unwrap();
        assert_eq!(id.starts_with("private-"), private);
        assert_ne!(id, source_id);
        let login = core.db.get_identity(&id).unwrap();
        assert_eq!(
            core.vault.lock().has(&login.secret_id("passphrase")),
            !passphrase.is_empty()
        );
        let lease = core.connections.acquire(&host.id).await.unwrap();
        drop(lease);
        core.connections.close(&host.id).await;
        if passphrase.is_empty() {
            let mut agent = AgentClient::connect_env().await.unwrap();
            agent.remove_identity(key.public_key()).await.unwrap();
        }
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

    drop(initial_lease);
    core.connections.close("target").await;
    let key = PrivateKey::read_openssh_file(&path).unwrap();
    let encrypted = key.encrypt(&mut ssh_rand::rng(), "fixture passphrase").unwrap();
    std::fs::write(&path, encrypted.to_openssh(russh::keys::ssh_key::LineEnding::LF).unwrap().as_bytes()).unwrap();

    if has_agent {
        let mut agent = AgentClient::connect_env().await.unwrap();
        assert!(agent.request_identities().await.unwrap().is_empty());
        assert!(matches!(core.connections.acquire("target").await, Err(rookery_core::Error::SecretRequired(_))));
        agent.add_identity(&key, &[]).await.unwrap();
        let lease = core.connections.acquire("target").await.unwrap();
        drop(lease);
        core.connections.close("target").await;
        agent.remove_identity(key.public_key()).await.unwrap();
        assert!(matches!(core.connections.acquire("target").await, Err(rookery_core::Error::SecretRequired(_))));
        drop(agent);
        std::fs::rename(&socket, home.join("original-agent.sock")).unwrap();
    }

    assert_agent_unavailable(&core, Duration::from_secs(2), "load this key").await;
    drop(UnixListener::bind(&socket).unwrap());
    assert_agent_unavailable(&core, Duration::from_secs(2), "load this key").await;
    std::fs::remove_file(&socket).unwrap();

    // Stop an agent that accepts the connection but never answers an identity list request.
    let listening = stalled_agent(&socket, None);
    assert_agent_unavailable(&core, Duration::from_secs(8), "load this key").await;
    listening.abort();
    assert!(listening.await.unwrap_err().is_cancelled());
    std::fs::remove_file(&socket).unwrap();

    // If the agent lists the key but never signs, credential guidance still wins over the SSH timeout.
    // Leave less than the normal 15-second signing budget on the 25-second login.
    state.slow_offer.store(true, SeqCst);
    let signing = stalled_agent(&socket, Some(key.public_key()));
    assert_agent_unavailable(&core, Duration::from_secs(28), "could not sign").await;
    signing.abort();
    assert!(signing.await.unwrap_err().is_cancelled());
    std::fs::remove_file(&socket).unwrap();

    core.vault.lock().set(&login.secret_id("passphrase"), "fixture passphrase").unwrap();
    core.connections.acquire("target").await.unwrap();
}

async fn assert_agent_unavailable(core: &Core, deadline: Duration, guidance: &str) {
    let result = tokio::time::timeout(deadline, core.connections.acquire("target")).await;
    assert!(
        matches!(&result, Ok(Err(rookery_core::Error::SecretRequired(message))) if message.contains(guidance)),
        "expected local SSH agent guidance, received {:?}",
        result.map(|result| result.err()),
    );
}

fn stalled_agent(path: &Path, listed_key: Option<&PublicKey>) -> tokio::task::JoinHandle<()> {
    let listener = UnixListener::bind(path).unwrap();
    let listed_key = listed_key.map(|key| key.to_bytes().unwrap());
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 5];
        stream.read_exact(&mut request).await.unwrap();
        // SSH agent identity list request and one identity reply.
        assert_eq!(request, [0, 0, 0, 1, 11]);
        if let Some(key) = listed_key {
            let len = u32::try_from(key.len()).unwrap();
            stream.write_u32(13 + len).await.unwrap();
            stream.write_u8(12).await.unwrap();
            stream.write_u32(1).await.unwrap();
            stream.write_u32(len).await.unwrap();
            stream.write_all(&key).await.unwrap();
            stream.write_u32(0).await.unwrap();
            stream.read_exact(&mut request).await.unwrap();
            assert_eq!(request[4], 13, "expected signature request");
        }
        std::future::pending::<()>().await;
    })
}
