import { beforeEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("../ipc/api", () => ({
  api: { settingGet: settings.get, settingSet: settings.set },
}));

import { DEFAULT_APP_PREFS, useKeys } from "./keys";

beforeEach(() => {
  settings.get.mockReset().mockResolvedValue(null);
  settings.set.mockReset().mockResolvedValue(undefined);
  useKeys.setState({ app: DEFAULT_APP_PREFS, loaded: false });
});

it.each([
  { saved: undefined, expected: "compact" },
  { saved: "compact", expected: "compact" },
  { saved: "standard", expected: "standard" },
  { saved: "spacious", expected: "spacious" },
  { saved: "comfortable", expected: "spacious" },
  { saved: "unexpected", expected: "compact" },
  { saved: null, expected: "compact" },
  { saved: 8, expected: "compact" },
  { saved: { density: "spacious" }, expected: "compact" },
])("loads saved spacing $saved as $expected", async ({ saved, expected }) => {
  settings.get.mockImplementation(async (key) =>
    key === "ui.app" ? { density: saved, metricsIntervalMs: 5000 } : null,
  );

  await useKeys.getState().load();

  expect(useKeys.getState().app).toMatchObject({ density: expected, metricsIntervalMs: 5000 });
  expect(settings.set).not.toHaveBeenCalled();
});

it("persists spacing with the existing app preferences", async () => {
  await useKeys.getState().setApp({ density: "standard", metricsIntervalMs: 5000 });
  expect(settings.set).toHaveBeenCalledExactlyOnceWith("ui.app", expect.objectContaining({
    density: "standard",
    metricsIntervalMs: 5000,
  }));
  settings.get.mockImplementation(async (key) =>
    key === "ui.app" ? settings.set.mock.calls[0][1] : null,
  );

  await useKeys.getState().load();

  expect(useKeys.getState().app).toMatchObject({ density: "standard", metricsIntervalMs: 5000 });
});
