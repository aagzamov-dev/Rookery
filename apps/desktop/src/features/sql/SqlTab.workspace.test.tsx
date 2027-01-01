// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SchemaTree } from "../../ipc/bindings/SchemaTree";
import { useSql, type SqlSessionMeta } from "../../stores/sql";
import { SqlTab } from "./SqlTab";

const { schema, reconnect, run } = vi.hoisted(() => ({
  schema: vi.fn<() => Promise<SchemaTree>>(),
  reconnect: vi.fn<() => Promise<void>>(),
  run: vi.fn<() => Promise<string>>(),
}));
vi.mock("../../ipc/api", () => ({ api: { sqlSchema: schema, sqlReconnect: reconnect, sqlRun: run, settingGet: async () => null }, asCoreError: (e: Error) => e }));
vi.mock("./SqlEditor", async () => ({ SqlEditor: (await import("react")).forwardRef(() => null) }));
vi.mock("./DatabaseFiles", () => ({ DatabaseFiles: () => null }));
vi.mock("./TableView", () => ({ TableView: ({ table, visible, requestsActive }: { table: string; visible: boolean; requestsActive: boolean }) =>
  <input hidden={!visible} aria-label={table} data-requests-active={requestsActive} /> }));
vi.mock("./SchemaTree", () => ({ SchemaTree: ({ tree, onOpen, onRefresh, onSql, requestsDisabled }: {
  tree: SchemaTree | null; onOpen: (schema: string, table: string) => void; onRefresh: () => void;
  onSql: (sql: string, run: boolean) => void; requestsDisabled?: boolean;
}) => <>
  <button disabled={requestsDisabled} onClick={onRefresh}>Reload tree</button>
  <button onClick={() => onSql("SELECT 1;", true)}>Run from tree</button>
  {tree?.schemas.map(s => <button key={s.name} onClick={() => onOpen(s.name === "invoices" ? "public.old" : "public", s.name)}>{s.name}</button>)}
</> }));

const data = (...names: string[]): SchemaTree => ({
  database: "shop", databases: ["shop", "accounts"], schemas: names.map(name => ({ name, tables: [] })),
});
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name);
const render = () => act(async () => { root.render(<SqlTab tabKey="test" sessionId="session" label="Shop" />); });
const updateSession = (patch: Partial<SqlSessionMeta>) => useSql.setState(({ sessions }) => ({
  sessions: { ...sessions, session: { ...sessions.session, ...patch } },
}));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  schema.mockReset().mockResolvedValue(data("orders", "items"));
  reconnect.mockReset().mockResolvedValue(undefined);
  run.mockReset().mockResolvedValue("query");
  useSql.getState().opened({ session_id: "session", engine: "postgres", database: "shop", read_only: true, conn_key: "shop", server_version: "16" }, "test");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useSql.setState(useSql.getInitialState());
  vi.unstubAllGlobals();
});

it("offers reconnect even when the lost session has no server message", async () => {
  updateSession({ state: "lost", message: null });
  await render();
  expect(button("Reconnect")).toBeDefined();
});

it("waits for a lost or reconnecting session before loading schema", async () => {
  updateSession({ state: "lost" });
  await render();
  expect(schema).not.toHaveBeenCalled();
  expect(button("Reload tree")?.disabled).toBe(true);
  await act(async () => updateSession({ state: "reconnecting" }));
  expect(schema).not.toHaveBeenCalled();
  expect(button("Reload tree")?.disabled).toBe(true);
  await act(async () => updateSession({ state: "connected" }));
  expect(schema).toHaveBeenCalledTimes(1);
});

it("allows a schema read to wake an idle session without repeating the request", async () => {
  updateSession({ state: "closed" });
  let finish!: (value: SchemaTree) => void;
  schema.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await render();
  await act(async () => updateSession({ state: "reconnecting" }));
  await act(async () => {
    updateSession({ state: "connected" });
    finish(data("orders"));
  });
  expect(schema).toHaveBeenCalledTimes(1);
  expect(button("orders")).toBeDefined();
});

it("blocks schema menu queries while lost, including a menu opened before the loss", async () => {
  await render();
  await act(async () => updateSession({ state: "lost" }));
  await act(async () => button("Run from tree")!.click());
  expect(run).not.toHaveBeenCalled();
  await act(async () => updateSession({ state: "connected" }));
  await act(async () => button("Run from tree")!.click());
  expect(run).toHaveBeenCalledTimes(1);
});

it("keeps the lost transaction warning through reconnect and waits for schema before table requests", async () => {
  const warning = "Connection lost — transaction outcome may be unknown; verify changes before retrying";
  let finishReconnect!: () => void;
  let finishSchema!: (value: SchemaTree) => void;
  reconnect.mockReturnValueOnce(new Promise(resolve => { finishReconnect = resolve; }));
  await render();
  await act(async () => button("orders")!.click());
  const table = host.querySelector('input[aria-label="orders"]')!;
  await act(async () => updateSession({ state: "lost", message: warning }));
  await act(async () => button("Reconnect")!.click());
  await act(async () => updateSession({ state: "reconnecting", message: "Reconnecting to the database…" }));
  expect(host.textContent).toContain(warning);
  await act(async () => updateSession({ state: "connected", message: null }));
  expect(table.getAttribute("data-requests-active")).toBe("false");
  expect(schema).toHaveBeenCalledTimes(1);
  schema.mockReturnValueOnce(new Promise(resolve => { finishSchema = resolve; }));
  await act(async () => finishReconnect());
  expect(schema).toHaveBeenCalledTimes(2);
  expect(table.getAttribute("data-requests-active")).toBe("false");
  await act(async () => finishSchema(data("orders")));
  expect(table.getAttribute("data-requests-active")).toBe("true");
  expect(host.textContent).toContain(warning);
  await act(async () => button("Acknowledge")!.click());
  expect(host.textContent).not.toContain(warning);
});

it("preserves the transaction warning when session events arrive in the same render", async () => {
  await render();
  await act(async () => updateSession({ txOpen: true }));
  await act(async () => {
    updateSession({ state: "lost", txOpen: false, message: "Connection lost" });
    updateSession({ state: "reconnecting", message: "Reconnecting to the database…" });
    updateSession({ state: "connected", message: null });
  });
  expect(host.textContent).toContain("transaction outcome may be unknown");
});

it.each([
  "Connection lost; the operation was not replayed. Verify its outcome before retrying",
  "Transaction command failed; connection reset. Verify the outcome before retrying",
])("keeps the server's warning when the tab mounts after loss: %s", async (message) => {
  updateSession({ state: "lost", message });
  await render();
  await act(async () => updateSession({ state: "connected", message: null }));
  expect(host.textContent).toContain(message);
});

it("ignores an older schema reply after a refresh", async () => {
  let finish!: (value: SchemaTree) => void;
  schema.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await render();
  await act(async () => button("Reload tree")!.click());
  await act(async () => finish(data("stale")));
  expect(button("orders")).toBeDefined();
  expect(button("stale")).toBeUndefined();
});

it("replaces previews, keeps pinned filters, and isolates tables after switching databases", async () => {
  await render();
  const open = (name: string) => act(async () => button(name)!.click());
  await open("orders");
  await open("items");
  expect(host.querySelector('input[aria-label="orders"]')).toBeNull();
  const filter = host.querySelector<HTMLInputElement>('input[aria-label="items"]')!;
  filter.value = "priority";
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Keep public.items open"]')!.click());
  await open("orders");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="items"]')?.value).toBe("priority");
  const session = useSql.getState().sessions.session;
  await act(async () => { useSql.setState({ sessions: { session: { ...session, database: "accounts" } } }); });
  expect(host.querySelector("input")).toBeNull();
  expect(host.querySelector('[role=tab][aria-selected=true]')?.textContent).toContain("Query");
});

it("does not send two competing schema requests during StrictMode replay", async () => {
  await act(async () => root.render(<StrictMode><SqlTab tabKey="test" sessionId="session" label="Shop" /></StrictMode>));
  expect(schema).toHaveBeenCalledTimes(1);
  expect(button("orders")).toBeDefined();
});

it("distinguishes a dot in a table name from one in a schema name", async () => {
  schema.mockResolvedValue(data("old.invoices", "invoices"));
  await render();
  await act(async () => button("old.invoices")!.click());
  await act(async () => button("invoices")!.click());
  expect(host.querySelector('input[aria-label="invoices"]')).not.toBeNull();
});
