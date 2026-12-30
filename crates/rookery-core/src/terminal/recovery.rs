//! Loopback-only SSH fixture. It returns a fixed prompt and never executes input.
use super::*;
use crate::model::{AuthKind, Identity, SessionState};
use russh::{server, Channel, ChannelId};
use std::time::Duration;
use tokio::net::TcpListener;

struct Prompt {
    input: mpsc::UnboundedSender<Vec<u8>>,
    sizes: mpsc::UnboundedSender<(u32, u32)>,
    closed: mpsc::UnboundedSender<()>,
    stall: bool,
    unread_channel: Option<Channel<server::Msg>>,
}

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
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        if self.stall {
            // Without a reader, russh never replenishes this channel's input window.
            self.unread_channel = Some(channel);
        }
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

    async fn data(
        &mut self,
        _: ChannelId,
        bytes: &[u8],
        _: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        let _ = self.input.send(bytes.to_vec());
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        _: ChannelId,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        let _ = self.sizes.send((cols, rows));
        Ok(())
    }

    async fn channel_close(
        &mut self,
        _: ChannelId,
        _: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        let _ = self.closed.send(());
        Ok(())
    }
}

struct Fixture {
    core: crate::Core,
    req: TermOpen,
    sockets: mpsc::UnboundedReceiver<std::net::TcpStream>,
    input: mpsc::UnboundedReceiver<Vec<u8>>,
    sizes: mpsc::UnboundedReceiver<(u32, u32)>,
    closed: mpsc::UnboundedReceiver<()>,
    task: tokio::task::JoinHandle<()>,
    _tmp: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Fixture {
    async fn open(&self, events: &mut broadcast::Receiver<CoreEvent>) -> String {
        let id = self.core.terminals.open(self.req.clone()).await.unwrap();
        self.core.terminals.ready(&id).unwrap();
        loop {
            if let CoreEvent::TermData { term_id, data } = events.recv().await.unwrap() {
                assert_eq!(term_id, id);
                assert_eq!(B64.decode(data).unwrap(), b"prompt");
                return id;
            }
        }
    }
}

async fn exit_reason(events: &mut broadcast::Receiver<CoreEvent>, id: &str) -> Option<String> {
    loop {
        if let CoreEvent::TermExit { term_id, reason, .. } = events.recv().await.unwrap() {
            assert_eq!(term_id, id);
            return reason;
        }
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
    let mut fixture = fixture(false).await;
    let core = &fixture.core;
    let host_id = &fixture.req.host_id;
    let _tab = core.connections.acquire(host_id).await.unwrap();
    let mut events = core.subscribe_events();
    let id = fixture.open(&mut events).await;
    assert_eq!(core.terminals.status(), (vec![id.clone()], vec![]));
    while let Ok(socket) = fixture.sockets.try_recv() {
        let _ = socket.shutdown(std::net::Shutdown::Both);
    }
    assert_eq!(exit_reason(&mut events, &id).await.as_deref(), Some("connection lost"));
    assert_eq!(core.terminals.status(), (vec![], vec![id.clone()]));
    core.connections.network_restored(std::slice::from_ref(host_id));
    loop {
        if let CoreEvent::Session { info } = events.recv().await.unwrap() {
            if info.state == SessionState::Connected {
                break;
            }
        }
    }
    let replacement = fixture.open(&mut events).await;
    assert_ne!(replacement, id);
    assert_eq!(core.terminals.status(), (vec![replacement], vec![id]));
    core.terminals.close_all().await;
    core.connections.close_all().await;
}

#[tokio::test]
#[ignore = "requires loopback sockets"]
async fn close_interrupts_a_stalled_input_write() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut fixture = fixture(true).await;
        let mut events = fixture.core.subscribe_events();
        let host_id = &fixture.req.host_id;
        let connections = &fixture.core.connections;
        let _tab = connections.acquire(host_id).await.unwrap();
        let id = fixture.open(&mut events).await;
        assert_eq!(connections.info(host_id).leases, 2);
        let terminals = &fixture.core.terminals;
        terminals.write(&id, vec![b'x'; 512 * 1024]).unwrap();
        let first = fixture.input.recv().await.unwrap();
        assert!(first.len() < 512 * 1024);
        terminals.write(&id, b"\r".to_vec()).unwrap();
        assert!(terminals.write(&id, vec![b'y'; 512 * 1024]).is_err());
        terminals.resize(&id, 110, 42).unwrap();
        let resized = std::time::Instant::now();
        let size = tokio::time::timeout(Duration::from_millis(500), fixture.sizes.recv()).await;
        eprintln!("stalled write resize after {:?}: {size:?}", resized.elapsed());
        assert_eq!(size.unwrap(), Some((110, 42)));
        let started = std::time::Instant::now();
        terminals.close(&id).unwrap();
        let result = tokio::time::timeout(Duration::from_millis(500), exit_reason(&mut events, &id)).await;
        eprintln!("stalled write close after {:?}: {result:?}", started.elapsed());
        assert_eq!(result.unwrap().as_deref(), Some("closed"));
        assert_eq!(connections.info(host_id).leases, 1);
        assert_eq!(tokio::time::timeout(Duration::from_millis(500), fixture.closed.recv()).await.unwrap(), Some(()));
        assert!(connections.is_connected(host_id));
    })
    .await
    .unwrap();
}

#[tokio::test]
#[ignore = "requires loopback sockets"]
async fn overflow_blocks_input_until_an_interrupt_and_keeps_the_shell_open() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut fixture = fixture(false).await;
        let mut events = fixture.core.subscribe_events();
        let id = fixture.open(&mut events).await;
        let terminals = &fixture.core.terminals;
        let paste = b"test input\n".repeat((1024 * 1024) / 11);
        terminals.write(&id, paste.clone()).unwrap();
        let overflow = terminals.write(&id, vec![b'y'; 11]);
        let enter = terminals.write(&id, b"\r".to_vec());
        eprintln!("1 MiB pending: overflow={overflow:?}, following Enter={enter:?}");
        assert_eq!(overflow.unwrap_err().to_string(), "terminal input queue is full");
        assert_eq!(enter.unwrap_err().to_string(), "terminal input queue is full");
        assert_eq!(terminals.status(), (vec![id.clone()], vec![]));
        terminals.resize(&id, 110, 42).unwrap();
        assert!(terminals.write(&id, vec![3]).is_err());

        let mut received = Vec::new();
        while received.len() < paste.len() {
            received.extend(fixture.input.recv().await.unwrap());
        }
        assert_eq!(received, paste);
        assert!(terminals.write(&id, b"\r".to_vec()).is_err());
        terminals.write(&id, vec![3]).unwrap();
        terminals.write(&id, b"next\r".to_vec()).unwrap();
        let mut resumed = Vec::new();
        while resumed.len() < 6 {
            resumed.extend(fixture.input.recv().await.unwrap());
        }
        assert_eq!(resumed, b"\x03next\r");
        terminals.close(&id).unwrap();
        assert_eq!(exit_reason(&mut events, &id).await.as_deref(), Some("closed"));
        let replacement = fixture.open(&mut events).await;
        assert_ne!(replacement, id);
        assert!(terminals.write(&id, b"stale\r".to_vec()).is_err());
        terminals.write(&replacement, b"fresh\r".to_vec()).unwrap();
        assert_eq!(fixture.input.recv().await.unwrap(), b"fresh\r");
    })
    .await
    .unwrap();
}

async fn fixture(stall: bool) -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut config = server::Config::default();
    config.window_size = 32 * 1024;
    config.keys.push(russh::keys::PrivateKey::random(
        &mut ssh_rand::rng(),
        russh::keys::Algorithm::Ed25519,
    ).unwrap());
    let config = Arc::new(config);
    let (tx, sockets) = mpsc::unbounded_channel();
    let (input_tx, input) = mpsc::unbounded_channel();
    let (sizes_tx, sizes) = mpsc::unbounded_channel();
    let (close_tx, closed) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let socket = socket.into_std().unwrap();
            let control = socket.try_clone().unwrap();
            let stream = tokio::net::TcpStream::from_std(socket).unwrap();
            let config = config.clone();
            let tx = tx.clone();
            let prompt = Prompt {
                input: input_tx.clone(),
                sizes: sizes_tx.clone(),
                closed: close_tx.clone(),
                stall,
                unread_channel: None,
            };
            tokio::spawn(async move {
                if let Ok(session) = server::run_stream(config, stream, prompt).await {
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
    let req = TermOpen {
        host_id: host.id.clone(),
        cols: 100,
        rows: 40,
        cwd: None,
        container: None,
        log: false,
        tmux_id: None,
    };
    Fixture { core, req, sockets, input, sizes, closed, task, _tmp: tmp }
}
