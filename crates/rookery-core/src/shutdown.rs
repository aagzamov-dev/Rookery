use std::time::Duration;
use tokio::sync::Notify;

use crate::Core;

#[derive(Default, PartialEq, Eq)]
pub(crate) enum Admission {
    #[default]
    Open,
    Locking,
    Exiting,
}

impl Admission {
    pub(crate) fn stop(&mut self, reason: Self) {
        // A concurrent vault lock must never undo a permanent exit.
        if *self != Self::Exiting {
            *self = reason;
        }
    }

    pub(crate) fn resume(&mut self) {
        if *self == Self::Locking {
            *self = Self::Open;
        }
    }
}

pub(crate) async fn wait_for_idle(idle: &Notify, max: Duration, has_work: impl Fn() -> bool) {
    // Subscribe before checking so a final cleanup between the check and await
    // wakes every waiter. A new job may have started before we wake.
    let _ = tokio::time::timeout(max, async {
        loop {
            let finished = idle.notified();
            if !has_work() {
                return;
            }
            finished.await;
        }
    })
    .await;
}

impl Core {
    /// Only uploads and image imports need this SSH cleanup window.
    pub fn has_active_transfers(&self) -> bool {
        self.image_imports.has_running() || self.sftp.has_uploads()
    }

    /// Permanently stop new imports and uploads before deciding whether exit must wait.
    pub fn begin_transfer_exit(&self) -> bool {
        self.image_imports.begin_exit();
        self.sftp.begin_upload_exit();
        self.has_active_transfers()
    }

    /// Keep SSH available for cleanup during lock and exit, for at most 30 seconds.
    /// A timeout leaves unfinished jobs registered until their own cleanup completes.
    pub async fn wait_for_transfers(&self) {
        let limit = Duration::from_secs(30);
        tokio::join!(
            self.image_imports.wait_idle(limit),
            self.sftp.wait_uploads(limit)
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[tokio::test]
    async fn completion_between_check_and_await_is_not_lost() {
        let idle = Notify::new();
        let running = Cell::new(true);
        let wait = wait_for_idle(&idle, Duration::from_secs(30), || {
            let was_running = running.replace(false);
            if was_running {
                // Simulate the last worker finishing just after we read its state.
                idle.notify_waiters();
            }
            was_running
        });
        tokio::select! {
            biased;
            _ = wait => {}
            _ = std::future::ready(()) => panic!("missed the final cleanup notification"),
        }
    }
}
