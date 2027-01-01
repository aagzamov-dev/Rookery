import { useEffect, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowDown, ArrowUp, Pause, Play, RefreshCw, Search, Square, X, Zap } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { Process } from "../../ipc/bindings/Process";
import { askConfirm } from "../../stores/dialogs";
import { useHosts } from "../../stores/hosts";
import { useTabs } from "../../stores/tabs";
import { terminalRegistry } from "../server-tab/terminal/registry";

const EVERY_MS = 5_000;
const columns = [
  { key: "pid", label: "PID", width: 82, numeric: true },
  { key: "user", label: "User", width: 122, numeric: false },
  { key: "cpu", label: "CPU", width: 76, numeric: true },
  { key: "mem", label: "Memory", width: 76, numeric: true },
  { key: "elapsed_s", label: "Uptime", width: 92, numeric: true },
  { key: "command", label: "Command", width: undefined, numeric: false },
] as const;
type Sort = { key: typeof columns[number]["key"]; direction: "ascending" | "descending" };
type Sample = { rows: Process[]; started: number; ended: number };
type ProcessTarget = Pick<Sample, "started" | "ended"> & { process: Process };

const control = "grid size-7 flex-none place-items-center rounded-md border border-line text-muted hover:bg-panel2 hover:text-text disabled:opacity-50";
const cell = "border-b border-line px-2";
const fmtElapsed = (s: number) => {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d`;
};

/** A rounded process age and the request window bound its estimated start time. */
function sameProcess(target: ProcessTarget, process: Process, sample: Sample): boolean {
  const previous = target.process;
  if (previous.pid !== process.pid || previous.user !== process.user || previous.command !== process.command) return false;
  return sample.started - process.elapsed_s * 1000 <= target.ended - previous.elapsed_s * 1000 + 1000 &&
    target.started - previous.elapsed_s * 1000 <= sample.ended - process.elapsed_s * 1000 + 1000;
}

async function readSample(hostId: string): Promise<Sample> {
  const started = performance.now();
  const rows = await api.processesList(hostId);
  return { rows, started, ended: performance.now() };
}

export function ProcessesView({ hostId, visible }: { hostId: string; visible: boolean }) {
  return <HostProcesses key={hostId} hostId={hostId} visible={visible} />;
}

/** Top processes. Refreshes every 5 s only while visible and unpaused. */
function HostProcesses({ hostId, visible }: { hostId: string; visible: boolean }) {
  const [sample, setSample] = useState<Sample | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [paused, setPaused] = useState(false);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>({ key: "cpu", direction: "descending" });
  const [selected, setSelected] = useState<ProcessTarget | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const action = useRef(false);
  const active = useRef<symbol | null>(null);
  const reading = useRef<{ automatic: boolean } | null>(null);

  useLayoutEffect(() => {
    active.current = visible ? Symbol() : null;
    setLoading(false);
    return () => {
      active.current = null;
      reading.current = null;
    };
  }, [visible]);

  useEffect(() => {
    if (!visible || paused) return;
    void load(true);
    const timer = setInterval(() => void load(true), EVERY_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, paused, hostId]);

  function togglePaused() {
    if (!paused && reading.current?.automatic) {
      reading.current = null;
      setLoading(false);
    }
    setPaused(!paused);
  }

  async function load(automatic = false) {
    if (!active.current || reading.current) return;
    const request = { automatic };
    reading.current = request;
    setLoading(true);
    try {
      const next = await readSample(hostId);
      if (reading.current !== request) return;
      setSample(next);
      setSelected((previous) => {
        const process = previous && next.rows.find((row) => sameProcess(previous, row, next));
        return process ? { process, started: next.started, ended: next.ended } : null;
      });
      setErr(null);
    } catch (error) {
      if (reading.current === request) setErr(asCoreError(error).message);
    } finally {
      if (reading.current === request) {
        reading.current = null;
        setLoading(false);
      }
    }
  }

  const kill = async (target: ProcessTarget, force: boolean) => {
    const scope = active.current;
    const { process } = target;
    if (!scope || action.current || !Number.isSafeInteger(process.pid) || process.pid <= 1) return;
    const host = useHosts.getState().hostById(hostId);
    const signal = force ? "KILL" : "TERM";
    action.current = true;
    setPending(true);
    setSelected(target);
    setNote(null);
    try {
      const ok = await askConfirm({
        title: `${force ? "Force kill" : "Stop"} ${process.command} (PID ${process.pid})?`,
        body: `${force ? "SIGKILL ends it immediately without cleanup." : "SIGTERM asks it to exit cleanly."}${host?.env_label === "prod" ? " This is a PRODUCTION server." : ""}`,
        preview: `kill -${signal} ${process.pid}`,
        confirmLabel: force ? "Force kill" : "Stop process",
        danger: true,
      });
      if (!ok || active.current !== scope) return;

      const targetStillPresent = async () => {
        const current = await readSample(hostId);
        if (active.current !== scope) return false;
        if (current.rows.some((row) => sameProcess(target, row, current))) return true;
        setNote(`PID ${process.pid} changed or is no longer listed. Refresh and choose the process again.`);
        void load();
        return false;
      };
      if (!await targetStillPresent() || active.current !== scope) return;
      try {
        await api.processKill(hostId, process.pid, force, true);
        if (active.current !== scope) return;
        setNote(`Sent SIG${signal} to PID ${process.pid}`);
        void load();
      } catch (error) {
        if (active.current !== scope) return;
        const message = asCoreError(error).message;
        if (!/not permitted/i.test(message)) throw error;
        if (!await targetStillPresent() || active.current !== scope) return;
        // Other users' processes need sudo. The password is entered in the terminal.
        const key = useTabs.getState().addTerminal(hostId, { title: `kill ${process.pid}` });
        if (!key) {
          setNote(message);
          return;
        }
        terminalRegistry.runCommand(key, `sudo kill -${signal} ${process.pid}`);
        setTimeout(() => terminalRegistry.focus(key), 50);
      }
    } catch (error) {
      if (active.current === scope) setNote(asCoreError(error).message);
    } finally {
      action.current = false;
      setPending(false);
    }
  };

  const needle = q.trim().toLowerCase();
  const pauseLabel = paused ? "Resume" : "Pause";
  const rows = sample?.rows.filter((p) => !needle || p.command.toLowerCase().includes(needle) || p.user.toLowerCase().includes(needle) || String(p.pid) === needle) ?? [];
  rows.sort((a, b) => {
    const left = a[sort.key];
    const right = b[sort.key];
    const order = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
    return (sort.direction === "ascending" ? order : -order) || a.pid - b.pid;
  });

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg p-3">
      <section aria-label="Processes" className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-line bg-panel">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2.5">
          <h2 className="m-0 text-sm font-semibold">Processes</h2>
          <span className="text-xs text-muted">{sample ? `Top ${sample.rows.length} by CPU · ` : ""}{paused ? "Paused" : visible ? "Refreshes every 5 s" : "Refresh suspended"}</span>
          <label className="ml-auto flex h-7 w-40 max-w-full items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-muted focus-within:border-accent">
            <Search size={13} aria-hidden />
            <input aria-label="Filter processes" placeholder="Filter" value={q} onChange={(event) => setQ(event.target.value)} className="w-full min-w-0 bg-transparent text-xs text-text outline-none" />
          </label>
          <button type="button" aria-label={pauseLabel} title={pauseLabel} onClick={togglePaused} className={control}>
            {paused ? <Play size={12} aria-hidden /> : <Pause size={12} aria-hidden />}
          </button>
          <button type="button" aria-label="Refresh" disabled={!visible || loading} title={visible ? "Refresh processes" : "Reconnect to refresh processes"} onClick={() => void load()} className={control}>
            <RefreshCw size={12} aria-hidden className={loading && visible ? "animate-spin motion-reduce:animate-none" : undefined} />
          </button>
        </div>
        {err && <div role="alert" className="border-b border-line px-3 py-2 text-xs text-bad">{err}</div>}
        {note && (
          <div role="status" className="flex items-center gap-2 border-b border-line px-3 py-2 text-xs text-text">
            <span className="flex-1">{note}</span>
            <button type="button" aria-label="Dismiss" onClick={() => setNote(null)} className="rounded p-1 text-muted hover:text-text">
              <X size={12} aria-hidden />
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-auto" aria-label="Process table scroll area" role="region" tabIndex={0}>
          <table aria-label="Server processes" className="w-full min-w-[676px] table-fixed border-separate border-spacing-0 text-xs">
            <colgroup>
              {columns.map((column) => <col key={column.key} style={{ width: column.width }} />)}
              <col className="w-20" />
            </colgroup>
            <thead className="sticky top-0 z-20 bg-panel">
              <tr>
                {columns.map(({ key, label, numeric }) => {
                  const direction = sort.key === key ? sort.direction : undefined;
                  const SortIcon = direction === "descending" ? ArrowDown : ArrowUp;
                  return (
                    <th key={key} scope="col" aria-sort={direction} className="border-b border-line">
                      <button type="button" aria-label={`Sort by ${label}`} onClick={() => setSort({ key, direction: direction === "descending" || (!direction && !numeric) ? "ascending" : "descending" })}
                        className={clsx("flex h-8 w-full items-center gap-1 rounded px-2 text-[11px] tracking-wider uppercase hover:bg-panel2 hover:text-text", numeric && key !== "pid" && "justify-end", direction ? "text-text" : "text-muted")}>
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
              {sample && rows.map((p) => {
                const target = { process: p, started: sample.started, ended: sample.ended };
                const chosen = !!selected && sameProcess(selected, p, sample);
                const label = `${p.command} (PID ${p.pid})`;
                const disabled = !visible || pending || p.pid <= 1;
                return (
                  <tr key={p.pid} className={clsx("group/process", chosen ? "bg-accent-bg" : "hover:bg-panel2")}>
                    <td className={clsx(cell, "font-mono tabular-nums")}>{p.pid}</td>
                    <td title={p.user} className={clsx(cell, "truncate text-muted")}>{p.user}</td>
                    <td className={clsx(cell, "text-right font-mono tabular-nums", p.cpu > 80 ? "text-bad" : p.cpu > 40 && "text-warn")}>{p.cpu.toFixed(1)}%</td>
                    <td className={clsx(cell, "text-right font-mono tabular-nums")}>{p.mem.toFixed(1)}%</td>
                    <td className={clsx(cell, "text-right text-muted tabular-nums")}>{fmtElapsed(p.elapsed_s)}</td>
                    <th scope="row" className={clsx(cell, "h-[calc(36px+var(--interface-spacing-extra,0px))] text-left")}>
                      <button type="button" title={label} aria-label={`Select ${label}`} aria-pressed={chosen}
                        onClick={() => setSelected(chosen ? null : target)} className="block w-full truncate rounded text-left font-mono font-medium hover:text-accent">
                        {p.command}
                      </button>
                    </th>
                    <td className={cell}>
                      <div className="flex justify-end gap-1 opacity-0 group-focus-within/process:opacity-100 group-hover/process:opacity-100 [@media(hover:none)]:opacity-100">
                        <button type="button" aria-label={`Stop ${label}`} title="Stop with SIGTERM" disabled={disabled} onClick={() => void kill(target, false)}
                          className="grid size-7 place-items-center rounded-md text-muted hover:bg-line hover:text-text disabled:opacity-45"><Square size={12} aria-hidden /></button>
                        <button type="button" aria-label={`Force kill ${label}`} title="Force kill with SIGKILL" disabled={disabled} onClick={() => void kill(target, true)}
                          className="grid size-7 place-items-center rounded-md text-bad hover:bg-bad/10 disabled:opacity-45"><Zap size={13} aria-hidden /></button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!sample && !err && <p role="status" className="p-3 text-xs text-muted">{loading && visible ? "Loading processes…" : "Refresh to load processes"}</p>}
          {sample && rows.length === 0 && (
            <p className="p-3 text-xs text-muted">{sample.rows.length ? <>No processes match. <button type="button" className="text-accent underline" onClick={() => setQ("")}>Clear filter</button></> : "No processes returned"}</p>
          )}
        </div>
      </section>
    </div>
  );
}
