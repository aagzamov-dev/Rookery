import { useFiles } from "../../stores/files";
import { useSessions } from "../../stores/sessions";
import { useTabs } from "../../stores/tabs";
import { useVault } from "../../stores/vault";

// Native pickers can take window focus. Check the destination itself on return.
export function captureTransferTarget(hostId: string) {
  const workspace = useVault.getState().status;
  const lease = useSessions.getState().attachIds[hostId];
  const tab = useTabs.getState().activeTabId;
  const path = useFiles.getState().byHost[hostId]?.path;
  return () => {
    const sessions = useSessions.getState();
    return useVault.getState().status === workspace && useVault.getState().lockPhase === "idle"
      && sessions.byHost[hostId]?.state === "connected" && sessions.attachIds[hostId] === lease
      && useTabs.getState().activeTabId === tab && useFiles.getState().byHost[hostId]?.path === path;
  };
}
