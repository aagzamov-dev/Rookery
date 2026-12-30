//! Interactive terminals = PTY channels on the host's shared SSH session.
//! A terminal holds a lease, so the session stays open while any terminal exists.

use std::collections::HashMap;
use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use parking_lot::Mutex;
use russh::ChannelMsg;
use tokio::sync::{broadcast, mpsc};

use crate::db::Db;
use crate::model::TermOpen;
use crate::sessionlog::SessionLog;
use crate::ssh::ConnectionManager;
use crate::{new_id, CoreEvent, Error, Result};

enum TermCmd {
    Ready,
    Write(Vec<u8>),
    Resize(u16, u16),
    Close,
}

struct TermHandle {
    host_id: String,
    tx: mpsc::UnboundedSender<TermCmd>,
}

pub struct Terminals {
    conns: Arc<ConnectionManager>,
    events: broadcast::Sender<CoreEvent>,
    map: Arc<Mutex<HashMap<String, TermHandle>>>,
    db: Arc<Db>,
    sudo: Arc<crate::sudo::Sudo>,
    logs_dir: std::path::PathBuf,
}

impl Terminals {
    pub fn new(conns: Arc<ConnectionManager>, events: broadcast::Sender<CoreEvent>, db: Arc<Db>, sudo: Arc<crate::sudo::Sudo>, logs_dir: std::path::PathBuf) -> Self {
        Self { conns, events, map: Default::default(), db, sudo, logs_dir }
    }

    pub async fn open(&self, req: TermOpen) -> Result<String> {
        let lease = self.conns.acquire(&req.host_id).await?;
        let handle = lease.handle().await?;
        let attach = match &req.tmux_id {
            Some(_) if req.container.is_some() => return Err(Error::Other("Container shells use standard SSH".into())),
            Some(id) => Some(crate::tmux::attach(&handle, id).await?),
            None => None,
        };
        let mut ch = handle.channel_open_session().await?;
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
        let (tx, mut rx) = mpsc::unbounded_channel();
        self.map.lock().insert(term_id.clone(), TermHandle { host_id: req.host_id.clone(), tx });

        let events = self.events.clone();
        let map = self.map.clone();
        let id = term_id.clone();
        tokio::spawn(async move {
            let _lease = lease; // keeps the session alive for the terminal's lifetime
            // Tauri can deliver events before the open response. Keep initial screen data
            // in the SSH channel until the desktop has registered this terminal ID.
            let mut ready = false;
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
            let mut code = None;
            let mut reason = None;
            let mut flushed = std::time::Instant::now();
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(deadline), if !ready => {
                        let _ = ch.close().await;
                        reason = Some("terminal startup timed out".into());
                        break;
                    }
                    cmd = rx.recv() => match cmd {
                        Some(TermCmd::Ready) => ready = true,
                        Some(TermCmd::Write(bytes)) => {
                            if ch.data(&bytes[..]).await.is_err() {
                                reason = Some("write failed".to_string());
                                break;
                            }
                        }
                        Some(TermCmd::Resize(c, r)) => {
                            let _ = ch.window_change(c as u32, r as u32, 0, 0).await;
                        }
                        Some(TermCmd::Close) | None => {
                            let _ = ch.close().await;
                            reason = Some("closed".to_string());
                            break;
                        }
                    },
                    msg = ch.wait(), if ready => match msg {
                        Some(ChannelMsg::Data { ref data }) | Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                            let _ = events.send(CoreEvent::TermData { term_id: id.clone(), data: B64.encode(&data[..]) });
                            if let Some(l) = log.as_mut() {
                                l.push(&data[..]);
                                if flushed.elapsed() > std::time::Duration::from_secs(2) {
                                    l.flush();
                                    flushed = std::time::Instant::now();
                                }
                            }
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
                        Some(ChannelMsg::ExitSignal { .. }) => reason = Some("shell stopped by signal".into()),
                        Some(ChannelMsg::Failure | ChannelMsg::OpenFailure(_)) => {
                            reason = Some("server refused terminal".into());
                            let _ = ch.close().await;
                            break;
                        }
                        Some(ChannelMsg::Close) | None => {
                            // russh ends the channel stream for both a shell exit and transport loss.
                            if code.is_none() && reason.is_none() {
                                tokio::task::yield_now().await;
                                if handle.is_closed() { reason = Some("connection lost".into()); }
                            }
                            break;
                        }
                        _ => {}
                    },
                }
            }
            map.lock().remove(&id);
            if let Some(l) = log.take() {
                l.finish(reason.as_deref().unwrap_or("exited"));
            }
            let _ = events.send(CoreEvent::TermExit { term_id: id, code, reason });
        });

        Ok(term_id)
    }

    fn send(&self, term_id: &str, cmd: TermCmd) -> Result<()> {
        let map = self.map.lock();
        let t = map.get(term_id).ok_or_else(|| Error::NotFound(format!("terminal {term_id}")))?;
        t.tx.send(cmd).map_err(|_| Error::Other("terminal closed".into()))
    }

    pub fn ready(&self, term_id: &str) -> Result<()> {
        self.send(term_id, TermCmd::Ready)
    }

    pub fn write(&self, term_id: &str, bytes: Vec<u8>) -> Result<()> {
        self.send(term_id, TermCmd::Write(bytes))
    }

    pub fn resize(&self, term_id: &str, cols: u16, rows: u16) -> Result<()> {
        self.send(term_id, TermCmd::Resize(cols, rows))
    }

    pub fn close(&self, term_id: &str) -> Result<()> {
        self.send(term_id, TermCmd::Close)
    }

    /// Which host a terminal belongs to (used by sudo fill — the secret never reaches the webview).
    pub fn host_of(&self, term_id: &str) -> Option<String> {
        self.map.lock().get(term_id).map(|t| t.host_id.clone())
    }

    pub fn host_terminals(&self, host_id: &str) -> Vec<String> {
        self.map.lock().iter().filter(|(_, t)| t.host_id == host_id).map(|(k, _)| k.clone()).collect()
    }

    pub async fn close_all(&self) {
        let ids: Vec<String> = self.map.lock().keys().cloned().collect();
        for id in ids {
            let _ = self.close(&id);
        }
    }
}

/// POSIX single-quote a path for `sh`.
pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::shell_quote;

    #[test]
    fn quotes_safely() {
        assert_eq!(shell_quote("/var/www"), "'/var/www'");
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
    }
}

#[cfg(test)]
mod recovery;
