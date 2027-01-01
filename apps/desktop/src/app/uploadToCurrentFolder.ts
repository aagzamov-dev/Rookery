import { captureTransferTarget } from "../features/files/transferTarget";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, asCoreError } from "../ipc/api";
import { isPartialUploadError } from "../ipc/uploadRecovery";
import { notify } from "../stores/notifications";
import { useFiles } from "../stores/files";
import { COMPUTER_ID } from "../features/local/target";
import { useSessions } from "../stores/sessions";

/** Upload shortcut: pick files, send them into the folder the Files view is showing. */
export async function uploadToCurrentFolder(hostId: string) {
  if (hostId === COMPUTER_ID || useSessions.getState().byHost[hostId]?.state !== "connected") return;
  const dir = useFiles.getState().byHost[hostId]?.path;
  if (!dir) return;
  const isCurrent = captureTransferTarget(hostId);
  const picked = await openDialog({ multiple: true, title: `Upload to ${dir}` });
  const list = Array.isArray(picked) ? picked : picked ? [picked] : [];
  if (list.length && isCurrent()) {
    await api.sftpUpload(hostId, list, dir, isCurrent).catch((error: unknown) => {
      if (isPartialUploadError(error)) {
        notify("Some uploads could not start", `Started ${error.started_ids.length} of ${list.length} uploads. Check Files for details.`);
      } else {
        const message = error instanceof Error ? error.message : asCoreError(error).message;
        if (message !== "Change cancelled.") notify("Upload could not start", message);
      }
    });
  }
}
