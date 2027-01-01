// Session restore (docs/03 §1.5): tabs come back on start WITHOUT connecting.
// A restored server tab shows "Not connected — Connect" until you click it (or connects
// right away if "Connect restored tabs automatically" is on).
import { useEffect } from "react";
import { COMPUTER_ID } from "../features/local/target";
import { api } from "../ipc/api";
import { useHosts } from "../stores/hosts";
import { useKeys } from "../stores/keys";
import { useSql } from "../stores/sql";
import { useTabs, type ServerViews, type TerminalSlot, type Tab } from "../stores/tabs";
import { tabForSave } from "../features/sql/url";

const KEY = "ui.session";

interface Saved {
  tabs: Tab[];
  activeTabId: string | null;
  views: Record<string, Pick<ServerViews, "active"> & { selected?: number; terminals: Omit<TerminalSlot, "key" | "container">[] }>;
}

let restored = false;

export async function restoreSession() {
  if (restored) return;
  restored = true;
  if (!useKeys.getState().app.restoreTabs || useTabs.getState().tabs.length > 0) return;
  const saved = await api.settingGet<Saved>(KEY).catch(() => null);
  if (!saved?.tabs?.length) return;
  if (!useHosts.getState().loaded) await useHosts.getState().load();
  if (!useSql.getState().connsLoaded) await useSql.getState().loadConns().catch(() => {});
  const hosts = useHosts.getState().hosts;
  const conns = useSql.getState().conns;
  const tabs = saved.tabs
    .filter((t) => t.kind !== "computer" || useKeys.getState().app.showThisComputer)
    .filter((t) => t.kind !== "server" || hosts.some((h) => h.id === t.hostId))
    .filter((t) => t.kind !== "db" || t.target.kind === "url" || conns.some((c) => c.id === (t.target as { id: string }).id))
    .map(tabForSave);
  const views: Record<string, ServerViews> = {};
  const deferred: Record<string, boolean> = {};
  const auto = useKeys.getState().app.autoConnectRestored;
  let n = 0;
  for (const t of tabs) {
    // Database tabs come back disconnected too; they connect on first click.
    if (t.kind === "db" && !auto) deferred[t.id] = true;
    if (t.kind === "computer") {
      views[COMPUTER_ID] = { active: "overview", opened: ["overview"], terminals: [], activeTerminal: null, termCounter: 0 };
      deferred[COMPUTER_ID] = true;
      continue;
    }
    if (t.kind !== "server") continue;
    const v = saved.views[t.hostId];
    const restore = hosts.find((h) => h.id === t.hostId)?.restore_terminals !== false;
    const slots = restore ? v?.terminals : undefined;
    const terminals = (slots ?? [{ title: "shell 1" }]).map((x) => ({
      key: `r${Date.now().toString(36)}${n++}`, title: x.title, label: x.label, cwd: x.cwd, mode: x.mode, tmuxId: x.tmuxId,
    }));
    const active = v?.active === "settings" ? "terminal" : (v?.active ?? "terminal");
    views[t.hostId] = { active, opened: [active, "terminal"].filter((x, i, a) => a.indexOf(x) === i) as ServerViews["opened"], terminals, activeTerminal: terminals[v?.selected ?? 0]?.key ?? terminals[0]?.key ?? null, termCounter: terminals.length };
    if (!auto) deferred[t.hostId] = true;
  }
  const activeTabId = tabs.some((t) => t.id === saved.activeTabId) ? saved.activeTabId : (tabs[0]?.id ?? null);
  useTabs.getState().restore({ tabs, activeTabId, views, deferred });
}

/** Save the open tabs (debounced) whenever they change. */
export function useSessionPersistence() {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = useTabs.subscribe((s, p) => {
      if (s.tabs === p.tabs && s.activeTabId === p.activeTabId && s.views === p.views) return;
      if (!restored) return; // don't overwrite the saved session before it was restored
      if (timer) clearTimeout(timer);
      // Save newly assigned tmux IDs immediately, even if the app closes just after creation.
      const assigned = Object.entries(s.views).some(([id, view]) =>
        view.terminals !== p.views[id]?.terminals && view.terminals.some((slot, i) =>
          slot.tmuxId && slot.tmuxId !== p.views[id]?.terminals[i]?.tmuxId));
      const save = () => {
        const views: Saved["views"] = {};
        for (const [id, v] of Object.entries(s.views)) {
          const saved = v.terminals.filter((t) => !t.container);
          views[id] = {
            selected: saved.findIndex((t) => t.key === v.activeTerminal),
            // Saved as Files: Rookery 1.0.0 shares this setting and has no Search view.
            active: v.active === "search" ? "files" : v.active,
            // Container shells are not restored (the container may be gone).
            terminals: saved.map(({ title, label, cwd, mode, tmuxId }) => ({ title, label, cwd, mode, tmuxId })),
          };
        }
        void api.settingSet(KEY, { tabs: s.tabs.map(tabForSave), activeTabId: s.activeTabId, views } satisfies Saved);
      };
      if (assigned) save();
      else timer = setTimeout(save, 800);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, []);
}
