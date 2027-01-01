// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SessionMenu } from "./SessionMenu";
import { emptyHost, useHosts } from "../../../stores/hosts";
import { useSessions } from "../../../stores/sessions";
import { useTabs } from "../../../stores/tabs";
import { useVault } from "../../../stores/vault";

const mock = vi.hoisted(() => ({
  tmuxSessions: vi.fn(),
  askConfirm: vi.fn(),
  askText: vi.fn(),
  dispose: vi.fn(),
  reconnect: vi.fn(),
}));
vi.mock("../../../ipc/api", () => ({ api: mock, asCoreError: (e: Error) => e }));
vi.mock("../../../stores/dialogs", () => mock);
vi.mock("./registry", () => ({ terminalRegistry: mock }));

it("attaches a discovered session, keeps its ID across rename, detaches locally and confirms termination", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const row = { id: "30-100-$8", name: "deploy", attached: false, created: 100, cwd: "/tmp" };
  mock.tmuxSessions.mockImplementation(async (_, req) => {
    if (req.action === "rename") row.name = req.name;
    return req.action === "list" ? [{ ...row }] : [];
  });
  useHosts.setState({ hosts: [{ ...emptyHost(), id: "h", name: "test" }] });
  useVault.setState({
    status: { unlocked: true, initialised: true, pin_set: true, pin_disabled: false, pin_length: null, pin_attempts_left: null },
  });
  useSessions.getState().setInfo({ host_id: "h", state: "connected", leases: 1, error: null, latency_ms: 5 });
  useTabs.getState().openServer("h");
  const click = async (label: string) => {
    const el = [...document.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === label || button.textContent === label,
    );
    expect(el, label).toBeDefined();
    await act(async () => el!.click());
  };
  try {
    await act(async () => root.render(<SessionMenu hostId="h" />));
    await click("tmux");
    await click("Attach");
    const slot = useTabs.getState().views.h.terminals[1];
    expect(slot.tmuxId).toBe(row.id);
    await click("tmux");
    mock.askText.mockResolvedValueOnce("build");
    await click("Rename deploy");
    expect(useTabs.getState().views.h.terminals[1]).toMatchObject({ title: "build", tmuxId: row.id });
    await click("Detach tab");
    expect(mock.dispose).toHaveBeenCalledWith(slot.key);
    expect(useTabs.getState().views.h.terminals).toHaveLength(1);
    await click("tmux");
    mock.askConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await click("Terminate build");
    expect(mock.tmuxSessions.mock.calls.some(([, req]) => req.action === "terminate")).toBe(false);
    await click("Terminate build");
    expect(mock.tmuxSessions).toHaveBeenCalledWith("h", { action: "terminate", id: row.id, confirmed: true });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
