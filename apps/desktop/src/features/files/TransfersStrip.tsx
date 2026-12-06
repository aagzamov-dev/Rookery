import { useMemo } from "react";
import clsx from "clsx";
import { AlertTriangle, Check, Download, Upload, X } from "lucide-react";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, asCoreError } from "../../ipc/api";
import { editKey, useFiles } from "../../stores/files";
import { bytes } from "../../ui/format";

/** Uploads/downloads in progress plus "edit locally" sync results for one server. */
export function TransfersStrip({ hostId, activeUploadsOnly = false }: { hostId: string; activeUploadsOnly?: boolean }) {
  const transfers = useFiles((s) => s.transfers);
  const edits = useFiles((s) => s.edits);
  const dismissTransfer = useFiles((s) => s.dismissTransfer);
  const dismissEdit = useFiles((s) => s.dismissEdit);
  const setEdit = useFiles((s) => s.setEdit);

  const mine = useMemo(() => Object.values(transfers).filter((t) => t.host_id === hostId &&
    (!activeUploadsOnly || (t.upload && (t.state === "running" || t.state === "paused" || t.state === "verifying")))), [transfers, hostId, activeUploadsOnly]);
  const myEdits = useMemo(() => activeUploadsOnly ? [] : Object.values(edits).filter((e) => e.hostId === hostId && e.state !== "open"), [edits, hostId, activeUploadsOnly]);
  if (mine.length === 0 && myEdits.length === 0) return null;

  return (
    <div className={clsx("flex flex-col gap-1.5 overflow-y-auto border-line bg-panel px-3 py-2", activeUploadsOnly ? "max-h-28 border-b" : "max-h-48 border-t")}>
      {myEdits.map((e) => {
        const name = e.remote.split("/").pop();
        const k = editKey(e.hostId, e.remote);
        return (
          <div key={k} className={clsx("flex items-center gap-2 text-xs", e.state === "uploaded" ? "text-muted" : "text-[#F7CB6A]")}>
            {e.state === "uploaded" ? <Check size={13} className="text-ok" /> : <AlertTriangle size={13} />}
            <span className="min-w-0 flex-1 truncate">
              {e.state === "uploaded" && `Saved ${name} to the server`}
              {e.state === "pending" && `${name}: local changes await upload approval`}
              {e.state === "conflict" && `${name} changed on the server since you opened it`}
              {e.state === "error" && `${name}: ${e.message}`}
            </span>
            {(e.state === "pending" || e.state === "error") && <button className="text-accent" onClick={() => void api.editUpload(e.hostId, e.remote, false).catch((x) => setEdit({ ...e, state: "error", message: asCoreError(x).message }))}>Review upload</button>}
            {e.state === "conflict" && (
              <>
                <button
                  className="text-[#FFA8A8]"
                  onClick={() =>
                    void api.editUpload(e.hostId, e.remote, true).catch((x) => setEdit({ ...e, state: "error", message: asCoreError(x).message }))
                  }
                >
                  Overwrite server copy
                </button>
                <button
                  className="text-accent"
                  onClick={async () => {
                    const local = await api.editOpen(e.hostId, e.remote);
                    setEdit({ ...e, local, state: "open", message: null });
                    await openPath(local);
                  }}
                >
                  Reopen server copy
                </button>
              </>
            )}
            <button aria-label="Dismiss" onClick={() => dismissEdit(k)} className="text-muted hover:text-text">
              <X size={12} />
            </button>
          </div>
        );
      })}
      {mine.map((t) => {
        const active = t.state === "running" || t.state === "paused" || t.state === "verifying";
        const pct = t.total ? Math.min(100, (100 * t.bytes) / t.total) : t.state === "done" ? 100 : 0;
        return (
          <div key={t.id} className="flex flex-col gap-1">
            <div className="flex items-center gap-2 text-xs">
              {t.upload ? <Upload size={12} className="text-muted" /> : <Download size={12} className="text-muted" />}
              <span className="min-w-0 flex-1 truncate">{t.name}</span>
              <span className={clsx(t.state === "failed" ? "text-[#FFA8A8]" : "text-muted")}>
                {t.state === "running" && `${bytes(t.bytes)} / ${bytes(t.total)}`}
                {t.state === "paused" && `Paused · waiting for server · ${bytes(t.bytes)} / ${bytes(t.total)}`}
                {t.state === "verifying" && "Verifying upload…"}
                {t.state === "done" && "Done"}
                {t.state === "failed" && (t.error ?? "Failed")}
                {t.state === "cancelled" && (t.error ?? "Cancelled")}
              </span>
              <button
                aria-label={active ? "Cancel" : "Dismiss"}
                onClick={() => {
                  if (active) void api.transferCancel(t.id);
                  else dismissTransfer(t.id);
                }}
                className="text-muted hover:text-text"
              >
                <X size={12} />
              </button>
            </div>
            {active && (
              <div className="h-1 rounded bg-line">
                <div className="h-1 rounded bg-accent transition-[width]" style={{ width: `${pct}%` }} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
