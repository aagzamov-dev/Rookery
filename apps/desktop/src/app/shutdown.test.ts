import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../ipc/api";
import { useDatabaseFiles } from "../stores/databaseFiles";
import { useDialogs } from "../stores/dialogs";
import { useEditor } from "../stores/editor";
import { useSql, type SqlSessionMeta } from "../stores/sql";
import { useVault } from "../stores/vault";
import { useFinalShutdown } from "./finalShutdown";
import { requestAppShutdown, requestWindowClose } from "./tabActions";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), sqlTx: vi.fn(async (_id: string, _action: string) => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("../features/server-tab/terminal/registry", () => ({ terminalRegistry: {} }));

const unlocked = { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 };
const tx: SqlSessionMeta = {
  sessionId: "sql", engine: "postgres", version: "", state: "connected", txOpen: true, txRows: 1,
  connKey: "", readOnly: false, protected: false, writesUntil: null, database: "sample", message: null,
};
const destroy = vi.fn(async () => {});

beforeEach(() => {
  ipc.invoke.mockImplementation(async (command, args) => {
    if (command === "sql_tx") return ipc.sqlTx(args.sessionId, args.action);
    if (command === "shutdown_has_work") return false;
  });
  useVault.setState({ status: unlocked, pinSkipped: false });
  useSql.setState({ sessions: {}, runs: {} });
  useDatabaseFiles.setState({ jobs: {} });
});

afterEach(() => {
  useFinalShutdown.setState({ active: false });
  useEditor.setState({ byHost: {} });
  useDialogs.setState({ current: null, queue: [] });
  vi.clearAllMocks();
});

function addDraft(path: string) {
  const doc = useEditor.getState().put("server", {
    path, real_path: path, content: "original", version: { size: 8, mtime: 1, sha256: "fixture" },
    eol: "lf", bom: false, mixed_eol: false, read_only: false, read_only_reason: null, owned: true, mode: "", sudo: false,
  });
  useEditor.getState().patch(doc.key, { dirty: true });
}

async function choice(id: string | null) {
  await vi.waitFor(() => expect(useDialogs.getState().current?.kind).toBe("choice"));
  const dialog = useDialogs.getState().current!;
  if (dialog.kind !== "choice") throw new Error("Expected a work decision");
  dialog.resolve(id);
  useDialogs.getState().done();
}

it("waits for a decision on an SQL-only window and ignores repeated close requests", async () => {
  useSql.setState({ sessions: { [tx.sessionId]: tx } });
  const close = requestWindowClose(destroy);
  const repeatedClose = requestWindowClose(destroy);
  await choice("rollback");
  await Promise.all([close, repeatedClose]);
  expect(ipc.sqlTx).toHaveBeenCalledExactlyOnceWith(tx.sessionId, "rollback");
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(useDialogs.getState().queue).toHaveLength(0);
});

it("keeps the window open when a transaction decision is cancelled", async () => {
  useSql.setState({ sessions: { [tx.sessionId]: tx } });
  const close = requestWindowClose(destroy);
  await choice(null);
  await close;
  expect(ipc.sqlTx).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});

it("keeps a database job alive when its tab session is absent from the frontend store", async () => {
  useDatabaseFiles.setState({ jobs: {
    dump: { id: "dump", session_id: "obsolete", state: "running", stage: "exporting", started_at: 0, bytes: 0, total: null, elapsed_ms: 0, error: null, log: [] },
  } });
  const close = requestWindowClose(destroy);
  await vi.waitFor(() => expect(useDialogs.getState().current?.title).toBe("Database operation is running"));
  const dialog = useDialogs.getState().current!;
  if (dialog.kind !== "confirm") throw new Error("Expected a database job notice");
  dialog.resolve(true);
  useDialogs.getState().done();
  await close;
  expect(destroy).not.toHaveBeenCalled();
});

it("requires review of edits that appeared after the discard decision", async () => {
  addDraft("/first");
  useSql.setState({ sessions: { [tx.sessionId]: tx } });
  const close = requestWindowClose(destroy);
  await choice("discard");
  await vi.waitFor(() => expect(useDialogs.getState().current?.title).toBe("Uncommitted changes"));
  addDraft("/second");
  await choice("rollback");
  await vi.waitFor(() => expect(useDialogs.getState().current?.title).toBe("Work changed during review"));
  const dialog = useDialogs.getState().current!;
  if (dialog.kind !== "confirm") throw new Error("Expected a changed work notice");
  dialog.resolve(true);
  useDialogs.getState().done();
  await close;
  expect(destroy).not.toHaveBeenCalled();
});

it("explains why a locked workspace with open work needs unlocking before exit", async () => {
  addDraft("/first");
  useVault.getState().markLocked();
  await requestWindowClose(destroy);
  expect(destroy).not.toHaveBeenCalled();
  expect(useVault.getState().closeRequiresUnlock).toBe(true);
  expect(useDialogs.getState().current).toBeNull();
});

it("cancels an update review if locking starts during the first work check", async () => {
  const review = vi.fn(async () => true);
  const closing = requestAppShutdown("updating Rookery", destroy, review);
  useVault.getState().markLocked();
  expect(await closing).toBe(false);
  expect(review).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});

it("does not commit a different transaction that appeared while the prompt was open", async () => {
  useSql.setState({ sessions: { [tx.sessionId]: tx } });
  const closing = requestWindowClose(destroy);
  await vi.waitFor(() => expect(useDialogs.getState().current?.title).toBe("Uncommitted changes"));
  useSql.setState({ sessions: { [tx.sessionId]: { ...tx, txRows: 2 } } });
  await choice("commit");
  expect(ipc.sqlTx).not.toHaveBeenCalled();
  await closing;
  expect(destroy).not.toHaveBeenCalled();
});

it("blocks new work during native close and restores admission if it fails", async () => {
  let failClose!: (reason: Error) => void;
  const close = vi.fn(() => new Promise<void>((_, reject) => { failClose = reject; }));
  const closing = requestWindowClose(close);
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  try {
    await expect(api.localTermOpen("shell", 80, 24)).rejects.toThrow(/shutting down/i);
    await expect(api.sqlRun("session", "SELECT 1")).rejects.toThrow(/shutting down/i);
    await expect(api.identityDelete("login")).rejects.toThrow(/shutting down/i);
    await expect(api.vaultChangePin("1234", { kind: "master", value: "fixture" })).rejects.toThrow(/shutting down/i);
    expect(ipc.invoke).not.toHaveBeenCalledWith("local_term_open", expect.anything());
    expect(ipc.invoke).not.toHaveBeenCalledWith("sql_run", expect.anything());
  } finally {
    const failure = new Error("Window close failed");
    failClose(failure);
    await expect(closing).rejects.toBe(failure);
  }
  await api.localTermOpen("shell", 80, 24);
  expect(ipc.invoke).toHaveBeenCalledWith("local_term_open", expect.objectContaining({ shellId: "shell" }));
});

it("keeps the window open when the native review sees work absent from the frontend", async () => {
  ipc.invoke.mockResolvedValueOnce(true);
  const closing = requestWindowClose(destroy);
  await vi.waitFor(() => expect(useDialogs.getState().current?.title).toBe("Work changed during review"));
  const dialog = useDialogs.getState().current!;
  if (dialog.kind !== "confirm") throw new Error("Expected a changed work notice");
  dialog.resolve(true);
  useDialogs.getState().done();
  await closing;
  expect(destroy).not.toHaveBeenCalled();
});

it("keeps the window open while a new database command awaits its first response", async () => {
  let startQuery!: (id: string) => void;
  ipc.invoke.mockImplementationOnce(() => new Promise<string>((resolve) => { startQuery = resolve; }));
  const query = api.sqlRun("session", "SELECT 1");
  try {
    const closing = requestWindowClose(destroy);
    await vi.waitFor(() => expect(useDialogs.getState().current?.title).toBe("Work changed during review"));
    const dialog = useDialogs.getState().current!;
    if (dialog.kind !== "confirm") throw new Error("Expected a changed work notice");
    dialog.resolve(true);
    useDialogs.getState().done();
    await closing;
    expect(destroy).not.toHaveBeenCalled();
    expect(ipc.invoke).not.toHaveBeenCalledWith("shutdown_has_work", expect.anything());
  } finally {
    startQuery("query");
    await query;
  }
});
