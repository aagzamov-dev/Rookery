import { COMPUTER_ID } from "../local/target";
// Server tab → Editor (docs/08): folders on the left, files in tabs on the right, safe saving.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { EditorView } from "@codemirror/view";
import { closeSearchPanel, openSearchPanel } from "@codemirror/search";
import { diagnosticCount } from "@codemirror/lint";
import { useVault } from "../../stores/vault";
import type { EditorState } from "@codemirror/state";
import {
  AlertTriangle,
  Copy,
  Eye,
  EyeOff,
  File as FileIcon,
  FilePlus2,
  FolderOpen,
  GitCommitHorizontal,
  History,
  Info,
  Loader2,
  MoreVertical,
  Pencil,
  Pilcrow,
  Pin,
  PinOff,
  Save,
  Search,
  Sparkles,
  WrapText,
  X,
} from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import { copyText } from "../../ipc/clipboard";
import type { SaveMode } from "../../ipc/bindings/SaveMode";
import { askChoice, askConfirm, askText } from "../../stores/dialogs";
import { useEditor, type EditorDoc } from "../../stores/editor";
import { parentPath, useFiles } from "../../stores/files";
import { useTabs } from "../../stores/tabs";
import type { FileEntry } from "../../ipc/bindings/FileEntry";
import { useContextMenu, type MenuItem } from "../../ui/ContextMenu";
import { renameEntry } from "../files/fileActions";
import { showFileHistory } from "../git/history";
import { useHosts } from "../../stores/hosts";
import { useKeys } from "../../stores/keys";
import { QuickOpen } from "./QuickOpen";
import { isMac } from "../../keys/chord";
import { applyPrefs, checkServer, close, hooks, isCurrentRevision, mounted, openFileOrSudo, pendingReveal, rebase, reload, replaceText, revealLine, revisionOf, saveRaw, stateOf, type EditorRevision } from "./actions";
import { states } from "./docs";
import { HistoryDialog, MergeDialog, ReviewDialog, when, type MergeInput } from "./Dialogs";
import { formatText } from "./format";
import { canFormat, LANG_LABEL } from "./lang";
import { FileTree } from "./FileTree";

type Note = { kind: "ok" | "error" | "info"; text: string } | null;
type MergeRequest = MergeInput & { revision: EditorRevision };

interface Pos {
  line: number;
  col: number;
  sel: number;
  problems: number;
}

const posOf = (s: EditorState): Pos => {
  const head = s.selection.main.head;
  const line = s.doc.lineAt(head);
  const sel = s.selection.ranges.reduce((n, r) => n + (r.to - r.from), 0);
  return { line: line.number, col: head - line.from + 1, sel, problems: diagnosticCount(s) };
};

const METHOD: Record<string, string> = {
  atomic: "replaced in one step",
  in_place: "written in place (owner and permissions kept)",
  sudo: "written with sudo",
  unchanged: "it already had this text",
};

const SAVE_WHILE_OFFLINE = "Reconnect to save to the server. Your draft is still open.";

export function EditorWorkspace({ hostId, visible, disconnected = false }: { hostId: string; visible: boolean; disconnected?: boolean }) {
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const he = useEditor((s) => s.byHost[hostId]);
  const prefs = useEditor((s) => s.prefs);
  const pins = useEditor((s) => s.pins[hostId]);
  const fontFamily = useKeys((s) => s.terminal.fontFamily);
  const fontSize = useKeys((s) => s.terminal.fontSize);
  const docs = he?.docs ?? [];
  const active = he?.active ?? null;
  const doc = docs.find((d) => d.key === active) ?? null;
  const isProd = host?.env_label === "prod";
  const location = hostId === COMPUTER_ID ? "this computer" : "the server";
  const unlocked = useVault((s) => !!s.status?.unlocked);

  const [note, setNote] = useState<Note>(null);
  const [pos, setPos] = useState<Pos | null>(null);
  const [savingKeys, setSavingKeys] = useState<ReadonlySet<string>>(new Set());
  const [merge, setMerge] = useState<MergeRequest | null>(null);
  const [review, setReview] = useState<{ key: string; revision: EditorRevision; mode: SaveMode } | null>(null);
  const [history, setHistory] = useState(false);
  const [quick, setQuick] = useState(false);
  const tabMenu = useContextMenu();
  const editorId = useId();
  const closeTabMenu = tabMenu.close;
  useEffect(() => {
    if (!visible || disconnected) closeTabMenu();
  }, [closeTabMenu, disconnected, visible]);
  const treeRoot = useEditor((s) => s.roots[hostId] ?? null);
  const editorEl = useRef<HTMLDivElement>(null);
  const writesInFlight = useRef(new Set<string>());

  useEffect(() => {
    void useEditor.getState().load();
  }, []);

  // One CodeMirror view; each tab's state is swapped in and out (docs.ts keeps them).
  useEffect(() => {
    const view = new EditorView({ parent: editorEl.current! });
    mounted.set(hostId, { view, key: null });
    return () => {
      const m = mounted.get(hostId);
      // Keep the state only for a tab that is still open (closing the server tab forgets them all).
      if (m?.key && useEditor.getState().byHost[hostId]?.docs.some((d) => d.key === m.key)) states.set(m.key, m.view.state);
      view.destroy();
      mounted.delete(hostId);
    };
  }, [hostId]);

  useEffect(() => {
    const view = mounted.get(hostId)?.view;
    if (view && ((!visible && !disconnected) || !unlocked)) closeSearchPanel(view);
  }, [hostId, visible, disconnected, unlocked]);

  useEffect(() => {
    const m = mounted.get(hostId);
    if (!m) return;
    const switched = m.key !== active;
    if (switched) {
      if (m.key && states.has(m.key)) states.set(m.key, m.view.state);
      const next = active ? states.get(active) : undefined;
      if (active && next) {
        m.view.setState(next);
        m.key = active;
        setPos(posOf(next));
      } else {
        m.key = null;
        setPos(null);
      }
    }
    if (!visible || !active || m.key !== active) return;
    const line = pendingReveal.get(active);
    if (line !== undefined) {
      pendingReveal.delete(active);
      revealLine(active, line);
    }
    if (switched || line !== undefined) {
      const frame = requestAnimationFrame(() => m.view.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [active, hostId, docs.length, visible]);

  // ------------------------------------------------------------ server changes (never polled)
  const lastCheck = useRef(0);
  const requestsActive = useRef(visible);
  requestsActive.current = visible;
  const check = useCallback(
    (keys?: string[]) => {
      if (!keys && Date.now() - lastCheck.current < 1500) return;
      if (!keys) lastCheck.current = Date.now();
      void checkServer(hostId, keys, () => requestsActive.current);
    },
    [hostId],
  );
  useEffect(() => {
    if (!visible) return;
    check();
    const onFocus = () => check();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [visible, check]);
  useEffect(() => {
    if (visible && active) check([active]);
  }, [active, visible, check]);

  const flash = (n: Note, ms = 4000) => {
    setNote(n);
    if (n && n.kind !== "error") setTimeout(() => setNote((cur) => (cur === n ? null : cur)), ms);
  };

  // ------------------------------------------------------------ open
  const open = useCallback(
    async (path: string) => {
      if (disconnected) {
        setNote({ kind: "error", text: "Reconnect to open files from the server." });
        return;
      }
      try {
        await openFileOrSudo(hostId, path);
        setNote(null);
      } catch (e) {
        setNote({ kind: "error", text: asCoreError(e).message });
      }
    },
    [hostId, disconnected],
  );

  const openPath = async () => {
    if (disconnected) {
      setNote({ kind: "error", text: "Reconnect to open files from the server." });
      return;
    }
    const dir = doc ? parentPath(doc.path) : "~";
    const p = await askText({ title: "Open file", label: hostId === COMPUTER_ID ? "Path on this computer (absolute, or ~/…)" : "Path on the server (absolute, or ~/…)", value: dir.endsWith("/") ? dir : `${dir}/`, confirmLabel: "Open" });
    if (p) await open(p);
  };

  // ------------------------------------------------------------ save
  const getDoc = (key: string) => useEditor.getState().byHost[hostId]?.docs.find((d) => d.key === key);

  const canApplyRevision = (key: string, revision: EditorRevision) => {
    if (isCurrentRevision(key, revision)) return true;
    flash({ kind: "info", text: "The draft changed. Review your current edits and try again." });
    return false;
  };

  const canApplyMerge = (request: MergeRequest) => {
    if (canApplyRevision(request.key, request.revision)) return true;
    setMerge((current) => current === request ? null : current);
    return false;
  };

  const save = async (key: string, asked: SaveMode = "normal", reviewed = false, expected?: EditorDoc["base"]): Promise<boolean> => {
    const d = getDoc(key);
    const revision = revisionOf(key);
    if (!d || !revision || d.readOnly || writesInFlight.current.has(key)) return false;
    // Opened with sudo: it can only be written with sudo.
    const mode: SaveMode = d.sudo && asked === "normal" ? "sudo" : asked;
    const text = revision.text.toString();
    if (asked === "normal" && text === d.baseText) {
      flash({ kind: "info", text: "No changes to save." }, 2000);
      return true;
    }
    if (disconnected) {
      flash({ kind: "error", text: SAVE_WHILE_OFFLINE });
      return false;
    }
    if (isProd && !reviewed) {
      setReview({ key, revision, mode });
      return false;
    }
    writesInFlight.current.add(key);
    setSavingKeys(new Set(writesInFlight.current));
    let out;
    try {
      out = await saveRaw(key, text, mode, reviewed, expected);
    } catch (e) {
      setNote({ kind: "error", text: `Not saved: ${asCoreError(e).message}` });
      return false;
    } finally {
      writesInFlight.current.delete(key);
      setSavingKeys(new Set(writesInFlight.current));
    }
    if (out.kind === "saved") {
      const newerDraft = revisionOf(key)?.instance === revision.instance && getDoc(key)?.dirty;
      flash({ kind: "ok", text: newerDraft ? `Saved ${d.name}. Newer edits are still unsaved.` : `Saved ${d.name}: ${METHOD[out.method] ?? out.method}.` });
      return true;
    }
    if (!canApplyRevision(key, revision)) return false;
    if (out.kind === "conflict") {
      if (out.deleted) {
        const c = await askChoice({
          title: `The file was deleted on ${location}`,
          body: `${d.realPath} no longer exists. Nothing was written.\n\nCreate it again with your text?`,
          choices: [{ id: "create", label: "Create it again", variant: "primary" }],
        });
        return c === "create" && canApplyRevision(key, revision) ? save(key, "overwrite", true, out.theirs_version) : false;
      }
      setMerge({ key, revision, mine: text, theirs: out.theirs, theirsVersion: out.theirs_version });
      return false;
    }
    const ok = await askConfirm({
      title: "Save with sudo?",
      body: `${out.message}\n\nRookery can write it with sudo, using the sudo password saved for this server's login (it is never shown). The file keeps its owner and permissions.`,
      confirmLabel: "Save with sudo",
      danger: isProd,
    });
    return ok && canApplyRevision(key, revision) ? save(key, "sudo", true, expected) : false;
  };

  const format = async (key: string) => {
    const d = getDoc(key);
    const revision = revisionOf(key);
    if (!d || !revision || d.readOnly) return;
    if (!canFormat(d.lang)) return flash({ kind: "info", text: `No formatter for ${LANG_LABEL[d.lang]} files.` });
    try {
      const formatted = await formatText(d.lang, revision.text.toString());
      if (!canApplyRevision(key, revision) || getDoc(key)?.lang !== d.lang) return;
      replaceText(key, formatted);
      flash({ kind: "ok", text: "Formatted. Not saved yet." }, 2500);
    } catch (e) {
      // Prettier puts a code frame after the first line.
      setNote({ kind: "error", text: `Could not format: ${String((e as Error)?.message ?? e).split("\n")[0]}` });
    }
  };

  const latest = useRef({ save, format });
  latest.current = { save, format };
  useEffect(() => {
    hooks.set(hostId, {
      save: (k) => void latest.current.save(k),
      format: (k) => void latest.current.format(k),
      update: (k, u) => {
        if (mounted.get(hostId)?.key === k && (u.docChanged || u.selectionSet || u.transactions.length)) setPos(posOf(u.state));
      },
    });
    return () => {
      hooks.delete(hostId);
    };
  }, [hostId]);

  // ------------------------------------------------------------ tabs
  const closeDoc = async (key: string) => {
    const d = getDoc(key);
    const before = revisionOf(key);
    if (!d || !before) return;
    if (d.dirty || before.text.toString() !== d.baseText) {
      const c = await askChoice({
        title: `Save changes to ${d.name}?`,
        body: "Your changes are lost if you don't save them.",
        choices: [
          { id: "discard", label: "Don't save", variant: "danger" },
          { id: "save", label: "Save", variant: "primary" },
        ],
      });
      if (!c) return;
      if (!isCurrentRevision(key, before)) {
        flash({ kind: "info", text: "The editor changed while you were deciding. Review it before closing." });
        return;
      }
      if (c === "save") {
        if (!(await save(key))) return;
        const current = getDoc(key);
        const after = revisionOf(key);
        if (!current || after?.instance !== before.instance) return;
        if (after.text.toString() !== current.baseText) {
          flash({ kind: "info", text: "Your newer edits are still open. Save again before closing." });
          return;
        }
      }
    }
    close(key);
  };

  const compare = async (d: EditorDoc) => {
    const revision = revisionOf(d.key);
    if (disconnected || !revision) return;
    try {
      const f = d.sudo ? await api.editorOpenSudo(hostId, d.realPath) : await api.editorOpen(hostId, d.realPath);
      if (!canApplyRevision(d.key, revision)) return;
      setMerge({ key: d.key, revision, mine: revision.text.toString(), theirs: f.content, theirsVersion: f.version, compare: true });
    } catch (e) {
      setNote({ kind: "error", text: asCoreError(e).message });
    }
  };

  const reloadRevision = async (key: string, before: EditorRevision) => {
    try {
      if (!(await reload(key, before))) flash({ kind: "info", text: "The editor changed while reloading. Your current text was kept." });
    } catch (e) {
      setNote({ kind: "error", text: asCoreError(e).message });
    }
  };

  const dropMine = async (d: EditorDoc) => {
    if (disconnected) return;
    const before = revisionOf(d.key);
    if (!before) return;
    if (d.dirty || before.text.toString() !== d.baseText) {
      const ok = await askConfirm({ title: `Reload ${d.name} from ${location}?`, body: "Your unsaved changes in this tab are lost.", confirmLabel: "Reload", danger: true });
      if (!ok) return;
    }
    await reloadRevision(d.key, before);
  };

  /** Quick open: ⌘P on macOS (Ctrl+P moves the cursor up there), Ctrl+P elsewhere; before the editor sees it. */
  const onKeyCapture = (e: ReactKeyboardEvent) => {
    if (disconnected || merge || review || history || quick) return;
    const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      e.stopPropagation();
      setQuick(true);
    }
  };

  const onKey = (e: ReactKeyboardEvent) => {
    // The merge / review / history dialogs have their own buttons: no shortcut saves behind them.
    if (e.defaultPrevented || merge || review || history || quick) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "o") {
      e.preventDefault();
      void openPath();
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s" && active) {
      e.preventDefault();
      void save(active);
    }
  };

  const setPref = (p: Partial<typeof prefs>) => {
    useEditor.getState().setPrefs(p);
    applyPrefs();
  };

  const view = () => mounted.get(hostId)?.view ?? null;
  const pinned = !!doc && (pins ?? []).includes(doc.path);
  const saving = !!doc && savingKeys.has(doc.key);

  const onTabKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = [...(event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
    const current = tabs.indexOf(event.currentTarget);
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
    event.preventDefault();
    tabs[next]?.focus();
  };

  /** Close several tabs one by one (each unsaved one asks first; Cancel stops). */
  const closeMany = async (keys: string[]) => {
    for (const k of keys) {
      const before = getDoc(k);
      await closeDoc(k);
      if (before?.dirty && getDoc(k)) return; // kept open: stop here
    }
  };
  const tabItems = (d: EditorDoc): MenuItem[] => {
    const all = (useEditor.getState().byHost[hostId]?.docs ?? []).map((x) => x.key);
    const ctx = { hostId, note: (text: string) => setNote({ kind: "error", text }) };
    const entry: FileEntry = { name: d.name, path: d.path, kind: "file", size: d.base.size, mtime: d.base.mtime, mode: null };
    return [
      { label: "Close", icon: <X size={13} />, onClick: () => void closeDoc(d.key) },
      { label: "Close others", onClick: () => void closeMany(all.filter((k) => k !== d.key)), disabled: all.length < 2 },
      { label: "Close saved tabs", onClick: () => void closeMany((useEditor.getState().byHost[hostId]?.docs ?? []).filter((x) => !x.dirty).map((x) => x.key)) },
      { label: "Close all", onClick: () => void closeMany(all) },
      { kind: "separator" },
      { label: "Rename…", icon: <Pencil size={13} />, onClick: () => void renameEntry(ctx, entry), disabled: d.dirty || disconnected },
      { label: "Copy path", icon: <Copy size={13} />, onClick: () => void copyText(d.path).catch(() => {}) },
      {
        label: "Show in Files",
        icon: <FolderOpen size={13} />,
        disabled: disconnected,
        onClick: () => {
          void useFiles.getState().open(hostId, parentPath(d.path));
          useTabs.getState().setView(hostId, "files");
        },
      },
      { kind: "separator" },
      { label: "Git history", icon: <GitCommitHorizontal size={13} />, disabled: disconnected, onClick: () => void showFileHistory(hostId, d.realPath, "history").catch((e) => ctx.note(asCoreError(e).message)) },
      { label: "Git blame", icon: <GitCommitHorizontal size={13} />, disabled: disconnected, onClick: () => void showFileHistory(hostId, d.realPath, "blame").catch((e) => ctx.note(asCoreError(e).message)) },
    ];
  };

  return (
    <div className="relative isolate flex h-full min-h-0 overflow-hidden bg-bg" onKeyDown={onKey} onKeyDownCapture={onKeyCapture}>
      <FileTree hostId={hostId} visible={visible} disconnected={disconnected} activePath={doc?.path ?? null} onOpen={(p) => void open(p)} onOpenPath={() => void openPath()} onQuickOpen={() => setQuick(true)} />

      <div className="flex min-w-0 flex-1 flex-col" style={{ ["--ed-font" as string]: fontFamily, ["--ed-size" as string]: `${fontSize}px` }}>
        {/* tabs */}
        <div role="tablist" aria-label="Open files" className="flex h-9 flex-none items-stretch overflow-x-auto border-b border-line bg-term">
          {docs.map((d, index) => (
            <div
              key={d.key}
              role="presentation"
              title={d.realPath !== d.path ? `${d.path} → ${d.realPath}` : d.path}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  void closeDoc(d.key);
                }
              }}
              onContextMenu={tabMenu.open(() => tabItems(d))}
              className={clsx(
                "group/t flex max-w-[220px] flex-none items-center gap-1 border-r border-b-2 border-r-line pr-1 pl-2 text-[13px]",
                d.key === active ? "border-b-accent bg-panel text-text" : "border-b-transparent text-muted hover:text-text",
              )}
            >
              <button
                id={`${editorId}-tab-${index}`}
                role="tab"
                aria-selected={d.key === active}
                aria-controls={editorId}
                aria-label={`${d.name}${d.dirty ? ", unsaved changes" : ""}${d.changed ? `, changed on ${location}` : ""}`}
                tabIndex={d.key === active ? 0 : -1}
                className="flex min-w-0 items-center gap-1.5 rounded px-1 py-1 text-left"
                onClick={() => useEditor.getState().activate(hostId, d.key)}
                onKeyDown={onTabKey}
              >
                <span className="truncate">{d.name}</span>
                {d.dirty && <span className="h-1.5 w-1.5 flex-none rounded-full bg-current" aria-hidden />}
                {d.changed && <AlertTriangle size={11} className="flex-none text-warn" aria-hidden />}
              </button>
              <button aria-label={`Actions for ${d.name}`} aria-haspopup="menu" title="File tab actions" onClick={tabMenu.below(() => tabItems(d))} className="grid h-6 w-5 flex-none place-items-center rounded text-muted opacity-0 group-focus-within/t:opacity-100 group-hover/t:opacity-100 hover:bg-panel2 hover:text-text">
                <MoreVertical size={12} />
              </button>
              <button
                aria-label={d.dirty ? `Close ${d.name} (unsaved changes)` : `Close ${d.name}`}
                onClick={() => void closeDoc(d.key)}
                className={clsx("grid h-6 w-5 flex-none place-items-center rounded hover:bg-panel2", d.key !== active && "opacity-0 group-focus-within/t:opacity-100 group-hover/t:opacity-100")}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>

        {/* toolbar */}
        {doc && (
          <div role="group" aria-label="File actions" className="flex flex-none flex-wrap items-center gap-1 border-b border-line bg-panel px-2 py-1 text-xs">
            <div className="flex min-w-0 flex-[1_1_180px] items-center gap-2">
              <button
                aria-label={`Copy file path ${doc.realPath}`}
                onClick={() => void copyText(doc.realPath).then(
                  () => flash({ kind: "info", text: "Path copied." }, 1500),
                  (e) => setNote({ kind: "error", text: `Could not copy path: ${asCoreError(e).message}` }),
                )}
                title={`Copy ${doc.realPath}`}
                className="flex h-7 min-w-0 items-center gap-1.5 rounded px-1.5 font-mono text-[11px] text-text hover:bg-panel2"
              >
                <span className="truncate">{doc.realPath}</span>
                <Copy size={12} className="flex-none text-muted" aria-hidden />
              </button>
              <span role="status" className={clsx("flex-none whitespace-nowrap", doc.dirty ? "text-warn" : "text-muted")}>
                {saving ? "Saving…" : doc.dirty ? "Unsaved changes" : doc.readOnly ? "Read-only" : "Saved"}
              </span>
            </div>
            <Tool label={pinned ? "Unpin" : "Pin"} title={pinned ? "Unpin from the file tree" : "Pin in the file tree"} onClick={() => useEditor.getState().togglePin(hostId, doc.path)}>
              {pinned ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />}
            </Tool>
            <Tool label="Find / replace" title="Find / replace (Ctrl+F)" onClick={() => { const current = view(); if (current) openSearchPanel(current); }}>
              <Search size={13} aria-hidden />
            </Tool>
            <Tool label="Word wrap" pressed={prefs.wrap} onClick={() => setPref({ wrap: !prefs.wrap })}>
              <WrapText size={13} aria-hidden />
            </Tool>
            <Tool label="Show spaces" pressed={prefs.whitespace} onClick={() => setPref({ whitespace: !prefs.whitespace })}>
              <Pilcrow size={13} aria-hidden />
            </Tool>
            {doc.lang === "env" && (
              <Tool label="Hide values except on the active line" pressed={prefs.hideEnvValues} onClick={() => setPref({ hideEnvValues: !prefs.hideEnvValues })}>
                {prefs.hideEnvValues ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
              </Tool>
            )}
            <Tool label="History" title="History: versions backed up before each save" onClick={() => setHistory(true)}>
              <History size={13} aria-hidden />
            </Tool>
            {canFormat(doc.lang) && !doc.readOnly && (
              <button type="button" title="Format (Shift+Alt+F)" onClick={() => void format(doc.key)} className="flex h-7 flex-none items-center gap-1.5 rounded-md px-2 text-muted hover:bg-panel2 hover:text-text">
                <Sparkles size={13} aria-hidden /> Format
              </button>
            )}
            <button
              onClick={() => void save(doc.key)}
              disabled={disconnected || doc.readOnly || saving}
              title={disconnected ? "Reconnect to save to the server" : "Save (Ctrl+S)"}
              className={clsx(
                "flex h-7 flex-none items-center gap-1.5 rounded-md px-3 font-medium disabled:opacity-50",
                doc.dirty ? (isProd ? "bg-prod-bg text-prod-fg" : "bg-accent text-bg") : "border border-line text-text hover:bg-panel2",
              )}
            >
              {saving ? <Loader2 size={13} className="animate-spin motion-reduce:animate-none" /> : <Save size={13} />}
              {isProd ? "Save to PROD" : "Save"}
            </button>
          </div>
        )}

        {/* banners */}
        {disconnected && <p className="m-0 border-b border-line px-3 py-1.5 text-xs text-warn">Reconnect to load or save files. You can keep editing your open drafts.</p>}
        {doc && !disconnected && <Banners doc={doc} onCompare={() => void compare(doc)} onReload={() => void dropMine(doc)} />}
        {note && (
          <div role={note.kind === "error" ? "alert" : "status"}
            className={clsx(
              "flex flex-none items-start gap-2 border-b px-3 py-1.5 text-[13px]",
              note.kind === "error" ? "border-bad/30 bg-bad/10 text-bad" : note.kind === "ok" ? "border-ok/30 bg-ok/10 text-ok" : "border-line bg-panel text-muted",
            )}
          >
            <span className="min-w-0 flex-1 whitespace-pre-wrap">{note.text}</span>
            <button aria-label="Dismiss" onClick={() => setNote(null)} className="text-muted hover:text-text">
              <X size={13} />
            </button>
          </div>
        )}

        {/* editor */}
        <div id={editorId} role={doc ? "tabpanel" : undefined} aria-labelledby={doc ? `${editorId}-tab-${docs.indexOf(doc)}` : undefined} className="relative min-h-0 flex-1">
          <div ref={editorEl} className="absolute inset-0" style={{ display: doc ? "block" : "none" }} />
          {!doc && !disconnected && <Empty onOpenPath={() => void openPath()} />}
        </div>

        {/* status */}
        {doc && pos && (
          <div className="flex h-6 flex-none items-center gap-3 border-t border-line bg-panel px-3 text-[11px] text-muted">
            <span>
              Ln {pos.line}, Col {pos.col}
              {pos.sel > 0 && ` (${pos.sel} selected)`}
            </span>
            {pos.problems > 0 && (
              <span className="flex items-center gap-1 text-warn">
                <AlertTriangle size={11} /> {pos.problems} {pos.problems === 1 ? "problem" : "problems"}
              </span>
            )}
            <span className="flex-1" />
            <span>{LANG_LABEL[doc.lang]}</span>
            <span title={doc.mixedEol ? "The file had mixed line endings" : "Line endings are kept as they were"}>{doc.eol === "crlf" ? "CRLF" : "LF"}</span>
            <span>UTF-8{doc.bom ? " BOM" : ""}</span>
            <span className="font-mono" title={doc.owned ? "Your file: saved in one step (temp file + rename)" : "Not your file: written in place, owner kept"}>
              {doc.mode} {doc.owned ? "· yours" : "· shared"}{doc.sudo ? " · sudo" : ""}
            </span>
          </div>
        )}
      </div>

      {merge && !disconnected && doc && getDoc(merge.key) && (
        <MergeDialog
          doc={getDoc(merge.key)!}
          input={merge}
          onCancel={() => setMerge(null)}
          onSave={(text) => {
            if (!canApplyMerge(merge)) return;
            const key = merge.key;
            rebase(key, merge.theirsVersion, merge.theirs);
            replaceText(key, text);
            setMerge(null);
            void save(key, "normal", true);
          }}
          onTakeTheirs={async () => {
            if (!canApplyMerge(merge)) return;
            const ok = await askConfirm({ title: "Use the stored version?", body: `Your changes in this tab are replaced by the file as it is on ${location} now.`, confirmLabel: "Use theirs", danger: true });
            if (!ok || !canApplyMerge(merge)) return;
            setMerge(null);
            await reloadRevision(merge.key, merge.revision);
          }}
          onOverwrite={async () => {
            if (!canApplyMerge(merge)) return;
            const ok = await askConfirm({
              title: "Overwrite the stored version with yours?",
              body: `Their changes are lost on ${location}. Their version is kept in History on this PC.`,
              confirmLabel: "Overwrite",
              danger: true,
            });
            if (!ok || !canApplyMerge(merge)) return;
            const key = merge.key;
            setMerge(null);
            void save(key, "overwrite", true, merge.theirsVersion);
          }}
        />
      )}
      {review && !disconnected && getDoc(review.key) && (
        <ReviewDialog
          doc={getDoc(review.key)!}
          text={review.revision.text.toString()}
          hostName={hostId === COMPUTER_ID ? "This computer" : host?.name ?? "server"}
          onCancel={() => setReview(null)}
          onSave={() => {
            const r = review;
            setReview(null);
            if (canApplyRevision(r.key, r.revision)) void save(r.key, r.mode, true);
          }}
        />
      )}
      {tabMenu.node}
      {quick && visible && <QuickOpen hostId={hostId} folder={treeRoot} onOpen={(p) => void open(p)} onClose={() => setQuick(false)} />}
      {history && doc && (
        <HistoryDialog
          doc={doc}
          current={stateOf(doc.key)?.doc.toString() ?? ""}
          onClose={() => setHistory(false)}
          onRestore={(text) => {
            replaceText(doc.key, text);
            setHistory(false);
            flash({ kind: "info", text: `Restored into the editor (undo with Ctrl+Z). Save to write it to ${location}.` }, 6000);
          }}
        />
      )}
    </div>
  );
}

function Tool({ label, title = label, pressed, onClick, children }: { label: string; title?: string; pressed?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} aria-pressed={pressed} title={title} onClick={onClick}
      className={clsx("grid size-7 flex-none place-items-center rounded-md", pressed ? "bg-accent-bg text-text" : "text-muted hover:bg-panel2 hover:text-text")}>
      {children}
    </button>
  );
}

function Banners({ doc, onCompare, onReload }: { doc: EditorDoc; onCompare: () => void; onReload: () => void }) {
  const items: ReactNode[] = [];
  const location = doc.hostId === COMPUTER_ID ? "this computer" : "the server";
  if (doc.changed) {
    items.push(
      <div key="changed" className="flex flex-none items-center gap-2 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-[13px] text-warn">
        <AlertTriangle size={13} className="flex-none" />
        <span className="flex-1">
          {doc.changed.exists ? `The stored file changed on ${location} ${when(doc.changed.mtime)}. Compare the versions before saving.` : `The file was deleted on ${location}. Saving will ask whether to create it again.`}
        </span>
        {doc.changed.exists && (
          <button onClick={onCompare} className="flex-none rounded px-2 py-0.5 font-medium hover:bg-warn/15">
            Compare versions
          </button>
        )}
        <button onClick={onReload} className="flex-none rounded px-2 py-0.5 hover:bg-warn/15">
          {doc.dirty ? "Reload…" : "Reload"}
        </button>
      </div>,
    );
  }
  if (doc.reloadedAt) {
    items.push(
      <div key="reloaded" className="flex flex-none items-center gap-2 border-b border-line bg-panel px-3 py-1.5 text-[13px] text-muted">
        <Info size={13} className="flex-none text-accent" />
        <span className="flex-1">Reloaded: the file changed on {location} (you had no unsaved changes). Ctrl+Z brings back the previous text.</span>
        <button onClick={() => useEditor.getState().patch(doc.key, { reloadedAt: null })} aria-label="Dismiss" className="hover:text-text">
          <X size={13} />
        </button>
      </div>,
    );
  }
  if (doc.readOnly) {
    items.push(
      <div key="ro" className="flex flex-none items-center gap-2 border-b border-line bg-panel px-3 py-1.5 text-[13px] text-muted">
        <Info size={13} className="flex-none" /> {doc.readOnlyReason ?? "Read-only."}
      </div>,
    );
  }
  if (doc.mixedEol) {
    items.push(
      <div key="eol" className="flex flex-none items-center gap-2 border-b border-line bg-panel px-3 py-1.5 text-[13px] text-muted">
        <Info size={13} className="flex-none" /> This file mixes LF and CRLF line endings; saving writes {doc.eol === "crlf" ? "CRLF" : "LF"} everywhere.
      </div>,
    );
  }
  return <>{items}</>;
}

function Empty({ onOpenPath }: { onOpenPath: () => void }) {
  return (
    <div className="grid h-full place-items-center">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center text-[13px] text-muted">
        <FileIcon size={28} className="text-line" />
        <span>Open a file from the folders on the left, or by path.</span>
        <button onClick={onOpenPath} className="flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-text hover:bg-panel2">
          <FilePlus2 size={13} /> Open path… <span className="text-muted">Ctrl+O</span>
        </button>
        <span className="text-xs">
          Saving checks that nobody changed the file since you opened it, keeps a copy of the old version on this PC, and verifies what was written.
        </span>
      </div>
    </div>
  );
}
