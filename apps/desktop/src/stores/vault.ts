import { create } from "zustand";
import { api } from "../ipc/api";
import type { VaultStatus } from "../ipc/bindings/VaultStatus";

interface VaultState {
  status: VaultStatus | null;
  lockPhase: "idle" | "locking" | "failed";
  closeRequiresUnlock: boolean;
  /** Only offer optional PIN setup when creating a vault. Recovery can be skipped after master unlock. */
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
    if (get().lockPhase === "idle" && get().status === before && (!status.unlocked || before?.unlocked !== false)) {
      const existing = !before && status.initialised && !status.pin_set && !status.pin_disabled;
      set({ status, pinSkipped: existing || (get().pinSkipped && !status.pin_set) });
    }
  },
  setStatus: (status) => {
    if (get().lockPhase === "idle") set({ status, closeRequiresUnlock: false, pinSkipped: get().pinSkipped && !status.pin_set });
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
