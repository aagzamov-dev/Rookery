import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSessions } from "../stores/sessions";
import type { SessionInfo } from "./bindings/SessionInfo";
import { dispatch } from "./events";
import { api } from "./api";
import type { ImageImportJob } from "./bindings/ImageImportJob";
import type { Transfer } from "./bindings/Transfer";
import { useImageImports } from "../stores/docker";
import { useFiles } from "../stores/files";
import { useSync } from "../stores/sync";
import { useBackup } from "../stores/backup";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../features/server-tab/terminal/registry", () => ({ terminalRegistry: { markEventGap: vi.fn() } }));
const snapshots = vi.hoisted(() => ({ files: vi.fn(), images: vi.fn() }));
vi.mock("./api", async (original) => {
  const actual = await original<typeof import("./api")>();
  return { ...actual, api: { ...actual.api, transferStatus: snapshots.files, dockerImagesImportStatus: snapshots.images } };
});

function file(id: string, state: Transfer["state"]): Transfer {
  return { id, host_id: "host", remote: "/tmp/file", name: "file", upload: true, bytes: 1, total: 2, state, error: null };
}

function image(id: string, state: string): ImageImportJob {
  return { id, host_id: "host", path: "/archive.tar", bytes: 1, total: 2, state, phase: "paused",
    expected: [], loaded: [], error: null, note: null };
}

beforeEach(() => {
  vi.spyOn(api, "databaseFileStatus").mockResolvedValue([]);
  vi.spyOn(api, "sqlActiveQueries").mockResolvedValue([]);
  vi.spyOn(api, "sqlSessionStates").mockResolvedValue([]);
  vi.spyOn(api, "sessionsAll").mockResolvedValue([]);
  vi.spyOn(useSync.getState(), "load").mockResolvedValue(undefined);
  vi.spyOn(useBackup.getState(), "load").mockResolvedValue(undefined);
  snapshots.files.mockResolvedValue([]);
  snapshots.images.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  useFiles.setState({ transfers: {} });
  useImageImports.setState({ jobs: {} });
});

it("recovers missed completions for every active upload state without replaying history", async () => {
  for (const state of ["running", "paused", "verifying"] as const) {
    dispatch({ type: "transfer", transfer: file(state, state) });
  }
  dispatch({ type: "image_import", job: image("import", "running") });
  snapshots.files.mockResolvedValue(["running", "paused", "verifying", "old"].map(id => file(id, "done")));
  snapshots.images.mockResolvedValue([image("import", "unknown"), image("old", "done")]);
  dispatch({ type: "events_lost", count: 4 });
  await vi.waitFor(() => {
    expect(Object.values(useFiles.getState().transfers).map(t => t.state)).toEqual(["done", "done", "done"]);
    expect(Object.values(useImageImports.getState().jobs).map(j => j.state)).toEqual(["unknown"]);
  });
});

it("recovers active jobs whose first event was missed even if SQL recovery fails", async () => {
  vi.mocked(api.sqlActiveQueries).mockRejectedValue(new Error("offline"));
  snapshots.files.mockResolvedValue([file("new", "paused")]);
  snapshots.images.mockResolvedValue([image("new", "running")]);
  dispatch({ type: "events_lost", count: 2 });
  await vi.waitFor(() => {
    expect(useFiles.getState().transfers.new?.state).toBe("paused");
    expect(useImageImports.getState().jobs.new?.state).toBe("running");
  });
});

it("ignores stale snapshots after fresh progress or dismissal", async () => {
  dispatch({ type: "transfer", transfer: file("f", "running") });
  dispatch({ type: "image_import", job: image("i", "running") });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  snapshots.files.mockReturnValue(pending.then(() => [file("f", "paused")]));
  snapshots.images.mockReturnValue(pending.then(() => [image("i", "running")]));
  dispatch({ type: "events_lost", count: 2 });
  await vi.waitFor(() => expect(snapshots.files).toHaveBeenCalled());
  dispatch({ type: "transfer", transfer: { ...file("f", "running"), bytes: 2 } });
  dispatch({ type: "image_import", job: image("i", "done") });
  useImageImports.getState().dismiss("i");
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(useFiles.getState().transfers.f.bytes).toBe(2);
  expect(useImageImports.getState().jobs.i).toBeUndefined();
});

it("retries a missed import result after unlocking without blocking file recovery", async () => {
  dispatch({ type: "transfer", transfer: file("f", "verifying") });
  dispatch({ type: "image_import", job: image("i", "running") });
  snapshots.files.mockResolvedValue([file("f", "done")]);
  snapshots.images.mockRejectedValueOnce(new Error("vault locked")).mockResolvedValue([image("i", "cancelled")]);
  dispatch({ type: "events_lost", count: 2 });
  await vi.waitFor(() => expect(useFiles.getState().transfers.f.state).toBe("done"));
  expect(snapshots.images).toHaveBeenCalledWith(["i"]);
  dispatch({ type: "vault_unlocked" });
  await vi.waitFor(() => expect(useImageImports.getState().jobs.i.state).toBe("cancelled"));
  // Buffered progress from before the snapshot must not revive finished work.
  dispatch({ type: "transfer", transfer: file("f", "running") });
  dispatch({ type: "image_import", job: image("i", "running") });
  expect(useFiles.getState().transfers.f.state).toBe("done");
  expect(useImageImports.getState().jobs.i.state).toBe("cancelled");
});

it("queues one follow-up per service when more gaps arrive during recovery", async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  snapshots.files.mockReturnValueOnce(waiting.then(() => [file("a", "paused")]))
    .mockResolvedValue([file("a", "verifying")]);
  snapshots.images.mockReturnValueOnce(waiting.then(() => [image("b", "running")]))
    .mockImplementation(async (ids: string[]) => ids.includes("b") ? [image("b", "done")] : []);
  for (let n = 0; n < 3; n++) dispatch({ type: "events_lost", count: 1 });
  release();
  await vi.waitFor(() => {
    expect(useFiles.getState().transfers.a?.state).toBe("verifying");
    expect(useImageImports.getState().jobs.b?.state).toBe("done");
  });
  expect(snapshots.files).toHaveBeenCalledTimes(2);
  expect(snapshots.images).toHaveBeenCalledTimes(2);
});

it("recovers results when all events were lost, including gaps before the start reply", async () => {
  const invoke = vi.mocked((await import("@tauri-apps/api/core")).invoke);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  invoke.mockImplementation(async (command) => {
    if (command === "hosts_list") return [];
    if (command === "sftp_upload") return ["fast-file"];
    if (command === "docker_images_import") {
      await waiting;
      return "fast-image";
    }
    throw new Error(command);
  });
  await api.sftpUpload("host", ["/file"], "/tmp");
  const started = api.dockerImagesImport({ host_id: "host", preview_id: "preview" }, true);
  snapshots.files.mockResolvedValue([{ ...file("fast-file", "done"), error: "file remains" }]);
  snapshots.images.mockImplementation(async (ids: string[]) => ids.includes("fast-image")
    ? [{ ...image("fast-image", "done"), note: "archive remains" }] : []);
  dispatch({ type: "events_lost", count: 5 });
  release();
  await started;
  await vi.waitFor(() => {
    expect(useFiles.getState().transfers["fast-file"]?.error).toBe("file remains");
    expect(useImageImports.getState().jobs["fast-image"]?.note).toBe("archive remains");
  });
  useFiles.getState().dismissTransfer("fast-file");
  useImageImports.getState().dismiss("fast-image");
  dispatch({ type: "events_lost", count: 1 });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(useFiles.getState().transfers).toEqual({});
  expect(useImageImports.getState().jobs).toEqual({});
});

it("recovers an accepted file when the batch rejects after a gap and keeps dismissed jobs hidden", async () => {
  const invoke = vi.mocked((await import("@tauri-apps/api/core")).invoke);
  const failure = { kind: "other", message: "transfer limit", started_ids: ["first", "second", "third", "fourth"] };
  let rejectBatch!: () => void;
  const reply = new Promise<never>((_, reject) => { rejectBatch = () => reject(failure); });
  invoke.mockReset().mockResolvedValueOnce([]).mockReturnValueOnce(reply);
  const upload = api.sftpUpload("host", ["1", "2", "3", "4", "5"], "/tmp");
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  dispatch({ type: "transfer", transfer: file("first", "done") });
  useFiles.getState().dismissTransfer("first");
  snapshots.files.mockResolvedValue([
    file("first", "done"), { ...file("second", "done"), error: "Check /tmp/stage.part" },
    file("third", "failed"), file("fourth", "cancelled"), file("old", "done"),
  ]);
  dispatch({ type: "events_lost", count: 3 });
  await vi.waitFor(() => expect(snapshots.files).toHaveBeenCalledOnce());
  rejectBatch();
  await expect(upload).rejects.toMatchObject({
    kind: "other", started_ids: failure.started_ids, message: "Started 4 of 5 uploads. transfer limit",
  });
  await vi.waitFor(() => expect(useFiles.getState().transfers.second?.error).toBe("Check /tmp/stage.part"));
  expect(Object.keys(useFiles.getState().transfers).sort()).toEqual(["fourth", "second", "third"]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("refreshes SSH independently of a failed SQL status request", async () => {
  vi.mocked(api.sqlActiveQueries).mockRejectedValue(new Error("offline"));
  dispatch({ type: "events_lost", count: 1 });
  await vi.waitFor(() => expect(api.sqlActiveQueries).toHaveBeenCalled());
  expect(api.sessionsAll).toHaveBeenCalledOnce();
});

it("keeps the newest SSH snapshot when connection events are lost in a burst", async () => {
  const host = { host_id: "burst", error: null, leases: 1, latency_ms: null };
  let first!: (values: SessionInfo[]) => void;
  let second!: (values: SessionInfo[]) => void;
  vi.mocked(api.sessionsAll)
    .mockReturnValueOnce(new Promise(resolve => { first = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { second = resolve; }));
  dispatch({ type: "events_lost", count: 1 });
  dispatch({ type: "events_lost", count: 1 });
  first([{ ...host, state: "reconnecting" }]);
  await Promise.resolve();
  second([{ ...host, state: "connected" }]);
  await vi.waitFor(() => expect(useSessions.getState().byHost.burst.state).toBe("connected"));
});
