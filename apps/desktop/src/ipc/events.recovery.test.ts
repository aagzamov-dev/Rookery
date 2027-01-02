import { beforeEach, expect, it, vi } from "vitest";
import { useBackup } from "../stores/backup";
import { useDatabaseFiles } from "../stores/databaseFiles";
import { useSql } from "../stores/sql";
import { useSync } from "../stores/sync";
import { api } from "./api";
import type { BackupStatus } from "./bindings/BackupStatus";
import type { CoreEvent } from "./bindings/CoreEvent";
import type { DatabaseJob } from "./bindings/DatabaseJob";
import type { Snapshot } from "./bindings/Snapshot";
import type { SyncStatus } from "./bindings/SyncStatus";
import { dispatch } from "./events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../features/server-tab/terminal/registry", () => ({ terminalRegistry: { markEventGap: vi.fn() } }));

const syncDefaults = useSync.getInitialState();
const syncStatus: SyncStatus = { settings: syncDefaults.settings, global: syncDefaults.global, running: ["host"] };
const backupStatus: BackupStatus = { config: { folder: null, auto: false, device_id: "device", device_name: "test" }, has_password: false, syncing: false, last_sync_at: null, last_error: null, last_summary: null, drive: { configured: false, connected: false, auto: false, syncing: false, last_sync_at: null, last_error: null, last_summary: null }, conflicts: [], peers: [] };
const job: DatabaseJob = { id: "job", session_id: "sql", state: "running", stage: "copying", started_at: 0, bytes: 1, total: 4, elapsed_ms: 10, error: null, log: [] };
const snapshot: Snapshot = { host_id: "host", taken_at: 1, state: "ok", error: null, last_ok_at: 1, metrics: null, prev_cpu_pct: null, os: null, docker: null, failed_services: null, duration_ms: null };
const session: Extract<CoreEvent, { type: "sql_session" }> = { type: "sql_session", session_id: "sql", revision: 1, state: "connected", read_only: false, protected: false, tx_open: false, tx_rows: 0, writes_until: null, database: null, message: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function gap() {
  dispatch({ type: "events_lost", count: 1 });
}

beforeEach(() => {
  vi.restoreAllMocks();
  useBackup.setState(useBackup.getInitialState());
  useDatabaseFiles.setState(useDatabaseFiles.getInitialState());
  useSql.setState(useSql.getInitialState());
  useSync.setState(syncDefaults);
  useSql.getState().opened({ session_id: "sql", engine: "postgres", server_version: "", read_only: false, database: null, conn_key: "key" });
  useSql.getState().startRun({ queryId: "query", sessionId: "sql", sql: "select 1", offset: 0, rowLimit: null });
  vi.spyOn(api, "transferStatus").mockResolvedValue([]);
  vi.spyOn(api, "dockerImagesImportStatus").mockResolvedValue([]);
  vi.spyOn(api, "sessionsAll").mockResolvedValue([]);
  vi.spyOn(api, "databaseFileStatus").mockResolvedValue([job]);
  vi.spyOn(api, "sqlActiveQueries").mockResolvedValue([]);
  vi.spyOn(api, "sqlSessionStates").mockResolvedValue([session]);
  vi.spyOn(api, "snapshotsList").mockResolvedValue([snapshot]);
  vi.spyOn(api, "syncStatus").mockResolvedValue(syncStatus);
  vi.spyOn(api, "settingGet").mockResolvedValue(null);
  vi.spyOn(api, "backupStatus").mockResolvedValue(backupStatus);
});

it.each(["databaseFileStatus", "sqlActiveQueries", "sqlSessionStates", "syncStatus", "backupStatus"] as const)(
  "continues independent recovery when %s fails",
  async (failed) => {
    vi.mocked(api[failed]).mockRejectedValue(new Error("unavailable"));
    gap();
    await vi.waitFor(() => {
      expect(api.backupStatus).toHaveBeenCalledOnce();
      expect(useDatabaseFiles.getState().jobs.job).toEqual(failed === "databaseFileStatus" ? undefined : job);
      expect(useSql.getState().runs.query.finished).toBe(failed !== "sqlActiveQueries");
      expect(useSql.getState().sessions.sql.state).toBe(failed === "sqlSessionStates" ? "lost" : "connected");
      expect(useSql.getState().sessions.sql.revision).toBe(failed === "sqlSessionStates" ? undefined : 1);
      expect(useSync.getState().loaded).toBe(failed !== "syncStatus");
      expect(useBackup.getState().status).toEqual(failed === "backupStatus" ? null : backupStatus);
    });
  },
);

it("keeps one read in flight and one follow-up per service for six overlapping gaps", async () => {
  const database = deferred<DatabaseJob[]>();
  const queries = deferred<string[]>();
  const sessions = deferred<CoreEvent[]>();
  const sync = deferred<SyncStatus>();
  const backup = deferred<BackupStatus>();
  vi.mocked(api.databaseFileStatus).mockReturnValueOnce(database.promise);
  vi.mocked(api.sqlActiveQueries).mockReturnValueOnce(queries.promise);
  vi.mocked(api.sqlSessionStates).mockReturnValueOnce(sessions.promise);
  vi.mocked(api.syncStatus).mockReturnValueOnce(sync.promise);
  vi.mocked(api.backupStatus).mockReturnValueOnce(backup.promise);
  const reads = [api.databaseFileStatus, api.sqlActiveQueries, api.sqlSessionStates, api.syncStatus, api.backupStatus];

  for (let i = 0; i < 6; i++) gap();
  try {
    for (const read of reads) expect(read).toHaveBeenCalledOnce();
  } finally {
    database.resolve([]);
    queries.resolve(["query"]);
    sessions.resolve([]);
    sync.resolve({ ...syncStatus, running: [] });
    backup.resolve({ ...backupStatus, syncing: true });
    await vi.waitFor(() => expect(useBackup.getState().status).toEqual(backupStatus));
  }
  for (const read of reads) expect(read).toHaveBeenCalledTimes(2);
});

it("keeps database progress, SQL results, and live sync and backup status received during a refresh", async () => {
  const database = deferred<DatabaseJob[]>();
  const queries = deferred<string[]>();
  const sessions = deferred<CoreEvent[]>();
  const sync = deferred<SyncStatus>();
  const backup = deferred<BackupStatus>();
  dispatch({ type: "database_job", job });
  vi.mocked(api.databaseFileStatus).mockReturnValueOnce(database.promise);
  vi.mocked(api.sqlActiveQueries).mockReturnValueOnce(queries.promise).mockResolvedValue(["query"]);
  vi.mocked(api.sqlSessionStates).mockReturnValueOnce(sessions.promise);
  vi.mocked(api.syncStatus).mockReturnValueOnce(sync.promise);
  vi.mocked(api.backupStatus).mockReturnValueOnce(backup.promise);
  gap();
  // Establish the database request first. The other services must start even while it is pending.
  expect(api.databaseFileStatus).toHaveBeenCalledOnce();
  dispatch({ type: "database_job", job: { ...job, bytes: 3 } });
  dispatch({ type: "sql_result", query_id: "query", stmt: 0, index: 0, columns: null, rows: [["1"]], affected: null, elapsed_ms: null, error: null, error_pos: null, notice: null, truncated: false, done: false, finished: false });
  dispatch({ ...session, tx_open: true });
  dispatch({ type: "sync_progress", job_id: "sync", host_id: "host", state: "ok", snapshot: { ...snapshot, taken_at: 2 } });
  dispatch({ type: "backup_status", status: { ...backupStatus, syncing: true } });
  database.resolve([job]);
  queries.resolve([]);
  sessions.resolve([session]);
  sync.resolve({ ...syncStatus, running: ["host", "other"] });
  backup.resolve(backupStatus);

  await new Promise((done) => setTimeout(done, 0));
  expect(useDatabaseFiles.getState().jobs.job.bytes).toBe(3);
  expect(useSql.getState().runs.query.finished).toBe(false);
  expect(useSql.getState().sessions.sql.txOpen).toBe(true);
  expect(useSync.getState().snapshots.host.taken_at).toBe(2);
  expect(useSync.getState().live).toEqual({ other: "running" });
  expect(useBackup.getState().status?.syncing).toBe(true);
});

it("fails closed only for SQL sessions unchanged during a failed session status read", async () => {
  const snapshot = deferred<CoreEvent[]>();
  vi.mocked(api.sqlSessionStates).mockReturnValueOnce(snapshot.promise.then(() => { throw new Error("unavailable"); }));
  useSql.getState().opened({ session_id: "unchanged", engine: "postgres", server_version: "", read_only: false, database: null, conn_key: "key" });
  gap();
  dispatch({ ...session, state: "connected", tx_open: true });
  snapshot.resolve([]);
  await vi.waitFor(() => expect(useSql.getState().sessions.unchanged.state).toBe("lost"));
  expect(useSql.getState().sessions.sql).toMatchObject({ state: "connected", txOpen: true });
});

it("honors a newer SQL session revision returned after a live event", async () => {
  const states = deferred<CoreEvent[]>();
  vi.mocked(api.sqlSessionStates).mockReturnValueOnce(states.promise);
  gap();
  dispatch({ ...session, tx_open: true });
  states.resolve([{ ...session, revision: 2, state: "lost" }]);
  await vi.waitFor(() => expect(useSql.getState().sessions.sql).toMatchObject({ state: "lost", revision: 2 }));
});

it("confirms a missed query completion if a live result arrived during the first status read", async () => {
  const queries = deferred<string[]>();
  vi.mocked(api.sqlActiveQueries).mockReturnValueOnce(queries.promise);
  gap();
  dispatch({ type: "sql_result", query_id: "query", stmt: 0, index: 0, columns: null, rows: [["1"]], affected: null, elapsed_ms: null, error: null, error_pos: null, notice: null, truncated: false, done: false, finished: false });
  queries.resolve([]);
  await vi.waitFor(() => expect(useSql.getState().runs.query.finished).toBe(true));
  expect(useSql.getState().runs.query.sets[0].rows).toEqual([["1"]]);
  expect(api.sqlActiveQueries).toHaveBeenCalledTimes(2);
});

it("keeps a sync status read single-flight when another sync read fails first", async () => {
  const status = deferred<SyncStatus>();
  vi.mocked(api.syncStatus).mockReturnValueOnce(status.promise);
  vi.mocked(api.snapshotsList).mockRejectedValueOnce(new Error("unavailable"));
  gap();
  gap();
  await vi.waitFor(() => expect(api.backupStatus).toHaveBeenCalledTimes(2));
  try {
    expect(api.syncStatus).toHaveBeenCalledOnce();
  } finally {
    status.resolve(syncStatus);
    await vi.waitFor(() => expect(useSync.getState().loaded).toBe(true));
  }
  expect(api.syncStatus).toHaveBeenCalledTimes(2);
});

it("allows recovery to apply when a later modal status read was canceled", async () => {
  const recovery = deferred<DatabaseJob[]>();
  vi.mocked(api.databaseFileStatus).mockReturnValueOnce(recovery.promise).mockResolvedValueOnce([]);
  gap();
  await useDatabaseFiles.getState().refresh(() => false);
  recovery.resolve([job]);
  await vi.waitFor(() => expect(useDatabaseFiles.getState().jobs.job).toEqual(job));
});

it("accepts a terminal database snapshot over live progress without replacing a live completion", async () => {
  const database = deferred<DatabaseJob[]>();
  vi.mocked(api.databaseFileStatus).mockReturnValueOnce(database.promise);
  dispatch({ type: "database_job", job });
  gap();
  dispatch({ type: "database_job", job: { ...job, bytes: 3 } });
  const live = { ...job, id: "other", state: "failed", error: "interrupted" };
  dispatch({ type: "database_job", job: live });
  const done = { ...job, state: "done", bytes: 4 };
  database.resolve([done, { ...done, id: "other" }]);
  await vi.waitFor(() => expect(useDatabaseFiles.getState().jobs.job).toEqual(done));
  expect(useDatabaseFiles.getState().jobs.other).toEqual(live);
});

it("confirms a missing query even if rows arrive during both status reads", async () => {
  const first = deferred<string[]>();
  const second = deferred<string[]>();
  vi.mocked(api.sqlActiveQueries).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const row = (value: string) => dispatch({
    type: "sql_result", query_id: "query", stmt: 0, index: 0, columns: null, rows: [[value]],
    affected: null, elapsed_ms: null, error: null, error_pos: null, notice: null, truncated: false, done: false, finished: false,
  });
  gap();
  row("1");
  first.resolve([]);
  await vi.waitFor(() => expect(api.sqlActiveQueries).toHaveBeenCalledTimes(2));
  row("2");
  second.resolve([]);
  await vi.waitFor(() => expect(useSql.getState().runs.query.finished).toBe(true));
  expect(useSql.getState().runs.query.sets[0].rows).toEqual([["1"], ["2"]]);
  expect(api.sqlActiveQueries).toHaveBeenCalledTimes(2);
});
