import { useState } from "react";
import { ArrowUpCircle, PartyPopper, X } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { anyImageImportRunning, useImageImports } from "../stores/docker";
import { hasActiveUpload, RELEASES_URL, updateInProgress, useUpdate } from "../stores/update";
import { useFiles } from "../stores/files";
import { Button } from "../ui/primitives";

/** "Update available" strip under the title bar, and "Updated to x" once after an update. */
export function UpdateBanner() {
  const u = useUpdate();
  const [notes, setNotes] = useState(false);
  const importing = useImageImports((s) => anyImageImportRunning(s.jobs));
  const uploading = useFiles((s) => hasActiveUpload(s.transfers));

  if (u.justUpdated) {
    return (
      <div className="flex items-center gap-3 border-b border-line bg-[#1e3d33] px-4 py-1.5 text-[13px] text-[#CFF5E2]">
        <PartyPopper size={14} />
        <span className="flex-1">Rookery was updated to {u.justUpdated}.</span>
        <button className="text-xs underline" onClick={() => void openUrl(`${RELEASES_URL}/tag/v${u.justUpdated}`)}>
          What's new
        </button>
        <button aria-label="Dismiss" onClick={() => u.clearJustUpdated()}>
          <X size={13} />
        </button>
      </div>
    );
  }

  const busy = updateInProgress(u.phase);
  if (!u.available || (u.dismissed && !busy)) return null;
  const pct = u.progress?.total ? Math.round((100 * u.progress.done) / u.progress.total) : null;

  return (
    <div className="flex flex-col border-b border-line bg-accent-bg text-[13px]">
      <div className="flex flex-wrap items-center gap-3 px-4 py-1.5">
        <ArrowUpCircle size={14} className="text-accent" />
        <span className="flex-1">
          {u.phase === "installing"
            ? `Installing Rookery ${u.available.version}… the app restarts in a moment.`
            : u.phase === "downloading"
              ? `Downloading Rookery ${u.available.version}${pct != null ? ` · ${pct}%` : "…"}`
              : u.phase === "confirming"
                ? "Update downloaded. Checking for unfinished work…"
              : u.phase === "error"
                ? `Update failed: ${u.error}`
                : `Rookery ${u.available.version} is available (you have ${u.current}).`}
        </span>
        {!busy && (
          <>
            {u.available.notes && (
              <button className="text-xs underline" onClick={() => setNotes(!notes)}>
                {notes ? "Hide" : "What's new"}
              </button>
            )}
            <Button
              variant="primary"
              className="h-7"
              disabled={importing || uploading}
              title={importing || uploading ? "Finish or cancel active uploads before updating." : undefined}
              onClick={() => void u.install()}
            >
              {u.phase === "error" ? "Try again" : "Update"}
            </Button>
            <Button variant="ghost" className="h-7" onClick={() => u.later()}>
              Later
            </Button>
            <Button variant="ghost" className="h-7" onClick={() => void u.skip()} title="Don't remind me about this version">
              Skip
            </Button>
          </>
        )}
      </div>
      {notes && !busy && <pre className="m-0 max-h-48 overflow-auto px-10 pb-3 font-sans text-xs leading-relaxed whitespace-pre-wrap text-muted">{u.available.notes}</pre>}
      {u.phase === "downloading" && pct != null && (
        <div className="h-0.5 bg-line">
          <div className="h-0.5 bg-accent transition-all" style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}
