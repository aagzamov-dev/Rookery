import { ChevronDown, Radio, Square } from "lucide-react";
import { useHosts } from "../../../stores/hosts";
import { useTabs } from "../../../stores/tabs";
import { useTermUi } from "../../../stores/termui";
import { COMPUTER_ID } from "../../local/target";
import { terminalRegistry } from "./registry";

export function BroadcastBanner({ hostId }: { hostId: string }) {
  const broadcast = useTermUi((s) => s.broadcast);
  const hosts = useHosts((s) => s.hosts);
  const tabs = useTabs((s) => s.tabs);
  const views = useTabs((s) => s.views);
  if (broadcast.mode === "off" || (broadcast.mode === "tab" && broadcast.hostId !== hostId)) return null;

  const recipients = terminalRegistry.broadcastRecipients().map(({ key, hostId: owner }) => {
    const localTab = tabs.find((tab) => tab.kind === "local" && tab.id === owner);
    if (localTab?.kind === "local") return { key, label: localTab.title };
    const name = owner === COMPUTER_ID ? "This computer" : hosts.find((host) => host.id === owner)?.name;
    const slot = views[owner]?.terminals.find((terminal) => terminal.key === key);
    return { key, label: [name, slot?.label ?? slot?.title].filter(Boolean).join(" · ") || key };
  });
  const count = recipients.length;

  return (
    <div className="relative z-10 flex min-h-8 shrink-0 items-center gap-2 border-b border-warn/30 bg-panel px-2 text-xs">
      <Radio size={14} className="shrink-0 text-warn" aria-hidden="true" />
      <span role="status" className="shrink-0 font-medium text-warn">
        {count > 0 ? `Broadcasting to ${count} ${count === 1 ? "terminal" : "terminals"}` : "Broadcast on · No eligible terminals"}
      </span>
      {count > 0 && (
        <details className="group relative min-w-0">
          <summary
            aria-label="Broadcast recipients"
            title={recipients.map(({ label }) => label).join("\n")}
            className="flex min-w-0 cursor-pointer list-none items-center gap-1 rounded px-1 text-muted hover:text-text"
          >
            <span className="truncate">{recipients.map(({ label }) => label).join(", ")}</span>
            <ChevronDown size={12} className="shrink-0 group-open:rotate-180" aria-hidden="true" />
          </summary>
          <ul className="absolute top-full left-0 z-10 mt-2 max-h-52 w-max max-w-[min(20rem,55vw)] list-none overflow-auto rounded-md border border-line bg-panel p-1 text-text shadow-lg">
            {recipients.map(({ key, label }) => <li key={key} className="px-2 py-1 [overflow-wrap:anywhere]">{label}</li>)}
          </ul>
        </details>
      )}
      <button
        type="button"
        onClick={() => useTermUi.getState().setBroadcast("off", null)}
        className="ml-auto flex h-6 shrink-0 items-center gap-1 rounded border border-warn/40 px-2 font-medium text-warn hover:bg-warn/10"
      >
        <Square size={12} aria-hidden="true" /> Stop broadcast
      </button>
    </div>
  );
}
