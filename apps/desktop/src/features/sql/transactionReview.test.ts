import { beforeEach, expect, it, vi } from "vitest";
import { useSql } from "../../stores/sql";
import { useTransactionReview } from "./transactionReview";

vi.mock("../../ipc/api", () => ({ api: {} }));

beforeEach(() => {
  useSql.setState({ sessions: {}, runs: {} });
  useTransactionReview.setState({ bySession: {} });
});

function run(queryId: string, sql: string, stmt = 0, error: string | null = null) {
  const store = useSql.getState();
  if (!store.runs[queryId]) store.startRun({ queryId, sessionId: "s", sql, offset: 0, rowLimit: 100 });
  store.onResult({
    type: "sql_result", query_id: queryId, index: stmt, stmt, columns: null, rows: [], done: true,
    affected: null, elapsed_ms: null, truncated: false, error, error_pos: null, notice: null, finished: false,
  });
}

function pending(engine: "mysql" | "postgres") {
  useSql.setState({ sessions: { s: {
    sessionId: "s", engine, version: "", state: "connected", readOnly: false, protected: false,
    txOpen: true, txRows: 1, writesUntil: null, database: null, message: null, connKey: "fixture",
  } } });
  run("before", "DELETE FROM items");
}

it.each(["COMMIT AND CHAIN", "ROLLBACK AND CHAIN", "BEGIN", "START TRANSACTION"])(
  "drops previous MySQL changes after %s and keeps later writes", (boundary) => {
    pending("mysql");
    const script = boundary + "; INSERT INTO items VALUES (1); UPDATE items SET id = 2";
    run("batch", script);
    expect(useTransactionReview.getState().bySession.s).toBeUndefined();
    run("batch", script, 1);
    run("batch", script, 2);
    expect(useTransactionReview.getState().bySession.s.map((change) => change.kind === "sql" && change.statement)).toEqual([1, 2]);
  },
);

it("retains PostgreSQL changes across repeated BEGIN, savepoint rollback and a failed commit", () => {
  pending("postgres");
  run("begin", "BEGIN");
  run("savepoint", "ROLLBACK TO SAVEPOINT marker");
  run("failed", "COMMIT", 0, "failed");
  expect(useTransactionReview.getState().bySession.s).toMatchObject([{ queryId: "before" }, { queryId: "savepoint" }]);
  run("chain", "COMMIT AND CHAIN");
  expect(useTransactionReview.getState().bySession.s).toBeUndefined();
});

it("records the first MySQL write when transaction status follows the result only once", () => {
  pending("mysql");
  const status = (open: boolean) => useSql.getState().onSession({
    type: "sql_session", revision: 1, writes_until: null, session_id: "s", state: "connected", tx_open: open, tx_rows: open ? 1 : 0,
    read_only: false, protected: false, database: null, message: null,
  });
  status(false);
  run("first", "SET autocommit=0; INSERT INTO items VALUES (1)", 0);
  status(false);
  run("first", "SET autocommit=0; INSERT INTO items VALUES (1)", 1);
  status(true);
  expect(useTransactionReview.getState().bySession.s).toMatchObject([{ queryId: "first", statement: 1 }]);
  status(false);
  status(true);
  expect(useTransactionReview.getState().bySession.s).toBeUndefined();
});
