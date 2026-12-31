import { useEffect, useState } from "react";
import { useUi } from "../stores/ui";
import { useVault } from "../stores/vault";

/** Keep a relative-time label current while its workspace is visible. */
export function useDisplayTime(enabled: boolean, intervalMs: number) {
  const windowActive = useUi((s) => s.windowActive);
  const locked = useVault((s) => s.status?.unlocked === false);
  const active = enabled && windowActive && !locked;
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!active) return;
    const update = () => setNow(Date.now());
    update();
    const timer = setInterval(update, intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);

  return now;
}
