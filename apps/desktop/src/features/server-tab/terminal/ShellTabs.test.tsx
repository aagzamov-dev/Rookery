// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useSessions } from "../../../stores/sessions";
import { useTabs } from "../../../stores/tabs";
import { ShellTabs } from "./ShellTabs";

const mock = vi.hoisted(() => ({ askText: vi.fn(), dispose: vi.fn() }));
vi.mock("../../../stores/dialogs", () => ({ askText: mock.askText }));
vi.mock("./registry", () => ({ terminalRegistry: { dispose: mock.dispose } }));

it("switches and labels shell tabs while preserving the name and ID of a tmux session", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  const hostId = "h";
  const session = { host_id: hostId, leases: 1, error: null, latency_ms: 5 };
  const tabs = useTabs.getState();
  tabs.openServer(hostId);
  const standard = useTabs.getState().views.h.terminals[0];
  tabs.addTerminal(hostId, { mode: "persistent", tmuxId: "session-1", title: "deploy" });
  const persistent = useTabs.getState().views.h.terminals[1].key;
  useSessions.getState().setInfo({ ...session, state: "connected" });

  const button = (label: string) =>
    [...element.querySelectorAll("button")].find((node) => (node.getAttribute("aria-label") ?? node.textContent) === label);
  const click = async (label: string) => {
    const node = button(label);
    expect(node, label).toBeDefined();
    await act(async () => node?.click());
  };
  try {
    await act(async () => root.render(<ShellTabs hostId={hostId} />));
    expect(element.querySelector('[aria-label="SSH connected"]')).toBeTruthy();
    await click("shell 1");
    expect(useTabs.getState().views.h.activeTerminal).toBe(standard.key);
    expect(button("shell 1")?.getAttribute("aria-pressed")).toBe("true");
    await click("deploy (tmux)");
    expect(useTabs.getState().views.h.activeTerminal).toBe(persistent);
    mock.askText.mockResolvedValueOnce("  Production  ");
    await click("Rename deploy");
    expect(useTabs.getState().views.h.terminals[1]).toMatchObject({
      title: "deploy",
      tmuxId: "session-1",
      label: "Production",
    });
    await act(async () => tabs.updateTerminal(hostId, persistent, { title: "deploy-2" }));
    expect(button("Production (tmux)")?.getAttribute("aria-pressed")).toBe("true");

    await act(async () => useSessions.getState().setInfo({ ...session, state: "error" }));
    expect(element.querySelector('[aria-label="SSH disconnected"]')).toBeTruthy();
    expect(button("New terminal on this server")?.disabled).toBe(true);
    await click("Detach Production");
    expect(mock.dispose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(useTabs.getState().views.h.activeTerminal).toBe(standard.key);
    await click("Close shell 1");
    expect(mock.dispose).toHaveBeenLastCalledWith(standard.key);
    expect(useTabs.getState().views.h.terminals).toHaveLength(0);

    await act(async () => useSessions.getState().setInfo({ ...session, state: "connected" }));
    await click("New terminal on this server");
    expect(useTabs.getState().views.h.terminals).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});
