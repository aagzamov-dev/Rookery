// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BackupStatus } from "../ipc/bindings/BackupStatus";
import { useBackup } from "../stores/backup";
import { useKeys } from "../stores/keys";
import { useSnippets } from "../stores/snippets";
import { useSql } from "../stores/sql";
import { useSync } from "../stores/sync";
import { pageTabId, useTabs } from "../stores/tabs";
import { useUi } from "../stores/ui";
import { useUpdate } from "../stores/update";
import { Shell } from "./Shell";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }) }));
vi.mock("../subscriptions/useEngine", () => ({ useSubscriptionEngine: () => {} }));
vi.mock("./session", () => ({ restoreSession: async () => {}, useSessionPersistence: () => {} }));
vi.mock("./useAppPrefsEffects", () => ({ useAppPrefsEffects: () => {} }));

const START_TIME = 1_800_000_000_000;
const backupStatus: BackupStatus = {
  config: { device_id: "fixture", device_name: "Fixture", folder: "/fixture", auto: false },
  has_password: true, syncing: false, last_sync_at: START_TIME, last_error: null, last_summary: null, drive: { configured: false, connected: false, auto: false, syncing: false, last_sync_at: null, last_error: null, last_summary: null }, conflicts: [], peers: [],
};
let container: HTMLDivElement;
let root: Root;
let ticks: number[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(START_TIME);
  ticks = [];
  const schedule = globalThis.setInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation((callback, delay, ...args) => schedule(() => {
    ticks.push(delay ?? 0);
    callback(...args);
  }, delay));
  vi.spyOn(useKeys.getState(), "load").mockResolvedValue();
  vi.spyOn(useSnippets.getState(), "load").mockResolvedValue();
  vi.spyOn(useSql.getState(), "loadConns").mockResolvedValue();
  vi.spyOn(useUpdate.getState(), "init").mockResolvedValue();
  useUi.setState({ windowActive: true });
  useTabs.setState({ tabs: [], activeTabId: null });
  useBackup.setState({ status: null, notice: null, load: async () => {} });
  useSync.setState({ lastDone: null, load: async () => {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function tickMinute() {
  ticks.length = 0;
  await act(async () => { vi.advanceTimersByTime(60_000); });
  return [ticks.filter((delay) => delay === 30_000).length, ticks.filter((delay) => delay === 15_000).length];
}

it("ticks only a visible relative backup label, and catches up immediately after showing the window", async () => {
  await act(async () => root.render(<Shell />));
  const localOnly = await tickMinute();
  await act(async () => useBackup.setState({ status: { ...backupStatus, last_sync_at: Date.now() } }));
  const foreground = await tickMinute();
  expect(container.textContent).toContain("Synced 1 min ago");
  await act(async () => useUi.setState({ windowActive: false }));
  const background = await tickMinute();
  const hiddenLabel = container.querySelector('[title="Backup & sync"]')?.textContent;
  await act(async () => useUi.setState({ windowActive: true }));
  expect({ localOnly, foreground, background, hiddenLabel, returnedLabel: container.querySelector('[title="Backup & sync"]')?.textContent }).toEqual({
    localOnly: [0, 4], foreground: [2, 4], background: [0, 4], hiddenLabel: "Synced 1 min ago", returnedLabel: "Synced 2 min ago",
  });
});

it("pauses the Dashboard age clock when its tab or window is inactive and catches up on each return", async () => {
  useSync.setState({ lastDone: { at: START_TIME, auto: false, summary: { ok: 1, failed: 0, locked: 0, skipped: 0 } } });
  useTabs.getState().openPage("tunnels");
  useTabs.getState().openPage("dashboard");
  await act(async () => root.render(<Shell />));
  const foreground = await tickMinute();
  expect(container.textContent).toContain("last run 1 min ago");
  await act(async () => useTabs.getState().activate(pageTabId("tunnels")));
  const hiddenTab = await tickMinute();
  const heldTabLabel = container.textContent?.includes("last run 1 min ago");
  await act(async () => useTabs.getState().activate(pageTabId("dashboard")));
  expect(container.textContent).toContain("last run 2 min ago");
  await act(async () => useUi.setState({ windowActive: false }));
  const hiddenWindow = await tickMinute();
  const heldWindowLabel = container.textContent?.includes("last run 2 min ago");
  await act(async () => useUi.setState({ windowActive: true }));
  expect(container.textContent).toContain("last run 3 min ago");
  expect({ foreground, hiddenTab, hiddenWindow, heldTabLabel, heldWindowLabel }).toEqual({
    foreground: [2, 4], hiddenTab: [0, 4], hiddenWindow: [0, 4], heldTabLabel: true, heldWindowLabel: true,
  });
});

it("keeps unresolved sync conflicts visible after the sync notice fades", async () => {
  useBackup.setState({
    status: {
      ...backupStatus,
      conflicts: [{ token: "one", name: "Web", source: "Office", local: "port = 22", incoming: "port = 2222" }],
    },
  });
  await act(async () => root.render(<Shell />));
  await tickMinute();
  expect(container.querySelector('[title="Backup & sync"]')?.textContent).toBe("1 sync conflict");
});

it("shows Drive sync without a folder and keeps Drive errors visible alongside folder sync", async () => {
  const drive = { ...backupStatus.drive, configured: true, connected: true, last_sync_at: START_TIME };
  useBackup.setState({ status: { ...backupStatus, config: { ...backupStatus.config, folder: null }, drive } });
  await act(async () => root.render(<Shell />));
  await tickMinute();
  expect(container.textContent).toContain("Drive synced 1 min ago");
  await act(async () => useBackup.setState({ status: { ...backupStatus, drive: { ...drive, last_error: "Offline" } } }));
  expect(container.textContent).toContain("Drive sync problem");
});
