import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { AlertTriangle, FolderOpen, Loader2, MoreHorizontal, Plus, Radio, ShieldAlert, ShieldQuestion, Terminal as TermIcon, X } from "lucide-react";
import { COMPUTER_ID } from "../local/target";
import { ComputerDatabases } from "../local/ComputerDatabases";
import { useLocalShells } from "../local/LocalTab";
import { useKeys } from "../../stores/keys";
import { Select } from "../../ui/primitives";
import { useContextMenu } from "../../ui/ContextMenu";
import { fitViews } from "./fitViews";
import { isProblem, useDocker } from "../../stores/docker";
import { useFiles } from "../../stores/files";
import { useEditor } from "../../stores/editor";
import { FileBrowser } from "../files/FileBrowser";
import { ImageImportStatus } from "../docker/DockerTools";
import { TransfersStrip } from "../files/TransfersStrip";
import { DockerView } from "../docker/DockerView";
import { ServicesView } from "../services/ServicesView";
import { LogsView } from "../logs/LogsView";
import { ProcessesView } from "../processes/ProcessesView";
import { ServerDbView } from "../sql/ServerDbView";
import { SearchView } from "../search/SearchView";
const EditorWorkspace = lazy(() => import("../editor/EditorWorkspace").then((module) => ({ default: module.EditorWorkspace })));
import { useTermUi } from "../../stores/termui";
import { api, asCoreError } from "../../ipc/api";
import type { Host } from "../../ipc/bindings/Host";
import { useHosts } from "../../stores/hosts";
import { useMetrics } from "../../stores/metrics";
import { ago, useSync } from "../../stores/sync";
import { useSessions } from "../../stores/sessions";
import { useTabs, type View } from "../../stores/tabs";
import { useUi } from "../../stores/ui";
import { useVault } from "../../stores/vault";
import { Button } from "../../ui/primitives";
import { bytes, pct, rate, uptime } from "../../ui/format";
import { SessionMenu } from "./terminal/SessionMenu";
import { TerminalPane } from "./terminal/TerminalPane";
import { SnippetBar } from "../snippets/SnippetBar";
import { terminalRegistry } from "./terminal/registry";
const GitView = lazy(() => import("../git/GitView").then((module) => ({ default: module.GitView })));

const VIEWS: { id: View; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "terminal", label: "Terminal" },
  { id: "files", label: "Files" },
  { id: "editor", label: "Editor" },
  { id: "search", label: "Search" },
  { id: "git", label: "Git" },
  { id: "docker", label: "Docker" },
  { id: "database", label: "Database" },
  { id: "services", label: "Services" },
  { id: "processes", label: "Processes" },
  { id: "logs", label: "Logs" },
  { id: "settings", label: "Settings" },
];

/** Keeps a view mounted after its first open; hidden views keep their state (scroll, filters, selection). */
function Keep({ show, children }: { show: boolean; children: ReactNode }) {
  return (
    <div className="absolute inset-0" style={{ display: show ? "block" : "none" }}>
      {children}
    </div>
  );
}

interface Props {
  hostId: string;
  active: boolean;
  onEditHost: (h: Host) => void;
}

/**
 * One tab per server. Views mount on first open and then stay mounted (hidden),
 * so terminals, scroll and inputs survive switching views or tabs.
 */
export function ServerTab({ hostId, active, onEditHost }: Props) {
  const local = hostId === COMPUTER_ID;
  const enabled = useKeys((s) => s.loaded && s.app.showThisComputer);
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const views = useTabs((s) => s.views[hostId]);
  const setView = useTabs((s) => s.setView);
  const info = useSessions((s) => s.byHost[hostId]);
  const attach = useSessions((s) => s.attach);
  const [everConnected, setEverConnected] = useState(local);
  const [visited, setVisited] = useState<View[]>([]);
  const windowActive = useUi((s) => s.windowActive);
  const unlocked = useVault((s) => !!s.status?.unlocked);
  const deferred = useTabs((s) => !!s.deferred[hostId]);
  const disconnected = !local && info?.state !== "connected";
  const resourceActive = active && windowActive && unlocked && !deferred && (local ? enabled : !disconnected);

  useEffect(() => {
    if (resourceActive && views) setVisited((current) => current.includes(views.active) ? current : [...current, views.active]);
  }, [resourceActive, views?.active]);

  // Connect when the tab is shown for the first time (not before). Restored tabs wait for a click.
  useEffect(() => {
    if (!local && active && unlocked && !deferred) void attach(hostId);
  }, [active, unlocked, deferred, hostId, attach, local]);

  useEffect(() => {
    if (info?.state === "connected") setEverConnected(true);
  }, [info?.state]);

  if (!views) return null;
  const show = (v: View) => active && views.active === v;
  const visible = (v: View) => resourceActive && views.active === v;
  const mounted = (v: View) => visited.includes(v) || visible(v);

  return (
    <div className="absolute inset-0 flex-col" style={{ display: active ? "flex" : "none" }}>
      <ViewBar hostId={hostId} current={views.active} disconnected={disconnected} onSelect={(v) => (v === "settings" && host ? onEditHost(host) : setView(hostId, v))} />
      {!local && <ConnectionBanner hostId={hostId} host={host} cached={everConnected} onEditHost={onEditHost} />}
      {views.active !== "docker" && <ImageImportStatus hostId={hostId} disconnected={disconnected} activeOnly />}
      {!local && views.active !== "files" && <TransfersStrip hostId={hostId} activeUploadsOnly />}
      {local && deferred && enabled && <div className="flex items-center gap-3 border-b border-line bg-panel px-4 py-2 text-muted">This computer is paused after restoring tabs.<Button onClick={() => useTabs.getState().setDeferred(COMPUTER_ID, false)}>Open This computer</Button></div>}
      {local && !enabled && <div className="border-b border-line bg-panel px-4 py-2 text-muted">This computer is disabled in Settings. Local requests are paused; drafts and running terminals are retained.</div>}
      {!local && views.active === "terminal" && <SnippetBar hostId={hostId} disconnected={disconnected} />}
      <div ref={(element) => { if (element && local) element.inert = !resourceActive; }} className="relative min-h-0 flex-1 bg-term">
        {mounted("terminal") && everConnected && <TerminalView hostId={hostId} visible={show("terminal")} active={visible("terminal")} disconnected={disconnected} />}
        {views.opened.includes("terminal") && !everConnected && show("terminal") && <Waiting hostId={hostId} />}
        {views.opened.includes("overview") && show("overview") && <OverviewView hostId={hostId} />}
        {(["files", "editor", "search", "git", "docker", "database", "services", "processes", "logs"] as const).map(
          (v) =>
            views.opened.includes(v) &&
            !everConnected &&
            show(v) && <Waiting key={v} hostId={hostId} />,
        )}
        {everConnected && mounted("files") && (
          <Keep show={show("files")}>
            <FileBrowser hostId={hostId} visible={visible("files")} disconnected={disconnected} variant="full" />
          </Keep>
        )}
        {everConnected && mounted("editor") && (
          <Keep show={show("editor")}>
            <Suspense fallback={<div role="status" className="p-4 text-muted">Loading file editor…</div>}><EditorWorkspace hostId={hostId} visible={visible("editor")} disconnected={disconnected} /></Suspense>
          </Keep>
        )}
        {everConnected && mounted("search") && (
          <Keep show={show("search")}>
            <SearchView hostId={hostId} visible={visible("search")} />
          </Keep>
        )}
        {everConnected && mounted("git") && (
          <Keep show={show("git")}>
            <Suspense fallback={<div role="status" className="p-4 text-muted">Loading Git…</div>}><GitView hostId={hostId} visible={visible("git")} /></Suspense>
          </Keep>
        )}
        {everConnected && mounted("docker") && (
          <Keep show={show("docker")}>
            <DockerView hostId={hostId} visible={visible("docker")} disconnected={disconnected} />
          </Keep>
        )}
        {everConnected && mounted("database") && (
          <Keep show={show("database")}>
            {local ? <ComputerDatabases visible={show("database")} requestsActive={visible("database")} /> : <ServerDbView hostId={hostId} visible={show("database")} requestsActive={visible("database")} disconnected={disconnected} />}
          </Keep>
        )}
        {everConnected && mounted("services") && (
          <Keep show={show("services")}>
            <ServicesView hostId={hostId} visible={visible("services")} />
          </Keep>
        )}
        {everConnected && mounted("processes") && (
          <Keep show={show("processes")}>
            <ProcessesView hostId={hostId} visible={visible("processes")} />
          </Keep>
        )}
        {everConnected && mounted("logs") && (
          <Keep show={show("logs")}>
            <LogsView hostId={hostId} visible={visible("logs")} />
          </Keep>
        )}
      </div>
      {(!local || views.active === "overview") && <StatsBar hostId={hostId} visible={resourceActive} />}
    </div>
  );
}

const TAB_GAP = 2;
const MORE_WIDTH = 36;

function ViewBar({ hostId, current, disconnected, onSelect }: { hostId: string; current: View; disconnected: boolean; onSelect: (v: View) => void }) {
  const views = useTabs((s) => s.views[hostId]);
  const panelOpen = useFiles((s) => s.byHost[hostId]?.panelOpen ?? false);
  const patchFiles = useFiles((s) => s.patch);
  const editorDirty = useEditor((s) => (s.byHost[hostId]?.docs ?? []).some((d) => d.dirty));
  const dockerProblem = useDocker((s) => (s.byHost[hostId]?.containers ?? []).some(isProblem));
  const broadcast = useTermUi((s) => s.broadcast);
  const setBroadcast = useTermUi((s) => s.setBroadcast);
  const addTerminal = useTabs((s) => s.addTerminal);
  const closeTerminal = useTabs((s) => s.closeTerminal);
  const setActiveTerminal = useTabs((s) => s.setActiveTerminal);
  const list = VIEWS.filter((v) => hostId !== COMPUTER_ID || !["services", "processes", "logs", "settings"].includes(v.id));
  const activeIndex = list.findIndex((v) => v.id === current);
  const box = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<number[] | null>(null);
  const more = useContextMenu();

  // One line always: measure every tab (hidden copy), show what fits, the rest goes in ⋯.
  useLayoutEffect(() => {
    const el = box.current;
    const m = measure.current;
    if (!el || !m) return;
    const calc = () => {
      // Hidden (inactive server tab) or not laid out yet: keep what is shown.
      if (el.clientWidth === 0) return;
      const widths = Array.from(m.children, (c) => (c as HTMLElement).offsetWidth + TAB_GAP);
      const next = fitViews(widths, el.clientWidth, activeIndex, MORE_WIDTH);
      setShown((cur) => (cur && cur.length === next.length && cur.every((v, i) => v === next[i]) ? cur : next));
      el.scrollLeft = 0;
    };
    calc();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(calc);
    ro.observe(el);
    ro.observe(m);
    return () => ro.disconnect();
  }, [activeIndex, list.length]);

  const visible = shown ?? list.map((_, i) => i);
  const hidden = list.filter((_, i) => !visible.includes(i));

  const label = (v: (typeof VIEWS)[number]) => (
    <>
      {v.id === "terminal" && <TermIcon size={13} />}
      {v.label}
      {v.id === "terminal" && views && views.terminals.length > 0 && <span className="font-normal text-muted">{views.terminals.length}</span>}
      {v.id === "editor" && editorDirty && <span aria-label="unsaved changes" className="h-1.5 w-1.5 rounded-full bg-text" />}
      {v.id === "docker" && dockerProblem && <span aria-label="problems" className="h-1.5 w-1.5 rounded-full bg-warn" />}
    </>
  );
  const tabClass = "flex h-7 flex-none items-center gap-1.5 rounded-md px-3 whitespace-nowrap";

  return (
    <div className="flex h-[46px] flex-none items-center gap-2 border-b border-line bg-term px-2.5 pt-1">
      <div ref={box} className="relative flex min-w-0 flex-1 items-center overflow-hidden">
        {/* Hidden copy for measuring (not a tab, not focusable); in a zero-size box so it never makes the bar scroll. */}
        <div aria-hidden className="pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden">
          <div ref={measure} className="flex w-max gap-0.5">
            {list.map((v) => (
              <span key={v.id} className={clsx(tabClass, "font-medium")}>
                {label(v)}
              </span>
            ))}
          </div>
        </div>
        <div role="tablist" aria-label="Server views" className="flex min-w-0 items-center gap-0.5">
          {list.map((v, i) =>
            visible.includes(i) ? (
              <button
                key={v.id}
                role="tab"
                aria-selected={current === v.id}
                onClick={() => onSelect(v.id)}
                className={clsx(tabClass, current === v.id ? "bg-panel2 font-medium text-text" : "text-muted hover:text-text")}
              >
                {label(v)}
              </button>
            ) : null,
          )}
        </div>
        {hidden.length > 0 && (
          <button
            aria-label={`More views: ${hidden.map((v) => v.label).join(", ")}`}
            title={hidden.map((v) => v.label).join(", ")}
            onClick={more.below(() => hidden.map((v) => ({ label: v.label, onClick: () => onSelect(v.id) })))}
            className={clsx(
              "ml-0.5 grid h-7 w-8 flex-none place-items-center rounded-md text-muted hover:bg-panel2 hover:text-text",
              hidden.some((v) => (v.id === "editor" && editorDirty) || (v.id === "docker" && dockerProblem)) && "text-text",
            )}
          >
            <MoreHorizontal size={16} />
          </button>
        )}
        {more.node}
      </div>
      {current === "terminal" && views && (
        <div className="flex min-w-0 flex-shrink items-center gap-0.5 overflow-x-auto rounded-[7px] border border-line p-0.5 [scrollbar-width:none]">
          {views.terminals.map((t) => (
            <span key={t.key} className={clsx("group/s flex h-6 flex-none items-center rounded-[5px] font-mono text-[11px] whitespace-nowrap", views.activeTerminal === t.key ? "bg-panel2 text-text" : "text-muted")}>
              <button title={t.tmuxId ? "Persistent tmux session" : t.title} className="max-w-44 truncate pl-2.5 pr-1" onClick={() => setActiveTerminal(hostId, t.key)}>
                {t.tmuxId && <span className="mr-1 text-accent">tmux</span>}
                {t.title}
              </button>
              <button
                aria-label={`${t.tmuxId ? "Detach" : "Close"} ${t.title}`}
                title={t.tmuxId ? "Detach and keep running" : "Close terminal"}
                className="grid h-5 w-5 place-items-center rounded opacity-0 group-hover/s:opacity-100 hover:text-text"
                onClick={() => {
                  terminalRegistry.dispose(t.key);
                  closeTerminal(hostId, t.key);
                }}
              >
                <X size={10} />
              </button>
            </span>
          ))}
          <button aria-label="New terminal on this server" title={disconnected ? "Reconnect to open a terminal" : "New terminal"} disabled={disconnected} onClick={() => addTerminal(hostId)} className="grid h-6 w-6 flex-none place-items-center rounded-[5px] text-muted hover:text-text">
            <Plus size={12} />
          </button>
        </div>
      )}
      {hostId !== COMPUTER_ID && current === "terminal" && <SessionMenu hostId={hostId} />}
      {hostId !== COMPUTER_ID && current === "terminal" && (
        <button
          disabled={disconnected}
          onClick={() => setBroadcast(broadcast.mode === "off" ? "tab" : broadcast.mode === "tab" ? "all" : "off", hostId)}
          aria-pressed={broadcast.mode !== "off"}
          aria-label="Broadcast"
          title="Broadcast: type into several terminals at once (off → this tab → all tabs)"
          className={clsx(
            "flex h-7 flex-none items-center gap-1.5 rounded-md border px-2.5 text-xs whitespace-nowrap",
            broadcast.mode !== "off" ? "border-[#6A5828] bg-[#352F20] text-[#F7CB6A]" : "border-line text-muted hover:text-text",
          )}
        >
          <Radio size={13} />
          {/* Text only on wide windows; the icon (and its tooltip) stays. */}
          <span className="hidden xl:inline">{broadcast.mode === "off" ? "Broadcast" : broadcast.mode === "tab" ? "Broadcast: this tab" : "Broadcast: all tabs"}</span>
        </button>
      )}
      {current === "terminal" && (
        <button
          onClick={() => patchFiles(hostId, { panelOpen: !panelOpen })}
          aria-pressed={panelOpen}
          aria-label="Files panel"
          title="Files panel"
          className={clsx(
            "flex h-7 flex-none items-center gap-1.5 rounded-md border px-2.5 text-xs whitespace-nowrap",
            panelOpen ? "border-accent-line bg-accent-bg text-text" : "border-line text-muted hover:text-text",
          )}
        >
          <FolderOpen size={13} />
          <span className="hidden xl:inline">Files panel</span>
        </button>
      )}
    </div>
  );
}

function TerminalView({ hostId, visible, active, disconnected }: { hostId: string; visible: boolean; active: boolean; disconnected: boolean }) {
  const views = useTabs((s) => s.views[hostId]);
  const panelOpen = useFiles((s) => s.byHost[hostId]?.panelOpen ?? false);
  const broadcast = useTermUi((s) => s.broadcast);
  const setBroadcast = useTermUi((s) => s.setBroadcast);
  const broadcasting = broadcast.mode === "all" || (broadcast.mode === "tab" && broadcast.hostId === hostId);
  if (!views) return null;
  return (
    <div className="absolute inset-0 flex" style={{ display: visible ? "flex" : "none" }}>
      <div className="relative min-w-0 flex-1">
        {broadcasting && (
          <div className="absolute inset-x-0 top-0 z-10 flex items-center gap-2 border-b border-[#6A5828] bg-[#352F20] px-3 py-1 text-xs text-[#F7CB6A]">
            <Radio size={12} /> Broadcasting — what you type goes to {terminalRegistry.broadcastTargets()} terminals
            {broadcast.mode === "all" ? " in all tabs" : " in this tab"}
            <button onClick={() => setBroadcast("off", null)} className="ml-auto text-text underline">
              Stop
            </button>
          </div>
        )}
        {views.terminals.map((t) => (
          hostId === COMPUTER_ID ? <ComputerTerminal key={t.key} termKey={t.key} visible={visible && views.activeTerminal === t.key} active={active && views.activeTerminal === t.key} cwd={t.cwd} container={t.container} /> : <TerminalPane key={t.key} termKey={t.key} hostId={hostId} visible={visible && views.activeTerminal === t.key} active={active && views.activeTerminal === t.key} disconnected={disconnected} opts={{ cwd: t.cwd, container: t.container, mode: t.mode, tmuxId: t.tmuxId }} />
        ))}
        {views.terminals.length === 0 && <div className="grid h-full place-items-center text-muted">No terminals. Use + to open one.</div>}
      </div>
      {panelOpen && (
        <div className="w-[340px] flex-none border-l border-line">
          <FileBrowser hostId={hostId} visible={active} disconnected={disconnected} variant="panel" />
        </div>
      )}
    </div>
  );
}

function ConnectionBanner({ hostId, host, cached, onEditHost }: { hostId: string; host?: Host; cached: boolean; onEditHost: (h: Host) => void }) {
  const info = useSessions((s) => s.byHost[hostId]);
  const err = useSessions((s) => s.errors[hostId]);
  const attaching = useSessions((s) => s.attaching[hostId]);
  const attach = useSessions((s) => s.attach);
  const detach = useSessions((s) => s.detach);
  const clearError = useSessions((s) => s.clearError);
  const [busy, setBusy] = useState(false);
  const [trustErr, setTrustErr] = useState<string | null>(null);

  const retry = async () => {
    clearError(hostId);
    await detach(hostId);
    await attach(hostId);
  };

  if (err?.kind === "unknown_host_key" || err?.kind === "host_key_changed") {
    const changed = err.kind === "host_key_changed";
    return (
      <Banner tone={changed ? "bad" : "info"} icon={changed ? <ShieldAlert size={16} /> : <ShieldQuestion size={16} />}>
        <div className="flex flex-1 flex-col gap-1">
          <strong>{changed ? "The server's host key CHANGED" : `First connection to ${host?.name ?? "this host"}`}</strong>
          <span className="text-muted">
            {changed
              ? "This can mean the server was reinstalled — or that someone is intercepting the connection. Only continue if you know why."
              : "Check this fingerprint matches the server before trusting it:"}
          </span>
          <code className="font-mono text-xs text-text">{err.fingerprint}</code>
          {trustErr && <span className="text-prod-fg">{trustErr}</span>}
        </div>
        <Button
          variant={changed ? "danger" : "primary"}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api.hostTrustKey(hostId, err.fingerprint!);
              setTrustErr(null);
              await retry();
            } catch (e) {
              setTrustErr(asCoreError(e).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {changed ? "I replaced the server — trust new key" : "Trust and connect"}
        </Button>
      </Banner>
    );
  }

  if (attaching || info?.state === "connecting") {
    return (
      <Banner tone="info" icon={<Loader2 size={16} className="animate-spin" />}>
        <span>Connecting to {host?.address ?? "host"}…</span>
      </Banner>
    );
  }
  if (info?.state === "reconnecting") {
    return (
      <Banner tone="warn" icon={<Loader2 size={16} className="animate-spin" />}>
        <div className="min-w-0 flex-1">
          <div className="font-medium">Reconnecting…</div>
          <div className="text-xs text-muted">Remote actions are paused. Showing last known data.</div>
        </div>
        {info.error && <span className="text-xs text-muted">{info.error}</span>}
      </Banner>
    );
  }
  if (err || info?.state === "error" || (cached && info?.state !== "connected")) {
    const reason = err?.message ?? info?.error;
    const unreachable = reason && /timed out|timeout|unreachable|connection refused|could not resolve|no route/i.test(reason);
    const authFailed = err?.kind === "secret_required" || err?.kind === "auth_failed" || reason === "authentication failed" || reason?.startsWith("secret required:");
    return (
      <Banner tone="bad" icon={<AlertTriangle size={16} />}>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{unreachable ? "Server unreachable" : "Disconnected"}</div>
          {(trustErr || reason) && <div className="break-words text-xs text-muted">{trustErr || reason}</div>}
          {cached && <div className="text-xs text-muted">Remote actions are paused. Showing last known data.</div>}
        </div>
        {host && authFailed && <Button onClick={() => onEditHost(host)}>Edit login</Button>}
        <Button disabled={busy} onClick={() => {
          setBusy(true);
          setTrustErr(null);
          void retry().catch((e: unknown) => setTrustErr(asCoreError(e).message)).finally(() => setBusy(false));
        }}>Reconnect</Button>
      </Banner>
    );
  }
  return null;
}

function Banner({ tone, icon, children }: { tone: "info" | "warn" | "bad"; icon: ReactNode; children: ReactNode }) {
  return (
    <div
      role="status"
      className={clsx(
        "flex items-center gap-3 border-b px-4 py-2.5",
        tone === "info" && "border-accent-line bg-[#22304A]",
        tone === "warn" && "border-[#6A5828] bg-[#2F2A1E]",
        tone === "bad" && "border-[#5A2D33] bg-[#33232A]",
      )}
    >
      <span className={clsx(tone === "info" && "text-accent", tone === "warn" && "text-warn", tone === "bad" && "text-bad")}>{icon}</span>
      {children}
    </div>
  );
}

/** Shown until the first connection. Never a dead end: it says why and offers Connect. */
function Waiting({ hostId }: { hostId: string }) {
  const info = useSessions((s) => s.byHost[hostId]);
  const attaching = useSessions((s) => s.attaching[hostId]);
  const err = useSessions((s) => s.errors[hostId]);
  const attach = useSessions((s) => s.attach);
  const detach = useSessions((s) => s.detach);
  const clearError = useSessions((s) => s.clearError);
  const busy = attaching || info?.state === "connecting" || info?.state === "reconnecting";
  return (
    <div className="grid h-full place-items-center">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center text-muted">
        {busy ? (
          <span className="flex items-center gap-2">
            <Loader2 size={15} className="animate-spin text-accent" /> Connecting…
          </span>
        ) : (
          <>
            <span>{err || info?.state === "error" ? "Not connected — see the message above." : "Not connected yet."}</span>
            <Button
              variant="primary"
              onClick={async () => {
                useTabs.getState().setDeferred(hostId, false);
                clearError(hostId);
                await detach(hostId);
                await attach(hostId);
              }}
            >
              Connect
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function OverviewView({ hostId }: { hostId: string }) {
  const m = useMetrics((s) => s.byHost[hostId]);
  const last = m?.last;
  const snap = useSync((s) => s.snapshots[hostId]);
  const history = m?.history ?? [];
  const cpu = history.map((s) => s.cpu_pct ?? 0);
  const ram = history.map((s) => (s.ram_total_bytes ? (100 * s.ram_used_bytes) / s.ram_total_bytes : 0));
  const rx = history.map((s) => s.net_rx_bps ?? 0);
  const tx = history.map((s) => s.net_tx_bps ?? 0);
  const netMax = Math.max(1, ...rx, ...tx);
  const ramPct = last && last.ram_total_bytes ? (100 * last.ram_used_bytes) / last.ram_total_bytes : null;
  const d = snap?.docker;
  const loadUnavailable = hostId === COMPUTER_ID && typeof navigator !== "undefined" && /Win/.test(navigator.platform);
  return (
    <div className="absolute inset-0 overflow-auto bg-bg p-5">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
        <Card label="CPU" value={pct(last?.cpu_pct)} sub={loadUnavailable ? "" : `load ${last?.load1.toFixed(2) ?? "—"}`} pct={last?.cpu_pct ?? 0}>
          <Spark values={cpu} />
        </Card>
        <Card label="Memory" value={bytes(last?.ram_used_bytes)} sub={`of ${bytes(last?.ram_total_bytes)}`} pct={ramPct ?? 0}>
          <Spark values={ram} />
        </Card>
        <Card label={hostId === COMPUTER_ID ? "Disk · home volume" : "Disk /"} value={pct(last?.disk_pct)} sub={`${bytes(last?.disk_used_bytes)} of ${bytes(last?.disk_total_bytes)}`} pct={last?.disk_pct ?? 0} />
        <Card label="Network" value={`↓ ${rate(last?.net_rx_bps)}`} sub={`↑ ${rate(last?.net_tx_bps)}`} pct={0}>
          <Spark values={rx.map((v) => (100 * v) / netMax)} second={tx.map((v) => (100 * v) / netMax)} />
        </Card>
        <Card label="Uptime" value={uptime(last?.uptime_s)} sub={loadUnavailable ? "" : `load ${last ? `${last.load1} · ${last.load5} · ${last.load15}` : "—"}`} pct={0} />
        {snap && (
          <Card label="Last dashboard sync" value={snap.os ?? "—"} sub={snap.last_ok_at ? ago(snap.last_ok_at) : "failed"} pct={0}>
            <span className="text-xs text-muted">
              {d ? (d.error ? d.error : `${d.running}/${d.total} containers running${d.unhealthy.length ? ` · ${d.unhealthy.length} unhealthy` : ""}`) : "Docker not collected"}
            </span>
          </Card>
        )}
      </div>
      <p className="mt-4 text-xs text-muted">Charts share the live metrics interval in Settings. Collection pauses when this tab or window is inactive. History is retained while the tab is open.</p>
    </div>
  );
}

function Card({ label, value, sub, pct: p, children }: { label: string; value: string; sub: string; pct: number; children?: ReactNode }) {
  const color = p > 85 ? "bg-bad" : p > 75 ? "bg-warn" : "bg-accent";
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-line bg-panel p-4">
      <div className="flex justify-between text-xs text-muted">
        <span>{label}</span>
        <span>{sub}</span>
      </div>
      <div className="font-mono text-[22px]">{value}</div>
      {p > 0 && (
        <div className="h-1 rounded bg-line">
          <div className={clsx("h-1 rounded", color)} style={{ width: `${Math.min(100, p)}%` }} />
        </div>
      )}
      {children}
    </div>
  );
}

/** Last 3 minutes of samples (0–100). `second` draws a dimmer line (e.g. upload next to download). */
function Spark({ values, second, w = 200, h = 34 }: { values: number[]; second?: number[]; w?: number; h?: number }) {
  if (values.length < 2) return <div style={{ height: h }} />;
  const line = (vals: number[]) => {
    const pts = vals.slice(-60);
    const step = w / Math.max(1, pts.length - 1);
    return pts.map((v, i) => `${(i * step).toFixed(1)},${(h - (Math.min(100, Math.max(0, v)) / 100) * h).toFixed(1)}`).join(" ");
  };
  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      {second && second.length > 1 && <polyline points={line(second)} fill="none" stroke="#57C994" strokeWidth="1.2" opacity="0.8" vectorEffect="non-scaling-stroke" />}
      <polyline points={line(values)} fill="none" stroke="#8AB4FF" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function StatsBar({ hostId, visible }: { hostId: string; visible: boolean }) {
  const m = useMetrics((s) => s.byHost[hostId]);
  const info = useSessions((s) => s.byHost[hostId]);
  const windowActive = useUi((s) => s.windowActive);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!visible || !windowActive) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [visible, windowActive]);
  const last = m?.last;
  const stale = !last || now - last.ts_ms > 30_000;
  const cpu = (m?.history ?? []).slice(-20).map((s) => s.cpu_pct ?? 0);
  const ram = last ? `${bytes(last.ram_used_bytes)} / ${bytes(last.ram_total_bytes)}` : "—";
  const interval = useKeys((s) => s.app.metricsIntervalMs);
  const live = visible && interval > 0 && (hostId === COMPUTER_ID || info?.state === "connected") && windowActive && !stale;
  return (
    <footer className={clsx("flex min-h-8 flex-wrap items-center gap-5 border-t border-line bg-panel px-3.5 text-xs text-muted", stale && "opacity-70")}>
      <span className="flex items-center gap-2">
        CPU <b className="font-mono font-normal text-text">{pct(last?.cpu_pct)}</b>
        <span className="w-14">
          <Spark values={cpu} w={56} h={14} />
        </span>
      </span>
      <span>
        RAM <b className="font-mono font-normal text-text">{ram}</b>
      </span>
      <span>
        Disk <b className={clsx("font-mono font-normal", (last?.disk_pct ?? 0) > 75 ? "text-[#F7CB6A]" : "text-text")}>{pct(last?.disk_pct)}</b>
      </span>
      <span>
        Net <b className="font-mono font-normal text-text">↓ {rate(last?.net_rx_bps)} ↑ {rate(last?.net_tx_bps)}</b>
      </span>
      <span>
        Up <b className="font-mono font-normal text-text">{uptime(last?.uptime_s)}</b>
      </span>
      {m?.error && <span className="text-[#F7CB6A]">{m.error}</span>}
      <span className="ml-auto flex items-center gap-1.5">
        <span aria-hidden className={clsx("h-[7px] w-[7px] rounded-full", live ? "bg-ok" : "bg-[#6B7690]")} />
        {live ? "Live while this tab is open" : windowActive ? "Paused" : "Paused — window inactive"}
        {info?.latency_ms != null && ` · SSH ${info.latency_ms} ms`}
      </span>
    </footer>
  );
}

function ComputerTerminal({ termKey, visible, active, cwd, container }: {termKey:string;visible:boolean;active:boolean;cwd?:string;container?:string}) {
  const shells=useLocalShells((s)=>s.shells);
  const [shellId,setShellId]=useState<string | null>(null);
  const [started,setStarted]=useState(false);
  useEffect(()=>{if(active) void useLocalShells.getState().load();},[active]);
  const chosen=shellId ?? shells?.[0]?.id;
  return <div className="absolute inset-0 flex-col" style={{display:visible?"flex":"none"}}>
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line bg-panel px-3 text-xs text-muted">
      <span>{container ? `Container · ${container}` : "Local shell"}</span>
      {chosen && <Select aria-label="Local shell" value={chosen} disabled={started} onChange={(e)=>setShellId(e.target.value)}>{shells?.map((s)=><option key={s.id} value={s.id}>{s.label}</option>)}</Select>}
      {!started && chosen && <Button disabled={!active} onClick={()=>setStarted(true)}>Start terminal</Button>}
      {!shells && <span>Loading shells…</span>}{shells?.length===0 && <span>No local shells found. Reload Rookery after installing one.</span>}
    </div>
    <div className="relative min-h-0 flex-1">{started && chosen && <TerminalPane termKey={termKey} hostId={COMPUTER_ID} visible={visible} active={active} opts={{localShell:chosen,cwd,container}} />}</div>
  </div>;
}
