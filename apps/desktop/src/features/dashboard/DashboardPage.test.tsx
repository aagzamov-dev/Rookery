// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import type { Host } from "../../ipc/bindings/Host";
import type { Snapshot } from "../../ipc/bindings/Snapshot";
import { useHosts } from "../../stores/hosts";
import { useSync } from "../../stores/sync";
import { serverTabId, useTabs } from "../../stores/tabs";
import { useVault } from "../../stores/vault";
import { DashboardPage } from "./DashboardPage";

const run = vi.fn(async () => {});
const setAuto = vi.fn(async () => {});
const cancelAll = vi.fn();

const host = (id: string, name: string, tags: string[]): Host => ({
  id, name, tags, address: `${id}.internal`, port: 22, env_label: "staging",
  group_id: null, identity_id: null, jump_host_id: null, theme: null,
  start_view: "terminal", start_folder: null, auto_reconnect: false, keepalive_s: 30,
  terminal_mode: "standard", restore_terminals: false, log_session: false,
  refresh: { mode: "inherit", interval_s: null, collect: null, desktop: null, mobile: null, wifi_only: null },
  sort: 0, created_at: 0, updated_at: 0,
});

const snapshot = (hostId: string, cpu: number, memoryTotal: number): Snapshot => ({
  host_id: hostId, taken_at: Date.now(), last_ok_at: Date.now(), state: "ok", error: null,
  prev_cpu_pct: null, os: "Linux", docker: null, failed_services: null, duration_ms: null,
  metrics: {
    ts_ms: Date.now(), cpu_pct: cpu, ram_total_bytes: memoryTotal, ram_used_bytes: 5,
    disk_pct: 20, disk_used_bytes: 20, disk_total_bytes: 100, load1: 0, load5: 0,
    load15: 0, uptime_s: 100, net_rx_bps: null, net_tx_bps: null,
  },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  run.mockClear();
  setAuto.mockClear();
  cancelAll.mockClear();
  useHosts.setState({ loaded: true, groups: [], hosts: [host("alpha", "Alpha", ["cache"]), host("beta", "Beta", ["database"])] });
  useSync.setState({ loaded: true, tab: "all", live: {}, snapshots: {
    alpha: snapshot("alpha", 12, 0), beta: snapshot("beta", 40, 10),
  }, run, setAuto, cancelAll });
  useTabs.setState({ tabs: [], activeTabId: null, views: {}, deferred: {} });
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: false, pin_disabled: true, pin_length: null, pin_attempts_left: null } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useHosts.setState(useHosts.getInitialState(), true);
  useSync.setState(useSync.getInitialState(), true);
  useTabs.setState(useTabs.getInitialState(), true);
  useVault.setState(useVault.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<DashboardPage active />));
const button = (label: string) => [...container.querySelectorAll("button")]
  .find((node) => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === label);
const click = (node: HTMLButtonElement | undefined) => act(async () => {
  expect(node).toBeDefined();
  node?.click();
});
const visibleHosts = () => [...container.querySelectorAll("button[aria-label^='Sync ']")]
  .map((node) => node.getAttribute("aria-label"));
const searchFor = (text: string) => act(async () => {
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search servers"]');
  expect(search).not.toBeNull();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, text);
  search?.dispatchEvent(new Event("input", { bubbles: true }));
});

it("loads stored snapshots without syncing and does not mistake a pending inventory load for an empty inventory", async () => {
  useHosts.setState({ loaded: false, hosts: [] });
  useSync.setState({ loaded: false });
  await render();
  expect(container.textContent).toContain("Loading dashboard");
  expect(container.textContent).not.toContain("No servers yet");
  expect(run).not.toHaveBeenCalled();
});

it("shows a failed inventory read and retries to reach the empty inventory", async () => {
  useHosts.setState({ loaded: false, hosts: [] });
  vi.spyOn(api, "hostsList").mockRejectedValueOnce(new Error("Inventory read failed")).mockResolvedValue([]);
  vi.spyOn(api, "groupsList").mockResolvedValue([]);
  vi.spyOn(api, "identitiesList").mockResolvedValue([]);
  await render();
  await act(async () => {
    await expect(useHosts.getState().load()).rejects.toThrow("Inventory read failed");
  });
  expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("Inventory read failed");
  await click(button("Retry loading servers"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain("No servers yet");
  expect(run).not.toHaveBeenCalled();
});

it("recovers a failed snapshot read without hiding the inventory or starting a sync", async () => {
  useSync.setState({ loaded: false, snapshots: {} });
  const { settings, global } = useSync.getState();
  vi.spyOn(api, "snapshotsList").mockRejectedValueOnce(new Error("Snapshot read failed"))
    .mockResolvedValue([snapshot("alpha", 24, 10)]);
  vi.spyOn(api, "syncStatus").mockResolvedValue({ settings, global, running: [] });
  vi.spyOn(api, "settingGet").mockResolvedValue(null);
  await render();
  await act(async () => {
    await expect(useSync.getState().load()).rejects.toThrow("Snapshot read failed");
  });
  expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("Snapshot read failed");
  expect(visibleHosts()).toEqual(["Sync Alpha", "Sync Beta"]);
  await click(button("Retry loading snapshots"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain("24%");
  expect(run).not.toHaveBeenCalled();
});

it("sorts real snapshot metrics, filters by tag across layouts, and clears a search with no matches", async () => {
  await render();
  expect(visibleHosts()).toEqual(["Sync Alpha", "Sync Beta"]);
  await click(button("CPU"));
  expect(visibleHosts()).toEqual(["Sync Beta", "Sync Alpha"]);
  await click(button("Memory"));
  expect(visibleHosts()).toEqual(["Sync Beta", "Sync Alpha"]);
  await searchFor("DATABASE");
  expect(visibleHosts()).toEqual(["Sync Beta"]);
  await click(button("Grid"));
  expect(visibleHosts()).toEqual(["Sync Beta"]);
  await searchFor("missing");
  expect(visibleHosts()).toEqual([]);
  await click(button("No servers found. Clear search"));
  expect(visibleHosts()).toEqual(["Sync Beta", "Sync Alpha"]);
  expect(run).not.toHaveBeenCalled();
});

it("syncs just the selected server and opens an explicit workspace on its existing tab", async () => {
  await render();
  await click(button("Sync Alpha"));
  expect(run).toHaveBeenCalledWith({ kind: "host", id: "alpha" });
  expect(useTabs.getState().tabs).toHaveLength(0);
  await act(async () => useTabs.getState().openServer("alpha"));
  await click(button("Files · Alpha"));
  expect(useTabs.getState().activeTabId).toBe(serverTabId("alpha"));
  expect(useTabs.getState().tabs).toHaveLength(1);
  expect(useTabs.getState().views.alpha.active).toBe("files");
});

it("requires confirmation for all-scope auto-sync opened with the keyboard context menu", async () => {
  await render();
  const tab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]') ?? undefined;
  await act(async () => {
    tab?.focus();
    tab?.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }));
  });
  const enable = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((item) => item.textContent?.includes("Turn auto-sync on"));
  await click(enable);
  expect(setAuto).not.toHaveBeenCalled();
  await click(button("Cancel"));
  expect(setAuto).not.toHaveBeenCalled();
  await click(container.querySelector<HTMLButtonElement>('[role="switch"]') ?? undefined);
  await click(button("Turn on for all"));
  expect(setAuto).toHaveBeenCalledWith(["ungrouped"], true);
});

it("keeps queued host sync disabled in both layouts and exposes the queue stop action", async () => {
  useSync.setState({ live: { alpha: "queued" } });
  await render();
  expect(button("Sync Alpha")?.disabled).toBe(true);
  expect(container.textContent).toContain("Queued…");
  await click(button("Stop the queued servers"));
  expect(cancelAll).toHaveBeenCalledOnce();
  await click(button("Grid"));
  expect(button("Sync Alpha")?.disabled).toBe(true);
  await click(button("Sync Alpha"));
  expect(run).not.toHaveBeenCalled();
});
