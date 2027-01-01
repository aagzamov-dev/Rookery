import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { FileText, FolderOpen, Maximize2, Minimize2, Plus, X } from "lucide-react";
import { api } from "../../ipc/api";
import { useHosts } from "../../stores/hosts";
import { streamKey, useLogs } from "../../stores/logs";
import { HistoryLogViewer } from "./HistoryLogViewer";
import { LogFilePicker } from "./LogFilePicker";
import { parentPath } from "../../stores/files";
import { Button } from "../../ui/primitives";

const SAVED_KEY = "ui.logFiles";

/** Follow any log file with `tail -F` — only while this view is visible. */
export function LogsView({ hostId, visible }: { hostId: string; visible: boolean }) {
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const target = useLogs((s) => s.fileTarget[hostId] ?? null);
  const setTarget = useLogs((s) => s.setFileTarget);
  const stream = useLogs((s) => (target ? s.streams[streamKey(hostId, `file:${target}`)] : undefined));
  const clear = useLogs((s) => s.clear);
  const [custom, setCustom] = useState("");
  const [saved, setSaved] = useSavedFiles(hostId);
  const [browsing, setBrowsing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const pathInput = useRef<HTMLInputElement>(null);
  const focusPathAfterClose = useRef(false);

  useLayoutEffect(() => {
    if (target || !focusPathAfterClose.current) return;
    focusPathAfterClose.current = false;
    pathInput.current?.focus();
  }, [target]);

  const presets = useMemo(() => {
    const list: string[] = [];
    if (host?.start_folder) list.push(`${host.start_folder.replace(/\/+$/, "")}/storage/logs/laravel.log`);
    list.push("/var/log/syslog", "/var/log/nginx/error.log", "/var/log/nginx/access.log", "/var/log/auth.log");
    return list;
  }, [host?.start_folder]);

  const pick = (p: string) => setTarget(hostId, p);
  const stopFollowing = () => {
    focusPathAfterClose.current = true;
    setTarget(hostId, null);
    setExpanded(false);
  };
  const panelAction = "grid size-7 flex-none place-items-center rounded-md border border-line text-muted hover:bg-panel2 hover:text-text";
  const expandLabel = expanded ? "Restore log panel" : "Expand logs";

  return (
    <div className="flex h-full min-h-0 gap-3 bg-bg p-3">
      {(!expanded || !target) && <aside className="flex min-h-0 w-[280px] max-w-[45%] flex-none flex-col gap-2.5 overflow-y-auto rounded-xl border border-line bg-panel p-3">
        <h2 className="m-0 text-sm font-semibold">Log files</h2>
        <Button disabled={!visible} title={visible ? undefined : "Reconnect to browse remote files"} onClick={() => setBrowsing(true)}>
          <FolderOpen size={14} aria-hidden /> Browse files
        </Button>
        <form
          className="flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            const p = custom.trim();
            if (!visible || !p.startsWith("/")) return;
            if (!saved.includes(p)) setSaved([...saved, p]);
            pick(p);
            setCustom("");
          }}
        >
          <input
            ref={pathInput}
            aria-label="Log file path"
            placeholder="/path/to/file.log"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            className="h-8 min-w-0 flex-1 rounded-md border border-line bg-bg px-2 text-xs outline-none focus:border-accent-line"
          />
          <button aria-label="Follow this file" disabled={!visible} title={visible ? "Follow" : "Reconnect to follow a file"} className="grid h-8 w-8 place-items-center rounded-md bg-accent text-bg">
            <Plus size={14} aria-hidden />
          </button>
        </form>
        {saved.length > 0 && <List title="Saved" items={saved} current={target} onPick={pick} disabled={!visible} onRemove={(p) => setSaved(saved.filter((x) => x !== p))} />}
        <List title="Common" items={presets.filter((p) => !saved.includes(p))} current={target} onPick={pick} disabled={!visible} />
        <p className="m-0 mt-auto text-xs text-muted">File logs stream while this view is open and stop when you leave.</p>
      </aside>}
      <div className="min-w-0 flex-1 overflow-hidden rounded-xl border border-line">
        {target ? (
          <HistoryLogViewer
            key={target}
            hostId={hostId}
            source="file"
            target={target}
            visible={visible}
            title={<span title={target} className="block truncate font-mono text-xs font-normal text-accent">{target}</span>}
            lines={stream?.lines ?? []}
            ended={stream?.ended ?? null}
            dropped={stream?.dropped ?? 0}
            live={visible}
            compactActions
            onClear={() => clear(hostId, `file:${target}`)}
            actions={<>
              <button type="button" aria-label={expandLabel} title={expandLabel} aria-expanded={expanded} className={panelAction} onClick={() => setExpanded(!expanded)}>
                {expanded ? <Minimize2 size={13} aria-hidden /> : <Maximize2 size={13} aria-hidden />}
              </button>
              <button type="button" aria-label="Close logs" title="Close logs and stop following this file" onClick={stopFollowing} className="inline-flex h-7 flex-none items-center gap-1 rounded-md border border-line bg-panel2 px-2 text-xs hover:bg-line">
                <X size={13} aria-hidden /> Close
              </button>
            </>}
          />
        ) : (
          <div className="grid h-full place-items-center bg-term text-muted">Pick a log file to follow.</div>
        )}
      </div>
      {browsing && visible && <LogFilePicker
        hostId={hostId}
        initialPath={target ? parentPath(target) : host?.start_folder || "/var/log"}
        onClose={() => setBrowsing(false)}
        onPick={(path) => {
          if (!saved.includes(path)) setSaved([...saved, path]);
          pick(path);
          setBrowsing(false);
        }}
      />}
    </div>
  );
}

function List({ title, items, current, onPick, onRemove, disabled }: { title: string; items: string[]; current: string | null; disabled?: boolean; onPick: (p: string) => void; onRemove?: (p: string) => void }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="px-1 text-[11px] tracking-wider text-muted uppercase">{title}</span>
      {items.map((p) => (
        <div key={p} className={clsx("group/l flex items-center gap-2 rounded-md px-2 py-1.5", current === p ? "bg-accent-bg" : "hover:bg-panel2")}>
          <FileText size={13} className="flex-none text-muted" />
          <button disabled={disabled} onClick={() => onPick(p)} className="min-w-0 flex-1 truncate text-left font-mono text-xs" title={p}>
            {p}
          </button>
          {onRemove && (
            <button type="button" aria-label={`Remove ${p}`} title={`Remove ${p}`} onClick={() => onRemove(p)} className="text-muted opacity-0 group-focus-within/l:opacity-100 group-hover/l:opacity-100 hover:text-text [@media(hover:none)]:opacity-100">
              <X size={11} aria-hidden />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/** Saved log paths per host, persisted in the local DB (`ui.logFiles`). */
function useSavedFiles(hostId: string): [string[], (v: string[]) => void] {
  const [all, setAll] = useState<Record<string, string[]> | null>(null);
  useEffect(() => {
    void api.settingGet<Record<string, string[]>>(SAVED_KEY).then((v) => setAll(v ?? {}));
  }, []);
  const list = all?.[hostId] ?? [];
  const set = (v: string[]) => {
    const next = { ...(all ?? {}), [hostId]: v };
    setAll(next);
    void api.settingSet(SAVED_KEY, next);
  };
  return [list, set];
}
