// SFTP browsing state per server tab. Listings are cached; re-showing within FRESH_MS never re-lists.
import { normalizeLocalPath } from "../features/local/target";
import { create } from "zustand";
import { api, asCoreError } from "../ipc/api";
import type { FileEntry } from "../ipc/bindings/FileEntry";
import type { Transfer } from "../ipc/bindings/Transfer";
import { sampleUpload, type UploadSample } from "./uploadProgress";
import { useVault } from "./vault";

export type FileTransfer = Transfer & {
  progressSample?: UploadSample;
  localPath?: string;
  finishedAt?: number;
  retry?: "starting" | "started";
};

export function isActiveTransfer(transfer: Transfer): boolean {
  return transfer.state === "running" || transfer.state === "paused" || transfer.state === "verifying";
}

const pendingTransferPaths = new Map<string, { hostId: string; path: string }>();
let watchingTransferPaths = false;

export const FRESH_MS = 60_000;

interface Listing {
  entries: FileEntry[];
  at: number;
}

export interface HostFiles {
  visible: boolean;
  visibleViews: Partial<Record<"panel" | "full", boolean>>;
  path: string | null;
  home: string | null;
  listings: Record<string, Listing>;
  loading: boolean;
  error: string | null;
  showHidden: boolean;
  /** Side panel next to the terminal is open. */
  panelOpen: boolean;
  /** Panel follows the terminal's folder (needs shell integration / OSC 7). */
  follow: boolean;
  /** Last folder reported by any terminal of this server (OSC 7). */
  terminalCwd: string | null;
}

const requests = new Map<string, number>();

const empty = (): HostFiles => ({
  visible: false,
  visibleViews: {},
  path: null,
  home: null,
  listings: {},
  loading: false,
  error: null,
  showHidden: false,
  panelOpen: false,
  follow: true,
  terminalCwd: null,
});

export interface EditState {
  hostId: string;
  remote: string;
  local: string;
  state: "open" | "pending" | "uploaded" | "conflict" | "error";
  message: string | null;
  at: number;
}

interface FilesState {
  byHost: Record<string, HostFiles>;
  transfers: Record<string, FileTransfer>;
  edits: Record<string, EditState>;
  setVisible: (hostId: string, variant: "panel" | "full", visible: boolean) => void;
  patch: (hostId: string, p: Partial<HostFiles>) => void;
  /** Open `path` (or home). Uses the cache unless `force` or stale. */
  open: (hostId: string, path?: string | null, force?: boolean) => Promise<void>;
  refresh: (hostId: string) => Promise<void>;
  setTerminalCwd: (hostId: string, cwd: string) => void;
  setTransfer: (t: Transfer) => void;
  setTransferLocalPath: (hostId: string, id: string, path: string) => void;
  setTransferRetry: (id: string, retry: FileTransfer["retry"]) => void;
  dismissTransfer: (id: string) => void;
  setEdit: (e: EditState) => void;
  dismissEdit: (key: string) => void;
  forget: (hostId: string) => void;
}

export const editKey = (hostId: string, remote: string) => `${hostId}|${remote}`;

export const useFiles = create<FilesState>((set, get) => ({
  byHost: {},
  transfers: {},
  edits: {},

  setVisible: (hostId, variant, visible) => {
    const visibleViews = { ...get().byHost[hostId]?.visibleViews, [variant]: visible };
    get().patch(hostId, { visibleViews, visible: Object.values(visibleViews).some(Boolean) });
  },

  patch: (hostId, p) => set((s) => ({ byHost: { ...s.byHost, [hostId]: { ...(s.byHost[hostId] ?? empty()), ...p } } })),

  open: async (hostId, path, force = false) => {
    const request = (requests.get(hostId) ?? 0) + 1;
    requests.set(hostId, request);
    const st = get().byHost[hostId] ?? empty();
    let target = path ?? st.path;
    try {
      if (!target) {
        const home = st.home ?? (await api.sftpHome(hostId));
        if (requests.get(hostId) !== request || (st.visible && !get().byHost[hostId]?.visible)) return;
        get().patch(hostId, { home });
        target = home;
      }
      const cached = st.listings[target];
      get().patch(hostId, { path: target, error: null, loading: false });
      if (cached && !force && Date.now() - cached.at < FRESH_MS) return;
      get().patch(hostId, { loading: true });
      const entries = await api.sftpList(hostId, target);
      if (requests.get(hostId) !== request) return;
      const cur = get().byHost[hostId] ?? empty();
      get().patch(hostId, { loading: false, listings: Object.fromEntries(Object.entries({ ...cur.listings, [target]: { entries, at: Date.now() } }).sort((a, b) => b[1].at - a[1].at).slice(0, 20)) });
    } catch (e) {
      if (requests.get(hostId) !== request) return;
      get().patch(hostId, { loading: false, error: asCoreError(e).message });
    }
  },

  refresh: async (hostId) => get().open(hostId, get().byHost[hostId]?.path ?? null, true),

  setTerminalCwd: (hostId, cwd) => {
    const st = get().byHost[hostId] ?? empty();
    if (st.terminalCwd === cwd) return;
    get().patch(hostId, { terminalCwd: cwd });
    // Follow only if the files UI has been opened (never triggers SFTP on its own).
    if (st.visible && st.follow && st.path !== null && st.path !== cwd) void get().open(hostId, cwd);
  },

  setTransfer: (t) => set((s) => {
    const previous = s.transfers[t.id];
    const pending = pendingTransferPaths.get(t.id);
    pendingTransferPaths.delete(t.id);
    const moving = t.state === "running" && (!t.upload || t.upload_phase == null || t.upload_phase === "uploading");
    const transfer: FileTransfer = {
      ...t,
      progressSample: moving ? sampleUpload(t.bytes, previous?.progressSample) : undefined,
      localPath: previous?.localPath ?? (pending?.hostId === t.host_id ? pending.path : undefined),
      finishedAt: isActiveTransfer(t) ? undefined : previous?.finishedAt ?? Date.now(),
      retry: previous?.retry,
    };
    return { transfers: { ...s.transfers, [t.id]: transfer } };
  }),
  setTransferLocalPath: (hostId, id, path) => {
    if (!useVault.getState().status?.unlocked) return;
    if (!watchingTransferPaths) {
      watchingTransferPaths = true;
      useVault.subscribe((vault, previous) => {
        if (vault.status?.unlocked || !previous.status?.unlocked) return;
        pendingTransferPaths.clear();
        set((s) => ({
          transfers: Object.fromEntries(Object.entries(s.transfers).map(([id, transfer]) =>
            [id, transfer.localPath == null ? transfer : { ...transfer, localPath: undefined }])),
        }));
      });
    }
    const transfer = get().transfers[id];
    if (!transfer) {
      pendingTransferPaths.set(id, { hostId, path });
      // A start response can precede its first event. Bound metadata for missing events.
      if (pendingTransferPaths.size > 100) {
        const oldest = pendingTransferPaths.keys().next();
        if (!oldest.done) pendingTransferPaths.delete(oldest.value);
      }
    } else if (transfer.host_id === hostId) {
      set((s) => ({ transfers: { ...s.transfers, [id]: { ...transfer, localPath: path } } }));
    }
  },
  setTransferRetry: (id, retry) => set((s) => {
    const transfer = s.transfers[id];
    return transfer ? { transfers: { ...s.transfers, [id]: { ...transfer, retry } } } : s;
  }),
  dismissTransfer: (id) =>
    set((s) => {
      pendingTransferPaths.delete(id);
      const transfers = { ...s.transfers };
      delete transfers[id];
      return { transfers };
    }),
  setEdit: (e) => set((s) => ({ edits: { ...s.edits, [editKey(e.hostId, e.remote)]: e } })),
  dismissEdit: (key) =>
    set((s) => {
      const edit = s.edits[key];
      if (!edit) return s;
      // The native watcher can report another save after the notice is dismissed.
      return { edits: { ...s.edits, [key]: { ...edit, state: "open", message: null } } };
    }),
  forget: (hostId) =>
    set((s) => {
      requests.set(hostId, (requests.get(hostId) ?? 0) + 1);
      for (const [id, pending] of pendingTransferPaths) {
        if (pending.hostId === hostId) pendingTransferPaths.delete(id);
      }
      const byHost = { ...s.byHost };
      delete byHost[hostId];
      return {
        byHost,
        edits: Object.fromEntries(Object.entries(s.edits).filter(([, e]) => e.hostId !== hostId)),
      };
    }),
}));

export function pathRoot(path: string): string {
  const normalized = normalizeLocalPath(path);
  if (/^[A-Za-z]:\//.test(normalized)) return normalized.slice(0, 3);
  const unc = /^\/\/[^/]+\/[^/]+(?:\/|$)/.exec(normalized);
  return unc ? `${unc[0].replace(/\/+$/, "")}/` : "/";
}

export function joinPath(dir: string, name: string): string {
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

export function parentPath(path: string): string {
  const p = normalizeLocalPath(path);
  const root = pathRoot(p);
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  return i < root.length ? root : t.slice(0, i);
}
