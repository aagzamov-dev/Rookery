import { useRef } from "react";
import clsx from "clsx";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { FileEntry } from "../../ipc/bindings/FileEntry";

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const columns = [
  { key: "name", label: "Name", initial: 200, min: 112, alignRight: false },
  { key: "size", label: "Size", initial: 80, min: 64, alignRight: true },
  { key: "mtime", label: "Modified", initial: 112, min: 88, alignRight: true },
  { key: "mode", label: "Permissions", initial: 112, min: 100, alignRight: false },
] as const;

type Column = typeof columns[number];
type ColumnKey = Column["key"];
export type FileSort = { key: ColumnKey; direction: "ascending" | "descending" };
export type FileColumnWidths = Partial<Record<ColumnKey, number>>;

export function sortEntries(entries: FileEntry[], sort: FileSort): FileEntry[] {
  const { key, direction } = sort;
  return [...entries].sort((a, b) => {
    const byFolder = Number(b.kind === "dir") - Number(a.kind === "dir");
    if (byFolder) return byFolder;
    const byName = nameCollator.compare(a.name, b.name);
    const value = key === "name" ? byName : (a[key] ?? -1) - (b[key] ?? -1);
    return (direction === "ascending" ? value : -value) || byName;
  });
}

export function columnLayout(widths: FileColumnWidths) {
  const widthsInOrder = columns.map((column) => widths[column.key] ?? column.initial);
  const actionsWidth = 144;
  return {
    gridTemplateColumns: [
      ...widthsInOrder.map((width, i) => i === 0 && widths.name == null ? `minmax(${width}px,1fr)` : `${width}px`),
      widths.name == null ? `${actionsWidth}px` : `minmax(${actionsWidth}px,1fr)`,
    ].join(" "),
    minWidth: widthsInOrder.reduce((sum, width) => sum + width, actionsWidth),
  };
}

const maximumWidth = 1600;

function ResizeColumn({ column, width, onResize }: { column: Column; width: number; onResize: (width: number) => void }) {
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const resize = (size: number) => onResize(Math.min(maximumWidth, Math.max(column.min, size)));

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={`Resize ${column.label} column`}
      aria-valuemin={column.min}
      aria-valuemax={maximumWidth}
      aria-valuenow={width}
      className="absolute inset-y-1 right-0 w-2 cursor-col-resize touch-none rounded-sm after:absolute after:inset-y-1 after:right-0 after:border-r after:border-line hover:after:border-accent focus-visible:after:border-accent"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointerId: e.pointerId, x: e.clientX, width: e.currentTarget.parentElement?.offsetWidth || width };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (start?.pointerId === e.pointerId) resize(start.width + e.clientX - start.x);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const current = e.currentTarget.parentElement?.offsetWidth || width;
        resize(current + (e.key === "ArrowRight" ? 8 : -8));
      }}
    />
  );
}

export function FileColumnHeader({ sort, widths, height, onSort, onResize }: {
  sort: FileSort;
  widths: FileColumnWidths;
  height: number;
  onSort: (key: ColumnKey) => void;
  onResize: (key: ColumnKey, width: number) => void;
}) {
  return (
    <div role="row" aria-rowindex={1} className="sticky top-0 z-10 grid border-b border-line bg-bg text-xs font-medium text-muted" style={{ ...columnLayout(widths), height }}>
      {columns.map((column) => {
        const direction = sort.key === column.key ? sort.direction : undefined;
        const SortIcon = direction === "descending" ? ArrowDown : ArrowUp;
        return (
          <div key={column.key} role="columnheader" aria-sort={direction} className="relative grid min-w-0 pr-2">
            <button type="button" aria-label={`Sort by ${column.label}`} onClick={() => onSort(column.key)}
              className={clsx("flex min-w-0 items-center gap-1 rounded px-2 hover:bg-panel2 hover:text-text", column.alignRight && "justify-end", direction && "text-text")}>
              <span className="truncate">{column.label}</span>
              {direction && <SortIcon size={12} className="flex-none text-accent" aria-hidden="true" />}
            </button>
            <ResizeColumn column={column} width={widths[column.key] ?? column.initial} onResize={(width) => onResize(column.key, width)} />
          </div>
        );
      })}
      <div role="columnheader" aria-label="File actions" />
    </div>
  );
}
