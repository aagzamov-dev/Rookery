import { useEffect, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowDown, ArrowUp, Maximize2, Minimize2, Play, RefreshCw, RotateCw, ScrollText, Search, Square, SquareTerminal, X } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { Service } from "../../ipc/bindings/Service";
import { askConfirm } from "../../stores/dialogs";
import { useHosts } from "../../stores/hosts";
import { streamKey, useLogs } from "../../stores/logs";
import { useTabs } from "../../stores/tabs";
import { ResizablePanel } from "../../ui/ResizablePanel";
import { shellQuote } from "../files/quote";
import { HistoryLogViewer } from "../logs/HistoryLogViewer";
import { terminalRegistry } from "../server-tab/terminal/registry";
import "./services.css";

const FRESH_MS = 30_000;
const cache = new Map<string, { list: Service[]; at: number }>();
const columns = [
  { key: "name", label: "Unit" },
  { key: "active", label: "State" },
  { key: "description", label: "Description" },
] as const;
type Sort = { key: typeof columns[number]["key"]; direction: "ascending" | "descending" };

const button = "inline-flex min-h-7 items-center gap-1.5 rounded-md border border-line px-2 text-xs text-muted hover:bg-panel2 hover:text-text disabled:opacity-50";
const iconButton = "grid size-7 flex-none place-items-center rounded-md border border-line text-muted hover:bg-panel2 hover:text-text disabled:opacity-50";
const rowButton = "grid size-7 place-items-center rounded-md text-muted hover:bg-line hover:text-text disabled:opacity-50";
const cell = "border-b border-line px-2";
const running = (service: Service) => service.sub === "running";

function validUnitName(name: string) {
  // systemctl lists escaped names. Limit a terminal action to exactly one unit.
  return name.length > 0 && name.length <= 247 && !/[^a-z0-9_.:@\\-]/i.test(name);
}

function serviceState(service: Service) {
  if (service.active === "failed") return "Failed";
  if (running(service)) return "Running";
  if (service.active === "inactive" && service.sub === "dead") return "Stopped";
  const active = service.active.charAt(0).toUpperCase() + service.active.slice(1);
  return service.active === service.sub ? active : `${active} · ${service.sub}`;
}

export function ServicesView({ hostId, visible }: { hostId: string; visible: boolean }) {
  return <HostServices key={hostId} hostId={hostId} visible={visible} />;
}

/** Loads on open and manual refresh. Journal following is scoped to the active view. */
function HostServices({ hostId, visible }: { hostId: string; visible: boolean }) {
  const [list, setList] = useState<Service[] | null>(cache.get(hostId)?.list ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [q, setQ] = useState("");
  const [show, setShow] = useState<"all" | "running" | "failed">("all");
  const [sort, setSort] = useState<Sort>({ key: "name", direction: "ascending" });
  const [journal, setJournal] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const active = useRef<symbol | null>(null);
  const reading = useRef<symbol | null>(null);
  const action = useRef(false);
  const logTrigger = useRef<HTMLButtonElement | null>(null);
  const filterInput = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    active.current = visible ? Symbol() : null;
    return () => { active.current = null; };
  }, [visible]);

  useLayoutEffect(() => {
    if (journal || !logTrigger.current) return;
    if (logTrigger.current.isConnected) logTrigger.current.focus();
    else filterInput.current?.focus();
    logTrigger.current = null;
  }, [journal]);

  useEffect(() => {
    if (visible) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, hostId]);

  useEffect(() => {
    if (!visible || !journal) return;
    useLogs.getState().setJournalTarget(hostId, journal);
    return () => useLogs.getState().setJournalTarget(hostId, null);
  }, [hostId, visible, journal]);

  async function load(force = false) {
    const scope = active.current;
    if (!scope || reading.current === scope) return;
    const previous = cache.get(hostId);
    if (!force && previous && Date.now() - previous.at < FRESH_MS) {
      setList(previous.list);
      setLoading(false);
      return;
    }
    reading.current = scope;
    setLoading(true);
    setErr(null);
    try {
      const next = await api.servicesList(hostId);
      if (active.current !== scope) return;
      cache.set(hostId, { list: next, at: Date.now() });
      setList(next);
    } catch (error) {
      if (active.current === scope) setErr(asCoreError(error).message);
    } finally {
      if (reading.current === scope) reading.current = null;
      if (active.current === scope) setLoading(false);
    }
  }

  function openJournal(name: string, trigger: HTMLButtonElement) {
    logTrigger.current = trigger;
    setJournal(name);
  }

  function closeJournal() {
    setJournal(null);
    setExpanded(false);
  }

  // Terminal actions keep password entry in the shell and retain production confirmation.
  const inTerminal = async (name: string, operation: "start" | "stop" | "restart" | "journal") => {
    const scope = active.current;
    if (!scope || action.current || !validUnitName(name)) return;
    const unit = shellQuote(`${name}.service`);
    const isJournal = operation === "journal";
    const cmd = isJournal
      ? `journalctl --unit=${unit} --follow --lines=200`
      : `sudo systemctl ${operation} -- ${unit}${operation === "stop" ? "" : ` && systemctl status --no-pager -n 5 -- ${unit}`}`;
    const host = useHosts.getState().hostById(hostId);
    action.current = true;
    setPending(true);
    try {
      if (!isJournal && host?.env_label === "prod") {
        const ok = await askConfirm({ title: `Run on PROD — ${host.name}?`, preview: cmd, confirmLabel: "Run", danger: true });
        if (!ok || active.current !== scope) return;
      }
      const key = useTabs.getState().addTerminal(hostId, { title: `${operation} ${name}` });
      if (!key) return;
      terminalRegistry.runCommand(key, cmd);
      setTimeout(() => terminalRegistry.focus(key), 50);
      if (!isJournal) cache.delete(hostId);
    } finally {
      action.current = false;
      setPending(false);
    }
  };

  const needle = q.trim().toLowerCase();
  const rows = (list ?? []).filter((service) =>
    (show === "all" || (show === "running" ? running(service) : service.active === "failed")) &&
    (!needle || [`${service.name}.service`, service.description, serviceState(service)].some((value) => value.toLowerCase().includes(needle))),
  );
  rows.sort((a, b) => {
    const order = sort.key === "active" ? serviceState(a).localeCompare(serviceState(b)) : a[sort.key].localeCompare(b[sort.key]);
    return (sort.direction === "ascending" ? order : -order) || a.name.localeCompare(b.name);
  });
  const failed = (list ?? []).filter((s) => s.active === "failed").length;
  const disabled = !visible || pending;

  return (
    <div className="service-operations h-full min-h-0 bg-bg p-3" onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || !journal) return;
      event.preventDefault();
      event.stopPropagation();
      closeJournal();
    }}>
      <div className="flex h-full min-h-0 flex-col gap-3 @min-[760px]:flex-row">
        <section aria-label="Services" hidden={expanded}
          className={clsx("min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-line bg-panel", expanded ? "hidden" : "flex", journal && "service-table-with-journal")}>
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2.5">
            <div className="flex items-baseline gap-2">
              <h2 className="m-0 text-sm font-semibold">Services</h2>
              <span className="text-xs text-muted">systemd{list && ` · ${list.length} units`}</span>
            </div>
            <div className="flex items-center gap-1">
              {(["all", "running", "failed"] as const).map((state) => {
                const label = state === "all" ? "All" : state === "running" ? "Running" : `Failed ${failed}`;
                return (
                  <button type="button" key={state} aria-label={label} aria-pressed={show === state} onClick={() => setShow(state)}
                    className={clsx("h-6 rounded-full border px-2.5 text-xs hover:bg-panel2", show === state ? "border-transparent bg-accent-bg text-text" : state === "failed" && failed ? "border-line text-bad" : "border-line text-muted")}>
                    {label}
                  </button>
                );
              })}
            </div>
            <label className="ml-auto flex h-7 w-40 max-w-full items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-muted focus-within:border-accent">
              <Search size={13} aria-hidden />
              <input ref={filterInput} aria-label="Filter services" placeholder="Filter" value={q} onChange={(event) => setQ(event.target.value)} className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none" />
            </label>
            <button type="button" aria-label="Refresh" disabled={!visible || loading} title={visible ? "Refresh services" : "Reconnect to refresh services"} onClick={() => void load(true)} className={iconButton}>
              <RefreshCw size={12} aria-hidden className={loading && visible ? "animate-spin motion-reduce:animate-none" : undefined} />
            </button>
          </div>
          {err && <div role="alert" className="border-b border-line px-3 py-2 text-xs text-bad">{err}</div>}
          <div className="min-h-0 flex-1 overflow-auto" aria-label="Service table scroll area" role="region" tabIndex={0}>
            <table aria-label="Systemd services" className="w-full min-w-[540px] table-fixed border-separate border-spacing-0 text-xs">
              <colgroup><col className="w-1/4" /><col className="w-36" /><col /><col className="w-28" /></colgroup>
              <thead className="sticky top-0 z-20 bg-panel">
                <tr>
                  {columns.map(({ key, label }) => {
                    const direction = sort.key === key ? sort.direction : undefined;
                    const SortIcon = direction === "descending" ? ArrowDown : ArrowUp;
                    return (
                      <th key={key} scope="col" aria-sort={direction} className="border-b border-line">
                        <button type="button" aria-label={`Sort by ${label}`} onClick={() => setSort({ key, direction: direction === "ascending" ? "descending" : "ascending" })}
                          className={clsx("flex h-7 w-full items-center gap-1 rounded px-2 text-[11px] tracking-wider uppercase hover:bg-panel2 hover:text-text", direction ? "text-text" : "text-muted")}>
                          {label}
                          {direction && <SortIcon size={12} aria-hidden className="shrink-0 text-accent" />}
                        </button>
                      </th>
                    );
                  })}
                  <th scope="col" className="border-b border-line"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((service) => {
                  const { name, load, active, sub, description } = service;
                  const unit = `${name}.service`;
                  const lifecycle = running(service) ? "stop" : "start";
                  const label = lifecycle === "stop" ? "Stop" : "Start";
                  const LifecycleIcon = lifecycle === "stop" ? Square : Play;
                  const selected = journal === name;
                  const blocked = disabled || !validUnitName(name);
                  const tone = active === "failed" ? "text-bad" : running(service) ? "text-ok" : active === "activating" || active === "deactivating" ? "text-warn" : "text-muted";
                  return (
                    <tr key={name} className={clsx("group/service", selected ? "bg-accent-bg" : "hover:bg-panel2")}>
                      <th scope="row" className={clsx(cell, "h-[calc(40px+var(--interface-spacing-extra,0px))] text-left")}>
                        <button type="button" title={unit} aria-label={`Select ${name}`} aria-pressed={selected} onClick={(event) => openJournal(name, event.currentTarget)}
                          className="flex w-full items-center gap-2 rounded text-left font-medium hover:text-accent">
                          <span aria-hidden className={clsx("size-2 flex-none rounded-full bg-current", tone)} />
                          <span className="truncate">{unit}</span>
                        </button>
                      </th>
                      <td title={`${load} · ${active} · ${sub}`} className={clsx(cell, "truncate", active === "failed" ? "text-bad" : "text-muted")}>
                        {serviceState(service)}
                      </td>
                      <td title={description} className={clsx(cell, "truncate text-muted")}>{description}</td>
                      <td className={cell}>
                        <div className={clsx("flex justify-end gap-1 group-focus-within/service:opacity-100 group-hover/service:opacity-100 [@media(hover:none)]:opacity-100", !selected && "opacity-0")}>
                          <button type="button" aria-label={`Logs for ${name}`} title={`Open logs for ${unit}`} aria-pressed={selected} onClick={(event) => openJournal(name, event.currentTarget)} className={clsx(rowButton, selected && "text-accent")}>
                            <ScrollText size={14} aria-hidden />
                          </button>
                          <button type="button" aria-label={`Restart ${name}`} title="Restart with sudo in a terminal" disabled={blocked} onClick={() => void inTerminal(name, "restart")} className={rowButton}>
                            <RotateCw size={14} aria-hidden />
                          </button>
                          <button type="button" aria-label={`${label} ${name}`} title={`${label} with sudo in a terminal`} disabled={blocked} onClick={() => void inTerminal(name, lifecycle)} className={rowButton}>
                            <LifecycleIcon size={13} aria-hidden />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!list && !err && <p role="status" className="p-3 text-xs text-muted">{visible ? "Loading services…" : "Refresh suspended"}</p>}
            {list && rows.length === 0 && <p className="p-3 text-xs text-muted">{list.length
              ? <>No services match. <button type="button" className="text-accent underline" onClick={() => { setQ(""); setShow("all"); }}>Show all</button></>
              : "No services returned"}</p>}
          </div>
        </section>
        {journal && (
          <ResizablePanel id="service-journal" label="Resize service journal" side="right" initialWidth={416}
            minWidth={304} maxWidth={900} maxViewportRatio={0.68} minRemainingWidth={244}
            className={clsx("rounded-lg border border-line bg-panel @max-[760px]:w-full! @max-[760px]:min-w-0! @max-[760px]:max-w-none! @max-[760px]:flex-1! @max-[760px]:[&>[role=separator]]:hidden",
              expanded && "w-full! max-w-none! [&>[role=separator]]:hidden")}>
            <ServiceJournal key={journal} hostId={hostId} name={journal} visible={visible} expanded={expanded}
              onExpand={() => setExpanded(!expanded)} onClose={closeJournal}
              onTerminal={() => void inTerminal(journal, "journal")} terminalDisabled={disabled || !validUnitName(journal)} />
          </ResizablePanel>
        )}
      </div>
    </div>
  );
}

function ServiceJournal({ hostId, name, visible, expanded, onExpand, onClose, onTerminal, terminalDisabled }: {
  hostId: string; name: string; visible: boolean; expanded: boolean; onExpand: () => void;
  onClose: () => void; onTerminal: () => void; terminalDisabled: boolean;
}) {
  const key = `journal:${name}`;
  const stream = useLogs((state) => state.streams[streamKey(hostId, key)]);
  const clear = useLogs((state) => state.clear);
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { closeButton.current?.focus(); }, []);
  return (
    <div role="region" aria-label="Service journal" className="h-full min-h-0 overflow-hidden rounded-lg">
      <HistoryLogViewer
        hostId={hostId}
        source="journal"
        target={name}
        visible={visible}
        title={<span className="flex min-w-0 items-center gap-2">
          <span>Journal</span>
          <span className="truncate font-mono text-xs font-normal text-accent" title={name}>{name}</span>
        </span>}
        lines={stream?.lines ?? []}
        ended={stream?.ended ?? null}
        dropped={stream?.dropped ?? 0}
        live
        compactActions
        onClear={() => clear(hostId, key)}
        actions={<>
          <button type="button" aria-label={expanded ? "Restore log panel" : "Expand logs"} title={expanded ? "Restore log panel" : "Expand logs"} aria-expanded={expanded} onClick={onExpand} className={clsx(iconButton, "service-journal-expand")}>
            {expanded ? <Minimize2 size={12} aria-hidden /> : <Maximize2 size={12} aria-hidden />}
          </button>
          <button ref={closeButton} type="button" aria-label="Close logs" title="Close logs" onClick={onClose} className="inline-flex h-7 flex-none items-center gap-1 rounded-md border border-line bg-panel2 px-2 text-xs hover:bg-line">
            <X size={13} aria-hidden /> Close
          </button>
        </>}
        tools={<div className="border-b border-line bg-panel px-3 py-1">
          <button type="button" disabled={terminalDisabled} onClick={onTerminal} className={button}>
            <SquareTerminal size={12} aria-hidden /> Follow in terminal
          </button>
        </div>}
      />
    </div>
  );
}
