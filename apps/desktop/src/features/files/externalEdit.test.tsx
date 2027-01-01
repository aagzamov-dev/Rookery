// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { FileEntry } from "../../ipc/bindings/FileEntry";

const ipc = vi.hoisted(() => ({ editOpen: vi.fn(), openPath: vi.fn() }));
vi.mock("../../ipc/api", () => ({
  api: { editOpen: ipc.editOpen },
  asCoreError: (error: Error) => error,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: ipc.openPath }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    measure: () => {},
    getTotalSize: () => 32 * count,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: 32 * index })),
  }),
}));

import { FileBrowser } from "./FileBrowser";
import { TransfersStrip } from "./TransfersStrip";
import { editKey, useFiles } from "../../stores/files";
import { useVault } from "../../stores/vault";

const hostId = "host";
const remote = "/dir/config.txt";
const local = "/cache/edit-copies/fixture/config.txt";
const file: FileEntry = { name: "config.txt", path: remote, kind: "file", size: 1, mtime: 2, mode: null };
const key = editKey(hostId, remote);

async function withBrowser(run: (element: HTMLDivElement) => Promise<void>, stripOnly = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ipc.editOpen.mockReset().mockResolvedValue(local);
  ipc.openPath.mockReset().mockResolvedValue(undefined);
  const previous = useVault.getState().status;
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 } });
  useFiles.setState({ byHost: {}, edits: {}, transfers: {} });
  useFiles.getState().patch(hostId, { path: "/dir", listings: { "/dir": { at: Date.now(), entries: [file] } } });
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(stripOnly ? <TransfersStrip hostId={hostId} /> : <FileBrowser hostId={hostId} visible={false} variant="full" />));
    await run(element);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    useVault.setState({ status: previous });
    vi.unstubAllGlobals();
  }
}

it.each(["pending", "error", "conflict"] as const)("keeps %s status when reopening an active local copy", async (state) => {
  await withBrowser(async (element) => {
    const edit = { hostId, remote, local, state, message: "Earlier edit status", at: 10 };
    await act(async () => useFiles.getState().setEdit(edit));
    const button = element.querySelector<HTMLButtonElement>('button[aria-label="Edit locally (review before upload)"]')!;
    await act(async () => button.click());
    expect(ipc.openPath).toHaveBeenCalledExactlyOnceWith(local);
    expect(useFiles.getState().edits[key]).toEqual(edit);
  });
});

it.each([false, true])("does not launch a late download after lock (unlocked again: %s)", async (again) => {
  await withBrowser(async (element) => {
    ipc.editOpen.mockImplementationOnce(async () => {
      const status = useVault.getState().status!;
      useVault.getState().markLocked();
      if (again) useVault.getState().setStatus({ ...status });
      return local;
    });
    const button = element.querySelector<HTMLButtonElement>('button[aria-label="Edit locally (review before upload)"]')!;
    await act(async () => button.click());
    expect(ipc.editOpen).toHaveBeenCalledOnce();
    expect(ipc.openPath).not.toHaveBeenCalled();
  });
});

it("does not launch a conflict copy if the workspace locks during lookup", async () => {
  await withBrowser(async (element) => {
    const edit = { hostId, remote, local: "", state: "conflict" as const, message: "Changed remotely", at: 10 };
    await act(async () => useFiles.getState().setEdit(edit));
    ipc.editOpen.mockImplementationOnce(async () => {
      useVault.getState().markLocked();
      return local;
    });
    const button = Array.from(element.querySelectorAll("button")).find((item) => item.textContent === "Open local copy")!;
    await act(async () => button.click());
    expect(ipc.editOpen).toHaveBeenCalledOnce();
    expect(ipc.openPath).not.toHaveBeenCalled();
    expect(useFiles.getState().edits[key]).toEqual(edit);
  }, true);
});

it("opens a conflict's local draft and keeps the conflict visible", async () => {
  await withBrowser(async (element) => {
    const edit = { hostId, remote, local, state: "conflict" as const, message: "Changed remotely", at: 10 };
    await act(async () => useFiles.getState().setEdit(edit));
    const button = Array.from(element.querySelectorAll("button")).find((item) => item.textContent === "Open local copy")!;
    await act(async () => button.click());
    expect(ipc.openPath).toHaveBeenCalledExactlyOnceWith(local);
    expect(ipc.editOpen).not.toHaveBeenCalled();
    expect(useFiles.getState().edits[key]).toEqual(edit);
    expect(element.textContent).toContain("Use Download in Files to save a separate server copy.");
    ipc.openPath.mockRejectedValueOnce(new Error("No default editor"));
    await act(async () => button.click());
    expect(element.querySelector('[role="status"]')?.textContent).toBe("No default editor");
    expect(useFiles.getState().edits[key]).toEqual(edit);
  }, true);
});

it("adds the local path without hiding a save event that arrives before the open response", async () => {
  await withBrowser(async (element) => {
    const edit = { hostId, remote, local: "", state: "pending" as const, message: "Local changes", at: 10 };
    ipc.editOpen.mockImplementationOnce(async () => {
      useFiles.getState().setEdit(edit);
      return local;
    });
    const button = element.querySelector<HTMLButtonElement>('button[aria-label="Edit locally (review before upload)"]')!;
    await act(async () => button.click());
    expect(useFiles.getState().edits[key]).toEqual({ ...edit, local });
  });
});
