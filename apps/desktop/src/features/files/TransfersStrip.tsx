import { memo, useId, useState } from "react";
import clsx from "clsx";
import { ChevronDown, ChevronRight, Download, Upload, X } from "lucide-react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { api, asCoreError } from "../../ipc/api";
import { isActiveTransfer, useFiles, type FileTransfer } from "../../stores/files";
import { useHosts } from "../../stores/hosts";
import { useSessions } from "../../stores/sessions";
import { useVault } from "../../stores/vault";
import { UploadMetrics, uploadPercent, useUploadPauseLabel } from "../../ui/UploadMetrics";
import { ExternalEdits } from "./ExternalEdits";

const iconButton = "grid size-6 shrink-0 place-items-center rounded text-muted hover:bg-panel2 hover:text-text focus-visible:outline-offset-[-2px] disabled:opacity-50";

export function TransfersStrip({ hostId, activeUploadsOnly = false, disconnected = false }: {
  hostId: string;
  activeUploadsOnly?: boolean;
  disconnected?: boolean;
}) {
  const transfers = useFiles((s) => s.transfers);
  const [expanded, setExpanded] = useState(true);
  const contentId = useId();
  const mine = Object.values(transfers).filter((transfer) => transfer.host_id === hostId);
  const active = mine.filter((transfer) => isActiveTransfer(transfer) && (!activeUploadsOnly || transfer.upload));
  const history = activeUploadsOnly ? [] : mine.filter((transfer) => !isActiveTransfer(transfer))
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));

  return (
    <div className={clsx("shrink-0 overflow-y-auto border-line bg-panel empty:hidden", activeUploadsOnly ? "max-h-28 border-b" : "max-h-52 border-t")}>
      {!activeUploadsOnly && <ExternalEdits hostId={hostId} disconnected={disconnected} />}
      {active.length + history.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={contentId}
            className="sticky top-0 z-10 flex w-full items-center gap-2 bg-panel px-3 py-2 text-left text-xs hover:bg-panel2 focus-visible:outline-offset-[-2px]"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            <span className="flex-1 font-medium">{activeUploadsOnly ? "Uploads" : "Transfers"}</span>
            <span className="tabular-nums text-muted">
              {active.length > 0 && `${active.length} active`}
              {active.length > 0 && history.length > 0 && " · "}
              {history.length > 0 && `${history.length} in history`}
            </span>
          </button>
          <div id={contentId} hidden={!expanded}>
            {expanded && (
              <>
                {active.map((transfer) => <FileTransferRow key={transfer.id} transfer={transfer} disconnected={disconnected} />)}
                {history.length > 0 && (
                  <div className={clsx(active.length > 0 && "border-t border-line")}>
                    <div className="px-3 py-1 text-xs text-muted">Session history</div>
                    {history.map((transfer) => <FileTransferRow key={transfer.id} transfer={transfer} disconnected={disconnected} />)}
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

const FileTransferRow = memo(function FileTransferRow({ transfer, disconnected }: { transfer: FileTransfer; disconnected: boolean }) {
  const {
    id, host_id: hostId, name, remote, localPath, upload, state, upload_phase: phase,
    retry_attempt: retryAttempt, bytes: sent, total, error, progressSample, retry,
  } = transfer;
  const dismiss = useFiles((s) => s.dismissTransfer);
  const unlocked = useVault((s) => s.status?.unlocked);
  const knownHost = useHosts((s) => s.hosts.some((host) => host.id === hostId));
  const connected = useSessions((s) => s.byHost[hostId]?.state === "connected" && !!s.attachIds[hostId]);
  const [actionError, setActionError] = useState<string | null>(null);
  const pauseLabel = useUploadPauseLabel(hostId, retryAttempt);
  const active = isActiveTransfer(transfer);
  const moving = state === "running" && (!upload || phase == null || phase === "uploading");
  const showProgress = moving || (upload && (state === "paused" || (state === "running" && phase === "resuming")));
  const percent = uploadPercent(sent, total);
  const direction = upload ? "upload" : "download";
  const status = state === "paused" ? pauseLabel
    : state === "verifying" ? "Verifying upload…"
    : state === "done" ? "Done"
    : state === "failed" ? "Failed"
    : state === "cancelled" ? "Cancelled"
    : !upload ? "Downloading"
    : phase === "preparing" ? "Preparing upload…"
    : phase === "resuming" ? "Resuming upload…"
    : phase === "publishing" ? "Publishing upload…"
    : "Uploading";
  const canRetry = unlocked && (state === "failed" || state === "cancelled") && retry !== "started"
    && (!upload || (localPath && !name.includes("/")));

  async function retryTransfer() {
    const files = useFiles.getState();
    const workspace = useVault.getState().status;
    const host = useHosts.getState().hostById(hostId);
    const sessions = useSessions.getState();
    const lease = sessions.attachIds[hostId];
    if (disconnected || !canRetry || !workspace?.unlocked || !host || !lease || files.transfers[id]?.retry
      || sessions.byHost[hostId]?.state !== "connected") return;

    files.setTransferRetry(id, "starting");
    setActionError(null);
    const isCurrent = () => {
      const currentSessions = useSessions.getState();
      const current = useFiles.getState().transfers[id];
      return useVault.getState().status === workspace && useHosts.getState().hostById(hostId) === host
        && currentSessions.byHost[hostId]?.state === "connected" && currentSessions.attachIds[hostId] === lease
        && current?.retry === "starting" && current.host_id === hostId && current.remote === remote
        && (!upload || current.localPath === localPath);
    };
    let started = false;
    try {
      if (upload && localPath) {
        const source = await open({
          defaultPath: localPath,
          title: `Select ${name} to retry upload`,
          directory: false,
          multiple: false,
        });
        if (!source || !isCurrent()) return;
        if (source !== localPath) {
          setActionError("Select the original file to retry this upload.");
          return;
        }
        const remoteDir = remote.slice(0, remote.lastIndexOf("/")) || "/";
        await api.sftpUpload(hostId, [source], remoteDir, isCurrent);
      } else {
        const destination = await save({ defaultPath: name, title: `Download ${name}` });
        if (!destination || !isCurrent()) return;
        await api.sftpDownload(hostId, remote, destination);
      }
      started = true;
    } catch (cause) {
      setActionError(asCoreError(cause).message);
    } finally {
      files.setTransferRetry(id, started ? "started" : undefined);
    }
  }

  async function cancel() {
    setActionError(null);
    try {
      await api.transferCancel(id);
    } catch (cause) {
      setActionError(asCoreError(cause).message);
    }
  }

  const DirectionIcon = upload ? Upload : Download;
  return (
    <div className="px-3 py-1.5 text-xs">
      <div className="flex items-start gap-2">
        <DirectionIcon size={14} className="mt-0.5 shrink-0 text-muted" aria-label={upload ? "Upload" : "Download"} role="img" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="min-w-0 flex-1 basis-16 truncate" title={name}>{name}</span>
            <span aria-live={upload ? "polite" : "off"} className={clsx("min-w-0 break-words", state === "failed" ? "text-bad" : "text-muted")}>
              {status}
            </span>
          </div>
          {upload && localPath && <TransferPath location="Local" path={localPath} />}
          <TransferPath location="Server" path={remote} />
          {!upload && localPath && <TransferPath location="Local" path={localPath} />}
          {error && <div role="status" className="break-words text-warn">{error}</div>}
          {actionError && <div role="status" className="break-words text-warn">{actionError}</div>}
          {showProgress && (
            <>
              <UploadMetrics hostId={hostId} sent={sent} total={total} sample={moving ? progressSample : undefined} direction={direction} />
              <div
                className="mt-1 h-1 overflow-hidden rounded bg-line"
                role="progressbar"
                aria-label={`${upload ? "Upload" : "Download"} ${name}`}
                aria-valuenow={percent}
              >
                <div className={clsx("h-full rounded", state === "paused" ? "bg-warn" : "bg-accent")} style={{ width: `${percent}%` }} />
              </div>
            </>
          )}
        </div>
        {canRetry && (
          <button
            type="button"
            aria-label={`Retry ${direction} of ${name}`}
            title={disconnected || !connected || !knownHost ? "Reconnect to retry" : `Retry ${direction} of ${name}`}
            disabled={disconnected || !connected || !knownHost || retry === "starting"}
            className="h-6 shrink-0 rounded px-1 text-accent hover:bg-panel2 focus-visible:outline-offset-[-2px] disabled:opacity-50"
            onClick={() => void retryTransfer()}
          >
            {retry === "starting" ? "Starting…" : "Retry"}
          </button>
        )}
        <button
          type="button"
          aria-label={active ? "Cancel" : "Dismiss"}
          title={`${active ? "Cancel" : "Dismiss"} ${name}`}
          disabled={retry === "starting"}
          className={iconButton}
          onClick={() => active ? void cancel() : dismiss(id)}
        >
          <X size={14} aria-hidden />
        </button>
      </div>
    </div>
  );
});

function TransferPath({ location, path }: { location: "Local" | "Server"; path: string }) {
  return <div className="truncate text-muted" title={`${location} ${path}`}>{location} {path}</div>;
}
