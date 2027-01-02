import { expect, it, vi } from "vitest";
import { onDataChanged } from "./backup";
import { useEditor } from "./editor";

const settings = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../ipc/api", () => ({ api: {
  settingGet: async (key: string) => settings.get(key) ?? null,
  settingSet: async (key: string, value: unknown) => { settings.set(key, value); },
} }));
vi.mock("../features/appearance/palette", () => ({ refreshAppearance: async () => {} }));
vi.mock("./hosts", () => ({ useHosts: { getState: () => ({ load: async () => {} }) } }));
vi.mock("./snippets", () => ({ useSnippets: { getState: () => ({ load: async () => {} }) } }));
vi.mock("./keys", () => ({ useKeys: { getState: () => ({ load: async () => {} }) } }));
vi.mock("./sync", () => ({ useSync: { getState: () => ({ load: async () => {} }) } }));
vi.mock("./sql", () => ({ useSql: { getState: () => ({ loadConns: async () => {} }) } }));

it("keeps merged editor settings on the next local edit without replacing tabs", async () => {
  await useEditor.getState().load();
  const tabs = useEditor.getState().byHost;
  settings.set("ui.editor.prefs", { hideEnvValues: true });
  settings.set("ui.editor.pins", { server: ["/etc/config"] });
  settings.set("ui.editor.roots", { server: "/etc" });
  await onDataChanged({ added: 0, updated: 3, deleted: 0, notes: [] });
  useEditor.getState().setPrefs({ wrap: true });
  expect(settings.get("ui.editor.prefs")).toMatchObject({ hideEnvValues: true, wrap: true });
  expect(useEditor.getState().pins.server).toEqual(["/etc/config"]);
  expect(useEditor.getState().roots.server).toBe("/etc");
  expect(useEditor.getState().byHost).toBe(tabs);
});
