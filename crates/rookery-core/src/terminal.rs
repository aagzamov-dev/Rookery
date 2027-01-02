//! Interactive terminals = PTY channels on the host's shared SSH session.
//! A terminal holds a lease, so the session stays open while any terminal exists.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use parking_lot::Mutex;
use russh::ChannelMsg;
use tokio::sync::{broadcast, mpsc, watch, OwnedSemaphorePermit, Semaphore};

use crate::db::Db;
use crate::model::TermOpen;
use crate::sessionlog::SessionLog;
use crate::ssh::ConnectionManager;
use crate::{new_id, CoreEvent, Error, Result};

const INPUT_BYTES: usize = 1024 * 1024;
const INPUT_MESSAGES: usize = 128;
const INPUT_FULL: &str = "terminal input queue is full";
const RECENT_RETRYABLE_EXITS: usize = 128;

struct PendingInput {
    bytes: Box<[u8]>,
    _space: OwnedSemaphorePermit,
    _slot: OwnedSemaphorePermit,
}

#[derive(Default)]
struct TermControl {
    ready: bool,
    size: Option<(u16, u16)>,
    closing: bool,
}

struct TermHandle {
    host_id: String,
    tx: mpsc::UnboundedSender<PendingInput>,
    input_space: Arc<Semaphore>,
    input_slots: Arc<Semaphore>,
    input_blocked: bool,
    control: watch::Sender<TermControl>,
}

impl TermHandle {
    fn close(&self) {
        self.control.send_if_modified(|control| {
            let changed = !control.closing;
            control.closing = true;
            changed
        });
    }

    fn write(&mut self, bytes: Vec<u8>) -> Result<()> {
        if self.control.borrow().closing || self.tx.is_closed() {
            return Err(Error::Other("terminal closed".into()));
        }
        // After missing input, a following Enter could submit an unintended line.
        // Let the operator interrupt after previously accepted writes have drained.
        if self.input_blocked && (bytes != [0x03] || self.input_slots.available_permits() < INPUT_MESSAGES) {
            return Err(Error::Other(INPUT_FULL.into()));
        }
        if bytes.is_empty() {
            return Ok(());
        }
        let reserve = || {
            if bytes.len() > INPUT_BYTES {
                return None;
            }
            let slot = self.input_slots.clone().try_acquire_owned().ok()?;
            let space = self.input_space.clone().try_acquire_many_owned(bytes.len() as u32).ok()?;
            Some((slot, space))
        };
        let Some((slot, space)) = reserve() else {
            self.input_blocked = true;
            return Err(Error::Other(INPUT_FULL.into()));
        };
        self.tx
            .send(PendingInput {
                bytes: bytes.into_boxed_slice(),
                _space: space,
                _slot: slot,
            })
            .map_err(|_| Error::Other("terminal closed".into()))?;
        self.input_blocked = false;
        Ok(())
    }
}

#[derive(Default)]
struct TermState {
    active: HashMap<String, TermHandle>,
    retryable_exits: VecDeque<String>,
}

impl TermState {
    fn record_exit(&mut self, id: &str, code: Option<u32>, reason: Option<&str>) {
        self.active.remove(id);
        if code.is_none() && matches!(reason, Some("connection lost" | "write failed")) {
            if self.retryable_exits.len() == RECENT_RETRYABLE_EXITS {
                self.retryable_exits.pop_front();
            }
            self.retryable_exits.push_back(id.to_owned());
        }
    }
}

pub struct Terminals {
    conns: Arc<ConnectionManager>,
    events: broadcast::Sender<CoreEvent>,
    state: Arc<Mutex<TermState>>,
    db: Arc<Db>,
    sudo: Arc<crate::sudo::Sudo>,
    logs_dir: std::path::PathBuf,
}

impl Terminals {
    pub fn new(conns: Arc<ConnectionManager>, events: broadcast::Sender<CoreEvent>, db: Arc<Db>, sudo: Arc<crate::sudo::Sudo>, logs_dir: std::path::PathBuf) -> Self {
        Self { conns, events, state: Default::default(), db, sudo, logs_dir }
    }

    pub async fn open(&self, req: TermOpen) -> Result<String> {
        self.open_with_locale(req, false).await
    }

    pub async fn open_with_locale(&self, req: TermOpen, utf8: bool) -> Result<String> {
        let lease = self.conns.acquire(&req.host_id).await?;
        let handle = lease.handle().await?;
        let attach = match &req.tmux_id {
            Some(_) if req.container.is_some() => return Err(Error::Other("Container shells use standard SSH".into())),
            Some(id) => Some(crate::tmux::attach(&handle, id).await?),
            None => None,
        };
        let ch = handle.channel_open_session().await?;
        ch.request_pty(false, "xterm-256color", req.cols.max(2) as u32, req.rows.max(2) as u32, 0, 0, &[])
            .await?;

        if let Some(cmd) = attach {
            ch.exec(true, cmd).await?;
        } else if let Some(container) = &req.container {
            if !container.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c)) {
                return Err(Error::Other("invalid container name".into()));
            }
            ch.exec(
                true,
                // With auto sudo the terminal fills sudo's prompt.
                format!("{}docker exec -it {container} sh -c 'command -v bash >/dev/null && exec bash || exec sh'", self.sudo.terminal_prefix(&req.host_id)),
            )
            .await?;
        } else if let Some(cwd) = req.cwd.as_deref().filter(|c| !c.is_empty()) {
            ch.exec(true, format!("cd {} 2>/dev/null; exec \"${{SHELL:-/bin/sh}}\" -l", shell_quote(cwd)))
                .await?;
        } else {
            if utf8 {
                // Best effort. Servers may ignore SSH environment requests.
                ch.set_env(false, "LC_ALL", "C.UTF-8").await?;
            }
            ch.request_shell(true).await?;
        }

        let mut log = if req.log {
            let host = self.db.get_host(&req.host_id)?;
            match SessionLog::create(&self.logs_dir, &host.name, &host.address, req.container.as_deref()) {
                Ok(l) => Some(l),
                Err(e) => {
                    tracing::warn!(host = %host.name, "session log not started: {e}");
                    None
                }
            }
        } else {
            None
        };

        let term_id = new_id();
        // Admission requires a byte and message permit, held until each write finishes.
        let (tx, mut rx) = mpsc::unbounded_channel::<PendingInput>();
        let (control, mut closing) = watch::channel(TermControl::default());
        self.state.lock().active.insert(term_id.clone(), TermHandle {
            host_id: req.host_id.clone(),
            tx,
            input_space: Arc::new(Semaphore::new(INPUT_BYTES)),
            input_slots: Arc::new(Semaphore::new(INPUT_MESSAGES)),
            input_blocked: false,
            control,
        });

        let events = self.events.clone();
        let state = self.state.clone();
        let id = term_id.clone();
        tokio::spawn(async move {
            let (mut reader, writer) = ch.split();
            let mut ready = closing.clone();
            let mut resize = closing.clone();
            let mut code = None;
            let mut reason = None;
            let mut flushed = std::time::Instant::now();
            let close_reason = tokio::select! {
                biased;
                _ = closing.wait_for(|control| control.closing) => Some("closed"),
                end = async {
                    // The desktop registers this terminal after the open response.
                    if !matches!(
                        tokio::time::timeout(Duration::from_secs(15), ready.wait_for(|control| control.ready)).await,
                        Ok(Ok(_))
                    ) {
                        return Some("terminal startup timed out");
                    }
                    loop {
                        match reader.wait().await {
                            Some(ChannelMsg::Data { ref data }) | Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                                let _ = events.send(CoreEvent::TermData { term_id: id.clone(), data: B64.encode(&data[..]) });
                                if let Some(l) = log.as_mut() {
                                    l.push(&data[..]);
                                    if flushed.elapsed() > Duration::from_secs(2) {
                                        l.flush();
                                        flushed = std::time::Instant::now();
                                    }
                                }
                            }
                            Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
                            Some(ChannelMsg::ExitSignal { .. }) => reason = Some("shell stopped by signal"),
                            Some(ChannelMsg::Failure | ChannelMsg::OpenFailure(_)) => {
                                return Some("server refused terminal");
                            }
                            Some(ChannelMsg::Close) | None => {
                                // russh ends the channel stream for both a shell exit and transport loss.
                                if code.is_none() && reason.is_none() {
                                    tokio::task::yield_now().await;
                                    if handle.is_closed() { reason = Some("connection lost"); }
                                }
                                return None;
                            }
                            _ => {}
                        }
                    }
                } => end,
                end = async {
                    let mut last_size = None;
                    while resize.changed().await.is_ok() {
                        let size = resize.borrow_and_update().size;
                        if size == last_size {
                            continue;
                        }
                        last_size = size;
                        if let Some((cols, rows)) = size {
                            let _ = writer.window_change(cols as u32, rows as u32, 0, 0).await;
                        }
                    }
                    "closed"
                } => Some(end),
                end = async {
                    while let Some(input) = rx.recv().await {
                        if writer.data(&input.bytes[..]).await.is_err() {
                            return "write failed";
                        }
                    }
                    "closed"
                } => Some(end),
            };
            drop(rx);
            drop(reader);
            drop((ready, resize, closing, handle));
            if let Some(close_reason) = close_reason {
                reason = Some(close_reason);
            }
            let report_exit = move || {
                state.lock().record_exit(&id, code, reason);
                if let Some(l) = log {
                    l.finish(reason.unwrap_or("exited"));
                }
                drop(lease);
                let _ = events.send(CoreEvent::TermExit {
                    term_id: id,
                    code,
                    reason: reason.map(str::to_owned),
                });
            };
            finish_terminal(report_exit, close_reason.map(|_| writer.close())).await;
        });

        Ok(term_id)
    }

    fn with_terminal(&self, term_id: &str, op: impl FnOnce(&mut TermHandle) -> Result<()>) -> Result<()> {
        let mut state = self.state.lock();
        let term = state.active.get_mut(term_id).ok_or_else(|| Error::NotFound(format!("terminal {term_id}")))?;
        op(term)
    }

    pub fn ready(&self, term_id: &str) -> Result<()> {
        self.with_terminal(term_id, |term| {
            term.control.send_if_modified(|control| {
                let changed = !control.ready;
                control.ready = true;
                changed
            });
            Ok(())
        })
    }

    pub fn write(&self, term_id: &str, bytes: Vec<u8>) -> Result<()> {
        self.with_terminal(term_id, |term| term.write(bytes))
    }

    pub fn resize(&self, term_id: &str, cols: u16, rows: u16) -> Result<()> {
        self.with_terminal(term_id, |term| {
            term.control.send_if_modified(|control| {
                let size = Some((cols, rows));
                let changed = control.size != size;
                control.size = size;
                changed
            });
            Ok(())
        })
    }

    pub fn close(&self, term_id: &str) -> Result<()> {
        self.with_terminal(term_id, |term| {
            term.close();
            Ok(())
        })
    }

    /// Active channel IDs and recent retryable exits for event-loss recovery.
    pub fn status(&self) -> (Vec<String>, Vec<String>) {
        let state = self.state.lock();
        (state.active.keys().cloned().collect(), state.retryable_exits.iter().cloned().collect())
    }

    /// Which host a terminal belongs to (used by sudo fill — the secret never reaches the webview).
    pub fn host_of(&self, term_id: &str) -> Option<String> {
        self.state.lock().active.get(term_id).map(|t| t.host_id.clone())
    }

    pub fn host_terminals(&self, host_id: &str) -> Vec<String> {
        self.state.lock().active.iter().filter(|(_, t)| t.host_id == host_id).map(|(k, _)| k.clone()).collect()
    }

    pub async fn close_all(&self) {
        for term in self.state.lock().active.values() {
            term.close();
        }
    }
}

async fn finish_terminal(
    report_exit: impl FnOnce(),
    close: Option<impl Future<Output = std::result::Result<(), russh::Error>>>,
) {
    report_exit();
    if let Some(close) = close {
        // The shared SSH queue may be full. Wait for it to accept ChannelClose
        // or shut down so the remote shell is closed even when other leases remain.
        let _ = close.await;
    }
}

/// POSIX single-quote a path for `sh`.
pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reports_exit_promptly_and_retains_the_close_request_while_ssh_is_full() {
        let (ssh_tx, mut ssh_rx) = mpsc::channel(1);
        ssh_tx.send("earlier SSH request").await.unwrap();
        let (exit_tx, mut exit_rx) = tokio::sync::oneshot::channel();
        let mut task = tokio::spawn(finish_terminal(
            move || exit_tx.send(()).unwrap(),
            Some(async move {
                ssh_tx
                    .send("close")
                    .await
                    .map_err(|_| russh::Error::SendError)
            }),
        ));

        let exited = tokio::time::timeout(Duration::from_millis(150), &mut exit_rx).await;
        let waiting = tokio::time::timeout(Duration::from_millis(300), &mut task).await;
        assert_eq!(ssh_rx.recv().await, Some("earlier SSH request"));
        let closed = tokio::time::timeout(Duration::from_millis(500), ssh_rx.recv()).await;
        assert!(
            matches!(exited, Ok(Ok(()))) && waiting.is_err() && matches!(closed, Ok(Some("close"))),
            "local exit: {exited:?}, task while queue full: {waiting:?}, close after drain: {closed:?}"
        );
        task.await.unwrap();
    }

    #[test]
    fn quotes_safely() {
        assert_eq!(shell_quote("/var/www"), "'/var/www'");
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
    }

    #[test]
    fn only_the_latest_retryable_exits_are_retained() {
        let mut state = TermState::default();
        for id in 0..RECENT_RETRYABLE_EXITS + 1 {
            state.record_exit(&id.to_string(), None, Some("connection lost"));
        }
        state.record_exit("write", None, Some("write failed"));
        state.record_exit("finished", Some(0), Some("connection lost"));
        state.record_exit("closed", None, Some("closed"));
        assert_eq!(state.retryable_exits.len(), RECENT_RETRYABLE_EXITS);
        assert_eq!(state.retryable_exits.front().unwrap(), "2");
        assert_eq!(state.retryable_exits.back().unwrap(), "write");
    }

    #[test]
    fn input_message_limit_includes_the_write_in_progress() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (control, closing) = watch::channel(TermControl::default());
        let mut term = TermHandle {
            host_id: "host".into(),
            tx,
            input_space: Arc::new(Semaphore::new(INPUT_BYTES)),
            input_slots: Arc::new(Semaphore::new(INPUT_MESSAGES)),
            input_blocked: false,
            control,
        };
        term.write(vec![0]).unwrap();
        let active_write = rx.try_recv().unwrap();
        for _ in 1..INPUT_MESSAGES {
            term.write(vec![0]).unwrap();
        }
        assert_eq!(rx.len(), INPUT_MESSAGES - 1);
        assert_eq!(term.write(vec![0]).unwrap_err().to_string(), INPUT_FULL);
        assert!(!closing.borrow().closing);
        drop(active_write);
    }
}

#[cfg(test)]
mod recovery;
