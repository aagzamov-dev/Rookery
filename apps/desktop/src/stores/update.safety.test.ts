import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COMPUTER_ID } from "../features/local/target";
import { api } from "../ipc/api";
import { useFinalShutdown } from "../app/finalShutdown";
import { useDatabaseFiles } from "./databaseFiles";
import { useDialogs } from "./dialogs";
import { useTabs } from "./tabs";
import { useVault } from "./vault";
import { openWork, useUpdate } from "./update";

const release = vi.hoisted(() => ({
  version: "1.4.2",
  downloadAndInstall: vi.fn(async () => {}),
  download: vi.fn(async () => {}),
  install: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
}));
const restart = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: async () => release }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: restart }));
const invoke = vi.hoisted(() => vi.fn(async (command: string) => {
  if (command === "shutdown_has_work") return false;
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../features/server-tab/terminal/registry", () => ({ terminalRegistry: {} }));

const job = {
  id: "export", session_id: "session", state: "running", stage: "exporting", started_at: 0,
  bytes: 0, total: null, elapsed_ms: 0, error: null, log: [],
};

beforeEach(async () => {
  useTabs.setState({ tabs: [], views: {}, activeTabId: null, deferred: {} });
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 } });
  useUpdate.setState({ phase: "idle" });
  await useUpdate.getState().checkNow();
});

afterEach(() => {
  useFinalShutdown.setState({ active: false });
  useDatabaseFiles.setState({ jobs: {} });
  useDialogs.setState({ current: null, queue: [] });
  vi.clearAllMocks();
});

it("counts the terminal in This computer before an update", () => {
  useTabs.getState().openServer(COMPUTER_ID);
  expect(openWork().terminals).toBe(1);
});

it("holds installation if a database job starts during download and reuses the package after it finishes", async () => {
  release.download.mockImplementationOnce(async () => {
    useDatabaseFiles.setState({ jobs: { [job.id]: job } });
  });
  const install = useUpdate.getState().install();
  await vi.waitFor(() => expect(useDialogs.getState().current?.title).toBe("Database operation is running"));
  const dialog = useDialogs.getState().current!;
  if (dialog.kind !== "confirm") throw new Error("Expected a database job notice");
  dialog.resolve(true);
  useDialogs.getState().done();
  await install;
  expect(release.install).not.toHaveBeenCalled();
  expect(release.downloadAndInstall).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();

  useDatabaseFiles.setState({ jobs: {} });
  await useUpdate.getState().install();
  expect(release.download).toHaveBeenCalledTimes(1);
  expect(release.install).toHaveBeenCalledTimes(1);
  expect(restart).toHaveBeenCalledTimes(1);
});

it("admits work during download and blocks it only during native installation", async () => {
  let finishDownload!: () => void;
  let failInstall!: (error: Error) => void;
  release.download.mockImplementationOnce(() => new Promise<void>((resolve) => { finishDownload = resolve; }));
  release.install.mockImplementationOnce(() => new Promise<void>((_, reject) => { failInstall = reject; }));
  const updating = useUpdate.getState().install();
  await api.localTermOpen("shell", 80, 24);
  expect(invoke).toHaveBeenCalledWith("local_term_open", expect.anything());
  invoke.mockClear();
  finishDownload();
  await vi.waitFor(() => expect(release.install).toHaveBeenCalledTimes(1));
  try {
    await expect(api.databaseFileStart("session", { kind: "restore", backup_id: "backup" })).rejects.toThrow(/shutting down/i);
    expect(invoke).not.toHaveBeenCalledWith("database_file_start", expect.anything());
  } finally {
    failInstall(new Error("Installer unavailable"));
    await updating;
  }
  expect(useUpdate.getState().phase).toBe("error");
  expect(restart).not.toHaveBeenCalled();
  await api.localTermOpen("shell", 80, 24);
  expect(invoke).toHaveBeenCalledWith("local_term_open", expect.anything());
});
