// Single event channel from the core (`core`), dispatched into stores / terminals.
import { api } from "./api";
import { coalesceStatusReads, fileRecovery, imageRecovery } from "./uploadRecovery";
import { listen } from "@tauri-apps/api/event";
import type { CoreEvent } from "./bindings/CoreEvent";
import type { Transfer } from "./bindings/Transfer";
import { useDocker, useDockerSudo, useImageExports, useImageImports, useLogExports } from "../stores/docker";
import { editKey, useFiles } from "../stores/files";
import { useLogs } from "../stores/logs";
import { useSessions } from "../stores/sessions";
import { useMetrics } from "../stores/metrics";
import { useVault } from "../stores/vault";
import { useSync } from "../stores/sync";
import { onDataChanged, useBackup } from "../stores/backup";
import { useDatabaseFiles } from "../stores/databaseFiles";
import { useSql } from "../stores/sql";
import { useGit } from "../stores/git";
import { terminalRegistry } from "../features/server-tab/terminal/registry";

let started = false;

export function startCoreEvents() {
  if (started) return;
  started = true;
  void listen<CoreEvent>("core", ({ payload }) => dispatch(payload));
}

export function dispatch(ev: CoreEvent) {
  switch (ev.type) {
    case "events_lost":
      void recoverEventLoss(ev.count);
      break;
    case "session":
      if (ev.info.state === "connected" && useSessions.getState().byHost[ev.info.host_id]?.state !== "connected") useGit.getState().invalidate(ev.info.host_id);
      useSessions.getState().setInfo(ev.info);
      break;
    case "term_data":
      terminalRegistry.onData(ev.term_id, ev.data);
      break;
    case "term_exit":
      terminalRegistry.onExit(ev.term_id, ev.code, ev.reason);
      break;
    case "metrics":
      useMetrics.getState().push(ev.host_id, ev.sample);
      break;
    case "collector_error":
      useMetrics.getState().setError(ev.host_id, ev.message);
      break;
    case "docker_list":
      useDocker.getState().setList(ev.host_id, ev.containers, ev.error);
      break;
    case "docker_stats":
      useDocker.getState().setStats(ev.host_id, ev.stats);
      break;
    case "log_lines":
      useLogs.getState().push(ev.host_id, ev.stream, ev.lines);
      break;
    case "log_ended":
      useLogs.getState().end(ev.host_id, ev.stream, ev.reason);
      break;
    case "transfer": {
      fileRecovery.received(ev.transfer.id);
      const f = useFiles.getState();
      const previous = f.transfers[ev.transfer.id];
      if (previous && !activeTransfer(previous)) break;
      f.setTransfer(ev.transfer);
      // Refresh the folder an upload landed in (cheap, one listing).
      if (ev.transfer.upload && ev.transfer.state === "done") {
        const dir = ev.transfer.remote.slice(0, ev.transfer.remote.lastIndexOf("/")) || "/";
        if (f.byHost[ev.transfer.host_id]?.visible && f.byHost[ev.transfer.host_id]?.path === dir) void f.open(ev.transfer.host_id, dir, true);
      }
      break;
    }
    case "edit_sync": {
      const f = useFiles.getState();
      const prev = f.edits[editKey(ev.host_id, ev.remote)];
      // An upload failure leaves the draft and any recorded server conflict in place.
      const keepState = ev.state === "error" && (prev?.state === "pending" || prev?.state === "conflict");
      f.setEdit({
        hostId: ev.host_id,
        remote: ev.remote,
        local: prev?.local ?? "",
        state: keepState ? prev.state : ev.state as "pending" | "uploaded" | "conflict" | "error",
        message: ev.message,
        at: Date.now(),
      });
      break;
    }
    case "backup_status":
      useBackup.getState().setStatus(ev.status);
      break;
    case "data_changed":
      void onDataChanged(ev.summary);
      break;
    case "sync_progress":
      useSync.getState().onProgress(ev.job_id, ev.host_id, ev.state, ev.snapshot);
      break;
    case "sync_done":
      useSync.getState().onDone(ev.job_id, ev.auto, ev.summary);
      break;
    case "database_job":
      useDatabaseFiles.getState().received(ev.job, true);
      break;
    case "log_export":
      useLogExports.getState().received(ev.job);
      break;
    case "image_export":
      useImageExports.getState().received(ev.job);
      break;
    case "image_import": {
      imageRecovery.received(ev.job.id);
      const previous = useImageImports.getState().jobs[ev.job.id];
      if (previous && previous.state !== "running") break;
      useImageImports.getState().received(ev.job);
      break;
    }
    case "sql_result":
      useSql.getState().onResult(ev);
      break;
    case "sql_session":
      useSql.getState().onSession(ev);
      break;
    case "vault_locked":
      useVault.getState().markLocked();
      useDockerSudo.getState().clear();
      break;
    case "vault_unlocked":
      // The import status command is unavailable while the vault is locked.
      if (imageRecovery.unseen.size || Object.values(useImageImports.getState().jobs).some(job => job.state === "running")) {
        void imageRecovery.refresh(recoverImports);
      }
      break;
  }
}

function activeTransfer(t: Transfer) {
  return t.state === "running" || t.state === "paused" || t.state === "verifying";
}

async function recoverTransfers() {
  const before = useFiles.getState().transfers;
  for (const transfer of await api.transferStatus()) {
    const current = useFiles.getState().transfers[transfer.id];
    if (!current && (before[transfer.id] || (!activeTransfer(transfer) && !fileRecovery.unseen.has(transfer.id)))) continue;
    if (activeTransfer(transfer) && current !== before[transfer.id]) continue;
    dispatch({ type: "transfer", transfer });
  }
}

async function recoverImports() {
  const before = useImageImports.getState().jobs;
  const active = Object.values(before).filter(job => job.state === "running").map(job => job.id);
  for (const job of await api.dockerImagesImportStatus([...active, ...imageRecovery.unseen])) {
    const current = useImageImports.getState().jobs[job.id];
    if (!current && (before[job.id] || (job.state !== "running" && !imageRecovery.unseen.has(job.id)))) continue;
    if (job.state === "running" && current !== before[job.id]) continue;
    dispatch({ type: "image_import", job });
  }
}

const refreshDatabaseFiles = coalesceStatusReads();
const refreshQueries = coalesceStatusReads();
const refreshSqlSessions = coalesceStatusReads();
const refreshSync = coalesceStatusReads();
const refreshBackup = coalesceStatusReads();

async function recoverQueries(confirming?: ReadonlySet<string>) {
  const before = useSql.getState().runs;
  const active = new Set(await api.sqlActiveQueries());
  const { runs } = useSql.getState();
  const finished: typeof runs = {};
  const interrupted = new Set<string>();
  for (const [id, run] of Object.entries(runs)) {
    if (run.finished || !before[id] || active.has(id)) continue;
    // Query IDs are unique. A second absence confirms completion even if
    // queued rows arrived during both reads. Keep the latest rows and notices.
    if (run === before[id] || confirming?.has(id)) finished[id] = { ...run, finished: true };
    else interrupted.add(id);
  }
  if (Object.keys(finished).length) useSql.setState({ runs: { ...runs, ...finished } });
  if (!confirming && interrupted.size) {
    void refreshQueries(() => recoverQueries(interrupted));
  }
}

async function recoverSqlSessions() {
  const before = useSql.getState().sessions;
  const events = await api.sqlSessionStates().catch(() => null);
  const { sessions, onSession } = useSql.getState();
  if (!events) {
    const lost: typeof sessions = {};
    for (const [id, session] of Object.entries(sessions)) {
      if (session === before[id] && session.state === "connected") {
        lost[id] = { ...session, state: "lost", message: "Status could not be refreshed. Reconnect before continuing." };
      }
    }
    if (Object.keys(lost).length) useSql.setState({ sessions: { ...sessions, ...lost } });
    return;
  }
  for (const event of events) {
    if (event.type !== "sql_session" || !before[event.session_id]) continue;
    const current = useSql.getState().sessions[event.session_id];
    if (current && (current === before[event.session_id] || event.revision > (current.revision ?? 0))) onSession(event);
  }
}

function recoverEventLoss(count: number) {
  void terminalRegistry.markEventGap();
  void useSessions.getState().refreshAfterGap().catch(() => {});
  // A failed refresh in one service must not prevent the others from recovering.
  void fileRecovery.refresh(recoverTransfers);
  void imageRecovery.refresh(recoverImports);
  const warning = `${count} application events were missed. Results may be incomplete; no operation was replayed.`;
  useLogs.setState((state) => ({ streams: Object.fromEntries(Object.entries(state.streams).map(([key, stream]) => [key, { ...stream, dropped: (stream.dropped ?? 0) + 1 }])) }));
  useSql.setState((state) => ({ runs: Object.fromEntries(Object.entries(state.runs).map(([id, run]) => [id, run.finished ? run : { ...run, notices: [...run.notices.slice(-199), warning] }])) }));
  void refreshDatabaseFiles(useDatabaseFiles.getState().refresh);
  void refreshQueries(recoverQueries);
  void refreshSqlSessions(recoverSqlSessions);
  void refreshSync(useSync.getState().load);
  void refreshBackup(useBackup.getState().load);
}
