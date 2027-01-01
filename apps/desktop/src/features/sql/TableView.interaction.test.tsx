// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { TableDetail } from "../../ipc/bindings/TableDetail";
import type { TableQuery } from "../../ipc/bindings/TableQuery";
import type { TableRowsStarted } from "../../ipc/bindings/TableRowsStarted";

const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("./ResultsGrid", () => ({
  DataGrid: ({ columns, rows, empty, footer, linked, onSaveCell }: GridProps) => {
    saveVisibleCell = onSaveCell;
    return (
      <div data-grid data-linked={linked ? [...linked].join(",") : ""}>
        {columns.map((column) => <span key={column.name}>{column.name}</span>)}
        {rows.length ? rows.map((row, i) => <div key={i}>{row.join(", ")}</div>) : empty}
        {footer}
      </div>
    );
  },
}));

import { useSql } from "../../stores/sql";
import { TableView } from "./TableView";
import { useTableLayouts } from "./tableLayout";
import { useTransactionReview } from "./transactionReview";

const columns = ["id", "name"].map((name) => ({ name, data_type: "text", nullable: false, default: null, key: null, extra: null, comment: null }));
const detail: TableDetail = {
  schema: "public", name: "people", kind: "table", columns, indexes: [], foreign_keys: [], referenced_by: [],
  create_sql: null, rows_est: null, size_bytes: null, engine: null, collation: null, comment: null,
};
const info = { name: "people", kind: "table", rows_est: null, columns, indexes: [{ name: "people_pk", columns: ["id"], unique: true, primary: true }] };
const filter = { column: "name", op: "eq", value: "Ada" } as const;
const validFilter = { column: "id", op: "eq", value: "1" } as const;
type GridProps = ComponentProps<typeof import("./ResultsGrid").DataGrid>;

let root: Root;
let host: HTMLDivElement;
let detailResponse: TableDetail;
let requests: { query: TableQuery; resolve: (value: TableRowsStarted) => void; reject: (error: unknown) => void }[];
let saveVisibleCell: GridProps["onSaveCell"];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useTableLayouts.setState({ layouts: {}, loaded: true });
  useSql.setState({ runs: {}, sessions: {} });
  useTransactionReview.setState({ bySession: {} });
  requests = [];
  detailResponse = detail;
  saveVisibleCell = undefined;
  ipc.invoke.mockReset().mockImplementation((command: string, args: { query: TableQuery }) => {
    if (command === "sql_table_detail") return Promise.resolve(detailResponse);
    if (command === "sql_table_rows") return new Promise<TableRowsStarted>((resolve, reject) => requests.push({ query: args.query, resolve, reject }));
    return Promise.resolve();
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
async function render(props: Partial<ComponentProps<typeof TableView>> = {}) {
  await act(async () => root.render(
    <StrictMode>
      <TableView sessionId="session" connKey="connection" schema="public" table="people" sub="data" info={info}
        onSub={() => {}} visible fontFamily="monospace" onOpenTable={() => {}} onQuery={() => {}} {...props}
      />
    </StrictMode>,
  ));
}
async function finish(index: number, rows: string[][], truncated = false, error: string | null = null, delivery?: { incomplete?: boolean; notice?: string }) {
  const id = `test-${index}`;
  await act(async () => requests[index].resolve({ query_id: id, sql: "SELECT * FROM people" }));
  const event = {
    type: "sql_result", query_id: id, index: 0, stmt: 0,
    columns: columns.map(({ name }) => ({ name, numeric: name === "id", type_name: "text" })),
    rows, done: !delivery?.incomplete, affected: null, elapsed_ms: 2, truncated, error, error_pos: null, notice: null, finished: false,
  } as const;
  await act(async () => {
    useSql.getState().onResult(event);
    if (delivery?.notice) useSql.getState().onResult({ ...event, notice: delivery.notice });
    if (delivery?.incomplete) {
      useSql.setState(({ runs }) => ({ runs: { ...runs, [id]: { ...runs[id], finished: true } } }));
    } else {
      useSql.getState().onResult({ ...event, finished: true });
    }
  });
}
function openSession() {
  useSql.getState().opened({ session_id: "session", engine: "postgres", server_version: "PostgreSQL", read_only: false, database: "test", conn_key: "connection" });
}
function sessionState(state: string, txOpen = false) {
  useSql.setState(({ sessions }) => ({ sessions: { ...sessions, session: { ...sessions.session, state, txOpen } } }));
}
async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
  expect(button, `Button ${label}`).toBeDefined();
  await act(async () => button!.click());
}

async function textInput(selector: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(selector);
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("opens the filter editor from the compact Filter action and toggles row details independently", async () => {
  await render();
  await finish(0, [["1", "Ada"]]);
  await click("Filter");
  expect(host.querySelector('[aria-label="Add filter"]')).toBeTruthy();
  await click("Show row details");
  await click("Close row details");
  expect(host.querySelector('[aria-label="Show row details"]')).toBeTruthy();
});

it("waits for metadata before starting a page on the same database session", async () => {
  let resolveDetail!: (value: TableDetail) => void;
  const invoke = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation((command, args) => command === "sql_table_detail"
    ? new Promise<TableDetail>((resolve) => { resolveDetail = resolve; })
    : invoke(command, args));
  await render();
  expect(ipc.invoke).toHaveBeenCalledWith("sql_table_detail", expect.anything());
  expect(requests).toHaveLength(0);
  await act(async () => resolveDetail(detail));
  expect(requests).toHaveLength(1);
});

it("can retry unavailable table details after the rows load", async () => {
  const invoke = ipc.invoke.getMockImplementation()!;
  let detailCalls = 0;
  ipc.invoke.mockImplementation((command, args) => command === "sql_table_detail" && ++detailCalls === 1
    ? Promise.reject({ kind: "other", message: "A database operation is running" })
    : invoke(command, args));
  await render();
  expect(requests).toHaveLength(1);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("A database operation is running");
  expect(host.querySelector('button[aria-pressed="true"]')?.textContent?.trim()).toBe("Data");
  expect(host.querySelector('button[aria-pressed="false"]')?.textContent?.trim()).toBe("Structure");
  await click("Retry details");
  expect(detailCalls).toBe(1);

  await finish(0, [["1", "Ada"]]);
  expect(host.textContent).toContain("Ada");
  expect(host.querySelector("[data-grid]")?.getAttribute("data-linked")).toBe("");
  detailResponse = {
    ...detail,
    foreign_keys: [{
      name: "people_org_fkey", from_schema: "public", from_table: "people", from_columns: ["id"],
      to_schema: "public", to_table: "organizations", to_columns: ["id"], on_update: null, on_delete: null,
    }],
  };
  await click("Retry details");
  expect(detailCalls).toBe(2);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("[data-grid]")?.getAttribute("data-linked")).toBe("id");
  expect(host.textContent).toContain("Ada");
  expect(requests).toHaveLength(1);
});

it("shows loading before the command resolves and shows a single error state until Retry succeeds", async () => {
  await render();
  expect(host.textContent).toContain("Loading rows");
  expect(host.textContent).not.toContain("The table is empty");
  expect(requests).toHaveLength(1);

  await act(async () => requests[0].reject({ kind: "other", message: "Connection temporarily unavailable" }));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Connection temporarily unavailable");
  expect(host.textContent).not.toContain("The table is empty");
  expect(host.textContent).not.toContain("0 rows");
  await click("Retry");
  await finish(1, []);
  expect(host.textContent).toContain("The table is empty");
});

it("does not publish a pending result for a superseded filter and resets filters on a different table", async () => {
  await render();
  await render({ initialFilter: { filter, nonce: 1 } });
  expect(requests).toHaveLength(1);
  await finish(0, [["1", "Stale"]]);
  expect(host.textContent).not.toContain("Stale");
  expect(requests[1].query.filters).toEqual([filter]);
  await finish(1, []);
  expect(host.textContent).toContain("No rows match");

  await render({ table: "tasks" });
  expect(requests[2].query).toMatchObject({ table: "tasks", filters: [] });
});

it("keeps earlier rows when pagination fails and retries the same offset", async () => {
  await render();
  await finish(0, [["1", "First"]], true);
  await click("Load 200 more");
  expect(host.textContent).toContain("First");
  expect(host.textContent).toContain("Loading more rows");
  await finish(1, [], false, "Page unavailable");
  expect(host.textContent).toContain("First");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Page unavailable");
  await click("Retry page");
  expect(requests[2].query.offset).toBe(1);
  await finish(2, [["2", "Second"]]);
  expect(host.textContent).toContain("First");
  expect(host.textContent).toContain("Second");
});

it("checks refreshed columns before offering to remove an unavailable sort or filter", async () => {
  const onDetailsRefreshed = vi.fn();
  await render({ onDetailsRefreshed, initialFilter: { filter, nonce: 1 }, info: { ...info, indexes: [{ ...info.indexes[0], columns: ["id", "name"] }] } });
  await act(async () => requests[0].reject({ kind: "other", message: "unknown column name" }));
  detailResponse = { ...detail, columns: columns.filter((column) => column.name === "id") };
  await click("Refresh columns");
  expect(onDetailsRefreshed).toHaveBeenCalledWith(detailResponse);
  expect(requests).toHaveLength(1);
  expect(host.textContent).toContain("name");
  await click("Remove unavailable filters and sorting");
  expect(requests[1].query).toMatchObject({ filters: [], sort: [{ column: "id", desc: false }] });
});

it("retains the applied WHERE and visual filters after a query failure", async () => {
  await render({ initialFilter: { filter, nonce: 1 } });
  await finish(0, []);
  await click("WHERE");
  await textInput("form input", "id > 25");
  await click("Apply");
  expect(requests[1].query).toMatchObject({ where_sql: "id > 25", filters: [filter] });
  await finish(1, [], false, "column id does not exist");
  expect(host.textContent).toContain("Could not load table rows");
  expect(host.textContent).not.toContain("No rows match");
  expect(host.querySelector<HTMLInputElement>("form input")?.value).toBe("id > 25");
  await click("Refresh columns");
  expect(requests).toHaveLength(2);
  expect(host.textContent).not.toContain("Remove unavailable filters and sorting");
  await click("Retry");
  expect(requests[2].query).toMatchObject({ where_sql: "id > 25", filters: [filter] });
});

it("preserves the foreign-key condition on a fresh table", async () => {
  await render({ table: "projects", initialFilter: { filter: validFilter, nonce: 1 } });
  expect(requests[0].query).toMatchObject({ table: "projects", filters: [validFilter] });
});

it("waits for the connection before the first metadata or row request", async () => {
  openSession();
  sessionState("lost");
  await render({ sub: "structure" });
  await click("Reload");
  expect(ipc.invoke).not.toHaveBeenCalled();
  await act(async () => sessionState("reconnecting"));
  await render();
  expect(ipc.invoke).not.toHaveBeenCalled();
  await act(async () => sessionState("connected"));
  expect(ipc.invoke).toHaveBeenCalledWith("sql_table_detail", expect.anything());
  expect(requests).toHaveLength(1);
});

it("drops transaction rows and stale editors on loss and reloads the filtered page after reconnect", async () => {
  openSession();
  sessionState("connected", true);
  detailResponse = { ...detail, indexes: info.indexes };
  await render({ initialFilter: { filter, nonce: 1 } });
  await finish(0, [["1", "Rolled back"]]);
  const staleSave = saveVisibleCell!;

  await act(async () => sessionState("lost"));
  expect(requests).toHaveLength(1);
  expect(host.textContent).not.toContain("Rolled back");
  await act(async () => sessionState("reconnecting"));
  await click("Reload");
  expect(requests).toHaveLength(1);
  await act(async () => sessionState("connected"));
  expect(requests[1].query.filters).toEqual([filter]);
  await finish(1, [["1", "Fresh"]]);
  await expect(staleSave(["1", "Rolled back"], "name", "Overwrite")).rejects.toThrow("The table changed");
  expect(ipc.invoke).not.toHaveBeenCalledWith("sql_table_update_cell", expect.anything());
  expect(host.textContent).toContain("Fresh");
});

it("ignores a pending page from before a reconnect even when the status changes in one render", async () => {
  openSession();
  await render();
  await act(async () => {
    sessionState("lost");
    sessionState("reconnecting");
    sessionState("connected");
  });
  expect(requests).toHaveLength(2);
  await finish(0, [["1", "Stale"]]);
  expect(host.textContent).not.toContain("Stale");
  expect(useSql.getState().runs["test-0"]).toBeUndefined();
  await finish(1, [["2", "Fresh"]]);
  expect(host.textContent).toContain("Fresh");
});

it("waits until requests are active to refresh details and ignores metadata from the lost connection", async () => {
  let resolveOldDetail!: (value: TableDetail) => void;
  const invoke = ipc.invoke.getMockImplementation()!;
  let detailCalls = 0;
  ipc.invoke.mockImplementation((command, args) => command === "sql_table_detail" && ++detailCalls === 1
    ? new Promise<TableDetail>((resolve) => { resolveOldDetail = resolve; })
    : invoke(command, args));
  openSession();
  await render({ sub: "structure" });
  expect(detailCalls).toBe(1);
  await act(async () => sessionState("lost"));
  await render({ sub: "structure", requestsActive: false });
  await act(async () => sessionState("connected"));
  await click("Reload");
  expect(detailCalls).toBe(1);
  detailResponse = { ...detail, comment: "Fresh metadata" };
  await render({ sub: "structure" });
  expect(detailCalls).toBe(2);
  await act(async () => resolveOldDetail({ ...detail, comment: "Stale metadata" }));
  expect(host.textContent).toContain("Fresh metadata");
  expect(host.textContent).not.toContain("Stale metadata");
});

it("does not record or reload for an update that responds after its connection was lost", async () => {
  let completeUpdate!: () => void;
  const invoke = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation((command, args) => command === "sql_table_update_cell"
    ? new Promise<void>((resolve) => { completeUpdate = resolve; })
    : invoke(command, args));
  detailResponse = { ...detail, indexes: info.indexes };
  openSession();
  await render();
  await finish(0, [["1", "Before"]]);
  const saved = saveVisibleCell!(["1", "Before"], "name", "After");
  expect(completeUpdate).toBeTypeOf("function");
  await act(async () => sessionState("lost"));
  await act(async () => sessionState("connected"));
  await finish(1, [["1", "Fresh"]]);
  await act(async () => {
    completeUpdate();
    await saved;
  });
  expect(useTransactionReview.getState().bySession.session).toBeUndefined();
  expect(requests).toHaveLength(2);
  expect(host.textContent).toContain("Fresh");
});

it("keeps the request that woke an idle connection", async () => {
  openSession();
  await render();
  await finish(0, [["1", "First"]]);
  await act(async () => sessionState("closed"));
  await click("Reload");
  expect(requests).toHaveLength(2);
  await act(async () => sessionState("reconnecting"));
  await act(async () => sessionState("connected"));
  await finish(1, [["2", "After idle"]]);
  expect(host.textContent).toContain("After idle");
  expect(requests).toHaveLength(2);
});

it("rejects a recovered partial page and retries without advancing its offset", async () => {
  await render();
  await finish(0, [["1", "First"]], true);
  await click("Load 200 more");
  const notice = "Application events were missed. Results may be incomplete.";
  await finish(1, [["2", "Partial"]], false, null, { incomplete: true, notice });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(notice);
  expect(host.textContent).toContain("First");
  expect(host.textContent).not.toContain("Partial");
  await click("Retry page");
  expect(requests[2].query.offset).toBe(1);
  await finish(2, [["2", "Complete"]]);
  expect(host.textContent).toContain("Complete");
});

it("rejects a completed page when the app reports missed result events", async () => {
  await render();
  const notice = "2 application events were missed. Results may be incomplete; no operation was replayed.";
  await finish(0, [["1", "Possibly partial"]], false, null, { notice });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(notice);
  expect(host.textContent).not.toContain("Possibly partial");
  await click("Retry");
  await finish(1, [["1", "Complete"]], false, null, { notice: "Ordinary database notice" });
  expect(host.textContent).toContain("Complete");
});

it("shows the display limit when a page was truncated before its first row", async () => {
  await render();
  const notice = "Results reached the 16 MiB display limit. Select fewer columns or a smaller page.";
  await finish(0, [], true, null, { notice });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(notice);
  expect(host.textContent).not.toContain("The table is empty");
  expect(host.textContent).not.toContain("Load 200 more");
});
