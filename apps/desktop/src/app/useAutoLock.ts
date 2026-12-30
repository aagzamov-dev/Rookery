import { useLayoutEffect } from "react";
import { useKeys } from "../stores/keys";
import { useVault } from "../stores/vault";

/** Check both clocks before handling input. Timers can pause during sleep. */
export function useAutoLock() {
  useLayoutEffect(() => {
    let lastWallTime = Date.now();
    let lastMonotonicTime = performance.now();

    function recordActivity() {
      lastWallTime = Date.now();
      lastMonotonicTime = performance.now();
    }

    const unsubscribe = useVault.subscribe((current, previous) => {
      if (current.status?.unlocked && !previous.status?.unlocked) recordActivity();
    });

    function checkDeadline() {
      const vault = useVault.getState();
      const minutes = useKeys.getState().app.autoLockMin;
      const timeout = minutes * 60_000;
      if (
        minutes > 0 && vault.status?.unlocked
        // Wall time includes sleep. The monotonic clock keeps ticking through wall-clock corrections.
        && (Date.now() - lastWallTime >= timeout || performance.now() - lastMonotonicTime >= timeout)
      ) {
        void vault.lock();
        return true;
      }
      return false;
    }

    function onInput(event: Event) {
      // A wake event may already have locked the vault in this turn, before
      // React applies the hidden and inert attributes to the workspace.
      if (useVault.getState().lockPhase === "locking" || checkDeadline()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      recordActivity();
    }

    const timer = setInterval(checkDeadline, 15_000);
    const inputs = ["mousemove", "pointerdown", "mousedown", "click", "keydown", "beforeinput", "paste", "wheel"];
    for (const type of inputs) window.addEventListener(type, onInput, { capture: true, passive: false });
    window.addEventListener("focus", checkDeadline);
    window.addEventListener("pageshow", checkDeadline);
    document.addEventListener("visibilitychange", checkDeadline);
    return () => {
      clearInterval(timer);
      unsubscribe();
      for (const type of inputs) window.removeEventListener(type, onInput, true);
      window.removeEventListener("focus", checkDeadline);
      window.removeEventListener("pageshow", checkDeadline);
      document.removeEventListener("visibilitychange", checkDeadline);
    };
  }, []);
}
