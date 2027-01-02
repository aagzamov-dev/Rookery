//! Tauri glue: commands forward to `rookery-core`, core events are forwarded to the
//! webview on the single `core` channel (docs/01-ARCHITECTURE.md §6).

#[cfg_attr(mobile, allow(dead_code))]
mod commands;
#[cfg(desktop)]
mod notifications;

use std::collections::HashMap;
#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(desktop)]
use std::sync::Arc;

use parking_lot::Mutex;
use rookery_core::ssh::Lease;
use rookery_core::Core;
#[cfg(desktop)]
use tauri::{Emitter, Manager};

pub struct AppState {
    pub core: Core,
    /// Leases held by open server tabs (attach_id → lease). A tab keeps its
    /// session alive even when no terminal or collector is running.
    pub attachments: Mutex<HashMap<String, Lease>>,
}

#[cfg(desktop)]
/// Check work directly after the webview stops admitting new commands, since its event state can lag.
#[tauri::command]
fn shutdown_has_work(s: tauri::State<'_, AppState>, update: bool) -> bool {
    let core = &s.core;
    !core.sql.active_queries().is_empty()
        || core.sql.session_states().iter().any(|event| {
            matches!(event, rookery_core::CoreEvent::SqlSession { tx_open: true, .. })
        })
        || core.database_files.status().iter().any(|job| job.state == "running")
        || (update && core.has_active_transfers())
}

#[cfg(desktop)]
#[derive(Default)]
struct NativeExit {
    pending: Option<(i32, Arc<AtomicBool>)>,
}

#[cfg(desktop)]
enum ExitAction {
    Allow,
    Prevent,
    Drain { code: i32, ready: Arc<AtomicBool> },
}

#[cfg(desktop)]
impl NativeExit {
    fn request(&mut self, code: Option<i32>, stop_and_check_work: impl FnOnce() -> bool) -> ExitAction {
        // Tauri cannot defer restart. The updater checks for active work before installing.
        if code == Some(tauri::RESTART_EXIT_CODE) {
            return ExitAction::Allow;
        }
        if let Some((pending, ready)) = &self.pending {
            return if code == Some(*pending) && ready.load(Ordering::SeqCst) {
                ExitAction::Allow
            } else {
                ExitAction::Prevent
            };
        }
        if !stop_and_check_work() {
            return ExitAction::Allow;
        }
        let code = code.unwrap_or(0);
        let ready = Arc::new(AtomicBool::new(false));
        self.pending = Some((code, ready.clone()));
        ExitAction::Drain { code, ready }
    }

    fn handle(&mut self, app: &tauri::AppHandle, code: Option<i32>, api: tauri::ExitRequestApi) {
        let state = app.state::<AppState>();
        let core = &state.core;
        match self.request(code, || core.begin_transfer_exit()) {
            ExitAction::Allow => {}
            ExitAction::Prevent => api.prevent_exit(),
            ExitAction::Drain { code, ready } => {
                api.prevent_exit();
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    handle.state::<AppState>().core.wait_for_transfers().await;
                    ready.store(true, Ordering::SeqCst);
                    handle.exit(code);
                });
            }
        }
    }
}

#[cfg(desktop)]
pub fn run() {
    let context = tauri::generate_context!();
    // GTK uses the program name as the Wayland app ID. Tauri names the Linux
    // desktop entry after the product, which can differ from the executable.
    #[cfg(target_os = "linux")]
    glib::set_prgname(Some(context.package_info().name.as_str()));

    let mut native_exit = NativeExit::default();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,russh=warn".into()),
        )
        .init();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init());
    // Desktop only: self-update (signed, see docs/06-AUTO-UPDATE.md), relaunch, global show/hide hotkey.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build());

    builder
        .setup(|app| {
            let core = Core::init(Core::default_data_dir()).map_err(|e| e.to_string())?;

            // Forward core events to the frontend.
            let mut rx = core.subscribe_events();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use tokio::sync::broadcast::error::RecvError;
                loop {
                    match rx.recv().await {
                        Ok(ev) => {
                            let _ = handle.emit("core", ev);
                        }
                        Err(RecvError::Lagged(n)) => {
                            tracing::warn!("ui event channel lagged by {n}");
                            let _ = handle.emit("core", rookery_core::CoreEvent::EventsLost { count: n.min(u32::MAX as u64) as u32 });
                        },
                        Err(RecvError::Closed) => break,
                    }
                }
            });

            // Auto-sync scheduler: idle unless a group's Auto-sync switch is on.
            tauri::async_runtime::spawn(core.sync.clone().run_scheduler());
            // Device sync: idle until a sync folder and password are set.
            tauri::async_runtime::spawn(core.backup.clone().run_scheduler());

            app.manage(AppState { core, attachments: Mutex::new(HashMap::new()) });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            shutdown_has_work,
            notifications::desktop_notification_permission,
            notifications::desktop_notification_request_permission,
            notifications::desktop_notification_send,
            commands::vault_status,
            commands::vault_create,
            commands::vault_unlock_master,
            commands::vault_unlock_pin,
            commands::vault_set_pin,
            commands::vault_change_pin,
            commands::vault_lock,
            commands::groups_list,
            commands::group_save,
            commands::group_delete,
            commands::hosts_list,
            commands::host_save,
            commands::host_login_save,
            commands::system_keys,
            commands::setup_passwordless,
            commands::host_delete,
            commands::identities_list,
            commands::identity_save,
            commands::identity_delete,
            commands::identity_reveal_password,
            commands::frontend_ready,
            commands::clipboard_write,
            commands::clipboard_read,
            commands::known_hosts_list,
            commands::known_host_forget,
            commands::local_shells,
            commands::local_term_open,
            commands::local_term_write,
            commands::local_term_resize,
            commands::local_term_close,
            commands::processes_list,
            commands::process_kill,
            commands::term_sudo_fill,
            commands::term_sudo_auto,
            commands::sudo_state,
            commands::sudo_set,
            commands::docker_logs_export,
            commands::docker_logs_export_cancel,
            commands::docker_images,
            commands::docker_images_remove,
            commands::docker_images_prune,
            commands::docker_images_export,
            commands::docker_images_export_cancel,
            commands::docker_image_archive_inspect,
            commands::docker_image_import_check,
            commands::docker_images_import,
            commands::docker_images_import_cancel,
            commands::docker_images_import_status,
            commands::file_read_text,
            commands::file_write_text,
            commands::session_attach,
            commands::session_detach,
            commands::session_info,
            commands::sessions_all,
            commands::session_network_restored,
            commands::host_trust_key,
            commands::tmux_sessions,
            commands::term_open,
            commands::term_status,
            commands::term_ready,
            commands::term_write,
            commands::term_resize,
            commands::term_close,
            commands::subscribe,
            commands::log_history,
            commands::unsubscribe,
            commands::refresh_effective,
            commands::snapshots_list,
            commands::sync_status,
            commands::sync_run,
            commands::sync_cancel,
            commands::sync_settings_set,
            commands::refresh_global_set,
            commands::sync_set_auto,
            commands::sync_window_visible,
            commands::backup_status,
            commands::backup_set_config,
            commands::backup_set_password,
            commands::backup_sync_now,
            commands::backup_export,
            commands::backup_inspect,
            commands::backup_import,
            commands::file_copy_to_clipboard,
            commands::logs_dir,
            commands::logs_cleanup,
            commands::global_hotkey_set,
            commands::import_preview,
            commands::import_apply,
            commands::snippets_list,
            commands::snippet_save,
            commands::snippet_delete,
            commands::setting_get,
            commands::setting_set,
            commands::sftp_home,
            commands::sftp_list,
            commands::sftp_mkdir,
            commands::sftp_archive,
            commands::sftp_archive_cancel,
            commands::sftp_create_file,
            commands::sftp_duplicate,
            commands::sftp_usage,
            commands::sftp_chmod,
            commands::sftp_owner,
            commands::search_run,
            commands::search_cancel,
            commands::sftp_rename,
            commands::sftp_delete,
            commands::sftp_upload,
            commands::sftp_download,
            commands::sftp_close,
            commands::transfer_cancel,
            commands::transfer_status,
            commands::edit_open,
            commands::edit_upload,
            commands::edit_stop,
            commands::docker_action,
            commands::git_status,
            commands::git_discover,
            commands::git_diff,
            commands::git_locate,
            commands::git_history,
            commands::git_file_at,
            commands::git_blame,
            commands::git_action,
            commands::services_list,
            commands::shell_integration_install,
            commands::debug_active_subscriptions,
            commands::database_file_info,
            commands::database_backups,
            commands::database_file_start,
            commands::database_file_status,
            commands::database_file_cancel,
            commands::sql_conns_list,
            commands::sql_conn_save,
            commands::sql_conn_delete,
            commands::sql_test,
            commands::sql_open,
            commands::sql_close,
            commands::sql_reconnect,
            commands::sql_active_queries,
            commands::sql_session_states,
            commands::sql_schema,
            commands::sql_table_detail,
            commands::sql_table_rows,
            commands::sql_table_count,
            commands::sql_table_update_cell,
            commands::editor_open,
            commands::editor_open_sudo,
            commands::editor_stat,
            commands::editor_save,
            commands::editor_backups,
            commands::editor_backup_read,
            commands::sql_use,
            commands::sql_run,
            commands::sql_cancel,
            commands::sql_tx,
            commands::sql_allow_writes,
            commands::sql_set_edit_mode,
            commands::sql_docker_inspect,
            commands::sql_env_import,
            commands::sql_detect_local,
            commands::sql_history,
            commands::sql_history_clear,
        ])
        .build(context)
        .expect("error while building Rookery")
        .run(move |app, event| {
            // Keep sessions available for outstanding publication replies and import cleanup.
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                native_exit.handle(app, code, api);
            }
        });
}

#[cfg(target_os = "android")]
mod android;

#[cfg(target_os = "android")]
#[tauri::mobile_entry_point]
pub fn run() {
    android::run();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    #[ignore = "requires an isolated Linux or Windows desktop fixture"]
    fn last_window_close_drains_a_pending_folder_upload() {
        use rookery_core::model::TransferState;
        use tauri::RunEvent;

        let root = std::path::PathBuf::from(std::env::var_os("ROOKERY_NATIVE_TEST_DIR").unwrap());
        #[cfg(windows)]
        assert_eq!(std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").unwrap(), root.join("webview").into_os_string());
        let core = Core::init(root.join("profile")).unwrap();
        core.vault.lock().create("test password").unwrap();
        let folder = root.join("upload");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("data"), b"fixture").unwrap();
        // Hold the upload at admission until the real last-window event cancels it.
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let sftp = core.sftp.clone();
        let id = runtime.block_on(sftp.upload_dir("fixture", folder, "/remote")).unwrap();
        let mut context = tauri::generate_context!();
        let window = &mut context.config_mut().app.windows[0];
        window.visible = false;
        window.url = tauri::WebviewUrl::External("about:blank".parse().unwrap());
        let app = tauri::Builder::default().any_thread()
            .manage(AppState { core, attachments: Mutex::default() })
            .build(context).unwrap();
        let mut exit = NativeExit::default();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let observed = requests.clone();
        let upload = sftp.clone();
        let code = app.run_return(move |handle, event| match event {
            RunEvent::Ready => handle.get_webview_window("main").unwrap().close().unwrap(),
            RunEvent::ExitRequested { api, code, .. } => {
                observed.lock().push(code);
                exit.handle(handle, code, api);
                if code.is_none() {
                    runtime.block_on(upload.wait_uploads(std::time::Duration::from_secs(5)));
                }
            }
            _ => {}
        });
        assert_eq!(code, 0);
        assert_eq!(*requests.lock(), [None, Some(0)]);
        assert!(!sftp.has_uploads());
        let transfer = sftp.transfer_status().into_iter().find(|item| item.id == id).unwrap();
        assert_eq!(transfer.state, TransferState::Cancelled);
    }

    #[test]
    fn native_exit_waits_for_drain_and_preserves_the_requested_code() {
        for (initial, expected) in [(None, 0), (Some(42), 42)] {
            let mut exit = NativeExit::default();
            let ExitAction::Drain { code, ready } = exit.request(initial, || true) else {
                panic!("an initial exit must wait for active work");
            };
            assert_eq!(code, expected);
            assert!(matches!(exit.request(initial, || panic!("already draining")), ExitAction::Prevent));
            assert!(matches!(exit.request(Some(expected), || panic!("already draining")), ExitAction::Prevent));
            ready.store(true, Ordering::SeqCst);
            assert!(matches!(exit.request(Some(expected + 1), || panic!("already drained")), ExitAction::Prevent));
            assert!(matches!(exit.request(Some(expected), || panic!("already drained")), ExitAction::Allow));
        }
    }

    #[test]
    fn native_exit_allows_idle_close_and_updater_restart() {
        let mut exit = NativeExit::default();
        assert!(matches!(exit.request(None, || false), ExitAction::Allow));
        assert!(matches!(exit.request(Some(tauri::RESTART_EXIT_CODE), || panic!("restart cannot wait")), ExitAction::Allow));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod desktop_checks;
