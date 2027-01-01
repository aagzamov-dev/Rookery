import clsx from "clsx";
import { Pencil, Plus, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { askText } from "../../../stores/dialogs";
import { useSessions } from "../../../stores/sessions";
import { useTabs, type TerminalSlot } from "../../../stores/tabs";
import { StatusDot } from "../../../ui/primitives";
import { COMPUTER_ID } from "../../local/target";
import { terminalRegistry } from "./registry";

const actionClass = "grid size-6 shrink-0 place-items-center rounded text-muted hover:bg-panel2 hover:text-text focus-visible:outline-offset-[-2px]";

export function ShellTabs({ hostId }: { hostId: string }) {
  const views = useTabs((s) => s.views[hostId]);
  const state = useSessions((s) => s.byHost[hostId]?.state);
  const strip = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLDivElement>(null);
  const activeKey = views?.activeTerminal;
  const local = hostId === COMPUTER_ID;
  const connected = local || state === "connected";
  const status = state === "connected" ? "SSH connected" : state === "reconnecting" ? "Reconnecting SSH" : state === "connecting" ? "Connecting to SSH" : "SSH disconnected";

  useLayoutEffect(() => {
    const list = strip.current;
    const chip = selected.current;
    if (!list || !chip) return;
    if (chip.offsetLeft < list.scrollLeft) list.scrollLeft = chip.offsetLeft;
    const right = chip.offsetLeft + chip.offsetWidth;
    if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
  }, [activeKey, views?.terminals]);

  if (!views) return null;

  async function rename(slot: TerminalSlot) {
    const label = await askText({
      title: "Rename shell tab",
      label: "Tab label",
      value: slot.label ?? slot.title,
      confirmLabel: "Rename",
    });
    if (label?.trim()) useTabs.getState().updateTerminal(hostId, slot.key, { label: label.trim() });
  }

  return (
    <div role="group" aria-label="Shell tabs" className="flex min-w-14 max-w-[30%] items-center gap-1 rounded-md border border-line px-1">
      {!local && (
        <span className="grid size-4 shrink-0 place-items-center" role="img" aria-label={status} title={status}>
          <StatusDot state={state} />
        </span>
      )}
      <div ref={strip} className="relative flex min-w-0 items-center gap-1 overflow-x-auto py-0.5 [scrollbar-width:none]">
        {views.terminals.map((slot) => {
          const isActive = slot.key === activeKey;
          const persistent = !!slot.tmuxId || slot.mode === "persistent";
          const label = slot.label ?? slot.title;
          return (
            <div
              key={slot.key}
              ref={isActive ? selected : undefined}
              className={clsx("group/shell flex h-6 shrink-0 items-center rounded font-mono text-[11px] whitespace-nowrap", isActive ? "bg-panel2 text-text" : "text-muted hover:text-text")}
            >
              <button
                type="button"
                aria-label={persistent ? `${label} (tmux)` : undefined}
                aria-pressed={isActive}
                title={persistent ? `${label} · tmux session` : label}
                className="h-full max-w-40 truncate rounded px-2 text-left focus-visible:outline-offset-[-2px]"
                onClick={() => useTabs.getState().setActiveTerminal(hostId, slot.key)}
              >
                {persistent && <span className="mr-1.5 text-muted">tmux</span>}
                {label}
              </button>
              {isActive && (
                <button type="button" aria-label={`Rename ${label}`} title="Rename shell tab" className={actionClass} onClick={() => void rename(slot)}>
                  <Pencil size={12} aria-hidden />
                </button>
              )}
              <button
                type="button"
                aria-label={`${persistent ? "Detach" : "Close"} ${label}`}
                title={persistent ? "Detach tab and leave the session running" : "Close shell"}
                className={clsx(actionClass, !isActive && "opacity-0 focus-visible:opacity-100 group-hover/shell:opacity-100")}
                onClick={() => {
                  terminalRegistry.dispose(slot.key);
                  useTabs.getState().closeTerminal(hostId, slot.key);
                }}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        aria-label={local ? "New local shell" : "New terminal on this server"}
        title={connected ? "New shell" : "Reconnect to open a shell"}
        disabled={!connected}
        onClick={() => useTabs.getState().addTerminal(hostId)}
        className={actionClass}
      >
        <Plus size={12} aria-hidden />
      </button>
    </div>
  );
}
