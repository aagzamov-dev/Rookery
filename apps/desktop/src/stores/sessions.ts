import { useHosts } from "./hosts";
import type { Host } from "../ipc/bindings/Host";
import { create } from "zustand";
import { api, asCoreError, type CoreError } from "../ipc/api";
import type { SessionInfo } from "../ipc/bindings/SessionInfo";

interface SessionsState {
  byHost: Record<string, SessionInfo>;
  attachIds: Record<string, string>;
  attachedTargets: Record<string, Pick<Host, "address" | "port" | "jump_host_id">>;
  attaching: Record<string, boolean>;
  errors: Record<string, CoreError | null>;
  setInfo: (info: SessionInfo) => void;
  /** Take the tab's lease (connects). Safe to call repeatedly. */
  attach: (hostId: string, retry?: boolean) => Promise<void>;
  detach: (hostId: string) => Promise<void>;
  refreshAttached: () => Promise<void>;
  refreshAfterGap: () => Promise<void>;
  clearError: (hostId: string) => void;
}

// An attach may finish after the server tab closed and another tab opened for the same host.
const attempts = new Map<string, symbol>();

export const useSessions = create<SessionsState>((set, get) => ({
  byHost: {},
  attachIds: {},
  attachedTargets: {},
  attaching: {},
  errors: {},

  setInfo: (info) => set((s) => ({
    byHost: { ...s.byHost, [info.host_id]: info },
    errors: info.state === "connected" && s.errors[info.host_id] ? { ...s.errors, [info.host_id]: null } : s.errors,
  })),

  attach: async (hostId, retry = false) => {
    const previous = get().attachIds[hostId];
    if (attempts.has(hostId) || (previous && !retry)) return;
    const token = Symbol();
    attempts.set(hostId, token);
    const current = () => attempts.get(hostId) === token;
    set((st) => {
      const attachIds = { ...st.attachIds };
      delete attachIds[hostId];
      return { attachIds, attaching: { ...st.attaching, [hostId]: true }, errors: { ...st.errors, [hostId]: null } };
    });
    try {
      if (previous) {
        await api.sessionDetach(previous);
        if (!current()) return;
      }
      // A saved host can change while the tab still holds its original SSH lease.
      const host = useHosts.getState().hostById(hostId);
      const id = await api.sessionAttach(hostId);
      if (!current()) {
        await api.sessionDetach(id);
        return;
      }
      set((st) => {
        const attachedTargets = { ...st.attachedTargets };
        if (host) attachedTargets[hostId] = { address: host.address, port: host.port, jump_host_id: host.jump_host_id };
        else delete attachedTargets[hostId];
        return { attachIds: { ...st.attachIds, [hostId]: id }, attachedTargets };
      });
      const before = get().byHost[hostId];
      const info = await api.sessionInfo(hostId);
      if (current() && get().byHost[hostId] === before) get().setInfo(info);
    } catch (e) {
      if (current()) set((st) => ({ errors: { ...st.errors, [hostId]: asCoreError(e) } }));
    } finally {
      if (current()) {
        attempts.delete(hostId);
        set((st) => ({ attaching: { ...st.attaching, [hostId]: false } }));
      }
    }
  },

  detach: async (hostId) => {
    attempts.delete(hostId);
    const id = get().attachIds[hostId];
    set((st) => {
      const attachIds = { ...st.attachIds };
      delete attachIds[hostId];
      const attachedTargets = { ...st.attachedTargets };
      delete attachedTargets[hostId];
      return { attachIds, attachedTargets, attaching: { ...st.attaching, [hostId]: false } };
    });
    if (id) await api.sessionDetach(id);
  },

  refreshAttached: async () => {
    const hostIds = Object.keys(get().attachIds);
    if (hostIds.length === 0) return;
    await api.sessionNetworkRestored(hostIds);
    await refreshSessions(true);
  },

  refreshAfterGap: () => refreshSessions(false),

  clearError: (hostId) => set((st) => ({ errors: { ...st.errors, [hostId]: null } })),
}));

// Multiple gaps can arrive before the first snapshot returns. An old result
// must not replace the object that a more recent snapshot is checking.
let latestSnapshot = 0;
async function refreshSessions(attachedOnly: boolean) {
  const request = ++latestSnapshot;
  const { byHost, attachIds } = useSessions.getState();
  const sessions = await api.sessionsAll();
  if (request !== latestSnapshot) return;
  for (const info of sessions) {
    const id = info.host_id;
    if (attachedOnly && !attachIds[id]) continue;
    const current = useSessions.getState();
    if (current.attachIds[id] === attachIds[id] && current.byHost[id] === byHost[id]) current.setInfo(info);
  }
}
