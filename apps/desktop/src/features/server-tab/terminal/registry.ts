import { terminalPalette } from "../../appearance/palette";
// xterm instances live here, outside React, so switching tabs/views never
// destroys a terminal or its scrollback (docs/01-ARCHITECTURE.md §5.2).
// Handles SSH terminals and local terminal tabs the same way.
import { Terminal, type IMarker, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { notify } from "../../../stores/notifications";
import { api, asCoreError } from "../../../ipc/api";
import { copyText, readClipboard } from "../../../ipc/clipboard";
import { askConfirm } from "../../../stores/dialogs";
import { useFiles } from "../../../stores/files";
import { useGit } from "../../../stores/git";
import { useHosts } from "../../../stores/hosts";
import { useKeys } from "../../../stores/keys";
import { useTabs, type TerminalSlot } from "../../../stores/tabs";
import { COMPUTER_ID } from "../../local/target";
import { useSessions } from "../../../stores/sessions";
import { useVault } from "../../../stores/vault";
import { useTermUi } from "../../../stores/termui";
import { readOutputLines, readSelection } from "./output";
import { resolveTheme } from "./themes";
import { compileTriggers, scanTerminal } from "./triggers";

export const SCROLLBACK = 10_000;

export interface TermOptions extends Pick<TerminalSlot, "tmuxId" | "mode"> {
  cwd?: string;
  container?: string;
  /** Local terminal tab: id of a shell from `local_shells`. */
  localShell?: string;
}

/** Called on Tab when the current input line is a single word. Return true if handled. */
export type AliasHandler = (ctx: { hostId: string; key: string; alias: string; erase: number }) => boolean;

interface Entry {
  key: string;
  hostId: string;
  opts: TermOptions;
  local: boolean;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  el: HTMLDivElement;
  opened: boolean;
  termId: string | null;
  connecting: boolean;
  exited: boolean;
  lost: boolean;
  blockInput: boolean;
  visible: boolean;
  /** Input typed since the last Enter; null when unknown (arrows, history, completion). */
  lineBuf: string | null;
  /** Input waiting for the channel to open. */
  pending: string;
  /** One IPC write at a time. Never carry buffered input into another channel. */
  writing?: { next: string; bytes: number };
  overflow?: boolean;
  /** Long-command notification: when Enter was pressed and what was typed. */
  cmdStart: number | null;
  cmdText: string | null;
  /** Auto sudo: the command (its `cmdStart`, or `openedAt` for a container shell) already filled once. */
  sudoAutoFor: number | null;
  /** When the channel opened. */
  openedAt: number;
  /** A command queued before the terminal existed ("Run…"): only for the auto-sudo check, so it
   *  does not count as a typed command for long-command notifications. */
  queuedCmd: { text: string; at: number } | null;
  /** Shell integration v2 reports exit codes (OSC 133;D). */
  has133: boolean;
  /** Triggers: where scanning continues (a marker survives scrollback trimming). */
  scanMarker: IMarker | null;
  /** Trigger id → last notification time (one per 30 s). */
  trigNotified: Record<string, number>;
}

const decodeB64 = (b64: string) => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const MAX_INPUT_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
function inputBytes(data: string) {
  if (data.length > MAX_INPUT_BYTES) return Infinity;
  return data.length === 1 && data.charCodeAt(0) < 128 ? 1 : encoder.encode(data).length;
}

const PRINTABLE = /^[^\x00-\x1f\x7f]+$/;
const SUDO_PROMPT = /\[sudo[^\]\n]*\][^\r\n]*:\s*$/;
/** A command line that runs sudo. */
const SUDO_CMD = /(^|[\s;&|(`])sudo(\s|$)/;

const fmtDuration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

function hostAutoReconnect(id: string) {
  return useHosts.getState().hostById(id)?.auto_reconnect === true;
}

class TerminalRegistry {
  private byKey = new Map<string, Entry>();
  private byTermId = new Map<string, Entry>();
  /** Input for terminals whose pane has not mounted yet (e.g. a snippet opening a new terminal). */
  private queued = new Map<string, { hostId: string; text: string }>();
  private aliasHandler: AliasHandler | null = null;
  private utf8 = new TextDecoder();

  constructor() {
    useVault.subscribe((s, prev) => {
      if (prev.status?.unlocked && !s.status?.unlocked) {
        useTermUi.getState().setBroadcast("off", null);
        this.queued.clear();
        for (const e of this.byKey.values()) this.discardUnsent(e);
      }
    });
    useTabs.subscribe((s, prev) => {
      if (s.deferred[COMPUTER_ID] !== prev.deferred[COMPUTER_ID]) this.stopBroadcastFor(COMPUTER_ID);
    });
    // Input queued for a first open belongs to that attempt only. A pane may
    // still be unmounted when its SSH connection fails.
    useSessions.subscribe((s, prev) => {
      if (s.byHost === prev.byHost) return;
      const bc = useTermUi.getState().broadcast;
      if (bc.mode !== "off") {
        for (const { hostId } of this.byTermId.values()) {
          if (s.byHost[hostId]?.state !== prev.byHost[hostId]?.state) this.stopBroadcastFor(hostId);
        }
      }
      const interrupted = (hostId: string) => {
        const state = s.byHost[hostId]?.state;
        return state === "reconnecting" || state === "error" || (prev.byHost[hostId]?.state === "connected" && state !== "connected");
      };
      for (const [key, queued] of this.queued) {
        if (interrupted(queued.hostId)) {
          this.queued.delete(key);
          this.inputRejected();
        }
      }
      for (const entry of this.byKey.values()) {
        if (!entry.local && (entry.pending || entry.writing?.next) && interrupted(entry.hostId)) {
          this.discardUnsent(entry);
          this.inputRejected();
        }
      }
    });
    useKeys.subscribe((s, prev) => {
      if (s.loaded !== prev.loaded || s.app.showThisComputer !== prev.app.showThisComputer) {
        this.stopBroadcastFor(COMPUTER_ID);
      }
      const a = s.terminal;
      const b = prev.terminal;
      if (
        a.fontSize !== b.fontSize ||
        a.fontFamily !== b.fontFamily ||
        a.theme !== b.theme ||
        a.cursorStyle !== b.cursorStyle ||
        a.cursorBlink !== b.cursorBlink ||
        s.customThemes !== prev.customThemes
      )
        this.applyOptions();
    });
    if (typeof window !== "undefined") window.addEventListener("workspace-theme", () => {
      for (const entry of this.byKey.values()) {
        if (!useHosts.getState().hostById(entry.hostId)?.theme) {
          const theme = this.themeFor(entry.hostId);
          entry.term.options.theme = theme;
          entry.el.style.background = theme.background ?? "";
        }
      }
    });
    // A host's own theme may change in the host editor.
    useHosts.subscribe((s, prev) => {
      if (s.hosts !== prev.hosts) this.applyOptions();
    });
  }

  private inputRejected() {
    notify("Terminal input discarded", "SSH was interrupted. Reconnect and submit the command again.");
  }

  private queueBeforeMount(key: string, text: string) {
    if (useVault.getState().status?.unlocked === false) return;
    const owner = Object.entries(useTabs.getState().views).find(([, view]) => view.terminals.some((slot) => slot.key === key));
    if (!owner) return;
    const [hostId] = owner;
    const { byHost, attachIds } = useSessions.getState();
    const state = byHost[hostId]?.state;
    // A terminal can start reconnecting before the SSH watcher notices loss.
    // In that case "connecting" belongs to a tab that already has a lease.
    const firstOpen = !attachIds[hostId] && (!state || state === "idle" || state === "connecting");
    if (hostId !== COMPUTER_ID && state !== "connected" && !firstOpen) {
      this.inputRejected();
      return;
    }
    const combined = (this.queued.get(key)?.text ?? "") + text;
    if (hostId !== COMPUTER_ID && inputBytes(combined) > MAX_INPUT_BYTES) {
      this.queued.delete(key);
      notify("Terminal input too large", "Queued input was discarded. Send less than 1 MiB at a time.");
      return;
    }
    this.queued.set(key, { hostId, text: combined });
  }

  setAliasHandler(h: AliasHandler) {
    this.aliasHandler = h;
  }

  private themeFor(hostId: string): ITheme {
    const { terminal, customThemes } = useKeys.getState();
    const host = useHosts.getState().hostById(hostId);
    if (host?.theme) return resolveTheme(host.theme, customThemes);
    return terminalPalette() ?? resolveTheme(terminal.theme, customThemes);
  }

  private applyOptions() {
    const t = useKeys.getState().terminal;
    for (const e of this.byKey.values()) {
      e.term.options.fontSize = t.fontSize;
      e.term.options.fontFamily = t.fontFamily;
      e.term.options.cursorStyle = t.cursorStyle;
      e.term.options.cursorBlink = t.cursorBlink;
      e.term.options.theme = this.themeFor(e.hostId);
      e.el.style.background = e.term.options.theme.background ?? "";
      this.fit(e.key);
    }
  }

  /** Mount (or re-mount) the terminal for `key` into `container`. Idempotent. */
  attach(key: string, hostId: string, container: HTMLElement, opts: TermOptions) {
    let e = this.byKey.get(key);
    if (!e) {
      e = this.create(key, hostId, opts);
      this.byKey.set(key, e);
    }
    if (e.el.parentElement !== container) container.appendChild(e.el);
    if (!e.opened) {
      e.term.open(e.el);
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        e.term.loadAddon(webgl);
      } catch {
        /* falls back to the DOM renderer */
      }
      e.opened = true;
      this.fit(key);
      void this.connect(e);
    }
  }

  private create(key: string, hostId: string, opts: TermOptions): Entry {
    const prefs = useKeys.getState().terminal;
    const theme = this.themeFor(hostId);
    const term = new Terminal({
      fontFamily: prefs.fontFamily,
      fontSize: prefs.fontSize,
      lineHeight: 1.2,
      cursorBlink: prefs.cursorBlink,
      cursorStyle: prefs.cursorStyle,
      scrollback: SCROLLBACK,
      allowProposedApi: true,
      overviewRulerWidth: 8, // trigger marks in the scrollbar
      theme,
      rightClickSelectsWord: false,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon());
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = "11";

    const el = document.createElement("div");
    el.style.height = "100%";
    el.style.width = "100%";
    el.style.background = theme.background ?? "";

    const entry: Entry = {
      key,
      hostId,
      // Changing the host default affects future tabs, never a recovering shell.
      opts: { ...opts, mode: opts.container ? "standard" : opts.mode ?? useHosts.getState().hostById(hostId)?.terminal_mode ?? "standard" },
      local: !!opts.localShell,
      term,
      fit,
      search,
      el,
      opened: false,
      termId: null,
      connecting: false,
      exited: false,
      lost: false,
      blockInput: !!opts.tmuxId,
      visible: false,
      lineBuf: "",
      pending: opts.tmuxId ? "" : this.queued.get(key)?.text ?? "",
      cmdStart: null,
      cmdText: null,
      sudoAutoFor: null,
      openedAt: 0,
      queuedCmd: null,
      has133: false,
      scanMarker: null,
      trigNotified: {},
    };
    this.queued.delete(key);
    // A command queued before the terminal existed (e.g. "Run…" in a container): auto sudo may answer its prompt.
    if (entry.pending.includes("\r")) {
      const text = entry.pending.split("\r")[0].trim();
      if (text) entry.queuedCmd = { text, at: Date.now() };
    }

    term.onData((data) => {
      if (term.options.disableStdin || useVault.getState().status?.unlocked === false) return;
      if (entry.overflow && data !== "\x03") return;
      if (entry.blockInput && (!entry.exited || entry.lost)) return;
      if (!entry.local && !entry.exited && useSessions.getState().byHost[hostId]?.state !== "connected") return;
      if (entry.exited) {
        if (data === "\r") void this.connect(entry);
        return;
      }
      useTermUi.getState().setSudo(key, false);
      if (data === "\t" && entry.lineBuf && this.aliasHandler && !entry.local) {
        const alias = entry.lineBuf.trim();
        if (alias && !/\s/.test(alias) && this.aliasHandler({ hostId, key, alias, erase: entry.lineBuf.length })) {
          entry.lineBuf = null;
          return;
        }
      }
      if (data.includes("\r")) {
        entry.queuedCmd = null;
        const typed = entry.lineBuf;
        entry.cmdStart = typed === "" ? null : Date.now();
        entry.cmdText = typed?.trim() || null;
      }
      trackLine(entry, data);
      this.send(entry, data);
      this.broadcastFrom(entry, data);
    });
    term.onResize(({ cols, rows }) => {
      if (!entry.termId) return;
      if (entry.local) void api.localTermResize(entry.termId, cols, rows);
      else void api.termResize(entry.termId, cols, rows);
    });

    // OSC 7 (file://host/path) from shell integration → the Files panel can follow `cd`.
    term.parser.registerOscHandler(7, (data) => {
      const m = /^file:\/\/[^/]*(\/.*)$/.exec(data);
      if (m && !entry.local) {
        try {
          useFiles.getState().setTerminalCwd(hostId, decodeURIComponent(m[1]));
        } catch {
          /* malformed escape */
        }
      }
      if (!entry.has133) this.commandFinished(entry, null);
      return true;
    });
    // OSC 133;D;<exit> (shell integration v2) → command finished with exit code.
    term.parser.registerOscHandler(133, (data) => {
      const m = /^D(?:;(-?\d+))?/.exec(data);
      if (m) {
        entry.has133 = true;
        this.commandFinished(entry, m[1] != null ? Number(m[1]) : null);
      }
      return true;
    });

    // Copy on select (debounced while dragging).
    let selTimer: ReturnType<typeof setTimeout> | null = null;
    term.onSelectionChange(() => {
      if (!useKeys.getState().terminal.copyOnSelect) return;
      if (selTimer) clearTimeout(selTimer);
      selTimer = setTimeout(() => {
        if (term.hasSelection() && this.byKey.get(key) === entry) void this.copySelection(key).catch(() => {});
      }, 150);
    });

    // Intercept protected selections before xterm's native copy handler reads them.
    el.addEventListener(
      "copy",
      (ev) => {
        if (!term.hasSelection()) return;
        if (useVault.getState().status?.unlocked === true && readSelection(term) !== null) return;
        ev.preventDefault();
        ev.stopPropagation();
      },
      true,
    );

    // Any native paste (menu, platform shortcut) goes through the same warning.
    el.addEventListener(
      "paste",
      (ev) => {
        const text = ev.clipboardData?.getData("text/plain");
        ev.preventDefault();
        ev.stopPropagation();
        if (text) void this.pasteText(key, text);
      },
      true,
    );

    // Right-click: copy if something is selected, otherwise paste.
    el.addEventListener("contextmenu", (ev) => {
      if (!useKeys.getState().terminal.rightClickPastes) return;
      ev.preventDefault();
      if (term.hasSelection()) {
        void this.copySelection(key);
        term.clearSelection();
      } else {
        void this.pasteFromClipboard(key);
      }
    });

    return entry;
  }

  private canInput(e: Entry) {
    if (useVault.getState().status?.unlocked === false) return false;
    if (e.hostId === COMPUTER_ID) {
      const { loaded, app } = useKeys.getState();
      if (!loaded || !app.showThisComputer || useTabs.getState().deferred[COMPUTER_ID]) return false;
    }
    return !e.term.options.disableStdin && (e.local || useSessions.getState().byHost[e.hostId]?.state === "connected");
  }

  private discardUnsent(e: Entry) {
    if (e.writing) e.writing.next = "";
    if (e.pending || e.writing) {
      e.pending = "";
      e.queuedCmd = null;
      e.cmdStart = null;
      e.cmdText = null;
      e.lineBuf = null;
    }
  }

  private overflow(e: Entry) {
    this.stopBroadcastFor(e.hostId);
    this.discardUnsent(e);
    e.queuedCmd = null;
    e.cmdStart = null;
    e.cmdText = null;
    e.lineBuf = null;
    e.overflow = true;
    e.term.write("\r\n[Input buffer full. Input discarded. Press Ctrl+C to interrupt and resume typing.]\r\n");
  }

  private write(e: Entry, data: string) {
    if (!e.termId || !this.canInput(e) || !data) return;
    if (e.local) {
      void api.localTermWrite(e.termId, data);
      return;
    }
    if (e.overflow && data !== "\x03") return;
    const bytes = inputBytes(data);
    if (bytes + (e.writing?.bytes ?? 0) > MAX_INPUT_BYTES) {
      this.overflow(e);
      return;
    }
    if (e.writing) {
      e.writing.next += data;
      e.writing.bytes += bytes;
      return;
    }

    const id = e.termId;
    const clearingOverflow = e.overflow;
    const write = { next: "", bytes };
    e.writing = write;
    void api.termWrite(id, data).then(() => {
      if (e.writing !== write) return;
      e.writing = undefined;
      if (clearingOverflow) {
        this.stopBroadcastFor(e.hostId);
        e.overflow = false;
      }
      if (write.next) this.write(e, write.next);
    }, (error) => {
      if (e.writing !== write) return;
      e.writing = undefined;
      const failure = asCoreError(error);
      if (failure.message === "terminal input queue is full") this.overflow(e);
      else if (failure.kind !== "not_found") notify("Terminal write failed", "Check the terminal before trying again.");
    });
  }

  private send(e: Entry, data: string) {
    if (e.term.options.disableStdin) return;
    if (e.termId) this.write(e, data);
    else if (!e.blockInput) {
      if (!e.local && inputBytes(e.pending + data) > MAX_INPUT_BYTES) this.overflow(e);
      else if (!e.overflow) e.pending += data;
    }
  }

  private inBroadcastScope(hostId: string) {
    const { mode, hostId: selected } = useTermUi.getState().broadcast;
    return mode === "all" || (mode === "tab" && selected === hostId);
  }

  // A new or reconnected shell must never silently inherit a broadcast.
  private stopBroadcastFor(hostId: string) {
    if (this.inBroadcastScope(hostId)) useTermUi.getState().setBroadcast("off", null);
  }

  private broadcastMember(e: Entry) {
    return e.termId && !e.exited && !e.blockInput && !e.overflow && this.inBroadcastScope(e.hostId) && this.canInput(e);
  }

  private broadcastFrom(src: Entry, data: string) {
    if (!this.broadcastMember(src)) return;
    for (const e of this.byTermId.values()) {
      if (e !== src && this.broadcastMember(e)) this.write(e, data);
    }
  }

  broadcastRecipients(): { key: string; hostId: string }[] {
    const recipients = [];
    for (const e of this.byTermId.values()) {
      if (this.broadcastMember(e)) recipients.push({ key: e.key, hostId: e.hostId });
    }
    return recipients;
  }

  broadcastTargets(): number {
    return this.broadcastRecipients().length;
  }

  private commandFinished(e: Entry, code: number | null) {
    const started = e.cmdStart;
    e.cmdStart = null;
    e.cmdText = null;
    if (started == null) return;
    if (!e.local && !e.opts.container) useGit.getState().invalidate(e.hostId);
    const prefs = useKeys.getState().terminal;
    const took = Date.now() - started;
    if (!prefs.notifyLongCommands || took < prefs.notifyAfterSec * 1000) return;
    if (document.hasFocus() && e.visible) return; // you're looking at it
    const where = e.local ? "this computer" : (useHosts.getState().hostById(e.hostId)?.name ?? "server");
    const status = code == null ? "Finished" : code === 0 ? "✓ Finished" : `✗ Failed (exit ${code})`;
    void notify(`${status} on ${where}`, `Command finished after ${fmtDuration(took)}. Open the terminal for details.`);
  }

  private async connect(e: Entry) {
    if (e.connecting || e.termId) return;
    const recovering = e.lost;
    e.connecting = true;
    e.exited = false;
    try {
      const mode = e.opts.mode;
      if (!e.local && !e.opts.container && !e.opts.tmuxId && mode !== "standard") {
        const rows = await api.tmuxSessions(e.hostId, {
          action: "create", cols: e.term.cols, rows: e.term.rows, cwd: e.opts.cwd ?? null,
        });
        if (this.byKey.get(e.key) !== e) return;
        if (rows === null && mode === "automatic") {
          e.opts.mode = "standard";
          e.term.write("\r\n[tmux unavailable. Using standard SSH.]\r\n");
          useTabs.getState().updateTerminal(e.hostId, e.key, { mode: "standard" });
        } else {
          if (!rows?.length) throw new Error("Install tmux on this server or open a standard SSH terminal.");
          const session = rows[0];
          e.opts.tmuxId = session.id;
          useTabs.getState().updateTerminal(e.hostId, e.key, { mode: "persistent", tmuxId: session.id, title: session.name });
        }
      }
      const termId = e.local
        ? await api.localTermOpen(e.opts.localShell!, e.term.cols, e.term.rows, e.opts.cwd, e.opts.container)
        : await api.termOpen({
            host_id: e.hostId,
            tmux_id: e.opts.tmuxId ?? null,
            cols: e.term.cols,
            rows: e.term.rows,
            cwd: e.opts.cwd ?? null,
            container: e.opts.container ?? null,
            log: !!useHosts.getState().hostById(e.hostId)?.log_session || useKeys.getState().app.logSessions,
          });
      if (this.byKey.get(e.key) !== e) {
        if (e.local) void api.localTermClose(termId);
        else void api.termClose(termId); // disposed while opening
        return;
      }
      this.stopBroadcastFor(e.hostId);
      e.termId = termId;
      e.lost = false;
      e.blockInput = false;
      if (recovering && !e.opts.tmuxId) {
        e.term.write("\r\n[New SSH shell. Previous command outcome unknown.]\r\n");
      }
      e.lineBuf = "";
      e.openedAt = Date.now();
      this.byTermId.set(termId, e);
      if (!e.local) {
        void api.termReady(termId).catch(() => this.onExit(termId, null, "terminal startup failed"));
        if (e.termId !== termId) return;
      }
      if (e.pending) {
        const p = e.pending;
        e.pending = "";
        this.write(e, p);
      }
    } catch (err) {
      if (this.byKey.get(e.key) !== e) return;
      const ce = asCoreError(err);
      e.exited = true;
      e.lost = !e.local && ce.kind === "ssh" && hostAutoReconnect(e.hostId) &&
        (!!e.opts.tmuxId || e.opts.mode === "standard");
      if (!e.local) this.clearInput(e);
      const action = e.lost ? "Waiting for SSH or tab activation to retry" : "Press Enter to retry";
      e.term.write(`\r\n\x1b[31m${ce.message}\x1b[0m\r\n\x1b[90m${action}\x1b[0m\r\n`);
    } finally {
      e.connecting = false;
    }
  }

  async markEventGap() {
    const channels = [...this.byTermId.keys()];
    if (!channels.length) return;
    for (const entry of this.byTermId.values()) {
      entry.term.write("\r\n\x1b[33m[Output gap: application events were missed. Refresh the terminal display if needed.]\x1b[0m\r\n");
    }
    // Only reconcile IDs that existed before the snapshot. A replacement shell
    // can open while IPC is pending, and a clean exit must never auto-restart.
    const status = await api.termStatus().catch(() => null);
    if (!status) return;
    const active = new Set(status.active);
    const retryable = new Set(status.retryable);
    for (const id of channels) {
      if (!active.has(id)) this.onExit(id, null, retryable.has(id) ? "connection lost" : "exit status unknown");
    }
  }

  onData(termId: string, b64: string) {
    const e = this.byTermId.get(termId);
    if (!e) return;
    const bytes = decodeB64(b64);
    e.term.write(bytes, () => this.runTriggers(e));
    if (!e.local) {
      // "[sudo] password for deploy:" → filled by itself with auto sudo, else offer to fill it from the vault.
      const tail = this.utf8.decode(bytes.length > 400 ? bytes.subarray(bytes.length - 400) : bytes);
      if (SUDO_PROMPT.test(tail)) this.sudoPrompt(e);
      else if (tail.trim()) useTermUi.getState().setSudo(e.key, false);
    }
  }

  /** Highlight new lines that match a trigger; notify when you are elsewhere. */
  private runTriggers(e: Entry) {
    const prefs = useKeys.getState().terminal;
    if (!prefs.highlightTriggers) return;
    const triggers = compileTriggers(prefs.triggers);
    if (!triggers.length) return;
    const buf = e.term.buffer.active;
    const from = e.scanMarker && !e.scanMarker.isDisposed ? e.scanMarker.line : buf.baseY;
    const next = scanTerminal(e.term, from, triggers, (c) => {
      if (!c.t.notify || (document.hasFocus() && e.visible)) return;
      const now = Date.now();
      if (now - (e.trigNotified[c.t.id] ?? 0) < 30_000) return;
      e.trigNotified[c.t.id] = now;
      const where = e.local ? "this computer" : (useHosts.getState().hostById(e.hostId)?.name ?? "server");
      void notify(`Trigger on ${where}`, "A terminal trigger matched. Open the terminal for details.");
    });
    if (!e.scanMarker || e.scanMarker.isDisposed || e.scanMarker.line !== next) {
      e.scanMarker?.dispose();
      e.scanMarker = e.term.registerMarker(next - (buf.baseY + buf.cursorY)) ?? null;
    }
  }

  private clearInput(e: Entry) {
    e.blockInput = true;
    e.writing = undefined;
    e.overflow = false;
    e.pending = "";
    e.queuedCmd = null;
    e.cmdStart = null;
    e.cmdText = null;
    e.lineBuf = null;
    e.has133 = false;
    e.sudoAutoFor = null;
  }

  private recover(e: Entry) {
    if (e.lost && e.visible && useVault.getState().status?.unlocked !== false && hostAutoReconnect(e.hostId) &&
        useSessions.getState().byHost[e.hostId]?.state === "connected") {
      void this.connect(e);
    }
  }

  onExit(termId: string, code: number | null, reason: string | null) {
    const e = this.byTermId.get(termId);
    if (!e) return;
    this.stopBroadcastFor(e.hostId);
    this.byTermId.delete(termId);
    e.termId = null;
    e.exited = true;
    useTermUi.getState().setSudo(e.key, false);
    if (!e.local) {
      this.clearInput(e);
      e.lost = code == null && (reason === "connection lost" || reason === "write failed") && hostAutoReconnect(e.hostId);
      if (e.lost) {
        e.term.write("\r\n[Connection lost. Waiting to reconnect…]\r\n");
        this.recover(e);
        return;
      }
    }
    const why = reason ?? (code != null ? `exit ${code}` : "closed");
    e.term.write(`\r\n\x1b[90m[${e.local ? "shell" : "session"} ended: ${why} — press Enter to start again]\x1b[0m\r\n`);
  }

  // ------------------------------------------------------------ input helpers

  /** Type text at the prompt without pressing Enter (bracketed paste when the shell supports it). */
  typeText(key: string, text: string) {
    const e = this.byKey.get(key);
    if (e && !this.canInput(e)) return;
    if (e?.termId) {
      // xterm emits onData for a targeted paste. Keep it and the next Enter local to this pane.
      this.stopBroadcastFor(e.hostId);
      e.term.paste(text);
      e.lineBuf = null;
    } else if (e) {
      this.send(e, text);
    } else {
      this.queueBeforeMount(key, text);
    }
  }

  /** Send raw input (custom keys / macros). */
  sendRaw(key: string, data: string) {
    const e = this.byKey.get(key);
    if (!e || !this.canInput(e) || e.blockInput) return;
    if (e.overflow && data !== "\x03") return;
    trackLine(e, data);
    this.send(e, data);
    this.broadcastFrom(e, data);
  }

  /** Type a command and press Enter. */
  runCommand(key: string, command: string) {
    const raw = command.replace(/\r?\n/g, "\r") + "\r";
    const e = this.byKey.get(key);
    if (e) {
      if (!this.canInput(e) || e.blockInput || e.overflow) return;
      e.cmdStart = Date.now();
      e.cmdText = command.split("\n")[0];
      this.send(e, raw);
      e.lineBuf = "";
    } else {
      this.queueBeforeMount(key, raw);
    }
  }

  /** Erase `erase` characters before the cursor, then type `text` (alias expansion). */
  replaceInput(key: string, erase: number, text: string) {
    const e = this.byKey.get(key);
    if (!e) return;
    if (erase > 0) this.send(e, "\x7f".repeat(erase));
    this.typeText(key, text);
  }

  /**
   * Auto sudo fills only a prompt that sudo itself is expected to show: once per command line
   * that ran sudo, or once right after a container shell opened with `sudo docker exec`. Anything
   * else (e.g. a program inside a container printing a look-alike prompt) gets the button only.
   * Rust then checks that auto sudo is on for this server and limits fills per terminal.
   */
  private sudoPrompt(e: Entry) {
    const termId = e.termId;
    if (!termId) return;
    const offer = () => {
      if (e.termId === termId) useTermUi.getState().setSudo(e.key, true);
    };
    // sudo asks right away; a prompt long after the command started is not trusted.
    const recent = (at: number | null) => at != null && at > 0 && Date.now() - at < 20_000;
    const cmd = e.cmdStart != null ? { text: e.cmdText, at: e.cmdStart } : e.queuedCmd;
    const owner = e.opts.container
      ? (recent(e.openedAt) ? e.openedAt : null)
      : (cmd && recent(cmd.at) && cmd.text && SUDO_CMD.test(cmd.text) ? cmd.at : null);
    if (owner == null || e.sudoAutoFor === owner) return offer();
    e.sudoAutoFor = owner;
    void api.termSudoAuto(termId).then((filled) => { if (!filled) offer(); }, offer);
  }

  async sudoFill(key: string) {
    const e = this.byKey.get(key);
    if (!e?.termId || e.local || e.term.options.disableStdin || !useTermUi.getState().sudoPrompt[key]) return;
    useTermUi.getState().setSudo(key, false);
    try {
      await api.termSudoFill(e.termId);
    } catch (err) {
      e.term.write(`\r\n\x1b[33m${asCoreError(err).message}\x1b[0m\r\n`);
    }
    e.term.focus();
  }

  // ---------------------------------------------------------------- clipboard

  outputSnapshot(key: string) {
    const entry = this.byKey.get(key);
    const workspace = useVault.getState().status;
    if (!entry?.opened || !entry.el.isConnected || !workspace?.unlocked) return null;
    const term = entry.term;
    const buffer = term.buffer.active;
    const selection = readSelection(term);
    // A direct copy only needs the selected rows, even with full scrollback.
    const output = selection ? undefined : readOutputLines(buffer, term.cols);
    return {
      selection: selection ?? "",
      concealedSelection: selection === null,
      lines: output?.lines ?? [],
      cursorLine: output?.cursorLine,
      visible: selection ? "" : readOutputLines(buffer, term.cols, buffer.viewportY, buffer.viewportY + term.rows).lines.join("\n"),
      isCurrent: () => this.byKey.get(key) === entry && entry.el.isConnected && useVault.getState().status === workspace,
    };
  }

  hasSelection(key: string): boolean {
    return !!this.byKey.get(key)?.term.hasSelection();
  }

  async copySelection(key: string): Promise<boolean> {
    const e = this.byKey.get(key);
    if (!e || !useVault.getState().status?.unlocked) return false;
    const sel = readSelection(e.term);
    if (!sel) return false;
    await copyText(sel);
    return true;
  }

  async pasteFromClipboard(key: string) {
    const workspace = useVault.getState().status;
    const source = this.byKey.get(key);
    const channel = source?.termId;
    if (!workspace?.unlocked || !source || source.blockInput) return;
    let text: string | null = null;
    try {
      text = await readClipboard();
    } catch (err) {
      if (useVault.getState().status !== workspace) return;
      this.byKey.get(key)?.term.write(`\r\n\x1b[33m${(err as Error).message}\x1b[0m\r\n`);
      text = null;
    }
    if (text && useVault.getState().status === workspace && this.byKey.get(key) === source && source.termId === channel) {
      await this.pasteText(key, text);
    }
  }

  /** Paste with the multi-line warning (docs/03 §3.4). */
  async pasteText(key: string, text: string) {
    const workspace = useVault.getState().status;
    const e = this.byKey.get(key);
    if (!workspace?.unlocked || !e || !text || e.blockInput) return;
    const channel = e.termId;
    const normalized = text.replace(/\r\n?/g, "\n");
    const lines = normalized.replace(/\n+$/, "").split("\n");
    if (lines.length > 1 && useKeys.getState().terminal.warnMultilinePaste) {
      const host = useHosts.getState().hostById(e.hostId);
      const prod = host?.env_label === "prod";
      const ok = await askConfirm({
        title: `Paste ${lines.length} lines into ${host?.name ?? "this terminal"}?`,
        body: prod ? "This is a PRODUCTION server. Each line may run as a separate command." : "Each line may run as a separate command.",
        preview: normalized.length > 4000 ? `${normalized.slice(0, 4000)}\n…` : normalized,
        confirmLabel: `Paste ${lines.length} lines`,
        danger: prod,
      });
      if (useVault.getState().status !== workspace) return;
      if (!ok) {
        e.term.focus();
        return;
      }
    }
    if (this.byKey.get(key) !== e || e.termId !== channel || e.blockInput) return;
    e.term.paste(normalized);
    e.lineBuf = null;
    e.term.focus();
  }

  // --------------------------------------------------------------- find

  find(key: string, q: string, opts: ISearchOptions & { backwards?: boolean } = {}): boolean {
    const e = this.byKey.get(key);
    if (!e || !q) return false;
    const o: ISearchOptions = {
      ...opts,
      decorations: { matchOverviewRuler: "#F2BA45", activeMatchColorOverviewRuler: "#8AB4FF", matchBackground: "#4A5570", activeMatchBackground: "#34507E" },
    };
    return opts.backwards ? e.search.findPrevious(q, o) : e.search.findNext(q, o);
  }

  clearFind(key: string) {
    const e = this.byKey.get(key);
    e?.search.clearDecorations();
    e?.term.clearSelection();
  }

  // ------------------------------------------------------------------- misc

  clearSelection(key: string) {
    this.byKey.get(key)?.term.clearSelection();
  }

  selectAll(key: string) {
    this.byKey.get(key)?.term.selectAll();
  }

  clear(key: string) {
    this.byKey.get(key)?.term.clear();
  }

  reset(key: string) {
    this.byKey.get(key)?.term.reset();
  }

  scroll(key: string, how: "top" | "bottom" | "pageUp" | "pageDown" | "lineUp" | "lineDown") {
    const t = this.byKey.get(key)?.term;
    if (!t) return;
    if (how === "top") t.scrollToTop();
    else if (how === "bottom") t.scrollToBottom();
    else if (how === "pageUp") t.scrollPages(-1);
    else if (how === "pageDown") t.scrollPages(1);
    else if (how === "lineUp") t.scrollLines(-1);
    else t.scrollLines(1);
  }

  isExited(key: string): boolean {
    return !!this.byKey.get(key)?.exited;
  }

  reconnect(key: string) {
    const e = this.byKey.get(key);
    if (e && e.exited) void this.connect(e);
  }

  setVisible(key: string, v: boolean) {
    const e = this.byKey.get(key);
    if (!e) return;
    e.visible = v;
    if (v) this.recover(e);
  }

  setInputBlocked(key: string, blocked: boolean) {
    const entry = this.byKey.get(key);
    if (entry && !!entry.term.options.disableStdin !== blocked) {
      this.stopBroadcastFor(entry.hostId);
      entry.term.options.disableStdin = blocked;
    }
  }

  fit(key: string) {
    const e = this.byKey.get(key);
    if (!e || !e.opened || !e.el.isConnected || e.el.clientWidth === 0) return;
    try {
      e.fit.fit();
    } catch {
      /* not visible yet */
    }
  }

  focus(key: string) {
    this.byKey.get(key)?.term.focus();
  }

  /** The terminal key whose DOM contains `node` (used to know if a terminal has focus). */
  keyForElement(node: Element | null): string | null {
    if (!node) return null;
    for (const e of this.byKey.values()) if (e.el.contains(node)) return e.key;
    return null;
  }

  dispose(key: string) {
    const e = this.byKey.get(key);
    this.queued.delete(key);
    if (!e) return;
    this.byKey.delete(key);
    this.clearInput(e);
    if (e.termId) {
      this.stopBroadcastFor(e.hostId);
      this.byTermId.delete(e.termId);
      if (e.local) void api.localTermClose(e.termId);
      else void api.termClose(e.termId);
    }
    e.term.dispose();
    e.el.remove();
  }

  disposeHost(hostId: string) {
    for (const [key, queued] of this.queued) if (queued.hostId === hostId) this.queued.delete(key);
    for (const [k, e] of [...this.byKey]) if (e.hostId === hostId) this.dispose(k);
  }
}

/** Best-effort mirror of the current input line, for alias + Tab. */
function trackLine(e: Entry, data: string) {
  if (data === "\r" || data === "\x03" || data === "\x15" || data === "\x04") e.lineBuf = "";
  else if (data === "\x7f" || data === "\b") e.lineBuf = e.lineBuf === null ? null : e.lineBuf.slice(0, -1);
  else if (PRINTABLE.test(data)) e.lineBuf = e.lineBuf === null || e.lineBuf.length + data.length > MAX_INPUT_BYTES ? null : e.lineBuf + data;
  else e.lineBuf = null; // escape sequences (arrows, history), Tab completion, multi-line input
}

export const terminalRegistry = new TerminalRegistry();
