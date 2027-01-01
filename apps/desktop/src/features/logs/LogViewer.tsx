import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import { ArrowDownToLine, Copy, Eraser, Search, WrapText } from "lucide-react";
import { copyText } from "../../ipc/clipboard";
import { levelOf, splitTs, type Level } from "../../stores/logs";
import { useSpacingExtra } from "../../ui/spacing";


export interface Props {
  title: ReactNode;
  lines: string[];
  ended: string | null;
  live: boolean;
  onClear?: () => void;
  actions?: ReactNode;
  controls?: ReactNode;
  historical?: boolean;
  dropped?: number;
}

type Filter = "all" | "error" | "warn";

export function LogViewer({ title, lines, ended, live, onClear, actions, controls, historical, dropped = 0 }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [wrap, setWrap] = useState(false);
  const [stick, setStick] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);

  const parsedCache = useRef(new Map<string, { raw: string; level: Level; time: string | null; text: string }>());
  const parsed = useMemo(() => {
    const next = new Map<string, { raw: string; level: Level; time: string | null; text: string }>();
    const result = lines.map((raw) => {
      const value = parsedCache.current.get(raw) ?? { raw, level: levelOf(raw), ...splitTs(raw) };
      next.set(raw, value);
      return value;
    });
    parsedCache.current = next;
    return result;
  }, [lines]);
  const counts = useMemo(() => {
    let e = 0;
    let w = 0;
    for (const p of parsed) {
      if (p.level === "error") e++;
      else if (p.level === "warn") w++;
    }
    return { e, w };
  }, [parsed]);

  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => {
    const f = parsed.filter((p) => (filter === "all" || p.level === filter) && (!needle || p.raw.toLowerCase().includes(needle)));
    return f;
  }, [parsed, filter, needle]);

  const spacingExtra = useSpacingExtra();
  const virtual = useVirtualizer({ count: shown.length, getScrollElement: () => boxRef.current, estimateSize: () => 21 + spacingExtra, overscan: 12 });
  const totalSize = virtual.getTotalSize();
  useLayoutEffect(() => {
    virtual.measure();
    // ResizeObserver only reports changed boxes, so refill the cache for all rendered lines.
    boxRef.current?.querySelectorAll<HTMLElement>("[data-index]").forEach((row) => {
      const height = row.offsetHeight;
      if (height > 0) virtual.resizeItem(Number(row.dataset.index), height);
    });
  }, [wrap, virtual, spacingExtra]);

  // Auto-scroll to the newest line unless the user scrolled up to read.
  useEffect(() => {
    const el = boxRef.current;
    if (el && stick) el.scrollTop = el.scrollHeight;
  }, [shown, stick, totalSize]);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  return (
    <section className="relative flex h-full min-h-0 flex-col bg-bg">
      <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-1.5">
        <h2 className="m-0 min-w-0 truncate text-[13px] font-semibold">{title}</h2>
        {live && !ended && (
          <span className="flex items-center gap-1.5 text-[11px] text-ok">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-ok" /> Live
          </span>
        )}
        {!live && !ended && <span className="text-[11px] text-muted">{historical ? "History" : "Paused"}</span>}
        {ended && <span className="text-[11px] text-warn">{ended}</span>}
        {actions && <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {controls}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5">
        <label className="flex h-7 min-w-24 flex-1 items-center gap-1.5 rounded-md border border-line px-2 text-muted focus-within:border-accent">
          <Search size={13} />
          <input aria-label="Search logs" placeholder="Search logs" value={q} onChange={(e) => setQ(e.target.value)} className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none" />
        </label>
        <div className="flex items-center gap-1">
          <IconBtn label={wrap ? "Don't wrap lines" : "Wrap lines"} active={wrap} onClick={() => setWrap(!wrap)}>
            <WrapText size={13} />
          </IconBtn>
          <IconBtn label="Copy visible lines" onClick={() => void copyText(shown.map((p) => p.raw).join("\n")).catch((e) => alert((e as Error).message))}>
            <Copy size={13} />
          </IconBtn>
          {onClear && (
            <IconBtn label="Clear local log view" onClick={onClear}>
              <Eraser size={13} />
            </IconBtn>
          )}
        </div>
      </div>
      <div className="logFilters flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5">
        <Chip active={filter === "all"} onClick={() => setFilter("all")}>
          All
        </Chip>
        <Chip active={filter === "error"} onClick={() => setFilter("error")} tone="bad">
          Errors {counts.e}
        </Chip>
        <Chip active={filter === "warn"} onClick={() => setFilter("warn")} tone="warn">
          Warnings {counts.w}
        </Chip>
      </div>
      {dropped > 0 && <div className="px-3 py-1 text-xs text-warn">History is incomplete: {dropped} lines trimmed, shortened, or delivery gaps detected.</div>}
      <div ref={boxRef} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-auto px-2 py-1.5 font-mono text-xs leading-[1.7] text-text">
        <div style={{ height: totalSize, position: "relative", minWidth: "100%", width: wrap ? "100%" : "max-content" }}>
        {virtual.getVirtualItems().map((item) => {
          const p = shown[item.index];
          return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtual.measureElement}
            style={{ position: "absolute", top: 0, left: 0, paddingBlock: spacingExtra / 2 || undefined, minWidth: "100%", width: wrap ? "100%" : undefined, transform: `translateY(${item.start}px)` }}
            className={clsx(
              "flex gap-2.5 rounded px-1.5",
              wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
              p.level === "error" && "bg-bad/15",
              p.level === "warn" && "bg-warn/15",
            )}
          >
            {p.time && <span className="flex-none text-muted">{p.time}</span>}
            <span>{needle ? highlight(p.text, needle) : p.text}</span>
          </div>
        ); })}
        </div>
        {lines.length > 0 && !shown.length && <div className="px-1.5 py-2 text-muted">No matching lines.</div>}
        {lines.length === 0 && <div className="px-1.5 py-2 text-muted">{live ? "Waiting for log lines…" : "No lines yet."}</div>}
      </div>
      <div className="flex items-center gap-2 border-t border-line px-3 py-1 text-[11px] text-muted"><span>{shown.length.toLocaleString()} shown · {lines.length.toLocaleString()} retained</span><button className="ml-auto text-accent" onClick={() => setStick(!stick)}>{stick ? "Stop auto-scroll" : "Auto-scroll"}</button></div>
      {!stick && (
        <button
          onClick={() => setStick(true)}
          className="absolute right-5 bottom-4 flex items-center gap-1.5 rounded-full border border-accent-line bg-accent-bg px-3 py-1 text-xs text-text"
        >
          <ArrowDownToLine size={12} /> Jump to latest
        </button>
      )}
    </section>
  );
}

function highlight(text: string, needle: string) {
  const out: ReactNode[] = [];
  const lower = text.toLowerCase();
  let i = 0;
  for (let j = lower.indexOf(needle); j >= 0; j = lower.indexOf(needle, j + needle.length)) {
    out.push(text.slice(i, j), <mark key={j} className="rounded-sm bg-[#F2BA4555] text-text">{text.slice(j, j + needle.length)}</mark>);
    i = j + needle.length;
  }
  out.push(text.slice(i));
  return out;
}

function Chip({ active, onClick, tone, children }: { active: boolean; onClick: () => void; tone?: "bad" | "warn"; children: ReactNode }) {
  return (
    <button
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        "h-6 rounded-full px-2.5 text-xs",
        active ? "bg-accent-bg text-text" : "border border-line",
        !active && tone === "bad" && "text-bad",
        !active && tone === "warn" && "text-warn",
        !active && !tone && "text-muted",
      )}
    >
      {children}
    </button>
  );
}

function IconBtn({ label, onClick, active, children }: { label: string; onClick: () => void; active?: boolean; children: ReactNode }) {
  return (
    <button aria-label={label} aria-pressed={active} title={label} onClick={onClick} className={clsx("grid h-7 w-7 place-items-center rounded-md border border-line", active ? "bg-accent-bg text-text" : "text-muted hover:text-text")}>
      {children}
    </button>
  );
}
