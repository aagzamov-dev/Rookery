import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { save } from "@tauri-apps/plugin-dialog";
import clsx from "clsx";
import { ArrowDownToLine, Copy, Download, Eraser, Loader2, Search, WrapText } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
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
  paused?: boolean;
  dropped?: number;
  downloadName?: string;
  compactActions?: boolean;
}

type Filter = "all" | "error" | "warn";
type ParsedLine = { id: number; raw: string; lower: string; level: Level; time: string | null; text: string };

export function LogViewer({ title, lines, ended, live, onClear, actions, controls, historical, paused, dropped = 0, downloadName = "logs.log", compactActions = false }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [wrap, setWrap] = useState(false);
  const [stick, setStick] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const autoScrollDisabled = useRef(false);

  const parsedCache = useRef({ byRaw: new Map<string, ParsedLine>(), nextId: 0 });
  const { parsed, cache } = useMemo(() => {
    const byRaw = new Map<string, ParsedLine>();
    const occurrences = new Map<number, number>();
    let { nextId } = parsedCache.current;
    const parsed = lines.map((raw) => {
      const line = byRaw.get(raw) ?? parsedCache.current.byRaw.get(raw) ?? {
        id: nextId++, raw, lower: raw.toLowerCase(), level: levelOf(raw), ...splitTs(raw),
      };
      byRaw.set(raw, line);
      const occurrence = occurrences.get(line.id) ?? 0;
      occurrences.set(line.id, occurrence + 1);
      return { line, key: `${line.id}:${occurrence}` };
    });
    return { parsed, cache: { byRaw, nextId } };
  }, [lines]);
  useLayoutEffect(() => { parsedCache.current = cache; }, [cache]);
  const counts = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    for (const { line } of parsed) {
      if (line.level === "error") errors++;
      else if (line.level === "warn") warnings++;
    }
    return { errors, warnings };
  }, [parsed]);

  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => filter === "all" && !needle ? parsed : parsed.filter(({ line }) =>
    (filter === "all" || line.level === filter) && (!needle || line.lower.includes(needle))), [parsed, filter, needle]);

  const spacingExtra = useSpacingExtra();
  const rowHeight = 21 + spacingExtra;
  const getItemKey = useCallback((index: number) => shown[index].key, [shown]);
  const virtual = useVirtualizer({
    count: shown.length, getScrollElement: () => boxRef.current, getItemKey,
    estimateSize: () => rowHeight, overscan: 12, anchorTo: stick ? "start" : "end",
  });
  const totalSize = virtual.getTotalSize();
  useLayoutEffect(() => {
    virtual.measure();
    if (!wrap) return;
    // ResizeObserver only reports changed boxes; refill the wrapped row sizes after changing density.
    boxRef.current?.querySelectorAll<HTMLElement>("[data-index]").forEach((row) => {
      const height = row.offsetHeight;
      if (height > 0) virtual.resizeItem(Number(row.dataset.index), height);
    });
  }, [wrap, virtual, spacingExtra]);

  useLayoutEffect(() => {
    // Retire measurements for evicted rows so a long-running stream cannot grow the cache.
    if (virtual.itemSizeCache.size <= Math.max(64, parsed.length * 2)) return;
    const retained = new Set<string | number | bigint>(parsed.map(({ key }) => key));
    for (const key of virtual.itemSizeCache.keys()) {
      if (!retained.has(key)) virtual.itemSizeCache.delete(key);
    }
  }, [parsed, virtual]);

  const lastShownKey = shown.at(-1)?.key;
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (el && stick) {
      el.scrollTop = el.scrollHeight;
      scrollTop.current = el.scrollTop;
    }
  }, [lastShownKey, stick, totalSize]);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el || el.scrollTop === scrollTop.current || autoScrollDisabled.current) return;
    scrollTop.current = el.scrollTop;
    setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  const shownText = () => shown.map(({ line }) => line.raw).join("\n");
  const copyShown = async () => {
    try {
      await copyText(shownText());
      setNotice({ text: "Logs copied" });
    } catch (error) {
      setNotice({ text: asCoreError(error).message, error: true });
    }
  };

  const downloadShown = async () => {
    const content = shownText();
    setSaving(true);
    setNotice(null);
    try {
      const path = await save({ title: "Save shown logs", defaultPath: downloadName, filters: [{ name: "Log files", extensions: ["log"] }] });
      if (!path) return;
      await api.fileWriteText(path, content);
      setNotice({ text: "Logs saved" });
    } catch (error) {
      const message = asCoreError(error).message;
      setNotice({ text: /larger than 5 MB/.test(message) ? "Logs exceed the 5 MB save limit. Choose a shorter period or narrow the filters." : `Could not save logs. ${message}`, error: true });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="relative flex h-full min-h-0 flex-col bg-bg">
      <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-1.5">
        <h2 className="m-0 min-w-0 truncate text-[13px] font-semibold">{title}</h2>
        {live && !ended && (
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-ok">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-ok" /> Live
          </span>
        )}
        {!live && !ended && <span className="shrink-0 text-xs text-muted">{historical ? "History" : paused ? "Paused" : "Offline"}</span>}
        {ended && <span title={ended} className="min-w-0 truncate text-xs text-warn">{ended}</span>}
        {actions && <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {controls}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5">
        <label className="flex h-7 min-w-24 flex-1 items-center gap-1.5 rounded-md border border-line px-2 text-muted focus-within:border-accent">
          <Search size={13} aria-hidden />
          <input aria-label="Search logs" placeholder="Search logs" value={q} onChange={(e) => setQ(e.target.value)} className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none" />
        </label>
        <div className="flex items-center gap-1">
          <IconBtn label={wrap ? "Don't wrap lines" : "Wrap lines"} active={wrap} onClick={() => setWrap(!wrap)}>
            <WrapText size={13} aria-hidden />
          </IconBtn>
          <IconBtn label="Copy shown logs" disabled={!shown.length} onClick={() => void copyShown()}>
            <Copy size={13} aria-hidden />{!compactActions && " Copy"}
          </IconBtn>
          <IconBtn label={compactActions && saving ? "Saving logs…" : "Download shown logs"} disabled={!shown.length || saving} onClick={() => void downloadShown()}>
            {compactActions && saving ? <Loader2 size={13} aria-hidden className="animate-spin motion-reduce:animate-none" /> : <Download size={13} aria-hidden />}
            {!compactActions && (saving ? " Saving…" : " Download")}
          </IconBtn>
          {onClear && (
            <IconBtn label="Clear local log view" disabled={!lines.length} onClick={onClear}>
              <Eraser size={13} aria-hidden />
            </IconBtn>
          )}
        </div>
      </div>
      <div role="group" aria-label="Log level" className="logFilters flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5">
        <Chip active={filter === "all"} onClick={() => setFilter("all")}>
          All
        </Chip>
        <Chip active={filter === "error"} onClick={() => setFilter("error")} tone="bad">
          Errors {counts.errors.toLocaleString()}
        </Chip>
        <Chip active={filter === "warn"} onClick={() => setFilter("warn")} tone="warn">
          Warnings {counts.warnings.toLocaleString()}
        </Chip>
      </div>
      {dropped > 0 && <div className="px-3 py-1 text-xs text-warn">{dropped.toLocaleString()} lines trimmed or shortened, or gaps detected</div>}
      <div role="region" aria-label="Log lines" tabIndex={0} ref={boxRef} onScroll={onScroll}
        className="relative min-h-0 flex-1 overflow-auto [overflow-anchor:none] px-2 py-1.5 font-mono text-xs leading-[21px] text-text focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-accent">
        <div style={{ height: totalSize, position: "relative", minWidth: "100%", width: wrap ? "100%" : "max-content" }}>
          {virtual.getVirtualItems().map((item) => {
            const { line } = shown[item.index];
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={wrap ? virtual.measureElement : undefined}
                style={{ paddingBlock: spacingExtra / 2 || undefined, transform: `translateY(${item.start}px)` }}
                className={clsx(
                  "absolute top-0 left-0 flex min-w-full gap-2.5 rounded px-1.5",
                  wrap ? "w-full whitespace-pre-wrap break-all" : "whitespace-pre",
                  line.level === "error" && "bg-bad/15",
                  line.level === "warn" && "bg-warn/15",
                )}
              >
                {line.time && <span className="flex-none text-muted">{line.time}</span>}
                <span className={wrap ? "min-w-0" : undefined}>{needle ? highlight(line.text, needle) : line.text}</span>
              </div>
            );
          })}
        </div>
        {lines.length > 0 && !shown.length && <div className="px-1.5 py-2 text-muted">No matching lines.</div>}
        {lines.length === 0 && <div className="px-1.5 py-2 text-muted">{live ? "Waiting for log lines…" : "No lines yet."}</div>}
      </div>
      {notice && <div role={notice.error ? "alert" : "status"} className={clsx("border-t border-line px-3 py-1 text-xs", notice.error ? "text-bad" : "text-muted")}>{notice.text}</div>}
      <div className="flex flex-wrap items-center gap-x-2 border-t border-line px-3 py-1 text-xs text-muted">
        <span className="tabular-nums">{shown.length.toLocaleString()} shown · {lines.length.toLocaleString()} retained</span>
        <button type="button" className="ml-auto inline-flex h-6 items-center gap-1.5 rounded px-1.5 text-accent hover:bg-panel2" onClick={() => {
          autoScrollDisabled.current = stick;
          setStick(!stick);
        }}>
          {!stick && <ArrowDownToLine size={13} aria-hidden />}{stick ? "Stop auto-scroll" : "Jump to latest"}
        </button>
      </div>
    </section>
  );
}

function highlight(text: string, needle: string) {
  const out: ReactNode[] = [];
  const lower = text.toLowerCase();
  let i = 0;
  for (let j = lower.indexOf(needle); j >= 0; j = lower.indexOf(needle, j + needle.length)) {
    out.push(text.slice(i, j), <mark key={j} className="rounded-sm bg-warn/30 text-text">{text.slice(j, j + needle.length)}</mark>);
    i = j + needle.length;
  }
  out.push(text.slice(i));
  return out;
}

function Chip({ active, onClick, tone, children }: { active: boolean; onClick: () => void; tone?: "bad" | "warn"; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        "h-6 rounded-md border border-line px-2 text-xs tabular-nums hover:bg-panel2",
        active && "border-accent-line bg-accent-bg text-text",
        !active && tone === "bad" && "text-bad",
        !active && tone === "warn" && "text-warn",
        !active && !tone && "text-muted",
      )}
    >
      {children}
    </button>
  );
}

function IconBtn({ label, onClick, active, children, disabled }: { label: string; onClick: () => void; active?: boolean; children: ReactNode; disabled?: boolean }) {
  return (
    <button type="button" aria-label={label} aria-pressed={active} title={label} onClick={onClick} disabled={disabled}
      className={clsx("inline-flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-md border border-line px-1.5 text-xs disabled:opacity-50", active ? "bg-accent-bg text-text" : "text-muted enabled:hover:bg-panel2 enabled:hover:text-text")}>
      {children}
    </button>
  );
}
