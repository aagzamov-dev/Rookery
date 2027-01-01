// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("../../ipc/api", () => ({
  api: { settingGet: ipc.get, settingSet: ipc.set },
}));

beforeEach(() => {
  vi.resetModules();
  ipc.get.mockReset().mockResolvedValue(null);
  ipc.set.mockReset().mockResolvedValue(undefined);
});

it("defaults to Rookery Default and preserves the user's terminal theme", async () => {
  const { loadAppearance, presets, terminalPalette, usePalette } =
    await import("./palette");
  await loadAppearance();

  expect(presets).toHaveLength(8);
  expect(usePalette.getState()).toMatchObject({
    current: presets[0],
    match: false,
    editor: true,
  });
  expect(terminalPalette()).toBeUndefined();
  expect(document.documentElement.dataset.palette).toBe("Rookery Default");
  expect(ipc.set).not.toHaveBeenCalled();
});

it("loads a valid custom theme alongside a malformed entry and keeps false editor matching", async () => {
  const { loadAppearance, presets, terminalPalette, usePalette } =
    await import("./palette");
  const custom = { ...presets[7], name: "Project colors" };
  ipc.get.mockResolvedValue({
    name: custom.name,
    saved: [{ name: "Invalid" }, custom],
    match: true,
    editor: false,
  });

  await loadAppearance();

  expect(usePalette.getState()).toMatchObject({
    current: custom,
    saved: [custom],
    editor: false,
  });
  expect(terminalPalette()?.background).toBe(custom.colors.term);
  expect(document.documentElement.dataset.tone).toBe("light");
  expect(ipc.set).not.toHaveBeenCalled();
});

it("previews without saving and persists only the selected theme and matching settings", async () => {
  const { choose, loadAppearance, presets, usePalette } =
    await import("./palette");
  await loadAppearance();
  usePalette.setState({ draft: { ...presets[7], name: "Preview" } });

  expect(document.documentElement.dataset.palette).toBe("Preview");
  expect(ipc.set).not.toHaveBeenCalled();
  usePalette.setState({ match: true });
  choose(presets[1]);

  await vi.waitFor(() =>
    expect(ipc.set).toHaveBeenLastCalledWith("ui.appearance", {
      name: "Rookery Classic",
      saved: [],
      match: true,
      editor: true,
    }),
  );
  expect(document.documentElement.dataset.palette).toBe("Rookery Classic");
});

it("keeps changes active after a write failure and clears the error on the next successful write", async () => {
  const { choose, loadAppearance, presets, usePalette } =
    await import("./palette");
  await loadAppearance();
  ipc.set.mockRejectedValueOnce(new Error("settings unavailable"));

  choose(presets[1]);
  await vi.waitFor(() => expect(usePalette.getState().temporary).toBe(true));
  expect(usePalette.getState().current).toBe(presets[1]);

  choose(presets[0]);
  await vi.waitFor(() => expect(usePalette.getState().temporary).toBe(false));
});

it("does not overwrite settings when the initial read fails", async () => {
  const { choose, loadAppearance, presets, usePalette } =
    await import("./palette");
  ipc.get.mockRejectedValue(new Error("settings unavailable"));
  await loadAppearance();

  choose(presets[1]);
  expect(usePalette.getState()).toMatchObject({
    current: presets[1],
    temporary: true,
  });
  expect(ipc.set).not.toHaveBeenCalled();
});

it("refreshes a synced theme without writing it back or discarding a preview", async () => {
  const { loadAppearance, presets, refreshAppearance, usePalette } =
    await import("./palette");
  const custom = { ...presets[2], name: "Project colors" };
  ipc.get.mockResolvedValue({ name: custom.name, saved: [custom] });
  await loadAppearance();
  const original = usePalette.getState().current;
  usePalette.setState({ draft: { ...custom, name: "Preview" } });

  ipc.get.mockResolvedValue({
    name: presets[7].name,
    saved: [custom],
    match: true,
  });
  await refreshAppearance();

  expect(usePalette.getState()).toMatchObject({
    current: presets[7],
    draft: { name: "Preview" },
    match: true,
  });
  expect(usePalette.getState().saved[0]).toBe(original);
  expect(ipc.set).not.toHaveBeenCalled();
});

it("ignores a refresh result when a newer choice was made while reading", async () => {
  const { choose, loadAppearance, presets, refreshAppearance, usePalette } =
    await import("./palette");
  await loadAppearance();
  let resolveRead: (value: unknown) => void = () => {};
  ipc.get.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveRead = resolve;
    }),
  );
  const refresh = refreshAppearance();
  await vi.waitFor(() => expect(ipc.get).toHaveBeenCalledTimes(2));

  choose(presets[1]);
  resolveRead({ name: presets[7].name });
  await refresh;

  expect(usePalette.getState().current).toBe(presets[1]);
  expect(ipc.set).toHaveBeenCalledTimes(1);
});

it("keeps a local choice when a refresh follows a failed write", async () => {
  const { choose, loadAppearance, presets, refreshAppearance, usePalette } =
    await import("./palette");
  await loadAppearance();
  ipc.set.mockRejectedValueOnce(new Error("settings unavailable"));
  ipc.get.mockResolvedValue({ name: presets[7].name });

  choose(presets[1]);
  await refreshAppearance();

  expect(usePalette.getState()).toMatchObject({
    current: presets[1],
    temporary: true,
  });
});
