// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { useFiles } from "../../stores/files";
import { useImageImports } from "../../stores/docker";
import { useSessions } from "../../stores/sessions";
import { useTabs } from "../../stores/tabs";
import { useUi } from "../../stores/ui";
import { useVault } from "../../stores/vault";
import { ServerTab } from "./ServerTab";

vi.mock("../files/FileBrowser", () => ({
  FileBrowser: ({ disconnected }: { disconnected: boolean }) => (
    <div>
      <p>Cached file listing</p>
      <button disabled={disconnected}>Upload files</button>
    </div>
  ),
}));
vi.mock("./terminal/TerminalPane", () => ({ TerminalPane: () => null }));

it("holds the workspace on disconnect and offers to reconnect", async () => {
  const attach = vi.spyOn(api, "sessionAttach").mockResolvedValueOnce("first").mockResolvedValueOnce("second");
  const detach = vi.spyOn(api, "sessionDetach").mockResolvedValue(undefined);
  const hostId = "test-server";
  const session = { host_id: hostId, latency_ms: 1, leases: 1 };
  vi.spyOn(api, "sessionInfo").mockResolvedValue({ ...session, state: "connected", error: null });
  useSessions.setState({ byHost: { [hostId]: { ...session, state: "connected", error: null } }, errors: {}, attachIds: {}, attaching: {} });
  useTabs.setState({ tabs: [], activeTabId: null, views: {}, deferred: {} });
  useTabs.getState().openServer(hostId, "files");
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: false, pin_disabled: false, pin_length: null, pin_attempts_left: null } });
  useUi.setState({ windowActive: true });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<ServerTab hostId={hostId} active onEditHost={() => {}} />));
    const button = (label: string) => [...element.querySelectorAll("button")].find((node) => node.textContent === label);
    expect(button("Upload files")?.disabled).toBe(false);

    await act(async () => useSessions.getState().setInfo({ ...session, state: "reconnecting", error: "connection lost" }));
    expect(element.querySelector('[role="status"]')?.textContent).toContain("Reconnecting");
    expect(element.textContent).toContain("Cached file listing");
    expect(button("Upload files")?.disabled).toBe(true);

    await act(async () => useSessions.getState().setInfo({ ...session, state: "error", error: "SSH connection timed out" }));
    expect(element.querySelector('[role="status"]')?.textContent).toContain("Server unreachable");
    expect(element.querySelector('[role="status"]')?.textContent).toContain("SSH connection timed out");
    await act(async () => button("Reconnect")?.click());
    expect(detach).toHaveBeenCalledExactlyOnceWith("first");
    expect(useSessions.getState().attachIds[hostId]).toBe("second");
    expect(attach).toHaveBeenCalledTimes(2);

    await act(async () => useSessions.getState().setInfo({ ...session, state: "connected", error: null }));
    expect(element.textContent).toContain("Cached file listing");
    expect(button("Upload files")?.disabled).toBe(false);
    expect(element.querySelector('[role="status"]')).toBeNull();

    await act(async () => {
      useFiles.setState({ transfers: { file: { id: "file", host_id: hostId, name: "fixture.txt", upload: true, remote: "/tmp/fixture.txt", bytes: 3, total: 10, state: "paused", error: null } } });
      useImageImports.setState({ jobs: { archive: { id: "archive", host_id: hostId, path: "/tmp/fixture.tar.gz", state: "running", phase: "paused", bytes: 3, total: 10, loaded: [], expected: [], error: null, note: null } } });
      useTabs.getState().setView(hostId, "overview");
    });
    expect(element.textContent).toContain("fixture.txt");
    expect(element.textContent?.match(/Paused · waiting for server/g)).toHaveLength(2);
  } finally {
    await act(async () => {
      root.unmount();
      useFiles.setState({ transfers: {} });
      useImageImports.setState({ jobs: {} });
    });
    element.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps shell controls beside server views and snippets and copy below when views overflow", async () => {
  const hostId = "terminal-server";
  const session = { host_id: hostId, latency_ms: 1, leases: 1, state: "connected", error: null } as const;
  vi.spyOn(api, "sessionAttach").mockResolvedValue("terminal-lease");
  vi.spyOn(api, "sessionInfo").mockResolvedValue(session);
  // Happy DOM doesn't lay out the toolbar. Give the tab strip room for just two views and More.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.querySelector(':scope > [role="tablist"][aria-label="Server views"]') ? 184 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("serverViewTab") ? 68 : 0;
  });
  useSessions.setState({ byHost: { [hostId]: session }, errors: {}, attachIds: {}, attaching: {} });
  useTabs.setState({ tabs: [], activeTabId: null, views: {}, deferred: {} });
  useTabs.getState().openServer(hostId, "terminal");
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: null, pin_attempts_left: null } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  try {
    await act(async () => root.render(<ServerTab hostId={hostId} active onEditHost={() => {}} />));
    const navigation = element.querySelector(".serverNavigation");
    expect(navigation?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("Terminal");
    const moreViews = navigation?.querySelector<HTMLButtonElement>('[aria-label^="More views"]');
    expect(moreViews).toBeTruthy();
    for (const label of ["Shell tabs", "New terminal on this server", "Terminal options", "tmux", "Broadcast", "Files panel"]) {
      expect(navigation?.querySelector(`[aria-label="${label}"]`), label).toBeTruthy();
    }
    const actions = element.querySelector('[aria-label="Terminal actions"]');
    expect(actions?.textContent).toContain("Add snippets");
    expect(actions?.textContent).toContain("Copy output");
    expect(navigation?.contains(actions ?? null)).toBe(false);

    await act(async () => moreViews?.click());
    const files = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent === "Files");
    expect(files).toBeTruthy();
    await act(async () => files?.click());
    expect(navigation?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Files");
    expect(element.querySelector('[aria-label="Shell tabs"]')).toBeNull();
    expect(element.querySelector('[aria-label="Terminal actions"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
