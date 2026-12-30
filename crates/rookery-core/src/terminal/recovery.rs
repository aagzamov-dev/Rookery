//! Loopback-only SSH fixture. It returns a fixed prompt and never executes input.
use super::*;
use crate::model::{AuthKind, Identity, SessionState};
use russh::{server, Channel, ChannelId};
use std::time::Duration;
use tokio::net::TcpListener;

struct Prompt;

impl server::Handler for Prompt {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _: &str,
        _: &str,
    ) -> std::result::Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        id: ChannelId,
        session: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        session.channel_success(id)?;
        session.data(id, "prompt")
    }
}

#[tokio::test]
#[ignore = "requires loopback sockets"]
async fn dropped_transport_reports_loss_and_reopens_on_a_new_connection() {
    tokio::time::timeout(Duration::from_secs(15), run())
        .await
        .unwrap();
}

async fn run() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut config = server::Config::default();
    config.keys.push(russh::keys::PrivateKey::random(
        &mut ssh_rand::rng(),
        russh::keys::Algorithm::Ed25519,
    ).unwrap());
    let config = Arc::new(config);
    let (tx, mut sockets) = mpsc::unbounded_channel();
    let fixture = tokio::spawn(async move {
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let socket = socket.into_std().unwrap();
            let control = socket.try_clone().unwrap();
            let stream = tokio::net::TcpStream::from_std(socket).unwrap();
            let config = config.clone();
            let tx = tx.clone();
            tokio::spawn(async move {
                if let Ok(session) = server::run_stream(config, stream, Prompt).await {
                    let _ = tx.send(control);
                    let _ = session.await;
                }
            });
        }
    });
    let tmp = tempfile::tempdir().unwrap();
    let core = crate::Core::init(tmp.path()).unwrap();
    core.vault.lock().create("test password").unwrap();
    let identity = core
        .db
        .save_identity(Identity {
            id: String::new(),
            name: "test".into(),
            username: "test".into(),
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
        .set(&identity.secret_id("password"), &new_id())
        .unwrap();
    let mut host = crate::db::tests::host("loopback", None);
    host.address = "127.0.0.1".into();
    host.port = port;
    host.identity_id = Some(identity.id);
    let host = core.db.save_host(host).unwrap();
    let Err(Error::UnknownHostKey { fingerprint, .. }) = core.connections.acquire(&host.id).await
    else {
        panic!("first contact should require trust");
    };
    assert!(core.connections.trust_pending_key(&host.id, "different").is_err());
    core.db.trust_host_key(&host.id, "ssh-ed25519", "previous").unwrap();
    let Err(Error::HostKeyChanged { expected, actual, .. }) = core.connections.acquire(&host.id).await
    else {
        panic!("a changed host key must block reconnect");
    };
    assert_eq!(expected, "previous");
    assert_eq!(actual, fingerprint);
    assert!(!core.connections.is_connected(&host.id));
    core.connections
        .trust_pending_key(&host.id, &fingerprint)
        .unwrap();
    let _tab = core.connections.acquire(&host.id).await.unwrap();
    let mut events = core.subscribe_events();
    let req = TermOpen {
        host_id: host.id.clone(),
        cols: 100,
        rows: 40,
        cwd: None,
        container: None,
        log: false,
        tmux_id: None,
    };
    for attempt in 0..2 {
        let id = core.terminals.open(req.clone()).await.unwrap();
        core.terminals.ready(&id).unwrap();
        loop {
            if let CoreEvent::TermData { term_id, data } = events.recv().await.unwrap() {
                assert_eq!(term_id, id);
                assert_eq!(B64.decode(data).unwrap(), b"prompt");
                break;
            }
        }
        if attempt == 1 {
            break;
        }
        while let Ok(socket) = sockets.try_recv() {
            let _ = socket.shutdown(std::net::Shutdown::Both);
        }
        loop {
            if let CoreEvent::TermExit {
                term_id, reason, ..
            } = events.recv().await.unwrap()
            {
                assert_eq!(term_id, id);
                assert_eq!(reason.as_deref(), Some("connection lost"));
                break;
            }
        }
        core.connections.network_restored(std::slice::from_ref(&host.id));
        loop {
            if let CoreEvent::Session { info } = events.recv().await.unwrap() {
                if info.state == SessionState::Connected {
                    break;
                }
            }
        }
    }
    core.terminals.close_all().await;
    core.connections.close_all().await;
    fixture.abort();
}
