import { useEffect, useRef, useState } from "react";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { json } from "@codemirror/lang-json";
import { syntaxHighlighting } from "@codemirror/language";
import { askConfirm, useDialogs } from "../../stores/dialogs";
import { api, asCoreError } from "../../ipc/api";
import { Button, Modal } from "../../ui/primitives";
import { DiffView } from "../editor/Dialogs";
import { highlight, theme } from "../editor/docs";

interface Props {
  title: string;
  identity: string;
  original: string | null;
  type: string;
  nullable: boolean;
  edit: boolean;
  editReason: string | null;
  prod: boolean;
  shortcut: string;
  fontFamily: string;
  onSave?: (value: string | null) => Promise<void>;
  onClose: () => void;
}

export function CellValueDialog(p: Props) {
  const [editing, setEditing] = useState(p.edit);
  const [text, setText] = useState(p.original ?? "");
  const [isNull, setIsNull] = useState(p.original === null);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const checkingClose = useRef(false);
  const value = isNull ? null : text;
  const dirty = value !== p.original;
  const canEdit = !!p.onSave && !p.editReason;
  const jsonType = /^jsonb?$/i.test(p.type);

  const close = async () => {
    if (busy || checkingClose.current || useDialogs.getState().current) return;
    checkingClose.current = true;
    const discard =
      !dirty ||
      (await askConfirm({ title: "Discard this cell edit?", body: "Your changes have not been applied.", confirmLabel: "Discard changes", danger: true }));
    checkingClose.current = false;
    if (discard) p.onClose();
  };
  const copy = async () => {
    setError(null);
    try {
      await api.clipboardWrite(p.original ?? "");
      setCopied(true);
    } catch (e) {
      setCopied(false);
      setError(`Copy failed. ${asCoreError(e).message}`);
    }
  };
  const save = async () => {
    if (!canEdit || busy || !dirty) return;
    if (jsonType && value !== null) {
      try {
        JSON.parse(value);
      } catch {
        setError("Enter valid JSON before applying this change.");
        return;
      }
    }
    if (p.prod && !review) {
      setReview(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await p.onSave?.(value);
      p.onClose();
    } catch (e) {
      setError(asCoreError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`${review ? "Review change on PROD" : editing ? "Edit value" : "Full value"} · ${p.title}`}
      width={1120}
      onClose={() => void close()}
      footer={
        <>
          {!editing && (
            <>
              <Button className="mr-auto" onClick={() => void copy()}>Copy value</Button>
              <span role="status" className="self-center text-xs text-muted">{copied ? "Copied" : ""}</span>
            </>
          )}
          {review && (
            <Button disabled={busy} onClick={() => setReview(false)}>
              Back to editing
            </Button>
          )}
          <Button disabled={busy} onClick={() => void close()}>
            {dirty ? "Cancel" : "Close"}
          </Button>
          {!editing && p.onSave && (
            <Button variant="primary" disabled={!canEdit} title={p.editReason ?? undefined} onClick={() => { setEditing(true); setError(null); }}>
              Edit value{p.shortcut ? <kbd className="font-mono text-xs">{p.shortcut}</kbd> : null}
            </Button>
          )}
          {editing && (
            <Button variant={review ? "danger" : "primary"} disabled={!canEdit || !dirty || busy} onClick={() => void save()}>
              {busy ? "Applying…" : review ? "Apply to PROD transaction" : p.prod ? "Review changes…" : "Apply to transaction"}
            </Button>
          )}
        </>
      }
    >
      <div className="flex min-h-0 flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 text-xs text-muted">
          <div className="min-w-0 max-h-20 overflow-auto font-mono break-all">{p.identity}</div>
          <span>
            {p.type || "Text"} · {value == null ? "NULL" : value === "" ? "Empty string" : `${value.length.toLocaleString()} characters`}
          </span>
        </div>
        {editing && (
          <label className="flex w-fit cursor-pointer items-center gap-2 text-xs">
            <input className="size-4 accent-accent" type="checkbox" checked={isNull} disabled={!p.nullable || busy || review || !canEdit} onChange={(e) => setIsNull(e.target.checked)} />
            Set NULL
          </label>
        )}
        {p.editReason && <p className="m-0 text-xs text-muted">{p.editReason}</p>}
        {error && (
          <div role="alert" className="rounded border border-bad p-2 text-prod-fg">
            {error}
          </div>
        )}
        {review ? (
          <>
            <div className="grid grid-cols-2 text-xs text-muted">
              <span>Original{p.original === null ? " · NULL" : ""}</span>
              <span>Updated{value === null ? " · NULL" : ""}</span>
            </div>
            <div className="flex min-h-0 flex-col" style={{ ["--ed-font" as string]: p.fontFamily, ["--ed-size" as string]: "13px" }}>
              <DiffView autoHeight left={p.original ?? ""} right={value ?? ""} lang={jsonType ? "json" : "text"} />
            </div>
          </>
        ) : (
          <>
            {isNull && <div className="rounded border border-line bg-term px-3 py-2 font-mono text-xs text-muted">NULL</div>}
            {(editing || !isNull) && (
              <div hidden={isNull}>
                <ValueEditor text={text} editing={editing && !isNull && !busy && canEdit} jsonType={jsonType} fontFamily={p.fontFamily} onChange={setText} />
              </div>
            )}
          </>
        )}
        {editing && <p className="m-0 text-xs text-warn">Applying changes leaves them uncommitted. Use Commit or Rollback in the connection toolbar.</p>}
      </div>
    </Modal>
  );
}

function ValueEditor({
  text,
  editing,
  jsonType,
  fontFamily,
  onChange,
}: {
  text: string;
  editing: boolean;
  jsonType: boolean;
  fontFamily: string;
  onChange: (text: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const readOnly = useRef(new Compartment());
  const current = useRef(text);
  current.current = text;
  useEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: current.current,
        extensions: [
          theme,
          Prec.high(EditorView.theme({
            "&": { height: "auto", minHeight: "20vh", maxHeight: "50vh" },
            ".cm-scroller": { overflow: "auto", minHeight: "0" },
            ".cm-content": { minHeight: "20vh" },
          })),
          lineNumbers(),
          history(),
          EditorState.lineSeparator.of("\n"),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": "Cell value", tabindex: "0" }),
          readOnly.current.of(EditorState.readOnly.of(true)),
          jsonType ? json() : [],
          syntaxHighlighting(highlight),
          search({ top: true }),
          keymap.of([...searchKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onChange(u.state.doc.toString());
          }),
        ],
      }),
    });
    editor.current = view;
    view.focus();
    return () => {
      view.destroy();
      editor.current = null;
    };
  }, [jsonType, onChange]);
  useEffect(() => {
    editor.current?.dispatch({ effects: readOnly.current.reconfigure(EditorState.readOnly.of(!editing)) });
    if (editing) editor.current?.focus();
  }, [editing]);
  return (
    <div
      ref={host}
      className="relative isolate overflow-hidden rounded border border-line"
      style={{ ["--ed-font" as string]: fontFamily, ["--ed-size" as string]: "13px" }}
    />
  );
}
