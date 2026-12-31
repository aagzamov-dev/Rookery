import { create } from "zustand";
import type { TableCellUpdate } from "../../ipc/bindings/TableCellUpdate";
import { useSql, type SqlRun } from "../../stores/sql";
import { kindOf } from "./classify";
import { splitSql } from "./split";

export type TransactionChange =
  | { kind: "cell"; update: TableCellUpdate }
  | { kind: "sql"; queryId: string; statement: number; sql: string; affected: number | null };

interface ReviewState {
  bySession: Record<string, TransactionChange[]>;
  recordCell: (sessionId: string, update: TableCellUpdate) => void;
}

export const useTransactionReview = create<ReviewState>((set) => ({
  bySession: {},
  recordCell: (sessionId, update) => set((s) => ({
    bySession: { ...s.bySession, [sessionId]: [...(s.bySession[sessionId] ?? []), { kind: "cell", update }] },
  })),
}));

// MySQL can report a successful write just before announcing its implicit transaction.
const awaitingStatus = new WeakMap<SqlRun, number>();

const unsubscribe = useSql.subscribe((state, previous) => {
  const next = { ...useTransactionReview.getState().bySession };
  let changed = false;
  for (const sessionId of Object.keys(next)) {
    const session = state.sessions[sessionId];
    if (!session || session.state === "lost" || session.state === "closed" || (previous.sessions[sessionId]?.txOpen && !session.txOpen)) {
      delete next[sessionId];
      changed = true;
    }
  }
  for (const run of Object.values(state.runs)) {
    const old = previous.runs[run.queryId];
    const session = state.sessions[run.sessionId];
    if (!session) continue;
    const pending = awaitingStatus.get(run);
    if (old === run) {
      if (pending === undefined || previous.sessions[run.sessionId] === session) continue;
      awaitingStatus.delete(run);
    }
    if (!session.txOpen) {
      const last = run.sets.at(-1);
      if (session.engine !== "mysql" || session.state !== "connected" || run.finished) continue;
      if (last?.done && !last.error && !old?.sets.some((s) => s.index === last.index && s.done)) {
        awaitingStatus.set(run, last.index);
      }
      continue;
    }
    const statements = splitSql(run.sql, session.engine === "mysql" ? "mysql" : "postgres").statements;
    const completed = run.sets.filter((s) => s.done && !s.error && (s.index === pending || !old?.sets.some((prior) => prior.index === s.index && prior.done)));
    const boundary = completed.reduce((last, s) => {
      const statement = statements[s.stmt];
      if (!statement || kindOf(statement) !== "tx") return last;
      // PostgreSQL keeps the current transaction when BEGIN is repeated.
      if (session.engine === "postgres" && ["BEGIN", "START"].includes(statement.words[0].toUpperCase())) return last;
      return Math.max(last, s.stmt);
    }, -1);
    if (boundary >= 0 && next[run.sessionId]) {
      delete next[run.sessionId];
      changed = true;
    }
    for (const result of completed) {
      const statement = statements[result.stmt];
      if (!statement || result.stmt <= boundary) continue;
      const kind = kindOf(statement);
      if (kind !== "write" && kind !== "ddl" && statement.words[0]?.toUpperCase() !== "ROLLBACK") continue;
      const entries = next[run.sessionId] ?? [];
      if (entries.some((entry) => entry.kind === "sql" && entry.queryId === run.queryId && entry.statement === result.stmt)) continue;
      next[run.sessionId] = [...entries, { kind: "sql", queryId: run.queryId, statement: result.stmt, sql: statement.text, affected: result.affected }];
      changed = true;
    }
  }
  if (changed) useTransactionReview.setState({ bySession: next });
});

if (import.meta.hot) import.meta.hot.dispose(unsubscribe);
