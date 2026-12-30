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
import { useAutoLock } from "./useAutoLock";
import { useKeys } from "../stores/keys";

const ipc = vi.hoisted(() => ({
  vaultLock: vi.fn(),
  vaultStatus: vi.fn(),
  hostsList: vi.fn(async () => []),
  groupsList: vi.fn(async () => []),
  identitiesList: vi.fn(async () => []),
}));
vi.mock("../ipc/api", () => ({ api: ipc }));
vi.mock("./Shell", () => ({
  Shell: () => {
    useAutoLock();
    return (
      <>
        <ShortcutRecorder value={null} onChange={() => {}} />
        <Modal title="Server details" onClose={() => {}}><input aria-label="Server notes" /></Modal>
        <ContextMenu x={0} y={0} items={[{ label: "Export database", onClick: () => {} }]} onClose={() => {}} />
      </>
    );
  },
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
  vi.restoreAllMocks();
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

it.each(["focus", "pageshow", "visibilitychange", "keydown", "pointerdown", "click", "mousemove"])(
  "checks the idle deadline on %s before resumed activity can reset it",
  async (kind) => {
    const now = Date.now();
    const timeout = useKeys.getState().app.autoLockMin * 60_000;
    expect(timeout).toBeGreaterThan(0);
    vi.spyOn(Date, "now").mockReturnValue(now + timeout + 1);
    ipc.vaultLock.mockResolvedValueOnce(locked);
    const target = kind === "visibilitychange" ? document : window;
    const event = new Event(kind, { cancelable: true, bubbles: true });
    await act(async () => { target.dispatchEvent(event); });
    expect(ipc.vaultLock).toHaveBeenCalledOnce();
    expect(container.querySelector('[aria-label="PIN"]')).not.toBeNull();
    if (["keydown", "pointerdown", "click"].includes(kind)) expect(event.defaultPrevented).toBe(true);
  },
);

it("blocks input queued behind a wake event while the workspace is locking", async () => {
  const now = Date.now() + useKeys.getState().app.autoLockMin * 60_000 + 1;
  vi.spyOn(Date, "now").mockReturnValue(now);
  ipc.vaultLock.mockResolvedValueOnce(locked);
  const notes = document.querySelector<HTMLInputElement>('[aria-label="Server notes"]')!;
  const received = vi.fn();
  notes.addEventListener("keydown", received);
  const key = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, bubbles: true });

  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    expect(useVault.getState().lockPhase).toBe("locking");
    // Input may already be queued before React hides the old workspace.
    notes.dispatchEvent(key);
  });

  expect(key.defaultPrevented).toBe(true);
  expect(received).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(container.querySelector('[aria-label="PIN"]'));
});

it("blocks the first input after an idle interval even if the wall clock moved backwards", async () => {
  const timeout = useKeys.getState().app.autoLockMin * 60_000;
  expect(timeout).toBeGreaterThan(0);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60_000);
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + timeout + 1);
  ipc.vaultLock.mockResolvedValueOnce(locked);
  const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });

  await act(async () => { window.dispatchEvent(key); });

  expect(ipc.vaultLock).toHaveBeenCalledOnce();
  expect(key.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(container.querySelector('[aria-label="PIN"]'));
});

it("starts a fresh idle interval after PIN unlock and respects Never", async () => {
  const app = useKeys.getState().app;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
  try {
    useKeys.setState({ app: { ...app, autoLockMin: 0 } });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(ipc.vaultLock).not.toHaveBeenCalled();
    ipc.vaultLock.mockResolvedValueOnce(locked);
    await act(async () => { await useVault.getState().lock(); });
    useKeys.setState({ app });
    clock.mockReturnValue(Date.now() + 3_600_000);
    await act(async () => { useVault.getState().setStatus(unlocked); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(ipc.vaultLock).toHaveBeenCalledOnce();
    expect(useVault.getState().status?.unlocked).toBe(true);
  } finally {
    useKeys.setState({ app });
  }
});
