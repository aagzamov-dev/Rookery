import { create } from "zustand";
import { api } from "../ipc/api";
import type { VaultStatus } from "../ipc/bindings/VaultStatus";

interface VaultState {
  status: VaultStatus | null;
  lockPhase: "idle" | "locking" | "failed";
  closeRequiresUnlock: boolean;
  /** User chose "Skip for now" on the set-PIN step (this run only). */
  pinSkipped: boolean;
  load: () => Promise<void>;
  setStatus: (s: VaultStatus) => void;
  skipPin: () => void;
  markLocked: () => void;
  lock: () => Promise<void>;
}

let pendingLock: Promise<void> | undefined;

export const useVault = create<VaultState>((set, get) => ({
  status: null,
  lockPhase: "idle",
  closeRequiresUnlock: false,
  pinSkipped: false,
  load: async () => {
    const before = get().status;
    const status = await api.vaultStatus();
    if (get().lockPhase === "idle" && get().status === before && (!status.unlocked || before?.unlocked !== false)) set({ status });
  },
  setStatus: (status) => {
    if (get().lockPhase === "idle") set({ status, closeRequiresUnlock: false });
  },
  skipPin: () => set({ pinSkipped: true }),
  markLocked: () => {
    const s = get().status;
    if (s?.unlocked) set({ status: { ...s, unlocked: false } });
  },
  lock: () => {
    if (pendingLock) return pendingLock;
    const before = get().status;
    if (!before || (!before.unlocked && get().lockPhase !== "failed")) return Promise.resolve();
    pendingLock = Promise.resolve()
      .then(() => api.vaultLock(false))
      .then(
        (status) => {
          if (status.unlocked) set({ lockPhase: "failed" });
          else set({ status, lockPhase: "idle" });
        },
        () => set({ lockPhase: "failed" }),
      )
      .finally(() => { pendingLock = undefined; });
    set({ status: { ...before, unlocked: false }, lockPhase: "locking" });
    return pendingLock;
  },
}));

/** The lock screen is shown while locked, or right after unlock until a PIN is set or skipped. */
export function needsLockScreen(s: VaultStatus | null, pinSkipped: boolean): boolean {
  if (!s) return true;
  if (!s.unlocked) return true;
  return (!s.pin_set || s.pin_disabled) && !pinSkipped;
}
