import { useBack } from "./back";
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  Braces,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  Keyboard,
  PanelsTopLeft,
  Settings,
} from "lucide-react";
import { keySequence, rows, safeInsertion, type Preferences } from "./controls";
import * as api from "./api";

export type Shell = {
  id: string;
  host: api.Host;
  number: number;
  utf8: boolean;
};
type Props = {
  shell: Shell;
  enableUtf8: () => void;
  active: boolean;
  prefs: Preferences;
  back: () => void;
  sessions: () => void;
  switchShell: (direction: number) => void;
  settings: () => void;
  snippets: () => void;
  reconnect: () => void;
  toggle: () => void;
  insertion?: string;
  clear: () => void;
};

function Key({
  label,
  onKey,
  pressed,
}: {
  label: string;
  onKey: (key: string) => void;
  pressed?: boolean;
}) {
  const timer = useRef<number>();
  const stop = () => window.clearTimeout(timer.current);
  const repeated = useRef(false);
  useEffect(() => stop, []);
  return (
    <button
      aria-pressed={pressed}
      onPointerDown={(e) => {
        e.preventDefault();
        repeated.current = false;
        if (!["←", "→", "↑", "↓"].includes(label)) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const repeat = () => {
          repeated.current = true;
          onKey(label);
          timer.current = window.setTimeout(repeat, 80);
        };
        timer.current = window.setTimeout(repeat, 400);
      }}
      onLostPointerCapture={stop}
      onPointerUp={stop}
      onPointerCancel={stop}
      onClick={() => {
        if (!repeated.current) onKey(label);
        repeated.current = false;
      }}
    >
      {label}
    </button>
  );
}

export function TerminalPane(props: Props) {
  const { shell, active, prefs, insertion } = props;
  const node = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>();
  const fit = useRef<FitAddon>();
  const mods = useRef({ ctrl: false, alt: false });
  const [pressed, setPressed] = useState(mods.current);
  const [exited, setExited] = useState("");
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState("");
  const [localeWarning, setLocaleWarning] = useState(false);
  const [paste, setPaste] = useState("");
  useBack(active && !!paste, () => setPaste(""), true);
  const swipe = useRef<{ x: number; y: number }>();
  function modifiers(ctrl = false, alt = false) {
    mods.current = { ctrl, alt };
    setPressed(mods.current);
  }
  function preview(text: string) {
    if (!safeInsertion(text)) {
      setNotice("Use a single line without control characters.");
      return;
    }
    setPaste(text);
    terminal.current?.blur();
  }
  useEffect(() => {
    const element = node.current!;
    const term = new Terminal({
      fontFamily: "monospace",
      scrollback: 2000,
      allowProposedApi: false,
      theme: {
        background: "#171d29",
        foreground: "#e6eaf2",
        cursor: "#8ab4ff",
      },
      cursorBlink: true,
    });
    terminal.current = term;
    const addon = new FitAddon();
    term.loadAddon(addon);
    fit.current = addon;
    let disposed = false,
      ended = false;
    let writes = Promise.resolve();
    let unlisten: (() => void) | undefined;
    function end(reason: string) {
      if (disposed || ended) return;
      ended = true;
      term.options.disableStdin = true;
      setExited(reason);
      setPaste("");
      setReady(false);
    }
    function fail() {
      if (disposed || ended) return;
      end("Shell unavailable. Reconnect to start a new shell.");
      void api.close(shell.id).catch(() => {});
    }
    function receive(e: ClipboardEvent) {
      e.preventDefault();
      e.stopImmediatePropagation();
      preview(e.clipboardData?.getData("text/plain") ?? "");
    }
    // Some Android keyboards commit clipboard text as ordinary IME input.
    function guardInput(event: Event) {
      if (!(event instanceof InputEvent) || !event.data) return;
      if (event.inputType !== "insertFromPaste" && safeInsertion(event.data))
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      preview(event.data);
    }
    element.addEventListener("beforeinput", guardInput, true);
    element.addEventListener("input", guardInput, true);
    element.addEventListener("paste", receive, true);
    term.open(element);
    term.onData((data) => {
      if (ended || disposed) return;
      const { ctrl, alt } = mods.current;
      if (ctrl || alt) modifiers();
      const value = ctrl || alt ? keySequence(data, ctrl, alt) : data;
      writes = writes
        .then(async () => {
          if (!disposed && !ended) await api.write(shell.id, value);
        })
        .catch(fail);
    });
    term.onResize(({ cols, rows }) => {
      if (!ended) void api.resize(shell.id, cols, rows).catch(fail);
    });
    const observer = new ResizeObserver(() => {
      if (element.clientWidth && element.clientHeight) addon.fit();
    });
    observer.observe(element);
    // Shell startup diagnostics may be split across PTY packets. Keep only
    // the tail needed for a match and never alter the stream sent to xterm.
    let scanned = 0,
      tail = "";
    // Rust holds the first PTY bytes until the output listener is installed.
    void listen<api.CoreEvent>("core", ({ payload: e }) => {
      if (disposed || ended) return;
      if (e.type === "events_lost") return fail();
      if (e.type === "term_exit" && e.term_id === shell.id)
        end(e.reason || "Shell closed");
      if (e.type === "term_data" && e.term_id === shell.id) {
        const bytes = atob(e.data);
        term.write(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
        if (scanned < 8192) {
          const startup = tail + bytes.slice(0, 8192 - scanned);
          scanned += bytes.length;
          if (
            /setlocale: (?:LC_[A-Z_]+|LANG): cannot change locale/.test(startup)
          ) {
            scanned = 8192;
            setLocaleWarning(true);
          }
          tail = scanned >= 8192 ? "" : startup.slice(-80);
        }
      }
    })
      .then(async (off) => {
        if (disposed) {
          off();
          return;
        }
        unlisten = off;
        await api.ready(shell.id);
        if (!disposed && !ended) setReady(true);
      })
      .catch(fail);
    return () => {
      disposed = true;
      unlisten?.();
      observer.disconnect();
      element.removeEventListener("beforeinput", guardInput, true);
      element.removeEventListener("input", guardInput, true);
      element.removeEventListener("paste", receive, true);
      term.dispose();
      terminal.current = undefined;
    };
  }, [shell.id]);
  useEffect(() => {
    const term = terminal.current;
    if (!term) return;
    if (!active) {
      term.blur();
      modifiers();
      setPaste("");
      setNotice("");
      return;
    }
    term.options.fontSize = prefs.font;
    fit.current?.fit();
    if (ready) term.focus();
  }, [active, prefs.font, ready]);
  useEffect(() => {
    if (active && ready && insertion) {
      preview(insertion);
      props.clear();
    }
  }, [active, ready, insertion]);
  function send(k: string) {
    if (!ready) return;
    const term = terminal.current;
    if (!term) return;
    const { ctrl, alt } = mods.current;
    if (k === "Ctrl") modifiers(!ctrl, alt);
    else if (k === "Alt") modifiers(ctrl, !alt);
    else
      term.input(
        keySequence(k, false, false, term.modes.applicationCursorKeysMode),
        true,
      );
  }
  async function copy() {
    const term = terminal.current;
    if (!term) return;
    const buffer = term.buffer.active;
    const text =
      term.getSelection() ||
      buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true);
    if (!text) return setNotice("Select text to copy.");
    try {
      await api.copy(text);
      setNotice("Copied");
    } catch {
      setNotice("Clipboard unavailable");
    }
  }
  return (
    <div className="terminal" hidden={!active}>
      <header>
        <div>
          <h2>
            {shell.host.name}{" "}
            {shell.host.env_label === "prod" && <small>PROD</small>}
          </h2>
          <span>
            Shell {shell.number} · {shell.host.address}
          </span>
        </div>
        <button aria-label="Terminal settings" onClick={props.settings}>
          <Settings />
        </button>
      </header>
      <div
        className="screen"
        ref={node}
        onTouchStart={(e) => {
          const t = e.touches[0];
          swipe.current = { x: t.clientX, y: t.clientY };
        }}
        onTouchEnd={(e) => {
          const t = e.changedTouches[0],
            start = swipe.current;
          if (!start || terminal.current?.hasSelection()) return;
          const dx = t.clientX - start.x;
          if (Math.abs(dx) > 80 && Math.abs(start.y - t.clientY) < 36)
            props.switchShell(dx < 0 ? 1 : -1);
        }}
      />
      {localeWarning && !exited && (
        <div className="bar">
          {shell.utf8 ? (
            <span>Check the server’s installed locales and login profile.</span>
          ) : prefs.utf8Hosts.includes(shell.host.id) ? (
            <span>UTF-8 requested for the next shell</span>
          ) : (
            <button onClick={props.enableUtf8}>Try UTF-8 for new shells</button>
          )}
          <button
            aria-label="Dismiss locale warning"
            onClick={() => setLocaleWarning(false)}
          >
            ×
          </button>
        </div>
      )}
      {notice && (
        <button
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => setNotice("")}
        >
          {notice} · Dismiss
        </button>
      )}
      {exited && (
        <div className="bar">
          <span role="alert">{exited}</span>
          <button onClick={props.reconnect}>Reconnect</button>
        </div>
      )}
      <div className="tools" onPointerDown={(e) => e.preventDefault()}>
        <button aria-label="Back" onClick={props.back}>
          <ArrowLeft />
        </button>
        <button aria-label="Terminal sessions" onClick={props.sessions}>
          <PanelsTopLeft />
        </button>
        <button
          aria-label="Insert snippet"
          disabled={!ready}
          onClick={props.snippets}
        >
          <Braces />
        </button>
        <button aria-label="Copy selection or current line" onClick={copy}>
          <Copy />
        </button>
        <button
          aria-label="Preview paste"
          disabled={!ready}
          onClick={() =>
            void api
              .readClipboard()
              .then(preview)
              .catch(() => setNotice("Clipboard unavailable"))
          }
        >
          <ClipboardPaste />
        </button>
        <button
          aria-label="Toggle accessory keys"
          aria-pressed={prefs.extra}
          disabled={!ready}
          title={prefs.extra ? "Hide accessory keys" : "Show accessory keys"}
          onClick={() => {
            modifiers();
            props.toggle();
          }}
        >
          {prefs.extra ? <ChevronDown /> : <ChevronUp />}
        </button>
        <button
          aria-label="Show or hide keyboard"
          onClick={() => {
            const t = terminal.current;
            if (!t) return;
            if (t.textarea === document.activeElement) {
              t.blur();
              if (document.documentElement.dataset.imeVisible !== "false")
                return;
            }
            t.focus();
          }}
          disabled={!ready}
        >
          <Keyboard />
        </button>
      </div>
      {active &&
        !paste &&
        prefs.extra &&
        ready &&
        rows
          .slice(
            0,
            prefs.layout === "Compact"
              ? 1
              : prefs.layout === "Advanced"
                ? 3
                : 2,
          )
          .map((keys) => (
            <div className="keys" key={keys[0]}>
              {keys.map((k) => (
                <Key
                  key={k}
                  label={k}
                  onKey={send}
                  pressed={
                    k === "Ctrl"
                      ? pressed.ctrl
                      : k === "Alt"
                        ? pressed.alt
                        : undefined
                  }
                />
              ))}
            </div>
          ))}
      {paste && (
        <div className="overlay">
          <section
            role="dialog"
            aria-label="Review insertion"
            className="sheet"
          >
            <h2>
              Insert into {shell.host.name} · Shell {shell.number}?
            </h2>
            <code>{paste}</code>
            <p>This sends text to the active program without pressing Enter.</p>
            <div className="bar">
              <button onClick={() => setPaste("")}>Cancel</button>
              <button
                onClick={() => {
                  modifiers();
                  terminal.current?.paste(paste);
                  setPaste("");
                  terminal.current?.focus();
                }}
              >
                Insert
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
