// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_APP_PREFS, useKeys } from "../../stores/keys";
import { useVault } from "../../stores/vault";
import { DataGrid, type DataGridProps } from "./ResultsGrid";

const ipc = vi.hoisted(() => ({ clipboardWrite: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../ipc/api", async (original) => {
  const ipcModule = await original<typeof import("../../ipc/api")>();
  return { ...ipcModule, api: { ...ipcModule.api, clipboardWrite: ipc.clipboardWrite } };
});

const columns = [
  { name: "id", type_name: "INTEGER", numeric: true },
  { name: "payload", type_name: "JSONB", numeric: false },
];
const rawJson = '{\n  "title": "' + "x".repeat(240) + '"\n}';
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", undefined);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(320);
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: null } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useKeys.setState({ app: DEFAULT_APP_PREFS });
  useVault.setState({ status: null });
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const render = (props: Partial<DataGridProps> = {}) => act(async () => root.render(
  <DataGrid columns={columns} rows={[["1", rawJson], [null, ""]]} fontFamily="monospace" {...props} />,
));

const key = (target: HTMLElement, value: string, options?: KeyboardEventInit) => act(async () => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...options }));
});

it("exposes the primary sort and lets keyboard users resize columns", async () => {
  const onSort = vi.fn();
  const onWidth = vi.fn();
  await render({ sort: [{ column: "id", desc: false }, { column: "payload", desc: true }], onSort, onWidth, widths: { id: 96 } });

  const header = container.querySelector<HTMLElement>('[role="columnheader"][aria-sort="ascending"]')!;
  expect(header?.textContent).toContain("id");
  const secondary = container.querySelector<HTMLButtonElement>('button[aria-label*="payload"][aria-label*="descending"][aria-label*="priority 2"]');
  await act(async () => secondary!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
  expect(onSort).toHaveBeenCalledWith("payload", true);
  onSort.mockClear();
  await key(secondary!, "Enter", { shiftKey: true });
  expect(onSort).toHaveBeenCalledWith("payload", true);

  const resize = container.querySelector<HTMLElement>('[role="separator"][aria-label="Resize id column"]')!;
  expect(resize.tabIndex).toBe(0);
  expect(resize.getAttribute("aria-valuenow")).toBe("96");
  await key(resize, "ArrowRight");
  expect(onWidth).toHaveBeenCalledWith("id", 112);
  expect(onSort).toHaveBeenCalledTimes(1);
});

it("previews null, empty, and long values while copying the original data", async () => {
  await render();
  const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
  expect(grid.getAttribute("aria-rowcount")).toBe("3");
  expect(grid.getAttribute("aria-colcount")).toBe("3");
  expect(grid.querySelector('[aria-rowindex="3"]')?.textContent).toContain("NULL");
  expect(grid.querySelector('[aria-rowindex="3"]')?.textContent).toContain("Empty string");

  await key(grid, "ArrowDown");
  await key(grid, "ArrowRight");
  const selected = document.getElementById(grid.getAttribute("aria-activedescendant")!);
  expect(selected?.getAttribute("aria-selected")).toBe("true");
  expect(selected?.textContent).toContain("…");
  expect(selected?.textContent).not.toContain(rawJson);

  await key(grid, "c", { code: "KeyC", ctrlKey: true });
  expect(ipc.clipboardWrite).toHaveBeenCalledWith(rawJson);
});

it.each([
  { density: "compact", rowHeight: 24 },
  { density: "spacious", rowHeight: 32 },
] as const)("scrolls the selected cell fully into view at $density spacing", async ({ density, rowHeight }) => {
  useKeys.setState({ app: { ...DEFAULT_APP_PREFS, density } });
  const headerHeight = rowHeight + 2;
  const viewportHeight = headerHeight + 3 * rowHeight;
  const rows = Array.from({ length: 40 }, (_, index) => [String(index), rawJson]);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(viewportHeight);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(viewportHeight);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(headerHeight + rows.length * rowHeight);
  await render({ rows });
  const grid = container.querySelector<HTMLElement>('[role="grid"]')!;

  for (let index = 0; index < 4; index++) await key(grid, "ArrowDown");

  const selected = document.getElementById(grid.getAttribute("aria-activedescendant")!);
  expect(selected?.textContent).toBe("3");
  expect(grid.scrollTop).toBe(rowHeight);
});

it("uses table metadata for JSON and numeric columns when result types are missing", async () => {
  const types: Record<string, string> = { id: "numeric(10,2)", payload: "jsonb" };
  await render({
    columns: columns.map((column) => ({ ...column, type_name: "", numeric: false })),
    columnType: (name) => types[name],
    rows: [[null, rawJson]],
  });

  const numericHeader = container.querySelector<HTMLElement>('[role="columnheader"][aria-colindex="2"]')!;
  expect(numericHeader.title).toContain("numeric(10,2)");
  expect(container.querySelector('[role="gridcell"][aria-colindex="2"]')?.classList.contains("text-right")).toBe(true);
  expect(container.querySelector('[role="columnheader"][aria-colindex="3"] [aria-label="JSON"]')).not.toBeNull();
});

it("cancels a pointer resize without persisting a width or swallowing a later sort", async () => {
  const onWidth = vi.fn();
  const onSort = vi.fn();
  await render({ onWidth, onSort, widths: { id: 96 } });
  const resize = container.querySelector<HTMLElement>('[role="separator"][aria-label="Resize id column"]')!;
  const sort = container.querySelector<HTMLButtonElement>('button[aria-label^="Sort by id"]')!;
  const point = (target: EventTarget, type: string, clientX: number) => act(async () =>
    target.dispatchEvent(new PointerEvent(type, { clientX, button: 0, pointerId: 1, bubbles: true, cancelable: true })),
  );
  await point(resize, "pointerdown", 100);
  await point(window, "pointermove", 150);
  expect(resize.getAttribute("aria-valuenow")).toBe("146");
  await point(window, "pointercancel", 150);
  expect(resize.getAttribute("aria-valuenow")).toBe("96");
  expect(onWidth).not.toHaveBeenCalled();
  await act(async () => sort.click());
  expect(onSort).toHaveBeenCalledWith("id", false);
  await point(resize, "pointerdown", 100);
  await point(window, "pointermove", 135);
  await point(window, "pointerup", 135);
  expect(onWidth).toHaveBeenCalledTimes(1);
  expect(onWidth).toHaveBeenCalledWith("id", 131);
});

it("copies the full value from its dialog and keeps read-only results protected", async () => {
  await render();
  const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
  await key(grid, "ArrowDown");
  await key(grid, "ArrowRight");
  await act(async () => grid.focus());
  await act(async () => grid.dispatchEvent(new Event("sql-edit-cell")));
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  await key(grid, "Enter");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog?.textContent).toContain("Query results are read-only");
  expect(dialog.querySelector('[role="textbox"]')?.getAttribute("aria-label")).toBe("Cell value");
  const copy = Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent === "Copy value");
  await act(async () => copy!.click());
  expect(ipc.clipboardWrite).toHaveBeenCalledWith(rawJson);
  expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Copied");
});

it("does not open the editor for a previously selected column after it is hidden", async () => {
  const onSaveCell = vi.fn();
  const selected = { r: 0, c: 1 };
  await render({ sort: [], selected, onSaveCell });
  await render({ order: [0], selected, onSaveCell });
  const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
  await act(async () => grid.focus());
  await act(async () => grid.dispatchEvent(new Event("sql-edit-cell")));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
