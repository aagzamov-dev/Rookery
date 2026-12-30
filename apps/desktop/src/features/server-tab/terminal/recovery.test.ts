// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { emptyHost, useHosts } from "../../../stores/hosts";
import { useSessions } from "../../../stores/sessions";
import { useTabs } from "../../../stores/tabs";
import { useNotifications } from "../../../stores/notifications";
import { terminalRegistry as registry, type TermOptions } from "./registry";

const ipc = vi.hoisted(() => ({
  termOpen: vi.fn(async (_req: { tmux_id: string | null }) => "channel"),
  tmuxSessions: vi.fn(),
  termReady: vi.fn(async () => {}),
  termClose: vi.fn(async () => {}),
  termWrite: vi.fn(async () => {}),
}));
vi.mock("../../../ipc/api", () => ({ api: ipc, asCoreError: (e: Error) => e }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    unicode = {};
    options = { disableStdin: false };
    parser = { registerOscHandler() {} };
    open() {}
    loadAddon() {}
    onResize() {}
    onSelectionChange() {}
    onData() {}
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
  registry.attach("k", "h", document.createElement("div"), options);
  registry.setVisible("k", true);
  await vi.waitFor(() => expect(ipc.termOpen).toHaveBeenCalledTimes(1));
}
afterEach(() => {
  registry.dispose("k");
  vi.clearAllMocks();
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
