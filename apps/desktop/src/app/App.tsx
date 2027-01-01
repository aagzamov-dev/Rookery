import { useEffect, useState } from "react";
import { useHosts } from "../stores/hosts";
import { trackWindowActivity } from "../stores/ui";
import { needsLockScreen, useVault } from "../stores/vault";
import { ModalsSuspended } from "../ui/primitives";
import { LockScreen } from "./LockScreen";
import { Shell } from "./Shell";
import { useFinalShutdown } from "./finalShutdown";

export function App() {
  const status = useVault((s) => s.status);
  const pinSkipped = useVault((s) => s.pinSkipped);
  const load = useVault((s) => s.load);
  const loadHosts = useHosts((s) => s.load);
  const finalizing = useFinalShutdown((s) => s.active);
  const [everUnlocked, setEverUnlocked] = useState(false);

  useEffect(() => {
    void load();
    trackWindowActivity();
  }, [load]);

  useEffect(() => {
    if (status?.unlocked && !everUnlocked) {
      setEverUnlocked(true);
      void loadHosts().catch(() => {});
    }
  }, [status?.unlocked, everUnlocked, loadHosts]);

  if (!status) return <div className="h-full bg-bg" />;
  const locked = needsLockScreen(status, pinSkipped);

  // The shell stays mounted under the lock screen so tabs, terminals and
  // scrollback survive locking (subscriptions are stopped by the core).
  return (
    <>
      {everUnlocked && (
        <div ref={(node) => { node?.toggleAttribute("inert", locked || finalizing); }}
          className={locked ? "hidden" : "relative isolate h-full"} hidden={locked} aria-hidden={locked || undefined}>
          <ModalsSuspended.Provider value={locked || finalizing}><Shell /></ModalsSuspended.Provider>
        </div>
      )}
      {locked && <LockScreen />}
    </>
  );
}
