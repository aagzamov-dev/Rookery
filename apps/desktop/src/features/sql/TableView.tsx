import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Code2, Columns3, Copy, Download, Eye, Filter, Hash, KeyRound, Link2, Loader2, PanelRight, Plus, RefreshCw, Search, Table2, X } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { ColumnFilter } from "../../ipc/bindings/ColumnFilter";
import type { FilterOp } from "../../ipc/bindings/FilterOp";
import type { ForeignKey } from "../../ipc/bindings/ForeignKey";
import type { ResultColumn } from "../../ipc/bindings/ResultColumn";
import type { SortKey } from "../../ipc/bindings/SortKey";
import type { TableDetail } from "../../ipc/bindings/TableDetail";
import type { TableInfo } from "../../ipc/bindings/TableInfo";
import type { TableQuery } from "../../ipc/bindings/TableQuery";
import { useSql, type SqlSessionMeta } from "../../stores/sql";
import { useContextMenu, type MenuItem } from "../../ui/ContextMenu";
import { bytes } from "../../ui/format";
import { Button, IconButton, Select } from "../../ui/primitives";
import { toCsv } from "./csv";
import { DataGrid } from "./ResultsGrid";
import { columnOrder, EMPTY_LAYOUT, moveColumn, PAGE_SIZES, useTableLayouts } from "./tableLayout";
import { cellIdentity } from "./cellEdit";
import { useTransactionReview } from "./transactionReview";

export type TableSub = "data" | "structure";

/** Open another table (foreign-key jump), optionally filtered. */
export type OpenTable = (schema: string, table: string, opts?: { filter?: ColumnFilter; pin?: boolean }) => void;

interface Props {
  sessionId: string;
  connKey: string;
  env?: string;
  schema: string;
  table: string;
  /** From the schema tree (columns + indexes known at once, for the default sort). */
  info?: TableInfo;
  onDetailsRefreshed?: (detail: TableDetail) => void;
  sub: TableSub;
  onSub: (s: TableSub) => void;
  visible: boolean;
  requestsActive?: boolean;
  fontFamily: string;
  onOpenTable: OpenTable;
  /** Put SQL into the Query tab. */
  onQuery: (sql: string) => void;
  /** A filter to apply when the tab is opened from a foreign key (changes `nonce` to re-apply). */
  initialFilter?: { filter: ColumnFilter; nonce: number };
}

export const OPS: { op: FilterOp; label: string; value: boolean }[] = [
  { op: "eq", label: "=", value: true },
  { op: "ne", label: "≠", value: true },
  { op: "contains", label: "contains", value: true },
  { op: "not_contains", label: "doesn't contain", value: true },
  { op: "starts_with", label: "starts with", value: true },
  { op: "ends_with", label: "ends with", value: true },
  { op: "lt", label: "<", value: true },
  { op: "le", label: "≤", value: true },
  { op: "gt", label: ">", value: true },
  { op: "ge", label: "≥", value: true },
  { op: "is_null", label: "is NULL", value: false },
  { op: "not_null", label: "is not NULL", value: false },
  { op: "empty", label: "is empty", value: false },
  { op: "not_empty", label: "is not empty", value: false },
];
const opLabel = (op: FilterOp) => OPS.find((o) => o.op === op)?.label ?? op;
const needsValue = (op: FilterOp) => OPS.find((o) => o.op === op)?.value ?? true;

export function filterText(f: ColumnFilter): string {
  const v = f.value ?? "";
  return needsValue(f.op) ? `${f.column} ${opLabel(f.op)} ${v.length > 40 ? `${v.slice(0, 40)}…` : v}` : `${f.column} ${opLabel(f.op)}`;
}

/** One table: Structure (columns, keys, CREATE) and Data (filter, sort, columns, paging). */
export function TableView(p: Props) {
  return <TablePane key={JSON.stringify([p.sessionId, p.connKey, p.schema, p.table])} {...p} />;
}

function tableSessionBlocked(state: string | undefined) {
  return state === "lost" || state === "reconnecting";
}

function TablePane(p: Props) {
  const state = useSql((s) => s.sessions[p.sessionId]?.state);
  const connectionVersion = useRef(0);
  const [version, setVersion] = useState(0);
  const mounted = useRef(false);
  const [details, setDetails] = useState<{ version: number; detail: TableDetail | null; error: string | null } | null>(null);
  const detailRequest = useRef<number | null>(null);
  const [refreshing, setRefreshing] = useState<number | null>(null);
  const wanted = p.visible && p.requestsActive !== false && !tableSessionBlocked(state);
  const connectionIsCurrent = useCallback(() => connectionVersion.current === version, [version]);

  useLayoutEffect(() => {
    mounted.current = true;
    // The store can deliver loss and reconnect before React renders either status.
    const unsubscribe = useSql.subscribe((current, previous) => {
      const next = current.sessions[p.sessionId]?.state;
      const before = previous.sessions[p.sessionId]?.state;
      if (next === before || !tableSessionBlocked(next)) return;
      // A read started in the idle closed state can wake the existing session.
      if (next === "reconnecting" && (before === "closed" || before === "lost")) return;
      connectionVersion.current += 1;
      setVersion(connectionVersion.current);
    });
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, [p.sessionId]);

  const currentDetails = details?.version === version ? details : null;
  const detail = currentDetails?.detail ?? null;
  const detailErr = currentDetails?.error ?? null;
  const detailBusy = wanted && (refreshing === version || !currentDetails);

  const loadDetail = useCallback(async (refresh = true) => {
    if (!wanted || !connectionIsCurrent() || detailRequest.current === version || tableSessionBlocked(useSql.getState().sessions[p.sessionId]?.state)) return null;
    detailRequest.current = version;
    setRefreshing(version);
    setDetails((current) => current?.version === version ? { ...current, error: null } : current);
    try {
      const refreshed = await api.sqlTableDetail(p.sessionId, p.schema, p.table);
      if (!mounted.current || !connectionIsCurrent()) return null;
      setDetails({ version, detail: refreshed, error: null });
      if (refresh) p.onDetailsRefreshed?.(refreshed);
      return refreshed;
    } catch (e) {
      if (mounted.current && connectionIsCurrent()) {
        const error = asCoreError(e).message;
        setDetails((current) => ({ version, detail: current?.version === version ? current.detail : null, error }));
      }
      return null;
    } finally {
      if (mounted.current && connectionIsCurrent()) {
        detailRequest.current = null;
        setRefreshing(null);
      }
    }
  }, [wanted, version, connectionIsCurrent, p.sessionId, p.schema, p.table, p.onDetailsRefreshed]);
  useEffect(() => {
    if (wanted && !currentDetails) void loadDetail(false);
  }, [wanted, currentDetails, loadDetail]);

  return (
    <div className="absolute inset-0 flex flex-col bg-bg" style={{ display: p.visible ? "flex" : "none" }}>
      <div className="flex min-h-9 items-center gap-1 border-b border-line bg-panel px-2">
        {(["data", "structure"] as TableSub[]).map((s) => (
          <button
            key={s}
            onClick={() => p.onSub(s)}
            aria-pressed={p.sub === s}
            className={clsx("flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px]", p.sub === s ? "bg-panel2 text-text" : "text-muted hover:text-text")}
          >
            {s === "data" ? <Table2 size={13} /> : <Columns3 size={13} />}
            {s === "data" ? "Data" : "Structure"}
          </button>
        ))}
        <span className="ml-2 truncate font-mono text-xs text-muted">
          {p.schema}.{p.table}
        </span>
      </div>
      <div className="relative min-h-0 flex-1">
        <DataPane {...p} visible={p.visible && p.sub === "data"} requestsActive={wanted} detail={detail} detailError={detailErr} detailBusy={detailBusy} refreshDetail={loadDetail} connectionVersion={version} connectionIsCurrent={connectionIsCurrent} />
        {p.sub === "structure" && <StructurePane detail={detail} error={detailErr} busy={detailBusy} available={wanted} onReload={() => void loadDetail()} onOpenTable={p.onOpenTable} onQuery={p.onQuery} schema={p.schema} table={p.table} fontFamily={p.fontFamily} />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- Data

type TransactionStatus = Pick<SqlSessionMeta, "txOpen" | "txRows">;

export function invalidateTableRows(previous?: TransactionStatus, current?: TransactionStatus) {
  return !!previous?.txOpen && (!current?.txOpen || current.txRows < previous.txRows);
}

interface TablePage {
  key: string;
  columns: ResultColumn[];
  rows: (string | null)[][];
  hasMore: boolean;
  elapsed: number | null;
}

interface PageRequest {
  key: string;
  offset: number;
  queryId: string | null;
}

interface PageFailure {
  key: string;
  message: string;
  offset: number;
  needsReload?: boolean;
}

function DataPane(p: Props & {
  detail: TableDetail | null;
  detailError: string | null;
  detailBusy: boolean;
  refreshDetail: () => Promise<TableDetail | null>;
  connectionVersion: number;
  connectionIsCurrent: () => boolean;
}) {
  const layoutKey = `${p.connKey}|${p.schema}.${p.table}`;
  const layout = useTableLayouts((s) => s.layouts[layoutKey]) ?? EMPTY_LAYOUT;
  const updateLayout = useTableLayouts((s) => s.update);
  useEffect(() => void useTableLayouts.getState().load(), []);

  const pk = useMemo(() => p.info?.indexes.find((i) => i.primary)?.columns ?? [], [p.info]);
  const [filters, setFilters] = useState<ColumnFilter[]>(p.initialFilter ? [p.initialFilter.filter] : []);
  const [filterNonce, setFilterNonce] = useState(p.initialFilter?.nonce);
  const [search, setSearch] = useState("");
  const [searchQ, setSearchQ] = useState("");
  const [whereText, setWhereText] = useState("");
  const [where, setWhere] = useState("");
  const [showWhere, setShowWhere] = useState(false);
  const whereId = useId();
  const [sort, setSort] = useState<SortKey[]>(() => pk.map((c) => ({ column: c, desc: false })));
  const [editor, setEditor] = useState<{ index: number | null; f: ColumnFilter } | null>(null);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<TablePage | null>(null);
  const [request, setRequest] = useState<PageRequest | null>(null);
  const [failure, setFailure] = useState<PageFailure | null>(null);
  const [recovery, setRecovery] = useState<{ failure: PageFailure; columns: string[] | null } | null>(null);
  const [actionError, setActionError] = useState<{ key: string; message: string } | null>(null);
  const [lastSql, setLastSql] = useState<{ key: string; text: string } | null>(null);
  const [showSql, setShowSql] = useState(false);
  const [count, setCount] = useState<{ key: string; value: number | "busy" } | null>(null);
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const mounted = useRef(false);
  const inFlight = useRef<PageRequest | null>(null);
  const pageVersion = useRef(p.connectionVersion);
  const queryId = request?.queryId;
  const run = useSql((s) => (queryId ? s.runs[queryId] : undefined));
  const colsMenu = useContextMenu();
  const meta = useSql((s) => s.sessions[p.sessionId]);
  const previousSession = useRef(meta);

  // A foreign-key jump into an already open tab replaces the filters.
  if (filterNonce !== p.initialFilter?.nonce) {
    setFilterNonce(p.initialFilter?.nonce);
    if (p.initialFilter) {
      setFilters([p.initialFilter.filter]);
      setEditor(null);
    }
  }

  // Search waits until you stop typing.
  useEffect(() => {
    const t = setTimeout(() => setSearchQ(search.trim()), 350);
    return () => clearTimeout(t);
  }, [search]);

  const query = useMemo(
    (): TableQuery => ({
      schema: p.schema,
      table: p.table,
      filters,
      search: searchQ || null,
      where_sql: where || null,
      sort,
      limit: layout.pageSize,
      offset: 0,
    }),
    [p.schema, p.table, filters, searchQ, where, sort, layout.pageSize],
  );
  const key = JSON.stringify([p.connectionVersion, revision, query]);
  const searchPending = search.trim() !== searchQ;
  const available = p.visible && p.requestsActive !== false;
  const problem = !searchPending && failure?.key === key ? failure : null;
  const currentPage = page?.key === key ? page : null;
  const data = searchPending ? null : currentPage;
  const loading = !!request;
  const pending = available && !data && !problem;
  // The database session serializes metadata, count, and row requests.
  const canQuery = available && !p.detailBusy && count?.value !== "busy";
  const canReload = canQuery && !loading && !searchPending;
  const editable = useRef<{ page: TablePage; detail: TableDetail | null } | null>(null);
  const closeColumns = colsMenu.close;

  useLayoutEffect(() => {
    if (pageVersion.current === p.connectionVersion) return;
    pageVersion.current = p.connectionVersion;
    const id = inFlight.current?.queryId;
    inFlight.current = null;
    if (id) useSql.getState().forgetRun(id);
    setRequest(null);
    setPage(null);
    setCount(null);
    setSel(null);
  }, [p.connectionVersion]);

  useLayoutEffect(() => {
    editable.current = canQuery && !loading && data ? { page: data, detail: p.detail } : null;
    if (!data || !available) closeColumns();
    return () => { editable.current = null; };
  }, [available, canQuery, data, loading, p.detail, closeColumns]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const id = inFlight.current?.queryId;
      if (id) useSql.getState().forgetRun(id);
    };
  }, []);

  const load = useCallback(
    async (offset = 0) => {
      if (!canQuery || searchPending || inFlight.current || !p.connectionIsCurrent() || tableSessionBlocked(useSql.getState().sessions[p.sessionId]?.state)) return;
      const next: PageRequest = { key, offset, queryId: null };
      inFlight.current = next;
      setRequest(next);
      setFailure(null);
      setRecovery(null);
      setActionError(null);
      if (!offset) {
        setPage(null);
        setCount(null);
        setSel(null);
      }
      try {
        const started = await api.sqlTableRows(p.sessionId, { ...query, offset });
        const store = useSql.getState();
        if (!mounted.current || !p.connectionIsCurrent() || inFlight.current !== next) {
          store.forgetRun(started.query_id);
          return;
        }
        const running = { ...next, queryId: started.query_id };
        inFlight.current = running;
        store.startRun({ queryId: started.query_id, sessionId: p.sessionId, sql: started.sql, offset: -1, rowLimit: query.limit });
        setLastSql({ key, text: started.sql });
        setRequest(running);
      } catch (e) {
        if (!mounted.current || !p.connectionIsCurrent() || inFlight.current !== next) return;
        inFlight.current = null;
        setFailure({ key, offset, message: asCoreError(e).message });
        setRequest(null);
      }
    },
    [canQuery, searchPending, key, p.sessionId, p.connectionIsCurrent, query],
  );

  // A chained rollback or savepoint rollback can undo edits while the transaction stays open.
  useEffect(() => {
    if (invalidateTableRows(previousSession.current, meta)) setRevision((v) => v + 1);
    previousSession.current = meta;
  }, [meta]);

  // Load when the Data tab is shown, and again whenever filters / sort / page size change.
  useEffect(() => {
    if (!canReload || currentPage || problem) return;
    void load();
  }, [canReload, currentPage, problem, load]);

  // A page finished: take its rows and free the run.
  useEffect(() => {
    if (!run?.finished || !queryId || !request || inFlight.current !== request || !p.connectionIsCurrent()) return;
    const store = useSql.getState();
    const set = run.sets.find((s) => s.error) ?? run.sets.find((s) => s.columns);
    if (request.key === key) {
      const notice = run.notices.at(-1);
      // The final result event can arrive even when the app missed an earlier row chunk.
      const eventGap = run.notices.find((message) => /^\d+ application events were missed\. Results may be incomplete; no operation was replayed\.$/.test(message));
      let error = set?.error ?? eventGap;
      if (!error && !set?.columns) error = notice ?? "The query finished without returning table rows.";
      if (!error && !set?.done) error = notice ?? "The query finished before the table rows were fully received.";
      if (!error && set?.truncated && !set.rows.length) error = notice ?? "The table result was truncated before any rows could be displayed.";
      if (error) {
        setFailure({ key, offset: request.offset, message: error });
      } else if (set?.columns) {
        const columns = set.columns;
        if (request.offset && (!currentPage || columns.length !== currentPage.columns.length || columns.some((c, i) => c.name !== currentPage.columns[i].name))) {
          setFailure({ key, offset: request.offset, message: "The table columns changed while paging.", needsReload: true });
        } else {
          setPage({ key, columns, rows: request.offset && currentPage ? currentPage.rows.concat(set.rows) : set.rows, hasMore: set.truncated, elapsed: set.elapsedMs });
        }
      }
    }
    store.forgetRun(queryId);
    inFlight.current = null;
    setRequest(null);
  }, [queryId, request, run, key, currentPage, p.connectionIsCurrent]);

  const columns = data?.columns ?? [];
  const rows = data?.rows ?? [];
  const names = useMemo(() => columns.map((c) => c.name), [columns]);
  const editReason = (row: (string | null)[], column: string) => {
    if (!meta || meta.readOnly) return "Read-only: enable Edit mode in the connection toolbar to change values.";
    if (!p.detail && p.detailError) return "Retry table details to edit values.";
    if (!canQuery || loading) return "Wait for the table to finish loading.";
    return cellIdentity(p.detail, meta.engine, names, row, column).reason;
  };
  const saveCell = async (row: (string | null)[], column: string, value: string | null) => {
    if (!p.connectionIsCurrent() || !data || editable.current?.page !== data || editable.current.detail !== p.detail || inFlight.current) {
      throw new Error("The table changed. Open the current row to edit it.");
    }
    const current = useSql.getState().sessions[p.sessionId];
    if (!current || current.readOnly || tableSessionBlocked(current.state)) throw new Error("Edit mode is unavailable.");
    const identity = cellIdentity(p.detail, current.engine, names, row, column);
    if (identity.reason) throw new Error(identity.reason);
    const update = { schema: p.schema, table: p.table, column, keys: identity.keys, original: row[names.indexOf(column)], value };
    await api.sqlTableUpdateCell(p.sessionId, update);
    if (!p.connectionIsCurrent()) return;
    useTransactionReview.getState().recordCell(p.sessionId, update);
    if (mounted.current) setRevision((v) => v + 1);
  };
  const order = useMemo(() => columnOrder(names, layout), [names, layout]);
  const fkOut = useMemo(() => {
    const m = new Map<string, ForeignKey>();
    for (const fk of p.detail?.foreign_keys ?? []) if (fk.from_columns.length) m.set(fk.from_columns[0], fk);
    return m;
  }, [p.detail]);
  const fkIn = useMemo(() => {
    const m = new Map<string, ForeignKey[]>();
    for (const fk of p.detail?.referenced_by ?? []) {
      const c = fk.to_columns[0];
      if (c) m.set(c, [...(m.get(c) ?? []), fk]);
    }
    return m;
  }, [p.detail]);
  const linked = useMemo(() => new Set(fkOut.keys()), [fkOut]);

  const addFilter = (f: ColumnFilter) => setFilters((fs) => [...fs.filter((x) => !(x.column === f.column && x.op === f.op)), f]);
  const sortBy = (column: string, add: boolean, desc?: boolean) =>
    setSort((cur) => {
      const at = cur.findIndex((k) => k.column === column);
      if (desc !== undefined) return add ? [...cur.filter((k) => k.column !== column), { column, desc }] : [{ column, desc }];
      // Click: ascending → descending → off.
      const next: SortKey | null = at < 0 ? { column, desc: false } : !cur[at].desc ? { column, desc: true } : null;
      const rest = add ? cur.filter((k) => k.column !== column) : [];
      return next ? (add && at >= 0 ? cur.map((k, i) => (i === at ? next : k)) : [...rest, next]) : rest;
    });
  const hide = (name: string) => updateLayout(layoutKey, { hidden: [...layout.hidden, name] });

  const cellMenu = (r: number, c: number): MenuItem[] => {
    const col = names[c];
    const val = rows[r]?.[c] ?? null;
    const short = val != null && val.length > 30 ? `${val.slice(0, 30)}…` : val;
    const items: MenuItem[] =
      val == null
        ? [
            { label: `Filter: ${col} is NULL`, icon: <Filter size={13} />, onClick: () => addFilter({ column: col, op: "is_null", value: null }) },
            { label: `Filter: ${col} is not NULL`, onClick: () => addFilter({ column: col, op: "not_null", value: null }) },
          ]
        : [
            { label: `Filter: ${col} = ${short}`, icon: <Filter size={13} />, onClick: () => addFilter({ column: col, op: "eq", value: val }) },
            { label: `Filter: ${col} ≠ ${short}`, onClick: () => addFilter({ column: col, op: "ne", value: val }) },
            { label: `Filter: ${col} contains…`, onClick: () => setEditor({ index: null, f: { column: col, op: "contains", value: val } }) },
          ];
    const out = fkOut.get(col);
    if (out && val != null) {
      items.push({ kind: "separator" }, {
        label: `Open ${out.to_table} where ${out.to_columns[0]} = ${short}`,
        icon: <Link2 size={13} />,
        onClick: () => p.onOpenTable(out.to_schema, out.to_table, { filter: { column: out.to_columns[0], op: "eq", value: val }, pin: true }),
      });
    }
    for (const fk of fkIn.get(col) ?? []) {
      if (val == null) break;
      items.push({
        label: `Rows in ${fk.from_table} pointing here`,
        icon: <Link2 size={13} />,
        onClick: () => p.onOpenTable(fk.from_schema, fk.from_table, { filter: { column: fk.from_columns[0], op: "eq", value: val }, pin: true }),
      });
    }
    return items;
  };

  const headerMenu = (c: number): MenuItem[] => {
    const col = names[c];
    return [
      { label: "Sort ascending", onClick: () => sortBy(col, false, false) },
      { label: "Sort descending", onClick: () => sortBy(col, false, true) },
      { label: "Clear sorting", onClick: () => setSort([]) },
      { kind: "separator" },
      { label: `Filter by ${col}…`, icon: <Filter size={13} />, onClick: () => setEditor({ index: null, f: { column: col, op: "contains", value: "" } }) },
      { label: "Hide column", onClick: () => hide(col) },
      { label: "Show all columns", onClick: () => updateLayout(layoutKey, { hidden: [] }) },
      { label: "Reset columns (order, widths)", onClick: () => updateLayout(layoutKey, { order: [], hidden: [], widths: {} }) },
    ];
  };

  const columnsMenu = (): MenuItem[] => [
    { kind: "label", label: "Show columns" },
    ...names.map<MenuItem>((n) => ({
      label: n,
      checked: !layout.hidden.includes(n),
      onClick: () => updateLayout(layoutKey, { hidden: layout.hidden.includes(n) ? layout.hidden.filter((h) => h !== n) : [...layout.hidden, n] }),
    })),
    { kind: "separator" },
    { label: "Show all", onClick: () => updateLayout(layoutKey, { hidden: [] }) },
    { label: "Reset order and widths", onClick: () => updateLayout(layoutKey, { order: [], widths: {} }) },
  ];

  const exportCsv = async () => {
    setActionError(null);
    try {
      const path = await saveDialog({ defaultPath: `${p.table}.csv`, filters: [{ name: "CSV", extensions: ["csv"] }] });
      if (!path) return;
      await api.fileWriteText(path, toCsv(order.map((i) => names[i]), rows.map((r) => order.map((i) => r[i]))));
    } catch (e) {
      setActionError({ key, message: `CSV export failed: ${asCoreError(e).message}` });
    }
  };

  const doCount = async () => {
    if (!canReload || inFlight.current || !p.connectionIsCurrent() || tableSessionBlocked(useSql.getState().sessions[p.sessionId]?.state)) return;
    const waiting = { key, value: "busy" } as const;
    setCount(waiting);
    setActionError(null);
    try {
      const value = await api.sqlTableCount(p.sessionId, query);
      setCount((current) => current === waiting ? { key, value } : current);
    } catch (e) {
      if (!p.connectionIsCurrent()) return;
      setCount((current) => current === waiting ? null : current);
      setActionError({ key, message: `Count failed: ${asCoreError(e).message}` });
    }
  };

  const refreshDetails = async () => {
    if (!canReload || inFlight.current) return;
    const refreshed = await p.refreshDetail();
    if (p.connectionIsCurrent() && columnProblem && problem) {
      setRecovery({ failure: problem, columns: refreshed?.columns.map((c) => c.name) ?? null });
    }
  };
  const checkedColumns = recovery?.failure === problem ? recovery.columns : null;
  const filterColumns = checkedColumns ?? (data?.columns ?? p.detail?.columns ?? page?.columns ?? p.info?.columns ?? []).map((c) => c.name);
  const missingColumns = checkedColumns ? [...new Set([...filters, ...sort].map((item) => item.column).filter((column) => !checkedColumns.includes(column)))] : [];
  const columnProblem = problem && (problem.needsReload || /unknown column|no such column|column .+ does not exist/i.test(problem.message));
  const removeUnavailable = () => {
    setFilters((current) => current.filter((f) => !missingColumns.includes(f.column)));
    setSort((current) => current.filter((s) => !missingColumns.includes(s.column)));
    setEditor(null);
  };
  const clearSearch = () => {
    setSearch("");
    setSearchQ("");
  };
  const clearWhere = () => {
    setWhere("");
    setWhereText("");
  };
  const clearFilters = () => {
    setFilters([]);
    setEditor(null);
    clearSearch();
    clearWhere();
  };
  const active = filters.length + (searchQ ? 1 : 0) + (where ? 1 : 0);
  const row = sel ? rows[sel.r] : undefined;
  const currentCount = count?.key === key ? count.value : null;
  const sql = lastSql?.key === key && !searchPending ? lastSql.text : null;

  return (
    <div className="absolute inset-0 flex flex-col" style={{ display: p.visible ? "flex" : "none" }}>
      <div className="flex min-h-10 flex-wrap items-center gap-2 border-b border-line bg-term px-2 py-1">
        <label className="flex h-7 w-56 items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-muted focus-within:border-accent-line">
          <Search size={12} />
          <input value={search} onChange={(e) => e.target.value ? setSearch(e.target.value) : clearSearch()} placeholder="Search text columns" aria-label="Search rows" className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none" />
          {search && (
            <button aria-label="Clear search" onClick={clearSearch}>
              <X size={11} />
            </button>
          )}
        </label>
        <Button className="h-7 px-2 text-xs" onClick={() => setEditor({ index: null, f: { column: names[order[0]] ?? filterColumns[0] ?? "", op: "contains", value: "" } })} disabled={!filterColumns.length} aria-expanded={!!editor}>
          <Plus size={12} /> Add filter
        </Button>
        <Button className={clsx("h-7 px-2 font-mono text-xs", (showWhere || where) && "border-accent-line bg-accent-bg")} onClick={() => setShowWhere((x) => !x)} aria-expanded={showWhere} title="Write the condition yourself (what comes after WHERE)">
          WHERE
        </Button>
        <div className="ml-auto flex flex-wrap items-center gap-1.5 text-xs text-muted">
          {data && (
            <span>
              {rows.length}
              {data.hasMore ? "+" : ""} {rows.length === 1 && !data.hasMore ? "row" : "rows"}{data.elapsed != null ? ` · ${data.elapsed} ms` : ""}
            </span>
          )}
          {data && (currentCount === "busy" ? (
            <span role="status" className="flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Counting</span>
          ) : currentCount != null ? (
            <span className="text-text">of {currentCount.toLocaleString()}</span>
          ) : (
            <button className="flex items-center gap-0.5 hover:text-text disabled:opacity-50" onClick={() => void doCount()} disabled={!canReload} title="Count all matching rows (can be slow on big tables)">
              <Hash size={11} /> Count
            </button>
          ))}
          <Select className="h-7 w-[74px] text-xs" value={layout.pageSize} onChange={(e) => updateLayout(layoutKey, { pageSize: Number(e.target.value) })} aria-label="Rows per page">
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
          <IconButton label="Reload" className="h-7 w-7" onClick={() => void load()} disabled={!canReload || !data}>
            <RefreshCw size={13} />
          </IconButton>
          <IconButton label="Columns" className="h-7 w-7" onClick={(e) => colsMenu.below(columnsMenu)(e)} disabled={!columns.length}>
            <Columns3 size={13} />
          </IconButton>
          <IconButton label={detailOpen ? "Hide row details" : "Show row details"} className={clsx("h-7 w-7", detailOpen && "bg-accent-bg text-text")} onClick={() => setDetailOpen((x) => !x)}>
            <PanelRight size={13} />
          </IconButton>
          <IconButton label="Show the SQL" className={clsx("h-7 w-7", showSql && "bg-accent-bg text-text")} onClick={() => setShowSql((x) => !x)} aria-expanded={showSql}>
            <Code2 size={13} />
          </IconButton>
          <IconButton label="Save these rows as CSV" className="h-7 w-7" onClick={() => void exportCsv()} disabled={!rows.length}>
            <Download size={13} />
          </IconButton>
        </div>
      </div>

      {(filters.length > 0 || where && !showWhere || active > 1) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-2 py-1">
          <Filter size={13} className="text-muted" aria-hidden />
          {filters.map((f, i) => (
            <span key={i} className="flex h-6 max-w-full items-center gap-1 rounded-md border border-accent-line bg-accent-bg pr-1 pl-2 text-xs">
              <button onClick={() => setEditor({ index: i, f })} title={filterText(f)} aria-label={`Edit filter: ${filterText(f)}`} className="max-w-64 truncate">
                {filterText(f)}
              </button>
              <button aria-label={`Remove filter: ${filterText(f)}`} onClick={() => { setEditor(null); setFilters((fs) => fs.filter((_, j) => j !== i)); }} className="grid h-4 w-4 shrink-0 place-items-center rounded hover:bg-panel2">
                <X size={10} />
              </button>
            </span>
          ))}
          {where && !showWhere && (
            <span className="flex h-6 max-w-full items-center gap-1 rounded-md border border-accent-line bg-accent-bg pr-1 pl-2 font-mono text-xs">
              <button onClick={() => setShowWhere(true)} title={where} className="max-w-64 truncate">WHERE {where}</button>
              <button aria-label="Remove WHERE condition" onClick={clearWhere} className="grid h-4 w-4 shrink-0 place-items-center rounded hover:bg-panel2">
                <X size={10} />
              </button>
            </span>
          )}
          {active > 1 && <button className="text-xs text-muted hover:text-text" onClick={clearFilters}>Clear all</button>}
        </div>
      )}
      {editor && (
        <FilterEditor
          key={JSON.stringify(editor)}
          columns={filterColumns}
          value={editor.f}
          editing={editor.index != null}
          onCancel={() => setEditor(null)}
          onApply={(f) => {
            setFilters((fs) => (editor.index != null ? fs.map((x, i) => (i === editor.index ? f : x)) : [...fs, f]));
            setEditor(null);
          }}
        />
      )}
      {showWhere && (
        <form
          className="flex items-center gap-2 border-b border-line bg-panel px-2 py-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            setWhere(whereText.trim());
          }}
        >
          <label htmlFor={whereId} className="font-mono text-xs text-muted">WHERE</label>
          <input
            id={whereId}
            autoFocus
            value={whereText}
            onChange={(e) => setWhereText(e.target.value)}
            placeholder={`e.g. created_at > '2026-01-01' AND status <> 'sent'`}
            className="h-7 min-w-0 flex-1 rounded-md border border-line bg-bg px-2 font-mono text-xs text-text outline-none focus:border-accent-line"
            style={{ fontFamily: p.fontFamily }}
          />
          <Button className="h-7 text-xs" variant="primary" type="submit">
            Apply
          </Button>
          <Button className="h-7 text-xs" variant="ghost" type="button" onClick={() => setShowWhere(false)}>
            Close
          </Button>
        </form>
      )}
      {showSql && sql && (
        <div className="flex items-center gap-2 border-b border-line bg-panel px-2 py-1.5">
          <code className="min-w-0 flex-1 truncate text-xs text-muted" style={{ fontFamily: p.fontFamily }} title={sql}>
            {sql}
          </code>
          <Button className="h-7 text-xs" onClick={() => void api.clipboardWrite(sql)}>
            <Copy size={12} /> Copy
          </Button>
          <Button className="h-7 text-xs" onClick={() => p.onQuery(`${sql.replace(/ LIMIT \d+( OFFSET \d+)?$/, ` LIMIT ${layout.pageSize}`)};`)}>
            Open in Query
          </Button>
        </div>
      )}
      {problem && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-prod-bg px-3 py-2 text-xs text-prod-fg">
          <div role="alert" className="min-w-40 flex-1 break-words whitespace-pre-wrap">
            <p className="m-0 font-medium">{problem.offset ? "Could not load the next page" : "Could not load table rows"}</p>
            <p className="mt-1 mb-0">{problem.message}</p>
            {recovery?.failure === problem && (
              <p className="mt-1 mb-0">
                {missingColumns.length
                  ? `Unavailable columns: ${missingColumns.join(", ")}`
                  : checkedColumns ? "Columns refreshed." : "Could not refresh columns. Try again."}
              </p>
            )}
          </div>
          <Button className="h-7 text-xs" disabled={!canReload} onClick={() => void load(problem.needsReload ? 0 : problem.offset)}>
            {problem.needsReload ? "Reload rows" : problem.offset ? "Retry page" : "Retry"}
          </Button>
          {columnProblem && !p.detailError && (
            <Button className="h-7 text-xs" disabled={!canReload} onClick={() => void refreshDetails()}>
              {p.detailBusy ? "Refreshing columns…" : "Refresh columns"}
            </Button>
          )}
          {missingColumns.length > 0 && (
            <Button className="h-7 text-xs" disabled={!canReload} onClick={removeUnavailable}>
              Remove unavailable filters and sorting
            </Button>
          )}
          {where && !showWhere && (
            <Button className="h-7 text-xs" onClick={() => setShowWhere(true)}>Edit WHERE</Button>
          )}
        </div>
      )}
      {p.detailError ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-2 text-xs">
          <div role="alert" className="min-w-40 flex-1 break-words whitespace-pre-wrap">
            <p className="m-0 font-medium">Could not {p.detail ? "refresh" : "load"} table details</p>
            <p className="mt-1 mb-0 text-muted">{p.detailError}</p>
          </div>
          <Button className="h-7 text-xs" disabled={!canReload} onClick={() => void refreshDetails()}>Retry details</Button>
        </div>
      ) : p.detailBusy && data && !columnProblem && (
        <div role="status" className="flex items-center gap-2 border-b border-line bg-panel px-3 py-2 text-xs text-muted">
          <Loader2 size={13} className="animate-spin" /> Loading table details…
        </div>
      )}
      {actionError?.key === key && !problem && (
        <div role="alert" className="border-b border-line bg-prod-bg px-3 py-2 text-xs whitespace-pre-wrap text-prod-fg">{actionError.message}</div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          {data ? <DataGrid
            columns={columns}
            rows={rows}
            fontFamily={p.fontFamily}
            valueTitle={`${p.schema}.${p.table}`}
            rowIdentity={(row, column) => meta ? cellIdentity(p.detail, meta.engine, names, row, column).keys.map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join(" · ") : ""}
            prod={p.env === "prod"}
            columnType={(name) => p.detail?.columns.find((c) => c.name === name)?.data_type ?? ""}
            nullable={(name) => p.detail?.columns.find((c) => c.name === name)?.nullable ?? false}
            editReason={editReason}
            onSaveCell={saveCell}
            order={order}
            widths={layout.widths}
            onWidth={(name, w) => updateLayout(layoutKey, { widths: { ...layout.widths, [name]: w } })}
            sort={sort}
            onSort={(name, add) => sortBy(name, add)}
            onReorder={(from, to) => updateLayout(layoutKey, { order: moveColumn(names, order, from, to) })}
            headerMenu={headerMenu}
            cellMenu={cellMenu}
            selected={sel}
            onSelect={setSel}
            linked={linked}
            empty={active ? "No rows match the filters." : "The table is empty."}
            footer={
              request?.offset ? (
                <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-muted">
                  <Loader2 size={13} className="animate-spin" /> Loading more rows…
                </div>
              ) : data.hasMore && rows.length > 0 && !problem ? (
                <div className="px-3 py-2">
                  <button className="text-xs text-accent hover:underline disabled:opacity-50" disabled={!canReload} onClick={() => void load(rows.length)}>
                    Load {layout.pageSize} more
                  </button>
                </div>
              ) : null
            }
          /> : pending ? (
            <div role="status" className="flex items-center gap-2 px-3 py-3 text-xs text-muted">
              <Loader2 size={13} className="animate-spin" /> Loading rows…
            </div>
          ) : !problem && (
            <div className="px-3 py-3 text-xs text-muted">Rows will load when the connection is active.</div>
          )}
        </div>
        {detailOpen && data && (
          <aside className="flex w-[320px] flex-none flex-col border-l border-line bg-panel">
            <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-xs font-semibold text-muted">
              <Eye size={13} /> Row {sel ? sel.r + 1 : ""}
              <IconButton label="Close row details" className="ml-auto h-6 w-6" onClick={() => setDetailOpen(false)}>
                <X size={12} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
              {!row && <p className="m-0 text-xs text-muted">Click a row to see all its values here.</p>}
              {row &&
                [...order, ...names.map((_, i) => i).filter((i) => !order.includes(i))].map((i) => (
                  <div key={i} className={clsx("group/f mb-2.5", !order.includes(i) && "opacity-60")}>
                    <div className="flex items-center gap-1.5 text-[11px] text-muted">
                      {pk.includes(names[i]) && <KeyRound size={10} className="text-warn" />}
                      {linked.has(names[i]) && <Link2 size={10} className="text-accent" />}
                      <span className="font-semibold text-text">{names[i]}</span>
                      <span className="truncate">{p.info?.columns.find((c) => c.name === names[i])?.data_type}</span>
                    </div>
                    <div
                      className={clsx("mt-0.5 max-h-48 overflow-auto rounded border border-[#303A4E] bg-term px-2 py-1 text-xs break-all whitespace-pre-wrap select-text", row[i] == null && "text-[#6B7690] italic")}
                      style={{ fontFamily: p.fontFamily }}
                    >
                      {row[i] ?? "NULL"}
                    </div>
                  </div>
                ))}
            </div>
          </aside>
        )}
      </div>
      {colsMenu.node}
    </div>
  );
}

function FilterEditor({ columns, value, editing, onApply, onCancel }: { columns: string[]; value: ColumnFilter; editing: boolean; onApply: (f: ColumnFilter) => void; onCancel: () => void }) {
  const [f, setF] = useState<ColumnFilter>({ ...value, column: value.column || columns[0] || "" });
  const valueNeeded = needsValue(f.op);
  const validColumn = columns.includes(f.column);
  return (
    <form
      className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-2 py-1.5"
      aria-label={editing ? "Edit filter" : "Add filter"}
      onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!validColumn) return;
        onApply({ ...f, value: valueNeeded ? (f.value ?? "") : null });
      }}
    >
      <Filter size={13} className="text-muted" />
      <Select className="h-7 max-w-[220px] text-xs" value={f.column} onChange={(e) => setF({ ...f, column: e.target.value })} aria-label="Column">
        {!validColumn && <option value={f.column} disabled>{f.column ? `${f.column} (unavailable)` : "Select a column"}</option>}
        {columns.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </Select>
      <Select className="h-7 text-xs" value={f.op} onChange={(e) => setF({ ...f, op: e.target.value as FilterOp })} aria-label="Condition">
        {OPS.map((o) => (
          <option key={o.op} value={o.op}>
            {o.label}
          </option>
        ))}
      </Select>
      {valueNeeded && (
        <input
          autoFocus
          value={f.value ?? ""}
          onChange={(e) => setF({ ...f, value: e.target.value })}
          placeholder="Filter value"
          aria-label="Value"
          className="h-7 w-48 min-w-0 rounded-md border border-line bg-bg px-2 text-xs text-text outline-none focus:border-accent-line"
        />
      )}
      <Button className="h-7 text-xs" variant="primary" type="submit" disabled={!validColumn}>
        {editing ? "Update" : "Add filter"}
      </Button>
      <Button className="h-7 text-xs" variant="ghost" type="button" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

// -------------------------------------------------------------- Structure

function StructurePane({
  detail,
  error,
  busy,
  available,
  onReload,
  onOpenTable,
  onQuery,
  schema,
  table,
  fontFamily,
}: {
  detail: TableDetail | null;
  error: string | null;
  busy: boolean;
  available: boolean;
  onReload: () => void;
  onOpenTable: OpenTable;
  onQuery: (sql: string) => void;
  schema: string;
  table: string;
  fontFamily: string;
}) {
  const fkCols = useMemo(() => new Set((detail?.foreign_keys ?? []).flatMap((f) => f.from_columns)), [detail]);
  const th = "px-2.5 py-1.5 text-left font-semibold text-muted";
  const td = "px-2.5 py-1 align-top";
  const fkTarget = (schemaName: string, tableName: string, cols: string[]) => (
    <button className="text-accent hover:underline" onClick={() => onOpenTable(schemaName, tableName, { pin: true })} title="Open this table">
      {schemaName !== schema ? `${schemaName}.` : ""}
      {tableName}
      <span className="text-muted"> ({cols.join(", ")})</span>
    </button>
  );
  return (
    <div className="absolute inset-0 overflow-auto px-4 py-3 text-[12.5px]">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-[15px] font-semibold">{table}</span>
        {detail && <span className="rounded bg-panel2 px-1.5 py-0.5 text-[11px] text-muted uppercase">{detail.kind}</span>}
        {detail?.rows_est != null && <span className="text-xs text-muted">~{detail.rows_est.toLocaleString()} rows</span>}
        {detail?.size_bytes != null && <span className="text-xs text-muted">· {bytes(detail.size_bytes)}</span>}
        {detail?.engine && <span className="text-xs text-muted">· {detail.engine}</span>}
        {detail?.collation && <span className="text-xs text-muted">· {detail.collation}</span>}
        <span className="ml-auto flex gap-1.5">
          <Button className="h-7 text-xs" onClick={onReload} disabled={busy || !available}>
            {busy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Reload
          </Button>
        </span>
      </div>
      {detail?.comment && <p className="m-0 mb-3 text-xs text-muted">{detail.comment}</p>}
      {error && <div className="mb-3 rounded-md border border-[#5A2D33] bg-[#33232A] px-3 py-2 text-xs text-prod-fg">{error}</div>}
      {!detail && !error && <p className="text-xs text-muted">{available ? "Loading the structure…" : "Structure will load when the connection is active."}</p>}
      {detail && (
        <>
          <Section title={`Columns · ${detail.columns.length}`}>
            <table className="w-full border-collapse">
              <thead className="border-b border-line bg-panel">
                <tr>
                  <th className={clsx(th, "w-8")}>#</th>
                  <th className={th}>Name</th>
                  <th className={th}>Type</th>
                  <th className={th}>Null</th>
                  <th className={th}>Default</th>
                  <th className={th}>Extra</th>
                  <th className={th}>Comment</th>
                </tr>
              </thead>
              <tbody>
                {detail.columns.map((c, i) => (
                  <tr key={c.name} className="border-b border-[#232b3b] hover:bg-panel2">
                    <td className={clsx(td, "text-[#6B7690]")}>{i + 1}</td>
                    <td className={clsx(td, "font-medium")}>
                      <span className="flex items-center gap-1.5">
                        {c.key === "PRI" ? <KeyRound size={11} className="text-warn" aria-label="primary key" /> : c.key ? <KeyRound size={11} className="text-muted" aria-label="index" /> : <span className="w-[11px]" />}
                        {fkCols.has(c.name) && <Link2 size={11} className="text-accent" aria-label="foreign key" />}
                        {c.name}
                      </span>
                    </td>
                    <td className={clsx(td, "font-mono text-xs")} style={{ fontFamily }}>
                      {c.data_type}
                    </td>
                    <td className={td}>{c.nullable ? "yes" : <span className="text-muted">no</span>}</td>
                    <td className={clsx(td, "max-w-[260px] truncate font-mono text-xs text-muted")} title={c.default ?? ""} style={{ fontFamily }}>
                      {c.default ?? ""}
                    </td>
                    <td className={clsx(td, "text-xs text-muted")}>{c.extra ?? ""}</td>
                    <td className={clsx(td, "text-xs text-muted")}>{c.comment ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
          <Section title={`Indexes · ${detail.indexes.length}`}>
            {detail.indexes.length === 0 ? (
              <p className="m-0 px-2.5 py-2 text-xs text-muted">No indexes.</p>
            ) : (
              <table className="w-full border-collapse">
                <tbody>
                  {detail.indexes.map((ix) => (
                    <tr key={ix.name} className="border-b border-[#232b3b]">
                      <td className={clsx(td, "w-24 text-[11px] font-semibold text-muted")}>{ix.primary ? "PRIMARY" : ix.unique ? "UNIQUE" : "INDEX"}</td>
                      <td className={clsx(td, "font-medium")}>{ix.name}</td>
                      <td className={clsx(td, "font-mono text-xs")} style={{ fontFamily }}>
                        {ix.columns.join(", ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Section>
          <Section title={`Foreign keys · ${detail.foreign_keys.length}`}>
            {detail.foreign_keys.length === 0 ? (
              <p className="m-0 px-2.5 py-2 text-xs text-muted">This table points to no other table.</p>
            ) : (
              <table className="w-full border-collapse">
                <tbody>
                  {detail.foreign_keys.map((fk) => (
                    <tr key={fk.name} className="border-b border-[#232b3b]">
                      <td className={clsx(td, "font-medium")}>{fk.from_columns.join(", ")}</td>
                      <td className={td}>→ {fkTarget(fk.to_schema, fk.to_table, fk.to_columns)}</td>
                      <td className={clsx(td, "text-xs text-muted")}>
                        {fk.on_delete && `on delete ${fk.on_delete.toLowerCase()}`}
                        {fk.on_update && fk.on_update !== "NO ACTION" && ` · on update ${fk.on_update.toLowerCase()}`}
                      </td>
                      <td className={clsx(td, "text-xs text-[#6B7690]")}>{fk.name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Section>
          {detail.referenced_by.length > 0 && (
            <Section title={`Referenced by · ${detail.referenced_by.length}`}>
              <table className="w-full border-collapse">
                <tbody>
                  {detail.referenced_by.map((fk) => (
                    <tr key={`${fk.from_table}.${fk.name}`} className="border-b border-[#232b3b]">
                      <td className={td}>{fkTarget(fk.from_schema, fk.from_table, fk.from_columns)}</td>
                      <td className={clsx(td, "text-muted")}>→ {fk.to_columns.join(", ")}</td>
                      <td className={clsx(td, "text-xs text-[#6B7690]")}>{fk.name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          )}
          {detail.create_sql && (
            <Section
              title="CREATE code"
              right={
                <span className="flex gap-1.5">
                  <Button className="h-6 px-2 text-[11px]" onClick={() => void api.clipboardWrite(detail.create_sql ?? "")}>
                    <Copy size={11} /> Copy
                  </Button>
                  <Button className="h-6 px-2 text-[11px]" onClick={() => onQuery(detail.create_sql ?? "")}>
                    Open in Query
                  </Button>
                </span>
              }
            >
              <pre className="m-0 overflow-auto px-3 py-2 text-xs leading-relaxed whitespace-pre text-[#D3D9E4] select-text" style={{ fontFamily }}>
                {detail.create_sql}
              </pre>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

function Section({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="mb-4 overflow-hidden rounded-xl border border-line bg-term">
      <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-1.5 text-xs font-semibold text-muted">
        {title}
        {right && <span className="ml-auto">{right}</span>}
      </div>
      {children}
    </section>
  );
}
