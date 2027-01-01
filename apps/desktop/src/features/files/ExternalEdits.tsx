import { useState } from "react";
import clsx from "clsx";
import { AlertTriangle, Check, X } from "lucide-react";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, asCoreError } from "../../ipc/api";
import { askConfirm } from "../../stores/dialogs";
import { editKey, useFiles, type EditState } from "../../stores/files";
import { useSessions } from "../../stores/sessions";
import { useVault } from "../../stores/vault";

// The Files page and the terminal's Files panel can both be mounted for one server.
const reviewing = new Set<string>();

export function ExternalEdits({ hostId, disconnected = false }: { hostId: string; disconnected?: boolean }) {
  const edits = useFiles((s) => s.edits);
  const connected = useSessions((s) => s.byHost[hostId]?.state === "connected");
  const myEdits = Object.values(edits).filter((edit) => edit.hostId === hostId && edit.state !== "open");
  if (!myEdits.length) return null;

  return (
    <section aria-label="Local edits" className="flex max-h-48 flex-col gap-2 overflow-y-auto px-3 py-2">
      {myEdits.map((edit) => (
        <ExternalEditRow key={editKey(edit.hostId, edit.remote)} edit={edit} connected={connected && !disconnected} />
      ))}
    </section>
  );
}

function ExternalEditRow({ edit, connected }: { edit: EditState; connected: boolean }) {
  const { hostId, remote, local, state, message } = edit;
  const key = editKey(hostId, remote);
  const uploaded = state === "uploaded";
  const conflict = state === "conflict";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const review = async () => {
    const workspace = useVault.getState().status;
    if (!workspace?.unlocked || !connected || !local || reviewing.has(key)) return;
    const isCurrent = () =>
      useVault.getState().status === workspace &&
      useSessions.getState().byHost[hostId]?.state === "connected" &&
      useFiles.getState().edits[key] === edit;
    if (!isCurrent()) return;
    reviewing.add(key);
    setBusy(true);
    setError(null);
    try {
      await api.editUpload(hostId, remote, conflict, { local, isCurrent });
    } catch (error) {
      const message = error instanceof Error ? error.message : asCoreError(error).message;
      if (message !== "Change cancelled." && useVault.getState().status === workspace) setError(message);
    } finally {
      reviewing.delete(key);
      setBusy(false);
    }
  };

  const openLocal = async () => {
    const workspace = useVault.getState().status;
    if (!workspace?.unlocked || (!local && !connected)) return;
    setError(null);
    try {
      const path = local || await api.editOpen(hostId, remote);
      if (useVault.getState().status !== workspace) return;
      const files = useFiles.getState();
      const current = files.edits[key];
      if (current && !current.local) files.setEdit({ ...current, local: path });
      await openPath(path);
    } catch (error) {
      if (useVault.getState().status === workspace) setError(error instanceof Error ? error.message : asCoreError(error).message);
    }
  };

  const dismissDraftNotice = async () => {
    const workspace = useVault.getState().status;
    if (!workspace?.unlocked || !local || reviewing.has(key)) return;
    const ok = await askConfirm({
      title: "Dismiss this local edit notice?",
      body: "The draft stays on this computer at the path below.",
      preview: local,
      confirmLabel: "Keep draft and dismiss",
    });
    if (ok && useVault.getState().status === workspace && useFiles.getState().edits[key] === edit && !reviewing.has(key)) {
      useFiles.getState().dismissEdit(key);
    }
  };

  return (
    <div className="flex items-start gap-2 text-xs">
      {uploaded ? <Check size={13} className="mt-0.5 shrink-0 text-ok" /> : <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />}
      <div className="min-w-0 flex-1">
        <div className="break-all font-mono" title={remote}>{remote}</div>
        <div className="break-words text-muted">
          {uploaded && "Saved to the server"}
          {state === "pending" && (message ?? "Local changes await upload approval")}
          {conflict && (
            <>
              <div>{message ?? "The server copy changed"}</div>
              <div>Use Download in Files to save a separate server copy.</div>
            </>
          )}
          {state === "error" && (message ?? "Upload needs review")}
        </div>
        {error && error !== message && <div role="status" className="break-words text-prod-fg">{error}</div>}
        {!uploaded && connected && !local && <div className="text-muted">Open the local copy before reviewing the upload.</div>}
        {!uploaded && (
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
            <button
              className={clsx("text-left disabled:text-muted", conflict ? "text-prod-fg" : "text-accent")}
              disabled={!connected || !local || busy}
              onClick={() => void review()}
            >
              {!connected ? "Reconnect to review upload" : busy ? "Reviewing upload…" : conflict ? "Overwrite server copy" : "Review upload"}
            </button>
            <button className="text-accent disabled:text-muted" disabled={!local && !connected} onClick={() => void openLocal()}>
              Open local copy
            </button>
            {local && <button className="text-muted hover:text-text disabled:opacity-50" disabled={busy} onClick={() => void dismissDraftNotice()}>
              Keep draft and dismiss
            </button>}
          </div>
        )}
      </div>
      {uploaded && (
        <button aria-label="Dismiss" onClick={() => useFiles.getState().dismissEdit(key)} className="text-muted hover:text-text">
          <X size={12} />
        </button>
      )}
    </div>
  );
}
