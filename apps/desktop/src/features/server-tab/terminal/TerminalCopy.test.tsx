// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTabs } from "../../../stores/tabs";
import { useVault } from "../../../stores/vault";
import { TerminalCopy } from "./TerminalCopy";

const mock = vi.hoisted(() => ({
  outputSnapshot: vi.fn(),
  clipboardWrite: vi.fn(),
  fileWriteText: vi.fn(),
  save: vi.fn(),
}));
vi.mock("./registry", () => ({ terminalRegistry: mock }));
vi.mock("../../../ipc/api", () => ({ api: mock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mock.save }));

const unlocked = { unlocked: true, initialised: true, pin_set: true, pin_disabled: false, pin_length: null, pin_attempts_left: null };
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let key: string;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useTabs.getState().restore({ tabs: [], views: {}, activeTabId: null, deferred: {} });
  useTabs.getState().openServer("test", "terminal");
  key = useTabs.getState().views.test.activeTerminal!;
  useVault.setState({ status: unlocked });
  mock.outputSnapshot.mockReturnValue({
    selection: "",
    lines: ["dev@server:/tmp$ whoami", "dev", "dev@server:/tmp$ cat app.log", "[07:24:28] Starting", "dev@server:/tmp$"],
    visible: "dev@server:/tmp$",
    isCurrent: () => true,
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<TerminalCopy termKey={key} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function buttonFor(label: string) {
  const button = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  return button!;
}

async function click(label: string) {
  await act(async () => buttonFor(label).click());
}

async function changeSplit(value: string) {
  const select = [...document.querySelectorAll("select")].find((el) => el.closest("label")?.textContent?.startsWith("Split"));
  expect(select).toBeDefined();
  await act(async () => {
    select!.value = value;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function enterPartSize(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[type="number"]');
  expect(input).toBeDefined();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function check(label: string) {
  const input = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
    (el) => el.getAttribute("aria-label") === label || el.closest("label")?.textContent === label,
  );
  expect(input, label).toBeDefined();
  await act(async () => input!.click());
}

it("copies a terminal selection directly and exposes it for manual copy on clipboard failure", async () => {
  mock.outputSnapshot.mockReturnValue({ selection: "selected", lines: [], visible: "", isCurrent: () => true });
  await click("Copy output");
  expect(mock.clipboardWrite).toHaveBeenLastCalledWith("selected");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Copied terminal selection");

  mock.clipboardWrite.mockRejectedValueOnce(new Error("unavailable"));
  await click("Copy output");
  expect(document.querySelector("pre")?.textContent).toBe("selected");
  expect(document.body.textContent).toContain("Clipboard unavailable");
});

it("previews individual blocks and copies only included parts and fields", async () => {
  await click("Copy output");
  await click("cat app.log");
  await check("Include commands");
  await check("Keep log timestamps");
  await click("Copy part");
  expect(mock.clipboardWrite).toHaveBeenLastCalledWith("Starting");
  await check("Select part 2");
  await click("Copy selected");
  expect(mock.clipboardWrite).toHaveBeenLastCalledWith("dev");
});

it("copies the last executed command's output with a draft above tmux status", async () => {
  mock.outputSnapshot.mockReturnValue({
    selection: "",
    lines: ["dev@server:/tmp$ whoami", "dev", "dev@server:/tmp$ df -h /", "[tmux] 0:shell*"],
    cursorLine: 2,
    visible: "",
    isCurrent: () => true,
  });
  await click("Copy output");
  expect(document.body.textContent).not.toContain("df -h /");
  const source = [...document.querySelectorAll("select")].find((select) => select.value === "commands")!;
  await act(async () => {
    source.value = "last";
    source.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Copy part");
  expect(mock.clipboardWrite).toHaveBeenCalledExactlyOnceWith("dev");
});

it.each(["lock", "switch"])("drops a pending save when the workspace changes through %s", async (change) => {
  let choose!: (path: string) => void;
  mock.save.mockImplementation(() => new Promise<string>((resolve) => { choose = resolve; }));
  await click("Copy output");
  await click("Save Markdown");
  await act(async () => {
    if (change === "lock") {
      useVault.getState().markLocked();
      useVault.setState({ status: { ...unlocked } });
    } else {
      useTabs.getState().setActiveTerminal("test", useTabs.getState().addTerminal("test")!);
      useTabs.getState().setActiveTerminal("test", key);
    }
    choose("output.md");
  });
  expect(mock.fileWriteText).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("saves chosen parts as Markdown through the native picker", async () => {
  mock.save.mockResolvedValue("output.md");
  await click("Copy output");
  await check("Select part 1");
  await click("Save Markdown");
  expect(mock.fileWriteText).toHaveBeenCalledExactlyOnceWith(
    "output.md", "# Terminal output\n\n## Part 2\n\n```text\n$ cat app.log\n[07:24:28] Starting\n```\n",
  );
});

it("uses raw output for unrecognized prompts and can copy a manually chosen part", async () => {
  mock.outputSnapshot.mockReturnValue({
    selection: "",
    lines: ["custom prompt ❯ cli", "first line", "second line"],
    visible: "second line",
    isCurrent: () => true,
  });
  await click("Copy output");
  expect(document.body.textContent).toContain("No shell prompts detected");
  expect(document.body.textContent).not.toContain("Keep log timestamps");
  const source = [...document.querySelectorAll("select")].find((select) => select.value === "all")!;
  await act(async () => {
    source.value = "visible";
    source.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Copy part");
  expect(mock.clipboardWrite).toHaveBeenCalledExactlyOnceWith("second line");
});

it("requires a new selection after removing timestamps moves previously excluded text", async () => {
  mock.outputSnapshot.mockReturnValue({
    selection: "", lines: ["[12:00:00] SECRET"], visible: "", isCurrent: () => true,
  });
  await click("Copy output");
  await changeSplit("characters");
  await enterPartSize("11");
  const first = document.querySelector<HTMLInputElement>('input[aria-label="Select part 1"]')!;
  const second = document.querySelector<HTMLInputElement>('input[aria-label="Select part 2"]')!;
  if (!first.checked) await check("Select part 1");
  if (second.checked) await check("Select part 2");
  await click("Part 2");
  await check("Keep log timestamps");
  expect(document.querySelector("pre")?.textContent).toBe("SECRET");
  expect(buttonFor("Copy selected").disabled).toBe(true);
  expect(buttonFor("Save Markdown").disabled).toBe(true);
  expect(mock.clipboardWrite).not.toHaveBeenCalled();
  expect(mock.fileWriteText).not.toHaveBeenCalled();
  await check("Select part 1");
  await click("Copy selected");
  expect(mock.clipboardWrite).toHaveBeenCalledExactlyOnceWith("SECRET");
});

it("returns to the first page and clears selection when part size changes", async () => {
  mock.outputSnapshot.mockReturnValue({ selection: "", lines: ["x".repeat(100)], visible: "", isCurrent: () => true });
  await click("Copy output");
  await changeSplit("characters");
  await enterPartSize("1");
  await check("Select part 2");
  await click("Next");
  await click("Part 26");
  await enterPartSize("2");
  expect(buttonFor("Previous").disabled).toBe(true);
  expect(buttonFor("Part 1").getAttribute("aria-pressed")).toBe("true");
  expect(buttonFor("Copy selected").disabled).toBe(true);
  expect(buttonFor("Save Markdown").disabled).toBe(true);
});

it.each(["", "0", "1.5"])("validates a split size of %j without exposing whole output", async (size) => {
  mock.outputSnapshot.mockReturnValue({ selection: "", lines: ["raw content"], visible: "", isCurrent: () => true });
  await click("Copy output");
  await changeSplit("characters");
  await enterPartSize(size);
  expect(document.body.textContent).toContain("Enter a whole number greater than zero");
  expect(document.querySelector("pre")).toBeNull();
  expect(buttonFor("Copy selected").disabled).toBe(true);
  expect(buttonFor("Save Markdown").disabled).toBe(true);
});
