// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { FileBrowser } from "../features/files/FileBrowser";
import { LogViewer } from "../features/logs/LogViewer";
import { DataGrid } from "../features/sql/ResultsGrid";
import type { FileEntry } from "../ipc/bindings/FileEntry";
import { useFiles } from "../stores/files";
import { DEFAULT_APP_PREFS, useKeys } from "../stores/keys";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Provide geometry so the real virtualizer can render rows before any observer callbacks.
  vi.stubGlobal("ResizeObserver", undefined);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(320);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.index === undefined) return 240;
    const wraps = this.dataset.index === "0" && this.classList.contains("whitespace-pre-wrap");
    return (wraps ? 42 : 21) + 2 * (parseFloat(this.style.paddingBlock) || 0);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useKeys.setState({ app: DEFAULT_APP_PREFS });
  useFiles.setState({ byHost: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (children: ReactNode) => act(async () => root.render(children));
const setSpacing = (density: typeof DEFAULT_APP_PREFS.density) => act(async () => {
  useKeys.setState((state) => ({ app: { ...state.app, density } }));
});

it.each([
  { variant: "panel" as const, baseStep: 28, secondRowIndex: 2 },
  { variant: "full" as const, baseStep: 32, secondRowIndex: 3 },
])("updates virtual row positions in the $variant file browser", async ({ variant, baseStep, secondRowIndex }) => {
  const entries: FileEntry[] = ["first.txt", "second.txt"].map((name) => ({
    name, path: `/dir/${name}`, kind: "file", size: 1, mtime: 0, mode: null,
  }));
  useFiles.getState().patch("host", { path: "/dir", listings: { "/dir": { at: Date.now(), entries } } });
  await render(<FileBrowser hostId="host" visible={false} variant={variant} />);

  const secondRow = () => container.querySelector<HTMLElement>(`[role="row"][aria-rowindex="${secondRowIndex}"]`)!;
  expect(secondRow().style.transform).toBe(`translateY(${baseStep}px)`);
  expect(secondRow().style.height).toBe(`${baseStep}px`);

  await setSpacing("standard");
  expect(secondRow().style.transform).toBe(`translateY(${baseStep + 4}px)`);
  expect(secondRow().style.height).toBe(`${baseStep + 4}px`);

  await setSpacing("spacious");
  expect(secondRow().style.transform).toBe(`translateY(${baseStep + 8}px)`);
  expect(secondRow().style.height).toBe(`${baseStep + 8}px`);

  await setSpacing("compact");
  expect(secondRow().style.transform).toBe(`translateY(${baseStep}px)`);
  expect(secondRow().style.height).toBe(`${baseStep}px`);
});

it("updates SQL row positions and the grid height together", async () => {
  await render(<DataGrid
    columns={[{ name: "name", numeric: false, type_name: "text" }]}
    rows={[["first"], ["second"]]}
    fontFamily="monospace"
  />);

  const row = container.querySelector('[data-cell-menu="1:0"]')!.closest<HTMLElement>(".absolute.left-0")!;
  const grid = row.parentElement!;
  const header = grid.previousElementSibling as HTMLElement;
  expect(row.style.transform).toBe("translateY(24px)");
  expect(grid.style.height).toBe("48px");

  await setSpacing("spacious");
  expect(row.style.transform).toBe("translateY(32px)");
  expect(row.style.height).toBe("32px");
  expect(grid.style.height).toBe("64px");
  expect(header.style.height).toBe("34px");

  await setSpacing("compact");
  expect(row.style.transform).toBe("translateY(24px)");
  expect(grid.style.height).toBe("48px");
});

it("remeasures visible wrapped logs immediately when spacing changes", async () => {
  await render(<LogViewer title="Logs" lines={["a wrapped line", "a short line"]} ended={null} live={false} />);
  const secondRow = () => container.querySelector<HTMLElement>('[data-index="1"]')!;
  expect(secondRow().style.transform).toBe("translateY(21px)");

  const wrap = container.querySelector<HTMLButtonElement>('button[aria-label="Wrap lines"]')!;
  await act(async () => wrap.click());
  expect(secondRow().style.transform).toBe("translateY(42px)");

  await setSpacing("spacious");
  expect(secondRow().style.transform).toBe("translateY(50px)");
  expect(secondRow().style.paddingBlock).toBe("4px");
  expect(secondRow().parentElement!.style.height).toBe("79px");

  await setSpacing("compact");
  expect(secondRow().style.transform).toBe("translateY(42px)");
  expect(secondRow().parentElement!.style.height).toBe("63px");
});
