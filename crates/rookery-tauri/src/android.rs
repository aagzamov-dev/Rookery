use crate::{commands, AppState};
use rookery_core::{model::SyncScope, Core, CoreEvent, Error, Result};
use tauri::{Emitter, Manager};

struct Device(tauri::plugin::PluginHandle<tauri::Wry>);

#[tauri::command]
async fn install_update(
    device: tauri::State<'_, Device>,
    version: String,
    digest: String,
) -> Result<String> {
    device
        .inner()
        .0
        .run_mobile_plugin_async("installUpdate", serde_json::json!({ "version": version, "digest": digest }))
        .await
        .map_err(|_| Error::Other("Cannot install Android update".into()))
}

#[tauri::command]
async fn device_conditions(device: tauri::State<'_, Device>) -> Result<serde_json::Value> {
    device
        .inner()
        .0
        .run_mobile_plugin_async("conditions", ())
        .await
        .map_err(|error| Error::Other(error.to_string()))
}

#[tauri::command]
async fn watch_health(
    s: tauri::State<'_, AppState>,
    host_id: String,
    seconds: u32,
) -> Result<String> {
    if host_id == rookery_core::computer::ID {
        return Err(Error::Other("Select a remote server".into()));
    }
    let params = rookery_core::model::SubParams {
        interval_ms: Some(seconds.clamp(5, 30) * 1000),
        ..Default::default()
    };
    let (id, _) = s
        .core
        .subscriptions
        .subscribe(&host_id, "metrics", params)
        .await?;
    if !s.core.vault.lock().is_unlocked() {
        s.core.subscriptions.unsubscribe(&id).await;
        return Err(Error::VaultLocked);
    }
    Ok(id)
}

#[tauri::command]
async fn disconnect_host(s: tauri::State<'_, AppState>, host_id: String) -> Result<()> {
    for id in s.core.terminals.host_terminals(&host_id) {
        let _ = s.core.terminals.close(&id);
    }
    s.core.connections.close(&host_id).await;
    Ok(())
}

#[tauri::command]
async fn open_shell(
    s: tauri::State<'_, AppState>,
    host_id: String,
    utf8: Option<bool>,
) -> Result<String> {
    let id = s
        .core
        .terminals
        .open_with_locale(
            rookery_core::model::TermOpen {
                host_id,
                cols: 80,
                rows: 24,
                tmux_id: None,
                cwd: None,
                container: None,
                log: false,
            },
            utf8.unwrap_or(false),
        )
        .await?;
    if !s.core.vault.lock().is_unlocked() {
        let _ = s.core.terminals.close(&id);
        return Err(Error::VaultLocked);
    }
    Ok(id)
}

#[tauri::command]
async fn refresh_host(s: tauri::State<'_, AppState>, host_id: String) -> Result<()> {
    let core = &s.core;
    // Connect first so the UI can verify new fingerprints before collection.
    let _lease = core.connections.acquire(&host_id).await?;
    if !core.vault.lock().is_unlocked() {
        return Err(Error::VaultLocked);
    }
    let mut events = core.subscribe_events();
    let id = core.sync.run(SyncScope::Host { id: host_id }, false)?;
    // A queued job isn't in the running list yet. Wait for this job's completion.
    while let Ok(event) = events.recv().await {
        if let CoreEvent::SyncDone {
            job_id, summary, ..
        } = event
        {
            if job_id == id {
                return if summary.skipped == 0 {
                    Ok(())
                } else {
                    Err(Error::Other("Refresh skipped. Try again.".into()))
                };
            }
        }
    }
    Err(Error::Other(
        "Lost refresh status. Check the saved snapshot.".into(),
    ))
}

use rookery_core::model::{BackupInfo, MergeSummary, VaultStatus};
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};

struct AndroidPins(tauri::plugin::PluginHandle<tauri::Wry>);
impl rookery_core::vault::PinStore for AndroidPins {
    fn get(&self, id: &str) -> Result<Option<String>> {
        self.0
            .run_mobile_plugin("readPin", json!({"id":id}))
            .map_err(|_| Error::Keychain("Cannot read device PIN".into()))
    }
    fn set(&self, id: &str, value: &str) -> Result<()> {
        self.0
            .run_mobile_plugin("writePin", json!({"id":id,"value":value}))
            .map_err(|_| Error::Keychain("Cannot save device PIN".into()))
    }
    fn delete(&self, id: &str) -> Result<()> {
        self.0
            .run_mobile_plugin("writePin", json!({"id":id}))
            .map_err(|_| Error::Keychain("Cannot remove device PIN".into()))
    }
}

#[tauri::command]
async fn configure_pin(
    s: tauri::State<'_, AppState>,
    master: String,
    pin: Option<String>,
) -> Result<VaultStatus> {
    let mut v = s.core.vault.lock();
    if !v.is_unlocked() {
        return Err(Error::VaultLocked);
    }
    if let Some(pin) = pin {
        v.change_pin(&pin, &rookery_core::vault::PinCredential::Master(master))?;
    } else {
        v.verify_master(&master)?;
        v.clear_pin()?;
    }
    Ok(v.status())
}

static LOCK_EPOCH: AtomicU64 = AtomicU64::new(0);
#[tauri::command]
async fn biometric(
    s: tauri::State<'_, AppState>,
    device: tauri::State<'_, Device>,
    action: String,
    master: Option<String>,
) -> Result<bool> {
    let epoch = LOCK_EPOCH.load(Ordering::SeqCst);
    let (id, key) = {
        let v = s.core.vault.lock();
        let key = match action.as_str() {
            "enable" => Some(v.enroll_biometric(master.as_deref().unwrap_or_default())?),
            "disable" => {
                v.verify_master(master.as_deref().unwrap_or_default())?;
                None
            }
            "status" | "unlock" => None,
            _ => return Err(Error::Other("Invalid biometric request".into())),
        };
        (v.biometric_id()?, key)
    };
    let result:serde_json::Value=device.inner().0.run_mobile_plugin_async("biometric",json!({"id":id,"action":action,"key":key})).await.map_err(|_|Error::Other("Biometric verification unavailable or cancelled. Use the master password. If enrollment changed, enable biometrics again in Security.".into()))?;
    if action == "unlock" {
        let mut v = s.core.vault.lock();
        if epoch != LOCK_EPOCH.load(Ordering::SeqCst) {
            return Err(Error::VaultLocked);
        }
        v.unlock_biometric(&id, result.as_str().ok_or(Error::Crypto)?)?;
        let _ = s.core.events.send(CoreEvent::VaultUnlocked);
        return Ok(true);
    }
    Ok(result.as_bool().unwrap_or(false))
}

#[tauri::command]
async fn watch_operations(
    s: tauri::State<'_, AppState>,
    host_id: String,
    source: String,
    container: Option<String>,
) -> Result<String> {
    if host_id == rookery_core::computer::ID
        || !matches!(
            source.as_str(),
            "docker" | "docker.stats" | "system.journal" | "docker.logs"
        )
    {
        return Err(Error::Other("Unsupported source".into()));
    }
    let (id, _) = s
        .core
        .subscriptions
        .subscribe(
            &host_id,
            &source,
            rookery_core::model::SubParams {
                container,
                ..Default::default()
            },
        )
        .await?;
    if !s.core.vault.lock().is_unlocked() {
        s.core.subscriptions.unsubscribe(&id).await;
        return Err(Error::VaultLocked);
    }
    Ok(id)
}

#[tauri::command]
async fn container_action(
    s: tauri::State<'_, AppState>,
    host_id: String,
    container: String,
    action: rookery_core::actions::DockerAction,
    confirmed: bool,
) -> Result<()> {
    use rookery_core::actions::DockerAction::*;
    if !confirmed
        || host_id == rookery_core::computer::ID
        || !matches!(action, Start | Stop | Restart)
    {
        return Err(Error::Other(
            "Confirm a supported remote action first".into(),
        ));
    }
    commands::docker_action(s, host_id, container, action, confirmed).await
}

fn backup_path(app: &tauri::AppHandle, id: &str) -> Result<std::path::PathBuf> {
    if id.len() != 36 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(Error::Other("Invalid backup selection".into()));
    }
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| Error::Other(e.to_string()))?
        .join(format!("transfer-{id}")))
}
#[tauri::command]
fn discard_backup(app: tauri::AppHandle, id: String) -> Result<()> {
    let path = backup_path(&app, &id)?;
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

#[tauri::command]
async fn pick_backup(device: tauri::State<'_, Device>) -> Result<String> {
    device
        .inner()
        .0
        .run_mobile_plugin_async("pickBackup", ())
        .await
        .map_err(|_| Error::Other("No backup selected or file exceeds 64 MiB.".into()))
}
#[tauri::command]
async fn inspect_backup(
    s: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
    id: String,
    password: String,
) -> Result<BackupInfo> {
    commands::backup_inspect(
        s,
        backup_path(&app, &id)?.to_string_lossy().into_owned(),
        Some(password),
    )
    .await
}
#[tauri::command]
async fn merge_backup(
    s: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
    id: String,
    password: String,
    confirmed: bool,
) -> Result<MergeSummary> {
    if !confirmed {
        return Err(Error::Other("Review the backup first".into()));
    }
    let path = backup_path(&app, &id)?;
    let service = s.core.backup.clone();
    let result = tokio::task::spawn_blocking(move || {
        let summary = service.restore_phone(&path, &password)?;
        let _ = std::fs::remove_file(path);
        Ok::<_, Error>(summary)
    })
    .await
    .map_err(|e| Error::Other(e.to_string()))??;
    Ok(result)
}
#[tauri::command]
async fn export_backup(
    s: tauri::State<'_, AppState>,
    device: tauri::State<'_, Device>,
    app: tauri::AppHandle,
    password: String,
) -> Result<()> {
    if password.chars().count() < 8 {
        return Err(Error::Other(
            "Use at least 8 characters for the backup password.".into(),
        ));
    }
    let id = rookery_core::new_id();
    let path = backup_path(&app, &id)?;
    commands::backup_export(s, path.to_string_lossy().into_owned(), Some(password)).await?;
    let result = device
        .inner()
        .0
        .run_mobile_plugin_async("saveBackup", json!({"id":id}))
        .await
        .map_err(|_| Error::Other("Backup was not saved.".into()));
    let _ = std::fs::remove_file(path);
    result
}

#[tauri::command]
async fn vault_status(s: tauri::State<'_, AppState>) -> Result<VaultStatus> {
    Ok(commands::vault_status(s))
}

#[tauri::command]
async fn vault_create(s: tauri::State<'_, AppState>, master: String) -> Result<VaultStatus> {
    commands::vault_create(s, master)
}

#[tauri::command]
async fn vault_unlock_master(s: tauri::State<'_, AppState>, master: String) -> Result<VaultStatus> {
    commands::vault_unlock_master(s, master)
}

#[tauri::command]
async fn vault_unlock_pin(s: tauri::State<'_, AppState>, pin: String) -> Result<VaultStatus> {
    commands::vault_unlock_pin(s, pin)
}

fn handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool {
    tauri::generate_handler![
        configure_pin,
        vault_unlock_pin,
        biometric,
        watch_operations,
        container_action,
        discard_backup,
        pick_backup,
        inspect_backup,
        merge_backup,
        export_backup,
        vault_status,
        vault_create,
        vault_unlock_master,
        commands::vault_lock,
        commands::hosts_list,
        commands::host_login_save,
        commands::snapshots_list,
        commands::host_trust_key,
        commands::identities_list,
        commands::groups_list,
        commands::group_save,
        commands::known_hosts_list,
        commands::snippets_list,
        commands::snippet_save,
        commands::snippet_delete,
        commands::clipboard_read,
        commands::clipboard_write,
        commands::term_ready,
        commands::term_write,
        commands::term_close,
        commands::term_resize,
        commands::unsubscribe,
        device_conditions,
        install_update,
        watch_health,
        disconnect_host,
        open_shell,
        refresh_host,
    ]
}

pub fn run() {
    let dispatch = handler();
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("device")
                .setup(|app, api| {
                    app.manage(Device(
                        api.register_android_plugin("app.rookery.mobile", "DevicePlugin")?,
                    ));
                    Ok(())
                })
                .build(),
        )
        .setup(|app| {
            if let Ok(files) = std::fs::read_dir(app.path().app_cache_dir()?) {
                for entry in files.flatten() {
                    if let Some(id) = entry
                        .file_name()
                        .to_string_lossy()
                        .strip_prefix("transfer-")
                    {
                        if let Ok(path) = backup_path(app.handle(), id) {
                            let _ = std::fs::remove_file(path);
                        }
                    }
                }
            }
            let core = Core::init(app.path().app_local_data_dir()?).map_err(|e| e.to_string())?;
            core.vault.lock().use_android_pins(Box::new(AndroidPins(
                app.state::<Device>().inner().0.clone(),
            )));
            let mut events = core.subscribe_events();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use tokio::sync::broadcast::error::RecvError;
                loop {
                    let event = match events.recv().await {
                        Ok(
                            event @ (CoreEvent::DockerList { .. }
                            | CoreEvent::DockerStats { .. }
                            | CoreEvent::LogLines { .. }
                            | CoreEvent::LogEnded { .. }
                            | CoreEvent::TermData { .. }
                            | CoreEvent::TermExit { .. }
                            | CoreEvent::Metrics { .. }
                            | CoreEvent::CollectorError { .. }
                            | CoreEvent::Session { .. }),
                        ) => event,
                        Ok(_) => continue,
                        Err(RecvError::Lagged(n)) => CoreEvent::EventsLost {
                            count: n.min(u32::MAX as u64) as u32,
                        },
                        Err(RecvError::Closed) => break,
                    };
                    let _ = handle.emit("core", event);
                }
            });
            app.manage(AppState {
                core,
                attachments: Default::default(),
            });
            Ok(())
        })
        .invoke_handler(move |request| {
            if request.message.command() == "vault_lock" {
                LOCK_EPOCH.fetch_add(1, Ordering::SeqCst);
            }
            let public = matches!(
                request.message.command(),
                "vault_status"
                    | "vault_unlock_pin"
                    | "biometric"
                    | "pick_backup"
                    | "vault_create"
                    | "vault_unlock_master"
                    | "vault_lock"
            );
            if !public
                && !request
                    .message
                    .webview_ref()
                    .state::<AppState>()
                    .core
                    .vault
                    .lock()
                    .is_unlocked()
            {
                request.resolver.reject(Error::VaultLocked);
                return true;
            }
            dispatch(request)
        })
        .run(tauri::generate_context!())
        .expect("error while running Rookery on Android");
}
