// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModalsSuspended } from "../../ui/primitives";
import { ThemeMenu, WorkspaceColors } from "./Appearance";
import { choose, loadAppearance, presets, usePalette } from "./palette";

const native = vi.hoisted(() => ({
  open: vi.fn(),
  save: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  settings: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: native.open,
  save: native.save,
}));
vi.mock("../../ipc/api", () => ({
  api: {
    settingGet: async () => null,
    settingSet: native.settings,
    fileReadText: native.read,
    fileWriteText: native.write,
  },
  asCoreError: (error: unknown) => ({ message: String(error) }),
}));
vi.mock("../../stores/tabs", () => ({
  useTabs: { getState: () => ({ openPage: vi.fn() }) },
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  await loadAppearance();
  choose(presets[0]);
  usePalette.setState({ saved: [], match: false, editor: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(suspended = false) {
  await act(async () =>
    root.render(
      <ModalsSuspended.Provider value={suspended}>
        <ThemeMenu />
        <WorkspaceColors />
      </ModalsSuspended.Provider>,
    ),
  );
}

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === label ||
      item.textContent?.trim() === label,
  );
  expect(button).toBeDefined();
  await act(async () => button?.click());
}

it("closes the picker and cancels a preview on lock", async () => {
  await render();
  await click("Customize colors");
  expect(usePalette.getState().draft).not.toBeNull();
  await click("Workspace theme");
  expect(container.querySelector(".quickThemes")).not.toBeNull();

  await render(true);
  expect(container.querySelector(".quickThemes")).toBeNull();
  expect(usePalette.getState().draft).toBeNull();

  await render();
  expect(container.querySelector(".quickThemes")).toBeNull();
  expect(container.querySelector(".colorEditor")).toBeNull();
});

it("imports into a preview and exports the saved custom theme through native dialogs", async () => {
  const custom = { ...presets[7], name: "Project colors" };
  native.open.mockResolvedValue("/tmp/theme.json");
  native.read.mockResolvedValue(JSON.stringify(custom));
  native.save.mockResolvedValue("/tmp/export.json");
  await render();

  await click("Import JSON");
  expect(native.read).toHaveBeenCalledWith("/tmp/theme.json");
  expect(usePalette.getState()).toMatchObject({ draft: custom, saved: [] });
  await click("Save theme");
  expect(usePalette.getState()).toMatchObject({
    current: custom,
    draft: null,
    saved: [custom],
  });
  expect(native.settings).toHaveBeenLastCalledWith("ui.appearance", {
    name: custom.name,
    saved: [custom],
    match: false,
    editor: true,
  });

  await click("Export JSON");
  expect(native.write).toHaveBeenCalledWith(
    "/tmp/export.json",
    JSON.stringify(custom, null, 2),
  );
});

it("discards an import that returns after lock", async () => {
  let resolveFile: (path: string) => void = () => {};
  native.open.mockReturnValue(
    new Promise<string>((resolve) => {
      resolveFile = resolve;
    }),
  );
  await render();

  await click("Import JSON");
  await render(true);
  await act(async () => resolveFile("/tmp/theme.json"));

  expect(native.read).not.toHaveBeenCalled();
  expect(usePalette.getState().draft).toBeNull();
});
