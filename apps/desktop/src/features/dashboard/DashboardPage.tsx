import { useId, useMemo, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import {
  AlertTriangle,
  Box,
  Cpu,
  ExternalLink,
  Folder,
  GitBranch,
  HardDrive,
  LayoutGrid,
  List,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  ServerOff,
  SquareTerminal,
  Wrench,
  X,
} from "lucide-react";
import { useDisplayTime } from "../../app/useDisplayTime";
import type { Group } from "../../ipc/bindings/Group";
import type { Host } from "../../ipc/bindings/Host";
import type { Snapshot } from "../../ipc/bindings/Snapshot";
import { asCoreError } from "../../ipc/api";
import { shellHooks } from "../../keys/dispatcher";
import { useHosts } from "../../stores/hosts";
import {
  ago,
  ageClass,
  effectiveRefresh,
  hostsInTab,
  intervalShort,
  INTERVALS,
  needsAttention,
  switchOn,
  switchTargets,
  UNGROUPED,
  useSync,
  type Attention,
  type DashTab,
} from "../../stores/sync";
import { useTabs, type View } from "../../stores/tabs";
import { useContextMenu, type MenuItem } from "../../ui/ContextMenu";
import { Button, EnvTag } from "../../ui/primitives";
import "./dashboard.css";

const fleetColumns = ["Server", "CPU", "Memory", "Disk", "Containers", "Last sync"] as const;
type FleetColumn = (typeof fleetColumns)[number];

const workspaceActions = [
  { view: "terminal", icon: SquareTerminal, label: "Terminal" },
  { view: "files", icon: Folder, label: "Files" },
  { view: "git", icon: GitBranch, label: "Git" },
  { view: "docker", icon: Box, label: "Docker" },
] as const;

function openWorkspace(hostId: string, view: View) {
  const { openServer, setView, views } = useTabs.getState();
  if (views[hostId] && views[hostId].active !== view) setView(hostId, view);
  openServer(hostId, view);
}

function keyboardContextMenu(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  event.preventDefault();
  const { left, bottom } = event.target instanceof HTMLElement
    ? event.target.getBoundingClientRect()
    : event.currentTarget.getBoundingClientRect();
  event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: left, clientY: bottom }));
}

function ramPercent(snapshot: Snapshot | undefined) {
  const metrics = snapshot?.metrics;
  return metrics?.ram_total_bytes ? (100 * metrics.ram_used_bytes) / metrics.ram_total_bytes : null;
}

function fleetSortValue(column: Exclude<FleetColumn, "Server">, snapshot: Snapshot | undefined) {
  switch (column) {
    case "CPU": return snapshot?.metrics?.cpu_pct ?? null;
    case "Memory": return ramPercent(snapshot);
    case "Disk": return snapshot?.metrics?.disk_pct ?? null;
    case "Containers": return snapshot?.docker?.error ? null : (snapshot?.docker?.running ?? null);
    case "Last sync": return snapshot?.taken_at ?? null;
  }
}

const topLevel = (groups: Group[]) => {
  const ids = new Set(groups.map((g) => g.id));
  return groups.filter((g) => !g.parent_id || !ids.has(g.parent_id)).sort((a, b) => Number(a.sort - b.sort) || a.name.localeCompare(b.name));
};

/**
 * Renders from saved snapshots only. Opening it never connects; Sync / auto-sync do,
 * one short connection per server.
 */
export function DashboardPage({ active }: { active: boolean }) {
  const hosts = useHosts((s) => s.hosts);
  const groups = useHosts((s) => s.groups);
  const hostsLoaded = useHosts((s) => s.loaded);
  const hostsLoadError = useHosts((s) => s.loadError);
  const sync = useSync();
  const [layout, setLayout] = useState<"list" | "grid">("list");
  const [filter, setFilter] = useState("");
  const [showAttention, setShowAttention] = useState(false);
  const [sort, setSort] = useState<{ column: FleetColumn; descending: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState<boolean | null>(null);
  const menu = useContextMenu();

  const knownGroups = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);
  const hasUngrouped = hosts.some((h) => !h.group_id || !knownGroups.has(h.group_id));
  const tabs = topLevel(groups);
  const tab: DashTab = sync.tab === "all" || sync.tab === UNGROUPED ? sync.tab : knownGroups.has(sync.tab) ? sync.tab : "all";
  const inScope = hostsInTab(tab, hosts, groups);
  const hasTimedData = sync.lastDone !== null || inScope.some((h) => !!sync.snapshots[h.id]);
  const now = useDisplayTime(active && hasTimedData, 30_000);
  const scopeName = tab === "all" ? "All servers" : tab === UNGROUPED ? "Ungrouped" : (groups.find((g) => g.id === tab)?.name ?? "");

  // Auto-sync switch for this scope: On / Off / Mixed (n of m).
  const targets = switchTargets(tab, groups, hasUngrouped);
  const isOn = (id: string) => (id === UNGROUPED ? sync.settings.ungrouped_auto : !!groups.find((g) => g.id === id)?.auto_sync_enabled);
  const onCount = targets.filter(isOn).length;
  const switchState: "on" | "off" | "mixed" = targets.length === 0 || onCount === 0 ? "off" : onCount === targets.length ? "on" : "mixed";

  const running = inScope.filter((h) => sync.live[h.id]).length;
  const stats = inScope.reduce(
    (a, h) => {
      const s = sync.snapshots[h.id];
      if (!s) a.never++;
      else if (s.state === "ok") a.ok++;
      else if (s.state === "locked") a.locked++;
      else a.failed++;
      return a;
    },
    { ok: 0, failed: 0, locked: 0, never: 0 },
  );
  const attention = needsAttention(inScope, sync.snapshots, sync.thresholds, now);
  const syncSettingsReady = hostsLoaded && sync.loaded;
  const query = filter.trim().toLowerCase();
  const matching = query
    ? inScope.filter((h) => [h.name, h.address, ...h.tags].some((value) => value.toLowerCase().includes(query)))
    : inScope;
  const visibleHosts = sort ? [...matching].sort((a, b) => {
    const direction = sort.descending ? -1 : 1;
    if (sort.column === "Server") return direction * a.name.localeCompare(b.name);
    const left = fleetSortValue(sort.column, sync.snapshots[a.id]);
    const right = fleetSortValue(sort.column, sync.snapshots[b.id]);
    if (left === null) return right === null ? 0 : 1;
    if (right === null) return -1;
    return direction * (left - right);
  }) : matching;

  const guard = (p: Promise<unknown>) => p.then(() => setError(null)).catch((e) => setError(asCoreError(e).message));
  const syncScope = (t: DashTab) => guard(sync.run(t === "all" ? { kind: "all" } : { kind: "group", id: t }));
  const syncHost = (id: string) => guard(sync.run({ kind: "host", id }));
  const setSwitch = (t: DashTab, on: boolean) => guard(sync.setAuto(switchTargets(t, groups, hasUngrouped), on));
  const setGroupInterval = (g: Group, interval_s: number | null) =>
    guard(useHosts.getState().saveGroup({ ...g, refresh: { ...g.refresh, interval_s } }));

  const tabMenu = (t: DashTab): MenuItem[] => {
    const g = groups.find((x) => x.id === t);
    const ts = switchTargets(t, groups, hasUngrouped);
    const allOn = ts.length > 0 && ts.every(isOn);
    const items: MenuItem[] = [
      { label: t === "all" ? "Sync all" : `Sync ${g?.name ?? "ungrouped"}`, icon: <RefreshCw size={13} />, disabled: !hostsLoaded, onClick: () => void syncScope(t) },
      { label: allOn ? "Turn auto-sync off" : "Turn auto-sync on", icon: allOn ? <Pause size={13} /> : <Play size={13} />, disabled: !syncSettingsReady || ts.length === 0, onClick: () => (t === "all" ? setConfirmAll(!allOn) : void setSwitch(t, !allOn)) },
    ];
    if (g) {
      items.push({ kind: "separator" }, { kind: "label", label: "Interval" });
      items.push({ label: `Default (${intervalShort(sync.global.interval_s ?? 300)})`, checked: g.refresh.interval_s == null, onClick: () => void setGroupInterval(g, null) });
      for (const i of INTERVALS) items.push({ label: i.label, checked: g.refresh.interval_s === i.s, onClick: () => void setGroupInterval(g, i.s) });
      items.push({ kind: "separator" }, { label: "Edit group…", icon: <Pencil size={13} />, onClick: () => shellHooks.editGroup(g) });
    }
    return items;
  };

  const tabBtn = (id: DashTab, name: string, color: string, count: number) => {
    const ts = switchTargets(id, groups, hasUngrouped);
    const on = ts.filter(isOn).length;
    const g = groups.find((x) => x.id === id);
    const mark = id === "all" ? null : on === 0 ? null : on < ts.length ? "↻ some" : `↻ ${intervalShort(g?.refresh.interval_s ?? sync.global.interval_s ?? 300)}`;
    return (
      <button
        key={id}
        role="tab"
        aria-selected={tab === id}
        onClick={() => sync.setTab(id)}
        onContextMenu={menu.open(() => tabMenu(id))}
        onKeyDown={keyboardContextMenu}
        className={clsx(
          "flex h-8 flex-none items-center gap-2 rounded-lg px-3 text-[13px]",
          tab === id ? "bg-accent-bg text-text" : "text-muted hover:bg-panel2 hover:text-text",
        )}
      >
        <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: color }} />
        {name}
        <span className="text-[11px] text-muted">{count}</span>
        {mark && <span className="rounded bg-[#1e3d33] px-1.5 text-[10px] text-[#86E0B6]">{mark}</span>}
      </button>
    );
  };

  const group = groups.find((g) => g.id === tab);

  return (
    <div className="fleet flex min-h-full min-w-0 flex-col">
      {/* group tabs */}
      <div className="flex items-center gap-3 border-b border-line bg-panel px-4 py-1.5">
        <LayoutGrid size={16} className="flex-none text-accent" />
        <div role="tablist" aria-label="Dashboard scope" className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
          {tabBtn("all", "All", "#6B7690", hosts.length)}
          {tabs.map((g) => tabBtn(g.id, g.name, g.color, hostsInTab(g.id, hosts, groups).length))}
          {hasUngrouped && tabBtn(UNGROUPED, "Ungrouped", "#6B7690", hostsInTab(UNGROUPED, hosts, groups).length)}
        </div>
      </div>

      {/* scope bar */}
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="mr-auto flex min-w-0 flex-col">
          <h1 className="m-0 break-words text-[19px] font-semibold">{scopeName}</h1>
          <span className="text-xs text-muted">
            {hostsLoaded && `${inScope.length} server${inScope.length === 1 ? "" : "s"}`}
            {stats.ok > 0 && ` · ${stats.ok} synced`}
            {stats.failed > 0 && ` · ${stats.failed} failed`}
            {stats.locked > 0 && ` · ${stats.locked} locked`}
            {sync.loaded && stats.never > 0 && ` · ${stats.never} never synced`}
            {sync.lastDone && ` · last run ${ago(sync.lastDone.at, now)}${sync.lastDone.auto ? " (auto)" : ""}`}
          </span>
        </div>

        {sync.settings.paused && (
          <button disabled={!syncSettingsReady} onClick={() => void guard(sync.setSettings({ paused: false }))} className="flex h-8 items-center gap-1.5 rounded-full bg-[#44391A] px-3 text-xs text-[#F7CB6A]" title="Auto-sync is paused everywhere">
            <Pause size={12} /> Auto-sync paused · Resume
          </button>
        )}

        {running > 0 ? (
          <span className="flex items-center gap-2">
            <span role="status" className="flex h-8 items-center gap-2 rounded-md bg-accent-bg px-3 text-[13px]">
              <RefreshCw size={13} className="motion-safe:animate-spin text-accent" /> Syncing {inScope.length - running} of {inScope.length}…
            </span>
            <Button variant="ghost" className="px-2" aria-label="Stop the queued servers" title="Stop the queued servers" onClick={() => sync.cancelAll()}>
              <X size={14} />
            </Button>
          </span>
        ) : (
          <Button variant="primary" disabled={!hostsLoaded || inScope.length === 0} onClick={() => void syncScope(tab)} title="One short connection per server; servers set to Never are skipped">
            <RefreshCw size={13} /> {tab === "all" ? "Sync all" : `Sync ${scopeName}`}
          </Button>
        )}

        <AutoSwitch
          state={switchState}
          onCount={onCount}
          total={targets.length}
          disabled={!syncSettingsReady || targets.length === 0}
          onToggle={() => (tab === "all" ? setConfirmAll(switchState !== "on") : void setSwitch(tab, switchState !== "on"))}
        />

        {(group || tab === UNGROUPED) && (
          <select
            aria-label="Auto-sync interval"
            disabled={!syncSettingsReady}
            className="h-8 rounded-md border border-line bg-bg px-2 text-[13px]"
            value={group ? String(group.refresh.interval_s ?? "") : String(sync.global.interval_s ?? 300)}
            onChange={(e) => {
              const v = e.target.value === "" ? null : Number(e.target.value);
              if (group) void setGroupInterval(group, v);
              else void guard(sync.setGlobal({ interval_s: v ?? 300 }));
            }}
          >
            {group && <option value="">Default ({intervalShort(sync.global.interval_s ?? 300)})</option>}
            {INTERVALS.map((i) => (
              <option key={i.s} value={i.s}>
                Every {i.label}
              </option>
            ))}
          </select>
        )}
      </div>

      {confirmAll !== null && (
        <div className="mx-4 mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-accent-line bg-accent-bg px-3 py-2 text-[13px]">
          <span className="flex-1">
            Turn auto-sync <b>{confirmAll ? "on" : "off"}</b> for every group ({switchTargets("all", groups, hasUngrouped).length})? Servers set to Never stay skipped. Intervals are kept.
          </span>
          <Button
            variant="primary"
            className="h-7"
            onClick={() => {
              void setSwitch("all", confirmAll);
              setConfirmAll(null);
            }}
          >
            Turn {confirmAll ? "on" : "off"} for all
          </Button>
          <Button variant="ghost" className="h-7" onClick={() => setConfirmAll(null)}>
            Cancel
          </Button>
        </div>
      )}

      {error && (
        <div role="alert" className="mx-4 mb-3 flex items-center gap-2 rounded-lg border border-[#5A2D33] bg-[#33232A] px-3 py-2 text-xs text-prod-fg">
          <span className="flex-1">{error}</span>
          <button aria-label="Dismiss" onClick={() => setError(null)}>
            <X size={12} />
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4">
        {sync.loadError !== null && (
          <LoadFailure label="snapshots" error={sync.loadError} load={sync.load} />
        )}
        {hostsLoadError !== null ? (
          <LoadFailure label="servers" error={hostsLoadError} load={useHosts.getState().load} />
        ) : !hostsLoaded ? (
          <p role="status" className="m-0 rounded-lg border border-line bg-panel p-4 text-muted">Loading dashboard…</p>
        ) : hosts.length === 0 ? (
          <Empty />
        ) : inScope.length === 0 ? (
          <p className="text-muted">No servers in this group.</p>
        ) : (
          <>
            {!sync.loaded && sync.loadError === null && (
              <p role="status" className="m-0 text-xs text-muted">Loading saved snapshots…</p>
            )}
            {sync.loaded && stats.never === inScope.length && running === 0 && (
              <p className="m-0 rounded-lg border border-line bg-panel px-3 py-2.5 text-xs leading-relaxed text-muted">
                Nothing synced yet. <b className="text-text">Sync</b> fetches CPU, memory, disk and containers — one short connection per server, closed right after.
                Turn <b className="text-text">Auto-sync</b> on to repeat it on an interval.
              </p>
            )}
            <div className="fleetTools">
              <label>
                <Search size={14} />
                <input aria-label="Search servers" placeholder="Search servers or tags" value={filter} onChange={(e) => setFilter(e.target.value)} />
              </label>
              <button className="attentionToggle" aria-expanded={showAttention} aria-controls="fleet-attention" disabled={!sync.loaded} onClick={() => setShowAttention(!showAttention)}>
                <AlertTriangle size={14} /> Needs attention · {attention.length}
              </button>
              <div className="grow" />
              <button aria-pressed={layout === "list"} onClick={() => setLayout("list")}><List size={15} /> List</button>
              <button aria-pressed={layout === "grid"} onClick={() => setLayout("grid")}><LayoutGrid size={14} /> Grid</button>
            </div>
            <div id="fleet-attention" hidden={!showAttention}>
              {showAttention && <AttentionPanel items={attention} />}
            </div>
            {visibleHosts.length === 0 ? (
              <button className="rounded-lg border border-line p-6 text-accent" onClick={() => setFilter("")}>No servers found. Clear search</button>
            ) : (
              <div className={layout === "grid" ? "cardGrid" : "fleetTable"} role={layout === "list" ? "table" : undefined} aria-label="Servers" tabIndex={layout === "list" ? 0 : undefined}>
                {layout === "list" && (
                  <div className="fleetLine fleetHead" role="row">
                    {fleetColumns.map((column) => (
                      <div role="columnheader" key={column} aria-sort={sort?.column === column ? (sort.descending ? "descending" : "ascending") : undefined}>
                        <button onClick={() => setSort({ column, descending: sort?.column === column ? !sort.descending : column !== "Server" })}>
                          {column}
                          {sort?.column === column && <span aria-hidden>{sort.descending ? " ↓" : " ↑"}</span>}
                        </button>
                      </div>
                    ))}
                    <span role="columnheader">Open workspace</span>
                  </div>
                )}
                {visibleHosts.map((h) => (
                    <ServerCard key={h.id} host={h} now={now} row={layout === "list"} snapshotsLoaded={sync.loaded} onSync={() => void syncHost(h.id)} onMenu={menu.open} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
      {menu.node}
    </div>
  );
}

function LoadFailure({ label, error, load }: { label: "servers" | "snapshots"; error: string; load: () => Promise<void> }) {
  const [retrying, setRetrying] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs">
      <span role="alert" className="min-w-0 flex-1 wrap-anywhere text-bad">Could not load {label}. {error}</span>
      <Button variant="ghost" disabled={retrying} onClick={() => {
        setRetrying(true);
        void load().catch(() => {}).finally(() => setRetrying(false));
      }}>
        {retrying ? `Loading ${label}…` : `Retry loading ${label}`}
      </Button>
    </div>
  );
}

function AutoSwitch({ state, onCount, total, disabled, onToggle }: { state: "on" | "off" | "mixed"; onCount: number; total: number; disabled: boolean; onToggle: () => void }) {
  return (
    <button
      role="switch"
      aria-checked={state === "mixed" ? "mixed" : state === "on"}
      disabled={disabled}
      onClick={onToggle}
      title={disabled ? "No groups yet" : "Sync on an interval while the app is open"}
      className="flex h-8 items-center gap-2 rounded-md border border-line px-2.5 text-[13px] disabled:opacity-40"
    >
      <span className="text-muted">Auto-sync</span>
      <span aria-hidden className={clsx("relative h-[18px] w-8 rounded-full transition-colors", state === "on" ? "bg-ok" : state === "mixed" ? "bg-warn" : "bg-line")}>
        <span
          className={clsx(
            "absolute top-[2px] left-[2px] h-[14px] w-[14px] rounded-full bg-white motion-safe:transition-transform",
            state === "on" ? "translate-x-[14px]" : state === "mixed" ? "translate-x-[7px]" : "",
          )}
        />
      </span>
      <span className="min-w-[24px] text-xs">{state === "on" ? "On" : state === "off" ? "Off" : `Mixed ${onCount}/${total}`}</span>
    </button>
  );
}

function Bar({ label, value }: { label: string; value: number | null }) {
  const v = normalizeUsage(value);
  return (
    <div className="grid grid-cols-[34px_1fr_38px] items-center gap-2 text-xs">
      <span className="text-muted">{label}</span>
      <div className="h-1.5 rounded bg-line">
        <div className={clsx("h-1.5 rounded", usageColor(v))} style={{ width: `${v ?? 0}%` }} />
      </div>
      <span className="text-right font-mono">{v == null ? "—" : `${Math.round(v)}%`}</span>
    </div>
  );
}

function normalizeUsage(value: number | null) {
  return value == null ? null : Math.max(0, Math.min(100, value));
}

function usageColor(value: number | null) {
  return value == null ? "bg-line" : value > 85 ? "bg-bad" : value > 70 ? "bg-warn" : "bg-accent";
}

function UsageCell({ value }: { value: number | null }) {
  const usage = normalizeUsage(value);
  return (
    <div className="usage" role="cell">
      {usage == null ? "—" : (
        <>
          <span>{Math.round(usage)}%</span>
          <div aria-hidden><div className={usageColor(usage)} style={{ width: `${usage}%` }} /></div>
        </>
      )}
    </div>
  );
}

function ServerCard({
  host,
  now,
  row,
  snapshotsLoaded,
  onSync,
  onMenu,
}: {
  host: Host;
  now: number;
  row: boolean;
  snapshotsLoaded: boolean;
  onSync: () => void;
  onMenu: (items: MenuItem[] | (() => MenuItem[])) => (e: React.MouseEvent) => void;
}) {
  const snap: Snapshot | undefined = useSync((s) => s.snapshots[host.id]);
  const live = useSync((s) => s.live[host.id]);
  const settings = useSync((s) => s.settings);
  const global = useSync((s) => s.global);
  const groups = useHosts((s) => s.groups);
  const openServer = useTabs((s) => s.openServer);
  const statusId = useId();

  const eff = effectiveRefresh(host, groups, global);
  const auto = eff.mode === "auto" && switchOn(host, groups, settings);
  const m = snap?.metrics ?? null;
  const ram = ramPercent(snap);
  const age = ageClass(snap?.last_ok_at ?? null, now);
  const d = snap?.docker;
  const failedServiceCount = snap?.failed_services?.length ?? 0;

  const modePill =
    eff.mode === "never" ? "Never" : eff.mode === "manual" ? "Manual" : !auto ? "On demand" : `${eff.source === "host" ? "Own" : "Auto"} ${intervalShort(eff.interval_s)}`;
  const syncTitle = eff.mode === "never" ? "Sync now (this server is set to Never for group syncs)" : "Sync now";
  const modeTitle = `Mode from ${eff.source === "host" ? "this server" : eff.source === "group" ? "its group" : "Settings"}`;

  let status: React.ReactNode;
  if (live === "running") status = <span className="text-accent">Syncing…</span>;
  else if (live === "queued") status = <span className="text-muted">Queued…</span>;
  else if (!snap) status = <span className="text-muted">{snapshotsLoaded ? "Never synced" : "—"}</span>;
  else if (snap.state === "locked") status = <span className="flex items-center gap-1.5 text-[#F7CB6A]" title={snap.error ?? ""}><Lock size={11} /> {snap.error ?? "Locked"}</span>;
  else if (snap.state === "failed")
    status = (
      <span className="truncate text-[#FF9C9C]" title={snap.error ?? ""}>
        Failed · {snap.error}
        {snap.last_ok_at ? ` · last ok ${ago(snap.last_ok_at, now)}` : ""}
      </span>
    );
  else status = <span className={age === "fresh" ? "text-muted" : "text-[#8A93A8]"}>Synced {ago(snap.taken_at, now)}</span>;

  const items: MenuItem[] = [
    { label: "Open", icon: <ExternalLink size={13} />, onClick: () => openServer(host.id) },
    { label: "Sync now", icon: <RefreshCw size={13} />, onClick: onSync, disabled: !!live },
    { label: "Open Docker", icon: <Box size={13} />, onClick: () => openWorkspace(host.id, "docker") },
    { kind: "separator" },
    { label: "Edit server…", icon: <Pencil size={13} />, onClick: () => shellHooks.editHost(host) },
  ];

  const quickActions = (
    <div className="fleetActions" role={row ? "cell" : undefined}>
      {workspaceActions.map(({ view, icon: Icon, label }) => (
        <button key={view} title={`${label} · ${host.name}`} aria-label={`${label} · ${host.name}`} onClick={() => openWorkspace(host.id, view)}>
          <Icon size={14} /> {label}
        </button>
      ))}
    </div>
  );
  const containerHealth = d && !d.error && (
    <>
      {d.restarting.length > 0 && <span className="text-bad"> · {d.restarting.length} restarting</span>}
      {d.unhealthy.length > 0 && <span className="text-warn"> · {d.unhealthy.length} unhealthy</span>}
    </>
  );
  const failedServices = failedServiceCount > 0 && (
    <span className="flex items-start gap-1.5 text-xs text-bad">
      <Wrench size={12} className="mt-0.5 shrink-0" />
      {failedServiceCount} failed service{failedServiceCount === 1 ? "" : "s"}
    </span>
  );

  if (row) return (
    <div role="row" className="fleetLine serverLine" onContextMenu={onMenu(items)} onKeyDown={keyboardContextMenu}>
      <div className="min-w-0" role="cell">
        <button className="serverLink" onClick={() => openWorkspace(host.id, "overview")} title={`${host.name} · ${host.address}`}>
          <span className={clsx("serverIcon", snap?.state, age !== "fresh" && "aged")} aria-hidden><Server size={16} /></span>
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2">
              <b>{host.name}</b>
              <EnvTag env={host.env_label} />
            </span>
            <small>{host.address}{snap?.os ? ` · ${snap.os}` : ""}</small>
          </span>
        </button>
        {failedServices}
      </div>
      <UsageCell value={m?.cpu_pct ?? null} />
      <UsageCell value={ram} />
      <UsageCell value={m?.disk_pct ?? null} />
      <div className="min-w-0" role="cell">
        <button className="containerCell" onClick={() => openWorkspace(host.id, "docker")} title={d?.error ?? "Open Docker"} aria-label={`Open containers · ${host.name}${d ? ` · ${d.error ?? `${d.running} of ${d.total} running`}` : ""}`}>
          <Box size={13} className="shrink-0" />
          <span className="truncate">{d?.error ?? (d ? `${d.running} / ${d.total}` : "—")}</span>
        </button>
        {containerHealth && <span className="text-xs">{containerHealth}</span>}
      </div>
      <div className="min-w-0" role="cell">
        <button className="syncCell" aria-label={`Sync ${host.name}`} aria-describedby={statusId} title={syncTitle} disabled={!!live} onClick={onSync}>
          <RefreshCw size={12} className={clsx("shrink-0", live === "running" && "motion-safe:animate-spin")} />
          <span id={statusId} className="min-w-0 truncate">{status}</span>
        </button>
        <span className="text-[11px] text-muted" title={modeTitle}>{modePill}</span>
      </div>
      {quickActions}
    </div>
  );

  return (
    <article
      onClick={(e) => {
        if (e.target instanceof Element && !e.target.closest("button")) openServer(host.id);
      }}
      onKeyDown={keyboardContextMenu}
      onContextMenu={onMenu(items)}
      className={clsx(
        "group flex min-w-0 cursor-pointer flex-col gap-2 rounded-lg border bg-panel p-3 text-left hover:border-accent-line",
        snap?.state === "failed" ? "border-[#5A2D33]" : "border-line",
        !live && (age === "stale" ? "opacity-85" : age === "old" ? "opacity-60 grayscale-[40%]" : ""),
      )}
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden
          className={clsx(
            "h-2 w-2 flex-none rounded-full",
            !snap ? "bg-[#6B7690]" : snap.state === "ok" ? (age === "fresh" ? "bg-ok" : "bg-[#4E8F72]") : snap.state === "locked" ? "bg-warn" : "bg-bad",
          )}
        />
        <button className="truncate text-left font-semibold hover:text-accent" onClick={() => openServer(host.id)}>{host.name}</button>
        <EnvTag env={host.env_label} />
        <button
          aria-label={`Sync ${host.name}`}
          title={syncTitle}
          disabled={!!live}
          onClick={onSync}
          className="ml-auto grid h-7 w-7 flex-none place-items-center rounded-md text-muted hover:bg-panel2 hover:text-text disabled:opacity-40"
        >
          <RefreshCw size={13} className={clsx(live === "running" && "motion-safe:animate-spin")} />
        </button>
      </div>
      <span className="-mt-1.5 truncate font-mono text-xs text-muted">
        {host.address}
        {snap?.os ? ` · ${snap.os}` : ""}
      </span>
      <div className="flex flex-col gap-1.5">
        <Bar label="CPU" value={m?.cpu_pct ?? null} />
        <Bar label="RAM" value={ram} />
        <Bar label="Disk" value={m?.disk_pct ?? null} />
      </div>
      {d && (
        <span className="flex items-center gap-1.5 text-xs text-muted">
          <Box size={12} />
          {d.error ? (
            <span className="truncate" title={d.error}>{d.error}</span>
          ) : (
            <>
              {d.running}/{d.total} running
              {containerHealth}
            </>
          )}
        </span>
      )}
      {failedServices}
      {quickActions}
      <div className="mt-auto flex items-center gap-2 border-t border-[#303A4E] pt-2 text-xs">
        <span className="min-w-0 flex-1 truncate">{status}</span>
        <span
          className={clsx("flex-none rounded-full px-2 py-0.5 text-[11px]", auto ? "bg-[#1e3d33] text-[#86E0B6]" : "bg-panel2 text-muted")}
          title={modeTitle}
        >
          {modePill}
        </span>
      </div>
    </article>
  );
}

function AttentionPanel({ items }: { items: Attention[] }) {
  const hosts = useHosts((s) => s.hosts);
  const icon = (a: Attention) =>
    a.kind === "offline" ? <ServerOff size={14} /> : a.kind === "locked" ? <Lock size={14} /> : a.kind === "container" ? <Box size={14} /> : a.kind === "disk" ? <HardDrive size={14} /> : a.kind === "service" ? <Wrench size={14} /> : <Cpu size={14} />;
  return (
    <aside className="flex flex-col rounded-xl border border-line bg-panel">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5 text-xs font-semibold text-muted">
        <AlertTriangle size={13} /> Needs attention <span className="font-normal">· from last sync</span>
        <span className="ml-auto rounded-full bg-panel2 px-2 font-normal">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="m-0 px-4 py-4 text-xs text-muted">All clear in the last sync.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-1">
          {items.map((a, i) => (
            <li key={`${a.hostId}-${a.kind}-${i}`}>
              <button
                onClick={() => hosts.some((h) => h.id === a.hostId) && openWorkspace(a.hostId, a.view)}
                className="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-panel2"
              >
                <span className={clsx("mt-0.5", a.severity === "bad" ? "text-bad" : "text-warn")}>{icon(a)}</span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-[13px]">{a.title}</span>
                  <span className="truncate text-xs text-muted">{a.detail}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function Empty() {
  return (
    <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-line p-6">
      <p className="m-0 text-muted">No servers yet. Add one and it shows up here.</p>
      <Button variant="primary" onClick={() => shellHooks.newHost()}>
        <Plus size={13} /> Add server
      </Button>
    </div>
  );
}

