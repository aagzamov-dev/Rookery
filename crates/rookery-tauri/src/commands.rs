use rookery_core::model::*;
use rookery_core::sql::detect::{EnvSource, LocalDb, SqlPrefill};
use rookery_core::sql::{SchemaTree, SqlOpened, SqlRunOpts, SqlTarget, SqlTestResult, TxAction};
use rookery_core::{new_id, CoreEvent, Error, Result};
use serde::Serialize;
use tauri::State;

use crate::AppState;

fn require_remote_change(s: &AppState, host_id: &str, confirmed: bool) -> Result<()> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    rookery_core::git::require_confirmation(&s.core.db, host_id, confirmed)
}

// ------------------------------------------------------------------ vault

#[tauri::command]
pub async fn git_status(s: State<'_, AppState>, host_id: String, folder: String) -> Result<rookery_core::git::GitStatus> {
    rookery_core::git::status(&s.core.connections, &host_id, &folder).await
}

#[tauri::command]
pub async fn git_discover(s: State<'_, AppState>, host_id: String, folder: String) -> Result<Vec<String>> {
    rookery_core::git::discover(&s.core.connections, &host_id, &folder).await
}

#[tauri::command]
pub async fn git_locate(s: State<'_, AppState>, host_id: String, file: String) -> Result<(String, String)> {
    rookery_core::git::locate(&s.core.connections, &host_id, &file).await
}

#[tauri::command]
pub async fn git_history(s: State<'_, AppState>, host_id: String, folder: String, path: String) -> Result<Vec<rookery_core::git::GitCommit>> {
    rookery_core::git::history(&s.core.connections, &host_id, &folder, &path).await
}

#[tauri::command]
pub async fn git_file_at(s: State<'_, AppState>, host_id: String, folder: String, commit: String, path: String) -> Result<rookery_core::git::GitDiff> {
    rookery_core::git::file_at(&s.core.connections, &host_id, &folder, &commit, &path).await
}

#[tauri::command]
pub async fn git_blame(s: State<'_, AppState>, host_id: String, folder: String, path: String) -> Result<Vec<rookery_core::git::BlameLine>> {
    rookery_core::git::blame(&s.core.connections, &host_id, &folder, &path).await
}

#[tauri::command]
pub async fn git_diff(s: State<'_, AppState>, host_id: String, folder: String, file: rookery_core::git::GitFile, staged: bool) -> Result<rookery_core::git::GitDiff> {
    rookery_core::git::diff(&s.core.connections, &host_id, &folder, &file, staged).await
}

#[tauri::command]
pub async fn git_action(s: State<'_, AppState>, host_id: String, folder: String, action: rookery_core::git::GitAction, confirmed: bool) -> Result<String> {
    require_remote_change(&s, &host_id, confirmed)?;
    rookery_core::git::mutate(&s.core.db, &s.core.connections, &host_id, &folder, &action, confirmed).await
}

#[tauri::command]
pub fn vault_status(s: State<'_, AppState>) -> VaultStatus {
    s.core.vault.lock().status()
}

#[tauri::command]
pub fn vault_create(s: State<'_, AppState>, master: String) -> Result<VaultStatus> {
    let mut v = s.core.vault.lock();
    v.create(&master)?;
    let _ = s.core.events.send(CoreEvent::VaultUnlocked);
    Ok(v.status())
}

#[tauri::command]
pub fn vault_unlock_master(s: State<'_, AppState>, master: String) -> Result<VaultStatus> {
    let mut v = s.core.vault.lock();
    v.unlock_master(&master)?;
    let _ = s.core.events.send(CoreEvent::VaultUnlocked);
    Ok(v.status())
}

#[tauri::command]
pub fn vault_unlock_pin(s: State<'_, AppState>, pin: String) -> Result<VaultStatus> {
    let mut v = s.core.vault.lock();
    v.unlock_pin(&pin)?;
    let _ = s.core.events.send(CoreEvent::VaultUnlocked);
    Ok(v.status())
}

#[tauri::command]
pub fn vault_set_pin(s: State<'_, AppState>, pin: String) -> Result<VaultStatus> {
    let mut v = s.core.vault.lock();
    v.set_pin(&pin)?;
    Ok(v.status())
}

#[tauri::command]
pub async fn vault_change_pin(s: State<'_, AppState>, pin: String, credential: rookery_core::vault::PinCredential) -> Result<VaultStatus> {
    let vault = s.core.vault.clone();
    let status = blocking(move || {
        let mut vault = vault.lock();
        vault.change_pin(&pin, &credential)?;
        Ok(vault.status())
    }).await?;
    let _ = s.core.events.send(CoreEvent::VaultUnlocked);
    Ok(status)
}

#[tauri::command]
pub async fn vault_lock(s: State<'_, AppState>, close_sessions: bool) -> Result<VaultStatus> {
    if close_sessions {
        s.attachments.lock().clear();
    }
    s.core.lock(close_sessions).await;
    Ok(s.core.vault.lock().status())
}

// ---------------------------------------------------------- groups, hosts

#[tauri::command]
pub fn groups_list(s: State<'_, AppState>) -> Result<Vec<Group>> {
    s.core.db.list_groups()
}

#[tauri::command]
pub fn group_save(s: State<'_, AppState>, group: Group) -> Result<Group> {
    s.core.db.save_group(group)
}

#[tauri::command]
pub fn group_delete(s: State<'_, AppState>, id: String) -> Result<()> {
    s.core.db.delete_group(&id)
}

#[tauri::command]
pub fn hosts_list(s: State<'_, AppState>) -> Result<Vec<Host>> {
    s.core.db.list_hosts()
}

#[tauri::command]
pub fn host_save(s: State<'_, AppState>, host: Host, require_group_login: Option<bool>) -> Result<Host> {
    if host.name.trim().is_empty() || host.address.trim().is_empty() {
        return Err(Error::Other("name and address are required".into()));
    }
    s.core.db.save_host_if_current(host, require_group_login.unwrap_or_default())
}

/// Save a server and its login as one credential transaction.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn host_login_save(
    s: State<'_, AppState>,
    host: Host,
    source_id: Option<String>,
    source_version: Option<i64>,
    identity: Identity,
    password: Option<String>,
    key: Option<String>,
    passphrase: Option<String>,
    sudo: Option<String>,
    copy: bool,
    allow_shared: Option<bool>,
    private_login: Option<bool>,
) -> Result<(Host, Identity)> {
    let core = s.core.clone();
    blocking(move || {
        core.save_host_login(
            host,
            source_id.as_deref(),
            source_version,
            identity,
            password.as_deref(),
            key.as_deref(),
            passphrase.as_deref(),
            sudo.as_deref(),
            copy,
            allow_shared.unwrap_or_default(),
            private_login.unwrap_or_default(),
        )
    }).await
}

#[tauri::command]
pub async fn system_keys(s: State<'_, AppState>) -> Result<Vec<String>> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    blocking(rookery_core::ssh::system_keys).await
}

#[tauri::command]
pub async fn setup_passwordless(
    s: State<'_, AppState>, host_id: String, updated_at: i64, identity_id: String, username: String,
    key_name: Option<String>, passphrase: String, password: String, confirmed: bool,
) -> Result<String> {
    require_remote_change(&s, &host_id, confirmed)?;
    s.core.connections.setup_passwordless(&host_id, updated_at, &identity_id, &username, key_name, passphrase, password).await
}

#[tauri::command]
pub async fn host_delete(s: State<'_, AppState>, id: String) -> Result<()> {
    s.core.connections.close(&id).await;
    s.core.db.delete_host(&id)
}

#[tauri::command]
pub fn host_trust_key(s: State<'_, AppState>, host_id: String, fingerprint: String) -> Result<()> {
    s.core.connections.trust_pending_key(&host_id, &fingerprint)
}

// -------------------------------------------------------------- identities

#[tauri::command]
pub fn identities_list(s: State<'_, AppState>) -> Result<Vec<Identity>> {
    let v = s.core.vault.lock();
    let mut list = s.core.db.list_identities()?;
    for i in &mut list {
        i.has_password = v.has(&i.secret_id("password"));
        i.has_key = v.has(&i.secret_id("key"));
        i.has_passphrase = v.has(&i.secret_id("passphrase"));
        i.has_sudo = v.has(&i.secret_id("sudo"));
    }
    Ok(list)
}

/// Secrets: `None` = keep as is, `Some("")` = delete, `Some(value)` = set.
#[tauri::command]
pub fn identity_save(
    s: State<'_, AppState>,
    identity: Identity,
    password: Option<String>,
    key: Option<String>,
    passphrase: Option<String>,
    sudo: Option<String>,
) -> Result<Identity> {
    s.core.save_identity(identity, password.as_deref(), key.as_deref(), passphrase.as_deref(), sudo.as_deref())
}

/// "Copy credentials": the login's saved password, only after the master password was typed
/// again (every time). `None` when the login has no saved password (key login), or when no
/// login is given (a new login not saved yet: only the master password is checked).
#[tauri::command]
pub async fn identity_reveal_password(s: State<'_, AppState>, identity_id: Option<String>, master: String) -> Result<Option<String>> {
    let core = s.core.clone();
    blocking(move || {
        let ident = identity_id.map(|id| core.db.get_identity(&id)).transpose()?;
        let v = core.vault.lock();
        v.verify_master(&master)?;
        match ident {
            Some(i) => Ok(v.get(&i.secret_id("password"))?.map(|p| p.to_string())),
            None => Ok(None),
        }
    })
    .await
}

#[tauri::command]
pub fn identity_delete(s: State<'_, AppState>, id: String) -> Result<()> {
    s.core.delete_identity(&id)
}

// ---------------------------------------------------------------- sessions

/// Called when a server tab is focused for the first time. Returns an attach id
/// the tab passes to `session_detach` when it closes.
#[tauri::command]
pub async fn session_attach(s: State<'_, AppState>, host_id: String) -> Result<String> {
    let lease = s.core.connections.acquire(&host_id).await?;
    let id = new_id();
    s.attachments.lock().insert(id.clone(), lease);
    Ok(id)
}

#[tauri::command]
pub fn session_detach(s: State<'_, AppState>, attach_id: String) {
    s.attachments.lock().remove(&attach_id); // drop → grace timer
}

/// Called once when the webview loads. A reload (dev hot-reload, crash) leaves the old
/// page's tab leases, terminals and collectors running; drop them so nothing leaks and
/// sessions close after their grace period unless the new page reopens them.
#[tauri::command]
pub async fn frontend_ready(s: State<'_, AppState>) -> Result<()> {
    s.attachments.lock().clear();
    s.core.subscriptions.stop_all().await;
    s.core.terminals.close_all().await;
    s.core.local.close_all();
    s.core.sql.close_all().await;
    Ok(())
}

#[tauri::command]
pub fn session_info(s: State<'_, AppState>, host_id: String) -> SessionInfo {
    s.core.connections.info(&host_id)
}

#[tauri::command]
pub fn sessions_all(s: State<'_, AppState>) -> Vec<SessionInfo> {
    s.core.connections.all_info()
}

#[tauri::command]
pub fn session_network_restored(s: State<'_, AppState>, host_ids: Vec<String>) {
    s.core.connections.network_restored(&host_ids);
}

// --------------------------------------------------------------- terminals

#[tauri::command]
pub async fn tmux_sessions(s: State<'_, AppState>, host_id: String, req: rookery_core::tmux::Request) -> Result<Option<Vec<TmuxSession>>> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    rookery_core::tmux::execute(&s.core.connections, &host_id, req).await
}

#[tauri::command]
pub async fn term_open(s: State<'_, AppState>, req: TermOpen) -> Result<String> {
    s.core.terminals.open(req).await
}

#[derive(Serialize)]
pub struct TerminalStatus {
    active: Vec<String>,
    retryable: Vec<String>,
}

#[tauri::command]
pub fn term_status(s: State<'_, AppState>) -> TerminalStatus {
    let (mut active, retryable) = s.core.terminals.status();
    active.extend(s.core.local.active_ids());
    TerminalStatus { active, retryable }
}

#[tauri::command]
pub fn term_ready(s: State<'_, AppState>, term_id: String) -> Result<()> {
    s.core.terminals.ready(&term_id)
}

#[tauri::command]
pub fn term_write(s: State<'_, AppState>, term_id: String, data: String) -> Result<()> {
    s.core.terminals.write(&term_id, data.into_bytes())
}

#[tauri::command]
pub fn term_resize(s: State<'_, AppState>, term_id: String, cols: u16, rows: u16) -> Result<()> {
    s.core.terminals.resize(&term_id, cols, rows)
}

#[tauri::command]
pub fn term_close(s: State<'_, AppState>, term_id: String) -> Result<()> {
    s.core.terminals.close(&term_id)
}

// ----------------------------------------------------------- subscriptions

#[derive(Serialize)]
pub struct Subscribed {
    sub_id: String,
    /// Last value for this source (metrics sample, container list…), shown before the next update.
    cached: Option<serde_json::Value>,
}

#[tauri::command]
pub async fn subscribe(
    s: State<'_, AppState>,
    host_id: String,
    source: String,
    params: Option<SubParams>,
) -> Result<Subscribed> {
    let (sub_id, cached) = s.core.subscriptions.subscribe(&host_id, &source, params.unwrap_or_default()).await?;
    Ok(Subscribed { sub_id, cached })
}

// ------------------------------------------------------------------- files

#[tauri::command]
pub async fn sftp_home(s: State<'_, AppState>, host_id: String) -> Result<String> {
    if host_id == rookery_core::computer::ID { return blocking(rookery_core::computer::home).await; }
    s.core.sftp.home(&host_id).await
}

#[tauri::command]
pub async fn sftp_list(s: State<'_, AppState>, host_id: String, path: String) -> Result<Vec<FileEntry>> {
    if host_id == rookery_core::computer::ID { return blocking(move || rookery_core::computer::list(&path)).await; }
    s.core.sftp.list(&host_id, &path).await
}

#[tauri::command]
pub async fn sftp_mkdir(s: State<'_, AppState>, host_id: String, path: String, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID { return blocking(move || rookery_core::computer::mkdir(&path)).await; }
    s.core.sftp.mkdir(&host_id, &path).await
}

#[tauri::command]
pub async fn sftp_rename(s: State<'_, AppState>, host_id: String, from: String, to: String, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID { return blocking(move || rookery_core::computer::rename(&from, &to)).await; }
    s.core.sftp.rename(&host_id, &from, &to).await
}

#[tauri::command]
pub async fn sftp_create_file(s: State<'_, AppState>, host_id: String, path: String, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID {
        if let Some(name) = std::path::Path::new(&path).file_name().and_then(|n| n.to_str()) { rookery_core::sftp::check_new_name(name)?; }
        return blocking(move || rookery_core::computer::create_file(&path)).await;
    }
    s.core.sftp.create_file(&host_id, &path).await
}

#[tauri::command]
pub async fn sftp_duplicate(s: State<'_, AppState>, host_id: String, from: String, to: String, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID {
        if let Some(name) = std::path::Path::new(&to).file_name().and_then(|n| n.to_str()) { rookery_core::sftp::check_new_name(name)?; }
        return blocking(move || rookery_core::computer::duplicate(&from, &to)).await;
    }
    s.core.sftp.duplicate(&host_id, &from, &to).await
}

#[tauri::command]
pub async fn sftp_chmod(s: State<'_, AppState>, host_id: String, path: String, mode: u32, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID { return blocking(move || rookery_core::computer::chmod(&path, mode)).await; }
    s.core.sftp.chmod(&host_id, &path, mode).await
}

#[tauri::command]
pub async fn sftp_owner(s: State<'_, AppState>, host_id: String, path: String) -> Result<(String, String)> {
    if host_id == rookery_core::computer::ID { return Err(Error::Other("Owner names are shown for servers only.".into())); }
    s.core.sftp.owner(&host_id, &path).await
}

#[tauri::command]
pub async fn sftp_archive(s: State<'_, AppState>, host_id: String, path: String, name: String, mode: String, job: String, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID { return Err(Error::Other("ZIP and extract work on servers only.".into())); }
    s.core.sftp.archive(&host_id, &path, &name, &mode, &job).await
}

#[tauri::command]
pub fn sftp_archive_cancel(s: State<'_, AppState>, job: String) {
    s.core.sftp.archive_cancel(&job);
}

#[tauri::command]
pub async fn sftp_usage(s: State<'_, AppState>, host_id: String, path: String) -> Result<rookery_core::sftp::PathUsage> {
    if host_id == rookery_core::computer::ID { return Ok(rookery_core::sftp::PathUsage { size: None, free: None }); }
    s.core.sftp.usage(&host_id, &path).await
}

#[tauri::command]
pub async fn sftp_delete(s: State<'_, AppState>, host_id: String, path: String, is_dir: bool, recursive: bool, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID { return blocking(move || rookery_core::computer::delete(&path, recursive, confirmed)).await; }
    s.core.sftp.delete(&host_id, &path, is_dir, recursive).await
}

#[derive(Serialize)]
pub struct UploadStartError {
    #[serde(flatten)]
    error: Error,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    started_ids: Vec<String>,
}

#[tauri::command]
pub async fn sftp_upload(
    s: State<'_, AppState>,
    host_id: String,
    local_paths: Vec<String>,
    remote_dir: String,
    confirmed: bool,
) -> std::result::Result<Vec<String>, UploadStartError> {
    require_remote_change(&s, &host_id, confirmed)
        .map_err(|error| UploadStartError { error, started_ids: Vec::new() })?;
    start_upload_batch(local_paths, |p| async {
        let path = std::path::PathBuf::from(p);
        if path.is_dir() {
            s.core.sftp.upload_dir(&host_id, path, &remote_dir).await
        } else {
            s.core.sftp.upload(&host_id, path, &remote_dir).await
        }
    }).await
}

async fn start_upload_batch<F: std::future::Future<Output = Result<String>>>(
    paths: Vec<String>,
    mut start: impl FnMut(String) -> F,
) -> std::result::Result<Vec<String>, UploadStartError> {
    let mut ids = Vec::new();
    for path in paths {
        match start(path).await {
            Ok(id) => ids.push(id),
            Err(error) => return Err(UploadStartError { error, started_ids: ids }),
        }
    }
    Ok(ids)
}

#[tokio::test]
async fn partial_upload_error_keeps_started_ids_and_stops_at_first_failure() {
    let paths = (1..=6).map(|n| n.to_string()).collect();
    let mut calls = 0;
    let result = start_upload_batch(paths, |path| {
        calls += 1;
        std::future::ready(if calls == 5 {
            Err(Error::Other("transfer limit".into()))
        } else {
            Ok(format!("job-{path}"))
        })
    }).await;
    let error = serde_json::to_value(result.unwrap_err()).unwrap();
    assert_eq!(calls, 5);
    assert_eq!(error["kind"], "other");
    assert_eq!(error["message"], "transfer limit");
    assert_eq!(error["started_ids"], serde_json::json!(["job-1", "job-2", "job-3", "job-4"]));
}

#[tokio::test]
async fn upload_batch_preserves_success_and_first_failure_responses() {
    let paths = vec!["a".to_string(), "b".to_string()];
    let success = start_upload_batch(paths.clone(), |path| std::future::ready(Ok(path))).await;
    assert_eq!(success.ok(), Some(paths.clone()));
    let failure = start_upload_batch(paths, |_| std::future::ready(Err(Error::VaultLocked))).await;
    assert_eq!(serde_json::to_value(failure.unwrap_err()).unwrap(), serde_json::to_value(Error::VaultLocked).unwrap());
}

#[tauri::command]
pub async fn sftp_download(s: State<'_, AppState>, host_id: String, remote: String, local: String) -> Result<String> {
    s.core.sftp.download(&host_id, &remote, local.into()).await
}

#[tauri::command]
pub async fn sftp_close(s: State<'_, AppState>, host_id: String) -> Result<()> {
    s.core.sftp.close(&host_id).await;
    Ok(())
}

#[tauri::command]
pub fn transfer_cancel(s: State<'_, AppState>, id: String) {
    s.core.sftp.cancel(&id);
}

/// Returns the local copy's path; the webview opens it with the OS default app.
#[tauri::command]
pub async fn edit_open(s: State<'_, AppState>, host_id: String, remote: String) -> Result<String> {
    Ok(s.core.sftp.edit_open(&host_id, &remote).await?.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn edit_upload(s: State<'_, AppState>, host_id: String, remote: String, force: bool, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    s.core.sftp.edit_upload(&host_id, &remote, force, confirmed).await
}

#[tauri::command]
pub fn edit_stop(s: State<'_, AppState>, host_id: String, remote: String) {
    s.core.sftp.edit_stop(&host_id, &remote);
}

// ------------------------------------------------------- docker, services

#[tauri::command]
pub async fn docker_action(
    s: State<'_, AppState>,
    host_id: String,
    container: String,
    action: rookery_core::actions::DockerAction,
    confirmed: bool,
) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID && matches!(action, rookery_core::actions::DockerAction::Remove | rookery_core::actions::DockerAction::Kill) && !confirmed { return Err(Error::Other("Confirm this destructive local Docker action first.".into())); }
    rookery_core::actions::docker_action(&s.core.connections, &s.core.sudo, &host_id, &container, action).await
}

/// Auto sudo for this server (Docker as `sudo docker`, terminal `[sudo]` prompts filled).
#[tauri::command]
pub fn sudo_state(s: State<'_, AppState>, host_id: String) -> rookery_core::sudo::SudoState {
    s.core.sudo.state(&host_id)
}

/// Keep a typed password for this app session or save it to the specified login.
/// Restarts the server's running Docker collectors so they switch right away.
#[tauri::command]
pub async fn sudo_set(s: State<'_, AppState>, host_id: String, enabled: bool, password: Option<String>, save_to_identity_id: Option<String>) -> Result<rookery_core::sudo::SudoState> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    let state = s.core.sudo.set(&host_id, enabled, password, save_to_identity_id.as_deref())?;
    s.core.subscriptions.restart_docker(&host_id).await;
    Ok(state)
}

/// Download logs: chosen containers and period → one zip (progress: `log_export` events).
#[tauri::command]
pub async fn docker_logs_export(s: State<'_, AppState>, req: rookery_core::logexport::LogExportRequest) -> Result<String> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    s.core.log_exports.start(req)
}

#[tauri::command]
pub fn docker_logs_export_cancel(s: State<'_, AppState>, job_id: String) {
    s.core.log_exports.cancel(&job_id);
}

/// Images of this server (or this computer) with the containers using each.
#[tauri::command]
pub async fn docker_images(s: State<'_, AppState>, host_id: String) -> Result<Vec<rookery_core::images::DockerImage>> {
    rookery_core::images::list(&s.core.connections, &s.core.sudo, &host_id).await
}

/// `docker rmi` per reference (never `-f`). Local deletes need `confirmed` from the UI dialog.
#[tauri::command]
pub async fn docker_images_remove(s: State<'_, AppState>, host_id: String, refs: Vec<String>, confirmed: bool) -> Result<rookery_core::images::ImageRemoveResult> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID && !confirmed { return Err(Error::Other("Confirm this destructive local Docker action first.".into())); }
    rookery_core::images::remove(&s.core.connections, &s.core.sudo, &host_id, &refs).await
}

/// `docker image prune` (`all` = `-a`: every image no container uses).
#[tauri::command]
pub async fn docker_images_prune(s: State<'_, AppState>, host_id: String, all: bool, confirmed: bool) -> Result<rookery_core::images::ImagePruneResult> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID && !confirmed { return Err(Error::Other("Confirm this destructive local Docker action first.".into())); }
    rookery_core::images::prune(&s.core.connections, &s.core.sudo, &host_id, all).await
}

/// Download images: one `docker save` → .tar / .tar.gz (progress: `image_export` events).
#[tauri::command]
pub async fn docker_images_export(s: State<'_, AppState>, req: rookery_core::imageexport::ImageExportRequest) -> Result<String> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    s.core.image_exports.start(req)
}

#[tauri::command]
pub fn docker_images_export_cancel(s: State<'_, AppState>, job_id: String) {
    s.core.image_exports.cancel(&job_id);
}

/// Read an image file on this computer (is it a `docker save` archive, which names, how big).
#[tauri::command]
pub async fn docker_image_archive_inspect(s: State<'_, AppState>, host_id: String, path: String) -> Result<rookery_core::imageimport::ImageImportPreview> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    let preview = s.core.image_imports.inspect(&host_id, &path).await?;
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    Ok(preview)
}

/// Free space and the tag inventory the confirmation is based on.
#[tauri::command]
pub async fn docker_image_import_check(s: State<'_, AppState>, host_id: String, preview_id: String) -> Result<rookery_core::imageimport::ImageImportPreflight> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    s.core.image_imports.preflight(&host_id, &preview_id).await
}

/// Import images: upload (servers), `docker load -i`, clean up (progress: `image_import` events).
/// Always needs the dialog's `confirmed`: it can take a name from an existing image.
#[tauri::command]
pub async fn docker_images_import(s: State<'_, AppState>, req: rookery_core::imageimport::ImageImportRequest, confirmed: bool) -> Result<String> {
    require_remote_change(&s, &req.host_id, confirmed)?;
    if !confirmed { return Err(Error::Other("Confirm this Docker image import first.".into())); }
    s.core.image_imports.start(req)
}

#[tauri::command]
pub fn docker_images_import_cancel(s: State<'_, AppState>, job_id: String) {
    s.core.image_imports.cancel(&job_id);
}

#[tauri::command]
pub fn docker_images_import_status(s: State<'_, AppState>, ids: Vec<String>) -> Result<Vec<rookery_core::imageimport::ImageImportJob>> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    Ok(s.core.image_imports.status(&ids))
}

#[tauri::command]
pub async fn services_list(s: State<'_, AppState>, host_id: String) -> Result<Vec<Service>> {
    rookery_core::actions::services_list(&s.core.connections, &host_id).await
}

#[tauri::command]
pub async fn shell_integration_install(s: State<'_, AppState>, host_id: String, confirmed: bool) -> Result<u32> {
    require_remote_change(&s, &host_id, confirmed)?;
    rookery_core::actions::install_shell_integration(&s.core.connections, &host_id).await
}

#[tauri::command]
pub async fn log_history(s: State<'_, AppState>, host_id: String, source: String, target: String, since: String, until: String) -> Result<Vec<String>> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    rookery_core::subscriptions::log_history(&s.core.connections, &s.core.sudo, &host_id, &source, &target, &since, &until).await
}

#[tauri::command]
pub async fn unsubscribe(s: State<'_, AppState>, sub_id: String) -> Result<()> {
    s.core.subscriptions.unsubscribe(&sub_id).await;
    Ok(())
}

#[tauri::command]
pub fn refresh_effective(s: State<'_, AppState>, host_id: String) -> Result<EffectiveRefresh> {
    let host = s.core.db.get_host(&host_id)?;
    s.core.db.effective_refresh(&host)
}

// ----------------------------------------------------------- dashboard sync

#[tauri::command]
pub fn snapshots_list(s: State<'_, AppState>) -> Result<Vec<Snapshot>> {
    s.core.db.list_snapshots()
}

#[tauri::command]
pub fn sync_status(s: State<'_, AppState>) -> Result<SyncStatus> {
    s.core.sync.status()
}

/// Async so the engine can spawn onto the runtime.
#[tauri::command]
pub async fn sync_run(s: State<'_, AppState>, scope: SyncScope) -> Result<String> {
    s.core.sync.run(scope, false)
}

#[tauri::command]
pub fn sync_cancel(s: State<'_, AppState>, job_id: String) {
    s.core.sync.cancel(&job_id);
}

#[tauri::command]
pub async fn sync_settings_set(s: State<'_, AppState>, settings: SyncSettings) -> Result<SyncSettings> {
    s.core.sync.set_settings(settings)
}

#[tauri::command]
pub fn refresh_global_set(s: State<'_, AppState>, setting: RefreshSetting) -> Result<RefreshSetting> {
    let mut setting = setting;
    if setting.mode == RefreshMode::Inherit {
        setting.mode = RefreshMode::Auto;
    }
    s.core.db.set_setting("refresh.global", &setting)?;
    s.core.db.global_refresh()
}

/// Auto-sync switch for groups (`"ungrouped"` = hosts without a group).
#[tauri::command]
pub fn sync_set_auto(s: State<'_, AppState>, group_ids: Vec<String>, on: bool) -> Result<()> {
    s.core.db.set_auto_sync(&group_ids, on)
}

#[tauri::command]
pub fn sync_window_visible(s: State<'_, AppState>, visible: bool, host_id: Option<String>) {
    s.core.sync.set_visible(visible, host_id);
}

// --------------------------------------------------------- backup & device sync

/// Run blocking work (Argon2id, file IO) off the async workers.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| Error::Other(e.to_string()))?
}

#[tauri::command]
pub fn backup_recovery_dir(s: State<'_, AppState>) -> Result<String> {
    let path = s.core.data_dir.join("merge-recovery");
    if !path.is_dir() {
        return Err(Error::Other("There are no local recovery copies yet.".into()));
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn backup_status(s: State<'_, AppState>) -> Result<BackupStatus> {
    s.core.backup.status()
}

#[tauri::command]
pub fn backup_set_config(s: State<'_, AppState>, folder: Option<String>, auto: bool, device_name: String) -> Result<BackupStatus> {
    s.core.backup.set_config(folder, auto, device_name)
}

/// The secret goes straight into the vault; it never comes back to the webview.
#[tauri::command]
pub async fn backup_set_password(s: State<'_, AppState>, password: String) -> Result<()> {
    let b = s.core.backup.clone();
    blocking(move || b.set_password(&password)).await
}

#[tauri::command]
pub async fn backup_resolve_conflict(s: State<'_, AppState>, token: String, use_incoming: bool) -> Result<BackupStatus> {
    let b = s.core.backup.clone();
    blocking(move || b.resolve_conflict(&token, use_incoming)).await
}

#[tauri::command]
pub async fn drive_connect(app: tauri::AppHandle, s: State<'_, AppState>) -> Result<BackupStatus> {
    use tauri_plugin_opener::OpenerExt;
    s.core.backup.drive_connect(move |url| {
        app.opener().open_url(url, None::<&str>).map_err(|_| Error::Other("Could not open your browser.".into()))
    }).await
}

#[tauri::command]
pub async fn drive_disconnect(s: State<'_, AppState>) -> Result<BackupStatus> {
    let b = s.core.backup.clone();
    blocking(move || b.drive_disconnect()).await
}

#[tauri::command]
pub fn drive_auto(s: State<'_, AppState>, enabled: bool) -> Result<BackupStatus> {
    s.core.backup.drive_auto(enabled)
}

#[tauri::command]
pub async fn drive_sync(s: State<'_, AppState>) -> Result<BackupStatus> {
    s.core.backup.drive_sync(false).await
}

#[tauri::command]
pub async fn backup_sync_now(s: State<'_, AppState>) -> Result<BackupStatus> {
    s.core.backup.sync_now(true).await
}

/// `password` None = the saved sync password.
#[tauri::command]
pub async fn backup_export(s: State<'_, AppState>, path: String, password: Option<String>) -> Result<()> {
    let b = s.core.backup.clone();
    blocking(move || b.export_file(std::path::Path::new(&path), password.as_deref())).await
}

#[tauri::command]
pub async fn backup_inspect(s: State<'_, AppState>, path: String, password: Option<String>) -> Result<BackupInfo> {
    let b = s.core.backup.clone();
    blocking(move || b.inspect_file(std::path::Path::new(&path), password.as_deref())).await
}

#[tauri::command]
pub async fn backup_import(s: State<'_, AppState>, path: String, password: Option<String>, mode: ImportMode) -> Result<MergeSummary> {
    let b = s.core.backup.clone();
    blocking(move || b.import_file(std::path::Path::new(&path), password.as_deref(), mode)).await
}

/// Put a file on the clipboard (paste it into Telegram, Explorer, mail…).
#[tauri::command]
pub async fn file_copy_to_clipboard(path: String) -> Result<()> {
    if !std::path::Path::new(&path).is_file() {
        return Err(Error::NotFound(path));
    }
    blocking(move || {
        #[cfg(windows)]
        let out = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let lit = path.replace('\'', "''");
            std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &format!("Set-Clipboard -LiteralPath '{lit}'")])
                .creation_flags(CREATE_NO_WINDOW)
                .output()?
        };
        #[cfg(target_os = "macos")]
        let out = {
            let lit = path.replace('\\', "\\\\").replace('"', "\\\"");
            std::process::Command::new("osascript")
                .args(["-e", &format!("set the clipboard to (POSIX file \"{lit}\")")])
                .output()?
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let out: std::process::Output = return Err(Error::Other("copying files is not supported here; use Show in folder".into()));
        if out.status.success() {
            Ok(())
        } else {
            Err(Error::Other(String::from_utf8_lossy(&out.stderr).trim().to_string()))
        }
    })
    .await
}

// --------------------------------------------------------------- importers

/// Read servers from `ssh_config` (path or ~/.ssh/config), `mobaxterm` (a .mxtsessions /
/// MobaXterm.ini file) or `putty` (Windows registry). Nothing is saved yet.
#[tauri::command]
pub async fn import_preview(
    s: State<'_, AppState>,
    source: String,
    path: Option<String>,
) -> Result<Vec<rookery_core::importers::ImportedHost>> {
    use rookery_core::importers as imp;
    let db = s.core.db.clone();
    blocking(move || {
        let mut list = match source.as_str() {
            "ssh_config" => {
                let p = path
                    .map(std::path::PathBuf::from)
                    .or_else(|| dirs_home().map(|h| h.join(".ssh").join("config")))
                    .ok_or_else(|| Error::Other("no home folder".into()))?;
                let text = std::fs::read_to_string(&p).map_err(|_| Error::NotFound(format!("{} not found", p.display())))?;
                imp::parse_ssh_config(&text)
            }
            "mobaxterm" => {
                let p = path.ok_or_else(|| Error::Other("choose the MobaXterm sessions file".into()))?;
                let bytes = std::fs::read(&p)?;
                imp::parse_mobaxterm(&String::from_utf8_lossy(&bytes))
            }
            "putty" => imp::read_putty()?,
            other => return Err(Error::Other(format!("unknown import source {other}"))),
        };
        imp::mark_existing(&db, &mut list)?;
        Ok(list)
    })
    .await
}

fn dirs_home() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(std::path::PathBuf::from)
}

#[tauri::command]
pub fn import_apply(s: State<'_, AppState>, hosts: Vec<rookery_core::importers::ImportedHost>, group: Option<String>) -> Result<u32> {
    rookery_core::importers::apply(&s.core.db, &hosts, group.as_deref())
}

// ------------------------------------------------------------ session logs

#[tauri::command]
pub fn logs_dir(s: State<'_, AppState>) -> String {
    s.core.data_dir.join("logs").to_string_lossy().into_owned()
}

/// Delete session logs older than `days` (0 = keep all). Returns how many were removed.
#[tauri::command]
pub async fn logs_cleanup(s: State<'_, AppState>, days: u32) -> Result<u32> {
    let dir = s.core.data_dir.join("logs");
    blocking(move || Ok(rookery_core::sessionlog::cleanup(&dir, days))).await
}

// --------------------------------------------------------- global hotkey

/// Our chord ("Ctrl+Alt+T", "Ctrl+`", "Meta+Shift+Space") → a system-wide shortcut.
#[cfg(desktop)]
fn to_shortcut(chord: &str) -> Result<tauri_plugin_global_shortcut::Shortcut> {
    use std::str::FromStr;
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
    let parts: Vec<&str> = chord.split('+').collect();
    let (key, mods) = parts.split_last().ok_or_else(|| Error::Other("empty shortcut".into()))?;
    let mut m = Modifiers::empty();
    for p in mods {
        m |= match *p {
            "Ctrl" => Modifiers::CONTROL,
            "Alt" => Modifiers::ALT,
            "Shift" => Modifiers::SHIFT,
            "Meta" => Modifiers::SUPER,
            other => return Err(Error::Other(format!("unknown modifier {other}"))),
        };
    }
    if m.is_empty() && !key.starts_with('F') {
        return Err(Error::Other("a system-wide shortcut needs Ctrl, Alt, Shift or ⌘".into()));
    }
    let name = match *key {
        k if k.len() == 1 && k.chars().all(|c| c.is_ascii_alphabetic()) => format!("Key{k}"),
        k if k.len() == 1 && k.chars().all(|c| c.is_ascii_digit()) => format!("Digit{k}"),
        "`" => "Backquote".into(),
        "-" => "Minus".into(),
        "=" => "Equal".into(),
        "," => "Comma".into(),
        "." => "Period".into(),
        "/" => "Slash".into(),
        "\\" => "Backslash".into(),
        "[" => "BracketLeft".into(),
        "]" => "BracketRight".into(),
        ";" => "Semicolon".into(),
        "'" => "Quote".into(),
        "Up" => "ArrowUp".into(),
        "Down" => "ArrowDown".into(),
        "Left" => "ArrowLeft".into(),
        "Right" => "ArrowRight".into(),
        other => other.to_string(),
    };
    let code = Code::from_str(&name).map_err(|_| Error::Other(format!("{key} cannot be a system-wide shortcut")))?;
    Ok(Shortcut::new(Some(m), code))
}

/// Quake-style hotkey: press anywhere to bring Rookery to the front, press again to minimise it.
/// `chord` None = off. Replaces the previous hotkey.
#[tauri::command]
pub fn global_hotkey_set(app: tauri::AppHandle, chord: Option<String>) -> Result<()> {
    #[cfg(desktop)]
    {
        use tauri::{Emitter, Manager};
        use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
        let gs = app.global_shortcut();
        gs.unregister_all().map_err(|e| Error::Other(e.to_string()))?;
        let Some(chord) = chord.filter(|c| !c.trim().is_empty()) else { return Ok(()) };
        let shortcut = to_shortcut(&chord)?;
        gs.on_shortcut(shortcut, |app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            let Some(w) = app.get_webview_window("main") else { return };
            let front = w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false);
            if front {
                let _ = w.minimize();
            } else {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
                let _ = app.emit("rookery://hotkey", ());
            }
        })
        .map_err(|e| Error::Other(format!("{chord} is taken by another app or Windows ({e})")))?;
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, chord);
        Err(Error::Other("not available on this platform".into()))
    }
}

// ---------------------------------------------------------------- snippets

#[tauri::command]
pub fn snippets_list(s: State<'_, AppState>) -> Result<Vec<Snippet>> {
    s.core.db.list_snippets()
}

#[tauri::command]
pub fn snippet_save(s: State<'_, AppState>, snippet: Snippet) -> Result<Snippet> {
    s.core.db.save_snippet(snippet)
}

#[tauri::command]
pub fn snippet_delete(s: State<'_, AppState>, id: String) -> Result<()> {
    s.core.db.delete_snippet(&id)
}

// ------------------------------------------------------------ SQL connections

#[tauri::command]
pub fn sql_conns_list(s: State<'_, AppState>) -> Result<Vec<DbConnection>> {
    let v = s.core.vault.lock();
    let mut list = s.core.db.list_db_connections()?;
    for c in &mut list {
        c.has_password = v.has(&c.secret_id());
    }
    Ok(list)
}

/// `password_ref` (from `sql_env_import`): use the password read from a `.env` instead.
fn env_password(s: &AppState, password: Option<String>, password_ref: Option<String>) -> Result<Option<String>> {
    match password_ref.filter(|r| !r.is_empty()) {
        Some(r) => Ok(Some(s.core.sql.stashed_password(&r)?.to_string())),
        None => Ok(password),
    }
}

/// Password: `None` = keep as is, `Some("")` = delete, `Some(value)` = set. It is never returned.
#[tauri::command]
pub fn sql_conn_save(s: State<'_, AppState>, conn: DbConnection, password: Option<String>, password_ref: Option<String>) -> Result<DbConnection> {
    let password = env_password(&s, password, password_ref)?;
    s.core.save_db_connection(conn, password.as_deref())
}

#[tauri::command]
pub fn sql_conn_delete(s: State<'_, AppState>, id: String) -> Result<()> {
    s.core.delete_db_connection(&id)
}

/// "Test connection": connect once and close. `password` None = the saved one.
#[tauri::command]
pub async fn sql_test(s: State<'_, AppState>, conn: DbConnection, password: Option<String>, password_ref: Option<String>) -> Result<SqlTestResult> {
    let password = env_password(&s, password, password_ref)?;
    s.core.sql.test(&conn, password).await
}

#[tauri::command]
pub async fn sql_open(s: State<'_, AppState>, target: SqlTarget) -> Result<SqlOpened> {
    s.core.sql.open(target).await
}

#[tauri::command]
pub async fn sql_reconnect(state: tauri::State<'_, AppState>, session_id: String) -> Result<()> {
    state.core.sql.reconnect(&session_id).await
}

#[tauri::command]
pub async fn sql_close(s: State<'_, AppState>, session_id: String) -> Result<()> {
    s.core.sql.close(&session_id).await;
    Ok(())
}

#[tauri::command]
pub async fn sql_schema(s: State<'_, AppState>, session_id: String, system: bool) -> Result<SchemaTree> {
    s.core.sql.schema(&session_id, system).await
}

/// Table browser: Structure tab.
#[tauri::command]
pub async fn sql_table_detail(s: State<'_, AppState>, session_id: String, schema: String, table: String) -> Result<rookery_core::sql::table::TableDetail> {
    s.core.sql.table_detail(&session_id, &schema, &table).await
}

/// Table browser: one page of rows (filters / sort / search become SQL in Rust, safely quoted).
#[tauri::command]
pub async fn sql_table_rows(s: State<'_, AppState>, session_id: String, query: rookery_core::sql::table::TableQuery) -> Result<rookery_core::sql::table::TableRowsStarted> {
    s.core.sql.table_rows(&session_id, query).await
}

/// Table browser: exact row count with the same filters.
#[tauri::command]
pub async fn sql_table_count(s: State<'_, AppState>, session_id: String, query: rookery_core::sql::table::TableQuery) -> Result<u64> {
    s.core.sql.table_count(&session_id, query).await
}

#[tauri::command]
pub async fn sql_table_update_cell(s: State<'_, AppState>, session_id: String, update: rookery_core::sql::table::TableCellUpdate) -> Result<()> {
    s.core.sql.table_update_cell(&session_id, update).await
}

#[tauri::command]
pub async fn sql_use(s: State<'_, AppState>, session_id: String, database: String) -> Result<()> {
    s.core.sql.use_database(&session_id, database).await
}

/// Returns a query id at once; rows arrive as `sql_result` events.
#[tauri::command]
pub async fn sql_run(s: State<'_, AppState>, session_id: String, sql: String, opts: Option<SqlRunOpts>) -> Result<String> {
    s.core.sql.run(&session_id, sql, opts.unwrap_or_default())
}

#[tauri::command]
pub async fn sql_cancel(s: State<'_, AppState>, query_id: String) -> Result<()> {
    s.core.sql.cancel(&query_id).await;
    Ok(())
}

#[tauri::command]
pub async fn sql_tx(s: State<'_, AppState>, session_id: String, action: TxAction) -> Result<()> {
    s.core.sql.tx(&session_id, action).await
}

/// Docker → "Open in SQL": one `docker inspect` on the server → prefill (never a password).
#[tauri::command]
pub async fn sql_docker_inspect(s: State<'_, AppState>, host_id: String, container: String) -> Result<SqlPrefill> {
    rookery_core::sql::detect::docker_inspect(&s.core.connections, &s.core.sudo, &host_id, &container).await
}

/// "Find databases on this PC": TCP probe of 127.0.0.1 + local `docker ps`.
#[tauri::command]
pub async fn sql_detect_local() -> Result<Vec<LocalDb>> {
    Ok(rookery_core::sql::detect::detect_local().await)
}

/// Laravel `.env` → prefill. `DB_PASSWORD` stays in Rust; the UI gets `password_ref` to use it.
#[tauri::command]
pub async fn sql_env_import(s: State<'_, AppState>, source: EnvSource) -> Result<SqlPrefill> {
    let env = rookery_core::sql::detect::read_env(&s.core.sftp, &source).await?;
    let mut prefill = env.prefill;
    prefill.password_ref = env.password.map(|p| s.core.sql.stash_password(p));
    Ok(prefill)
}

/// Query history of one connection, newest first (local only; text, never results).
#[tauri::command]
pub async fn sql_history(s: State<'_, AppState>, conn_key: String, limit: Option<u32>) -> Result<Vec<SqlHistoryEntry>> {
    let db = s.core.db.clone();
    blocking(move || db.list_sql_history(&conn_key, limit.unwrap_or(200))).await
}

#[tauri::command]
pub async fn sql_history_clear(s: State<'_, AppState>, conn_key: String) -> Result<()> {
    let db = s.core.db.clone();
    blocking(move || db.clear_sql_history(&conn_key)).await
}

/// "Allow changes for N minutes" on a read-only (PROD) connection; 0 = read-only again now.
#[tauri::command]
pub async fn sql_allow_writes(s: State<'_, AppState>, session_id: String, minutes: u32) -> Result<()> {
    s.core.sql.allow_writes(&session_id, minutes).await
}

#[tauri::command]
pub async fn sql_set_edit_mode(s: State<'_, AppState>, session_id: String, enabled: bool) -> Result<()> {
    s.core.sql.set_edit_mode(&session_id, enabled).await
}

// ------------------------------------------------------------- UI settings

/// Only `ui.*` keys are writable from the webview (keybindings, terminal prefs…).
fn ui_key(key: &str) -> Result<()> {
    if key.starts_with("ui.") && key.len() < 64 {
        Ok(())
    } else {
        Err(Error::Other(format!("setting '{key}' is not a UI setting")))
    }
}

#[tauri::command]
pub fn setting_get(s: State<'_, AppState>, key: String) -> Result<Option<serde_json::Value>> {
    ui_key(&key)?;
    s.core.db.get_setting(&key)
}

#[tauri::command]
pub fn setting_set(s: State<'_, AppState>, key: String, value: serde_json::Value) -> Result<()> {
    ui_key(&key)?;
    s.core.db.set_setting(&key, &value)
}

// ------------------------------------------------------------ known hosts

#[tauri::command]
pub fn known_hosts_list(s: State<'_, AppState>) -> Result<Vec<KnownHost>> {
    s.core.db.list_known_hosts()
}

#[tauri::command]
pub fn known_host_forget(s: State<'_, AppState>, host_id: String) -> Result<()> {
    s.core.db.forget_host_key(&host_id)
}

// --------------------------------------------------------- local terminals

#[tauri::command]
pub fn local_shells() -> Vec<LocalShell> {
    rookery_core::local::available_shells()
}

#[tauri::command]
pub fn local_term_open(s: State<'_, AppState>, shell_id: String, cols: u16, rows: u16, cwd: Option<String>, container: Option<String>) -> Result<String> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    s.core.local.open_at(&shell_id, cols, rows, cwd.as_deref(), container.as_deref())
}

#[tauri::command]
pub fn local_term_write(s: State<'_, AppState>, term_id: String, data: String) -> Result<()> {
    s.core.local.write(&term_id, data.as_bytes())
}

#[tauri::command]
pub fn local_term_resize(s: State<'_, AppState>, term_id: String, cols: u16, rows: u16) -> Result<()> {
    s.core.local.resize(&term_id, cols, rows)
}

#[tauri::command]
pub fn local_term_close(s: State<'_, AppState>, term_id: String) {
    s.core.local.close(&term_id);
}

// -------------------------------------------------------------- processes

#[tauri::command]
pub async fn processes_list(s: State<'_, AppState>, host_id: String) -> Result<Vec<Process>> {
    rookery_core::actions::processes_list(&s.core.connections, &host_id).await
}

#[tauri::command]
pub async fn process_kill(s: State<'_, AppState>, host_id: String, pid: u32, force: bool, confirmed: bool) -> Result<()> {
    require_remote_change(&s, &host_id, confirmed)?;
    rookery_core::actions::process_kill(&s.core.connections, &host_id, pid, force).await
}

// -------------------------------------------------------------- sudo fill

/// Types the saved sudo password into a terminal. The secret goes vault → SSH channel
/// and never passes through the webview.
#[tauri::command]
pub fn term_sudo_fill(s: State<'_, AppState>, term_id: String) -> Result<()> {
    let host_id = s.core.terminals.host_of(&term_id).ok_or_else(|| Error::NotFound("terminal".into()))?;
    let secret = s
        .core
        .sudo
        .password(&host_id)?
        .ok_or_else(|| Error::SecretRequired("no sudo password saved for this login — add it in the host editor".into()))?;
    let mut bytes = secret.as_bytes().to_vec();
    bytes.push(b'\r');
    s.core.terminals.write(&term_id, bytes)
}

/// A `[sudo]` prompt appeared: fill it by itself when auto sudo is on for this server, at most
/// once per prompt burst (a prompt right after a fill means the password was wrong). `false` =
/// not filled; the terminal offers the button instead.
#[tauri::command]
pub fn term_sudo_auto(s: State<'_, AppState>, term_id: String) -> bool {
    let Some(host_id) = s.core.terminals.host_of(&term_id) else { return false };
    if !s.core.sudo.term_auto_allowed(&term_id, &host_id) {
        return false;
    }
    let Ok(Some(secret)) = s.core.sudo.password(&host_id) else { return false };
    let mut bytes = secret.as_bytes().to_vec();
    bytes.push(b'\r');
    s.core.terminals.write(&term_id, bytes).is_ok()
}

// ------------------------------------------------------- import / export

const FILE_MAX: u64 = 5 * 1024 * 1024;

/// Read a text file the user picked in a dialog (snippet / keymap / theme import).
#[tauri::command]
pub fn file_read_text(path: String) -> Result<String> {
    let meta = std::fs::metadata(&path)?;
    if meta.len() > FILE_MAX {
        return Err(Error::Other("file is larger than 5 MB".into()));
    }
    Ok(std::fs::read_to_string(&path)?)
}

/// Write a text file the user picked in a save dialog (exports).
#[tauri::command]
pub fn file_write_text(path: String, content: String) -> Result<()> {
    if content.len() as u64 > FILE_MAX {
        return Err(Error::Other("export is larger than 5 MB".into()));
    }
    Ok(std::fs::write(&path, content)?)
}

// --------------------------------------------------------------- clipboard

/// Clipboard through the Rust side of the plugin (no webview permission layer involved).
#[tauri::command]
pub fn clipboard_write(app: tauri::AppHandle, text: String) -> Result<()> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().write_text(text).map_err(|e| Error::Other(format!("clipboard: {e}")))
}

#[tauri::command]
pub fn clipboard_read(app: tauri::AppHandle) -> Result<String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().read_text().map_err(|e| Error::Other(format!("clipboard: {e}")))
}

/// Dev aid: what is running right now (host, source, refcount).
#[tauri::command]
pub async fn debug_active_subscriptions(s: State<'_, AppState>) -> Result<Vec<(String, String, u32)>> {
    Ok(s.core.subscriptions.active().await)
}

// ------------------------------------------------------------------ editor (docs/08-EDITOR.md)

use rookery_core::editor::{EditorBackup, EditorFile, Eol, FileStamp, FileVersion, SaveMode, SaveOutcome};

#[tauri::command]
pub async fn editor_open(s: State<'_, AppState>, host_id: String, path: String) -> Result<EditorFile> {
    if host_id == rookery_core::computer::ID { let editor=s.core.editor.clone(); return blocking(move || editor.local_open(&path)).await; }
    s.core.editor.open(&host_id, &path).await
}

/// Open a file the login cannot read, using the available sudo credential.
#[tauri::command]
pub async fn editor_open_sudo(s: State<'_, AppState>, host_id: String, path: String) -> Result<EditorFile> {
    if host_id == rookery_core::computer::ID { return Err(Error::Other("Opening with sudo works on servers only.".into())); }
    s.core.editor.open_sudo(&host_id, &path).await
}

/// The cheap "did it change on the server?" check (size and time only).
#[tauri::command]
pub async fn editor_stat(s: State<'_, AppState>, host_id: String, path: String) -> Result<FileStamp> {
    if host_id == rookery_core::computer::ID { let editor=s.core.editor.clone(); return blocking(move || editor.local_stat(&path)).await; }
    s.core.editor.stat(&host_id, &path).await
}

/// Writes only if the file is still `base` (or `mode` = overwrite, from the merge view).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn editor_save(
    s: State<'_, AppState>,
    host_id: String,
    path: String,
    content: String,
    eol: Eol,
    bom: bool,
    base: FileVersion,
    mode: SaveMode,
    confirmed: bool,
) -> Result<SaveOutcome> {
    require_remote_change(&s, &host_id, confirmed)?;
    if host_id == rookery_core::computer::ID { let editor=s.core.editor.clone(); return blocking(move || editor.local_save(&path, &content, eol, bom, &base, mode, confirmed)).await; }
    s.core.editor.save(&host_id, &path, &content, eol, bom, &base, mode, confirmed).await
}

#[tauri::command]
pub fn editor_backups(s: State<'_, AppState>, host_id: String, path: String) -> Result<Vec<EditorBackup>> {
    s.core.editor.backups(&host_id, &path)
}

#[tauri::command]
pub fn editor_backup_read(s: State<'_, AppState>, host_id: String, path: String, id: String) -> Result<String> {
    s.core.editor.backup_read(&host_id, &path, &id)
}

#[tauri::command]
pub fn sql_active_queries(s: State<'_, AppState>) -> Vec<String> {
    s.core.sql.active_queries()
}

#[tauri::command]
pub fn transfer_status(s: State<'_, AppState>) -> Vec<Transfer> {
    s.core.sftp.transfer_status()
}

#[tauri::command]
pub fn sql_session_states(s: State<'_, AppState>) -> Vec<CoreEvent> {
    s.core.sql.session_states()
}

#[tauri::command]
pub async fn database_file_info(s: State<'_, AppState>, session_id: String, include_tables: bool) -> Result<rookery_core::sql::backup::DatabaseFileInfo> {
    s.core.database_files.info(&session_id, include_tables).await
}
#[tauri::command]
pub async fn database_backups(s: State<'_, AppState>, session_id: String) -> Result<Vec<rookery_core::sql::backup::DatabaseBackup>> {
    s.core.database_files.list(&session_id).await
}
#[tauri::command]
pub async fn database_file_start(s: State<'_, AppState>, session_id: String, operation: rookery_core::sql::backup::DatabaseOperation, confirmed: bool) -> Result<String> {
    s.core.database_files.start(session_id, operation, confirmed).await
}
#[tauri::command]
pub fn database_file_status(s: State<'_, AppState>) -> Vec<rookery_core::sql::backup::DatabaseJob> { s.core.database_files.status() }
#[tauri::command]
pub fn database_file_cancel(s: State<'_, AppState>, job_id: String) { s.core.database_files.cancel(&job_id); }

// ------------------------------------------------------------------ search

#[tauri::command]
pub async fn search_run(s: State<'_, AppState>, request: rookery_core::search::SearchRequest) -> Result<rookery_core::search::SearchResult> {
    if !s.core.vault.lock().is_unlocked() { return Err(Error::VaultLocked); }
    s.core.search.run(&request).await
}

#[tauri::command]
pub fn search_cancel(s: State<'_, AppState>, host_id: String, slot: String) {
    s.core.search.cancel(&host_id, &slot);
}
