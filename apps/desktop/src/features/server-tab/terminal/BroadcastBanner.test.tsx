// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { emptyHost, useHosts } from "../../../stores/hosts";
import { useTabs } from "../../../stores/tabs";
import { useTermUi } from "../../../stores/termui";
import { BroadcastBanner } from "./BroadcastBanner";

const broadcastRecipients = vi.hoisted(() => vi.fn());
vi.mock("./registry", () => ({ terminalRegistry: { broadcastRecipients, broadcastTargets: () => 2 } }));

it("names the eligible terminals, excludes unavailable terminals, and stops from the banner", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  useHosts.setState({ hosts: [{ ...emptyHost(), id: "alpha", name: "Alpha" }] });
  useTabs.setState({ tabs: [], views: {}, activeTabId: null, deferred: {}, closed: [] });
  useTabs.getState().openServer("alpha");
  const ssh = useTabs.getState().views.alpha.activeTerminal!;
  const local = useTabs.getState().openLocal("zsh", "Zsh");
  useTabs.getState().addTerminal("alpha", { title: "Unavailable" });
  broadcastRecipients.mockReturnValue([{ key: ssh, hostId: "alpha" }, { key: local, hostId: local }]);
  useTermUi.getState().setBroadcast("all", null);
  try {
    await act(async () => root.render(<BroadcastBanner hostId={local} />));
    expect(mount.textContent).toContain("Broadcasting to 2 terminals");
    expect(mount.textContent).toContain("Alpha");
    expect(mount.textContent).toContain("Zsh");
    expect(mount.textContent).not.toContain("Unavailable");
    const stop = [...mount.querySelectorAll("button")].find((node) => node.textContent?.trim() === "Stop broadcast")!;
    await act(async () => stop.click());
    expect(useTermUi.getState().broadcast.mode).toBe("off");
    expect(mount.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
    mount.remove();
    useTermUi.getState().setBroadcast("off", null);
    vi.unstubAllGlobals();
  }
});
