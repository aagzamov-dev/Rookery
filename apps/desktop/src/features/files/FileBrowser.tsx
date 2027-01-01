import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSpacingExtra } from "../../ui/spacing";
import { useVirtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileArchive,
  FileImage,
  FileText,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  File as FileIcon,
  Folder,
  FolderPlus,
  FilePlus,
  FolderUp,
  Home,
  Link2,
  Loader2,
  MoreVertical,
  Plus,
  RefreshCw,
  SquareTerminal,
  Upload,
  FileEdit,
  FileCode2,
  X,
} from "lucide-react";
import { COMPUTER_ID } from "../local/target";
import { crumbs as pathCrumbs } from "../editor/lang";
import { openInEditor } from "../editor/actions";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import { copyText } from "../../ipc/clipboard";
import { api, asCoreError } from "../../ipc/api";
import type { FileEntry } from "../../ipc/bindings/FileEntry";
import { SHELL_INTEGRATION_PREVIEW } from "./shellIntegration";
import { askConfirm } from "../../stores/dialogs";
import { editKey, parentPath, useFiles } from "../../stores/files";
import { useHosts } from "../../stores/hosts";
import { useTabs } from "../../stores/tabs";
import { useVault } from "../../stores/vault";
import { terminalRegistry, } from "../server-tab/terminal/registry";
import { shellQuote } from "./quote";
import { bytes } from "../../ui/format";
import { captureTransferTarget } from "./transferTarget";
import { TransfersStrip } from "./TransfersStrip";
import { ArchiveJobs } from "./ArchiveJobs";
import { useRecent } from "../../stores/recent";
import { createIn, entryMenu, folderMenu, selectionMenu, type FileCtx } from "./fileActions";
import { useContextMenu, type MenuItem } from "../../ui/ContextMenu";
import { columnLayout, FileColumnHeader, sortEntries, type FileColumnWidths, type FileSort } from "./FileColumns";

interface Props {
  hostId: string;
  /** Only the visible browser loads data and accepts dropped files. */
  visible: boolean;
  disconnected?: boolean;
  variant: "panel" | "full";
}

const fmtDate = (s: number) => {
  if (!s) return "";
  const d = new Date(s * 1000);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString([], sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
};

const fmtMode = (m: number | null) => {
  if (m == null) return "";
  const p = m & 0o777;
  return [6, 3, 0].map((sh) => ((p >> sh) & 4 ? "r" : "-") + ((p >> sh) & 2 ? "w" : "-") + ((p >> sh) & 1 ? "x" : "-")).join("");
};

export function FileBrowser({ hostId, visible, disconnected = false, variant }: Props) {
  const local = hostId === COMPUTER_ID;
  const st = useFiles((s) => s.byHost[hostId]);
  const openDir = useFiles((s) => s.open);
  const patch = useFiles((s) => s.patch);
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const rootRef = useRef<HTMLDivElement>(null);
  const active = useRef(visible);
  active.current = visible;
  const [dropping, setDropping] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  /** Selected rows of the folder shown: click one, Ctrl/⌘-click to add, Shift-click for a range. */
  const [selection, setSelection] = useState<{ directory: string; paths: string[]; anchor: string } | null>(null);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [sort, setSort] = useState<FileSort>({ key: "name", direction: "ascending" });
  const [widths, setWidths] = useState<FileColumnWidths>({});
  const gridId = useId();
  const selectOne = (directory: string, p: string) => {
    setActivePath(p);
    setSelection({ directory, paths: [p], anchor: p });
  };
  const menu = useContextMenu();
  const rowMenuPath = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!menu.isOpen) rowMenuPath.current = null;
  }, [menu.isOpen]);
  const closeMenu = menu.close;
  const ctx: FileCtx = { hostId, note: setNote };

  /** Copies the plain path (no `cd`, no quotes) so you can type `cd ` and paste. */
  const copyPath = async (p: string) => {
    try {
      await copyText(p);
    } catch (x) {
      setNote((x as Error).message);
      return;
    }
    setCopied(p);
    setTimeout(() => setCopied((c) => (c === p ? null : c)), 1500);
  };

  const path = st?.path ?? null;
  useLayoutEffect(() => { closeMenu(); }, [closeMenu, disconnected, hostId, path, visible]);
  const recentFolders = useRecent((s) => s.folders[hostId]);
  useEffect(() => {
    if (path && visible) useRecent.getState().addFolder(hostId, path);
  }, [path, visible, hostId]);
  const listing = path ? st?.listings[path] : undefined;
  const showHidden = st?.showHidden ?? false;

  // First show: open the terminal's folder (if following), the host's start folder, or home.
  useEffect(() => {
    useFiles.getState().setVisible(hostId, variant, visible);
    if (!visible) return;
    const cur = useFiles.getState().byHost[hostId];
    if (cur?.path) void openDir(hostId, (cur.follow && cur.terminalCwd) || cur.path); // cached unless stale
    else void openDir(hostId, (cur?.follow && cur.terminalCwd) || host?.start_folder || null);
    return () => useFiles.getState().setVisible(hostId, variant, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, hostId]);

  // Drag files from your computer onto the browser to upload into the current folder.
  useEffect(() => {
    if (!visible || local) return;
    let off: (() => void) | undefined;
    let disposed = false;
    const inside = (pos: { x: number; y: number }) => {
      const r = rootRef.current?.getBoundingClientRect();
      if (!r) return false;
      const x = pos.x / window.devicePixelRatio;
      const y = pos.y / window.devicePixelRatio;
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        if (disposed) return;
        const p = e.payload;
        if (p.type === "over") setDropping(inside(p.position));
        else if (p.type === "leave") setDropping(false);
        else if (p.type === "drop") {
          setDropping(false);
          const dir = useFiles.getState().byHost[hostId]?.path;
          if (active.current && dir && inside(p.position) && p.paths.length) void api.sftpUpload(hostId, p.paths, dir, captureTransferTarget(hostId)).catch((x) => setNote(asCoreError(x).message));
        }
      })
      .then((u) => { if (disposed) u(); else off = u; });
    return () => { disposed = true; off?.(); };
  }, [visible, hostId]);

  const panel = variant === "panel";
  const entries = useMemo(() => {
    const visibleEntries = (listing?.entries ?? []).filter((entry) => showHidden || !entry.name.startsWith("."));
    return panel ? visibleEntries : sortEntries(visibleEntries, sort);
  }, [listing, panel, showHidden, sort]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const spacingExtra = useSpacingExtra();
  const rowHeight = (panel ? 28 : 32) + spacingExtra;
  const headerHeight = panel ? 0 : 28 + spacingExtra;
  const virtual = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    scrollMargin: headerHeight,
    scrollPaddingStart: headerHeight,
    overscan: 10,
  });
  useLayoutEffect(() => virtual.measure(), [virtual, rowHeight]);
  const virtualRows = virtual.getVirtualItems();
  const pickedPaths = useMemo(() => new Set(selection?.directory === path ? selection?.paths : undefined), [path, selection]);
  const picked = useMemo(() => pickedPaths.size ? entries.filter((entry) => pickedPaths.has(entry.path)) : [], [entries, pickedPaths]);
  const selected = picked.length === 1 ? picked[0] : undefined;
  const activeIndex = useMemo(() => activePath == null ? -1 : entries.findIndex((entry) => entry.path === activePath), [entries, activePath]);
  const rowId = (index: number) => `${gridId}-row-${index}`;

  const focusGrid = () => scrollRef.current?.focus({ preventScroll: true });

  const changeSelection = (entry: FileEntry, action: "one" | "toggle" | "range", rangeStart?: string) => {
    if (!path) return;
    if (action === "one") return selectOne(path, entry.path);
    const current = selection?.directory === path ? selection : null;
    setActivePath(entry.path);
    if (action === "toggle") {
      const paths = current?.paths ?? [];
      setSelection({ directory: path, paths: pickedPaths.has(entry.path) ? paths.filter((p) => p !== entry.path) : [...paths, entry.path], anchor: entry.path });
    } else {
      const anchor = current?.anchor ?? rangeStart ?? entry.path;
      const a = entries.findIndex((item) => item.path === anchor);
      const b = entries.indexOf(entry);
      if (a < 0) return selectOne(path, entry.path);
      setSelection({ directory: path, paths: entries.slice(Math.min(a, b), Math.max(a, b) + 1).map((item) => item.path), anchor });
    }
  };

  const clickRow = (event: React.MouseEvent, entry: FileEntry) => {
    focusGrid();
    changeSelection(entry, event.metaKey || event.ctrlKey ? "toggle" : event.shiftKey ? "range" : "one");
  };

  const clearSelection = () => {
    setSelection(null);
    focusGrid();
  };

  const multiMenu = () => disconnected
    ? [{ kind: "label" as const, label: "Reconnect to change files" }]
    : selectionMenu(ctx, picked, () => setSelection(null));

  const go = (p: string) => active.current && !disconnected && void openDir(hostId, p);
  const refresh = () => active.current && path && void openDir(hostId, path, true);

  const activate = async (e: FileEntry) => {
    if (!active.current || disconnected) return;
    if (e.kind === "dir") return go(e.path);
    if (e.kind === "link") {
      // Try as a folder first; fall back to editing.
      try {
        await api.sftpList(hostId, e.path);
        return go(e.path);
      } catch {
        /* not a folder */
      }
    }
    return editInRookery(e, true);
  };

  /**
   * Double-click / Enter on a file: the Editor view (safe save, merge, history). Files it can't
   * edit (binary or non-UTF-8) open with this PC's program instead, as before.
   */
  const editInRookery = async (e: FileEntry, fallback = false) => {
    setNote(null);
    try {
      await openInEditor(hostId, e.path);
    } catch (x) {
      const msg = asCoreError(x).message;
      if (/larger than|too large/i.test(msg)) { setNote(msg); return; }
      if (fallback && /binary|UTF-8/i.test(msg)) return editLocally(e);
      setNote(`${msg} You can still use “Edit locally”.`);
    }
  };

  const editLocally = async (e: FileEntry) => {
    const workspace = useVault.getState().status;
    if (!workspace?.unlocked) return;
    setNote(null);
    if (local) { await openPath(e.path).catch((e: unknown) => setNote(asCoreError(e).message)); return; }
    try {
      const draft = useFiles.getState().edits[editKey(hostId, e.path)];
      if (draft?.local && draft.state !== "open" && draft.state !== "uploaded") {
        await openPath(draft.local);
        return;
      }
      const localPath = await api.editOpen(hostId, e.path);
      if (useVault.getState().status !== workspace) return;
      const files = useFiles.getState();
      const previous = files.edits[editKey(hostId, e.path)];
      if (previous?.local && previous.local !== localPath && previous.state !== "open" && previous.state !== "uploaded") {
        setNote("Review the existing local changes before opening another copy.");
        return;
      }
      if (!previous || (previous.local && previous.local !== localPath)) {
        files.setEdit({ hostId, remote: e.path, local: localPath, state: "open", message: null, at: Date.now() });
      } else if (!previous.local) {
        // A save event can arrive before the initial open response.
        files.setEdit({ ...previous, local: localPath });
      }
      setNote("Local saves stay on this computer. Use Review upload in Files to send changes to the server.");
      await openPath(localPath);
    } catch (x) {
      setNote(asCoreError(x).message);
    }
  };

  const download = async (e: FileEntry) => {
    const isCurrent = captureTransferTarget(hostId);
    const target = await saveDialog({ defaultPath: e.name, title: `Download ${e.name}` });
    if (!target || !isCurrent()) return;
    await api.sftpDownload(hostId, e.path, target).catch((x) => setNote(asCoreError(x).message));
  };

  const upload = async (directory = false) => {
    if (!path) return;
    const isCurrent = captureTransferTarget(hostId);
    const picked = await openDialog({ multiple: true, directory, title: directory ? `Upload folder to ${path}` : `Upload to ${path}` });
    const list = picked == null ? [] : Array.isArray(picked) ? picked : [picked];
    if (list.length && isCurrent()) await api.sftpUpload(hostId, list, path, isCurrent).catch((x) => setNote(asCoreError(x).message));
  };

  /** New file / folder from the toolbar or the list background: select it once created. */
  const create = async (kind: "file" | "folder") => {
    if (!path) return;
    const dir = path;
    const made = await createIn(ctx, dir, kind);
    if (made) selectOne(dir, made);
  };

  /** ⋮ and right-click on a row. */
  const itemsFor = (e: FileEntry): MenuItem[] =>
    disconnected ? [
      { kind: "label", label: "Reconnect for server actions" },
      { label: "Copy path", icon: <Copy size={13} />, onClick: () => void copyPath(e.path) },
    ] : entryMenu(ctx, e, {
      top: [
        ...(e.kind !== "dir" ? [{ label: "Edit in Rookery", icon: <FileCode2 size={13} />, onClick: () => void editInRookery(e) }] : []),
        ...(e.kind === "file" ? [{ label: local ? "Open with default app" : "Edit locally…", icon: <FileEdit size={13} />, onClick: () => void editLocally(e) }] : []),
        ...(!local && e.kind === "file" ? [{ label: "Download…", icon: <Download size={13} />, onClick: () => void download(e) }] : []),
      ],
      more: [{ label: "cd here in terminal", icon: <SquareTerminal size={13} />, onClick: () => cdInTerminal(e.kind === "dir" ? e.path : parentPath(e.path)) }],
    });

  const cdInTerminal = (p: string) => {
    if (local) { useTabs.getState().addTerminal(hostId, { cwd: p }); return; }
    if (/[\x00-\x1f\x7f]/.test(p)) {
      setNote("This path contains control characters and cannot be sent to a terminal.");
      return;
    }
    const views = useTabs.getState().views[hostId];
    const key = views?.activeTerminal ?? useTabs.getState().addTerminal(hostId);
    if (!key) return;
    useTabs.getState().setView(hostId, "terminal");
    terminalRegistry.runCommand(key, `cd -- ${shellQuote(p)}`);
    terminalRegistry.focus(key);
  };

  const enableFollow = async () => {
    const isCurrent = captureTransferTarget(hostId);
    const ok = await askConfirm({
      title: "Let Files follow your terminal?",
      body: `${host?.env_label === "prod" ? "This is a PRODUCTION server. " : ""}${host?.name} (${host?.address}:${host?.port}). Adds a few lines to ~/.bashrc and ~/.zshrc on this server so your prompt reports its folder. Rookery never polls for it. Takes effect in new terminals.`,
      preview: SHELL_INTEGRATION_PREVIEW,
      confirmLabel: "Add to shell config",
    });
    if (!ok || !isCurrent()) return;
    try {
      const n = await api.shellIntegrationInstall(hostId, true);
      setNote(`Added to ${n} shell config file${n === 1 ? "" : "s"}. Open a new terminal (+) and Files will follow your cd.`);
    } catch (x) {
      setNote(asCoreError(x).message);
    }
  };

  const gridKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.defaultPrevented) return;
    if (event.key === "Escape" && picked.length) {
      event.preventDefault();
      clearSelection();
      return;
    }
    if (!path || !entries.length) return;
    const current = entries[activeIndex];
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      const row = current && document.getElementById(rowId(activeIndex));
      if (!row) return;
      event.preventDefault();
      const { left, top, bottom } = event.currentTarget.getBoundingClientRect();
      const y = Math.max(top, Math.min(bottom, row.getBoundingClientRect().bottom));
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: left, clientY: y }));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      setSelection({ directory: path, paths: entries.map((entry) => entry.path), anchor: current?.path ?? entries[0].path });
      return;
    }
    if (event.key === "Enter" && current) {
      event.preventDefault();
      void activate(current);
      return;
    }
    if (event.key === " " && current) {
      event.preventDefault();
      changeSelection(current, event.shiftKey ? "range" : "toggle");
      return;
    }
    const next = {
      Home: 0,
      End: entries.length - 1,
      ArrowUp: Math.max(0, activeIndex - 1),
      ArrowDown: Math.min(entries.length - 1, activeIndex + 1),
    }[event.key];
    if (next == null || event.altKey) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) setActivePath(entries[next].path);
    else changeSelection(entries[next], event.shiftKey ? "range" : "one", current?.path);
    virtual.scrollToIndex(next);
  };

  const layout = columnLayout(widths);
  const folderUnavailable = disconnected || !path;
  const availableRecentFolders = (recentFolders ?? []).filter((folder) => folder !== path).slice(0, 15);

  const crumbs = useMemo(() => {
    if (!path) return [];
    return pathCrumbs(path).map(([name, path]) => ({ name, path }));
  }, [path]);

  const toolHeight = 24 + spacingExtra;

  return (
    <div ref={rootRef} aria-disabled={!visible && !disconnected} style={{ pointerEvents: visible || disconnected ? undefined : "none", "--file-tool-height": `${toolHeight}px` } as React.CSSProperties} className={clsx("relative flex h-full min-h-0 flex-col", panel ? "bg-panel" : "bg-bg")}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-2 py-1.5">
        {panel && <span className="px-1 text-[13px] font-semibold">Files</span>}
        <nav aria-label="Folder navigation" className="flex flex-wrap items-center gap-0.5">
          <Tool label="Up one folder" text="Up" onClick={() => path && go(parentPath(path))} disabled={folderUnavailable || path === "/"}>
            <ArrowUp size={14} />
          </Tool>
          <Tool label="Home folder" text="Home" onClick={() => st?.home && go(st.home)} disabled={disconnected || !st?.home}>
            <Home size={14} />
          </Tool>
          <Tool label="Recent folders" text="Recent" dropdown disabled={disconnected || !availableRecentFolders.length}
            onClick={menu.below(() => availableRecentFolders.map((folder) => ({ label: folder, icon: <Folder size={14} />, onClick: () => go(folder) })))}>
            <Clock size={14} />
          </Tool>
          <Tool label="Refresh" onClick={refresh} disabled={folderUnavailable}>
            <RefreshCw size={14} className={st?.loading ? "animate-spin" : ""} />
          </Tool>
        </nav>
        <div role="group" aria-label="Folder actions" className="flex flex-wrap items-center gap-0.5">
          <Tool label="New" dropdown disabled={folderUnavailable} onClick={menu.below(() => [
            { label: "New file", icon: <FilePlus size={14} />, onClick: () => void create("file") },
            { label: "New folder", icon: <FolderPlus size={14} />, onClick: () => void create("folder") },
          ])}>
            <Plus size={14} />
          </Tool>
          {!local && <Tool label="Upload" dropdown disabled={folderUnavailable} onClick={menu.below(() => [
            { label: "Upload files", icon: <Upload size={14} />, onClick: () => void upload() },
            { label: "Upload folder", icon: <FolderUp size={14} />, onClick: () => void upload(true) },
          ])}>
            <Upload size={14} />
          </Tool>}
          <Tool label={showHidden ? "Hide hidden files" : "Show hidden files"} text={showHidden ? "Hide hidden" : "Show hidden"}
            onClick={() => patch(hostId, { showHidden: !showHidden })}>
            {showHidden ? <EyeOff size={14} /> : <Eye size={14} />}
          </Tool>
        </div>
        {/* Keep the grid still between the first and second clicks of a double-click. */}
        <div className="@container flex h-[calc(var(--file-tool-height)+4px)] min-w-0 max-w-full basis-96 items-center">
          {picked.length === 0 ? (
            <span className="truncate px-1.5 text-xs text-muted">Select a file or folder for actions</span>
          ) : (
            <div role="group" aria-label={selected ? `Actions for ${selected.name}` : `Actions for ${picked.length} selected items`}
              className="flex min-w-0 items-center gap-0.5 rounded-md border border-accent-line bg-accent-bg/40 p-px">
              <span className="min-w-0 max-w-32 truncate px-1.5 text-xs font-medium" title={selected?.path}>{selected?.name ?? `${picked.length} selected`}</span>
              {!local && selected?.kind === "file" && (
                <Tool label={`Download ${selected.name}`} text="Download" collapseText disabled={disconnected} onClick={() => void download(selected)}>
                  <Download size={14} />
                </Tool>
              )}
              {selected && (
                <Tool label={selected.kind === "dir" ? `Open ${selected.name}` : `Edit ${selected.name}`}
                  text={selected.kind === "dir" ? "Open" : "Edit"} collapseText disabled={disconnected}
                  onClick={() => void (selected.kind === "dir" ? activate(selected) : editInRookery(selected))}>
                  {selected.kind === "dir" ? <Folder size={14} /> : <FileCode2 size={14} />}
                </Tool>
              )}
              <Tool label={selected ? `Actions for ${selected.name}` : `Actions for ${picked.length} selected items`} text={selected ? "More" : "Bulk actions"}
                collapseText dropdown onClick={menu.below(selected ? () => itemsFor(selected) : multiMenu)}>
                <MoreVertical size={14} />
              </Tool>
              <Tool label="Clear selection" text="Clear" collapseText onClick={clearSelection}>
                <X size={14} />
              </Tool>
            </div>
          )}
        </div>
        {!local && panel && (
          <label className="ml-auto flex items-center gap-1.5 text-xs text-muted" title="Follow the folder of this server's terminal">
            <input type="checkbox" checked={st?.follow ?? true} onChange={(e) => patch(hostId, { follow: e.target.checked })} className="accent-accent" />
            Follow terminal
          </label>
        )}
      </div>

      <nav aria-label="Folder path" className="flex items-center gap-0.5 overflow-x-auto border-b border-line px-3 py-1.5 font-mono text-xs whitespace-nowrap text-muted">
        {crumbs.map((c, i) => (
          <span key={c.path} className="flex items-center">
            {i > 1 && <span className="px-0.5">/</span>}
            <button onClick={() => go(c.path)} disabled={disconnected} aria-current={i === crumbs.length - 1 ? "location" : undefined} className={clsx("rounded px-1 hover:bg-panel2 hover:text-text", i === crumbs.length - 1 && "text-text")}>
              {c.name}
            </button>
          </span>
        ))}
        {!path && st?.loading && <span>{local ? "Opening local folder…" : "Opening SFTP…"}</span>}
        {path && (
          <button
            aria-label="Copy folder path"
            title={copied === path ? "Copied" : "Copy folder path"}
            onClick={() => void copyPath(path)}
            className={clsx(
              "ml-auto flex h-6 flex-none items-center gap-1.5 rounded-md px-2 font-sans text-[11px]",
              copied === path ? "text-ok" : "text-muted hover:bg-panel2 hover:text-text",
            )}
          >
            {copied === path ? <Check size={12} /> : <Copy size={12} />}
            {copied === path ? "Copied" : "Copy path"}
          </button>
        )}
      </nav>

      {disconnected && <p className="m-0 border-b border-line px-3 py-1.5 text-xs text-warn">Cached files · reconnect to refresh or make changes</p>}
      {!local && !disconnected && panel && st?.follow && st.terminalCwd === null && (
        <div className="flex items-center gap-2 border-b border-line bg-panel2 px-3 py-1.5 text-[11px] text-muted">
          <span className="flex-1">Files can follow your cd once shell integration is on.</span>
          <button onClick={() => void enableFollow()} className="text-accent">
            Turn on
          </button>
        </div>
      )}

      {/* list */}
      {st?.error && (!disconnected || !listing) ? (
        <div className="p-4 text-xs text-prod-fg">{st.error}</div>
      ) : (
        <div
          ref={scrollRef}
          role="grid"
          aria-label="Files"
          aria-describedby={`${gridId}-instructions`}
          aria-rowcount={entries.length + (panel ? 0 : 1)}
          aria-multiselectable="true"
          aria-activedescendant={virtualRows.some((item) => item.index === activeIndex) ? rowId(activeIndex) : undefined}
          tabIndex={0}
          onFocus={(event) => {
            if (event.target !== event.currentTarget || activeIndex >= 0) return;
            const firstVisible = virtualRows.find((item) => item.end > event.currentTarget.scrollTop + headerHeight) ?? virtualRows[0];
            if (firstVisible) setActivePath(entries[firstVisible.index].path);
          }}
          onKeyDown={gridKeyDown}
          className="group/grid min-h-0 flex-1 overflow-auto focus-visible:outline-offset-[-2px]"
          onContextMenu={path && !disconnected ? menu.open(() => folderMenu(ctx, path, { more: [{ label: "Refresh", icon: <RefreshCw size={13} />, onClick: refresh }] })) : undefined}
        >
          <span id={`${gridId}-instructions`} className="sr-only">Use arrow keys to move, Space to select, Enter to open, and Shift+F10 for actions.</span>
          {!panel && (
            <FileColumnHeader
              sort={sort}
              widths={widths}
              height={headerHeight}
              onSort={(key) => setSort((previous) => ({ key, direction: previous.key === key && previous.direction === "ascending" ? "descending" : "ascending" }))}
              onResize={(key, width) => setWidths((previous) => ({ ...previous, [key]: width }))}
            />
          )}
          <div role="presentation" style={{ height: virtual.getTotalSize(), position: "relative", minWidth: panel ? undefined : layout.minWidth }}>
            {virtualRows.map((item) => {
              const entry = entries[item.index];
              const focused = item.index === activeIndex;
              const rowMenuOpen = menu.isOpen && rowMenuPath.current === entry.path;
              return (
                <div
                  key={entry.path}
                  id={rowId(item.index)}
                  style={{
                    position: "absolute", top: 0, left: 0, width: "100%", height: rowHeight,
                    transform: `translateY(${item.start - headerHeight}px)`,
                    gridTemplateColumns: panel ? undefined : layout.gridTemplateColumns,
                  }}
                  role="row"
                  aria-rowindex={item.index + (panel ? 1 : 2)}
                  aria-selected={pickedPaths.has(entry.path)}
                  onClick={(event) => clickRow(event, entry)}
                  onMouseDown={(event) => { if (event.shiftKey) event.preventDefault(); }}
                  onDoubleClick={() => void activate(entry)}
                  onContextMenu={(event) => {
                    if (picked.length > 1 && pickedPaths.has(entry.path)) return menu.open(multiMenu)(event);
                    if (path) selectOne(path, entry.path);
                    menu.open(() => itemsFor(entry))(event);
                  }}
                  className={clsx(
                    "group/row items-center rounded-sm",
                    pickedPaths.has(entry.path) ? "bg-accent-bg hover:bg-accent-bg/80" : "hover:bg-panel2",
                    focused && "group-focus-visible/grid:inset-ring group-focus-visible/grid:inset-ring-accent",
                    panel ? "flex px-2" : "grid",
                  )}
                >
                  <span role="gridcell" className={clsx("flex min-w-0 flex-1 items-center gap-2", !panel && "px-2")}>
                    <EntryIcon entry={entry} />
                    <span className="truncate" title={entry.name}>{entry.name}</span>
                  </span>
                  <span role="gridcell" className={clsx("truncate text-right text-xs text-muted tabular-nums", panel ? "w-16 flex-none group-hover/row:hidden" : "px-2", panel && focused && "group-focus-within/grid:hidden", panel && rowMenuOpen && "hidden")}>
                    {entry.kind === "dir" ? "" : bytes(entry.size)}
                  </span>
                  {!panel && <span role="gridcell" className="truncate px-2 text-right text-xs text-muted tabular-nums">{fmtDate(entry.mtime)}</span>}
                  {!panel && <span role="gridcell" className="truncate px-2 font-mono text-[11px] text-muted">{fmtMode(entry.mode)}</span>}
                  <span role="gridcell" className={clsx(
                    "flex justify-end gap-0.5",
                    panel ? "flex-none group-hover/row:flex group-focus-within/row:flex" : "px-2 group-hover/row:visible group-focus-within/row:visible",
                    !rowMenuOpen && (panel ? "hidden" : "invisible"),
                    focused && (panel ? "group-focus-within/grid:flex" : "group-focus-within/grid:visible"),
                  )}>
                    {!disconnected && (entry.kind === "dir" ? (
                      <RowBtn label="cd here in terminal" onClick={() => cdInTerminal(entry.path)}>
                        <SquareTerminal size={14} />
                      </RowBtn>
                    ) : (
                      <>
                        <RowBtn label="Edit in Rookery" onClick={() => void editInRookery(entry)}>
                          <FileCode2 size={14} />
                        </RowBtn>
                        <RowBtn label={local ? "Open with default app" : "Edit locally (review before upload)"} onClick={() => void editLocally(entry)}>
                          <FileEdit size={14} />
                        </RowBtn>
                        {!local && <RowBtn label="Download" onClick={() => void download(entry)}>
                          <Download size={14} />
                        </RowBtn>}
                      </>
                    ))}
                    <RowBtn label={copied === entry.path ? "Copied" : "Copy path"} onClick={() => void copyPath(entry.path)}>
                      {copied === entry.path ? <Check size={14} className="text-ok" /> : <Copy size={14} />}
                    </RowBtn>
                    <RowBtn label={`Actions for ${entry.name}`} expanded={rowMenuOpen} onClick={(event) => {
                      rowMenuPath.current = entry.path;
                      menu.below(() => itemsFor(entry))(event);
                    }}>
                      <MoreVertical size={14} />
                    </RowBtn>
                  </span>
                </div>
              );
            })}
          </div>
          {listing && entries.length === 0 && <div className="px-3 py-4 text-xs text-muted">Empty folder</div>}
          {!listing && st?.loading && (
            <div className="flex items-center gap-2 px-3 py-4 text-xs text-muted">
              <Loader2 size={13} className="animate-spin" /> Loading…
            </div>
          )}
        </div>
      )}

      {listing && (
        <div className="shrink-0 border-t border-line px-3 py-1 text-xs text-muted">
          {entries.length} {entries.length === 1 ? "item" : "items"}
        </div>
      )}

      {note && (
        <div className="flex items-start gap-2 border-t border-line px-3 py-2 text-xs text-muted">
          <span className="flex-1">{note}</span>
          <button onClick={() => setNote(null)} className="text-accent">
            OK
          </button>
        </div>
      )}
      {!local && <ArchiveJobs hostId={hostId} />}
      {!local && <TransfersStrip hostId={hostId} disconnected={disconnected} />}
      {menu.node}
      {dropping && (
        <div className="pointer-events-none absolute inset-1 grid place-items-center rounded-lg border-2 border-dashed border-accent bg-bg/85 text-accent">
          Drop to upload into {path}
        </div>
      )}
    </div>
  );
}

function EntryIcon({ entry }: { entry: FileEntry }) {
  const name = entry.name.toLowerCase();
  const Icon = entry.kind === "dir" ? Folder
    : entry.kind === "link" ? Link2
    : /\.(?:zip|gz|tar|bz2|xz|7z|rar)$/.test(name) ? FileArchive
    : /\.(?:png|jpe?g|gif|svg|webp|ico|avif)$/.test(name) ? FileImage
    : /\.(?:js|jsx|ts|tsx|json|ya?ml|toml|py|rs|go|sh|sql|html|css|php|conf|env)$/.test(name) ? FileCode2
    : /\.(?:txt|md|log|csv|pdf)$/.test(name) ? FileText
    : FileIcon;
  return <Icon size={14} aria-hidden="true" className={clsx("flex-none", entry.kind === "dir" ? "fill-accent-bg text-accent" : "text-muted")} />;
}

function Tool({ label, text = label, collapseText, dropdown, onClick, disabled, children }: {
  label: string;
  text?: string;
  collapseText?: boolean;
  dropdown?: boolean;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup={dropdown ? "menu" : undefined}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="flex h-[var(--file-tool-height)] shrink-0 items-center gap-1 rounded px-1.5 text-xs whitespace-nowrap text-muted enabled:hover:bg-panel2 enabled:hover:text-text"
    >
      {children}
      {collapseText ? <span className="hidden @[23.5rem]:inline">{text}</span> : text}
      {dropdown && <ChevronDown size={12} aria-hidden="true" />}
    </button>
  );
}

function RowBtn({ label, expanded, onClick, children }: { label: string; expanded?: boolean; onClick: (e: React.MouseEvent<HTMLButtonElement>) => void; children: React.ReactNode }) {
  return (
    <button
      aria-label={label}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      aria-expanded={expanded}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick(e);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className="grid h-6 w-6 place-items-center rounded text-muted hover:bg-line hover:text-text"
    >
      {children}
    </button>
  );
}
