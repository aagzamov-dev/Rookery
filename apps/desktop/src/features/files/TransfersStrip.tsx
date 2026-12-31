import { useMemo, useState } from "react";
import clsx from "clsx";
import { AlertTriangle, Check, Download, Upload, X } from "lucide-react";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, asCoreError } from "../../ipc/api";
import { editKey, useFiles, type FileTransfer } from "../../stores/files";
import { useVault } from "../../stores/vault";
import { UploadMetrics, uploadPercent, useUploadPauseLabel } from "../../ui/UploadMetrics";
import { bytes } from "../../ui/format";

/** Uploads/downloads in progress plus "edit locally" sync results for one server. */
export function TransfersStrip({ hostId, activeUploadsOnly = false }: { hostId: string; activeUploadsOnly?: boolean }) {
  const transfers = useFiles((s) => s.transfers);
  const edits = useFiles((s) => s.edits);
  const dismissEdit = useFiles((s) => s.dismissEdit);
  const setEdit = useFiles((s) => s.setEdit);
  const [openError, setOpenError] = useState<{ key: string; message: string } | null>(null);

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
              {e.state === "conflict" && (
                <span title="Use Download in Files and choose a separate location for the server copy.">
                  {name} changed on the server. Use Download in Files to save a separate server copy.
                </span>
              )}
              {e.state === "error" && `${name}: ${e.message}`}
              {openError?.key === k && <span role="status" className="block text-prod-fg">{openError.message}</span>}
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
                    setOpenError(null);
                    try {
                      const workspace = useVault.getState().status;
                      if (!workspace?.unlocked) return;
                      const path = e.local || await api.editOpen(e.hostId, e.remote);
                      if (useVault.getState().status === workspace) await openPath(path);
                    } catch (error) {
                      setOpenError({ key: k, message: asCoreError(error).message });
                    }
                  }}
                >
                  Open local copy
                </button>
              </>
            )}
            <button aria-label="Dismiss" onClick={() => dismissEdit(k)} className="text-muted hover:text-text">
              <X size={12} />
            </button>
          </div>
        );
      })}
      {mine.map((transfer) => <FileTransferRow key={transfer.id} transfer={transfer} />)}
    </div>
  );
}

function FileTransferRow({ transfer }: { transfer: FileTransfer }) {
  const { id, host_id: hostId, name, upload, state, upload_phase: phase, retry_attempt: retryAttempt, bytes: sent, total, error, uploadSample } = transfer;
  const dismiss = useFiles((s) => s.dismissTransfer);
  const pauseLabel = useUploadPauseLabel(hostId, retryAttempt);
  const active = state === "running" || state === "paused" || state === "verifying";
  const sending = state === "running" && (phase == null || phase === "uploading");
  const showUploadProgress = upload && (sending || state === "paused" || (state === "running" && phase === "resuming"));
  const percent = uploadPercent(sent, total);
  const status = state === "paused" ? pauseLabel
    : state === "verifying" ? "Verifying upload…"
    : state === "done" ? "Done"
    : state === "failed" ? (error ?? "Failed")
    : state === "cancelled" ? (error ?? "Cancelled")
    : !upload ? `${bytes(sent)} / ${bytes(total)}`
    : phase === "preparing" ? "Preparing upload…"
    : phase === "resuming" ? "Resuming upload…"
    : phase === "publishing" ? "Publishing upload…"
    : "Uploading";
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2 text-xs">
        {upload ? <Upload size={12} className="mt-0.5 shrink-0 text-muted" /> : <Download size={12} className="mt-0.5 shrink-0 text-muted" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="min-w-0 flex-1 basis-16 truncate" title={name}>{name}</span>
            <span aria-live={upload ? "polite" : "off"} className={clsx("min-w-0 break-words", state === "failed" ? "text-[#FFA8A8]" : "text-muted")}>
              {status}
            </span>
          </div>
          {state === "done" && error && <div role="status" className="break-words text-warn">{error}</div>}
          {showUploadProgress && <UploadMetrics hostId={hostId} sent={sent} total={total} sample={sending ? uploadSample : undefined} />}
        </div>
        <button
          aria-label={active ? "Cancel" : "Dismiss"}
          onClick={() => {
            if (active) void api.transferCancel(id);
            else dismiss(id);
          }}
          className="mt-0.5 shrink-0 text-muted hover:text-text"
        >
          <X size={12} />
        </button>
      </div>
      {(showUploadProgress || (!upload && active)) && (
        <div className="h-1 overflow-hidden rounded bg-line" role="progressbar" aria-label={upload ? `Upload ${name}` : `Download ${name}`} aria-valuenow={percent}>
          <div className={clsx("h-full rounded", state === "paused" ? "bg-warn" : "bg-accent")} style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
}
