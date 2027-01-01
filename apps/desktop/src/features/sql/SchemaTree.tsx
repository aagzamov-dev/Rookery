import { useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ChevronDown, ChevronRight, Columns3, Eye, Key, KeyRound, Layers3, Link2, ListTree, Loader2, RefreshCw, Search, Table2, X, type LucideIcon } from "lucide-react";
import type { SchemaTree as Tree } from "../../ipc/bindings/SchemaTree";
import type { TableInfo } from "../../ipc/bindings/TableInfo";
import { IconButton } from "../../ui/primitives";
import { useContextMenu, type MenuItem } from "../../ui/ContextMenu";
import type { Dialect } from "./split";

/** Quote a name only when it needs it. */
export function qid(name: string, d: Dialect): string {
  if (d === "mysql") return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) ? name : `\`${name.replace(/`/g, "``")}\``;
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

/** `schema.table` on Postgres (unless public), the table alone on MySQL (current database). */
export function tableRef(schema: string, table: string, d: Dialect): string {
  return d === "postgres" && schema !== "public" ? `${qid(schema, d)}.${qid(table, d)}` : qid(table, d);
}

/** A CREATE TABLE from what the tree knows (Postgres has no SHOW CREATE TABLE). */
export function createFor(schema: string, t: TableInfo, d: Dialect): string {
  const cols = t.columns.map((c) => `  ${qid(c.name, d)} ${c.data_type}${c.nullable ? "" : " NOT NULL"}${c.default != null ? ` DEFAULT ${c.default}` : ""}`);
  const pk = t.indexes.find((i) => i.primary);
  if (pk) cols.push(`  PRIMARY KEY (${pk.columns.map((c) => qid(c, d)).join(", ")})`);
  const idx = t.indexes
    .filter((i) => !i.primary)
    .map((i) => `CREATE ${i.unique ? "UNIQUE " : ""}INDEX ${qid(i.name, d)} ON ${tableRef(schema, t.name, d)} (${i.columns.join(", ")});`);
  return [`CREATE TABLE ${tableRef(schema, t.name, d)} (\n${cols.join(",\n")}\n);`, ...idx].join("\n");
}

interface Props {
  tree: Tree | null;
  loading: boolean;
  error: string | null;
  dialect: Dialect;
  system: boolean;
  requestsDisabled?: boolean;
  onSystem: (on: boolean) => void;
  onRefresh: () => void;
  /** Put SQL into the editor; `run` = also run it. */
  onSql: (sql: string, run: boolean) => void;
  onCopy: (text: string) => void;
  /** Open a table as a tab (single click: preview; double click: keep). */
  onOpen: (schema: string, table: string, opts?: { pin?: boolean }) => void;
  /** `schema.table` of the table tab on screen (highlighted). */
  activeKey: string | null;
}

const rowsLabel = (n: number | null) => (n == null ? "" : n >= 1000 ? `~${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : `~${n}`);
const relationKinds: Partial<Record<string, { icon: LucideIcon; label: string }>> = {
  table: { icon: Table2, label: "Table" },
  view: { icon: Eye, label: "View" },
  matview: { icon: Eye, label: "Materialized view" },
  partitioned: { icon: Layers3, label: "Partitioned table" },
  foreign: { icon: Link2, label: "Foreign table" },
};

const columnKeys: Partial<Record<string, { icon: LucideIcon; label: string }>> = {
  PRI: { icon: KeyRound, label: "Primary key" },
  UNI: { icon: Key, label: "Unique key" },
  MUL: { icon: ListTree, label: "Indexed column" },
};

const qualifiedName = (schema: string, table: string) => `${schema}.${table}`;

export function SchemaTree({ tree, loading, error, dialect, system, requestsDisabled, onSystem, onRefresh, onSql, onCopy, onOpen, activeKey }: Props) {
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<{ browse: Record<string, boolean>; search: Record<string, boolean> }>({ browse: {}, search: {} });
  const searchInput = useRef<HTMLInputElement>(null);
  const menu = useContextMenu();
  const q = filter.trim().toLowerCase();
  const scope = q ? "search" : "browse";
  const open = expanded[scope];

  const schemas = useMemo(() => {
    if (!tree) return [];
    if (!q) return tree.schemas;
    return tree.schemas
      .map((s) => ({
        ...s,
        tables: s.tables.filter((t) => qualifiedName(s.name, t.name).toLowerCase().includes(q) || t.columns.some((c) => c.name.toLowerCase().includes(q))),
      }))
      .filter((s) => s.tables.length > 0);
  }, [tree, q]);
  const single = tree?.schemas.length === 1;

  const toggle = (key: string, isOpen: boolean) =>
    setExpanded((current) => ({ ...current, [scope]: { ...current[scope], [key]: !isOpen } }));
  const changeFilter = (value: string) => {
    setFilter(value);
    setExpanded((current) => ({ ...current, search: {} }));
  };
  const clearSearch = () => {
    changeFilter("");
    searchInput.current?.focus();
  };

  const tableMenu = (schema: string, t: TableInfo): MenuItem[] => {
    const ref = tableRef(schema, t.name, dialect);
    return [
      { label: "Open", icon: <Table2 size={13} />, onClick: () => onOpen(schema, t.name, { pin: true }) },
      { kind: "separator" },
      { label: "Select top 100 in Query", disabled: requestsDisabled, onClick: () => onSql(`SELECT * FROM ${ref} LIMIT 100;`, true) },
      { label: "Count rows", disabled: requestsDisabled, onClick: () => onSql(`SELECT count(*) FROM ${ref};`, true) },
      { kind: "separator" },
      { label: "Insert column list", onClick: () => onSql(t.columns.map((c) => qid(c.name, dialect)).join(", "), false) },
      {
        label: "Show CREATE",
        disabled: dialect === "mysql" && requestsDisabled,
        onClick: () => (dialect === "mysql" ? onSql(`SHOW CREATE TABLE ${ref};`, true) : onSql(createFor(schema, t, dialect), false)),
      },
      { label: "Copy name", onClick: () => onCopy(ref) },
    ];
  };

  return (
    <nav aria-label="Database schema" className="flex h-full min-h-0 flex-col border-r border-line bg-panel">
      <div className="flex items-center gap-1 border-b border-line p-2">
        <div className="density-control flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-muted focus-within:border-accent-line">
          <Search size={14} className="shrink-0" aria-hidden />
          <input
            ref={searchInput}
            type="search"
            value={filter}
            onChange={(e) => changeFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.preventDefault();
                e.stopPropagation();
                clearSearch();
              }
            }}
            placeholder="Filter tables / columns"
            aria-label="Search schemas, tables, and columns"
            className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none placeholder:text-muted [&::-webkit-search-cancel-button]:hidden"
          />
          {filter && (
            <button type="button" aria-label="Clear schema search" title="Clear schema search" onClick={clearSearch} className="grid size-5 shrink-0 place-items-center rounded hover:bg-panel2 hover:text-text">
              <X size={13} aria-hidden />
            </button>
          )}
        </div>
        <IconButton label={loading ? "Reloading schema" : "Reload schema"} onClick={onRefresh} disabled={loading || requestsDisabled}>
          {loading ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <RefreshCw size={14} aria-hidden />}
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-1 text-xs">
        {error && <div role="alert" className="break-words px-2 py-2 text-prod-fg">{error}</div>}
        {!tree && !error && loading && <div role="status" className="px-2 py-2 text-muted">Loading schema…</div>}
        {tree && !tree.database && dialect === "mysql" && <div className="px-3 py-2 text-xs text-muted">No database selected. Pick one in the toolbar.</div>}
        {schemas.map((s) => {
          const sk = `s:${s.name}`;
          const sOpen = single || (open[sk] ?? (s.name === "public" || !!q));
          return (
            <div key={s.name}>
              {!single && (
                <button type="button" onClick={() => toggle(sk, sOpen)} aria-expanded={sOpen} title={s.name} className="flex min-h-7 w-full items-center gap-1.5 rounded px-1.5 text-left text-muted hover:bg-panel2 hover:text-text focus-visible:outline-accent">
                  {sOpen ? <ChevronDown size={14} className="shrink-0" aria-hidden /> : <ChevronRight size={14} className="shrink-0" aria-hidden />}
                  <Layers3 size={14} className="shrink-0" aria-hidden />
                  <span className="truncate font-medium">{s.name}</span>
                  <span className="ml-auto text-[11px] tabular-nums">{s.tables.length}</span>
                </button>
              )}
              {sOpen &&
                s.tables.map((t) => {
                  const name = qualifiedName(s.name, t.name);
                  const tk = JSON.stringify([s.name, t.name]);
                  const tOpen = open[tk] ?? (!!q && !name.toLowerCase().includes(q));
                  const current = activeKey === tk;
                  const { icon: RelationIcon, label: relationLabel } = relationKinds[t.kind] ?? { icon: Table2, label: "Table" };
                  return (
                    <div key={t.name}>
                      <div
                        onContextMenu={menu.open(() => tableMenu(s.name, t))}
                        className={clsx(
                          "flex min-h-6 w-full items-center rounded hover:bg-panel2",
                          !single && "pl-4",
                          current && "bg-accent-bg hover:bg-accent-bg",
                        )}
                      >
                        <button
                          type="button"
                          aria-label={tOpen ? `Hide columns of ${t.name}` : `Show columns of ${t.name}`}
                          aria-expanded={tOpen}
                          title={tOpen ? "Hide columns" : "Show columns"}
                          onClick={() => toggle(tk, tOpen)}
                          className="grid size-6 shrink-0 place-items-center rounded text-muted hover:bg-panel2 hover:text-text focus-visible:outline-accent"
                        >
                          {tOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                        </button>
                        <button
                          type="button"
                          aria-current={current || undefined}
                          title={`${relationLabel} ${name} · Click to preview · Double-click or Enter to keep open · Right-click for actions`}
                          onClick={() => onOpen(s.name, t.name)}
                          onDoubleClick={() => onOpen(s.name, t.name, { pin: true })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              if (!e.repeat) onOpen(s.name, t.name, { pin: true });
                            }
                          }}
                          className="flex min-h-6 min-w-0 flex-1 items-center gap-1.5 rounded pr-1.5 text-left focus-visible:outline-accent"
                        >
                          <RelationIcon size={14} className={clsx("shrink-0", current ? "text-accent" : "text-muted")} aria-hidden />
                          <span className="truncate">{t.name}</span>
                          {t.rows_est != null && (
                            <span className="ml-auto shrink-0 text-[11px] text-muted tabular-nums" title={`Estimated rows: ${t.rows_est.toLocaleString()}`}>
                              {rowsLabel(t.rows_est)}
                            </span>
                          )}
                        </button>
                      </div>
                      {tOpen && (
                        <div className={clsx("pb-1", single ? "pl-6" : "pl-10")}>
                          {t.columns.map((c) => {
                            const key = c.key ? columnKeys[c.key] : undefined;
                            const ColumnIcon = key?.icon ?? Columns3;
                            const type = `${c.data_type}${c.nullable ? "" : " NOT NULL"}${c.default != null ? ` DEFAULT ${c.default}` : ""}`;
                            return (
                              <div key={c.name} className="flex min-h-6 items-center gap-1.5 pr-1.5" title={`${c.name} · ${type}${key ? ` · ${key.label}` : ""}`}>
                                <ColumnIcon size={14} className={clsx("shrink-0", c.key === "PRI" ? "text-warn" : "text-muted")} role={key ? "img" : undefined} aria-hidden={!key} aria-label={key?.label} />
                                <span className={clsx("truncate", c.key && "font-medium")}>{c.name}</span>
                                <span className="ml-auto truncate font-mono text-[11px] text-muted">{c.data_type}</span>
                              </div>
                            );
                          })}
                          {t.indexes.length > 0 && (
                            <div className="mt-1 text-[11px] text-muted">
                              {t.indexes.map((i) => {
                                const IndexIcon = i.primary ? KeyRound : i.unique ? Key : ListTree;
                                const label = i.primary ? "Primary key" : i.unique ? "Unique index" : "Index";
                                return (
                                  <div key={i.name} className="flex min-h-6 items-center gap-1.5 pr-1.5" title={`${label} ${i.name} (${i.columns.join(", ")})`}>
                                    <IndexIcon size={14} className="shrink-0" role="img" aria-label={label} />
                                    <span className="truncate">{i.name} ({i.columns.join(", ")})</span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          );
        })}
        {tree && schemas.length === 0 && !error && (dialect !== "mysql" || tree.database) && (
          <div role="status" className="px-2 py-2 text-muted">{q ? "No matching schemas, tables, or columns" : "No tables"}</div>
        )}
      </div>
      <label className="flex items-center gap-2 border-t border-line px-3 py-1.5 text-[11px] text-muted">
        <input type="checkbox" checked={system} disabled={requestsDisabled} onChange={(e) => onSystem(e.target.checked)} /> Show system {dialect === "mysql" ? "databases" : "schemas"}
      </label>
      {menu.node}
    </nav>
  );
}
