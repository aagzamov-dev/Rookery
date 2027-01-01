// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askConfirm, askVars } from "../../stores/dialogs";
import { emptyHost, useHosts } from "../../stores/hosts";
import { notify } from "../../stores/notifications";
import { emptySnippet, useSnippets } from "../../stores/snippets";
import { useTabs } from "../../stores/tabs";
import { useVault } from "../../stores/vault";
import { useSnippetQuickAccess } from "./quickAccess";
import { SnippetBar } from "./SnippetBar";

const terminal = vi.hoisted(() => ({ runCommand: vi.fn(), typeText: vi.fn(), focus: vi.fn() }));
vi.mock("../server-tab/terminal/registry", () => ({ terminalRegistry: terminal }));
vi.mock("../../stores/dialogs", () => ({ askConfirm: vi.fn(), askVars: vi.fn() }));
vi.mock("../../stores/notifications", () => ({ notify: vi.fn() }));

const host = { ...emptyHost(), id: "alpha", name: "Alpha", env_label: "prod" as const };
const snippets = Array.from({ length: 5 }, (_, i) => ({
  ...emptySnippet(), id: `snippet-${i}`, name: `Command ${i}`, command: `echo ${i}`,
}));
const workflow = { ...snippets[4], alias: "status", steps: ["printf '<status>'", "echo ready"] };
let mount: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useHosts.setState({ hosts: [host] });
  useTabs.setState({ tabs: [], views: {}, activeTabId: null, deferred: {}, closed: [] });
  useTabs.getState().openServer(host.id);
  useSnippets.setState({ list: [...snippets.slice(0, 4), workflow, { ...emptySnippet(), id: "sql", kind: "sql", name: "status SQL" }] });
  useSnippetQuickAccess.setState({ favorites: [], uses: {} });
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 } });
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function button(label: string, parent: ParentNode = document) {
  const found = Array.from(parent.querySelectorAll("button")).find((node) => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === label);
  expect(found, label).toBeDefined();
  return found!;
}

async function findWorkflow() {
  await act(async () => button("Browse snippets", mount).click());
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search snippets"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(search, "status");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).not.toContain("status SQL");
  expect(dialog.textContent).not.toContain("Command 0");
  await act(async () => button("Preview Command 4", dialog).click());
  return dialog;
}

it("searches scoped snippets and previews workflow text without submitting a command", async () => {
  await act(async () => root.render(<SnippetBar hostId={host.id} />));
  const dialog = await findWorkflow();
  expect(dialog.querySelector("pre")?.textContent).toBe(workflow.steps.join("\n"));
  expect(askConfirm).not.toHaveBeenCalled();
  expect(terminal.runCommand).not.toHaveBeenCalled();
  expect(terminal.typeText).not.toHaveBeenCalled();

  vi.mocked(askConfirm).mockResolvedValueOnce(false);
  await act(async () => button("Run", dialog).click());
  expect(askConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Run on PROD — Alpha?" }));
  expect(terminal.runCommand).not.toHaveBeenCalled();
});

it("puts a favorite on the quick row and preserves Shift-click to type only", async () => {
  await act(async () => root.render(<SnippetBar hostId={host.id} />));
  const dialog = await findWorkflow();
  await act(async () => button("Favorite Command 4", dialog).click());
  await act(async () => button("Close", dialog).click());
  await act(async () => button("Command 4", mount).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
  expect(terminal.typeText).toHaveBeenCalledExactlyOnceWith(useTabs.getState().views[host.id].activeTerminal, expect.stringContaining("echo ready"));
  expect(askConfirm).not.toHaveBeenCalled();
  expect(terminal.runCommand).not.toHaveBeenCalled();
});

it("offers a preview during disconnect and disables actions that send input", async () => {
  await act(async () => root.render(<SnippetBar hostId={host.id} disconnected />));
  expect(button("Command 0", mount).disabled).toBe(true);
  const dialog = await findWorkflow();
  expect(button("Run", dialog).disabled).toBe(true);
  expect(button("Type only", dialog).disabled).toBe(true);
});

it("adds a used overflow snippet to the quick row in library order", async () => {
  await act(async () => root.render(<SnippetBar hostId={host.id} />));
  const dialog = await findWorkflow();
  await act(async () => button("Type only", dialog).click());
  expect(Array.from(mount.querySelectorAll("button"), (node) => node.getAttribute("aria-label")))
    .toEqual(["Command 0", "Command 1", "Command 2", "Command 4", "Browse snippets"]);
});

it.each([
  { message: "multiline", value: "one\nsecond", allowed: false },
  { message: "plain single line", value: "one second", allowed: true },
  { message: "embedded paste terminator", value: "one\x1b[201~second", allowed: false },
  { message: "embedded tab", value: "one\tsecond", allowed: false },
])("checks resolved production Shift-click input ($message)", async ({ value, allowed }) => {
  useSnippets.setState({ list: [{ ...snippets[0], command: "echo ${value}" }] });
  vi.mocked(askVars).mockResolvedValueOnce({ value });
  await act(async () => root.render(<SnippetBar hostId={host.id} />));
  await act(async () => button("Command 0", mount).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
  expect(askVars).toHaveBeenCalledOnce();
  expect(askConfirm).not.toHaveBeenCalled();
  expect(terminal.runCommand).not.toHaveBeenCalled();
  if (allowed) {
    expect(terminal.typeText).toHaveBeenCalledExactlyOnceWith(useTabs.getState().views[host.id].activeTerminal, `echo ${value}`);
    expect(notify).not.toHaveBeenCalled();
  } else {
    expect(terminal.typeText).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("Snippet not typed", expect.any(String));
  }
});

it("does not create a shell to queue a multiline Type only snippet", async () => {
  const key = useTabs.getState().views[host.id].activeTerminal!;
  useTabs.getState().closeTerminal(host.id, key);
  useSnippets.setState({ list: [{ ...snippets[0], command: "echo first\recho second", run_mode: "paste" }] });
  await act(async () => root.render(<SnippetBar hostId={host.id} />));
  await act(async () => button("Command 0", mount).click());
  expect(terminal.typeText).not.toHaveBeenCalled();
  expect(useTabs.getState().views[host.id].terminals).toHaveLength(0);
  expect(notify).toHaveBeenCalledWith("Snippet not typed", expect.stringContaining("multiple lines"));
});
