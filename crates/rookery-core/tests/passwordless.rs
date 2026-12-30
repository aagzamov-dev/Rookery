#![cfg(unix)]

use rookery_core::{
    model::{AuthKind, Host, Identity, KnownHost},
    Core,
};
use russh::{
    keys::{Algorithm, HashAlg, PrivateKey, PublicKeyBase64},
    server::{self, Server, Session},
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

    async fn auth_publickey(&mut self, user: &str, key: server::VerifiedPublicKey<'_>) -> Result<server::Auth, Self::Error> {
        Ok(
            if user == "deploy"
                && self.allow.load(SeqCst)
                && self.installed.lock().unwrap().contains(&key.public_key.public_key_base64())
            {
                server::Auth::Accept
            } else {
                server::Auth::reject()
            },
        )
    }

    async fn auth_password(&mut self, user: &str, pw: &str) -> Result<server::Auth, Self::Error> {
        Ok(if user == "deploy" && pw == "test-password" { server::Auth::Accept } else { server::Auth::reject() })
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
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
        let dir = tempfile::tempdir().unwrap();
        let executable = std::env::current_exe().unwrap();
        let mut child = if std::path::Path::new("/usr/bin/ssh-agent").exists() {
            // Agent exits with this child. Never add a fixture key to a user's agent.
            let mut agent = std::process::Command::new("/usr/bin/ssh-agent");
            agent.arg("-a").arg(dir.path().join("agent.sock")).arg(executable);
            agent
        } else {
            std::process::Command::new(executable)
        };
        let status = child
            .env_remove("SSH_AUTH_SOCK")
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
    core.vault.lock().set(&old.secret_id("password"), "test-password").unwrap();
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
    assert!(setup(None).await.is_err());
    assert!(!home.join(".ssh").exists());
    core.db
        .put_known_host(&KnownHost {
            host_id: host.id.clone(),
            key_type: "ssh-ed25519".into(),
            fingerprint,
            first_seen: 1,
            last_seen: 1,
        })
        .unwrap();
    assert!(setup(None).await.is_err());
    assert_eq!(state.installs.load(SeqCst), 1);
    assert_eq!(core.db.get_host("target").unwrap().identity_id.as_deref(), Some("shared"));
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
    assert_eq!(core.db.get_host("other").unwrap().identity_id.as_deref(), Some("shared"));
    assert_eq!(core.db.get_identity("shared").unwrap().auth, AuthKind::Password);
    let login = core.db.get_identity(&id).unwrap();
    assert_eq!(login.auth, AuthKind::KeyFile);
    assert_eq!(login.key_path.as_deref(), Some("~/.ssh/id_ed25519"));
    assert!(core.vault.lock().has(&login.secret_id("sudo")));
    let initial_lease = core.connections.acquire("target").await.unwrap();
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
    if std::path::Path::new("/usr/bin/ssh-agent").exists() {
        use russh::keys::{agent::client::AgentClient, ssh_key::LineEnding};

        assert_eq!(std::env::var_os("SSH_AUTH_SOCK").unwrap(), home.join("agent.sock").as_os_str());
        core.connections.close("target").await;
        let key = PrivateKey::read_openssh_file(&path).unwrap();
        let encrypted = key.encrypt(&mut ssh_rand::rng(), "fixture passphrase").unwrap();
        std::fs::write(&path, encrypted.to_openssh(LineEnding::LF).unwrap().as_bytes()).unwrap();
        let mut agent = AgentClient::connect_env().await.unwrap();
        assert!(agent.request_identities().await.unwrap().is_empty());
        assert!(matches!(core.connections.acquire("target").await, Err(rookery_core::Error::SecretRequired(_))));
        agent.add_identity(&key, &[]).await.unwrap();
        let lease = core.connections.acquire("target").await.unwrap();
        drop(lease);
        core.connections.close("target").await;
        agent.remove_identity(key.public_key()).await.unwrap();
        assert!(matches!(core.connections.acquire("target").await, Err(rookery_core::Error::SecretRequired(_))));
    }
}
