import { ThemeMenu } from "../features/appearance/Appearance";
import { loadAppearance } from "../features/appearance/palette";
import { useButtonHints } from "../ui/useButtonHints";
import "../ui/spacing.css";
import { GitHistoryHost } from "../features/git/history";
import { PermissionsHost } from "../features/files/Permissions";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  FolderPlus,
  KeyRound,
  LayoutGrid,
  Lock,
  Pencil,
  Plus,
  Search,
  Server,
  SlidersHorizontal,
  X,
  Zap,
  Keyboard,
  TerminalSquare,
  FolderSync,
  ScanSearch,
  Copy,
  Database,
  Monitor,
} from "lucide-react";
import { COMPUTER_ID } from "../features/local/target";
import { ContextMenu, useContextMenu, type MenuItem } from "../ui/ContextMenu";
import { useHosts } from "../stores/hosts";
import { pageTabId, serverTabId, useTabs, type PageKind } from "../stores/tabs";
import { useSessions } from "../stores/sessions";
import { useVault } from "../stores/vault";
import { api, asCoreError } from "../ipc/api";
import { useUi } from "../stores/ui";
import { HOST_LIST_MAX, HOST_LIST_MIN } from "../ui/panelSize";
import { useKeys } from "../stores/keys";
import { useSnippets } from "../stores/snippets";
import { ago, useSync } from "../stores/sync";
import { summaryText, useBackup } from "../stores/backup";
import { useUpdate } from "../stores/update";
import { UpdateBanner } from "./UpdateBanner";
import { Welcome } from "./Welcome";
import { ImportDialog } from "../features/hosts/ImportDialog";
import { useAppPrefsEffects } from "./useAppPrefsEffects";
import { useSubscriptionEngine } from "../subscriptions/useEngine";
import { installKeyDispatcher, shellHooks } from "../keys/dispatcher";
import { uploadToCurrentFolder } from "./uploadToCurrentFolder";
import { useAutoLock } from "./useAutoLock";
import { useDisplayTime } from "./useDisplayTime";
import { closeTab, lockApp, requestWindowClose } from "./tabActions";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ServerTab } from "../features/server-tab/ServerTab";
import { CommandPalette } from "../features/palette/CommandPalette";
import { NotificationCenter } from "../ui/NotificationCenter";
import { notify } from "../stores/notifications";
import { DialogHost } from "../ui/DialogHost";
import { LocalTab, useLocalShells } from "../features/local/LocalTab";
import { restoreSession, useSessionPersistence } from "./session";
import { HostEditor, type HostDraft } from "../features/hosts/HostEditor";
import { GroupEditor } from "../features/hosts/GroupEditor";
import { PageTab } from "../features/pages/Pages";
import { DbTab, isDbUrl, openDbUrl } from "../features/sql/DbTab";
import { DbConnections } from "../features/sql/DbList";
import { useConnDialog } from "../features/sql/connDialog";
import { FindLocalDialog } from "../features/sql/FindLocal";
import { ConnDialogHost } from "../features/sql/connDialog";
import { useSql } from "../stores/sql";
import { EnvTag, IconButton, ModalsSuspended, StatusDot } from "../ui/primitives";
import type { Group } from "../ipc/bindings/Group";
import type { Host } from "../ipc/bindings/Host";

export function Shell() {
  const density = useKeys((s) => s.app.density);
  useLayoutEffect(() => {
    document.documentElement.dataset.spacing = density;
  }, [density]);
  useButtonHints();
  useSubscriptionEngine();
  useAutoLock();

  useEffect(() => {
    void loadAppearance();
    void useKeys.getState().load().then(restoreSession).catch((error: unknown) => {
      notify("Could not restore workspace", asCoreError(error).message);
    });
    void useSnippets.getState().load();
    void useSync.getState().load().catch(() => {}); // Dashboard shows a retry action.
    void useBackup.getState().load();
    void useSql.getState().loadConns().catch(() => {});
    void useUpdate.getState().init().catch(() => {});
    return installKeyDispatcher();
  }, []);

  // Window close and updates use the same review of unfinished work.
  useEffect(() => {
    const window = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void window
      .onCloseRequested(async (e) => {
        e.preventDefault();
        if (!disposed) await requestWindowClose(() => window.destroy()).catch((error: unknown) => {
          notify("Rookery could not close", error instanceof Error ? error.message : asCoreError(error).message);
        });
      })
      .then((u) => { if (disposed) u(); else unlisten = u; })
      .catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, []);

  useSessionPersistence();
  useAppPrefsEffects();


  const hostListOpen = useUi((s) => s.hostListOpen);
  const tabs = useTabs((s) => s.tabs);
  const activeTabId = useTabs((s) => s.activeTabId);
  const [hostEditor, setHostEditor] = useState<HostDraft | null>(null);
  const [groupEditor, setGroupEditor] = useState<Group | "new" | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  useEffect(() => {
    shellHooks.newHost = () => setHostEditor({});
    shellHooks.editHost = (host) => setHostEditor({ host });
    shellHooks.editGroup = (group) => setGroupEditor(group);
    shellHooks.openImport = () => setImportOpen(true);
    shellHooks.focusQuickConnect = () => document.querySelector<HTMLInputElement>('input[aria-label="Quick connect"]')?.focus();
    shellHooks.uploadFiles = (hostId) => void uploadToCurrentFolder(hostId);
  }, []);

  return (
    <div className="flex h-full flex-col">
      <TitleBar onQuickConnect={(d) => setHostEditor(d)} />
      <NetworkBanner />
      <UpdateBanner />
      <div className="flex min-h-0 flex-1">
        <IconRail />
        {hostListOpen && (
          <HostList
            onNewHost={(groupId) => setHostEditor({ groupId })}
            onEditHost={(h) => setHostEditor({ host: h })}
            onNewGroup={() => setGroupEditor("new")}
            onEditGroup={(g) => setGroupEditor(g)}
          />
        )}
        <main className="flex min-w-0 flex-1 flex-col">
          <TabBar />
          <div className="relative min-h-0 flex-1">
            {tabs.length === 0 && <EmptyState onNewHost={() => setHostEditor({})} />}
            {tabs.map((t) =>
              (t.kind === "server" || t.kind === "computer") ? (
                <ServerTab key={t.id} hostId={t.hostId} active={t.id === activeTabId} onEditHost={(h) => setHostEditor({ host: h })} />
              ) : t.kind === "local" ? (
                <LocalTab key={t.id} tabId={t.id} shellId={t.shellId} active={t.id === activeTabId} />
              ) : t.kind === "db" ? (
                <DbTab key={t.id} tab={t} active={t.id === activeTabId} />
              ) : (
                <PageTab key={t.id} page={t.page} active={t.id === activeTabId} onEditHost={(h) => setHostEditor({ host: h })} />
              ),
            )}
          </div>
        </main>
      </div>
      {hostEditor && <HostEditor draft={hostEditor} onClose={() => setHostEditor(null)} />}
      {groupEditor && <GroupEditor group={groupEditor === "new" ? null : groupEditor} onClose={() => setGroupEditor(null)} />}
      {importOpen && <ImportDialog onClose={() => setImportOpen(false)} />}
      <Welcome onNewHost={() => setHostEditor({})} onImport={() => setImportOpen(true)} />
      <CommandPalette onNewHost={() => setHostEditor({})} />
      <ConnDialogHost />
      <DialogHost />
      <PermissionsHost />
      <GitHistoryHost />
    </div>
  );
}

function NetworkBanner() {
  const [offline, setOffline] = useState(() => navigator.onLine === false);

  useEffect(() => {
    const onOffline = () => setOffline(true);
    const onOnline = () => {
      setOffline(false);
      // The network signal never substitutes for the SSH session's own state.
      void useSessions.getState().refreshAttached().catch(() => {});
    };
    const onFocus = () => {
      if (!useVault.getState().status?.unlocked) return;
      const hosts = Object.keys(useSessions.getState().attachIds);
      if (hosts.length) void api.sessionNetworkRestored(hosts).catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  if (!offline) return null;
  return (
    <div role="status" className="flex items-center gap-2 border-b border-line bg-panel px-4 py-2 text-xs text-warn">
      <AlertTriangle size={14} aria-hidden="true" /> This computer reports no network
    </div>
  );
}

// --------------------------------------------------------------------------- title bar

function TitleBar({ onQuickConnect }: { onQuickConnect: (d: HostDraft) => void }) {
  const [q, setQ] = useState("");
  const submit = () => {
    // postgres:// mysql:// mariadb:// ssh+mysql://server/db → an unsaved database tab.
    if (isDbUrl(q)) {
      openDbUrl(q);
      setQ("");
      return;
    }
    // user@host[:port] → prefilled "new host" form (saving is the user's choice).
    const m = q.trim().match(/^(?:([^@\s]+)@)?([^:\s]+)(?::(\d+))?$/);
    if (!m) return;
    onQuickConnect({ quick: { user: m[1] ?? "", address: m[2], port: m[3] ? Number(m[3]) : 22 } });
    setQ("");
  };
  return (
    <header className="flex min-h-[38px] items-center gap-4 border-b border-line bg-panel px-3.5">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <span aria-hidden className="grid h-[22px] w-[22px] place-items-center rounded-md bg-accent font-mono text-[11px] font-bold text-bg">
          &gt;_
        </span>
        Rookery
      </div>
      <label className="mx-auto flex h-[26px] w-full max-w-[560px] items-center gap-2 rounded-lg border border-line bg-bg px-2.5 text-muted">
        <Search size={14} />
        <input
          aria-label="Quick connect"
          placeholder="Quick connect: user@host:port or postgres://user@host/db"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
          className="min-w-0 flex-1 bg-transparent text-text outline-none"
        />
      </label>
      <BackupChip />
      <ThemeMenu />
      <NotificationCenter />
    </header>
  );
}

/** Title-bar status: sync state, last backup, or "not backed up". Click → Backup & sync. */
function BackupChip() {
  const status = useBackup((s) => s.status);
  const notice = useBackup((s) => s.notice);
  const conflicts = status?.conflicts.length ?? 0;
  const drive = status?.drive;
  const source = status?.config.folder ? status : drive?.connected ? drive : null;
  const lastSyncAt = !conflicts && !notice && source && !source.syncing && !source.last_error && status?.has_password
    ? source.last_sync_at
    : null;
  const now = useDisplayTime(!!lastSyncAt, 30_000);
  // "3 added from Laptop" fades after a few seconds.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => useBackup.getState().clearNotice(), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const cfg = status?.config;
  let text = "Local only · not backed up";
  let tone = "bg-panel2 text-muted";
  if (conflicts) {
    text = `${conflicts} sync conflict${conflicts === 1 ? "" : "s"}`;
    tone = "bg-[#44391A] text-[#F7CB6A]";
  } else if (drive?.syncing) {
    text = "Syncing Drive…";
  } else if (drive?.connected && drive.last_error) {
    text = "Drive sync problem";
    tone = "bg-[#33232A] text-prod-fg";
  } else if (notice) {
    text = `Synced · ${summaryText(notice.summary)}`;
    tone = "bg-[#1e3d33] text-[#86E0B6]";
  } else if (cfg?.folder && status) {
    if (status.syncing) text = "Syncing…";
    else if (status.last_error) {
      text = "Sync problem";
      tone = "bg-[#33232A] text-prod-fg";
    } else if (!status.has_password) {
      text = "Sync: set a password";
      tone = "bg-[#44391A] text-[#F7CB6A]";
    } else if (lastSyncAt) text = `Synced ${ago(lastSyncAt, now)}`;
    else text = "Sync on";
  } else if (drive?.connected) {
    text = lastSyncAt ? `Drive synced ${ago(lastSyncAt, now)}` : "Drive connected";
  }
  return (
    <button
      onClick={() => useTabs.getState().openPage("backup")}
      title={drive?.last_error ?? status?.last_error ?? "Backup & sync"}
      className={clsx("flex-none rounded-full px-2.5 py-1 text-xs hover:brightness-110", tone)}
    >
      {text}
    </button>
  );
}

// --------------------------------------------------------------------------- icon rail

const railLabels: Record<string, string> = {
  Hosts: "Servers",
  "Hosts & identities": "Logins",
  "Keyboard shortcuts": "Shortcuts",
  "Backup & sync": "Backup",
  "Lock (Ctrl+L)": "Lock",
};

function IconRail() {
  const toggle = useUi((s) => s.toggleHostList);
  const hostListOpen = useUi((s) => s.hostListOpen);
  const activeTabId = useTabs((s) => s.activeTabId);
  const openPage = useTabs((s) => s.openPage);

  const item = (label: string, icon: ReactNode, onClick: () => void, active: boolean) => (
    <button
      title={label}
      onClick={onClick}
      className={clsx(
        "railItem",
        active ? "bg-accent-bg text-accent" : "text-muted hover:bg-panel2 hover:text-text",
      )}
    >
      {icon}
      <span>{railLabels[label] ?? label}</span>
    </button>
  );
  const page = (p: PageKind, label: string, icon: ReactNode) => item(label, icon, () => openPage(p), activeTabId === pageTabId(p));

  return (
    <nav aria-label="App sections" className="flex w-[68px] flex-none flex-col items-center gap-1.5 border-r border-line bg-panel py-2.5">
      {item("Hosts", <Server size={18} />, toggle, hostListOpen)}
      {page("dashboard", "Dashboard", <LayoutGrid size={18} />)}
      {page("snippets", "Snippets", <Zap size={18} />)}
      {page("tunnels", "Tunnels", <ArrowLeftRight size={18} />)}
      {page("hosts", "Hosts & identities", <KeyRound size={18} />)}
      {page("shortcuts", "Keyboard shortcuts", <Keyboard size={18} />)}
      {page("backup", "Backup & sync", <FolderSync size={18} />)}
      <span className="flex-1" />
      {item("Lock (Ctrl+L)", <Lock size={18} />, () => void lockApp(), false)}
      {page("settings", "Settings", <SlidersHorizontal size={18} />)}
    </nav>
  );
}

// --------------------------------------------------------------------------- host list

function HostList({
  onNewHost,
  onEditHost,
  onNewGroup,
  onEditGroup,
}: {
  onNewHost: (groupId: string | null) => void;
  onEditHost: (h: Host) => void;
  onNewGroup: () => void;
  onEditGroup: (g: Group) => void;
}) {
  const hosts = useHosts((s) => s.hosts);
  const groups = useHosts((s) => s.groups);
  const toggle = useUi((s) => s.toggleHostList);
  const width = useUi((s) => s.hostListWidth);
  const setWidth = useUi((s) => s.setHostListWidth);
  const compact = width < 190;
  const resize = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const showComputer = useKeys((s) => s.loaded && s.app.showThisComputer);
  const computerActive = useTabs((s) => s.activeTabId === serverTabId(COMPUTER_ID));
  const mode = useUi((s) => s.sidebar);
  const setMode = useUi((s) => s.setSidebar);
  const [filter, setFilter] = useState("");
  const [finding, setFinding] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const f = filter.trim().toLowerCase();
  const visible = useMemo(
    () =>
      f
        ? hosts.filter((h) => h.name.toLowerCase().includes(f) || h.address.toLowerCase().includes(f) || h.tags.some((t) => t.toLowerCase().includes(f)))
        : hosts,
    [hosts, f],
  );

  const renderGroup = (g: Group, depth: number): ReactNode => {
    const children = groups.filter((c) => c.parent_id === g.id);
    const own = visible.filter((h) => h.group_id === g.id);
    if (f && own.length === 0 && children.length === 0) return null;
    const isCollapsed = !!collapsed[g.id] && !f;
    return (
      <div key={g.id} className="flex flex-col gap-px">
        <div className="group/g flex h-[26px] min-w-0 items-center gap-1 pr-1 text-[11px] font-semibold text-muted" style={{ paddingLeft: compact ? Math.min(6 + depth * 8, 22) : 6 + depth * 12 }}>
          <button aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${g.name}`} aria-expanded={!isCollapsed} onClick={() => setCollapsed((c) => ({ ...c, [g.id]: !c[g.id] }))} className="grid h-5 w-5 shrink-0 place-items-center">
            {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          </button>
          <span aria-hidden className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: g.color }} />
          <span className="min-w-0 flex-1 truncate" title={g.name}>{g.name}</span>
          <div className="relative flex shrink-0">
            <button aria-label={`Add host to ${g.name}`} onClick={() => onNewHost(g.id)} className="grid h-5 w-5 place-items-center rounded opacity-0 hover:text-text group-hover/g:opacity-100 group-focus-within/g:opacity-100">
              <Plus size={12} />
            </button>
            <button aria-label={`Edit ${g.name}`} onClick={() => onEditGroup(g)} className="grid h-5 w-5 place-items-center rounded opacity-0 hover:text-text group-hover/g:opacity-100 group-focus-within/g:opacity-100">
              <Pencil size={11} />
            </button>
            <span className="pointer-events-none absolute right-0 self-center font-medium group-hover/g:hidden group-focus-within/g:hidden">{hosts.filter((h) => h.group_id === g.id).length}</span>
          </div>
        </div>
        {!isCollapsed && (
          <>
            {own.map((h) => (
              <HostRow key={h.id} host={h} depth={depth + 1} compact={compact} onEdit={() => onEditHost(h)} />
            ))}
            {children.map((c) => renderGroup(c, depth + 1))}
          </>
        )}
      </div>
    );
  };

  const ungrouped = visible.filter((h) => !h.group_id || !groups.some((g) => g.id === h.group_id));

  return (
    <nav aria-label="Hosts" className="relative flex flex-none flex-col gap-3 border-r border-line bg-panel px-2.5 py-3" style={{ width, maxWidth: "50%" }}>
      <div
        role="separator"
        aria-label="Resize servers sidebar"
        aria-orientation="vertical"
        aria-valuemin={HOST_LIST_MIN}
        aria-valuemax={HOST_LIST_MAX}
        aria-valuenow={width}
        tabIndex={0}
        className="absolute inset-y-0 -right-[3px] z-20 w-[6px] cursor-col-resize touch-none select-none hover:bg-accent-line focus-visible:bg-accent-line active:bg-accent-line"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          resize.current = { pointerId: e.pointerId, x: e.clientX, width: e.currentTarget.parentElement?.getBoundingClientRect().width ?? width };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const drag = resize.current;
          if (drag?.pointerId === e.pointerId) setWidth(drag.width + e.clientX - drag.x);
        }}
        onPointerUp={(e) => {
          if (resize.current?.pointerId === e.pointerId) e.currentTarget.releasePointerCapture(e.pointerId);
        }}
        onLostPointerCapture={() => { resize.current = null; }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          setWidth(width + (e.key === "ArrowRight" ? 16 : -16));
        }}
      />
      <div className={clsx("flex items-center gap-1", compact ? "flex-wrap" : "px-1")}>
        <div role="tablist" aria-label="Sidebar list" className={clsx("flex min-w-0 rounded-[7px] border border-line bg-bg p-0.5", compact && "w-full")}>
          {(["ssh", "sql"] as const).map((m) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              title={m === "ssh" ? "Servers (SSH)" : "Databases (SQL)"}
              className={clsx("h-[22px] min-w-0 rounded-[5px] text-[11px] font-semibold tracking-wider", compact ? "flex-1 px-1" : "px-2.5", mode === m ? "bg-accent-bg text-text" : "text-muted hover:text-text")}
            >
              {m.toUpperCase()}
            </button>
          ))}
        </div>
        {mode === "ssh" ? (
          <>
            <IconButton label="New group" className={compact ? "h-6 w-6 shrink-0" : "ml-auto h-[26px] w-[26px]"} onClick={onNewGroup}>
              <FolderPlus size={14} />
            </IconButton>
            <IconButton label="New host" className={clsx("shrink-0 border border-line bg-panel2 text-text", compact ? "h-6 w-6" : "h-[26px] w-[26px]")} onClick={() => onNewHost(null)}>
              <Plus size={14} />
            </IconButton>
          </>
        ) : (
          <>
            <IconButton label="Find databases on this PC" className={compact ? "h-6 w-6 shrink-0" : "ml-auto h-[26px] w-[26px]"} onClick={() => setFinding(true)}>
              <ScanSearch size={14} />
            </IconButton>
            <IconButton label="New database connection" className={clsx("shrink-0 border border-line bg-panel2 text-text", compact ? "h-6 w-6" : "h-[26px] w-[26px]")} onClick={() => useConnDialog.getState().open({})}>
              <Plus size={14} />
            </IconButton>
          </>
        )}
        <IconButton label="Collapse host list" className={clsx("shrink-0", compact ? "h-6 w-6" : "h-[26px] w-[26px]")} onClick={toggle}>
          <ChevronsLeft size={14} />
        </IconButton>
      </div>
      <label className="flex h-[30px] min-w-0 items-center gap-1.5 rounded-[7px] border border-line bg-bg px-2 text-muted focus-within:border-accent-line">
        <Search size={13} className="shrink-0" />
        <input
          aria-label={mode === "ssh" ? "Filter hosts" : "Filter databases"}
          placeholder={mode === "ssh" ? "Filter hosts or tags" : "Filter databases"}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none"
        />
      </label>
      {mode === "sql" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto">
          <DbConnections filter={filter} onFind={() => setFinding(true)} />
        </div>
      ) : (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 overflow-x-hidden overflow-y-auto">
        {showComputer && (!f || "this computer local".includes(f)) && <button onClick={() => useTabs.getState().openServer(COMPUTER_ID, "overview")} className={clsx("flex h-[30px] shrink-0 items-center gap-2 rounded-md px-2 text-left", computerActive ? "bg-accent-bg font-semibold" : "hover:bg-panel2")}><Monitor size={14} className="shrink-0 text-muted" /><span className="truncate">This computer</span></button>}
        {groups.filter((g) => !g.parent_id || !groups.some((p) => p.id === g.parent_id)).map((g) => renderGroup(g, 0))}
        {ungrouped.length > 0 && (
          <div className="flex flex-col gap-px">
            {groups.length > 0 && <div className="px-1.5 py-1 text-[11px] font-semibold text-muted">No group</div>}
            {ungrouped.map((h) => (
              <HostRow key={h.id} host={h} depth={groups.length > 0 ? 1 : 0} compact={compact} onEdit={() => onEditHost(h)} />
            ))}
          </div>
        )}
        {hosts.length === 0 && <p className="px-2 text-xs leading-relaxed text-muted">No hosts yet. Add one with the + button.</p>}
      </div>
      )}
      <span className={clsx("border-t border-line px-1.5 pt-2.5 text-[11px] text-muted", compact ? "truncate" : "leading-relaxed")} title="Click a server or database to open a tab. Nothing connects until you do.">
        {mode === "ssh" ? "Click a server to open it as a tab. Nothing connects until you do." : "Click a database to open it as a tab. Nothing connects until you do."}
      </span>
      {finding && <FindLocalDialog onClose={() => setFinding(false)} />}
    </nav>
  );
}

function HostRow({ host, depth, compact, onEdit }: { host: Host; depth: number; compact: boolean; onEdit: () => void }) {
  const openServer = useTabs((s) => s.openServer);
  const isOpen = useTabs((s) => s.tabs.some((t) => t.id === serverTabId(host.id)));
  const isActive = useTabs((s) => s.activeTabId === serverTabId(host.id));
  const state = useSessions((s) => (isOpen ? s.byHost[host.id]?.state : undefined));
  const menu = useContextMenu();
  const items: MenuItem[] = [
    { label: "Open", onClick: () => openServer(host.id, host.start_view, host.start_folder) },
    { label: "Open terminal", onClick: () => openServer(host.id, "terminal", host.start_folder) },
    { kind: "separator" },
    { label: "Edit…", icon: <Pencil size={13} />, onClick: onEdit },
    {
      label: "Duplicate",
      icon: <Copy size={13} />,
      onClick: () => void useHosts.getState().duplicateHost(host).then((copy) => shellHooks.editHost(copy))
        .catch((error) => notify("Could not duplicate server", error instanceof Error ? error.message : asCoreError(error).message)),
    },
  ];
  return (
    <div
      onContextMenu={menu.open(items)}
      className={clsx("group/h flex h-[30px] min-w-0 items-center gap-1.5 rounded-md pr-1", isActive ? "bg-accent-bg" : "hover:bg-panel2")}
      style={{ paddingLeft: compact ? 6 + Math.min(depth, 1) * 6 : 8 + depth * 12 }}
    >
      <button
        onClick={() => openServer(host.id, host.start_view, host.start_folder)}
        onDoubleClick={() => openServer(host.id, "terminal", host.start_folder)}
        title={`${host.name} · ${host.address}${host.env_label === "prod" ? " · PRODUCTION" : ""}`}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        <StatusDot state={state} />
        <span className={clsx("min-w-0 flex-1 truncate", isOpen && "font-semibold")}>{host.name}</span>
        {host.env_label === "prod" && (compact ? <span title="Production" aria-label="Production" className="h-2 w-2 shrink-0 rounded-sm bg-prod-fg" /> : <EnvTag env="prod" />)}
      </button>
      <button aria-label={`Edit ${host.name}`} onClick={onEdit} className="grid h-6 w-6 place-items-center rounded text-muted hover:text-text opacity-60 hover:opacity-100">
        <Pencil size={12} />
      </button>
      {menu.node}
    </div>
  );
}

// --------------------------------------------------------------------------- tab bar

const pageMeta: Record<PageKind, { label: string; icon: ReactNode }> = {
  dashboard: { label: "Dashboard", icon: <LayoutGrid size={13} /> },
  snippets: { label: "Snippets", icon: <Zap size={13} /> },
  tunnels: { label: "Tunnels", icon: <ArrowLeftRight size={13} /> },
  hosts: { label: "Hosts & identities", icon: <KeyRound size={13} /> },
  settings: { label: "Settings", icon: <SlidersHorizontal size={13} /> },
  shortcuts: { label: "Shortcuts", icon: <Keyboard size={13} /> },
  backup: { label: "Backup & sync", icon: <FolderSync size={13} /> },
};

function TabBar() {
  const tabs = useTabs((s) => s.tabs);
  const activeTabId = useTabs((s) => s.activeTabId);
  const activate = useTabs((s) => s.activate);
  const hosts = useHosts((s) => s.hosts);
  const sessions = useSessions((s) => s.byHost);
  const sessionErrors = useSessions((s) => s.errors);
  const conns = useSql((s) => s.conns);
  if (tabs.length === 0)
    return (
      <div className="flex h-10 border-b border-line bg-panel">
        <NewTabButton />
      </div>
    );
  return (
    <div role="tablist" aria-label="Open tabs" className="flex h-[32px] flex-none items-stretch overflow-x-auto border-b border-line bg-panel">
      {tabs.map((t) => {
        const active = t.id === activeTabId;
        const host = t.kind === "server" ? hosts.find((h) => h.id === t.hostId) : undefined;
        const state = t.kind === "server" ? (sessionErrors[t.hostId] ? "error" : sessions[t.hostId]?.state) : undefined;
        const conn = t.kind === "db" && t.target.kind === "saved" ? conns.find((c) => c.id === (t.target as { id: string }).id) : undefined;
        const prod = (host ?? conn)?.env_label === "prod";
        return (
          <div
            key={t.id}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            onClick={() => activate(t.id)}
            onAuxClick={(e) => e.button === 1 && void closeTab(t)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
              e.preventDefault();
              activate(t.id);
            }}
            className={clsx(
              "group/t flex cursor-pointer items-center gap-2 border-r border-t-2 border-r-line pr-2 pl-3.5 whitespace-nowrap",
              active ? (prod ? "border-t-bad" : "border-t-accent") : "border-t-transparent",
              active ? (t.kind === "server" || t.kind === "db" ? "bg-term text-text" : "bg-bg text-text") : "text-muted hover:text-text",
            )}
          >
            {t.kind === "server" ? (
              <>
                <StatusDot state={state} />
                {host?.name ?? "deleted host"}
                {state === "reconnecting" && <span className="text-xs text-warn">Reconnecting</span>}
                {state === "error" && <span className="text-xs text-bad">Disconnected</span>}
                {host && <EnvTag env={host.env_label} />}
              </>
            ) : t.kind === "computer" ? (
              <><Monitor size={13} className="text-muted" />This computer</>
            ) : t.kind === "local" ? (
              <>
                <TerminalSquare size={13} className="text-muted" />
                {t.title}
              </>
            ) : t.kind === "db" ? (
              <DbTabLabel tabId={t.id} title={conn?.name ?? t.title} env={conn?.env_label} />
            ) : (
              <>
                {pageMeta[t.page].icon}
                {pageMeta[t.page].label}
              </>
            )}
            <button
              aria-label="Close tab"
              onClick={(e) => {
                e.stopPropagation();
                void closeTab(t);
              }}
              className={clsx("grid h-5 w-5 place-items-center rounded text-muted hover:bg-panel2 hover:text-text", !active && "opacity-0 group-hover/t:opacity-100 group-focus-within/t:opacity-100")}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
      <NewTabButton />
    </div>
  );
}

/** "+" at the end of the tab bar: open a local terminal (PowerShell, cmd, WSL, Git Bash, zsh…). */
export function NewTabButton() {
  const shells = useLocalShells((s) => s.shells);
  const openLocal = useTabs((s) => s.openLocal);
  const suspended = useContext(ModalsSuspended);
  const [anchor, setAnchor] = useState<{ x: number; y: number; trigger: HTMLButtonElement } | null>(null);
  useEffect(() => { if (suspended) setAnchor(null); }, [suspended]);
  return (
    <div className="flex shrink-0 items-center">
      <button
        aria-label="New local terminal"
        aria-haspopup="menu"
        aria-expanded={!!anchor && !suspended}
        title="New local terminal"
        onClick={({ currentTarget }) => {
          if (anchor) {
            currentTarget.focus();
            setAnchor(null);
            return;
          }
          const rect = currentTarget.getBoundingClientRect();
          setAnchor({ x: rect.left, y: rect.bottom + 4, trigger: currentTarget });
          void useLocalShells.getState().load();
        }}
        className="grid h-full w-10 place-items-center text-muted hover:text-text focus-visible:outline-offset-[-2px]"
      >
        <Plus size={14} />
      </button>
      {anchor && <ContextMenu
        {...anchor}
        label="Local terminal"
        onClose={() => setAnchor(null)}
        items={shells?.length ? shells.map((shell) => ({
          label: shell.label,
          icon: <TerminalSquare size={13} />,
          onClick: () => openLocal(shell.id, shell.label),
        })) : [{ kind: "label", label: shells ? "No local shells found" : "Looking for shells…" }]}
      />}
    </div>
  );
}

function EmptyState({ onNewHost }: { onNewHost: () => void }) {
  const hasHosts = useHosts((s) => s.hosts.length > 0);
  return (
    <div className="grid h-full place-items-center">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <Server size={28} className="text-muted" />
        <h2 className="m-0 text-base font-semibold">{hasHosts ? "Pick a server on the left" : "Add your first server"}</h2>
        <p className="m-0 leading-relaxed text-muted">
          {hasHosts ? "It opens as a tab with its terminal. Nothing connects until you open it." : "Hosts, logins and keys stay on this computer, encrypted."}
        </p>
        {!hasHosts && (
          <div className="flex gap-2">
            <button onClick={onNewHost} className="h-9 rounded-lg bg-accent px-4 font-semibold text-bg">
              Add host
            </button>
            <button onClick={() => shellHooks.openImport()} className="h-9 rounded-lg border border-line px-4 hover:bg-panel2">
              Import…
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Database tab label: engine dot, "name · database", env tag. */
function DbTabLabel({ tabId, title, env }: { tabId: string; title: string; env?: string }) {
  const sessionDb = useSql((s) => {
    // the tab's session is the one its SqlTab registered under this tab id
    const meta = Object.values(s.sessions).find((m) => m.tabKey === tabId);
    return meta ? `${meta.state}|${meta.database ?? ""}` : "";
  });
  const [state, db] = sessionDb ? sessionDb.split("|") : ["", ""];
  return (
    <>
      <StatusDot state={state === "connected" ? "connected" : state === "lost" ? "error" : undefined} />
      <Database size={13} className="text-muted" />
      {title}
      {db && !title.includes(db) && <span className="text-muted">· {db}</span>}
      {env && <EnvTag env={env} />}
    </>
  );
}
