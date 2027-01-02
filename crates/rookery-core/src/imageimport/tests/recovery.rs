//! A loopback SSH server with in-memory SFTP and scripted Docker replies.
//! Never runs shell commands or talks to a Docker daemon.
use super::{file, finish, sha, ImageImportRequest};
use crate::{
    model::{AuthKind, EnvLabel, Host, Identity, TransferState},
    Core, CoreEvent, Error,
};
use parking_lot::Mutex;
use russh::{
    server::{Auth, ChannelOpenHandle, Msg, PublicKeyOffer, Server as _, Session, VerifiedPublicKey},
    Channel, ChannelId,
};
use russh_sftp::protocol::{Attrs, FileAttributes, Handle, OpenFlags, Status, StatusCode};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::Notify;

const MIB: usize = 1024 * 1024;
const CONFIG: &[u8] = br#"{"architecture":"amd64","os":"linux"}"#;
const TARGET: &str = "/tmp/demo.tar";

#[derive(Default)]
struct ImportShutdownGates {
    write_started: Notify,
    release_write: Notify,
    cleanup_started: Notify,
    release_cleanup: Notify,
}

#[derive(Clone, Copy)]
enum ActionReply {
    Missing,
    Refused,
    Exit(u32),
}

#[derive(Default)]
struct Remote {
    action_reply: Option<ActionReply>,
    action_count: usize,
    shutdown_gates: Option<Arc<ImportShutdownGates>>,
    logins: usize,
    reauth_attempts: usize,
    authorized_key: Option<russh::keys::PublicKey>,
    data: Vec<u8>,
    stage: Option<String>,
    stage_mode: u32,
    exposed_to_inherited_group: bool,
    stage_links: u32,
    stage_inode: u32,
    stage_identity_checks: usize,
    stage_restores: usize,
    target: Option<Vec<u8>>,
    target_mode: u32,
    offsets: Vec<usize>,
    loads: usize,
    inventory_checks: usize,
    checksum_checks: usize,
    publications: usize,
    publication_requests: usize,
    dropped_verified_stat: bool,
    changed_tags: bool,
    scenario: Scenario,
}

type Shared = Arc<Mutex<Remote>>;

impl Remote {
    fn authenticate(&mut self) -> Result<Auth, russh::Error> {
        if self.logins > 0 && self.scenario.interrupts_reauthentication() {
            self.reauth_attempts += 1;
            if self.reauth_attempts == 1 {
                return match self.scenario {
                    Scenario::RejectReauthentication(_) => Ok(Auth::Reject {
                        proceed_with_methods: Some(russh::MethodSet::empty()),
                        partial_success: false,
                    }),
                    _ => Err(russh::Error::Disconnect),
                };
            }
        }
        self.logins += 1;
        Ok(Auth::Accept)
    }
}

fn target_stat(command: &str, target: &[u8], scenario: Scenario) -> String {
    let mode = original_target_mode(scenario);
    let mut version = format!("1000:1000:{mode:o}:1:{}:1:2", target.len());
    // The external write keeps the inode, size and whole-second timestamps.
    let mtime = u32::from(scenario != Scenario::PublishCoarseTimestamps);
    let ctime = mtime + u32::from(target == b"external");
    if command.contains("%y") {
        version.push_str(&format!("|1970-01-01 00:00:01.{mtime:09} +0000"));
    }
    if command.contains("%z") {
        version.push_str(&format!("|1970-01-01 00:00:01.{ctime:09} +0000"));
    }
    version
}

fn original_target_mode(scenario: Scenario) -> u32 {
    match scenario {
        Scenario::PublishModeCopied | Scenario::PublishStageLinked | Scenario::PublishStageReplaced | Scenario::PublishLateMove => 0o644,
        Scenario::PublishGroup | Scenario::PublishWrongGroup => 0o640,
        Scenario::PublishPrivileged(mode) => mode,
        Scenario::PublishUnsafeMode => 0o666,
        _ => 0o600,
    }
}

struct Server(Shared);
struct Client {
    remote: Shared,
    channels: HashMap<ChannelId, Channel<Msg>>,
    auth_disconnect: Option<tokio::sync::oneshot::Receiver<russh::server::Handle>>,
}

impl russh::server::Server for Server {
    type Handler = Client;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Client {
        Client { remote: self.0.clone(), channels: HashMap::new(), auth_disconnect: None }
    }
}

impl russh::server::Handler for Client {
    type Error = russh::Error;
    async fn auth_password(&mut self, _: &str, _: &str) -> Result<Auth, Self::Error> {
        let mut remote = self.remote.lock();
        if remote.authorized_key.is_some() {
            return Ok(Auth::reject());
        }
        remote.authenticate()
    }

    async fn auth_publickey_offered(&mut self, _: &str, _: PublicKeyOffer<'_>) -> Result<Auth, Self::Error> {
        let reconnecting = self.remote.lock().logins > 0;
        if let (true, Some(handle)) = (reconnecting, self.auth_disconnect.take()) {
            self.remote.lock().reauth_attempts += 1;
            handle.await.unwrap().disconnect(
                russh::Disconnect::ProtocolError,
                "Too many authentication failures".into(),
                String::new(),
            ).await?;
        }
        // The unsigned offer can only produce PK_OK. The queued disconnect is
        // sent before the server processes the signed authentication request.
        Ok(Auth::Accept)
    }

    async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
        let mut remote = self.remote.lock();
        if user != "tester" || remote.authorized_key.as_ref() != Some(key.public_key) {
            return Ok(Auth::reject());
        }
        remote.authenticate()
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn subsystem_request(&mut self, id: ChannelId, name: &str, session: &mut Session) -> Result<(), Self::Error> {
        assert_eq!(name, "sftp");
        session.channel_success(id)?;
        let stream = self.channels.remove(&id).unwrap().into_stream();
        russh_sftp::server::run(stream, Files { remote: self.remote.clone(), ssh: session.handle(), dropped: false })
            .await;
        Ok(())
    }

    async fn exec_request(&mut self, id: ChannelId, command: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        let cmd = String::from_utf8_lossy(command);
        let mut remote = self.remote.lock();
        if let Some(reply) = remote.action_reply {
            remote.action_count += 1;
            if matches!(reply, ActionReply::Refused) {
                session.channel_failure(id)?;
                return session.close(id);
            }
            session.channel_success(id)?;
            // Partial stdout must never stand in for the exit status.
            let text = if matches!(reply, ActionReply::Exit(1)) { "permission denied" } else { "rook-ok 1" };
            session.data(id, text.as_bytes().to_vec())?;
            if let ActionReply::Exit(code) = reply {
                session.exit_status_request(id, code)?;
            }
            session.eof(id)?;
            return session.close(id);
        }
        // Drop only the reply, after the server has processed the request.
        let mut lose_reply = false;
        let mut disconnect = false;
        let mut exit = 0;
        let output = if cmd.contains("ROOKERY-SHA256") {
            if remote.scenario == Scenario::VerifyCorrupt {
                remote.stage_inode += 1;
                remote.data[0] ^= 1;
            }
            let data = if cmd.contains(TARGET) {
                remote.target.as_deref().unwrap()
            } else {
                remote.data.as_slice()
            };
            let checksum = sha(data);
            if remote.scenario == Scenario::PublishSameSizeChange {
                remote.data[0] ^= 1;
            }
            if remote.scenario == Scenario::DockerStageChanged {
                // Return the valid initial checksum, then replace the staging path.
                remote.stage_inode += 1;
                remote.data = b"unrelated replacement".to_vec();
            }
            if remote.scenario == Scenario::Resume && remote.data.len() > 10 * MIB {
                remote.checksum_checks += 1;
                lose_reply = remote.checksum_checks == 1;
            }
            if matches!(remote.scenario, Scenario::DockerTagChanged | Scenario::DockerDaemonChanged) {
                remote.checksum_checks += 1;
                remote.changed_tags = remote.scenario == Scenario::DockerTagChanged && remote.dropped_verified_stat;
            }
            if remote.scenario == Scenario::PublishChangedBeforeRetry && remote.publication_requests == 1 {
                remote.target = Some(b"external".to_vec());
            }
            if remote.scenario == Scenario::PublishLateMove && remote.publication_requests == 1 && !cmd.contains(TARGET) {
                remote.publications += 1;
                remote.target = Some(remote.data.clone());
                remote.target_mode = remote.stage_mode & 0o7777;
                remote.stage = None;
            }
            format!("ROOKERY-SHA256:{checksum}\n")
        } else if cmd.contains("ROOKERY-DOCKER-ID:") {
            let switched = (remote.scenario == Scenario::DockerDaemonChanged && remote.dropped_verified_stat)
                || (remote.scenario == Scenario::DockerLoadDaemonChanged && remote.loads > 0);
            let daemon = if switched { "other-daemon" } else { "approved-daemon" };
            format!("ROOKERY-DOCKER-ID:\"{daemon}\"\n")
        } else if cmd.contains("docker load -i") {
            remote.loads += 1;
            if remote.scenario.interrupts_reauthentication() {
                "Loaded image: demo:latest\n".into()
            } else {
                lose_reply = true;
                String::new()
            }
        } else if cmd.contains("docker image ls") && remote.loads > 0 {
            remote.inventory_checks += 1;
            lose_reply = remote.inventory_checks == 1;
            serde_json::json!({"Repository":"demo","Tag":"latest","ID":format!("sha256:{}",sha(CONFIG))}).to_string()
        } else if cmd.contains("docker image ls") && remote.changed_tags {
            serde_json::json!({"Repository":"demo","Tag":"latest","ID":format!("sha256:{}",sha(b"external"))}).to_string()
        } else if cmd.contains("ROOKERY-DIR") {
            "ROOKERY-DIR:/var/tmp\n".into()
        } else if cmd == "id -u" {
            "1000\n".into()
        } else if cmd.contains("ROOKERY-OWNER:") {
            format!("ROOKERY-OWNER:1:{}:1000:1\n", remote.stage_inode)
        } else if cmd.contains("stat -c '%d:%i:%u:%h'") && cmd.contains("rm --") {
            if cmd.contains(&format!("'1:{}:1000:1'", remote.stage_inode)) {
                remote.stage = None;
            } else {
                exit = 1;
            }
            String::new()
        } else if cmd.contains("ROOKERY-STAGE:") {
            remote.stage_identity_checks += 1;
            lose_reply = remote.scenario == Scenario::PublishIdentityReplyLost && remote.stage_identity_checks == 1;
            if remote.scenario == (Scenario::PublishStageRejected { before_publication: true }) {
                remote.stage_inode += 1;
                remote.data = b"unrelated replacement".to_vec();
            }
            format!("test login banner\nROOKERY-STAGE:1:{}:1000:{}:{}|1970-01-01 00:00:01.000000001 +0000\n", remote.stage_inode, remote.stage_links, remote.data.len())
        } else if cmd.contains("chmod 600 -- /proc/self/fd/3") {
            let stage = format!("1:{}:1000:{}:{}|1970-01-01 00:00:01.000000001 +0000", remote.stage_inode, remote.stage_links, remote.data.len());
            assert!(cmd.contains("stat -Lc '%d:%i:%u:%h:%s|%y' -- /proc/self/fd/3"));
            assert!(cmd.contains("[ ! -L "));
            if cmd.contains(&stage) && remote.stage_links == 1 {
                remote.stage_mode = 0o100600;
                remote.stage_restores += 1;
            } else {
                exit = 1;
            }
            String::new()
        } else if cmd.contains("echo missing") {
            match remote.target.as_deref() {
                None => "missing\n".into(),
                Some(target) => format!("{}\n", target_stat(&cmd, target, remote.scenario)),
            }
        } else if cmd.contains("ln -T --") || cmd.contains("mv -fT --") {
            remote.publication_requests += 1;
            let first = remote.publication_requests == 1;
            if remote.scenario == Scenario::PublishNewStageSwapped && cmd.contains("stat -c '%d:%i:%u:%h:%s|%y'") {
                remote.stage_inode += 1;
                remote.data = b"unrelated replacement".to_vec();
                exit = 1;
            } else if first && remote.scenario == (Scenario::PublishStageRejected { before_publication: false }) {
                // A different file took the staging name after capture. The server
                // checks the inode before chmod or rename and rejects publication.
                assert!(cmd.contains("stat -c '%d:%i:%u:%h:%s|%y'"));
                remote.stage_inode += 1;
                remote.data = b"unrelated replacement".to_vec();
                exit = 1;
            } else if first && remote.scenario == Scenario::PublishStageChanged {
                remote.data[0] ^= 1;
                lose_reply = true;
            } else if first && matches!(
                remote.scenario,
                Scenario::PublishMissing | Scenario::PublishExisting | Scenario::PublishChanged | Scenario::PublishModeCopied | Scenario::PublishStageLinked | Scenario::PublishStageReplaced
                    | Scenario::PublishLateMove | Scenario::PublishUnsafeMode | Scenario::PublishGroup | Scenario::PublishWrongGroup
                    | Scenario::PublishChangedBeforeRetry | Scenario::PublishCoarseTimestamps
            ) {
                if remote.scenario == Scenario::PublishChanged {
                    remote.target = Some(b"external".to_vec());
                }
                if matches!(remote.scenario, Scenario::PublishModeCopied | Scenario::PublishStageLinked | Scenario::PublishStageReplaced | Scenario::PublishLateMove | Scenario::PublishUnsafeMode) {
                    assert!(cmd.contains(&format!("chmod -- {:o}", original_target_mode(remote.scenario))));
                    remote.stage_mode = 0o100000 | original_target_mode(remote.scenario);
                }
                if matches!(remote.scenario, Scenario::PublishGroup | Scenario::PublishWrongGroup) {
                    // The shared directory assigns a different group until chgrp runs.
                    let group = cmd.find("chgrp -- +1000").unwrap();
                    let mode = cmd.find("chmod -- 640").unwrap();
                    remote.exposed_to_inherited_group = mode < group;
                    remote.stage_mode = 0o100640;
                }
                if remote.scenario == Scenario::PublishStageLinked {
                    remote.stage_links = 2;
                }
                if remote.scenario == Scenario::PublishStageReplaced {
                    remote.stage_inode += 1;
                }
                disconnect = true;
            } else if remote.stage.is_some()
                && ((cmd.contains("ln -T --") && remote.target.is_none())
                    || remote.target.as_deref().is_some_and(|target| {
                        cmd.contains(&target_stat(&cmd, target, remote.scenario))
                    }))
            {
                remote.publications += 1;
                remote.target = Some(remote.data.clone());
                remote.target_mode = original_target_mode(remote.scenario);
                if remote.scenario == Scenario::PublishReplyLostWithReplacedStage {
                    // Publication completed, but someone reused the staging name before reconnection.
                    remote.stage_inode += 1;
                    remote.data = b"unrelated replacement".to_vec();
                } else {
                    remote.stage = None;
                }
                disconnect = first && matches!(
                    remote.scenario,
                    Scenario::PublishReplyLost | Scenario::PublishReplyLostWithReplacedStage
                );
            } else {
                exit = 1;
            }
            String::new()
        } else {
            String::new()
        };
        session.channel_success(id)?;
        if disconnect {
            session.disconnect(russh::Disconnect::ByApplication, "test publication interruption", "en")?;
            return Ok(());
        }
        if !lose_reply {
            if !output.is_empty() {
                session.data(id, output)?;
            }
            session.exit_status_request(id, exit)?;
        }
        session.eof(id)?;
        session.close(id)?;
        Ok(())
    }
}

struct Files {
    remote: Shared,
    ssh: russh::server::Handle,
    dropped: bool,
}
fn ok(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: "en".into() }
}

impl russh_sftp::server::Handler for Files {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn open(
        &mut self,
        id: u32,
        handle: String,
        flags: OpenFlags,
        _: FileAttributes,
    ) -> Result<Handle, StatusCode> {
        let lose_reply = {
            let mut remote = self.remote.lock();
            let offset = remote.data.len();
            if remote.scenario == Scenario::RejectCreate {
                return Err(StatusCode::PermissionDenied);
            }
            if flags.contains(OpenFlags::CREATE) {
                assert_eq!(offset, 0);
                assert!(remote.stage.is_none());
                remote.stage = Some(handle.clone());
                remote.stage_mode = 0o100600;
                remote.stage_links = 1;
                remote.stage_inode = 4;
            } else {
                assert_eq!(remote.stage.as_deref(), Some(handle.as_str()));
            }
            remote.offsets.push(offset);
            matches!(remote.scenario, Scenario::CancelCreate | Scenario::ResumeCreate) && remote.offsets.len() == 1
        };
        if lose_reply {
            self.ssh.disconnect(russh::Disconnect::ByApplication, "test exclusive create interruption".into(), "en".into()).await.unwrap();
            return Err(StatusCode::ConnectionLost);
        }
        Ok(Handle { id, handle })
    }
    async fn close(&mut self, id: u32, _: String) -> Result<Status, StatusCode> {
        Ok(ok(id))
    }
    async fn remove(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
        let gates = self.remote.lock().shutdown_gates.clone();
        if let Some(gates) = gates {
            gates.cleanup_started.notify_one();
            gates.release_cleanup.notified().await;
        }
        let mut remote = self.remote.lock();
        if remote.stage.as_deref() == Some(path.as_str()) {
            remote.stage = None;
        }
        Ok(ok(id))
    }

    async fn write(&mut self, id: u32, _: String, offset: u64, data: Vec<u8>) -> Result<Status, StatusCode> {
        if self.dropped {
            return Err(StatusCode::ConnectionLost);
        }
        let gates = self.remote.lock().shutdown_gates.clone();
        if let Some(gates) = gates.filter(|_| offset == 0) {
            gates.write_started.notify_one();
            gates.release_write.notified().await;
        }
        if offset == 0 && self.remote.lock().scenario == Scenario::Resume {
            // Let the client queue data before it gets the first acknowledgement.
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        {
            let mut remote = self.remote.lock();
            if matches!(remote.scenario, Scenario::DiskFull | Scenario::DiskFullSwapped) {
                if remote.scenario == Scenario::DiskFullSwapped {
                    remote.stage_inode += 1;
                    remote.data = b"unrelated".to_vec();
                }
                return Ok(Status {
                    status_code: StatusCode::Failure,
                    error_message: "No space left on device".into(),
                    ..ok(id)
                });
            }
            if offset as usize != remote.data.len() {
                return Err(StatusCode::Failure);
            }
            remote.data.extend(data);
            if !matches!(remote.scenario, Scenario::Resume | Scenario::Cancel | Scenario::SwappedPrefix | Scenario::Corrupt | Scenario::MissingKey)
                && !remote.scenario.interrupts_reauthentication()
            {
                return Ok(ok(id));
            }
            // Cut the transport before and after a durable 8 MiB checkpoint.
            let limit = match remote.offsets.len() {
                1 => MIB,
                2 => 10 * MIB,
                _ => return Ok(ok(id)),
            };
            if remote.data.len() < limit {
                return Ok(ok(id));
            }
            if remote.scenario == Scenario::SwappedPrefix { remote.stage_inode += 1; }
            if remote.scenario == Scenario::Corrupt {
                remote.data[0] ^= 1;
            }
        }
        self.dropped = true;
        self.ssh.disconnect(russh::Disconnect::ByApplication, "test interruption".into(), "en".into()).await.unwrap();
        Err(StatusCode::ConnectionLost)
    }
    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        let size = {
            let mut remote = self.remote.lock();
            if path == TARGET {
                Some(remote.target.as_ref().ok_or(StatusCode::NoSuchFile)?.len())
            } else {
                if remote.stage.as_deref() != Some(path.as_str()) {
                    return Err(StatusCode::NoSuchFile);
                }
                if matches!(remote.scenario, Scenario::DockerTagChanged | Scenario::DockerDaemonChanged)
                    && remote.checksum_checks == 1
                    && !remote.dropped_verified_stat
                {
                    remote.dropped_verified_stat = true;
                    None
                } else {
                    Some(remote.data.len())
                }
            }
        };
        let Some(size) = size else {
            self.ssh.disconnect(russh::Disconnect::ByApplication, "test verification interruption".into(), "en".into()).await.unwrap();
            return Err(StatusCode::ConnectionLost);
        };
        let mut attrs = FileAttributes::empty();
        attrs.uid = Some(1000);
        let remote = self.remote.lock();
        let wrong_group = path != TARGET && remote.scenario == Scenario::PublishWrongGroup && remote.publication_requests > 0;
        attrs.gid = Some(if wrong_group { 2000 } else { 1000 });
        drop(remote);
        attrs.permissions = Some(if path == TARGET { 0o100000 | self.remote.lock().target_mode } else { self.remote.lock().stage_mode });
        attrs.size = Some(size as u64);
        Ok(Attrs { id, attrs })
    }
    async fn fstat(&mut self, id: u32, h: String) -> Result<Attrs, StatusCode> {
        self.lstat(id, h).await
    }
}

async fn connect(core: &Core, remote: Shared, auth: AuthKind) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let key =
        russh::keys::PrivateKey::random(&mut ssh_rand::rng(), russh::keys::ssh_key::Algorithm::Ed25519).unwrap();
    let mut config = russh::server::Config::default();
    config.keys.push(key);
    core.vault.lock().create("fixture password").unwrap();
    let identity = core
        .db
        .save_identity(Identity {
            id: String::new(),
            name: "Fixture".into(),
            username: "tester".into(),
            auth,
            key_path: None,
            has_password: false,
            has_key: false,
            has_passphrase: false,
            has_sudo: false,
            updated_at: 0,
        })
        .unwrap();
    if identity.auth == AuthKind::KeyInVault {
        // Exercise a server without the default ChaCha20 cipher on every reconnect.
        use russh::keys::{ssh_key::LineEnding, Algorithm, PrivateKey};
        config.preferred.cipher = vec![russh::cipher::AES_128_CTR].into();
        config.preferred.mac = vec![russh::mac::HMAC_SHA256].into();
        let key = PrivateKey::random(&mut ssh_rand::rng(), Algorithm::Ed25519).unwrap();
        remote.lock().authorized_key = Some(key.public_key().clone());
        let pem = key.to_openssh(LineEnding::LF).unwrap();
        core.vault.lock().set(&identity.secret_id("key"), pem.as_str()).unwrap();
    } else {
        core.vault.lock().set(&identity.secret_id("password"), "fixture").unwrap();
    }
    let openssh_rejection = remote.lock().scenario == Scenario::OpenSshRejectReauthentication;
    tokio::spawn(async move {
        let config = Arc::new(config);
        let mut server = Server(remote);
        if !openssh_rejection {
            server.run_on_socket(config, &listener).await.unwrap();
            return;
        }
        loop {
            let (socket, addr) = listener.accept().await.unwrap();
            let mut client = server.new_client(Some(addr));
            let config = config.clone();
            tokio::spawn(async move {
                let (tx, rx) = tokio::sync::oneshot::channel();
                client.auth_disconnect = Some(rx);
                if let Ok((handle, session)) = russh::server::start_stream(config, socket, client).await {
                    assert!(tx.send(handle).is_ok());
                    let _ = session.await;
                }
            });
        }
    });
    let host = core
        .db
        .save_host(Host {
            id: String::new(),
            group_id: None,
            name: "fixture".into(),
            address: "127.0.0.1".into(),
            port,
            env_label: EnvLabel::Dev,
            tags: Vec::new(),
            identity_id: Some(identity.id),
            jump_host_id: None,
            theme: None,
            start_view: Default::default(),
            start_folder: None,
            auto_reconnect: true,
            keepalive_s: 30,
            terminal_mode: Default::default(),
            restore_terminals: true,
            log_session: false,
            refresh: Default::default(),
            sort: 0,
            created_at: 0,
            updated_at: 0,
        })
        .unwrap();
    let Err(Error::UnknownHostKey { fingerprint, .. }) = core.connections.acquire(&host.id).await else {
        panic!("expected first contact")
    };
    core.connections.trust_pending_key(&host.id, &fingerprint).unwrap();
    host.id
}

#[tokio::test]
async fn remote_actions_require_an_exit_status_and_never_replay() {
    use crate::{actions, git, images};
    let tmp = tempfile::tempdir().unwrap();
    let core = Core::init(tmp.path()).unwrap();
    let remote = Arc::new(Mutex::new(Remote { action_reply: Some(ActionReply::Missing), ..Default::default() }));
    let host = connect(&core, remote.clone(), AuthKind::Password).await;
    let conns = &core.connections;
    let results = [
        actions::docker_action(conns, &core.sudo, &host, "demo", actions::DockerAction::Restart).await,
        actions::process_kill(conns, &host, 123, false).await,
        actions::install_shell_integration(conns, &host).await.map(drop),
        core.sftp.delete(&host, "/demo", true, true).await,
        core.sftp.duplicate(&host, "/demo", "/copy").await,
        core.sftp.archive(&host, "/demo", "demo.zip", "zip", "fixture").await,
        git::mutate(&core.db, conns, &host, "/repo", &git::GitAction::Stage { paths: vec!["a".into()] }, true).await.map(drop),
        images::prune(conns, &core.sudo, &host, false).await.map(drop),
    ];
    let removed = images::remove(conns, &core.sudo, &host, &["demo:a".into(), "demo:b".into()]).await.unwrap();
    for result in results {
        assert!(result.unwrap_err().to_string().contains("outcome is unknown"));
    }
    assert!(removed.removed.is_empty());
    assert!(removed.failed[0].message.contains("outcome is unknown"));
    assert!(removed.failed[1].message.contains("not attempted"));
    assert_eq!(remote.lock().action_count, 9);
    remote.lock().action_reply = Some(ActionReply::Exit(1));
    let error = actions::process_kill(conns, &host, 123, false).await.unwrap_err();
    assert_eq!(error.to_string(), "permission denied");
    remote.lock().action_reply = Some(ActionReply::Exit(0));
    actions::process_kill(conns, &host, 123, false).await.unwrap();
    remote.lock().action_reply = Some(ActionReply::Refused);
    let refused = actions::process_kill(conns, &host, 123, false).await.unwrap_err();
    assert!(refused.to_string().contains("refused"));
    assert_eq!(remote.lock().action_count, 12);
}

#[tokio::test]
async fn files_resume_and_publish_once() {
    exercise(false, Scenario::Resume).await;
}

#[tokio::test]
async fn docker_resumes_and_reconciles_a_lost_load_reply() {
    exercise(true, Scenario::Resume).await;
}

#[tokio::test]
async fn files_resume_with_vault_key_authentication() {
    exercise(false, Scenario::ResumeWithKey).await;
}

#[tokio::test]
async fn docker_resumes_with_vault_key_authentication() {
    exercise(true, Scenario::ResumeWithKey).await;
}

#[tokio::test]
async fn files_resume_after_interrupted_reauthentication() {
    exercise(false, Scenario::DropReauthentication(AuthKind::Password)).await;
    exercise(false, Scenario::DropReauthentication(AuthKind::KeyInVault)).await;
}

#[tokio::test]
async fn docker_resumes_after_interrupted_reauthentication() {
    exercise(true, Scenario::DropReauthentication(AuthKind::KeyInVault)).await;
    exercise(true, Scenario::DropReauthentication(AuthKind::Password)).await;
}

#[tokio::test]
async fn explicit_reauthentication_denial_stops_both_uploads() {
    exercise(false, Scenario::RejectReauthentication(AuthKind::Password)).await;
    exercise(true, Scenario::RejectReauthentication(AuthKind::KeyInVault)).await;
}

#[tokio::test]
async fn openssh_reauthentication_disconnect_stops_file_upload() {
    exercise(false, Scenario::OpenSshRejectReauthentication).await;
}

#[tokio::test]
async fn openssh_reauthentication_disconnect_stops_docker_upload() {
    exercise(true, Scenario::OpenSshRejectReauthentication).await;
}

#[tokio::test]
async fn files_resume_using_a_connection_reused_after_idle() {
    exercise(false, Scenario::ResumeAfterIdle).await;
}

#[tokio::test]
async fn docker_resumes_using_a_connection_reused_after_idle() {
    exercise(true, Scenario::ResumeAfterIdle).await;
}

#[tokio::test]
async fn changed_partial_file_is_neither_published_nor_removed() {
    exercise(false, Scenario::Corrupt).await;
    exercise(false, Scenario::SwappedPrefix).await;
}

#[tokio::test]
async fn file_changed_during_final_verification_is_neither_published_nor_removed() {
    exercise(false, Scenario::VerifyCorrupt).await;
}

#[tokio::test]
async fn locking_and_repeated_exit_drain_a_live_import_before_closing_ssh() {
    tokio::time::timeout(Duration::from_secs(10), async {
        let gates = Arc::new(ImportShutdownGates::default());
        let remote = Arc::new(Mutex::new(Remote {
            shutdown_gates: Some(gates.clone()),
            ..Default::default()
        }));
        let tmp = tempfile::tempdir().unwrap();
        let core = Arc::new(Core::init(tmp.path()).unwrap());
        let host = connect(&core, remote.clone(), AuthKind::Password).await;
        let archive = tmp.path().join("demo.tar");
        std::fs::write(&archive, super::docker_tar(&["demo:latest"])).unwrap();
        let imports = &core.image_imports;
        let preview = imports.inspect(&host, archive.to_str().unwrap()).await.unwrap();
        imports.preflight(&host, &preview.id).await.unwrap();
        let request = || ImageImportRequest { host_id: host.clone(), preview_id: preview.id.clone() };
        let id = imports.start(request()).unwrap();
        gates.write_started.notified().await;
        assert!(remote.lock().stage.is_some());

        let locking = core.clone();
        let lock = tokio::spawn(async move { locking.lock(true).await });
        while core.vault.lock().is_unlocked() {
            tokio::task::yield_now().await;
        }
        assert!(core.begin_transfer_exit());
        assert!(core.begin_transfer_exit());
        assert!(imports.start(request()).unwrap_err().to_string().contains("closing"));
        gates.release_write.notify_one();
        gates.cleanup_started.notified().await;
        assert!(imports.has_running());
        assert!(!lock.is_finished());
        assert!(core.connections.has_live_transport(&host));

        gates.release_cleanup.notify_one();
        lock.await.unwrap();
        assert!(!imports.has_running());
        assert!(!core.connections.has_live_transport(&host));
        assert_eq!(imports.status(&[id])[0].state, "cancelled");
        assert!(imports.start(request()).unwrap_err().to_string().contains("closing"));
        let remote = remote.lock();
        assert_eq!(remote.loads, 0);
        assert!(remote.stage.is_none());
    }).await.expect("live import failed to drain");
}

#[tokio::test]
async fn docker_does_not_load_or_remove_a_stage_replaced_before_use() {
    exercise(true, Scenario::DockerStageChanged).await;
}

#[tokio::test]
async fn files_keep_a_substituted_stage_after_write_failure() {
    exercise(false, Scenario::DiskFullSwapped).await;
}

#[tokio::test]
async fn disk_full_stops_both_uploads_without_retrying() {
    exercise(false, Scenario::DiskFull).await;
    exercise(true, Scenario::DiskFull).await;
}

#[tokio::test]
async fn cancelling_while_disconnected_does_not_publish_or_load() {
    exercise(false, Scenario::Cancel).await;
    exercise(true, Scenario::Cancel).await;
}

#[tokio::test]
async fn cancelled_exclusive_create_reports_possible_stage_for_both_uploads() {
    exercise(false, Scenario::CancelCreate).await;
    exercise(true, Scenario::CancelCreate).await;
}

#[tokio::test]
async fn definitive_exclusive_create_failure_reports_no_possible_stage() {
    exercise(false, Scenario::RejectCreate).await;
    exercise(true, Scenario::RejectCreate).await;
}

#[tokio::test]
async fn files_preserve_unconfirmed_create_while_docker_resumes() {
    exercise(false, Scenario::ResumeCreate).await;
    exercise(true, Scenario::ResumeCreate).await;
}

#[tokio::test]
async fn files_refuse_privileged_replacements_before_staging() {
    for mode in [0o4755, 0o2755] {
        exercise(false, Scenario::PublishPrivileged(mode)).await;
    }
}

#[tokio::test]
async fn files_copy_group_before_granting_read_access() {
    exercise(false, Scenario::PublishGroup).await;
}

#[tokio::test]
async fn files_refuse_wrong_group_after_lost_publish_reply() {
    exercise(false, Scenario::PublishWrongGroup).await;
}

#[tokio::test]
async fn missing_key_stops_file_reconnect() {
    exercise(false, Scenario::MissingKey).await;
}

#[tokio::test]
async fn missing_key_stops_docker_reconnect() {
    exercise(true, Scenario::MissingKey).await;
}

#[tokio::test]
async fn files_resume_publication_after_the_target_mode_was_copied() {
    exercise(false, Scenario::PublishModeCopied).await;
}

#[tokio::test]
async fn files_keep_the_target_mode_when_the_original_move_finishes_during_recheck() {
    exercise(false, Scenario::PublishLateMove).await;
}

#[tokio::test]
async fn files_refuse_to_publish_a_stage_with_copied_group_or_other_write_access() {
    exercise(false, Scenario::PublishUnsafeMode).await;
}

#[tokio::test]
async fn files_do_not_chmod_a_stage_with_an_extra_link() {
    exercise(false, Scenario::PublishStageLinked).await;
}

#[tokio::test]
async fn files_do_not_chmod_a_substituted_stage_even_with_identical_bytes() {
    exercise(false, Scenario::PublishStageReplaced).await;
}

#[tokio::test]
async fn files_do_not_delete_a_substituted_stage_after_publication_rejection() {
    exercise(false, Scenario::PublishStageRejected { before_publication: false }).await;
}

#[tokio::test]
async fn files_reject_a_swapped_stage_when_creating_a_new_target() {
    exercise(false, Scenario::PublishNewStageSwapped).await;
}

#[tokio::test]
async fn files_refuse_same_size_stage_change_on_same_connection() {
    exercise(false, Scenario::PublishSameSizeChange).await;
}

#[tokio::test]
async fn files_do_not_delete_a_substituted_stage_before_publication() {
    exercise(false, Scenario::PublishStageRejected { before_publication: true }).await;
}

#[tokio::test]
async fn files_retry_the_stage_identity_check_when_its_reply_is_lost() {
    exercise(false, Scenario::PublishIdentityReplyLost).await;
}

#[tokio::test]
async fn files_resume_publication_if_destination_is_unchanged() {
    exercise(false, Scenario::PublishMissing).await;
    exercise(false, Scenario::PublishExisting).await;
}

#[tokio::test]
async fn files_keep_verified_stage_when_publication_is_unsafe() {
    exercise(false, Scenario::PublishChanged).await;
}

#[tokio::test]
async fn files_guard_detects_same_second_edit_during_staging_rehash() {
    exercise(false, Scenario::PublishChangedBeforeRetry).await;
}

#[tokio::test]
async fn files_keep_verified_stage_when_destination_has_coarse_timestamps() {
    exercise(false, Scenario::PublishCoarseTimestamps).await;
}

#[tokio::test]
async fn files_rehash_staging_before_retrying_on_the_same_connection() {
    exercise(false, Scenario::PublishStageChanged).await;
}

#[tokio::test]
async fn files_confirm_publication_after_reply_is_lost() {
    exercise(false, Scenario::PublishReplyLost).await;
}

#[tokio::test]
async fn files_do_not_delete_a_substituted_stage_after_lost_reply() {
    exercise(false, Scenario::PublishReplyLostWithReplacedStage).await;
}

#[tokio::test]
async fn docker_rechecks_tags_after_rehashing_on_a_new_connection() {
    exercise(true, Scenario::DockerTagChanged).await;
}

#[tokio::test]
async fn docker_refuses_to_load_after_the_daemon_changes_during_resume() {
    exercise(true, Scenario::DockerDaemonChanged).await;
}

#[tokio::test]
async fn docker_does_not_reconcile_a_lost_load_reply_against_another_daemon() {
    exercise(true, Scenario::DockerLoadDaemonChanged).await;
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Scenario {
    Cancel,
    CancelCreate,
    RejectCreate,
    ResumeCreate,
    #[default]
    Resume,
    VerifyCorrupt,
    DockerStageChanged,
    ResumeAfterIdle,
    ResumeWithKey,
    DropReauthentication(AuthKind),
    RejectReauthentication(AuthKind),
    OpenSshRejectReauthentication,
    SwappedPrefix,
    Corrupt,
    DiskFullSwapped,
    DiskFull,
    DockerTagChanged,
    DockerDaemonChanged,
    DockerLoadDaemonChanged,
    PublishMissing,
    PublishExisting,
    PublishModeCopied,
    PublishGroup,
    PublishPrivileged(u32),
    PublishWrongGroup,
    MissingKey,
    PublishLateMove,
    PublishUnsafeMode,
    PublishStageLinked,
    PublishStageReplaced,
    PublishNewStageSwapped,
    PublishSameSizeChange,
    PublishStageRejected { before_publication: bool },
    PublishIdentityReplyLost,
    PublishChanged,
    PublishChangedBeforeRetry,
    PublishCoarseTimestamps,
    PublishReplyLost,
    PublishReplyLostWithReplacedStage,
    PublishStageChanged,
}

impl Scenario {
    fn interrupts_reauthentication(self) -> bool {
        matches!(self, Self::DropReauthentication(_)) || self.rejects_reauthentication()
    }

    fn rejects_reauthentication(self) -> bool {
        matches!(self, Self::RejectReauthentication(_) | Self::OpenSshRejectReauthentication)
    }
}

async fn exercise(docker: bool, scenario: Scenario) {
    let after_idle = scenario == Scenario::ResumeAfterIdle;
    let with_key = scenario == Scenario::ResumeWithKey;
    let scenario = if after_idle || with_key { Scenario::Resume } else { scenario };
    let cancel = matches!(scenario, Scenario::Cancel | Scenario::CancelCreate);
    let corrupt = (!docker && scenario == Scenario::ResumeCreate) || matches!(scenario, Scenario::Corrupt | Scenario::SwappedPrefix);
    let full = matches!(scenario, Scenario::DiskFull | Scenario::DiskFullSwapped);
    let unsafe_publication = matches!(
        scenario,
        Scenario::PublishWrongGroup | Scenario::PublishChanged | Scenario::PublishChangedBeforeRetry | Scenario::PublishCoarseTimestamps
            | Scenario::PublishStageChanged | Scenario::PublishStageLinked | Scenario::PublishStageReplaced
            | Scenario::PublishNewStageSwapped | Scenario::PublishSameSizeChange | Scenario::PublishStageRejected { .. } | Scenario::PublishUnsafeMode
    );
    let target = matches!(
        scenario,
        Scenario::PublishPrivileged(_) | Scenario::PublishGroup | Scenario::PublishWrongGroup | Scenario::PublishExisting | Scenario::PublishModeCopied | Scenario::PublishStageLinked | Scenario::PublishStageReplaced | Scenario::PublishIdentityReplyLost
            | Scenario::PublishChanged | Scenario::PublishChangedBeforeRetry | Scenario::PublishLateMove | Scenario::PublishUnsafeMode
            | Scenario::PublishCoarseTimestamps | Scenario::PublishStageRejected { .. }
    ).then(|| b"original".to_vec());
    let remote = Arc::new(Mutex::new(Remote {
        target, target_mode: original_target_mode(scenario), scenario, ..Default::default()
    }));
    let tmp = tempfile::tempdir().unwrap();
    let core = Core::init(tmp.path()).unwrap();
    let auth = match scenario {
        Scenario::DropReauthentication(auth) | Scenario::RejectReauthentication(auth) => auth,
        Scenario::OpenSshRejectReauthentication => AuthKind::KeyInVault,
        _ if with_key => AuthKind::KeyInVault,
        _ => AuthKind::Password,
    };
    let host = connect(&core, remote.clone(), auth).await;
    let lease = core.connections.acquire(&host).await.unwrap();
    if scenario == Scenario::MissingKey {
        // The open connection works until the next authentication needs the key.
        let identity_id = core.db.get_host(&host).unwrap().identity_id.unwrap();
        let mut identity = core.db.get_identity(&identity_id).unwrap();
        identity.auth = AuthKind::KeyFile;
        identity.key_path = Some(tmp.path().join("missing-key").to_string_lossy().into_owned());
        core.db.save_identity(identity).unwrap();
    }
    let mut bytes = Vec::new();
    let config = format!("blobs/sha256/{}", sha(CONFIG));
    file(&mut bytes, &config, CONFIG);
    let layer_size = if scenario == Scenario::Resume { 11 * MIB } else { 2 * MIB };
    file(&mut bytes, "layer", &vec![7; layer_size]);
    let manifest = serde_json::json!([{"Config":config,"RepoTags":["demo:latest"],"Layers":["layer"]}]);
    file(&mut bytes, "manifest.json", manifest.to_string().as_bytes());
    let bytes = finish(bytes);
    let local = tmp.path().join("demo.tar");
    std::fs::write(&local, &bytes).unwrap();
    let _lease = if after_idle {
        drop(lease);
        // Wait past the watcher's next check but stay inside the SSH grace period.
        tokio::time::sleep(Duration::from_millis(2250)).await;
        assert_eq!(core.connections.info(&host).leases, 0);
        assert!(core.connections.has_live_transport(&host));
        None
    } else {
        Some(lease)
    };
    let mut events = core.subscribe_events();
    let job_id = if docker {
        let imports = &core.image_imports;
        let preview = imports.inspect(&host, local.to_str().unwrap()).await.unwrap();
        let preflight = imports.preflight(&host, &preview.id).await.unwrap();
        assert!(preflight.space.problem.is_none());
        imports.start(ImageImportRequest { host_id: host.clone(), preview_id: preview.id }).unwrap()
    } else {
        core.sftp.upload(&host, local, "/tmp").await.unwrap()
    };
    let mut phases = Vec::new();
    let mut paused_bytes = Vec::new();
    let mut reconnects = 0;
    let mut inventory_retry = None;
    let timeout = Duration::from_secs(if after_idle { 25 } else { 90 });
    tokio::time::timeout(timeout, async {
        loop {
            let (phase, retry, transferred) = match events.recv().await.unwrap() {
                CoreEvent::Session { info } if info.state == crate::model::SessionState::Reconnecting => {
                    if !matches!(scenario, Scenario::DropReauthentication(_)) {
                        assert_eq!(info.reconnect_attempt, Some(1));
                    }
                    reconnects += 1;
                    continue;
                }
                CoreEvent::Transfer { transfer: t } if cancel && t.state == TransferState::Cancelled => {
                    if scenario == Scenario::CancelCreate {
                        let stage = remote.lock().stage.clone().expect("unconfirmed stage was removed");
                        assert!(t.error.unwrap().contains(&stage));
                    }
                    break;
                }
                CoreEvent::ImageImport { job: j } if cancel && j.state == "cancelled" => {
                    if scenario == Scenario::CancelCreate {
                        let stage = remote.lock().stage.clone().expect("unconfirmed stage was removed");
                        assert!(j.note.as_deref().is_some_and(|note| note.contains(&stage)), "{:?}", j.note);
                    }
                    break;
                }
                CoreEvent::Transfer { transfer: t } if scenario == Scenario::RejectCreate && t.state == TransferState::Failed => {
                    let error = t.error.unwrap();
                    assert!(error.contains("Permission denied"));
                    assert!(!error.contains("may remain"));
                    break;
                }
                CoreEvent::ImageImport { job: j } if scenario == Scenario::RejectCreate && j.state == "failed" => {
                    assert!(j.error.unwrap().contains("Permission denied"));
                    assert!(!j.note.as_deref().unwrap_or_default().contains("may remain"));
                    break;
                }
                CoreEvent::Transfer { transfer: t } if scenario == Scenario::MissingKey && t.state == TransferState::Failed => {
                    assert!(t.error.unwrap().contains("private key"));
                    break;
                }
                CoreEvent::ImageImport { job: j } if scenario == Scenario::MissingKey && j.state == "failed" => {
                    assert!(j.error.unwrap().contains("private key"));
                    break;
                }
                CoreEvent::Transfer { transfer: t } if scenario.rejects_reauthentication() && t.state == TransferState::Failed => {
                    assert!(t.error.unwrap().contains("authentication failed"));
                    break;
                }
                CoreEvent::ImageImport { job: j } if scenario.rejects_reauthentication() && j.state == "failed" => {
                    assert!(j.error.unwrap().contains("authentication failed"));
                    break;
                }
                CoreEvent::Transfer { transfer: t } if full && t.state == TransferState::Failed => {
                    assert!(t.error.unwrap().contains("No space left"));
                    break;
                }
                CoreEvent::ImageImport { job: j } if full && j.state == "failed" => {
                    assert!(j.error.unwrap().contains("No space left"));
                    break;
                }
                CoreEvent::Transfer { transfer: t } if !docker => {
                    if matches!(scenario, Scenario::PublishPrivileged(_)) && t.state == TransferState::Failed {
                        assert!(t.error.unwrap().contains("setuid or setgid"));
                        break;
                    }
                    if unsafe_publication && t.state == TransferState::Failed {
                        let stage = remote.lock().stage.clone().expect("staging file was removed");
                        let error = t.error.unwrap();
                        assert!(error.contains(&stage));
                        if scenario == Scenario::PublishCoarseTimestamps {
                            assert!(error.contains("subsecond destination timestamp"));
                        }
                        if scenario == Scenario::PublishUnsafeMode {
                            assert!(error.contains("unsafe permissions"));
                        }
                        break;
                    }
                    if corrupt && t.state == TransferState::Failed {
                        let stage = remote.lock().stage.clone().expect("changed partial upload was removed");
                        let error = t.error.unwrap();
                        assert!(error.contains("no longer matches"));
                        assert!(error.contains(&stage));
                        break;
                    }
                    if scenario == Scenario::VerifyCorrupt && t.state == TransferState::Failed {
                        let stage = remote.lock().stage.clone().expect("changed verified upload was removed");
                        let error = t.error.unwrap();
                        assert!(error.contains("uploaded bytes did not match"));
                        assert!(error.contains(&stage));
                        break;
                    }
                    if t.state == TransferState::Done {
                        assert!(!corrupt && !unsafe_publication && scenario != Scenario::VerifyCorrupt, "Files published during {scenario:?}");
                        if scenario == Scenario::ResumeCreate { assert!(t.error.is_none()); }
                        if scenario == Scenario::PublishReplyLostWithReplacedStage {
                            let stage = remote.lock().stage.clone().expect("staging file was removed");
                            assert!(t.error.unwrap().contains(&stage));
                        }
                        break;
                    }
                    assert!(!matches!(t.state, TransferState::Failed | TransferState::Cancelled), "{:?}", t.error);
                    let phase = match t.state {
                        TransferState::Paused => "paused".to_owned(),
                        TransferState::Verifying => "verifying".to_owned(),
                        _ => t.upload_phase.expect("running transfer has a phase"),
                    };
                    (phase, t.retry_attempt, t.bytes)
                }
                CoreEvent::ImageImport { job: j } if docker => {
                    if matches!(scenario, Scenario::DropReauthentication(_)) && j.state == "done" {
                        assert_eq!(j.loaded, ["demo:latest"]);
                        break;
                    }
                    if scenario == Scenario::DockerStageChanged && j.state == "failed" {
                        let stage = remote.lock().stage.clone().expect("replacement archive was removed");
                        assert!(j.error.unwrap().contains("verified upload changed"));
                        assert!(j.note.unwrap().contains(&stage));
                        break;
                    }
                    if scenario == Scenario::DockerTagChanged && j.state == "failed" {
                        assert!(j.error.unwrap().contains("Docker tags changed since confirmation"));
                        break;
                    }
                    if scenario == Scenario::DockerDaemonChanged && j.state == "failed" {
                        assert!(j.error.unwrap().contains("Docker daemon changed since preflight"));
                        break;
                    }
                    if j.state == "unknown" {
                        assert!(!matches!(scenario, Scenario::DropReauthentication(_)), "{:?}", j.note);
                        assert!(scenario != Scenario::DockerTagChanged, "Docker loaded the archive after the approved tags changed");
                        assert!(scenario != Scenario::DockerDaemonChanged, "Docker loaded the archive on another daemon");
                        if scenario == Scenario::DockerLoadDaemonChanged {
                            assert!(j.loaded.is_empty(), "Verified images on another daemon: {:?}", j.loaded);
                            let note = j.note.unwrap();
                            assert!(note.contains("Docker daemon changed since preflight"), "{note}");
                            assert!(note.contains("archive remains"), "{note}");
                            break;
                        }
                        assert_eq!(j.loaded, ["demo:latest"]);
                        if scenario == Scenario::ResumeCreate {
                            assert!(!j.note.as_deref().unwrap_or_default().contains("may remain"));
                        }
                        break;
                    }
                    assert_eq!(j.state, "running", "{:?}", j.error);
                    (j.phase, j.retry_attempt, j.bytes)
                }
                _ => continue,
            };
            if phase == "verifying_images" {
                inventory_retry = retry;
            } else if phase == "paused" {
                assert!(retry.is_some_and(|n| n > 0));
                paused_bytes.push(transferred);
                if cancel {
                    if docker {
                        core.image_imports.cancel(&job_id);
                    } else {
                        core.sftp.cancel(&job_id);
                    }
                }
            } else {
                assert_eq!(retry, None);
            }
            if phases.last() != Some(&phase) {
                phases.push(phase);
            }
        }
    })
    .await
    .expect("upload stalled");
    let server = remote.lock();
    match scenario {
        Scenario::DockerTagChanged | Scenario::DockerDaemonChanged => {
            assert_eq!(server.checksum_checks, 2);
            assert_eq!(server.loads, 0);
            return;
        }
        Scenario::DockerLoadDaemonChanged => {
            assert_eq!(server.loads, 1);
            assert_eq!(server.inventory_checks, 0);
            assert!(server.stage.is_some());
            return;
        }
        Scenario::PublishMissing | Scenario::PublishExisting | Scenario::PublishModeCopied | Scenario::PublishReplyLost | Scenario::PublishIdentityReplyLost => {
            let requests = if matches!(scenario, Scenario::PublishReplyLost | Scenario::PublishIdentityReplyLost) { 1 } else { 2 };
            assert_eq!(server.publication_requests, requests);
            if scenario == Scenario::PublishIdentityReplyLost { assert_eq!(server.stage_identity_checks, 2); }
            assert_eq!(server.publications, 1);
            assert_eq!(server.stage_restores, 0);
            assert_eq!(server.offsets, [0]);
            assert_eq!(server.target.as_deref(), Some(bytes.as_slice()));
            assert!(server.stage.is_none());
            return;
        }
        Scenario::PublishChanged | Scenario::PublishChangedBeforeRetry => {
            let requests = if scenario == Scenario::PublishChangedBeforeRetry { 2 } else { 1 };
            assert_eq!(server.publication_requests, requests);
            assert_eq!(server.publications, 0);
            assert_eq!(server.target.as_deref(), Some(b"external".as_slice()));
            assert!(server.data == bytes);
            return;
        }
        Scenario::PublishCoarseTimestamps => {
            assert_eq!(server.publication_requests, 1);
            assert_eq!(server.publications, 0);
            assert_eq!(server.target.as_deref(), Some(b"original".as_slice()));
            assert!(server.data == bytes);
            return;
        }
        Scenario::MissingKey => {
            assert_eq!(reconnects, 1);
            assert_eq!(server.loads + server.publications, 0);
            assert_eq!(server.offsets, [0]);
            return;
        }
        Scenario::DropReauthentication(_) => {
            assert_eq!(server.reauth_attempts, 2);
            assert_eq!(server.logins, 2);
            assert_eq!(server.offsets, [0, MIB]);
            assert!(server.data == bytes);
            assert_eq!(server.publications, usize::from(!docker));
            assert_eq!(server.loads, usize::from(docker));
            if !docker {
                assert!(server.target.as_deref() == Some(bytes.as_slice()));
            }
            return;
        }
        Scenario::RejectReauthentication(_) | Scenario::OpenSshRejectReauthentication => {
            assert_eq!(server.reauth_attempts, 1);
            assert_eq!(server.logins, 1);
            assert_eq!(server.offsets, [0]);
            assert_eq!(server.loads + server.publications, 0);
            assert!(core.connections.reconnect_requires_action(&host));
            return;
        }
        Scenario::PublishPrivileged(mode) => {
            assert!(server.offsets.is_empty(), "Started uploading a privileged replacement");
            assert_eq!(server.publication_requests, 0);
            assert_eq!(server.target.as_deref(), Some(b"original".as_slice()));
            assert_eq!(server.target_mode, mode);
            return;
        }
        Scenario::PublishGroup => {
            assert!(!server.exposed_to_inherited_group);
            assert_eq!(server.target_mode, 0o640);
            assert_eq!(server.publications, 1);
            return;
        }
        Scenario::PublishWrongGroup => {
            assert_eq!(server.publication_requests, 1);
            assert_eq!(server.target.as_deref(), Some(b"original".as_slice()));
            return;
        }
        Scenario::PublishStageLinked | Scenario::PublishStageReplaced => {
            assert_eq!(server.publication_requests, 1);
            assert_eq!(server.stage_restores, 0);
            assert_eq!(server.stage_mode, 0o100644);
            assert_eq!(server.target.as_deref(), Some(b"original".as_slice()));
            return;
        }
        Scenario::PublishNewStageSwapped => {
            assert_eq!(server.publication_requests, 1);
            assert_eq!(server.data, b"unrelated replacement");
            assert!(server.target.is_none());
            return;
        }
        Scenario::PublishSameSizeChange => {
            assert_eq!(server.publication_requests, 0);
            assert!(server.target.is_none());
            return;
        }
        Scenario::PublishStageRejected { before_publication } => {
            assert_eq!(server.publication_requests, usize::from(!before_publication));
            assert_eq!(server.publications, 0);
            assert_eq!(server.data, b"unrelated replacement");
            assert_eq!(server.target.as_deref(), Some(b"original".as_slice()));
            return;
        }
        Scenario::PublishReplyLostWithReplacedStage => {
            assert_eq!(server.publication_requests, 1);
            assert_eq!(server.publications, 1);
            assert_eq!(server.data, b"unrelated replacement");
            assert_eq!(server.target.as_deref(), Some(bytes.as_slice()));
            return;
        }
        Scenario::PublishLateMove => {
            assert_eq!(server.publications, 1);
            assert_eq!(server.target.as_deref(), Some(bytes.as_slice()));
            assert_eq!(server.target_mode, 0o644);
            assert_eq!(server.stage_restores, 0);
            return;
        }
        Scenario::PublishUnsafeMode => {
            assert_eq!(server.publication_requests, 1);
            assert_eq!(server.stage_restores, 0);
            assert_eq!(server.stage_mode, 0o100666);
            assert_eq!(server.target.as_deref(), Some(b"original".as_slice()));
            return;
        }
        Scenario::RejectCreate => {
            assert!(server.stage.is_none());
            assert_eq!(server.publications + server.loads, 0);
            return;
        }
        Scenario::ResumeCreate => {
            if !docker {
                assert_eq!(server.offsets, [0]);
                assert!(server.stage.is_some() && server.data.is_empty());
                assert_eq!(server.publication_requests, 0);
                return;
            }
            assert_eq!(server.offsets, [0, 0]);
            assert_eq!(server.data, bytes);
            assert_eq!(server.publications, usize::from(!docker));
            assert_eq!(server.loads, usize::from(docker));
            return;
        }
        Scenario::PublishStageChanged => {
            assert_eq!(server.publication_requests, 1);
            assert_eq!(server.publications, 0);
            assert_eq!(reconnects, 0);
            assert!(server.target.is_none());
            assert_eq!(server.data[1..], bytes[1..]);
            assert_ne!(server.data[0], bytes[0]);
            return;
        }
        Scenario::VerifyCorrupt => {
            assert_eq!(server.publication_requests, 0);
            assert_eq!(reconnects, 0);
            assert!(server.target.is_none());
            assert_eq!(server.data[1..], bytes[1..]);
            assert_ne!(server.data[0], bytes[0]);
            return;
        }
        Scenario::DockerStageChanged => {
            assert_eq!(server.loads, 0);
            assert_eq!(server.data, b"unrelated replacement");
            return;
        }
        _ => {}
    }
    assert_eq!(server.publications, usize::from(!docker && scenario == Scenario::Resume));
    if full || cancel {
        assert_eq!(server.loads, 0);
        assert_eq!(server.offsets, [0]);
        assert_eq!(phases.iter().any(|phase| phase == "paused"), cancel);
        if scenario == Scenario::DiskFullSwapped {
            assert!(server.stage.is_some());
            assert_eq!(server.data, b"unrelated");
        } else if full {
            assert!(server.stage.is_none(), "an owned, unchanged stage should be cleaned up");
        }
        return;
    }
    assert_eq!(reconnects, if corrupt { 1 } else { 2 });
    assert_eq!(server.loads, usize::from(docker));
    if corrupt {
        assert_eq!(server.offsets, [0]);
        return;
    }
    assert_eq!(server.offsets, [0, MIB, 10 * MIB]);
    assert_eq!(server.logins, 3);
    assert_eq!(paused_bytes, [0, (9 * MIB) as u64, bytes.len() as u64]);
    assert!(server.data == bytes);
    assert_eq!(server.checksum_checks, if docker { 2 } else { 3 });
    assert_eq!(phases.iter().filter(|p| p.as_str() == "resuming").count(), 2, "{phases:?}");
    if docker {
        assert_eq!(server.inventory_checks, 2);
        assert_eq!(inventory_retry, Some(1));
    } else {
        assert_eq!(phases.last().unwrap(), "publishing");
    }
}

#[tokio::test]
async fn shared_upload_lease_retries_refusal_but_stops_on_a_changed_host_key() {
    let tmp = tempfile::tempdir().unwrap();
    let core = Core::init(tmp.path()).unwrap();
    let remote = Shared::default();
    let id = connect(&core, remote.clone(), AuthKind::Password).await;
    // Reserve a port without listening so the first attempt is refused.
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let mut host = core.db.get_host(&id).unwrap();
    let pin = core.db.get_known_host(&id).unwrap().unwrap();
    host.port = socket.local_addr().unwrap().port();
    core.db.save_host(host).unwrap();
    // Changing the endpoint clears trust. Seed the expected key for this test listener.
    assert!(core.db.get_known_host(&id).unwrap().is_none());
    core.db.trust_host_key(&id, &pin.key_type, &pin.fingerprint).unwrap();
    let destination = crate::sftp::UploadDestination::capture(&core.db, &id).unwrap();
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let mut socket = Some(socket);
    let mut retries = Vec::new();
    let result = core.sftp.acquire_upload_lease(&destination, &cancel, |attempt| {
        retries.push(attempt);
        let listener = socket.take().unwrap().listen(4).unwrap();
        let key =
            russh::keys::PrivateKey::random(&mut ssh_rand::rng(), russh::keys::ssh_key::Algorithm::Ed25519).unwrap();
        let mut config = russh::server::Config::default();
        config.keys = vec![key];
        // The retry must still reach host-key verification with older SSH negotiation settings.
        config.preferred.kex = vec![
            russh::kex::DH_G16_SHA512,
            russh::kex::EXTENSION_OPENSSH_STRICT_KEX_AS_SERVER,
        ].into();
        config.preferred.cipher = vec![russh::cipher::AES_128_CTR].into();
        config.preferred.mac = vec![russh::mac::HMAC_SHA1].into();
        let config = Arc::new(config);
        let mut server = Server(remote.clone());
        tokio::spawn(async move { server.run_on_socket(config, &listener).await.unwrap() });
    }).await;
    assert_eq!(retries, [Some(1)]);
    let Err(error) = result else { panic!("accepted a different host key") };
    let Error::HostKeyChanged { actual, .. } = error else { panic!("{error}") };
    assert_eq!(remote.lock().logins, 0);
    core.connections.trust_pending_key(&id, &actual).unwrap();
    let _lease = core.connections.acquire(&id).await.unwrap();
    assert_eq!(remote.lock().logins, 1);
}
