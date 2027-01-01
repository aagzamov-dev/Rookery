// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerImage } from "../../ipc/bindings/DockerImage";
import type { Host } from "../../ipc/bindings/Host";
import type { ImageImportJob } from "../../ipc/bindings/ImageImportJob";
import type { ImageExportJob } from "../../ipc/bindings/ImageExportJob";

const ipc = vi.hoisted(() => ({ open: vi.fn(), inspect: vi.fn(), check: vi.fn(), start: vi.fn(), cancel: vi.fn(), exportCancel: vi.fn(), images: vi.fn(), sudoState: vi.fn(), sudoSet: vi.fn(), identitiesList: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: ipc.open, save: vi.fn() }));
vi.mock("../../ipc/api", () => ({
  api: {
    dockerImageArchiveInspect: ipc.inspect,
    dockerImageImportCheck: ipc.check,
    dockerImagesImport: ipc.start,
    dockerImagesImportCancel: ipc.cancel,
    dockerImagesExportCancel: ipc.exportCancel,
    dockerImages: ipc.images,
    sudoState: ipc.sudoState,
    sudoSet: ipc.sudoSet,
    identitiesList: ipc.identitiesList,
  },
  asCoreError: (error: unknown) => ({ message: error instanceof Error ? error.message : String(error) }),
}));

import { useDialogs } from "../../stores/dialogs";
import { useDockerImages, useImageExports, useImageImports } from "../../stores/docker";
import { emptyIdentity, useHosts } from "../../stores/hosts";
import { useSessions } from "../../stores/sessions";
import { DialogHost } from "../../ui/DialogHost";
import { ImagesView } from "./ImagesView";

const identity = { ...emptyIdentity(), id: "private-production", name: "Production test login", username: "deploy", has_password: true };
const host: Host = {
  id: "host", name: "Production test", address: "localhost", port: 22, env_label: "prod", group_id: null, tags: [], identity_id: identity.id, jump_host_id: null,
  theme: null, start_view: "docker", start_folder: "/", auto_reconnect: true, keepalive_s: 30, terminal_mode: "standard", restore_terminals: true, log_session: false,
  refresh: { mode: "inherit", interval_s: null, collect: null, desktop: null, mobile: null, wifi_only: null }, sort: 0, created_at: 0, updated_at: 0,
};
const used: DockerImage = { id: "1".repeat(64), repository: "app", tag: "1", reference: "app:1", size: 10, created_at: 1, containers: ["stopped-web"] };
const unused: DockerImage = { id: "2".repeat(64), repository: "app", tag: "2", reference: "app:2", size: 10, created_at: 1, containers: [] };
const result = { id: "preview", info: { tags: ["app:1", "app:2", "app:3"], tag_ids: [{ tag: "app:2", ids: [unused.id] }], file_bytes: 2000, tar_bytes: 4000, gzip: true, unreadable_names: 0 } };
const importJob: ImageImportJob = {
  id: "job", host_id: host.id, path: "/tmp/archive.tar.gz", state: "running", phase: "paused", bytes: 2000, total: 4000,
  loaded: [], expected: [{ tag: "app:2", ids: [unused.id] }], error: null, note: null,
};
let element: HTMLDivElement;
let root: Root;

function findButton(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label);
}

async function click(label: string) {
  const button = findButton(label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

function setInput(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  // Use the native setter so React observes the change.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function render(disconnected = false) {
  await act(async () => root.render(<><ImagesView hostId={host.id} disconnected={disconnected} onTab={() => {}} /><DialogHost /></>));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
  ipc.open.mockReset().mockResolvedValue("/tmp/archive.tar.gz");
  ipc.inspect.mockReset().mockResolvedValue(result);
  ipc.check.mockReset().mockResolvedValue({ space: { problem: null, warning: null, upload_dir: "/var/tmp" }, images: [used, unused] });
  ipc.start.mockReset().mockResolvedValue("job");
  ipc.cancel.mockReset().mockResolvedValue(undefined);
  ipc.exportCancel.mockReset().mockResolvedValue(undefined);
  ipc.images.mockReset().mockResolvedValue([used, unused]);
  ipc.sudoState.mockReset().mockResolvedValue({ enabled: false, has_password: false, error: null });
  ipc.sudoSet.mockReset().mockResolvedValue({ enabled: true, has_password: true, error: null });
  ipc.identitiesList.mockReset().mockResolvedValue([{ ...identity, has_sudo: true, updated_at: 1 }]);
  useHosts.setState({ hosts: [host], groups: [], identities: [identity] });
  useSessions.setState({ byHost: { [host.id]: { host_id: host.id, state: "connected", latency_ms: 1, error: null, leases: 1 } } });
  useDialogs.setState({ current: null, queue: [] });
  useDockerImages.setState({ byHost: { [host.id]: { images: [used, unused], error: null, at: 1, loading: false } } });
  useImageExports.setState({ jobs: {} });
  useImageImports.setState({ jobs: {}, recent: {} });
});

it("reuses the saved sudo login from Images without asking for a password", async () => {
  ipc.sudoState.mockResolvedValue({ enabled: false, has_password: true, error: null });
  await render();
  await click("sudo");
  expect(document.querySelector('[role="dialog"] input[type="password"]')).toBeNull();
  await click("Use sudo");
  expect(ipc.sudoSet).toHaveBeenCalledWith(host.id, true, undefined, undefined);
});

it("saves a newly entered sudo password by default for a private login from Images", async () => {
  await render();
  await click("sudo");
  await act(async () => setInput('[role="dialog"] input[type="password"]', "test password"));
  await click("Use sudo");
  expect(ipc.sudoSet).toHaveBeenCalledWith(host.id, true, "test password", identity.id);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  vi.unstubAllGlobals();
});

it("shows all archive tags and requires the production name before upload", async () => {
  await render();
  await click("Import…");
  const dialog = document.querySelector('[role="dialog"]')!;
  const rows = [...dialog.querySelectorAll("li")].map((row) => row.textContent);
  expect(rows).toEqual(["app:1Replaces existing tag", "app:2Already present", "app:3New"]);
  expect(dialog.querySelector("details")?.hasAttribute("open")).toBe(false);
  expect(findButton("Import")?.disabled).toBe(true);
  expect(ipc.start).not.toHaveBeenCalled();

  await act(async () => setInput('[aria-label="Confirmation text"]', host.name));
  await click("Import");
  expect(ipc.start).toHaveBeenCalledWith({ host_id: "host", preview_id: "preview" }, true);
});

it("retries a failed server check using the same inspected archive", async () => {
  ipc.check.mockRejectedValueOnce(new Error("SSH unavailable"));
  await render();
  await click("Import…");
  expect(element.textContent).toContain("SSH unavailable");
  expect(element.textContent).toContain("archive.tar.gz");
  expect(ipc.start).not.toHaveBeenCalled();

  await click("Retry server check");
  expect(ipc.inspect).toHaveBeenCalledTimes(1);
  expect(ipc.check).toHaveBeenCalledTimes(2);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});

it("keeps a paused job cancellable and resets the filters after an image check retry", async () => {
  useImageImports.getState().received(importJob);
  await render();
  expect(element.textContent).toContain("Paused · waiting for server");
  await click("Cancel");
  expect(ipc.cancel).toHaveBeenCalledWith("job");

  await click("Used");
  expect(element.querySelector('[aria-label="Select app:1"]')).not.toBeNull();
  expect(element.querySelector('[aria-label="Select app:2"]')).toBeNull();
  await act(async () => setInput('[aria-label="Filter images"]', "app:1"));

  ipc.images.mockRejectedValueOnce(new Error("Refresh failed"));
  await act(async () => useImageImports.getState().received({ ...importJob, state: "done", phase: "", loaded: ["app:2"] }));
  expect(element.textContent).toContain("Docker load finished. Image list couldn’t refresh.");
  expect(findButton("View imported images")).toBeUndefined();

  await click("Retry image check");
  await click("View imported images");
  expect(findButton("All")?.getAttribute("aria-pressed")).toBe("true");
  expect(element.querySelector<HTMLInputElement>('[aria-label="Filter images"]')?.value).toBe("");
  expect(element.querySelector('[aria-label="Select app:2"]')).not.toBeNull();
});

it("keeps cached images browsable offline and refreshes them after reconnect", async () => {
  await render(true);
  expect(element.textContent).toContain("Cached images may be out of date");
  expect(findButton("Import…")?.disabled).toBe(true);
  expect(findButton("Refresh images")?.disabled).toBe(true);
  await click("Unused");
  expect(element.querySelector('[aria-label="Select app:2"]')).not.toBeNull();
  expect(ipc.images).not.toHaveBeenCalled();
  await render();
  expect(ipc.images).toHaveBeenCalledWith(host.id);
  expect(findButton("Import…")?.disabled).toBe(false);
});

it("shows a visible refresh label and reloads the image inventory", async () => {
  await render();
  expect(findButton("Refresh images")?.textContent).toContain("Refresh");
  await click("Refresh images");
  expect(ipc.images).toHaveBeenCalledWith(host.id);
});

it("exposes image export progress and preserves cancellation", async () => {
  const job: ImageExportJob = {
    id: "export-job", host_id: host.id, path: "/tmp/export.tar", state: "running",
    total: 1, current: used.reference, bytes: 100, expected_bytes: 200, file_bytes: 0,
    gzip: false, error: null,
  };
  useImageExports.setState({ jobs: { [job.id]: job } });
  await render();
  const progress = element.querySelector('[role="progressbar"][aria-label="Image download"]');
  expect(progress?.getAttribute("aria-valuenow")).toBe("50");
  await click("Cancel");
  expect(ipc.exportCancel).toHaveBeenCalledWith(job.id);
});

it("does not attribute matching tags from another daemon to an unconfirmed load", async () => {
  useImageImports.getState().received({
    ...importJob, state: "unknown", phase: "", loaded: [], note: "The Docker daemon changed since preflight.",
  });
  await render();
  expect(element.textContent).toContain("Import result unknown");
  expect(element.textContent).not.toContain("Expected images are present");
  expect(findButton("View imported images")).toBeUndefined();
  expect(findButton("Review import again")).toBeDefined();
});

it("opens a fresh preview before retrying an unconfirmed Docker load", async () => {
  useImageImports.getState().received({ ...importJob, state: "unknown", phase: "", loaded: ["app:2"] });
  await render();
  expect(element.textContent).toContain("Load result unconfirmed");
  await click("Review import again");
  expect(ipc.open).not.toHaveBeenCalled();
  expect(ipc.inspect).toHaveBeenCalledWith(host.id, importJob.path);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(ipc.start).not.toHaveBeenCalled();
});
