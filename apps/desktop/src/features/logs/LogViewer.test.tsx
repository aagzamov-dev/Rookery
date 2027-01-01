// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LogViewer } from "./LogViewer";

const native = vi.hoisted(() => ({ save: vi.fn(), write: vi.fn(), copy: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: native.save }));
vi.mock("../../ipc/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../ipc/api")>();
  return { ...original, api: { ...original.api, fileWriteText: native.write, clipboardWrite: native.copy } };
});

let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function click(label: string) {
  const button = [...node.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  return act(async () => button!.click());
}

it("copies and downloads the whole filtered selection, including lines outside the viewport", async () => {
  const matches = Array.from({ length: 2_400 }, (_, index) => `2026-12-31T23:00:00Z WARN retry ${index}`);
  const other = Array.from({ length: 2_599 }, (_, index) => `ERROR retry ${index}`);
  native.save.mockResolvedValue("/tmp/worker.log");
  await act(async () => root.render(<LogViewer title="Worker logs" lines={[...matches, ...other, "WARN ready"]} ended={null} live compactActions />));
  const download = node.querySelector<HTMLButtonElement>('button[aria-label="Download shown logs"]');
  expect(download?.title).toBe("Download shown logs");
  expect(download?.textContent).toBe("");
  const input = node.querySelector<HTMLInputElement>('input[aria-label="Search logs"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Retry");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(`Warnings ${(2_401).toLocaleString()}`);
  expect(node.querySelectorAll("[data-index]").length).toBeLessThan(matches.length);
  await click("Copy shown logs");
  await click("Download shown logs");
  const expected = matches.join("\n");
  expect(native.copy).toHaveBeenCalledExactlyOnceWith(expected);
  expect(native.write).toHaveBeenCalledExactlyOnceWith("/tmp/worker.log", expected);
});

it("explains how to save a smaller selection after a size-limit error", async () => {
  native.save.mockResolvedValue("/tmp/worker.log");
  native.write.mockRejectedValue({ kind: "other", message: "export is larger than 5 MB" });
  await act(async () => root.render(<LogViewer title="Worker logs" lines={["INFO ready"]} ended={null} live={false} />));
  await click("Download shown logs");
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("shorter period or narrow the filters");
});

it("leaves the file untouched when the save dialog is cancelled", async () => {
  native.save.mockResolvedValue(null);
  await act(async () => root.render(<LogViewer title="Worker logs" lines={["INFO ready"]} ended={null} live={false} />));
  await click("Download shown logs");
  expect(native.save).toHaveBeenCalledOnce();
  expect(native.write).not.toHaveBeenCalled();
});

it("keeps the same line in view when the live buffer evicts earlier lines", async () => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(126);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(126);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(2100);

  const lines = Array.from({ length: 100 }, (_, index) => `INFO record ${index}`);
  const render = (lines: string[]) => act(async () => root.render(<LogViewer title="Worker logs" lines={lines} ended={null} live />));
  await render(lines);
  const viewport = node.querySelector<HTMLElement>('[aria-label="Log lines"]')!;
  await act(async () => {
    viewport.scrollTop = 1050;
    viewport.dispatchEvent(new Event("scroll"));
  });
  const row = viewport.querySelector('[data-index="50"]');
  expect(row?.textContent).toBe("INFO record 50");
  await render([...lines.slice(2), "INFO record 100", "INFO record 101"]);

  expect(viewport.querySelector('[data-index="48"]')).toBe(row);
  expect(viewport.scrollTop).toBe(1008);
  expect(node.textContent).toContain("Jump to latest");
});
