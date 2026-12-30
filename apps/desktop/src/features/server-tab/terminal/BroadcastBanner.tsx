import { Radio } from "lucide-react";
import { useTermUi } from "../../../stores/termui";
import { terminalRegistry } from "./registry";

export function BroadcastBanner({ hostId }: { hostId: string }) {
  const broadcast = useTermUi((s) => s.broadcast);
  if (broadcast.mode === "off" || (broadcast.mode === "tab" && broadcast.hostId !== hostId)) return null;
  const count = terminalRegistry.broadcastTargets();
  return (
    <div className="absolute inset-x-0 top-0 z-10 flex items-center gap-2 border-b border-[#6A5828] bg-[#352F20] px-3 py-1 text-xs text-[#F7CB6A]">
      <Radio size={12} /> Broadcasting to {count} {count === 1 ? "terminal" : "terminals"}
      {broadcast.mode === "all" ? " across all tabs" : " in this tab"}
      <button onClick={() => useTermUi.getState().setBroadcast("off", null)} className="ml-auto text-text underline">
        Stop
      </button>
    </div>
  );
}
