import { COMPUTER_ID } from "../local/target";
// The editor's big dialogs: side-by-side diff, three-way merge, PROD review, history.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { goToNextChunk, goToPreviousChunk, MergeView } from "@codemirror/merge";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { ChevronDown, ChevronUp, History as HistoryIcon, Loader2, X } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { EditorBackup } from "../../ipc/bindings/EditorBackup";
import type { FileVersion } from "../../ipc/bindings/FileVersion";
import type { EditorDoc } from "../../stores/editor";
import { Button } from "../../ui/primitives";
import { bytes } from "../../ui/format";
import { useKeys } from "../../stores/keys";
import { highlight, theme } from "./docs";
import type { LangId } from "./lang";
import { supportFor } from "./languages";
import { hasMarkers, resolve, threeWay, type Pick } from "./merge";
import { clampSplitRatio, saveNumber, storedNumber } from "../../ui/panelSize";
import { applyDiffRatio } from "./diffLayout";

const mergeTheme = EditorView.theme(
  {
    "&.cm-merge-a .cm-changedLine, .cm-deletedChunk": { backgroundColor: "rgba(255, 122, 122, 0.09)" },
    "&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine": { backgroundColor: "rgba(87, 201, 148, 0.09)" },
    "&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText": { background: "rgba(255, 122, 122, 0.32)" },
    "&.cm-merge-b .cm-changedText": { background: "rgba(87, 201, 148, 0.32)" },
    "&.cm-merge-a .cm-changeGutter": { borderLeft: "3px solid var(--code-bad,#FF7A7A)" },
    "&.cm-merge-b .cm-changeGutter": { borderLeft: "3px solid var(--code-ok,#57C994)" },
    ".cm-collapsedLines": { background: "var(--code-panel,#222A3A)", color: "var(--code-muted,#A3ADC2)", padding: "4px 10px", cursor: "pointer" },
    ".cm-collapsedLines:before": { content: "none" },
    ".cm-collapsedLines:after": { content: "none" },
  },
  { dark: true },
);

/** Side by side: left = before / server, right = after / yours (editable when `onRight` is set). */
export function DiffView({ left, right, lang, onRight, rightVersion = 0, autoHeight = false, resizeId, labels, navigateChanges = false }: { left: string; right: string; lang: LangId; onRight?: (t: string) => void; rightVersion?: number; autoHeight?: boolean; resizeId?: string; labels?: { left: string; right: string }; navigateChanges?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const merge = useRef<MergeView | null>(null);
  const applyingRight = useRef(false);
  const [ratio, setRatio] = useState(() => clampSplitRatio(resizeId ? storedNumber(`ui.split.${resizeId}`, 0.5) : 0.5));
  const ratioRef = useRef(ratio);
  ratioRef.current = ratio;
  const resize = (value: number) => {
    const next = clampSplitRatio(value);
    setRatio(next);
    if (resizeId) saveNumber(`ui.split.${resizeId}`, next);
  };
  const cb = useRef(onRight);
  cb.current = onRight;
  const editable = !!onRight;
  const leftLabel = navigateChanges ? labels?.left : undefined;
  const rightLabel = navigateChanges ? labels?.right : undefined;
  const latestRight = useRef(right);
  const input = useRef({ right, rightVersion });
  if (input.current.right !== right || input.current.rightVersion !== rightVersion) {
    latestRight.current = right;
    input.current = { right, rightVersion };
  }
  const [support, setSupport] = useState<Extension | null>(null);
  useEffect(() => {
    let live = true;
    void supportFor(lang).then((e) => live && setSupport(e));
    return () => {
      live = false;
    };
  }, [lang]);
  useEffect(() => {
    if (!host.current) return;
    // Same line rule as the editor: the merge result is saved, so a stray \r must stay as it is.
    const common = [EditorState.lineSeparator.of("\n"), lineNumbers(), theme, mergeTheme, syntaxHighlighting(highlight), EditorView.lineWrapping, support ?? [],
      autoHeight ? Prec.high(EditorView.theme({ "&": { height: "auto", minHeight: "20vh" }, ".cm-scroller": { overflow: "visible" } })) : [],
    ];
    const mv = new MergeView({
      parent: host.current,
      a: { doc: left, extensions: [...common, EditorState.readOnly.of(true), leftLabel ? EditorView.contentAttributes.of({ "aria-label": leftLabel, "aria-readonly": "true" }) : []] },
      b: {
        doc: latestRight.current,
        extensions: [...common, EditorState.readOnly.of(!editable), EditorView.editable.of(editable), rightLabel ? EditorView.contentAttributes.of({ "aria-label": rightLabel, "aria-readonly": String(!editable) }) : [], ...(editable ? [history(), keymap.of([...defaultKeymap, ...historyKeymap])] : []), EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          latestRight.current = u.state.doc.toString();
          if (!applyingRight.current) cb.current?.(latestRight.current);
        })],
      },
      collapseUnchanged: { margin: 3, minSize: 6 },
      gutter: true,
      highlightChanges: true,
    });
    merge.current = mv;
    if (resizeId) applyDiffRatio(mv, ratioRef.current);
    return () => { merge.current = null; mv.destroy(); };
    // `right` is applied when `rightVersion` changes (the editor owns it in between).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left, rightVersion, support, autoHeight, editable, resizeId, leftLabel, rightLabel]);
  useEffect(() => {
    if (resizeId && merge.current) applyDiffRatio(merge.current, ratio);
  }, [ratio, resizeId]);
  useEffect(() => {
    const view = merge.current?.b;
    if (!view || view.state.doc.toString() === right) return;
    applyingRight.current = true;
    try { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: right } }); }
    finally { applyingRight.current = false; }
  }, [right, rightVersion]);
  const editors = <div ref={host} className={clsx("ed-diff overflow-auto rounded-lg border border-line bg-[var(--code-term,#171D29)]", autoHeight ? "min-h-[20vh] max-h-[50vh]" : "min-h-0 flex-1")} />;
  const panes = resizeId ? <div className="relative flex min-h-0 flex-1 flex-col gap-1">
    {labels && <div className="grid shrink-0 text-[11px] text-muted" style={{ gridTemplateColumns: `${ratio}fr ${1 - ratio}fr` }}><span className="truncate px-2" title={labels.left}>{labels.left}</span><span className="truncate px-2" title={labels.right}>{labels.right}</span></div>}
    {editors}
    <div role="separator" aria-label="Resize diff panes" aria-orientation="vertical" aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(ratio * 100)} tabIndex={0} className="absolute inset-y-0 z-20 w-2 -translate-x-1/2 cursor-col-resize touch-none hover:bg-accent-line/60 focus:bg-accent-line/60 focus:outline-none" style={{ left: `${ratio * 100}%` }}
      onPointerDown={(event) => { if (event.button === 0) { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); } }}
      onPointerMove={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; const bounds = event.currentTarget.parentElement!.getBoundingClientRect(); if (bounds.width > 0) resize((event.clientX - bounds.left) / bounds.width); }}
      onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
      onDoubleClick={() => resize(0.5)}
      onKeyDown={(event) => { if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return; event.preventDefault(); resize(event.key === "Home" ? 0.2 : event.key === "End" ? 0.8 : ratio + (event.key === "ArrowRight" ? 0.02 : -0.02)); }}
    />
  </div> : editors;
  if (!navigateChanges) return panes;
  const jump = (next: boolean) => {
    const view = merge.current?.b;
    if (view) (next ? goToNextChunk : goToPreviousChunk)(view);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1">
      <div className="flex flex-wrap items-center justify-end gap-1" role="group" aria-label="Diff navigation">
        {left === right && <span className="mr-auto text-xs text-muted">No differences</span>}
        <button disabled={left === right} onClick={() => jump(false)} className="flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-panel2">
          <ChevronUp size={13} /> Previous change
        </button>
        <button disabled={left === right} onClick={() => jump(true)} className="flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-panel2">
          <ChevronDown size={13} /> Next change
        </button>
      </div>
      {panes}
    </div>
  );
}

function Big({ title, sub, onClose, children, footer }: { title: string; sub?: ReactNode; onClose: () => void; children: ReactNode; footer: ReactNode }) {
  const fontFamily = useKeys((s) => s.terminal.fontFamily);
  const fontSize = useKeys((s) => s.terminal.fontSize);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex bg-black/60 p-6" style={{ ["--ed-font" as string]: fontFamily, ["--ed-size" as string]: `${fontSize}px` }}>
      <div role="dialog" aria-label={title} className="flex min-h-0 w-full flex-col rounded-xl border border-line bg-panel shadow-2xl">
        <div className="flex items-start gap-3 border-b border-line px-5 py-3">
          <div className="min-w-0">
            <h2 className="m-0 text-[15px] font-semibold">{title}</h2>
            {sub && <div className="mt-0.5 break-words text-xs text-muted">{sub}</div>}
          </div>
          <button aria-label="Close" onClick={onClose} className="ml-auto grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-panel2 hover:text-text">
            <X size={15} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 px-5 py-3">{children}</div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>
      </div>
    </div>
  );
}

export function when(sec: number) {
  if (!sec) return "";
  const d = Date.now() / 1000 - sec;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  return new Date(sec * 1000).toLocaleString();
}

// ------------------------------------------------------------------ merge

export interface MergeInput {
  key: string;
  mine: string;
  theirs: string;
  theirsVersion: FileVersion;
  /** Opened from "Compare" (not from a failed save). */
  compare?: boolean;
}

/**
 * base = what you opened, mine = the editor, theirs = the server now. Saving the result saves it
 * with "theirs" as the new base; it is checked again on the server, so nothing is overwritten blindly.
 */
export function MergeDialog({ doc, input, onCancel, onSave, onTakeTheirs, onOverwrite }: {
  doc: EditorDoc;
  input: MergeInput;
  onCancel: () => void;
  onSave: (text: string) => void;
  onTakeTheirs: () => void;
  onOverwrite: () => void;
}) {
  const local = doc.hostId === COMPUTER_ID;
  const merged = useMemo(() => threeWay(doc.baseText, input.mine, input.theirs), [doc.baseText, input.mine, input.theirs]);
  const [picks, setPicks] = useState<(Pick | undefined)[]>([]);
  const auto = useMemo(() => resolve(merged, picks), [merged, picks]);
  const [result, setResult] = useState(auto.text);
  const [version, setVersion] = useState(0);
  const [edited, setEdited] = useState(false);
  const conflicts = merged.chunks.filter((c) => c.kind === "conflict");

  const pick = (i: number, p: Pick) => {
    const next = [...picks];
    next[i] = p;
    setPicks(next);
    setResult(resolve(merged, next).text);
    setVersion((v) => v + 1);
    setEdited(false);
  };
  const markers = hasMarkers(result);
  const same = input.mine === input.theirs;

  return (
    <Big
      title={input.compare ? "Compare file versions" : "Resolve a save conflict"}
      sub={
        <>
          <span className="font-mono">{doc.realPath}</span> · stored version {bytes(input.theirsVersion.size)}, saved {when(input.theirsVersion.mtime)}
        </>
      }
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <span className="flex-1" />
          <Button variant="outline" onClick={onTakeTheirs}>
            Use the stored version
          </Button>
          <Button variant="danger" onClick={onOverwrite}>
            Overwrite with mine…
          </Button>
          <Button variant="primary" disabled={markers} onClick={() => onSave(result)} title={markers ? "Choose a side for every conflict first" : undefined}>
            Save merged
          </Button>
        </>
      }
    >
      <div role="status" className={clsx("rounded-lg border px-3 py-2 text-[13px]", markers ? "border-warn/30 bg-warn/10" : "border-line bg-bg")}>
        {same
          ? "The stored file already matches your edits."
          : conflicts.length === 0
            ? "Your edits and the stored changes were combined. Review the merge result before saving."
            : markers
              ? `${conflicts.length} ${conflicts.length === 1 ? "conflict" : "conflicts"} found. Choose a version for each conflict or edit the merge result to resolve the remaining markers.`
              : "All conflict markers are resolved. Review the merge result before saving."}
        {edited && conflicts.length > 0 && <div className="mt-1 text-xs text-warn">Changing a conflict choice replaces manual edits in the merge result.</div>}
      </div>
      {conflicts.length > 0 && (
        <div className="flex max-h-[34vh] flex-none flex-col gap-2 overflow-auto">
          {conflicts.map((c, i) => (
            <div key={i} role="group" aria-label={`Conflict ${i + 1}`} className="rounded-lg border border-line bg-bg">
              <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-1.5 text-xs">
                <span className="font-medium">Conflict {i + 1}</span>
                <span className="flex-1" />
                {(["mine", "theirs", "both"] as const).map((p) => (
                  <button
                    key={p}
                    aria-pressed={picks[i] === p}
                    onClick={() => c.kind === "conflict" && pick(i, p)}
                    className={clsx("h-6 rounded-md border px-2.5", picks[i] === p ? "border-accent bg-accent-bg text-text" : "border-line text-muted hover:text-text")}
                  >
                    {p === "mine" ? "Keep mine" : p === "theirs" ? "Keep theirs" : "Keep both"}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 divide-x divide-line text-xs">
                <div className="min-w-0 bg-accent/5 px-3 py-2">
                  <div className="mb-1 text-muted">Your edits</div>
                  <pre className="m-0 overflow-auto whitespace-pre-wrap">{c.mine.join("\n") || "(removed)"}</pre>
                </div>
                <div className="min-w-0 bg-ok/5 px-3 py-2">
                  <div className="mb-1 text-muted">Stored version</div>
                  <pre className="m-0 overflow-auto whitespace-pre-wrap">{c.theirs.join("\n") || "(removed)"}</pre>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      <DiffView
        left={input.theirs}
        right={result}
        rightVersion={version}
        lang={doc.lang}
        resizeId="editor-diff"
        navigateChanges
        labels={{ left: local ? "Stored on this computer" : "Stored on the server", right: "Merge result · editable" }}
        onRight={(t) => {
          setResult(t);
          setEdited(true);
        }}
      />
    </Big>
  );
}

// ------------------------------------------------------------------ PROD review

export function ReviewDialog({ doc, text, hostName, onCancel, onSave }: { doc: EditorDoc; text: string; hostName: string; onCancel: () => void; onSave: () => void }) {
  return (
    <Big
      title={`Review before saving to PROD · ${hostName}`}
      sub={<span className="font-mono">{doc.realPath}</span>}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onSave} autoFocus>
            Save to PROD
          </Button>
        </>
      }
    >
      <DiffView left={doc.baseText} right={text} lang={doc.lang} resizeId="editor-diff" navigateChanges labels={{ left: "Opened version", right: "Pending changes" }} />
    </Big>
  );
}

// ------------------------------------------------------------------ history

export function HistoryDialog({ doc, current, onClose, onRestore }: { doc: EditorDoc; current: string; onClose: () => void; onRestore: (text: string) => void }) {
  const [list, setList] = useState<EditorBackup[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api
      .editorBackups(doc.hostId, doc.realPath)
      .then((l) => {
        setList(l);
        if (l[0]) setSel(l[0].id);
      })
      .catch((e) => setErr(asCoreError(e).message));
  }, [doc.hostId, doc.realPath]);
  useEffect(() => {
    if (!sel) return;
    setText(null);
    api
      .editorBackupRead(doc.hostId, doc.realPath, sel)
      .then(setText)
      .catch((e) => setErr(asCoreError(e).message));
  }, [sel, doc.hostId, doc.realPath]);
  return (
    <Big
      title={`History · ${doc.name}`}
      sub="The previous file version before each save (last 20, 30 days). Kept on this PC only."
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" disabled={text == null} onClick={() => text != null && onRestore(text)}>
            Restore into editor
          </Button>
        </>
      }
    >
      {err && <div className="rounded-lg border border-[#5A2D33] bg-[#33232A] px-3 py-2 text-[13px] text-prod-fg">{err}</div>}
      <div className="flex min-h-0 flex-1 gap-3">
        <div className="flex w-56 flex-none flex-col gap-0.5 overflow-auto">
          {list == null && !err && (
            <span className="flex items-center gap-2 text-xs text-muted">
              <Loader2 size={13} className="animate-spin" /> Loading…
            </span>
          )}
          {list?.length === 0 && (
            <span className="flex items-start gap-2 text-xs text-muted">
              <HistoryIcon size={13} className="mt-0.5 flex-none" /> No backups yet: one is made before every save.
            </span>
          )}
          {list?.map((b) => (
            <button
              key={b.id}
              onClick={() => setSel(b.id)}
              className={clsx("flex flex-col rounded-md px-2.5 py-1.5 text-left", sel === b.id ? "bg-accent-bg" : "hover:bg-panel2")}
            >
              <span className="text-[13px]">{new Date(b.at).toLocaleString()}</span>
              <span className="text-[11px] text-muted">{bytes(b.size)}</span>
            </button>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          {text != null ? <DiffView left={text} right={current} lang={doc.lang} resizeId="editor-diff" navigateChanges labels={{ left: "Backup", right: "Editor now" }} /> : <div className="flex-1 rounded-lg border border-line" />}
        </div>
      </div>
    </Big>
  );
}
