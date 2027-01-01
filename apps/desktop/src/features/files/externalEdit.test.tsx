// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { FileEntry } from "../../ipc/bindings/FileEntry";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), editOpen: vi.fn(), editUpload: vi.fn(), openPath: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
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
import { dispatch } from "../../ipc/events";
import { useDialogs } from "../../stores/dialogs";
import { editKey, useFiles } from "../../stores/files";
import { emptyHost, useHosts } from "../../stores/hosts";
import { useSessions } from "../../stores/sessions";
import { useVault } from "../../stores/vault";

const hostId = "host";
const remote = "/dir/config.txt";
const local = "/cache/edit-copies/fixture/config.txt";
const file: FileEntry = { name: "config.txt", path: remote, kind: "file", size: 1, mtime: 2, mode: null };
const key = editKey(hostId, remote);
const server = { ...emptyHost(), id: hostId, name: "Configuration", address: "conf.prod.test", port: 2222, env_label: "prod" as const };
const session = { host_id: hostId, state: "connected" as const, latency_ms: null, error: null, leases: 1 };

async function withBrowser(run: (element: HTMLDivElement) => Promise<void>, stripOnly = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ipc.editOpen.mockReset().mockResolvedValue(local);
  ipc.editUpload.mockReset().mockResolvedValue(undefined);
  ipc.openPath.mockReset().mockResolvedValue(undefined);
  ipc.invoke.mockReset().mockImplementation(async (command: string, args: unknown) => {
    if (command === "hosts_list") return [server];
    if (command === "edit_open") return ipc.editOpen(args);
    if (command === "edit_upload") return ipc.editUpload(args);
    throw new Error(`Unexpected IPC command ${command}`);
  });
  const previous = useVault.getState().status;
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 } });
  useFiles.setState({ byHost: {}, edits: {}, transfers: {} });
  useHosts.setState({ hosts: [server] });
  useSessions.setState({ byHost: { [hostId]: session } });
  useDialogs.setState({ current: null, queue: [] });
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
    useHosts.setState({ hosts: [] });
    useSessions.setState({ byHost: {} });
    useDialogs.setState({ current: null, queue: [] });
    vi.unstubAllGlobals();
  }
}

const editButton = (element: HTMLDivElement, label: string) =>
  Array.from(element.querySelectorAll("button")).find((item) => item.textContent === label)!;

async function resolveReview(ok: boolean) {
  const request = useDialogs.getState().current;
  if (request?.kind !== "confirm") throw new Error("Expected an upload confirmation");
  await act(async () => {
    request.resolve(ok);
    useDialogs.getState().done();
  });
}

it.each(["pending", "conflict"] as const)("reviews a %s upload with the exact production target and preserves it if declined", async (state) => {
  await withBrowser(async (element) => {
    const edit = { hostId, remote, local, state, message: null, at: 10 };
    const label = state === "pending" ? "Review upload" : "Overwrite server copy";
    await act(async () => useFiles.getState().setEdit(edit));
    await act(async () => editButton(element, label).click());
    expect(useDialogs.getState().current).toMatchObject({
      kind: "confirm",
      preview: expect.stringContaining(remote),
      danger: true,
    });
    const dialog = useDialogs.getState().current;
    expect(dialog?.kind === "confirm" && `${dialog.title} ${dialog.body} ${dialog.preview}`).toEqual(expect.stringContaining("PRODUCTION"));
    expect(dialog?.kind === "confirm" && `${dialog.title} ${dialog.body} ${dialog.preview}`).toEqual(expect.stringContaining("conf.prod.test:2222"));
    expect(dialog?.kind === "confirm" && dialog.preview).toEqual(expect.stringContaining(local));
    expect(ipc.editUpload).not.toHaveBeenCalled();
    await resolveReview(false);
    expect(useFiles.getState().edits[key]).toEqual(edit);
    expect(ipc.editUpload).not.toHaveBeenCalled();
    await act(async () => editButton(element, label).click());
    await resolveReview(true);
    expect(ipc.editUpload).toHaveBeenCalledExactlyOnceWith({ hostId, remote, force: state === "conflict", confirmed: true });
  }, true);
});

it("keeps a pending draft when the server disconnects during review", async () => {
  await withBrowser(async (element) => {
    const edit = { hostId, remote, local, state: "pending" as const, message: null, at: 10 };
    await act(async () => useFiles.getState().setEdit(edit));
    await act(async () => editButton(element, "Review upload").click());
    await act(async () => useSessions.getState().setInfo({ ...session, state: "reconnecting" }));
    await resolveReview(true);
    expect(ipc.editUpload).not.toHaveBeenCalled();
    expect(useFiles.getState().edits[key]).toEqual(edit);
    expect(element.textContent).toContain("Reconnect to review upload");
    await act(async () => editButton(element, "Open local copy").click());
    expect(ipc.openPath).toHaveBeenCalledExactlyOnceWith(local);
    await act(async () => useSessions.getState().setInfo(session));
    expect(editButton(element, "Review upload").disabled).toBe(false);
  }, true);
});

it("keeps the draft available when upload fails and only dismisses its notice after confirmation", async () => {
  await withBrowser(async (element) => {
    const edit = { hostId, remote, local, state: "conflict" as const, message: null, at: 10 };
    await act(async () => useFiles.getState().setEdit(edit));
    ipc.editUpload.mockImplementationOnce(async () => {
      dispatch({ type: "edit_sync", host_id: hostId, remote, state: "error", message: "Connection interrupted" });
      throw new Error("Connection interrupted");
    });
    await act(async () => editButton(element, "Overwrite server copy").click());
    await resolveReview(true);
    expect(useFiles.getState().edits[key]).toMatchObject({ hostId, remote, local, state: "conflict", message: "Connection interrupted" });
    expect(element.textContent).toContain("Connection interrupted");
    await act(async () => editButton(element, "Keep draft and dismiss").click());
    expect(useDialogs.getState().current).toMatchObject({ kind: "confirm", preview: local });
    await resolveReview(false);
    expect(useFiles.getState().edits[key]?.state).toBe("conflict");
    await act(async () => editButton(element, "Keep draft and dismiss").click());
    await resolveReview(true);
    expect(element.querySelector('[aria-label="Local edits"]')).toBeNull();
    await act(async () => dispatch({ type: "edit_sync", host_id: hostId, remote, state: "pending", message: null }));
    expect(useFiles.getState().edits[key]).toMatchObject({ state: "pending", local });
    await act(async () => editButton(element, "Review upload").click());
    expect(useDialogs.getState().current).toMatchObject({ kind: "confirm", preview: expect.stringContaining(local) });
    await resolveReview(false);
    expect(ipc.editOpen).not.toHaveBeenCalled();
    expect(ipc.editUpload).toHaveBeenCalledOnce();
  }, true);
});

it("requires a local path before reviewing an upload", async () => {
  await withBrowser(async (element) => {
    await act(async () => useFiles.getState().setEdit({ hostId, remote, local: "", state: "pending", message: null, at: 10 }));
    expect(editButton(element, "Review upload").disabled).toBe(true);
    await act(async () => editButton(element, "Open local copy").click());
    expect(useFiles.getState().edits[key]?.local).toBe(local);
    expect(editButton(element, "Review upload").disabled).toBe(false);
  }, true);
});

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
