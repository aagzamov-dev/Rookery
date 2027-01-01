import { expect, it, vi } from "vitest";
import { useHosts, emptyHost } from "../stores/hosts";
import { useKeys, DEFAULT_APP_PREFS } from "../stores/keys";
import { useSql } from "../stores/sql";
import { serverTabId, useTabs } from "../stores/tabs";
import { restoreSession } from "./session";

const get = vi.hoisted(() => vi.fn());
vi.mock("../ipc/api", () => ({ api: { settingGet: get } }));

it("restores persistent IDs and selection, respects opt-out and waits for explicit activation", async () => {
  useKeys.setState({ app: { ...DEFAULT_APP_PREFS, autoConnectRestored: false } });
  useSql.setState({ connsLoaded: true });
  const hosts = ["a", "b"].map((id) => ({ ...emptyHost(), id, restore_terminals: id === "a" }));
  useHosts.setState({ loaded: true, hosts });
  const view = {
    active: "terminal",
    selected: 1,
    terminals: [{ title: "old shell" }, { title: "deploy", label: "Production", mode: "persistent", tmuxId: "1-100-$4" }],
  };
  get.mockResolvedValue({
    tabs: hosts.map(({ id }) => ({ id: serverTabId(id), kind: "server", hostId: id })),
    activeTabId: serverTabId("a"),
    views: { a: view, b: view },
  });
  await restoreSession();
  const { views, deferred, activate } = useTabs.getState();
  expect(views.a.terminals[1]).toMatchObject(view.terminals[1]);
  expect(views.a.activeTerminal).toBe(views.a.terminals[1].key);
  expect(views.b.terminals).toHaveLength(1);
  expect(views.b.terminals[0].tmuxId).toBeUndefined();
  expect(deferred.a).toBe(true);
  activate(serverTabId("a"));
  expect(useTabs.getState().deferred.a).toBeUndefined();
  expect(useTabs.getState().deferred.b).toBe(true);
});

it("connects a deferred remote tab on explicit terminal selection or creation", () => {
  const tabs = useTabs.getState();
  tabs.openServer("remote");
  const slot = useTabs.getState().views.remote.terminals[0];
  for (const activate of [
    () => tabs.setActiveTerminal("remote", slot.key),
    () => tabs.addTerminal("remote"),
    () => tabs.setView("remote", "terminal"),
  ]) {
    tabs.setDeferred("remote", true);
    activate();
    expect(useTabs.getState().deferred.remote).toBeUndefined();
  }
});
