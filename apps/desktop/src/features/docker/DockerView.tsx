import { COMPUTER_ID } from "../local/target";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Box, Database, Download, Loader2, Maximize2, Minimize2, MoreHorizontal, Play, RotateCw, ScrollText, Search, ShieldCheck, Square, SquareTerminal, Trash2, X, Zap } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { Container } from "../../ipc/bindings/Container";
import { askConfirm, askText } from "../../stores/dialogs";
import { ContextMenu, type MenuItem } from "../../ui/ContextMenu";
import { ResizablePanel } from "../../ui/ResizablePanel";
import { ContainerTable, type ContainerFilter } from "./ContainerTable";
import { dockerCli, isProblem, useDocker, useDockerSudo, useImageImports } from "../../stores/docker";
import { DownloadLogsDialog, ImageExportStatus, ImageImportStatus, LogExportStatus, SudoButton, SudoDialog } from "./DockerTools";
import { DockerTabs, ImagesView, type DockerTab } from "./ImagesView";
import { useHosts } from "../../stores/hosts";
import { useSessions } from "../../stores/sessions";
import { useSql } from "../../stores/sql";
import { isDatabaseImage } from "../sql/shortcuts";
import { streamKey, useLogs } from "../../stores/logs";
import { useTabs } from "../../stores/tabs";
import { HistoryLogViewer } from "../logs/HistoryLogViewer";
import { appliesToContainer, useSnippets } from "../../stores/snippets";
import { runInContainer } from "../snippets/run";
import { shellQuote } from "../files/quote";
import { terminalRegistry } from "../server-tab/terminal/registry";

type Act = "start" | "stop" | "restart" | "kill" | "remove";
const noContainers: Container[] = [];

/**
 * Loads on first open (docker ps), then updates only from `docker events`.
 * Live CPU/RAM and the logs panel run only while this view is visible.
 */
export function DockerView({ hostId, visible: active = true, disconnected = false }: { hostId: string; visible?: boolean; disconnected?: boolean }) {
  const d = useDocker((s) => s.byHost[hostId]);
  const select = useDocker((s) => s.select);
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<ContainerFilter>("all");
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const table = useRef<HTMLElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const [busy, setBusy] = useState<Record<string, Act | "sql" | undefined>>({});
  const [err, setErr] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"sudo" | "logs" | null>(null);
  const [tab, setTab] = useState<DockerTab>("containers");
  const remote = hostId !== COMPUTER_ID;

  const containers = d?.containers ?? noContainers;
  const { running, problemCount } = useMemo(() => {
    let running = 0;
    let problemCount = 0;
    for (const container of containers) {
      if (container.state === "running") running++;
      if (isProblem(container)) problemCount++;
    }
    return { running, problemCount };
  }, [containers]);

  const selected = containers.find((c) => c.id === d?.selected) ?? null;
  const showLogs = selected && (active || disconnected);
  const expanded = !!showLogs && expandedFor === selected?.id;
  const filters = [
    { value: "all", label: "All", count: containers.length },
    { value: "running", label: "Running", count: running },
    { value: "stopped", label: "Stopped", count: containers.length - running },
    { value: "problems", label: "Problems", count: problemCount },
  ] as const;

  const closeLogs = () => {
    const trigger = [...(table.current?.querySelectorAll<HTMLButtonElement>("[data-log-container]") ?? [])]
      .find((button) => button.dataset.logContainer === selected?.id);
    restoreFocus.current = trigger ?? table.current?.querySelector<HTMLInputElement>("input") ?? null;
    setExpandedFor(null);
    select(hostId, null);
  };
  useLayoutEffect(() => {
    if (selected || !restoreFocus.current) return;
    restoreFocus.current.focus();
    restoreFocus.current = null;
  }, [selected]);

  const prod = host?.env_label === "prod";

  const act = async (c: Container, a: Act) => {
    if (disconnected) return;
    const dangerous = a === "remove" || a === "kill" || prod;
    if (dangerous) {
      const ok = await askConfirm({
        title: `${a === "remove" ? "Remove" : a[0].toUpperCase() + a.slice(1)} ${c.name}?`,
        body:
          a === "remove"
            ? "The container is deleted (its image and named volumes stay)."
            : prod
              ? `This is a PRODUCTION server (${host?.name}).`
              : undefined,
        preview: `${useDockerSudo.getState().byHost[hostId]?.enabled ? "sudo docker" : "docker"} ${a === "remove" ? "rm" : a} ${c.name}`,
        confirmLabel: a === "remove" ? "Remove container" : `${a[0].toUpperCase() + a.slice(1)}`,
        danger: true,
      });
      if (!ok) return;
    }
    if (remote && useSessions.getState().byHost[hostId]?.state !== "connected") return;
    setErr(null);
    setBusy((b) => ({ ...b, [c.id]: a }));
    try {
      await api.dockerAction(hostId, c.id, a, dangerous);
    } catch (e) {
      setErr(`${c.name}: ${asCoreError(e).message}`);
    } finally {
      setBusy((b) => ({ ...b, [c.id]: undefined }));
    }
  };

  /** One `docker inspect`, then the server's Database view opens prefilled (it asks for the password). */
  const openInSql = async (c: Container) => {
    setErr(null);
    setBusy((b) => ({ ...b, [c.id]: "sql" }));
    try {
      const p = await api.sqlDockerInspect(hostId, c.name);
      useSql.getState().setServerPrefill(hostId, p);
      useTabs.getState().setView(hostId, "database");
    } catch (e) {
      setErr(`${c.name}: ${asCoreError(e).message}`);
    } finally {
      setBusy((b) => ({ ...b, [c.id]: undefined }));
    }
  };

  const shell = (c: Container) => {
    const key = useTabs.getState().addTerminal(hostId, { container: c.name, title: c.name });
    if (key) setTimeout(() => terminalRegistry.focus(key), 50);
  };

  if (tab === "images") return <ImagesView hostId={hostId} visible={active} disconnected={disconnected} onTab={setTab} />;

  const viewImported = (refs: string[]) => {
    useImageImports.getState().show(hostId, refs);
    setTab("images");
  };

  // Loading and error screens keep the switch, so Images stay reachable while `docker ps` is slow or failing.
  const frame = (body: React.ReactNode) => (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <div className="flex items-center border-b border-line px-3.5 py-2.5">
        <DockerTabs value={tab} onChange={setTab} />
      </div>
      <ImageImportStatus hostId={hostId} disconnected={disconnected} onViewImages={viewImported} />
      {body}
    </div>
  );

  if (!d?.at) {
    return frame(
      <div className="grid flex-1 place-items-center text-muted">
        <span className="flex items-center gap-2">
          {disconnected ? "Reconnect to load containers" : <><Loader2 size={14} className="animate-spin" /> Loading containers…</>}
        </span>
      </div>,
    );
  }

  if (d.error && containers.length === 0) {
    return frame(
      <div className="grid flex-1 place-items-center p-6">
        <div className="max-w-md text-center">
          <Box size={26} className="mx-auto mb-3 text-muted" />
          <p className="m-0 leading-relaxed text-muted">{d.error}</p>
          <div className="mt-3 flex justify-center gap-2">
            {remote && !disconnected && (
              <button className="flex items-center gap-1.5 rounded-md border border-accent-line bg-accent-bg px-3 py-1.5" onClick={() => setDialog("sudo")}>
                <ShieldCheck size={13} className="text-accent" /> Use sudo…
              </button>
            )}
            <button className="rounded-md border border-line px-3 py-1.5" disabled={disconnected} onClick={() => useDocker.getState().forget(hostId)}>Reload Docker</button>
          </div>
        </div>
        {!disconnected && dialog === "sudo" && <SudoDialog hostId={hostId} onClose={() => setDialog(null)} />}
      </div>,
    );
  }

  return (
    <div className="flex h-full min-h-0 gap-2 bg-bg p-2" onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || !active || !showLogs || dialog) return;
      event.preventDefault();
      event.stopPropagation();
      closeLogs();
    }}>
      <section ref={table} aria-label="Containers" hidden={expanded}
        className={clsx("min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-line bg-panel", expanded ? "hidden" : "flex")}>
        <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-3.5 py-2.5">
          <DockerTabs value={tab} onChange={setTab} />
          {d.error && !disconnected && (
            <span className="text-xs text-[#F7CB6A]">
              {d.error} <button className="underline" onClick={() => useDocker.getState().forget(hostId)}>Reload Docker</button>
              {remote && <> · <button className="underline" onClick={() => setDialog("sudo")}>Use sudo…</button></>}
            </span>
          )}
          <label className="ml-auto flex h-7 items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-muted">
            <Search size={12} />
            <input aria-label="Filter containers" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} className="w-32 bg-transparent text-xs text-text outline-none" />
          </label>
          <button
            onClick={() => setDialog("logs")}
            disabled={disconnected || containers.length === 0}
            title="Download logs of chosen containers as a zip"
            className="flex h-7 items-center gap-1.5 rounded-md border border-line px-2 text-xs text-muted hover:text-text disabled:opacity-50"
          >
            <Download size={12} /> Export logs
          </button>
          {remote && <SudoButton hostId={hostId} onOpen={() => setDialog("sudo")} disabled={disconnected} />}
        </div>
        <div className="flex flex-wrap gap-1 border-b border-line px-3 py-1.5" role="group" aria-label="Container state">
          {filters.map(({ value, label, count }) => (
            <button key={value} type="button" aria-pressed={filter === value} aria-label={`${label} ${count}`} onClick={() => setFilter(value)}
              className={clsx("flex h-6 items-center gap-1.5 rounded px-2 text-xs hover:bg-panel2", filter === value ? "bg-accent-bg text-text" : "text-muted")}>
              {label}
              <span className={clsx("tabular-nums", value === "problems" && count > 0 ? "text-warn" : "text-muted")}>{count}</span>
            </button>
          ))}
        </div>
        <LogExportStatus hostId={hostId} />
        <ImageExportStatus hostId={hostId} />
        <ImageImportStatus hostId={hostId} disconnected={disconnected} onViewImages={viewImported} />
        {disconnected && <p className="m-0 border-b border-line px-3.5 py-2 text-xs text-warn">Server disconnected. Cached containers may be out of date. Reconnect to use Docker actions.</p>}
        {err && <div className="border-b border-[#5A2D33] bg-[#33232A] px-3.5 py-2 text-xs text-[#FFA8A8]">{err}</div>}
        <ContainerTable
          docker={d}
          containers={containers}
          filter={filter}
          query={q}
          selected={selected?.id ?? null}
          onSelect={(container) => select(hostId, container.id)}
          onReset={() => { setFilter("all"); setQ(""); }}
          actions={(container) => (
            <ContainerActions
              container={container}
              active={active}
              disconnected={disconnected}
              busy={busy[container.id]}
              logsOpen={selected?.id === container.id}
              onLogs={() => select(hostId, container.id)}
              onShell={() => shell(container)}
              onAction={(action) => void act(container, action)}
              onSql={() => void openInSql(container)}
            />
          )}
        />
      </section>

      {!disconnected && dialog === "sudo" && <SudoDialog hostId={hostId} onClose={() => setDialog(null)} />}
      {!disconnected && dialog === "logs" && <DownloadLogsDialog hostId={hostId} containers={containers} preselect={selected?.id ?? null} onClose={() => setDialog(null)} />}
      {showLogs && (
        <ResizablePanel id="docker-logs" label="Resize container logs" side="right" initialWidth={416}
          minWidth={304} maxWidth={900} maxViewportRatio={0.68} minRemainingWidth={244}
          className={clsx("min-w-0 rounded-lg border border-line bg-panel", expanded && "w-full! max-w-none! [&>[role=separator]]:hidden")}>
          <ContainerLogs key={selected.id} hostId={hostId} container={selected} disconnected={disconnected}
            expanded={expanded} onExpand={() => setExpandedFor(expanded ? null : selected.id)} onClose={closeLogs} />
        </ResizablePanel>
      )}
    </div>
  );
}

function QuickCommands({ hostId, container }: { hostId: string; container: Container }) {
  const snippets = useSnippets((s) => s.list);
  const mine = snippets.filter((s) => appliesToContainer(s, container));
  const running = container.state === "running";
  const adHoc = async () => {
    const cmd = await askText({ title: `Run in ${container.name}`, label: "Command (runs with sh -lc in a new terminal)", value: "", confirmLabel: "Run" });
    if (!cmd) return;
    const host = useHosts.getState().hostById(hostId);
    if (host?.env_label === "prod" && !await askConfirm({ title: `Run in ${container.name} on PROD — ${host.name}?`, preview: cmd, confirmLabel: "Run on production", danger: true })) return;
    const docker = await dockerCli(hostId);
    const key = useTabs.getState().addTerminal(hostId, { title: `@ ${container.name}` });
    if (!key) return;
    terminalRegistry.runCommand(key, `${docker} exec -it ${container.name} sh -lc ${shellQuote(cmd)}`);
    setTimeout(() => terminalRegistry.focus(key), 50);
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-panel px-3 py-1.5">
      <span className="mr-1 flex items-center gap-1 text-[11px] text-muted">
        <Zap size={11} /> In container
      </span>
      {mine.map((s) => (
        <button
          key={s.id}
          disabled={!running}
          title={s.command}
          onClick={() => void runInContainer(s, hostId, container.name)}
          className="h-6 rounded-md border border-line bg-panel2 px-2 font-mono text-[11px] text-accent hover:border-accent-line"
        >
          {s.alias ?? s.name}
        </button>
      ))}
      <button disabled={!running} onClick={() => void adHoc()} className="h-6 rounded-md border border-dashed border-line px-2 text-[11px] text-muted hover:text-text">
        Run…
      </button>
      {mine.length === 0 && <span className="text-[11px] text-muted">Add snippets with “Inside containers” scope to see them here.</span>}
    </div>
  );
}

function ContainerLogs({ hostId, container, disconnected, expanded, onExpand, onClose }: {
  hostId: string;
  container: Container;
  disconnected: boolean;
  expanded: boolean;
  onExpand: () => void;
  onClose: () => void;
}) {
  const stream = useLogs((s) => s.streams[streamKey(hostId, `docker:${container.id}`)]);
  const clear = useLogs((s) => s.clear);
  const expandLabel = expanded ? "Restore log panel" : "Expand logs";
  const logButton = "flex h-7 items-center gap-1.5 rounded-md border border-line px-2 text-xs text-muted hover:bg-panel2 hover:text-text";
  return (
    <div className="h-full min-h-0 overflow-hidden rounded-lg">
      <HistoryLogViewer
        hostId={hostId}
        source="docker"
        target={container.id}
        visible={!disconnected}
        tools={hostId !== COMPUTER_ID && !disconnected && <QuickCommands hostId={hostId} container={container} />}
        title={
          <span className="flex min-w-0 items-center gap-2">
            <span>Logs</span>
            <span className="truncate font-mono text-xs font-normal text-accent" title={container.name}>{container.name}</span>
          </span>
        }
        lines={stream?.lines ?? []}
        ended={stream?.ended ?? null}
        dropped={stream?.dropped ?? 0}
        live
        onClear={() => clear(hostId, `docker:${container.id}`)}
        actions={
          <>
            <button type="button" aria-label={expandLabel} title={expandLabel} onClick={onExpand} className={logButton}>
              {expanded ? <Minimize2 size={12} aria-hidden /> : <Maximize2 size={12} aria-hidden />}
              {expanded ? "Restore" : "Expand"}
            </button>
            <button type="button" aria-label="Close logs" title="Close logs" onClick={onClose} className={logButton}>
              <X size={12} aria-hidden /> Close
            </button>
          </>
        }
      />
    </div>
  );
}

function ContainerActions({ container, active, disconnected, busy, logsOpen, onLogs, onShell, onAction, onSql }: {
  container: Container;
  active: boolean;
  disconnected: boolean;
  busy: Act | "sql" | undefined;
  logsOpen: boolean;
  onLogs: () => void;
  onShell: () => void;
  onAction: (action: Act) => void;
  onSql: () => void;
}) {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setAnchor(null);
    moreButton.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (!active || disconnected) setAnchor(null);
  }, [active, disconnected]);
  const running = container.state === "running";
  const disabled = disconnected || !!busy;
  const open = active && !disabled && anchor;
  const items: MenuItem[] = [];
  if (open) {
    if (isDatabaseImage(container.image)) {
      items.push({ label: "Open in SQL", icon: <Database size={12} />, disabled: !running, onClick: onSql }, { kind: "separator" });
    }
    items.push(
      { label: "Restart", icon: <RotateCw size={12} />, onClick: () => onAction("restart") },
      running
        ? { label: "Stop", icon: <Square size={12} />, onClick: () => onAction("stop") }
        : { label: "Start", icon: <Play size={12} />, onClick: () => onAction("start") },
      { label: "Remove", icon: <Trash2 size={12} />, disabled: running, danger: true, onClick: () => onAction("remove") },
    );
  }
  const button = "flex h-6 items-center gap-1 rounded px-1 text-xs text-muted hover:bg-line hover:text-text";
  return (
    <div className="flex justify-end gap-1">
      <button type="button" aria-label={`Logs for ${container.name}`} aria-pressed={logsOpen} data-log-container={container.id} onClick={onLogs}
        className={clsx(button, logsOpen && "text-accent")}>
        <ScrollText size={12} aria-hidden /> Logs
      </button>
      <button type="button" aria-label={`Shell in ${container.name}`} disabled={disconnected || !running} onClick={onShell} className={button}>
        <SquareTerminal size={12} aria-hidden /> Shell
      </button>
      <button type="button" ref={moreButton} aria-label={`More actions for ${container.name}`} aria-haspopup="menu" aria-expanded={!!open}
        disabled={disabled} className={button} onClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setAnchor({ x: bounds.left, y: bounds.bottom + 2 });
        }}>
        {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <MoreHorizontal size={12} aria-hidden />} More
      </button>
      {open && <ContextMenu {...open} items={items} onClose={close} />}
    </div>
  );
}
