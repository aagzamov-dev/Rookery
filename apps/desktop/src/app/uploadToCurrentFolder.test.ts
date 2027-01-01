import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../ipc/api";
import { useFiles } from "../stores/files";
import { notify } from "../stores/notifications";
import { useSessions } from "../stores/sessions";
import { uploadToCurrentFolder } from "./uploadToCurrentFolder";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../stores/notifications", () => ({ notify: vi.fn() }));

beforeEach(() => {
  useSessions.getState().setInfo({ host_id: "host", state: "connected", latency_ms: null, error: null, leases: 1 });
  useFiles.getState().patch("host", { path: "/uploads" });
  vi.mocked(open).mockResolvedValue(["one", "two"]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  useFiles.setState({ byHost: {} });
  useSessions.setState({ byHost: {} });
});

it("shows the rejection when no transfer slot is free", async () => {
  const message = "Four transfers are already running; wait for one to finish";
  const upload = vi.spyOn(api, "sftpUpload").mockRejectedValue({ kind: "other", message });
  await uploadToCurrentFolder("host");
  expect(upload).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith("Upload could not start", message);
});

it("keeps the accepted count for a partial batch", async () => {
  vi.spyOn(api, "sftpUpload").mockRejectedValue({ started_ids: ["first"], message: "Started 1 of 2 uploads. No slots left." });
  await uploadToCurrentFolder("host");
  expect(notify).toHaveBeenCalledWith("Some uploads could not start", expect.stringContaining("Started 1 of 2"));
});

it("does not report a declined confirmation as a failure", async () => {
  vi.spyOn(api, "sftpUpload").mockRejectedValue(new Error("Change cancelled."));
  await uploadToCurrentFolder("host");
  expect(notify).not.toHaveBeenCalled();
});

it("does not upload to a stale folder after a native picker returns", async () => {
  const upload = vi.spyOn(api, "sftpUpload").mockResolvedValue([]);
  const choosing = uploadToCurrentFolder("host");
  useFiles.getState().patch("host", { path: "/other" });
  await choosing;
  expect(upload).not.toHaveBeenCalled();
});
