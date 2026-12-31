import { COMPUTER_ID } from "../local/target";
import { useMemo, useState } from "react";
import clsx from "clsx";
import { Box, Database, Download, Loader2, Play, RotateCw, ScrollText, Search, ShieldCheck, Square, SquareTerminal, Trash2, X, Zap } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { Container } from "../../ipc/bindings/Container";
import { askConfirm } from "../../stores/dialogs";
import { dockerCli, isProblem, statsFor, useDocker, useDockerSudo, useImageImports } from "../../stores/docker";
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
import { askText } from "../../stores/dialogs";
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
  const [problems, setProblems] = useState(false);
  const [busy, setBusy] = useState<Record<string, Act | "sql" | undefined>>({});
  const [err, setErr] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"sudo" | "logs" | null>(null);
  const [tab, setTab] = useState<DockerTab>("containers");
  const remote = hostId !== COMPUTER_ID;

  const containers = d?.containers ?? noContainers;
  const f = q.trim().toLowerCase();
  const { running, problemCount } = useMemo(() => {
    let running = 0;
    let problemCount = 0;
    for (const container of containers) {
      if (container.state === "running") running++;
      if (isProblem(container)) problemCount++;
    }
    return { running, problemCount };
  }, [containers]);

  // The Problems toggle hides once no container is a problem (e.g. after a restart),
  // so the filter must switch off with it or every row stays hidden with no way back.
  const onlyProblems = problems && problemCount > 0;
  const groups = useMemo(() => {
    const m = new Map<string, Container[]>();
    for (const c of containers) {
      if (onlyProblems && !isProblem(c)) continue;
      if (f && !c.name.toLowerCase().includes(f) && !c.image.toLowerCase().includes(f) && !(c.project ?? "").toLowerCase().includes(f)) continue;
      const k = c.project ?? "";
      const group = m.get(k);
      if (group) group.push(c);
      else m.set(k, [c]);
    }
    return [...m.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  }, [containers, f, onlyProblems]);

  const selected = containers.find((c) => c.id === d?.selected) ?? null;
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
    <div className="flex h-full min-h-0 flex-col gap-3 bg-bg p-3 min-[1250px]:flex-row">
      <section aria-label="Containers" className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-line bg-panel">
        <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-3.5 py-2.5">
          <DockerTabs value={tab} onChange={setTab} />
          <span className="text-xs text-muted">
            {running} running · {containers.length - running} stopped
          </span>
          {problemCount > 0 && (
            <button onClick={() => setProblems(!onlyProblems)} className={clsx("h-6 rounded-full px-2.5 text-xs", onlyProblems ? "bg-[#352F20] text-[#F7CB6A]" : "border border-[#6A5828] text-[#F7CB6A]")}>
              Problems {problemCount}
            </button>
          )}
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
            <Download size={12} /> Logs zip
          </button>
          {remote && <SudoButton hostId={hostId} onOpen={() => setDialog("sudo")} disabled={disconnected} />}
        </div>
        <LogExportStatus hostId={hostId} />
        <ImageExportStatus hostId={hostId} />
        <ImageImportStatus hostId={hostId} disconnected={disconnected} onViewImages={viewImported} />
        {disconnected && <p className="m-0 border-b border-line px-3.5 py-2 text-xs text-warn">Server disconnected. Cached containers may be out of date. Reconnect to use Docker actions.</p>}
        {err && <div className="border-b border-[#5A2D33] bg-[#33232A] px-3.5 py-2 text-xs text-[#FFA8A8]">{err}</div>}
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="min-w-[640px]">
            <div className="grid grid-cols-[minmax(0,1.7fr)_minmax(0,1.3fr)_60px_120px_182px] gap-x-3 px-3.5 py-2 text-[11px] tracking-wider text-muted uppercase">
              <span>Name</span>
              <span>Image</span>
              <span className="text-right">CPU</span>
              <span className="text-right">Memory</span>
              <span className="text-right">Actions</span>
            </div>
            {groups.map(([project, list]) => (
              <div key={project || "_standalone"}>
                <div className="flex items-center gap-2 border-y border-line bg-panel2 px-3.5 py-1.5 text-xs">
                  <Box size={13} className="text-accent" />
                  <span className="font-semibold">{project || "Standalone"}</span>
                  <span className="text-muted">{project ? "compose" : ""} · {list.length}</span>
                </div>
                {list.map((c) => {
                  const run = c.state === "running";
                  const st = run ? statsFor(d, c) : undefined;
                  const b = busy[c.id];
                  return (
                    <div
                      key={c.id}
                      onClick={() => select(hostId, c.id)}
                      className={clsx(
                        "grid h-[42px] cursor-pointer grid-cols-[minmax(0,1.7fr)_minmax(0,1.3fr)_60px_120px_182px] items-center gap-x-3 border-b border-[#303A4E] px-3.5",
                        selected?.id === c.id ? "bg-[#26385A]" : "hover:bg-panel2",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Dot c={c} />
                        <span className="truncate font-medium">{c.name}</span>
                        <span className={clsx("truncate text-[11px]", isProblem(c) ? "text-[#F7CB6A]" : "text-muted")} title={c.status}>
                          {c.health === "unhealthy" ? "unhealthy" : c.state === "running" ? (c.health ?? "") : c.status.replace(/ ago$/, "")}
                        </span>
                      </span>
                      <span className="truncate font-mono text-xs text-muted" title={c.image}>
                        {c.image}
                      </span>
                      <span className="text-right font-mono text-xs">{run && st ? `${st.cpu_pct.toFixed(1)}%` : "—"}</span>
                      <span className="truncate text-right font-mono text-xs" title={st?.mem_usage}>
                        {run && st ? st.mem_usage.split(" / ")[0] : "—"}
                      </span>
                      <span className="flex justify-end gap-0.5" onClick={(e) => e.stopPropagation()}>
                        <Btn label="Logs" onClick={() => select(hostId, c.id)}>
                          <ScrollText size={14} />
                        </Btn>
                        <Btn label="Shell in container (opens a terminal in this tab)" onClick={() => shell(c)} disabled={disconnected || !run}>
                          <SquareTerminal size={14} />
                        </Btn>
                        {isDatabaseImage(c.image) && (
                          <Btn label="Open in SQL (this server's Database view)" onClick={() => void openInSql(c)} disabled={disconnected || !run || !!b}>
                            {b === "sql" ? <Loader2 size={14} className="animate-spin" /> : <Database size={14} />}
                          </Btn>
                        )}
                        <Btn label="Restart" onClick={() => void act(c, "restart")} disabled={disconnected || !!b}>
                          {b === "restart" ? <Loader2 size={14} className="animate-spin" /> : <RotateCw size={14} />}
                        </Btn>
                        {run ? (
                          <Btn label="Stop" onClick={() => void act(c, "stop")} disabled={disconnected || !!b}>
                            {b === "stop" ? <Loader2 size={14} className="animate-spin" /> : <Square size={13} />}
                          </Btn>
                        ) : (
                          <Btn label="Start" onClick={() => void act(c, "start")} disabled={disconnected || !!b}>
                            {b === "start" ? <Loader2 size={14} className="animate-spin" /> : <Play size={13} />}
                          </Btn>
                        )}
                        <Btn label="Remove" onClick={() => void act(c, "remove")} disabled={disconnected || !!b || run}>
                          <Trash2 size={13} />
                        </Btn>
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
            {containers.length === 0 && <div className="px-4 py-6 text-center text-muted">No containers.</div>}
            {containers.length > 0 && groups.length === 0 && (
              <div className="px-4 py-6 text-center text-muted">
                No containers match{onlyProblems ? " the Problems filter" : ""}{f ? ` “${q.trim()}”` : ""}.{" "}
                <button
                  className="underline"
                  onClick={() => {
                    setQ("");
                    setProblems(false);
                  }}
                >
                  Show all
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {!disconnected && dialog === "sudo" && <SudoDialog hostId={hostId} onClose={() => setDialog(null)} />}
      {!disconnected && dialog === "logs" && <DownloadLogsDialog hostId={hostId} containers={containers} preselect={selected?.id ?? null} onClose={() => setDialog(null)} />}
      {selected && (active || disconnected) && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-line min-[1250px]:w-[44%] min-[1250px]:flex-none">
          <ContainerLogs key={selected.id} hostId={hostId} container={selected} disconnected={disconnected} onClose={() => select(hostId, null)} />
        </div>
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

function ContainerLogs({ hostId, container, disconnected, onClose }: { hostId: string; container: Container; disconnected: boolean; onClose: () => void }) {
  const stream = useLogs((s) => s.streams[streamKey(hostId, `docker:${container.id}`)]);
  const clear = useLogs((s) => s.clear);
  return (
    <div className="flex h-full min-h-0 flex-col">
    {hostId !== COMPUTER_ID && !disconnected && <QuickCommands hostId={hostId} container={container} />}
    <div className="min-h-0 flex-1">
    <HistoryLogViewer
      hostId={hostId}
      source="docker"
      target={container.id}
      visible={!disconnected}
      title={
        <span>
          Logs <span className="ml-1 font-mono text-xs font-normal text-accent">{container.name}</span>
        </span>
      }
      lines={stream?.lines ?? []}
      ended={stream?.ended ?? null}
      dropped={stream?.dropped ?? 0}
      live
      onClear={() => clear(hostId, `docker:${container.id}`)}
      actions={
        <button aria-label="Close logs" title="Close logs" onClick={onClose} className="grid h-7 w-7 place-items-center rounded-md border border-line text-muted hover:text-text">
          <X size={13} />
        </button>
      }
    />
    </div>
    </div>
  );
}

function Dot({ c }: { c: Container }) {
  const color =
    c.state === "running" ? (c.health === "unhealthy" ? "bg-bad" : c.health === "starting" ? "bg-warn" : "bg-ok") : c.state === "restarting" ? "bg-warn" : isProblem(c) ? "bg-bad" : "bg-[#6B7690]";
  return <span aria-label={c.state} className={clsx("h-2 w-2 flex-none rounded-full", color)} />;
}

function Btn({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button aria-label={label} title={label} onClick={onClick} disabled={disabled} className="grid h-[30px] w-[30px] place-items-center rounded-md text-muted hover:bg-line hover:text-text">
      {children}
    </button>
  );
}
