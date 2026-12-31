// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const terminal = vi.hoisted(() => ({ keyForElement: vi.fn(), setAliasHandler: vi.fn(), sudoFill: vi.fn() }));
vi.mock("../features/server-tab/terminal/registry", () => ({ terminalRegistry: terminal }));
vi.mock("../features/snippets/run", async (importOriginal) => ({
  ...await importOriginal<typeof import("../features/snippets/run")>(),
  runSnippet: vi.fn(),
}));

import { runSnippet } from "../features/snippets/run";
import { emptySnippet, useSnippets } from "../stores/snippets";
import { useTabs } from "../stores/tabs";
import { useTermUi } from "../stores/termui";
import { useVault } from "../stores/vault";
import { isMac } from "./chord";
import { installKeyDispatcher } from "./dispatcher";

let removeListener: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  useVault.setState({
    status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 6, pin_attempts_left: null },
  });
  removeListener = installKeyDispatcher();
});

afterEach(() => {
  removeListener();
  useVault.setState({ status: null });
  useTermUi.setState({ sudoPrompt: {} });
  useTabs.setState({ tabs: [], activeTabId: null });
  useSnippets.setState({ list: [] });
});

function pressShortcut() {
  const event = new KeyboardEvent("keydown", { code: "KeyY", ctrlKey: !isMac, metaKey: isMac, shiftKey: true, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

it("fills only the focused terminal's pending sudo prompt with the default shortcut", () => {
  terminal.keyForElement.mockReturnValue("focused-terminal");
  useTermUi.getState().setSudo("other-terminal", true);
  expect(pressShortcut()).toBe(false);
  expect(terminal.sudoFill).not.toHaveBeenCalled();

  useTermUi.getState().setSudo("focused-terminal", true);
  expect(pressShortcut()).toBe(true);
  expect(terminal.sudoFill).toHaveBeenCalledExactlyOnceWith("focused-terminal");

  terminal.keyForElement.mockReturnValue(null);
  expect(pressShortcut()).toBe(false);
  expect(terminal.sudoFill).toHaveBeenCalledOnce();
});

it.each([
  { focus: null, pending: false },
  { focus: "focused-terminal", pending: false },
  { focus: "focused-terminal", pending: true },
])("preserves a saved snippet binding with focus=$focus and pending=$pending", ({ focus, pending }) => {
  const snippet = { ...emptySnippet(), id: "existing", name: "Existing snippet", hotkey: "Mod+Shift+Y" };
  useTabs.setState({ tabs: [{ id: "tab", kind: "server", hostId: "server" }], activeTabId: "tab" });
  useSnippets.setState({ list: [snippet] });
  terminal.keyForElement.mockReturnValue(focus);
  useTermUi.getState().setSudo("focused-terminal", pending);

  expect(pressShortcut()).toBe(true);
  expect(runSnippet).toHaveBeenCalledExactlyOnceWith(snippet, "server");
  expect(terminal.sudoFill).not.toHaveBeenCalled();
});
