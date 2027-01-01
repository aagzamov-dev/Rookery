import { useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowDown, ArrowUp, ChevronRight } from "lucide-react";
import type { Container } from "../../ipc/bindings/Container";
import { isProblem, statsFor, type HostDocker } from "../../stores/docker";

const columns = [
  { key: "name", label: "Name", initial: 160, min: 100 },
  { key: "image", label: "Image", initial: 120, min: 80 },
  { key: "status", label: "Status", initial: 114, min: 96 },
  { key: "cpu", label: "CPU", initial: 64, min: 52 },
  { key: "memory", label: "Memory", initial: 88, min: 80 },
] as const;
type Column = typeof columns[number];
type ColumnKey = Column["key"];
type Sort = { key: ColumnKey; direction: "ascending" | "descending" };
export type ContainerFilter = "all" | "running" | "stopped" | "problems";

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const maxColumnWidth = 1600;
const actionsWidth = 164;

const stateLabels: Record<string, string> = {
  running: "Running", exited: "Stopped", restarting: "Restarting", paused: "Paused", created: "Created", dead: "Dead",
};

function statusText(container: Container): string {
  const state = stateLabels[container.state] ?? container.state;
  if (container.state === "exited") {
    const exitCode = /^Exited \((-?\d+)\)/.exec(container.status)?.[1];
    return exitCode === undefined ? state : `${state} (${exitCode})`;
  }
  return container.health ? `${state} · ${container.health}` : state;
}

function memoryBytes(usage: string): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([KMGTPE]?)(i?)B\b/i.exec(usage);
  if (!match) return undefined;
  const power = match[2] ? "KMGTPE".indexOf(match[2].toUpperCase()) + 1 : 0;
  return Number(match[1]) * (match[3] ? 1024 : 1000) ** power;
}

function sortValue(container: Container, key: ColumnKey, docker: HostDocker | undefined): string | number | undefined {
  switch (key) {
    case "name": return container.name;
    case "image": return container.image;
    case "status": return statusText(container);
    case "cpu": return container.state === "running" ? statsFor(docker, container)?.cpu_pct : undefined;
    case "memory": return container.state === "running" ? memoryBytes(statsFor(docker, container)?.mem_usage ?? "") : undefined;
  }
}

function ResizeColumn({ column, width, onResize }: { column: Column; width: number; onResize: (width: number) => void }) {
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const resize = (value: number) => onResize(Math.min(maxColumnWidth, Math.max(column.min, value)));
  return (
    <div
      role="separator"
      aria-label={`Resize ${column.label} column`}
      aria-orientation="vertical"
      aria-valuemin={column.min}
      aria-valuemax={maxColumnWidth}
      aria-valuenow={width}
      tabIndex={0}
      className="absolute inset-y-1 right-0 w-2 cursor-col-resize touch-none rounded-sm after:absolute after:inset-y-1 after:right-0 after:border-r after:border-line hover:after:border-accent focus-visible:after:border-accent"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, x: event.clientX, width: event.currentTarget.parentElement?.offsetWidth || width };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId === event.pointerId) resize(start.width + event.clientX - start.x);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const current = event.currentTarget.parentElement?.offsetWidth || width;
        resize(current + (event.key === "ArrowRight" ? 8 : -8));
      }}
    />
  );
}

export function ContainerTable({ docker, containers, filter, query, selected, onSelect, onReset, actions }: {
  docker: HostDocker;
  containers: Container[];
  filter: ContainerFilter;
  query: string;
  selected: string | null;
  onSelect: (container: Container) => void;
  onReset: () => void;
  actions: (container: Container) => ReactNode;
}) {
  const [sort, setSort] = useState<Sort>({ key: "name", direction: "ascending" });
  const [widths, setWidths] = useState<Partial<Record<ColumnKey, number>>>({});
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const needle = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const byProject = new Map<string | null, Container[]>();
    for (const container of containers) {
      if (filter === "running" && container.state !== "running") continue;
      if (filter === "stopped" && container.state === "running") continue;
      if (filter === "problems" && !isProblem(container)) continue;
      const project = container.project;
      if (needle && ![container.name, container.image, project ?? ""].some((value) => value.toLowerCase().includes(needle))) continue;
      const group = byProject.get(project);
      if (group) group.push(container);
      else byProject.set(project, [container]);
    }
    return [...byProject.entries()].sort(([a], [b]) => a === null ? 1 : b === null ? -1 : nameCollator.compare(a, b));
  }, [containers, filter, needle]);

  // Refresh the row order with each stats sample only when a metric sets the order.
  const sortMetrics = sort.key === "cpu" || sort.key === "memory" ? docker : undefined;
  const sortedGroups = useMemo(() => groups.map(([project, list]) => {
    const rows = list.map((container) => ({ container, value: sortValue(container, sort.key, sortMetrics) }));
    rows.sort((a, b) => {
      if (a.value === undefined && b.value !== undefined) return 1;
      if (b.value === undefined && a.value !== undefined) return -1;
      const byValue = typeof a.value === "number" && typeof b.value === "number"
        ? a.value - b.value
        : nameCollator.compare(String(a.value ?? ""), String(b.value ?? ""));
      return (sort.direction === "ascending" ? byValue : -byValue) || nameCollator.compare(a.container.name, b.container.name);
    });
    return { project, rows };
  }), [groups, sort, sortMetrics]);

  const toggleGroup = (project: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(project)) next.delete(project);
      else next.add(project);
      return next;
    });
  };
  const minWidth = columns.reduce((total, column) => total + (widths[column.key] ?? column.initial), actionsWidth);

  return (
    <div className="min-h-0 flex-1 overflow-auto" aria-label="Container table scroll area" role="region" tabIndex={0}>
      <table aria-label="Docker containers" className="w-full table-fixed border-separate border-spacing-0 text-xs" style={{ minWidth }}>
        <colgroup>
          {columns.map((column) => (
            <col key={column.key} style={{ width: column.key === "name" ? widths.name : widths[column.key] ?? column.initial }} />
          ))}
          <col style={{ width: widths.name === undefined ? actionsWidth : undefined }} />
        </colgroup>
        <thead className="sticky top-0 z-20 bg-panel2">
          <tr>
            {columns.map((column) => {
              const direction = sort.key === column.key ? sort.direction : undefined;
              const SortIcon = direction === "descending" ? ArrowDown : ArrowUp;
              const numeric = column.key === "cpu" || column.key === "memory";
              return (
                <th key={column.key} scope="col" aria-sort={direction} className="relative border-b border-line pr-2">
                  <button
                    type="button"
                    aria-label={`Sort by ${column.label}`}
                    className={clsx("flex h-8 w-full items-center gap-1 rounded px-2 font-medium hover:bg-panel hover:text-text", numeric && "justify-end", direction ? "text-text" : "text-muted")}
                    onClick={() => setSort({ key: column.key, direction: direction === "ascending" ? "descending" : "ascending" })}
                  >
                    {column.label}
                    {direction && <SortIcon size={12} className="shrink-0 text-accent" aria-hidden />}
                  </button>
                  <ResizeColumn column={column} width={widths[column.key] ?? column.initial} onResize={(width) => setWidths((previous) => ({ ...previous, [column.key]: width }))} />
                </th>
              );
            })}
            <th scope="col" className="sticky right-0 border-b border-l border-line bg-panel2 px-2 text-right font-medium text-muted">Actions</th>
          </tr>
        </thead>
        {sortedGroups.map(({ project, rows }) => {
          const open = project === null || !collapsed.has(project);
          return (
            <tbody key={project === null ? "standalone" : `compose:${project}`}>
              <tr>
                <th scope="rowgroup" colSpan={6} className="border-b border-line bg-bg text-left font-medium">
                  {project === null ? (
                    <span className="flex h-7 items-center gap-2 px-2">Standalone <span className="text-muted tabular-nums">{rows.length}</span></span>
                  ) : (
                    <button type="button" aria-expanded={open} onClick={() => toggleGroup(project)}
                      className="flex h-7 w-full items-center gap-2 px-2 text-left hover:bg-panel2">
                      <ChevronRight size={12} className={clsx("shrink-0 text-muted", open && "rotate-90")} aria-hidden />
                      <span className="truncate" title={project}>{project}</span>
                      <span className="shrink-0 text-muted tabular-nums">{rows.length}</span>
                    </button>
                  )}
                </th>
              </tr>
              {open && rows.map(({ container }) => {
                const running = container.state === "running";
                const stats = running ? statsFor(docker, container) : undefined;
                const selectedRow = selected === container.id;
                const tone = container.health === "unhealthy" || (isProblem(container) && container.state !== "restarting")
                  ? "text-bad" : container.state === "restarting" || container.health === "starting"
                    ? "text-warn" : running ? "text-ok" : "text-muted";
                return (
                  <tr key={container.id} onClick={() => onSelect(container)} className={clsx("group cursor-pointer", selectedRow ? "bg-accent-bg" : "hover:bg-panel2")}>
                    <th scope="row" className="h-[calc(36px+var(--interface-spacing-extra,0px))] border-b border-line px-2 text-left font-medium">
                      <button type="button" title={container.name} className="block w-full truncate rounded text-left hover:text-accent">
                        {container.name}
                      </button>
                    </th>
                    <td title={container.image} className="truncate border-b border-line px-2 font-mono text-muted">{container.image}</td>
                    <td title={container.status} className={clsx("truncate border-b border-line px-2", tone)}>
                      <span aria-hidden className="mr-1.5 inline-block size-1.5 rounded-full bg-current align-middle" />
                      {statusText(container)}
                    </td>
                    <td className="border-b border-line px-2 text-right font-mono tabular-nums">
                      {stats ? `${stats.cpu_pct.toFixed(1)}%` : <span className="text-muted">—</span>}
                    </td>
                    <td title={stats?.mem_usage} className="truncate border-b border-line px-2 text-right font-mono tabular-nums">
                      {stats?.mem_usage.split(" / ")[0] || <span className="text-muted">—</span>}
                    </td>
                    <td onClick={(event) => event.stopPropagation()} className={clsx("sticky right-0 border-b border-l border-line px-2", selectedRow ? "bg-accent-bg" : "bg-panel group-hover:bg-panel2")}>
                      {actions(container)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          );
        })}
      </table>
      {containers.length === 0 && <div className="p-4 text-center text-muted">No containers</div>}
      {containers.length > 0 && groups.length === 0 && (
        <div className="p-4 text-center text-muted">
          No containers match. <button type="button" className="text-accent underline" onClick={onReset}>Show all</button>
        </div>
      )}
    </div>
  );
}
