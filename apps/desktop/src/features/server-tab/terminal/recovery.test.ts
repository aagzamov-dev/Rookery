// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { emptyHost, useHosts } from "../../../stores/hosts";
import { useTermUi } from "../../../stores/termui";
import { useKeys } from "../../../stores/keys";
import { COMPUTER_ID } from "../../local/target";
import { useSessions } from "../../../stores/sessions";
import { useTabs } from "../../../stores/tabs";
import { useNotifications } from "../../../stores/notifications";
import { useDialogs } from "../../../stores/dialogs";
import { useVault } from "../../../stores/vault";
import { readSelection } from "./output";
import { terminalRegistry as registry, type TermOptions } from "./registry";

const ipc = vi.hoisted(() => ({
  clipboardRead: vi.fn<() => Promise<string>>(),
  localTermOpen: vi.fn(async () => "local"),
  localTermClose: vi.fn(async () => {}),
  localTermWrite: vi.fn(async () => {}),
  termOpen: vi.fn(async (_req: { tmux_id: string | null }) => "channel"),
  tmuxSessions: vi.fn(),
  termStatus: vi.fn(),
  termReady: vi.fn(async () => {}),
  termClose: vi.fn(async () => {}),
  termWrite: vi.fn(async (_id: string, _data: string) => {}),
}));
const hasSelection = vi.hoisted(() => vi.fn(() => false));
vi.mock("../../../ipc/api", () => ({ api: ipc, asCoreError: (e: Error) => e }));
vi.mock("./output", async (importOriginal) => {
  const output = await importOriginal<typeof import("./output")>();
  return { ...output, readSelection: vi.fn(output.readSelection) };
});
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    unicode = {};
    options = { disableStdin: false };
    parser = { registerOscHandler() {} };
    open(wrapper: HTMLElement) { wrapper.appendChild(document.createElement("textarea")); }
    loadAddon() {}
    onResize() {}
    onSelectionChange() {}
    hasSelection = hasSelection;
    private input?: (data: string) => void;
    onData(handler: (data: string) => void) { this.input = handler; }
    paste(data: string) { this.input?.(data); }
    focus() {}
    dispose() {}
    write() {}
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {}
  },
}));
async function open(auto = true, options: TermOptions = {}) {
  useHosts.setState({ hosts: [{ ...emptyHost(null), id: "h", auto_reconnect: auto, terminal_mode: "standard" }] });
  useSessions.getState().setInfo({ host_id: "h", state: "connected", leases: 1, error: null, latency_ms: 5 });
  const container = document.createElement("div");
  registry.attach("k", "h", container, options);
  registry.setVisible("k", true);
  await vi.waitFor(() => expect(ipc.termOpen).toHaveBeenCalledTimes(1));
  return container;
}
afterEach(() => {
  registry.dispose("k");
  vi.clearAllMocks();
});

const unlocked = { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 };

it.each([
  { label: "concealed terminal text", selection: null, workspaceUnlocked: true, blocked: true },
  { label: "terminal text while locked", selection: "visible", workspaceUnlocked: false, blocked: true },
  { label: "terminal text before vault status loads", selection: "visible", workspaceUnlocked: null, blocked: true },
  { label: "visible terminal text", selection: "visible", workspaceUnlocked: true, blocked: false },
  { label: "no terminal selection while locked", selection: "", workspaceUnlocked: false, blocked: false },
])("handles native copy of $label", async ({ selection, workspaceUnlocked, blocked }) => {
  const container = await open();
  const target = container.querySelector("textarea");
  if (!target) throw new Error("Expected the terminal input element");
  const nativeCopy = vi.fn();
  target.addEventListener("copy", nativeCopy);
  useVault.setState({ status: workspaceUnlocked === null ? null : { ...unlocked, unlocked: workspaceUnlocked } });
  hasSelection.mockReturnValueOnce(selection !== "");
  vi.mocked(readSelection).mockReturnValueOnce(selection);

  try {
    const event = new Event("copy", { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(blocked);
    expect(nativeCopy).toHaveBeenCalledTimes(blocked ? 0 : 1);
  } finally {
    hasSelection.mockReset();
    vi.mocked(readSelection).mockReset();
    useVault.setState({ status: null });
  }
});

it.each([false, true])("drops clipboard data read across a vault lock (unlocked again: %s)", async (again) => {
  await open();
  useVault.getState().setStatus(unlocked);
  let deliver!: (text: string) => void;
  ipc.clipboardRead.mockImplementationOnce(() => new Promise<string>((resolve) => { deliver = resolve; }));
  try {
    const paste = registry.pasteFromClipboard("k");
    useVault.getState().markLocked();
    if (again) useVault.getState().setStatus({ ...unlocked });
    deliver("old command");
    await paste;
    expect(ipc.termWrite).not.toHaveBeenCalled();

    useVault.getState().setStatus({ ...unlocked });
    ipc.clipboardRead.mockResolvedValueOnce("new paste");
    await registry.pasteFromClipboard("k");
    expect(ipc.termWrite).toHaveBeenCalledExactlyOnceWith("channel", "new paste");
  } finally {
    useVault.setState({ status: null });
  }
});

it("requires a new multiline paste after locking while its confirmation is open", async () => {
  await open();
  const { terminal } = useKeys.getState();
  useKeys.setState({ terminal: { ...terminal, warnMultilinePaste: true } });
  useVault.getState().setStatus(unlocked);
  try {
    const paste = registry.pasteText("k", "first\nsecond\n");
    const dialog = useDialogs.getState().current;
    if (dialog?.kind !== "confirm") throw new Error("Expected a paste confirmation");
    useVault.getState().markLocked();
    useVault.getState().setStatus({ ...unlocked });
    dialog.resolve(true);
    useDialogs.getState().done();
    await paste;
    expect(ipc.termWrite).not.toHaveBeenCalled();
  } finally {
    useVault.setState({ status: null });
    useKeys.setState({ terminal });
  }
});

it("reopens a lost terminal once when selected without replaying offline commands", async () => {
  await open();
  registry.setVisible("k", false);
  registry.onExit("channel", null, "connection lost");
  registry.runCommand("k", "deploy");
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  registry.setVisible("k", true);
  registry.setVisible("k", true);
  await vi.waitFor(() => expect(ipc.termOpen).toHaveBeenCalledTimes(2));
  expect(ipc.termWrite).not.toHaveBeenCalled();
});
it("recovers if SSH came back before the exit arrived", async () => {
  await open();
  registry.onExit("channel", null, "connection lost");
  await vi.waitFor(() => expect(ipc.termOpen).toHaveBeenCalledTimes(2));
});
it.each([true, false])("leaves intentional exits alone with auto=%s", async (auto) => {
  await open(auto);
  registry.onExit("channel", 0, null);
  registry.setVisible("k", true);
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
});

it("waits for the connected pane before reattaching the same tmux ID after sleep", async () => {
  ipc.tmuxSessions.mockResolvedValueOnce([{ id: "112-100-$5", name: "deploy" }]);
  await open(true, { mode: "persistent" });
  registry.setVisible("k", false);
  useSessions.setState({ byHost: {} });
  registry.onExit("channel", null, "write failed");
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  useSessions.getState().setInfo({ host_id: "h", state: "connected", leases: 1, error: null, latency_ms: 2 });
  registry.setVisible("k", true);
  await vi.waitFor(() => expect(ipc.termOpen).toHaveBeenCalledTimes(2));
  expect(ipc.tmuxSessions).toHaveBeenCalledTimes(1);
  expect(ipc.termOpen.mock.calls.map(([req]) => req.tmux_id)).toEqual(["112-100-$5", "112-100-$5"]);
});

it("does not recreate a missing saved session or send its pending input", async () => {
  ipc.termOpen.mockRejectedValueOnce(new Error("Session no longer exists"));
  registry.runCommand("k", "deploy");
  await open(true, { tmuxId: "112-100-$5" });
  registry.setVisible("k", true);
  registry.reconnect("k");
  await vi.waitFor(() => expect(ipc.termOpen).toHaveBeenCalledTimes(2));
  expect(ipc.termWrite).not.toHaveBeenCalled();
  expect(ipc.tmuxSessions).not.toHaveBeenCalled();
});

it("falls back only when automatic mode detects no tmux", async () => {
  ipc.tmuxSessions.mockResolvedValueOnce(null);
  await open(true, { mode: "automatic" });
  expect(ipc.termOpen.mock.calls[0][0].tmux_id).toBeNull();
  registry.onExit("channel", null, "connection lost");
  expect(ipc.tmuxSessions).toHaveBeenCalledTimes(1);
});

it("keeps container shells on standard SSH", async () => {
  await open(true, { mode: "persistent", container: "web" });
  expect(ipc.tmuxSessions).not.toHaveBeenCalled();
  expect(ipc.termOpen.mock.calls[0][0].tmux_id).toBeNull();
});

it("does not reconnect after a network failure if disabled", async () => {
  await open(false);
  registry.onExit("channel", null, "connection lost");
  registry.setVisible("k", true);
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
});

it("registers a terminal before releasing initial output and exit events", async () => {
  ipc.termReady.mockImplementationOnce(async () => registry.onExit("channel", 0, null));
  await open();
  expect(registry.isExited("k")).toBe(true);
});

it("retains recovery eligibility when a channel open fails before the host watcher detects loss", async () => {
  await open();
  ipc.termOpen.mockRejectedValueOnce({ kind: "ssh", message: "transport closed" });
  registry.onExit("channel", null, "connection lost");
  await vi.waitFor(() => expect(registry.isExited("k")).toBe(true));
  expect(ipc.termOpen).toHaveBeenCalledTimes(2);
  registry.setVisible("k", false);
  registry.setVisible("k", true);
  expect(ipc.termOpen).toHaveBeenCalledTimes(3);
});

it("does not replace a cleanly exited shell when the last write fails before TermExit", async () => {
  await open();
  ipc.termWrite.mockRejectedValueOnce({ kind: "not_found", message: "terminal closed" });
  registry.sendRaw("k", "x");
  await Promise.resolve();
  registry.onExit("channel", 0, null);
  registry.setVisible("k", true);
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  expect(registry.isExited("k")).toBe(true);
});

it.each(["reconnecting", "error", "connecting again", "lost after queuing", "first connection"] as const)(
  "handles commands and paste before a terminal mounts (%s)",
  async (scenario) => {
    useTabs.setState({ tabs: [], views: {}, deferred: {} });
    useTabs.getState().openServer("h");
    const key = useTabs.getState().addTerminal("h", { mode: "standard" })!;
    const info = { host_id: "h", leases: 1, error: null, latency_ms: null };
    const setState = (state: "connected" | "reconnecting" | "error" | "connecting") =>
      useSessions.getState().setInfo({ ...info, state });
    useSessions.setState({ attachIds: scenario === "connecting again" ? { h: "lease" } : {} });
    if (scenario === "first connection" || scenario === "connecting again") setState("connecting");
    else setState(scenario === "lost after queuing" ? "connected" : scenario);
    useNotifications.getState().clear();
    try {
      registry.runCommand(key, "deploy");
      registry.typeText(key, "next");
      if (scenario === "lost after queuing") setState("reconnecting");
      setState("connected");
      registry.attach(key, "h", document.createElement("div"), { mode: "standard" });
      await vi.waitFor(() => expect(ipc.termReady).toHaveBeenCalledTimes(1));
      if (scenario === "first connection") {
        expect(ipc.termWrite).toHaveBeenCalledExactlyOnceWith("channel", "deploy\rnext");
      } else {
        expect(ipc.termWrite).not.toHaveBeenCalled();
        expect(useNotifications.getState().items.length).toBeGreaterThan(0);
      }
    } finally {
      registry.dispose(key);
      useSessions.setState({ attachIds: {} });
      useTabs.setState({ tabs: [], views: {} });
    }
  },
);

it("rejects offline input while the initial channel is still opening", async () => {
  let finish!: (id: string) => void;
  ipc.termOpen.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
  await open();
  const info = useSessions.getState().byHost.h;
  useSessions.getState().setInfo({ ...info, state: "reconnecting" });
  registry.runCommand("k", "deploy");
  registry.typeText("k", "next");
  useSessions.getState().setInfo(info);
  finish("channel");
  await vi.waitFor(() => expect(ipc.termReady).toHaveBeenCalledOnce());
  expect(ipc.termWrite).not.toHaveBeenCalled();
});

it("keeps a targeted snippet paste and its following Enter on one terminal", async () => {
  await open();
  try {
    registry.attach("other", "local-tab", document.createElement("div"), { localShell: "sh" });
    await vi.waitFor(() => expect(ipc.localTermOpen).toHaveBeenCalledOnce());
    useTermUi.getState().setBroadcast("all", "h");
    registry.typeText("k", "target only");
    expect(ipc.termWrite).toHaveBeenCalledExactlyOnceWith("channel", "target only");
    expect(ipc.localTermWrite).not.toHaveBeenCalled();
    expect(useTermUi.getState().broadcast.mode).toBe("off");
    registry.sendRaw("k", "\r");
    expect(ipc.localTermWrite).not.toHaveBeenCalled();
  } finally {
    useTermUi.getState().setBroadcast("off", null);
    registry.dispose("other");
  }
});

it("stops broadcasting when a new shell joins and requires explicit re-enrollment", async () => {
  await open();
  useTermUi.getState().setBroadcast("all", "h");
  try {
    registry.attach("other", "local-tab", document.createElement("div"), { localShell: "sh" });
    await vi.waitFor(() => expect(ipc.localTermOpen).toHaveBeenCalledOnce());
    registry.sendRaw("k", "one");
    expect(ipc.localTermWrite).not.toHaveBeenCalled();
    expect(useTermUi.getState().broadcast.mode).toBe("off");
    useTermUi.getState().setBroadcast("all", "h");
    registry.sendRaw("k", "two");
    expect(ipc.localTermWrite).toHaveBeenCalledExactlyOnceWith("local", "two");
    registry.sendRaw("other", "three");
    // Writes to one channel are serialized and adjacent input may share an IPC call.
    await vi.waitFor(() => expect(ipc.termWrite.mock.calls).toEqual([["channel", "one"], ["channel", "twothree"]]));
    registry.onExit("channel", 0, null);
    expect(useTermUi.getState().broadcast.mode).toBe("off");
  } finally {
    useTermUi.getState().setBroadcast("off", null);
    registry.dispose("other");
  }
});

it("excludes paused computer terminals from the broadcast count and delivery", async () => {
  await open();
  const previous = useKeys.getState();
  try {
    useKeys.setState({ loaded: true, app: { ...previous.app, showThisComputer: false } });
    registry.attach("other", COMPUTER_ID, document.createElement("div"), { localShell: "sh" });
    await vi.waitFor(() => expect(ipc.localTermOpen).toHaveBeenCalledOnce());
    useTermUi.getState().setBroadcast("all", "h");
    registry.sendRaw("k", "deploy");
    expect(ipc.localTermWrite).not.toHaveBeenCalled();
    expect(registry.broadcastTargets()).toBe(1);
    expect(registry.broadcastRecipients()).toEqual([{ key: "k", hostId: "h" }]);
    useKeys.setState({ app: { ...previous.app, showThisComputer: true } });
    registry.sendRaw("k", "deploy");
    expect(ipc.localTermWrite).not.toHaveBeenCalled();
  } finally {
    useTermUi.getState().setBroadcast("off", null);
    registry.dispose("other");
    useKeys.setState(previous);
  }
});

it.each(["active", "lost", "ended"])("reconciles missed exit events for a %s channel", async (state) => {
  await open();
  ipc.termStatus.mockResolvedValueOnce({ active: state === "active" ? ["channel"] : [], retryable: state === "lost" ? ["channel"] : [] });
  await registry.markEventGap();
  expect(registry.isExited("k")).toBe(state === "ended");
  expect(ipc.termOpen).toHaveBeenCalledTimes(state === "lost" ? 2 : 1);
  expect(ipc.termWrite).not.toHaveBeenCalled();
});

it("never applies a stale gap snapshot to a replacement shell", async () => {
  await open();
  let finish!: (status: unknown) => void;
  ipc.termStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const gap = registry.markEventGap();
  ipc.termOpen.mockResolvedValueOnce("next");
  registry.onExit("channel", null, "connection lost");
  await vi.waitFor(() => expect(ipc.termReady).toHaveBeenCalledTimes(2));
  finish({ active: [], retryable: [] });
  await gap;
  registry.sendRaw("k", "new");
  expect(ipc.termWrite).toHaveBeenCalledWith("next", "new");
});

it("discards unsent input if the old write resolves after reconnect", async () => {
  await open();
  let finish!: () => void;
  ipc.termWrite.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  registry.sendRaw("k", "first");
  registry.runCommand("k", "dangerous");
  ipc.termOpen.mockResolvedValueOnce("next");
  registry.onExit("channel", null, "connection lost");
  await vi.waitFor(() => expect(ipc.termReady).toHaveBeenCalledTimes(2));
  finish();
  await Promise.resolve();
  expect(ipc.termWrite).toHaveBeenCalledExactlyOnceWith("channel", "first");
});

it("rejects an oversized UTF-8 command before sending any of its bytes", async () => {
  await open();
  registry.runCommand("k", "λ".repeat(524288));
  expect(ipc.termWrite).not.toHaveBeenCalled();
});

it("stops Enter after overflow and resumes only after explicit Ctrl+C", async () => {
  await open();
  ipc.termWrite.mockRejectedValueOnce({ kind: "other", message: "terminal input queue is full" });
  registry.sendRaw("k", "overflow");
  await Promise.resolve();
  registry.sendRaw("k", "\r");
  expect(ipc.termWrite).toHaveBeenCalledTimes(1);
  registry.sendRaw("k", "\x03");
  await Promise.resolve();
  registry.sendRaw("k", "new");
  expect(ipc.termWrite.mock.calls).toEqual([["channel", "overflow"], ["channel", "\x03"], ["channel", "new"]]);
});

it.each([
  { mode: "all", hostId: "h", expected: { mode: "off", hostId: null } },
  { mode: "tab", hostId: "h", expected: { mode: "off", hostId: null } },
  { mode: "tab", hostId: "other-host", expected: { mode: "tab", hostId: "other-host" } },
] as const)("handles $mode broadcast for $hostId when Ctrl+C clears overflow", async ({ mode, hostId, expected }) => {
  await open();
  ipc.termWrite.mockRejectedValueOnce({ kind: "other", message: "terminal input queue is full" });
  registry.sendRaw("k", "overflow");
  await Promise.resolve();

  try {
    useTermUi.getState().setBroadcast(mode, hostId);
    expect(registry.broadcastRecipients()).toEqual([]);
    registry.sendRaw("k", "\x03");
    expect(ipc.termWrite).toHaveBeenLastCalledWith("channel", "\x03");
    await Promise.resolve();
    expect(useTermUi.getState().broadcast).toEqual(expected);
  } finally {
    useTermUi.getState().setBroadcast("off", null);
  }
});

it("drops pending commands on lock, including while a write is in flight", async () => {
  await open();
  useVault.getState().setStatus(unlocked);
  let finish!: () => void;
  ipc.termWrite.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  registry.sendRaw("k", "first");
  registry.runCommand("k", "do not run");
  useVault.getState().markLocked();
  useVault.getState().setStatus({ ...unlocked });
  finish();
  await Promise.resolve();
  expect(ipc.termWrite).toHaveBeenCalledExactlyOnceWith("channel", "first");
  useVault.setState({ status: null });
});

it("does not forward input collected while the vault is locked", async () => {
  await open();
  useVault.getState().setStatus(unlocked);
  useVault.getState().markLocked();
  try {
    registry.runCommand("k", "old");
    registry.sendRaw("k", "old");
    useVault.getState().setStatus({ ...unlocked });
    await Promise.resolve();
    expect(ipc.termWrite).not.toHaveBeenCalled();
  } finally {
    useVault.setState({ status: null });
  }
});
