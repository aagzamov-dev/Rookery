// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { open, save } from "@tauri-apps/plugin-dialog";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import type { Transfer } from "../../ipc/bindings/Transfer";
import { useFiles } from "../../stores/files";
import { emptyHost, useHosts } from "../../stores/hosts";
import { useSessions } from "../../stores/sessions";
import { useVault } from "../../stores/vault";
import { TransfersStrip } from "./TransfersStrip";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

const hostId = "test-host";
const vault = { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 };
const download: Transfer = {
  id: "download", host_id: hostId, name: "report.txt", upload: false, remote: "/srv/report.txt",
  bytes: 0, total: 4 * 1024 ** 2, state: "running", error: null,
};
const upload: Transfer = {
  ...download, id: "upload", name: "assets/ (3 files)", upload: true, remote: "/srv/assets",
};
const regular: Transfer = { ...upload, id: "regular", name: "regular.txt", remote: "/srv/regular.txt", state: "failed" };
const originalFile = "/home/me/regular.txt";

let root: ReturnType<typeof createRoot>;
let element: HTMLDivElement;
const button = (label: string) => [...element.querySelectorAll("button")].find((item) => item.textContent?.includes(label));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  useFiles.setState({ transfers: {}, edits: {} });
  useHosts.setState({ hosts: [{ ...emptyHost(null), id: hostId }] });
  useSessions.setState({
    byHost: { [hostId]: { host_id: hostId, state: "connected", latency_ms: 1, leases: 1, error: null } },
    attachIds: { [hostId]: "original-lease" },
  });
  useVault.setState({ status: vault });
  element = document.createElement("div");
  root = createRoot(element);
  await act(async () => root.render(<TransfersStrip hostId={hostId} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  useFiles.setState({ transfers: {} });
  useHosts.setState({ hosts: [] });
  useSessions.setState({ byHost: {}, attachIds: {} });
  useVault.setState({ status: null });
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows directions, rate and ETA, then keeps terminal rows in collapsible session history", async () => {
  const { setTransfer } = useFiles.getState();
  await act(async () => {
    setTransfer(download);
    setTransfer({ ...upload, bytes: 1024 ** 2 });
    setTransfer({ ...download, id: "other", host_id: "other-host", name: "Other report" });
  });
  await act(async () => {
    vi.advanceTimersByTime(1000);
    setTransfer({ ...download, bytes: 1024 ** 2 });
  });

  expect(element.textContent).toContain("2 active");
  expect(element.textContent).toContain("1.0 MB/s · About 3s left to download");
  expect(element.textContent).toContain("3 files");
  expect(element.textContent).toContain("Server /srv/assets");
  expect(element.textContent).toContain("Server /srv/report.txt");
  expect(element.textContent).not.toContain("Other report");

  await act(async () => setTransfer({ ...download, state: "done", bytes: download.total }));
  expect(element.textContent).toContain("Session history");
  expect(element.textContent).toContain("Done");
  expect(element.textContent).not.toContain("left to download");

  expect(button("Transfers")?.getAttribute("aria-expanded")).toBe("true");
  await act(async () => button("Transfers")?.click());
  expect(button("Transfers")?.getAttribute("aria-expanded")).toBe("false");
  expect(element.textContent).not.toContain("report.txt");
  expect(element.querySelector('[role="progressbar"]')).toBeNull();
});

it("preserves the active-upload strip outside Files", async () => {
  await act(async () => root.render(<TransfersStrip hostId={hostId} activeUploadsOnly />));
  const { setTransfer } = useFiles.getState();
  await act(async () => {
    setTransfer({ ...upload, state: "paused" });
    setTransfer(download);
    setTransfer({ ...upload, id: "finished", name: "Finished upload", state: "done" });
  });
  expect(element.textContent).toContain("Paused");
  expect(element.textContent).not.toMatch(/report.txt|Finished upload|Session history/);
});

it("retries a failed download through a fresh save choice", async () => {
  const start = vi.spyOn(api, "sftpDownload").mockResolvedValue("fresh-download");
  vi.mocked(save).mockResolvedValue("/chosen/report.txt");
  await act(async () => useFiles.getState().setTransfer({ ...download, state: "failed", error: "Destination changed" }));
  expect(button("Retry")).toBeDefined();
  await act(async () => button("Retry")?.click());
  expect(save).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledExactlyOnceWith(hostId, download.remote, "/chosen/report.txt");
  expect(element.textContent).toContain("Destination changed");
});

it("drops a retry choice that returns after the workspace has locked and unlocked", async () => {
  const start = vi.spyOn(api, "sftpDownload").mockResolvedValue("fresh-download");
  vi.mocked(save).mockImplementation(async () => {
    useVault.getState().markLocked();
    useVault.getState().setStatus({ ...vault });
    return "/chosen/report.txt";
  });
  await act(async () => useFiles.getState().setTransfer({ ...download, state: "failed" }));
  await act(async () => button("Retry")?.click());
  expect(save).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(button("Retry")).toBeDefined();
});

it("attaches paths before or after the transfer arrives and clears them on lock", async () => {
  const { setTransfer, setTransferLocalPath } = useFiles.getState();
  const unseen = { ...download, id: "unseen", name: "unseen.txt" };
  await act(async () => {
    setTransferLocalPath(hostId, download.id, "/home/me/report.txt");
    setTransfer(download);
    setTransfer(upload);
    setTransferLocalPath(hostId, upload.id, "/home/me/assets");
    setTransferLocalPath(hostId, unseen.id, "/private/unseen.txt");
  });
  expect(element.textContent).toContain("Local /home/me/report.txt");
  expect(element.textContent).toContain("Local /home/me/assets");

  await act(async () => {
    useVault.getState().markLocked();
    setTransferLocalPath(hostId, download.id, "/private/locked.txt");
    useVault.getState().setStatus({ ...vault });
    setTransfer(unseen);
  });
  expect(element.textContent).not.toMatch(/Local \/home\/me|Local \/private/);
  expect(element.textContent).toContain("Server /srv/assets");
});

it("starts a new regular-file upload and offers no direct retry for a partial folder", async () => {
  const start = vi.spyOn(api, "sftpUpload").mockResolvedValue(["fresh-upload"]);
  vi.mocked(open).mockResolvedValue(originalFile);
  const { setTransfer, setTransferLocalPath } = useFiles.getState();
  await act(async () => {
    setTransfer({ ...upload, state: "failed" });
    setTransferLocalPath(hostId, upload.id, "/home/me/assets");
    setTransfer(regular);
    setTransferLocalPath(hostId, regular.id, originalFile);
  });
  expect([...element.querySelectorAll('button[aria-label^="Retry"]')].map((item) => item.getAttribute("aria-label")))
    .toEqual(["Retry upload of regular.txt"]);
  await act(async () => button("Retry")?.click());
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: false, multiple: false, defaultPath: originalFile }));
  expect(start).toHaveBeenCalledExactlyOnceWith(hostId, [originalFile], "/srv", expect.any(Function));
  expect(button("Retry")).toBeUndefined();
  expect(element.textContent).toContain("Session history");
});

it.each([
  { label: "the picker is cancelled", chosen: null },
  { label: "another file is selected", chosen: "/home/me/other.txt" },
  {
    label: "the server lease changes before the picker returns", chosen: originalFile,
    update: () => useSessions.setState({ attachIds: { [hostId]: "replacement-lease" } }),
  },
  {
    label: "the destination changes before the picker returns", chosen: originalFile,
    update: () => useFiles.getState().setTransfer({ ...regular, remote: "/elsewhere/regular.txt" }),
  },
])("leaves the failed transfer retryable when $label", async ({ chosen, update }) => {
  const start = vi.spyOn(api, "sftpUpload").mockResolvedValue(["fresh-upload"]);
  vi.mocked(open).mockImplementation(async () => {
    update?.();
    return chosen;
  });
  await act(async () => {
    useFiles.getState().setTransfer(regular);
    useFiles.getState().setTransferLocalPath(hostId, regular.id, originalFile);
  });
  await act(async () => button("Retry")?.click());
  expect(open).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(button("Retry")?.disabled).toBe(false);
});
