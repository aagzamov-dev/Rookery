// Self-update (docs/06-AUTO-UPDATE.md): read the platform manifest from GitHub Releases, verify the
// signature (done by the plugin with the public key in tauri.conf.json), install, restart.
import { create } from "zustand";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { requestAppShutdown } from "../app/tabActions";
import { useFinalShutdown } from "../app/finalShutdown";
import { api } from "../ipc/api";
import { askConfirm } from "./dialogs";
import { useFiles } from "./files";
import { useTabs } from "./tabs";
import { anyImageImportRunning, useImageImports } from "./docker";

export const RELEASES_URL = "https://github.com/aagzamov-dev/Rookery/releases";
const PREFS_KEY = "ui.update";
const DAY = 24 * 60 * 60 * 1000;

interface UpdatePrefs {
  /** Check once a day when the app starts. */
  auto: boolean;
  /** "Skip this version". */
  skipped: string | null;
  lastCheck: number;
  /** Version that last ran — shows "Updated to x" once after an update. */
  lastVersion: string | null;
}
const DEFAULT_PREFS: UpdatePrefs = { auto: true, skipped: null, lastCheck: 0, lastVersion: null };

type Phase = "idle" | "checking" | "none" | "available" | "downloading" | "confirming" | "installing" | "error";

interface UpdateStore {
  current: string;
  prefs: UpdatePrefs;
  phase: Phase;
  available: { version: string; notes: string; date: string | null } | null;
  progress: { done: number; total: number | null } | null;
  error: string | null;
  /** Banner hidden for this session ("Later"). */
  dismissed: boolean;
  /** Shown once after an update. */
  justUpdated: string | null;
  init: () => Promise<void>;
  checkNow: (manual?: boolean) => Promise<void>;
  install: () => Promise<void>;
  later: () => void;
  skip: () => Promise<void>;
  setAuto: (on: boolean) => Promise<void>;
  clearJustUpdated: () => void;
}

let pending: Update | null = null;
let downloaded = false;

export const updateInProgress = (phase: Phase) => phase === "downloading" || phase === "confirming" || phase === "installing";

const uploadInProgress = () => anyImageImportRunning(useImageImports.getState().jobs) || hasActiveUpload(useFiles.getState().transfers);

const savePrefs = (p: UpdatePrefs) => api.settingSet(PREFS_KEY, p).catch(() => {});

export const useUpdate = create<UpdateStore>((set, get) => ({
  current: "",
  prefs: DEFAULT_PREFS,
  phase: "idle",
  available: null,
  progress: null,
  error: null,
  dismissed: false,
  justUpdated: null,

  init: async () => {
    const [current, stored] = await Promise.all([getVersion(), api.settingGet<UpdatePrefs>(PREFS_KEY).catch(() => null)]);
    const prefs = { ...DEFAULT_PREFS, ...(stored ?? {}) };
    const justUpdated = prefs.lastVersion && prefs.lastVersion !== current ? current : null;
    prefs.lastVersion = current;
    set({ current, prefs, justUpdated });
    void savePrefs(prefs);
    // The only request Rookery makes on its own; off with one switch.
    if (prefs.auto && Date.now() - prefs.lastCheck > DAY) void get().checkNow(false);
  },

  checkNow: async (manual = true) => {
    if (useFinalShutdown.getState().active || get().phase === "checking" || updateInProgress(get().phase)) return;
    set({ phase: "checking", error: null });
    try {
      const u = await check({ timeout: 15_000 });
      const prefs = { ...get().prefs, lastCheck: Date.now() };
      set({ prefs });
      void savePrefs(prefs);
      const previous = pending;
      pending = u;
      downloaded = false;
      if (previous && previous !== u) void previous.close().catch(() => {});
      if (!u) {
        set({ phase: "none", available: null });
        return;
      }
      const skipped = !manual && prefs.skipped === u.version;
      set({
        phase: "available",
        available: { version: u.version, notes: u.body ?? "", date: u.date ?? null },
        dismissed: skipped,
      });
    } catch (e) {
      // Offline or no release yet: quiet on automatic checks.
      set({ phase: manual ? "error" : "idle", error: manual ? String(e) : null });
    }
  },

  install: async () => {
    const update = pending;
    if (!update || useFinalShutdown.getState().active || get().phase === "checking" || updateInProgress(get().phase) || uploadInProgress()) return;
    try {
      if (!downloaded) {
        set({ phase: "downloading", progress: { done: 0, total: null }, error: null });
        await update.download((ev) => {
          if (ev.event === "Started") set({ progress: { done: 0, total: ev.data.contentLength ?? null } });
          else if (ev.event === "Progress") set((s) => ({ progress: { done: (s.progress?.done ?? 0) + ev.data.chunkLength, total: s.progress?.total ?? null } }));
        });
        downloaded = true;
      }
      set({ phase: "confirming", error: null });
      const installed = await requestAppShutdown("updating Rookery", async () => {
        set({ phase: "installing" });
        await update.install();
        downloaded = false;
        // Windows exits from the installer. macOS and Linux need an explicit restart.
        await relaunch();
      }, () => confirmRestart(update.version));
      if (!installed) set({ phase: "available", progress: null });
    } catch (e) {
      set({ phase: "error", error: String(e) });
    }
  },

  later: () => set({ dismissed: true }),

  skip: async () => {
    const v = get().available?.version ?? null;
    const prefs = { ...get().prefs, skipped: v };
    set({ prefs, dismissed: true });
    await savePrefs(prefs);
  },

  setAuto: async (on) => {
    const prefs = { ...get().prefs, auto: on };
    set({ prefs });
    await savePrefs(prefs);
  },

  clearJustUpdated: () => set({ justUpdated: null }),
}));

export function hasActiveUpload(transfers: ReturnType<typeof useFiles.getState>["transfers"]): boolean {
  return Object.values(transfers).some((job) => job.upload && (job.state === "running" || job.state === "paused" || job.state === "verifying"));
}

function confirmRestart(version: string): Promise<boolean> {
  if (uploadInProgress()) return Promise.resolve(false);
  const { terminals, transfers } = openWork();
  const parts = [
    terminals && `${terminals} terminal${terminals === 1 ? "" : "s"}`,
    transfers && `${transfers} file transfer${transfers === 1 ? "" : "s"}`,
  ].filter(Boolean);
  if (!parts.length) return Promise.resolve(true);
  return askConfirm({
    title: `Update to ${version} now?`,
    body: `Rookery will restart to update and close ${parts.join(" and ")}.`,
    confirmLabel: "Update and restart",
  });
}

/** Work that an update would close: terminals and running transfers. */
export function openWork(): { terminals: number; transfers: number } {
  const t = useTabs.getState();
  const terminals = t.tabs.reduce((n, x) => n + (x.kind === "server" || x.kind === "computer" ? (t.views[x.hostId]?.terminals.length ?? 0) : x.kind === "local" ? 1 : 0), 0);
  const transfers = Object.values(useFiles.getState().transfers).filter((x) => x.state === "running" || x.state === "paused" || x.state === "verifying").length;
  return { terminals, transfers };
}
