import { afterEach, expect, it, vi } from "vitest";
import { api } from "../ipc/api";
import { needsLockScreen, useVault } from "./vault";

const existing = { initialised: true, unlocked: true, pin_set: false, pin_disabled: false, pin_length: null, pin_attempts_left: null };
const covered = () => {
  const { status, pinSkipped } = useVault.getState();
  return needsLockScreen(status, pinSkipped);
};
afterEach(() => {
  useVault.setState(useVault.getInitialState());
  vi.restoreAllMocks();
});

it("offers a PIN on creation, then skips the offer on reload without skipping a real lock", async () => {
  const store = useVault.getState();
  vi.spyOn(api, "vaultStatus").mockResolvedValueOnce({ ...existing, initialised: false, unlocked: false }).mockResolvedValue(existing);
  await store.load();
  store.setStatus(existing);
  expect(covered()).toBe(true);
  store.skipPin();
  expect(covered()).toBe(false);
  useVault.setState(useVault.getInitialState());
  await store.load();
  expect(covered()).toBe(false);
  store.markLocked();
  expect(covered()).toBe(true);
});

it("does not ask for a new PIN after master unlock on a later run", async () => {
  vi.spyOn(api, "vaultStatus").mockResolvedValue({ ...existing, unlocked: false });
  await useVault.getState().load();
  expect(covered()).toBe(true);
  useVault.getState().setStatus(existing);
  expect(covered()).toBe(false);
});

it("does not carry a previous setup skip into disabled PIN recovery", () => {
  const store = useVault.getState();
  store.skipPin();
  store.setStatus({ ...existing, pin_set: true, pin_length: 4 });
  store.setStatus({ ...existing, pin_set: true, pin_disabled: true });
  expect(covered()).toBe(true);
});
