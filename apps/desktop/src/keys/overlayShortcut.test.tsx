// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../features/palette/CommandPalette";
import { sqlKeyForHost, sqlRegistry } from "../features/sql/registry";
import { emptyHost, useHosts } from "../stores/hosts";
import { emptySnippet, useSnippets } from "../stores/snippets";
import { useTabs } from "../stores/tabs";
import { useUi } from "../stores/ui";
import { useVault } from "../stores/vault";
import { Modal } from "../ui/primitives";
import { installKeyDispatcher } from "./dispatcher";
import { isMac } from "./chord";

const terminal = vi.hoisted(() => ({
  keyForElement: vi.fn(), setAliasHandler: vi.fn(), runCommand: vi.fn(), typeText: vi.fn(), focus: vi.fn(),
}));
vi.mock("../features/server-tab/terminal/registry", () => ({ terminalRegistry: terminal }));

const hostId = "alpha";
const run = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let removeListener: () => void;
let unregisterSql: () => void;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 } });
  useHosts.setState({ hosts: [{ ...emptyHost(), id: hostId, name: "Alpha" }] });
  useSnippets.setState({ list: [{ ...emptySnippet(), id: "echo", name: "Print status", command: "echo ready" }] });
  useTabs.setState({ tabs: [], views: {}, activeTabId: null, deferred: {} });
  useTabs.getState().openServer(hostId, "database");
  useUi.getState().setPaletteOpen(false);
  unregisterSql = sqlRegistry.register(sqlKeyForHost(hostId), { run, cancel: vi.fn(), toggleTree: vi.fn() });
  removeListener = installKeyDispatcher();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  unregisterSql();
  removeListener();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function modifiedEnter(target: EventTarget) {
  target.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", code: "Enter", bubbles: true, cancelable: true, ctrlKey: !isMac, metaKey: isMac,
  }));
}

it("gives the palette paste shortcut priority over the underlying SQL editor", async () => {
  useUi.getState().setPaletteOpen(true);
  await act(async () => root.render(<CommandPalette onNewHost={() => {}} />));
  const search = container.querySelector<HTMLInputElement>('[aria-label="Search commands"]')!;
  await act(async () => modifiedEnter(search));
  expect(run).not.toHaveBeenCalled();
  expect(terminal.runCommand).not.toHaveBeenCalled();
  expect(terminal.typeText).toHaveBeenCalledExactlyOnceWith(useTabs.getState().views[hostId].activeTerminal, "echo ready");
});

it("blocks SQL through a modal and restores the shortcut after it closes", async () => {
  await act(async () => root.render(<Modal title="Review" onClose={() => {}}><input aria-label="Review input" /></Modal>));
  const input = document.querySelector<HTMLInputElement>('[aria-label="Review input"]')!;
  input.focus();
  modifiedEnter(input);
  expect(run).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  modifiedEnter(container);
  expect(run).toHaveBeenCalledExactlyOnceWith("current");
});

it("blocks the underlying SQL shortcut during PIN setup", () => {
  const status = useVault.getState().status!;
  useVault.setState({ status: { ...status, pin_set: false }, pinSkipped: false });
  modifiedEnter(container);
  expect(run).not.toHaveBeenCalled();
});

it("keeps the lock shortcut available while the palette is visible", async () => {
  const lock = vi.spyOn(useVault.getState(), "lock").mockResolvedValue(undefined);
  try {
    useUi.getState().setPaletteOpen(true);
    window.dispatchEvent(new KeyboardEvent("keydown", {
      code: "KeyL", key: "l", ctrlKey: !isMac, metaKey: isMac, bubbles: true, cancelable: true,
    }));
    await Promise.resolve();
    expect(lock).toHaveBeenCalledOnce();
  } finally {
    lock.mockRestore();
  }
});
