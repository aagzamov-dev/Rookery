// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askConfirm, askVars } from "../../stores/dialogs";
import { emptyHost, useHosts } from "../../stores/hosts";
import { emptySnippet, useSnippets } from "../../stores/snippets";
import { serverTabId, useTabs } from "../../stores/tabs";
import { useVault } from "../../stores/vault";
import { SnippetsPage } from "./SnippetsPage";
import { runSnippet } from "./run";

const terminal = vi.hoisted(() => ({ runCommand: vi.fn(), typeText: vi.fn(), focus: vi.fn() }));
vi.mock("../server-tab/terminal/registry", () => ({ terminalRegistry: terminal }));
vi.mock("../../stores/dialogs", () => ({ askConfirm: vi.fn(), askVars: vi.fn() }));

const a = { ...emptyHost(), id: "alpha", name: "Alpha", env_label: "prod" as const };
const b = { ...emptyHost(), id: "beta", name: "Beta" };
const snippet = { ...emptySnippet(), id: "echo", name: "Print status", command: "echo ready" };
const unlocked = { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 };

beforeEach(() => {
  useHosts.setState({ hosts: [a, b] });
  useTabs.setState({ tabs: [], views: {}, activeTabId: null, deferred: {}, closed: [] });
  useTabs.getState().openServer(a.id);
  useTabs.getState().openServer(b.id);
  useSnippets.setState({ list: [snippet] });
  useVault.setState({ status: unlocked, pinSkipped: false });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("requires an explicit new test target after the selected server closes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SnippetsPage />));
    const button = (label: string) => Array.from(container.querySelectorAll("button")).find((node) => node.textContent?.includes(label))!;
    await act(async () => button(snippet.name).click());
    const select = container.querySelector<HTMLSelectElement>('[aria-label="Server to test on"]')!;
    expect(select.value).toBe(a.id);
    await act(async () => useTabs.getState().close(serverTabId(a.id)));
    expect(select.value).toBe("");
    expect(button("Run on server").disabled).toBe(true);
    await act(async () => {
      select.value = b.id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button("Run on server").click());
    expect(terminal.runCommand).toHaveBeenCalledExactlyOnceWith(useTabs.getState().views[b.id].activeTerminal, "echo ready");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([false, true])("rejects a production approval after closing the original server tab (reopened=%s)", async (reopen) => {
  let approve!: (ok: boolean) => void;
  vi.mocked(askConfirm).mockImplementationOnce(() => new Promise((resolve) => { approve = resolve; }));
  const run = runSnippet(snippet, a.id);
  await vi.waitFor(() => expect(askConfirm).toHaveBeenCalledTimes(1));
  useTabs.getState().close(serverTabId(a.id));
  if (reopen) useTabs.getState().openServer(a.id);
  approve(true);
  await run;
  expect(terminal.runCommand).not.toHaveBeenCalled();
  expect(terminal.typeText).not.toHaveBeenCalled();
  expect(useTabs.getState().tabs.some((tab) => tab.id === serverTabId(a.id))).toBe(reopen);
});

it("abandons a variable prompt when the workspace locks", async () => {
  let reply!: (values: Record<string, string>) => void;
  vi.mocked(askVars).mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
  const run = runSnippet({ ...snippet, command: "echo ${target}" }, b.id);
  await vi.waitFor(() => expect(askVars).toHaveBeenCalledTimes(1));
  useVault.getState().markLocked();
  reply({ target: "ready" });
  await run;
  expect(terminal.runCommand).not.toHaveBeenCalled();
});
