import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { Copy, Download } from "lucide-react";
import { useFinalShutdown } from "../../../app/finalShutdown";
import { api } from "../../../ipc/api";
import { useTabs } from "../../../stores/tabs";
import { needsLockScreen, useVault } from "../../../stores/vault";
import { Button, Field, Modal, Select, TextInput } from "../../../ui/primitives";
import { commandBlocks, formatMarkdown, hasLogTimes, isValidPartSize, MAX_OUTPUT_PARTS, splitOutput, stripLogTimes, type OutputSplit } from "./output";
import { terminalRegistry } from "./registry";

type Snapshot = NonNullable<ReturnType<typeof terminalRegistry.outputSnapshot>>;
type Source = "last" | "commands" | "command" | "visible" | "selection" | "recent" | "all";
const SOURCES: [Source, string][] = [
  ["last", "Last command output"],
  ["commands", "Choose commands"],
  ["command", "One command"],
  ["visible", "Visible output"],
  ["selection", "Terminal selection"],
  ["recent", "Last 100 lines"],
  ["all", "All scrollback"],
];
const PAGE_SIZE = 25;
const CLIPBOARD_ERROR = "Clipboard unavailable. Select text in the preview to copy it manually.";

function joinSelectedParts(parts: { number: number; text: string }[], separate: boolean) {
  let text = "";
  let previous = 0;
  for (const part of parts) {
    if (text && !text.endsWith("\n") && (separate || part.number !== previous + 1)) text += "\n";
    text += part.text;
    previous = part.number;
  }
  return text;
}

function isActiveTerminal(state: ReturnType<typeof useTabs.getState>, key: string) {
  const tab = state.tabs.find(({ id }) => id === state.activeTabId);
  if (tab?.kind === "local") return tab.id === key;
  if (tab?.kind !== "server" && tab?.kind !== "computer") return false;
  const view = state.views[tab.hostId];
  return view?.active === "terminal" && view.activeTerminal === key;
}

export function TerminalCopy({ termKey, active = true }: { termKey: string; active?: boolean }) {
  const current = useTabs((state) => isActiveTerminal(state, termKey));
  const locked = useVault((state) => needsLockScreen(state.status, state.pinSkipped));
  const shuttingDown = useFinalShutdown((state) => state.active);
  if (!active || !current || locked || shuttingDown) return null;
  return <CopyControl key={termKey} termKey={termKey} />;
}

function CopyControl({ termKey }: { termKey: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [notice, setNotice] = useState("");
  const session = useRef<Snapshot | null>(null);

  const close = () => {
    session.current = null;
    setSnapshot(null);
    setNotice("");
  };

  useLayoutEffect(() => {
    const tabSubscription = useTabs.subscribe((state) => {
      if (!isActiveTerminal(state, termKey)) close();
    });
    const vaultSubscription = useVault.subscribe(({ status, pinSkipped }, previous) => {
      if (status !== previous.status || needsLockScreen(status, pinSkipped)) close();
    });
    const shutdownSubscription = useFinalShutdown.subscribe(({ active }) => {
      if (active) close();
    });
    return () => {
      session.current = null;
      tabSubscription();
      vaultSubscription();
      shutdownSubscription();
    };
  }, [termKey]);

  useEffect(() => {
    if (!notice || snapshot) return;
    const timer = setTimeout(() => setNotice(""), 3500);
    return () => clearTimeout(timer);
  }, [notice, snapshot]);

  const isCurrent = (output: Snapshot) => session.current === output && output.isCurrent();

  const open = async () => {
    if (!isActiveTerminal(useTabs.getState(), termKey)) return;
    const output = terminalRegistry.outputSnapshot(termKey);
    if (!output) {
      setNotice("Terminal output is unavailable.");
      return;
    }
    session.current = output;
    setNotice(output.concealedSelection ? "The selection contains concealed text. Choose visible text in the preview." : "");
    if (output.selection) {
      try {
        await api.clipboardWrite(output.selection);
        if (isCurrent(output)) {
          session.current = null;
          setNotice("Copied terminal selection");
        }
        return;
      } catch {
        if (!isCurrent(output)) return;
        setNotice(CLIPBOARD_ERROR);
      }
    }
    setSnapshot(output);
  };

  return (
    <>
      <button
        type="button"
        className="flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-line bg-panel px-2.5 text-xs text-text hover:border-accent-line"
        onClick={() => void open()}
      >
        <Copy size={12} aria-hidden /> Copy output
      </button>
      {!snapshot && <span role="status" className={notice ? "shrink-0 text-xs text-muted" : "sr-only"}>{notice}</span>}
      {snapshot && <CopyPanel snapshot={snapshot} initialNotice={notice} onClose={close} canUse={() => isCurrent(snapshot)} />}
    </>
  );
}

function CopyPanel({ snapshot, initialNotice, onClose, canUse }: {
  snapshot: Snapshot;
  initialNotice: string;
  onClose: () => void;
  canUse: () => boolean;
}) {
  const commands = useMemo(() => commandBlocks(snapshot.lines, snapshot.cursorLine), [snapshot.lines, snapshot.cursorLine]);
  const [source, setSource] = useState<Source>(snapshot.selection ? "selection" : commands.length ? "commands" : "all");
  const [commandIndex, setCommandIndex] = useState(Math.max(0, commands.length - 1));
  const [split, setSplit] = useState<OutputSplit>("none");
  const [size, setSize] = useState(100);
  const [partSelection, setPartSelection] = useState<"all" | Set<number>>("all");
  const [preview, setPreview] = useState(0);
  const [page, setPage] = useState(0);
  const [includeCommand, setIncludeCommand] = useState(true);
  const [includeOutput, setIncludeOutput] = useState(true);
  const [keepTimes, setKeepTimes] = useState(true);
  const [notice, setNotice] = useState(initialNotice);
  const [saving, setSaving] = useState(false);
  const sizeErrorId = useId();

  const commandSource = source === "commands" || source === "command" || source === "last";
  const invalidSize = !commandSource && split !== "none" && !isValidPartSize(size);
  const blocks = useMemo(() => source === "commands" ? commands : commands.slice(
    source === "last" ? Math.max(0, commands.length - 1) : commandIndex,
    source === "last" ? commands.length : commandIndex + 1,
  ), [source, commands, commandIndex]);
  const raw = useMemo(() => {
    if (source === "selection") return snapshot.selection;
    if (source === "visible") return snapshot.visible;
    if (source === "recent") return snapshot.lines.slice(-100).join("\n");
    return source === "all" ? snapshot.lines.join("\n") : "";
  }, [snapshot, source]);
  const timestampsAvailable = commandSource ? blocks.some((block) => hasLogTimes(block.output)) : hasLogTimes(raw);
  const formattedParts = useMemo(() => {
    const formatOutput = (text: string) => keepTimes ? text : stripLogTimes(text);
    if (!commandSource) {
      return splitOutput(formatOutput(raw), split, size)?.map((text, index) => ({ label: `Part ${index + 1}`, text })) ?? null;
    }
    return blocks.map((block) => {
      const command = includeCommand && source !== "last" ? `$ ${block.command}` : "";
      const output = includeOutput || source === "last" ? formatOutput(block.output) : "";
      return { label: block.command, text: [command, output].filter(Boolean).join("\n") };
    });
  }, [commandSource, raw, split, size, blocks, source, keepTimes, includeCommand, includeOutput]);
  const parts = useMemo(() => formattedParts ?? [], [formattedParts]);
  const selected = useMemo(() => parts.flatMap(({ text }, index) =>
    text && (partSelection === "all" || partSelection.has(index)) ? [{ text, number: index + 1 }] : [],
  ), [parts, partSelection]);
  const allSelected = partSelection === "all" || parts.every(({ text }, index) => !text || partSelection.has(index));
  const shown = parts.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const resetParts = () => {
    setPartSelection(new Set());
    setPreview(0);
    setPage(0);
    setNotice("");
  };

  const copy = async (text: string, success: string) => {
    if (!canUse()) return onClose();
    try {
      await api.clipboardWrite(text);
      if (canUse()) setNotice(success);
    } catch {
      if (canUse()) setNotice(CLIPBOARD_ERROR);
    }
  };

  const saveMarkdown = async () => {
    if (!canUse()) return onClose();
    setSaving(true);
    setNotice("");
    try {
      const path = await save({
        title: "Save terminal output",
        defaultPath: "terminal-output.md",
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (!canUse()) return;
      if (!path) return;
      await api.fileWriteText(path, formatMarkdown(selected));
      if (canUse()) setNotice("Saved Markdown");
    } catch {
      if (canUse()) setNotice("Could not save Markdown. Try saving fewer parts or choose another location.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Copy terminal output"
      onClose={onClose}
      width={800}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span role="status" className="text-xs text-muted">{notice || `${selected.length} selected`}</span>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={!selected.length || saving} className="disabled:opacity-40" onClick={() => void saveMarkdown()}>
              <Download size={14} aria-hidden /> Save Markdown
            </Button>
            <Button type="button" variant="primary" disabled={!selected.length || saving} className="disabled:opacity-40" onClick={() =>
              void copy(joinSelectedParts(selected, commandSource), `Copied ${selected.length} ${selected.length === 1 ? "part" : "parts"}`)
            }>
              <Copy size={14} aria-hidden /> Copy selected
            </Button>
          </div>
        </div>
      }
    >
      <p className="m-0 rounded-md border border-line bg-panel2 px-3 py-2 text-xs text-text">
        Terminal output may contain passwords, tokens, or private data. Review the selected text before copying or saving.
      </p>
      <div className="grid items-end gap-3 sm:grid-cols-2">
        <Field label="Source">
          <Select value={source} onChange={(event) => {
            const next = SOURCES.find(([id]) => id === event.target.value)?.[0];
            if (next) setSource(next);
            setKeepTimes(true);
            resetParts();
          }}>
            {SOURCES.map(([id, label]) => (
              <option key={id} value={id} disabled={id === "selection" ? !snapshot.selection : (id === "last" || id === "commands" || id === "command") && !commands.length}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        {source === "command" && (
          <Field label="Command">
            <Select value={commandIndex} className="min-w-0 font-mono text-xs" onChange={(event) => {
              setCommandIndex(Number(event.target.value));
              resetParts();
            }}>
              {commands.map((block, index) => <option key={index} value={index}>{block.command}</option>)}
            </Select>
          </Field>
        )}
        {!commandSource && (
          <Field label="Split">
            <Select value={split} onChange={(event) => {
              const value = event.target.value;
              if (value !== "none" && value !== "lines" && value !== "characters") return;
              setSplit(value);
              setSize(value === "characters" ? 2000 : 100);
              resetParts();
            }}>
              <option value="none">Single part</option>
              <option value="lines">By lines</option>
              <option value="characters">By characters</option>
            </Select>
          </Field>
        )}
        {!commandSource && split !== "none" && (
          <Field label={split === "lines" ? "Lines per part" : "Characters per part"}>
            <TextInput
              type="number"
              min={1}
              value={Number.isNaN(size) ? "" : size}
              aria-invalid={invalidSize || undefined}
              aria-describedby={invalidSize ? sizeErrorId : undefined}
              onChange={(event) => {
                setSize(event.target.valueAsNumber);
                resetParts();
              }}
            />
            {invalidSize && <span id={sizeErrorId} role="alert" className="text-xs text-bad">Enter a whole number greater than zero</span>}
          </Field>
        )}
      </div>
      {(commandSource || timestampsAvailable || !commands.length) && <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
        {commandSource && source !== "last" && (
          <>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={includeCommand} onChange={(event) => setIncludeCommand(event.target.checked)} />
              Include commands
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={includeOutput} onChange={(event) => setIncludeOutput(event.target.checked)} />
              Include output
            </label>
          </>
        )}
        {timestampsAvailable && (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={keepTimes} onChange={(event) => {
              setKeepTimes(event.target.checked);
              if (!commandSource && split !== "none") resetParts();
            }} />
            Keep log timestamps
          </label>
        )}
        {commandSource && <span>Commands detected from shell prompts</span>}
        {!commands.length && <span>No shell prompts detected. Use the output preview to choose text manually.</span>}
      </div>}
      {parts.length ? (
        <div className="grid gap-3 sm:grid-cols-[minmax(160px,1fr)_minmax(0,2fr)]">
          <div className="min-w-0 overflow-hidden rounded-lg border border-line">
            <div className="flex h-8 items-center justify-between gap-2 border-b border-line px-3 text-xs">
              <span>{source === "commands" ? "Commands" : "Parts"}</span>
              <button type="button" className="text-accent" onClick={() => {
                setPartSelection(allSelected ? new Set() : "all");
                setNotice("");
              }}>
                {allSelected ? "Clear all" : "Select all"}
              </button>
            </div>
            <ol className="m-0 max-h-56 list-none overflow-auto p-0">
              {shown.map(({ label, text }, row) => {
                const index = page * PAGE_SIZE + row;
                return (
                  <li key={index} className={`flex items-center gap-2 px-3 ${preview === index ? "bg-accent-bg" : "hover:bg-panel2"}`}>
                    <input type="checkbox" aria-label={`Select part ${index + 1}`} checked={!!text && (partSelection === "all" || partSelection.has(index))} disabled={!text} onChange={(event) => {
                      const next = new Set(partSelection === "all" ? parts.map((_, partIndex) => partIndex) : partSelection);
                      if (event.target.checked) next.add(index);
                      else next.delete(index);
                      setPartSelection(next);
                      setNotice("");
                    }} />
                    <button type="button" className="min-w-0 flex-1 truncate py-2 text-left text-xs" title={label} aria-pressed={preview === index} onClick={() => setPreview(index)}>
                      {label}
                    </button>
                  </li>
                );
              })}
            </ol>
            {parts.length > PAGE_SIZE && (
              <div className="flex items-center justify-between gap-2 border-t border-line px-2 py-1">
                <Button type="button" variant="ghost" disabled={page === 0} className="px-1.5 text-xs disabled:opacity-40" onClick={() => setPage(page - 1)}>Previous</Button>
                <Button type="button" variant="ghost" disabled={(page + 1) * PAGE_SIZE >= parts.length} className="px-1.5 text-xs disabled:opacity-40" onClick={() => setPage(page + 1)}>Next</Button>
              </div>
            )}
          </div>
          <div className="min-w-0 overflow-hidden rounded-lg border border-line">
            <div className="flex h-8 items-center justify-between gap-2 border-b border-line px-3 text-xs">
              <span>Preview · Part {preview + 1}</span>
              <button type="button" disabled={!parts[preview]?.text || saving} className="text-accent disabled:opacity-40" onClick={() => void copy(parts[preview].text, `Copied part ${preview + 1}`)}>
                Copy part
              </button>
            </div>
            <pre tabIndex={0} className="m-0 h-48 select-text overflow-auto whitespace-pre-wrap break-words bg-term p-3 font-mono text-xs text-text">
              {parts[preview]?.text || "No output in this part"}
            </pre>
          </div>
        </div>
      ) : !invalidSize && (
        <p className="m-0 rounded-lg border border-line px-3 py-4 text-xs text-muted">
          {formattedParts === null
            ? `This split exceeds ${MAX_OUTPUT_PARTS.toLocaleString()} parts. Increase the part size to continue.`
            : "No output in this scope"}
        </p>
      )}
    </Modal>
  );
}
