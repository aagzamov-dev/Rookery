import { useEffect } from "react";
import { create } from "zustand";
import { api } from "../../ipc/api";
import type { LocalShell } from "../../ipc/bindings/LocalShell";
import { BroadcastBanner } from "../server-tab/terminal/BroadcastBanner";
import { TerminalCopy } from "../server-tab/terminal/TerminalCopy";
import { TerminalPane } from "../server-tab/terminal/TerminalPane";

let shellsPending: Promise<void> | null = null;

/** Shells installed on this computer (asked once). */
export const useLocalShells = create<{ shells: LocalShell[] | null; load: () => Promise<void> }>((set, get) => ({
  shells: null,
  load: async () => {
    if (get().shells) return;
    if (shellsPending) return shellsPending;
    shellsPending = api.localShells().catch(() => []).then((shells) => { set({ shells }); }).finally(() => { shellsPending = null; });
    return shellsPending;
  },
}));

/** A local terminal tab (PowerShell, cmd, WSL, Git Bash, zsh…). No server, no SSH. */
export function LocalTab({ tabId, shellId, active }: { tabId: string; shellId: string; active: boolean }) {
  return (
    <div className="absolute inset-0" style={{ display: active ? "block" : "none" }}>
      <div className="flex h-full min-w-0 flex-col">
        {active && (
          <div role="group" aria-label="Terminal controls" className="flex shrink-0 justify-end border-b border-line bg-term px-2 py-1">
            <TerminalCopy termKey={tabId} />
          </div>
        )}
        <BroadcastBanner hostId={tabId} />
        <div className="relative min-h-0 flex-1">
          <TerminalPane termKey={tabId} hostId={tabId} visible={active} opts={{ localShell: shellId }} />
        </div>
      </div>
    </div>
  );
}

export function useLoadLocalShells() {
  useEffect(() => {
    void useLocalShells.getState().load();
  }, []);
}
