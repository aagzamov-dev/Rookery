// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SearchResult } from "../../ipc/bindings/SearchResult";

const ipc = vi.hoisted(() => ({ searchRun: vi.fn(), searchCancel: vi.fn(), open: vi.fn(), reveal: vi.fn() }));
vi.mock("../../ipc/api", () => ({ api: { ...ipc, sftpHome: async () => "/srv" }, asCoreError: (cause: Error) => cause }));
vi.mock("../editor/actions", () => ({ openFileOrSudo: ipc.open, queueLineReveal: ipc.reveal }));

import { serverTabId, useTabs } from "../../stores/tabs";
import { SearchView } from "./SearchView";

const result: SearchResult = {
  hits: [{ path: "/srv/config/app.conf", line: 3, text: "needle" }, { path: "/srv/config/app.conf", line: 15, text: "second needle" }],
  truncated: false, timed_out: false, warnings: [], warning_count: 0,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  ipc.searchRun.mockReset().mockResolvedValue(result);
  ipc.searchCancel.mockReset().mockResolvedValue(undefined);
  ipc.open.mockReset().mockResolvedValue({ key: "host|/srv/config/app.conf" });
  ipc.reveal.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function withSearch(test: (element: HTMLElement) => Promise<void>) {
  const previousTabs = useTabs.getState();
  previousTabs.openServer("host", "search");
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<SearchView hostId="host" visible />));
    await test(element);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    useTabs.setState(previousTabs);
  }
}

const button = (element: HTMLElement, label: string) => [...element.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(450); });

async function query(element: HTMLElement, value: string) {
  const input = element.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("names the compact options and uses the selected match mode", async () => {
  await withSearch(async (element) => {
    const matchCase = element.querySelector<HTMLButtonElement>('button[aria-label="Match case"]');
    expect(matchCase?.title).toBe("Match case");
    expect(matchCase?.textContent).toBe("");
    await act(async () => matchCase!.click());
    expect(matchCase?.getAttribute("aria-pressed")).toBe("true");
    await query(element, "needle");
    await tick();
    expect(ipc.searchRun).toHaveBeenLastCalledWith(expect.objectContaining({ case_sensitive: true }));
  });
});

it("opens the matching line in a grouped file and updates results with the selected search mode", async () => {
  const setView = vi.spyOn(useTabs.getState(), "setView");
  await withSearch(async (element) => {
    await query(element, "needle");
    await tick();
    expect(ipc.searchRun).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "content", query: "needle" }));
    expect(element.textContent).toContain("2 matches in 1 file");
    expect(element.querySelectorAll('[aria-label="Search results"] [role="listitem"]')).toHaveLength(1);
    const hit = element.querySelector<HTMLButtonElement>('button[aria-label="Open app.conf at line 15"]')!;
    await act(async () => hit.click());
    expect(ipc.open).toHaveBeenCalledWith("host", "/srv/config/app.conf", false, expect.any(Function));
    expect(ipc.reveal).toHaveBeenCalledWith("host|/srv/config/app.conf", 15);
    expect(setView).toHaveBeenCalledWith("host", "editor");

    ipc.searchRun.mockResolvedValueOnce({ ...result, hits: [{ path: "/srv/needle.conf", line: null, text: null }] });
    await act(async () => button(element, "File names").click());
    expect(element.textContent).not.toContain("second needle");
    await tick();
    expect(ipc.searchRun).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "names" }));
    expect(element.textContent).toContain("1 file found");
  });
});

it("invalidates a deferred result open when the server tab closes", async () => {
  let finish!: (doc: { key: string }) => void;
  ipc.open.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await withSearch(async (element) => {
    await query(element, "needle");
    await tick();
    await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="Open app.conf at line 15"]')!.click());
    const isCurrent = ipc.open.mock.lastCall?.[3] as () => boolean;
    expect(isCurrent()).toBe(true);
    useTabs.getState().close(serverTabId("host"));
    expect(isCurrent()).toBe(false);
    await act(async () => finish({ key: "host|/srv/config/app.conf" }));
    expect(ipc.reveal).not.toHaveBeenCalled();
  });
});

it("cancels a scheduled or running search and ignores a late response", async () => {
  let complete!: (value: SearchResult) => void;
  ipc.searchRun.mockReturnValueOnce(new Promise<SearchResult>((resolve) => { complete = resolve; }));
  await withSearch(async (element) => {
    await query(element, "needle");
    await act(async () => button(element, "Cancel").click());
    await tick();
    expect(ipc.searchRun).not.toHaveBeenCalled();
    expect(element.textContent).toContain("Search cancelled");
    await act(async () => button(element, "Search again").click());
    await tick();
    expect(element.querySelector('[role="status"]')?.textContent).toContain("Searching");
    await act(async () => button(element, "Cancel").click());
    expect(ipc.searchCancel).toHaveBeenCalledWith("host", "search");
    await act(async () => complete(result));
    expect(element.textContent).not.toContain("second needle");
    expect(element.textContent).toContain("Search cancelled");
  });
});

it("offers a retry after a search fails", async () => {
  ipc.searchRun.mockRejectedValueOnce(new Error("The connection closed"));
  await withSearch(async (element) => {
    await query(element, "needle");
    await tick();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain("The connection closed");
    await act(async () => button(element, "Retry").click());
    await tick();
    expect(element.querySelector('[role="alert"]')).toBeNull();
    expect(element.textContent).toContain("2 matches in 1 file");
  });
});
