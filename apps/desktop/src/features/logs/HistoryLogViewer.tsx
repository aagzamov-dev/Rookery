import { useEffect, useRef, useState } from "react";
import { api, asCoreError } from "../../ipc/api";
import { Info, Pause, Play } from "lucide-react";
import { streamKey, useLogs } from "../../stores/logs";
import { LogViewer, type Props } from "./LogViewer";
import { dateInputValue, fileHistoryInRange, HISTORY_LINES, yesterdayRange } from "./history";

type HistoryProps = Props & { hostId: string; source: "docker" | "file" | "journal"; target: string; visible: boolean; tools?: React.ReactNode };

const periodControl = "h-7 rounded-md border border-line bg-bg px-2 text-xs disabled:opacity-50";

export function HistoryLogViewer({ hostId, source, target, visible, tools, ...viewer }: HistoryProps) {
  const [range, setRange] = useState<"live" | "yesterday" | "custom">("live");
  const initial = yesterdayRange();
  const [since, setSince] = useState(() => dateInputValue(initial.since));
  const [until, setUntil] = useState(() => dateInputValue(initial.until));
  const [history, setHistory] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const active = useRef(visible);
  active.current = visible;
  const stream = `${source}:${target}`;

  const paused = useLogs((s) => !!s.paused[streamKey(hostId, stream)]);
  const [pausedFile, setPausedFile] = useState<Pick<Props, "lines" | "dropped"> | null>(null);
  const [showLimits, setShowLimits] = useState(false);

  const togglePause = () => {
    if (source === "file") {
      // File tails have no resume cursor. Keep collecting into the bounded buffer.
      setPausedFile(pausedFile ? null : { lines: viewer.lines, dropped: viewer.dropped });
    } else {
      useLogs.getState().setPaused(hostId, stream, !paused);
    }
  };

  useEffect(() => () => { generation.current++; useLogs.getState().setPaused(hostId, stream, false); }, [hostId, stream]);
  useEffect(() => { if (!visible) { generation.current++; setBusy(false); } }, [visible]);

  const changeDate = (value: string, field: "since" | "until") => {
    generation.current++;
    setHistory([]); setStatus(null); setBusy(false);
    if (field === "since") setSince(value); else setUntil(value);
  };
  const latest = () => {
    generation.current++;
    setRange("live");
    setBusy(false);
    setStatus(null);
    useLogs.getState().setPaused(hostId, stream, false);
  };
  const load = async (from: Date, to: Date) => {
    if (!active.current) return;
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
      setStatus("Choose a valid start and end time.");
      return;
    }
    const request = ++generation.current;
    useLogs.getState().setPaused(hostId, stream, true);
    setBusy(true);
    setHistory([]);
    setStatus(null);
    try {
      const lines = await api.logHistory(hostId, source, target, from.toISOString(), to.toISOString());
      if (!active.current || generation.current !== request) return;
      const selected = source === "file" ? fileHistoryInRange(lines, +from, +to) : { lines, recognized: true };
      setHistory(selected.lines);
      setStatus(!selected.recognized ? "No supported timestamps in this file window. Time filtering supports ISO and YYYY-MM-DD HH:mm:ss; dates without a zone use this computer’s time zone." : `${selected.lines.length} lines in the selected period. Partial history; older and rotated logs may be absent.`);
    } catch (error) {
      if (active.current && generation.current === request) setStatus(asCoreError(error).message);
    } finally {
      if (generation.current === request) setBusy(false);
    }
  };

  const controls = <>
    <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-panel px-3 py-1.5 text-xs">
      <select aria-label="Log period" disabled={!visible} className={periodControl} value={range} onChange={(event) => {
        const next = event.target.value as typeof range;
        if (next === "live") { latest(); return; }
        generation.current++;
        setHistory([]);
        setStatus(null);
        setBusy(false);
        setRange(next);
        setPausedFile(null);
        useLogs.getState().setPaused(hostId, stream, true);
        if (next === "yesterday") {
          const dates = yesterdayRange();
          setSince(dateInputValue(dates.since)); setUntil(dateInputValue(dates.until));
          void load(dates.since, dates.until);
        }
      }}>
        <option value="live">Latest</option><option value="yesterday">Yesterday</option><option value="custom">Custom period</option>
      </select>
      {range === "custom" && <>
        <input aria-label="Logs from" type="datetime-local" disabled={!visible} value={since} onChange={(e) => changeDate(e.target.value, "since")} className={periodControl} />
        <span>to</span>
        <input aria-label="Logs until" type="datetime-local" disabled={!visible} value={until} onChange={(e) => changeDate(e.target.value, "until")} className={periodControl} />
        <button type="button" disabled={busy || !visible} className={`${periodControl} enabled:hover:bg-panel2`} onClick={() => void load(new Date(since), new Date(until))}>Load</button>
      </>}
      {range === "live" && (!viewer.ended || pausedFile) && (
        <button type="button" disabled={!visible} className={`${periodControl} inline-flex items-center gap-1.5 enabled:hover:bg-panel2`}
          onClick={togglePause}>
          {paused || pausedFile ? <><Play size={13} aria-hidden /> Resume</> : <><Pause size={13} aria-hidden /> Pause</>}
        </button>
      )}
      {range !== "live" && <button type="button" className={`${periodControl} text-accent hover:bg-panel2`} onClick={latest}>Follow live</button>}
      <button type="button" title="Log history limits" aria-label="Log history limits" aria-expanded={showLimits}
        className="ml-auto grid h-7 min-w-7 place-items-center rounded-md text-muted hover:bg-panel2 hover:text-text" onClick={() => setShowLimits(!showLimits)}>
        <Info size={13} aria-hidden />
      </button>
    </div>
    {showLimits && <div className="border-b border-line bg-panel px-3 py-1.5 text-xs text-muted">
      {range === "live" ? <>
        {source === "file" && "Starts with up to 200 file lines. Pause freezes the view while the file stays open. "}
        {source === "docker" && "Starts or resumes with up to 500 Docker lines. "}
        {source === "journal" && "Starts or resumes with up to 500 journal lines. "}
        Keeps up to 5,000 lines or 4 MiB locally. Gaps may be omitted.
      </> : `Partial history up to ${HISTORY_LINES.toLocaleString()} lines${source === "file" ? " from up to 20,000 lines in the final 2 MiB of this file. ISO or YYYY-MM-DD timestamps only" : " in this period"}. No rotated files scanned. Times are local.`}
    </div>}
    {(busy || status) && <div role="status" className="px-3 py-1 text-xs text-muted">{busy ? "Loading…" : status}</div>}
    {tools}
  </>;
  const filename = target.split(/[\\/]/).at(-1)?.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^\.+|\.+$/g, "").slice(0, 96);
  return <LogViewer {...viewer} controls={controls} historical={range !== "live"} paused={paused || !!pausedFile}
    downloadName={viewer.downloadName ?? (filename ? `${filename.replace(/\.log$/i, "")}.log` : "logs.log")}
    lines={range === "live" ? (pausedFile ?? viewer).lines : history}
    live={range === "live" && !paused && !pausedFile && visible && viewer.live}
    ended={range === "live" ? viewer.ended : null}
    dropped={range === "live" ? (pausedFile ?? viewer).dropped : 0}
    onClear={range === "live" ? viewer.onClear && (() => {
      if (pausedFile) setPausedFile({ lines: [], dropped: 0 });
      viewer.onClear?.();
    }) : () => { setHistory([]); setStatus(null); }} />;
}
