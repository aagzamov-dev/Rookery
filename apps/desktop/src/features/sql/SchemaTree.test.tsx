// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SchemaTree as Tree } from "../../ipc/bindings/SchemaTree";
import { SchemaTree } from "./SchemaTree";

const tree: Tree = {
  database: "shop",
  databases: ["shop"],
  schemas: [
    { name: "public", tables: [{ name: "orders", kind: "table", rows_est: 100, indexes: [], columns: [
      { name: "order_id", data_type: "integer", nullable: false, default: null, key: "PRI" },
    ] }] },
    { name: "reporting", tables: [{ name: "totals", kind: "view", rows_est: null, indexes: [], columns: [
      { name: "year", data_type: "integer", nullable: false, default: null, key: null },
    ] }] },
  ],
};

let element: HTMLDivElement;
let root: Root;
const onOpen = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onOpen.mockReset();
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
  await act(async () => root.render(
    <SchemaTree tree={tree} loading={false} error={null} dialect="postgres" system={false} activeKey={null}
      onOpen={onOpen} onSystem={vi.fn()} onRefresh={vi.fn()} onSql={vi.fn()} onCopy={vi.fn()} />,
  ));
});

afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  vi.unstubAllGlobals();
});

async function search(value: string) {
  const input = element.querySelector("input")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("collapses the default open schema on the first click", async () => {
  const schema = Array.from(element.querySelectorAll("button")).find((button) => button.textContent?.includes("public"))!;
  expect(element.textContent).toContain("orders");
  await act(async () => schema.click());
  expect(element.textContent).not.toContain("orders");
  await act(async () => schema.click());
  expect(element.textContent).toContain("orders");
});

it("finds qualified tables and reveals matching columns", async () => {
  await search(" REPORTING.TOTALS ");
  expect(element.textContent).toContain("totals");
  expect(element.textContent).not.toContain("orders");
  await search("year");
  expect(element.textContent).toContain("year");
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="Clear schema search"]')!.click());
  expect(element.textContent).toContain("orders");
  expect(element.textContent).not.toContain("year");
});

it("reveals matches in a collapsed schema and restores the collapse when cleared", async () => {
  const schema = Array.from(element.querySelectorAll("button")).find((button) => button.textContent?.includes("public"))!;
  await act(async () => schema.click());
  await search("order_id");
  expect(element.textContent).toContain("order_id");
  await search("");
  expect(element.textContent).not.toContain("orders");
});

it("keeps opening a table separate from disclosing its columns", async () => {
  const columns = element.querySelector<HTMLButtonElement>('[aria-label="Show columns of orders"]')!;
  await act(async () => columns.click());
  expect(onOpen).not.toHaveBeenCalled();
  expect(columns.getAttribute("aria-expanded")).toBe("true");
  const table = Array.from(element.querySelectorAll("button")).find((button) => button.textContent?.includes("orders"))!;
  await act(async () => table.click());
  expect(onOpen).toHaveBeenLastCalledWith("public", "orders");
  await act(async () => table.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onOpen).toHaveBeenLastCalledWith("public", "orders", { pin: true });
});
