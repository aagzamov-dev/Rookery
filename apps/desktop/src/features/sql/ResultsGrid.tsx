import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, Braces, ChevronsUpDown, Copy, Eye, Link2, MoreHorizontal, Pencil } from "lucide-react";
import { api } from "../../ipc/api";
import type { ResultColumn } from "../../ipc/bindings/ResultColumn";
import type { SortKey } from "../../ipc/bindings/SortKey";
import { useContextMenu, type MenuItem } from "../../ui/ContextMenu";
import type { SqlResultSet } from "../../stores/sql";
import { numericColumns, toCsv, toTsv } from "./csv";
import { CellValueDialog } from "./CellValueDialog";
import { useKeys } from "../../stores/keys";
import { formatChord, isMac } from "../../keys/chord";
import { useVault } from "../../stores/vault";
import { useSpacingExtra } from "../../ui/spacing";

const NUM_W = 48;
const PREVIEW_LIMIT = 200;
const MIN_W = 48;
const MAX_W = 900;
const RESIZE_STEP = 16;
const NUMERIC_TYPE = /^(?:smallint|bigint|integer|int[248]?|smallserial|bigserial|serial[248]?|numeric|decimal|real|double precision|float[48]?|money|bit(?: varying)?)(?:\s*\([^)]*\))?$/i;
const fitWidth = (width: number) => Math.round(Math.min(MAX_W, Math.max(MIN_W, width)));

/** Estimate a comfortable width from the header and the first 100 rows. */
function autoWidth(name: string, rows: (string | null)[][], column: number, headerIconCount: number): number {
  let chars = name.length + 2 * headerIconCount;
  for (let r = 0; r < rows.length && r < 100; r++) {
    const value = rows[r][column];
    const length = value == null ? 4 : value.length || "Empty string".length;
    chars = Math.max(chars, Math.min(48, length));
  }
  return Math.round(Math.min(360, Math.max(64, chars * 7.4 + 36)));
}

function preview(value: string | null): string {
  if (value == null) return "NULL";
  if (value === "") return "Empty string";
  const line = value.slice(0, PREVIEW_LIMIT).replace(/\r\n|\r|\n/g, " ↵ ").replace(/\t/g, " ⇥ ");
  return value.length > PREVIEW_LIMIT ? `${line}…` : line;
}

export interface DataGridProps {
  columns: ResultColumn[];
  rows: (string | null)[][];
  fontFamily: string;
  /** Visible column indexes in display order (default: all). */
  order?: number[];
  /** Width per column name (overrides the automatic width). */
  widths?: Record<string, number>;
  onWidth?: (name: string, width: number) => void;
  /** Header click sorts; shift-click adds a second key. */
  sort?: SortKey[];
  onSort?: (name: string, add: boolean) => void;
  /** Drag a header onto another (display positions). */
  onReorder?: (from: number, to: number) => void;
  headerMenu?: (col: number) => MenuItem[];
  /** Additional cell actions, such as filters and foreign-key navigation. */
  cellMenu?: (row: number, col: number) => MenuItem[];
  selected?: { r: number; c: number } | null;
  onSelect?: (cell: { r: number; c: number }) => void;
  /** Columns that point to another table (shown with a link mark). */
  linked?: Set<string>;
  /** Below the last row (e.g. "Load more"). */
  footer?: ReactNode;
  empty?: string;
  valueTitle?: string;
  rowIdentity?: (row: (string | null)[], column: string) => string;
  prod?: boolean;
  columnType?: (column: string) => string;
  nullable?: (column: string) => boolean;
  editReason?: (row: (string | null)[], column: string) => string | null;
  onSaveCell?: (row: (string | null)[], column: string, value: string | null) => Promise<void>;
}

/** Virtualised grid: only the visible rows are in the DOM. */
export function DataGrid(p: DataGridProps) {
  const { columns: cols, rows, fontFamily, columnType } = p;
  const scroller = useRef<HTMLDivElement>(null);
  const gridId = useId();
  const instructionsId = `${gridId}-instructions`;
  const cellId = (row: number, col: number) => `${gridId}-${row}-${col}`;
  const [ownSel, setOwnSel] = useState<{ r: number; c: number } | null>(null);
  const sel = p.selected !== undefined ? p.selected : ownSel;
  const select = (cell: { r: number; c: number }) => {
    setOwnSel(cell);
    p.onSelect?.(cell);
  };
  const [live, setLive] = useState<{ name: string; w: number } | null>(null); // width while dragging
  const dragFrom = useRef<number | null>(null);
  const stopResize = useRef<(() => void) | null>(null);
  useEffect(() => () => stopResize.current?.(), []);
  const menu = useContextMenu("w-max max-w-[min(360px,calc(100vw-16px))] [&_[role=menuitem]>span:first-child]:shrink-0 [&_[role=menuitem]>span:last-child]:min-w-0 [&_[role=menuitem]>span:last-child]:truncate");
  const [viewer, setViewer] = useState<{ row: (string | null)[]; column: ResultColumn; index: number; identity: string; edit: boolean; save?: (value: string | null) => Promise<void> } | null>(null);
  const editBinding = useKeys((s) => s.bindings["sql.editCell"][0]);
  const shortcut = editBinding ? formatChord(editBinding) : "";
  const copyShortcut = formatChord(isMac ? "Meta+C" : "Ctrl+C");
  const unlocked = useVault((s) => !!s.status?.unlocked);
  const order = useMemo(() => p.order ?? cols.map((_, i) => i), [p.order, cols]);
  const editReason = (row: (string | null)[], column: string) => !p.onSaveCell ? "Query results are read-only. Open the table to edit a value." : p.editReason?.(row, column) ?? null;
  const openValue = (r: number, c: number, edit = false) => {
    if (!unlocked || !rows[r] || !cols[c] || !order.includes(c) || (edit && editReason(rows[r], cols[c].name))) return;
    const row = [...rows[r]];
    const column = cols[c];
    const save = p.onSaveCell;
    setViewer({ row, column, index: c, identity: p.rowIdentity?.(row, column.name) || `Result row ${r + 1}`, edit, save: save ? (value) => save(row, column.name, value) : undefined });
  };
  useEffect(() => {
    const grid = scroller.current;
    const edit = () => { if (sel && document.activeElement === grid) openValue(sel.r, sel.c, true); };
    grid?.addEventListener("sql-edit-cell", edit);
    return () => grid?.removeEventListener("sql-edit-cell", edit);
  });

  const types = useMemo(() => cols.map((c) => columnType?.(c.name) || c.type_name), [cols, columnType]);
  const numeric = useMemo(() => numericColumns(cols.map((c, i) => c.numeric || NUMERIC_TYPE.test(types[i])), rows), [cols, rows, types]);
  const jsonColumns = useMemo(() => types.map((type) => /^jsonb?$/i.test(type)), [types]);
  const auto = useMemo(() => cols.map((c, i) => {
    const headerIcons = Number(jsonColumns[i]) + Number(p.linked?.has(c.name) ?? false);
    return autoWidth(c.name, rows, i, headerIcons);
  }), [cols, rows, jsonColumns, p.linked]);
  const width = (i: number) => live?.name === cols[i].name ? live.w : fitWidth(p.widths?.[cols[i].name] ?? auto[i]);
  const total = NUM_W + order.reduce((a, i) => a + width(i), 0);

  const spacingExtra = useSpacingExtra();
  const rowHeight = 24 + spacingExtra;
  const headerHeight = rowHeight + 2;
  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 20,
    // Row positions start below the sticky header, outside the virtualizer's measurements.
    scrollPaddingEnd: headerHeight,
  });
  useLayoutEffect(() => v.measure(), [v, rowHeight]);
  const virtualRows = v.getVirtualItems();
  const selectedPosition = sel && rows[sel.r] ? order.indexOf(sel.c) : -1;
  const activeId = sel && selectedPosition >= 0 && virtualRows.some((item) => item.index === sel.r)
    ? cellId(sel.r, sel.c)
    : undefined;

  const copy = (text: string) => { void api.clipboardWrite(text); scroller.current?.focus({ preventScroll: true }); };
  const names = cols.map((c) => c.name);
  const baseMenu = (r: number, c: number): MenuItem[] => [
    { label: "View full value", icon: <Eye size={13} />, onClick: () => openValue(r, c) },
    { label: `Copy value (${copyShortcut})`, icon: <Copy size={13} />, onClick: () => copy(rows[r][c] ?? "") },
    { label: `Edit value${shortcut ? ` (${shortcut})` : ""}`, icon: <Pencil size={13} />, disabled: !!editReason(rows[r], cols[c].name), onClick: () => openValue(r, c, true) },
    { kind: "separator" },
    { label: "Copy row", onClick: () => copy(toTsv([rows[r]])) },
    { label: "Copy column", onClick: () => copy(rows.map((x) => x[c] ?? "").join("\n")) },
    { kind: "separator" as const },
    { label: "Copy all as CSV", onClick: () => copy(toCsv(names, rows)) },
    { label: "Copy all for a spreadsheet (TSV)", onClick: () => copy(toTsv([names, ...rows])) },
  ];
  const cellMenu = (r: number, c: number): MenuItem[] => [...baseMenu(r, c), ...(p.cellMenu?.(r, c) ?? [])];

  const startResize = (e: React.PointerEvent, i: number) => {
    if (e.button !== 0 || stopResize.current) return;
    e.preventDefault();
    e.stopPropagation();
    const { pointerId, clientX } = e;
    const initialWidth = width(i);
    const name = cols[i].name;
    const resizedWidth = (event: PointerEvent) => fitWidth(initialWidth + event.clientX - clientX);
    const move = (event: PointerEvent) => {
      if (event.pointerId === pointerId) setLive({ name, w: resizedWidth(event) });
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", cancel);
      stopResize.current = null;
    };
    const cancel = () => {
      cleanup();
      setLive(null);
    };
    const finish = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      cancel();
      const updated = resizedWidth(event);
      if (event.type === "pointerup" && updated !== initialWidth) p.onWidth?.(name, updated);
    };
    stopResize.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", cancel);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget || !rows.length || !order.length) return;
    if (sel && selectedPosition >= 0) {
      if (e.key === "Enter") { e.preventDefault(); openValue(sel.r, sel.c); return; }
      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        e.preventDefault();
        scroller.current?.querySelector<HTMLButtonElement>(`[data-cell-menu="${sel.r}:${sel.c}"]`)?.click();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.code === "KeyC") {
        e.preventDefault();
        copy(rows[sel.r][sel.c] ?? "");
        return;
      }
    }
    let row = selectedPosition >= 0 ? sel!.r : 0;
    let pos = Math.max(0, selectedPosition);
    const step = selectedPosition >= 0 ? 1 : 0;
    switch (e.key) {
      case "ArrowDown": row = Math.min(rows.length - 1, row + step); break;
      case "ArrowUp": row = Math.max(0, row - step); break;
      case "ArrowRight": pos = Math.min(order.length - 1, pos + step); break;
      case "ArrowLeft": pos = Math.max(0, pos - step); break;
      default: return;
    }
    e.preventDefault();
    select({ r: row, c: order[pos] });
    v.scrollToIndex(row);
    const left = NUM_W + order.slice(0, pos).reduce((offset, i) => offset + width(i), 0);
    const right = left + width(order[pos]);
    const grid = e.currentTarget;
    if (left < grid.scrollLeft || width(order[pos]) >= grid.clientWidth) grid.scrollLeft = left;
    else if (right > grid.scrollLeft + grid.clientWidth) grid.scrollLeft = right - grid.clientWidth;
  };

  const statusRow = rows.length === 0 || !!p.footer;
  const sortKeys = p.sort ?? [];
  return (
    <div ref={scroller} data-sql-grid tabIndex={0} role="grid"
      aria-label={p.valueTitle ? `${p.valueTitle} rows` : "SQL results"}
      aria-describedby={instructionsId}
      aria-colcount={order.length + 1}
      aria-rowcount={rows.length + 1 + Number(statusRow)}
      aria-activedescendant={activeId}
      aria-readonly={!p.onSaveCell}
      className="relative isolate h-full overflow-auto bg-term outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent-line"
      style={{ fontFamily }}
      onKeyDown={onKey}
      onCopy={(e) => {
        if (e.target !== e.currentTarget || !sel || selectedPosition < 0) return;
        e.preventDefault();
        e.clipboardData.setData("text/plain", rows[sel.r][sel.c] ?? "");
        copy(rows[sel.r][sel.c] ?? "");
      }}
    >
      <span id={instructionsId} className="sr-only">
        Use arrow keys to select a cell, Enter to view, {copyShortcut} to copy, and Shift+F10 for actions.
        {p.onSaveCell && shortcut ? ` Press ${shortcut} to edit when available.` : ""}
      </span>
      <div role="presentation" style={{ width: total, minWidth: "100%" }}>
        <div role="row" aria-rowindex={1} className="sticky top-0 z-10 flex border-b border-line bg-panel text-xs" style={{ height: headerHeight }}>
          <div role="columnheader" aria-label="Row number" className="flex flex-none items-center justify-end border-r border-line px-2 text-muted" style={{ width: NUM_W }}>#</div>
          {order.map((i, pos) => {
            const c = cols[i];
            const sortAt = sortKeys.findIndex((key) => key.column === c.name);
            const sortKey = sortKeys[sortAt];
            const direction = sortKey ? (sortKey.desc ? "descending" : "ascending") : undefined;
            const sortDescription = direction ? `, ${direction}${sortKeys.length > 1 ? `, priority ${sortAt + 1}` : ""}` : "";
            const title = [
              c.name,
              types[i],
              p.onSort && "Click to sort · Shift+click or Shift+Enter to add a sort key",
              p.onReorder && "Drag to move column",
            ].filter(Boolean).join("\n");
            const headerClass = clsx(
              "flex h-full w-full min-w-0 items-center gap-1 pr-7 pl-2 text-xs font-medium",
              numeric[i] && "justify-end text-right",
            );
            const label = (
              <>
                {p.linked?.has(c.name) && <Link2 size={12} className="shrink-0 text-muted" aria-label="Foreign key" />}
                {jsonColumns[i] && <Braces size={12} className="shrink-0 text-muted" aria-label="JSON" />}
                <span className="truncate">{c.name}</span>
              </>
            );
            return (
              <div
                key={c.name + i}
                role="columnheader"
                aria-colindex={pos + 2}
                aria-sort={sortAt === 0 ? direction : undefined}
                draggable={!!p.onReorder}
                onDragStart={(e) => {
                  dragFrom.current = pos;
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => { dragFrom.current = null; }}
                onDragOver={(e) => p.onReorder && e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragFrom.current != null && dragFrom.current !== pos) p.onReorder?.(dragFrom.current, pos);
                  dragFrom.current = null;
                }}
                onContextMenu={p.headerMenu ? menu.open(() => p.headerMenu!(i)) : undefined}
                title={title}
                className="relative flex-none border-r border-line text-text select-none"
                style={{ width: width(i) }}
              >
                {p.onSort ? (
                  <button
                    type="button"
                    aria-label={`Sort by ${c.name}${sortDescription}`}
                    onClick={(e) => p.onSort?.(c.name, e.shiftKey)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || !e.shiftKey) return;
                      e.preventDefault();
                      if (!e.repeat) p.onSort?.(c.name, true);
                    }}
                    className={clsx(headerClass, "group/sort cursor-pointer hover:bg-panel2 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-accent-line")}
                  >
                    {label}
                    <span aria-hidden="true" className={clsx(
                      "absolute inset-y-0 right-1 flex w-5 items-center justify-center text-[10px] tabular-nums",
                      sortKey ? "text-accent" : "invisible text-muted group-hover/sort:visible group-focus-visible/sort:visible",
                    )}>
                      {sortKey ? (sortKey.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />) : <ChevronsUpDown size={12} />}
                      {sortKey && sortKeys.length > 1 && sortAt + 1}
                    </span>
                  </button>
                ) : <div className={headerClass}>{label}</div>}
                {p.onWidth && (
                  <span
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label={`Resize ${c.name} column`}
                    aria-valuemin={MIN_W}
                    aria-valuemax={MAX_W}
                    aria-valuenow={width(i)}
                    aria-valuetext={`${width(i)} pixels`}
                    title="Drag or use arrow keys to resize · Double-click to fit"
                    onPointerDown={(e) => startResize(e, i)}
                    onDoubleClick={() => p.onWidth?.(c.name, auto[i])}
                    onKeyDown={(e) => {
                      const direction = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                      if (!direction) return;
                      e.preventDefault();
                      p.onWidth?.(c.name, fitWidth(width(i) + direction * RESIZE_STEP));
                    }}
                    className="absolute inset-y-0 right-0 z-10 w-2 cursor-col-resize touch-none hover:bg-accent-line focus-visible:bg-accent-line focus-visible:outline-none"
                  />
                )}
              </div>
            );
          })}
        </div>
        <div role="rowgroup" className="relative text-xs" style={{ height: v.getTotalSize() }}>
          {virtualRows.map((it) => {
            const row = rows[it.index];
            return (
              <div key={it.key} role="row" aria-rowindex={it.index + 2} className="absolute left-0 flex w-full border-b border-line/60 hover:bg-panel2" style={{ top: 0, height: rowHeight, transform: `translateY(${it.start}px)` }}>
                <div role="rowheader" className="flex flex-none items-center justify-end border-r border-line/60 px-2 text-muted tabular-nums" style={{ width: NUM_W }}>
                  {it.index + 1}
                </div>
                {order.map((c, pos) => {
                  const val = row[c];
                  const selected = sel?.r === it.index && sel.c === c;
                  const cellWidth = width(c);
                  return (
                    <div
                      key={c}
                      id={cellId(it.index, c)}
                      role="gridcell"
                      aria-colindex={pos + 2}
                      aria-selected={selected}
                      title={val != null && val.length * 7.4 > cellWidth - 36 ? val.slice(0, 2000) : undefined}
                      onMouseDown={(e) => { if (e.button !== 0) return; e.preventDefault(); select({ r: it.index, c }); scroller.current?.focus({ preventScroll: true }); }}
                      onDoubleClick={() => openValue(it.index, c)}
                      onContextMenu={(e) => {
                        select({ r: it.index, c });
                        menu.open(cellMenu(it.index, c))(e);
                      }}
                      className={clsx(
                        "group/cell relative flex flex-none items-center border-r border-line/60 pr-7 pl-2",
                        numeric[c] && "justify-end text-right tabular-nums",
                        (val == null || val === "") && "text-muted",
                        selected && "bg-accent-bg outline outline-1 -outline-offset-1 outline-accent-line",
                      )}
                      style={{ width: cellWidth }}
                    >
                      <span className="overflow-hidden text-ellipsis whitespace-pre">{preview(val)}</span>
                      <button
                        type="button"
                        data-cell-menu={`${it.index}:${c}`}
                        tabIndex={-1}
                        aria-haspopup="menu"
                        aria-label={`Actions for ${cols[c].name}, row ${it.index + 1}`}
                        title={p.onSaveCell ? "View, copy, or edit value (Shift+F10)" : "View or copy value (Shift+F10)"}
                        onMouseDown={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          select({ r: it.index, c });
                          menu.below(() => cellMenu(it.index, c))(e);
                        }}
                        className={clsx("absolute inset-y-px right-px flex w-6 items-center justify-center rounded-sm text-muted hover:bg-panel hover:text-text group-hover/cell:visible", selected ? "visible" : "invisible")}
                      ><MoreHorizontal size={14} /></button>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        {statusRow && (
          <div role="row" aria-rowindex={rows.length + 2}>
            <div role="gridcell" aria-colspan={order.length + 1}>
              {rows.length === 0 && <div className="px-3 py-3 text-xs text-muted">{p.empty ?? "No rows."}</div>}
              {p.footer}
            </div>
          </div>
        )}
      </div>
      {menu.node}
      {viewer && unlocked && <CellValueDialog
        title={`${p.valueTitle ? `${p.valueTitle} · ` : ""}${viewer.column.name}`}
        identity={viewer.identity}
        original={viewer.row[viewer.index]}
        type={columnType?.(viewer.column.name) || viewer.column.type_name}
        nullable={p.nullable?.(viewer.column.name) ?? true}
        edit={viewer.edit}
        editReason={editReason(viewer.row, viewer.column.name)}
        prod={!!p.prod}
        shortcut={shortcut}
        fontFamily={fontFamily}
        onSave={viewer.save}
        onClose={() => { setViewer(null); scroller.current?.focus(); }}
      />}
    </div>
  );
}

/** Query tab results: the grid with its default behaviour. */
export function ResultsGrid({ set, fontFamily }: { set: SqlResultSet; fontFamily: string }) {
  return <DataGrid columns={set.columns ?? []} rows={set.rows} fontFamily={fontFamily} />;
}
