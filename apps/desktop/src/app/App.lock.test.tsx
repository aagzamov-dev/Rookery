// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { VaultStatus } from "../ipc/bindings/VaultStatus";
import { useVault } from "../stores/vault";
import { Modal } from "../ui/primitives";
import { ContextMenu } from "../ui/ContextMenu";
import { ShortcutRecorder } from "../ui/ShortcutRecorder";
import { App } from "./App";

const ipc = vi.hoisted(() => ({
  vaultLock: vi.fn(),
  vaultStatus: vi.fn(),
  hostsList: vi.fn(async () => []),
  groupsList: vi.fn(async () => []),
  identitiesList: vi.fn(async () => []),
}));
vi.mock("../ipc/api", () => ({ api: ipc }));
vi.mock("./Shell", () => ({
  Shell: () => <>
    <ShortcutRecorder value={null} onChange={() => {}} />
    <Modal title="Server details" onClose={() => {}}><input aria-label="Server notes" /></Modal>
    <ContextMenu x={0} y={0} items={[{ label: "Export database", onClick: () => {} }]} onClose={() => {}} />
  </>,
}));

const unlocked: VaultStatus = {
  initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5,
};
const locked = { ...unlocked, unlocked: false };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ipc.vaultStatus.mockResolvedValue(unlocked);
  useVault.setState({ status: null, pinSkipped: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  ipc.vaultLock.mockReset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("covers the workspace during a single pending lock and lets the PIN take focus afterward", async () => {
  let finish!: (status: VaultStatus) => void;
  const response = new Promise<VaultStatus>((resolve) => { finish = resolve; });
  ipc.vaultLock.mockReturnValue(response);
  const dialog = document.querySelector('[aria-label="Server details"]')!;
  expect(dialog).not.toBeNull();
  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => {
    first = useVault.getState().lock();
    second = useVault.getState().lock();
  });
  try {
    expect(useVault.getState().status?.unlocked).toBe(false);
    expect(ipc.vaultLock).toHaveBeenCalledTimes(1);
    expect(dialog.closest("[hidden]")).not.toBeNull();
    expect(container.querySelector('[aria-label="PIN"]')).toBeNull();
  } finally {
    await act(async () => { finish(locked); await first; await second; });
  }
  const pin = container.querySelector<HTMLInputElement>('[aria-label="PIN"]')!;
  expect(document.activeElement).toBe(pin);
  pin.blur();
  window.dispatchEvent(new Event("focus"));
  expect(document.activeElement).toBe(pin);
  expect(dialog.closest("[hidden]")).not.toBeNull();
});

it("removes directly mounted database menus and their keyboard handlers while locked", async () => {
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  ipc.vaultLock.mockResolvedValueOnce(locked);
  await act(async () => { await useVault.getState().lock(); });
  expect(document.querySelector('[role="menu"]')).toBeNull();
  const key = new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true });
  window.dispatchEvent(key);
  expect(key.defaultPrevented).toBe(false);
});

it("keeps the workspace covered when lock fails and allows a retry", async () => {
  ipc.vaultLock.mockRejectedValueOnce(new Error("Backend unavailable")).mockResolvedValueOnce(locked);
  await act(async () => { await useVault.getState().lock().catch(() => {}); });
  expect(useVault.getState().status?.unlocked).toBe(false);
  const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry lock")!;
  expect(retry).toBeDefined();
  expect(container.querySelector('[aria-label="PIN"]')).toBeNull();
  await act(async () => retry.click());
  expect(container.querySelector('[aria-label="PIN"]')).not.toBeNull();
  expect(ipc.vaultLock).toHaveBeenCalledTimes(2);
});

it("allows PIN keystrokes when the workspace locks during shortcut recording", async () => {
  const record = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Not set")!;
  await act(async () => record.click());
  const before = new KeyboardEvent("keydown", { key: "1", cancelable: true });
  window.dispatchEvent(before);
  expect(before.defaultPrevented).toBe(true);

  ipc.vaultLock.mockResolvedValueOnce(locked);
  await act(async () => { await useVault.getState().lock(); });
  const pin = container.querySelector<HTMLInputElement>('[aria-label="PIN"]')!;
  const digit = new KeyboardEvent("keydown", { key: "1", cancelable: true, bubbles: true });
  pin.dispatchEvent(digit);
  expect(digit.defaultPrevented).toBe(false);
});
