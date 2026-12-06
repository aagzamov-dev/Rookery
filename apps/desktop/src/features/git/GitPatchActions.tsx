import { useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ArrowDownToLine, GitCompareArrows, Upload } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { GitReviewInput } from "../../ipc/bindings/GitReviewInput";
import type { GitStatus } from "../../ipc/bindings/GitStatus";
import { gitKey } from "../../stores/git";
import { useGitPatch } from "../../stores/gitPatch";
import { Button } from "../../ui/primitives";
import { COMPUTER_ID } from "../local/target";
import { PatchReviewDialog } from "./PatchReviewDialog";
import { PatchSourceDialog } from "./PatchSourceDialog";

interface Props {
  hostId: string;
  host: string;
  status: GitStatus;
  shown: boolean;
  disabled: boolean;
  disconnected: boolean;
  onNotice: (message: string) => void;
}

export function GitPatchActions({ hostId, host, status, shown, disabled, disconnected, onNotice }: Props) {
  const key = gitKey(hostId, status.root);
  const entry = useGitPatch((state) => state.reviews[key]);
  const [open, setOpen] = useState<"compare" | "export" | "review" | null>(null);
  const [starting, setStarting] = useState(false);
  const activeStart = useRef(false);
  const connectionLost = useRef(disconnected);
  connectionLost.current = disconnected;
  const local = hostId === COMPUTER_ID;
  const head = status.head;
  const ready = !!head && status.branch !== "(detached)" && !status.operation;

  async function start(input: GitReviewInput, sourceLabel?: string) {
    if (activeStart.current) return;
    if (connectionLost.current) throw new Error("Reconnect to the server to prepare the review.");
    activeStart.current = true;
    setStarting(true);
    try {
      const id = await api.gitReviewStart(hostId, status.root, input);
      useGitPatch.getState().remember(key, { id, input, sourceLabel });
      setOpen("review");
    } finally {
      activeStart.current = false;
      setStarting(false);
    }
  }

  async function upload() {
    try {
      const path = await openDialog({ title: "Choose a Git patch", multiple: false, filters: [{ name: "Git patch", extensions: ["patch", "diff", "mbox"] }] });
      if (typeof path === "string") await start({ kind: "upload", path, message: null });
    } catch (cause) {
      onNotice(asCoreError(cause).message);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-2">
      {local ? <Button disabled={disabled || !head} onClick={() => setOpen("export")}><ArrowDownToLine size={15} /> Export patch…</Button> : <>
        <Button variant="primary" disabled={disabled || !ready || !!entry || starting} onClick={() => setOpen("compare")}><GitCompareArrows size={15} /> Compare with This computer…</Button>
        <Button disabled={disabled || !ready || !!entry || starting} onClick={() => void upload()}><Upload size={15} /> Upload patch…</Button>
        {entry && <Button onClick={() => setOpen("review")}>Open patch review</Button>}
        {!ready && <span className="text-xs text-muted">{!head ? "Create an initial commit to review an update." : status.operation ? "Finish the current Git operation to review an update." : "Check out a branch to review an update."}</span>}
      </>}
      {shown && (open === "export" || open === "compare") && <PatchSourceDialog
        mode={open}
        folder={local ? status.root : undefined}
        disconnected={disconnected}
        target={!local && head ? { host, root: status.root, branch: status.branch, head } : undefined}
        onClose={() => setOpen(null)}
        onStart={start}
        onSaved={(path) => { onNotice(`Patch saved to ${path}`); setOpen(null); }}
      />}
      {shown && open === "review" && entry && <PatchReviewDialog
        key={entry.id}
        id={entry.id}
        input={entry.input}
        sourceLabel={entry.sourceLabel}
        target={{ hostId, host, root: status.root, branch: status.branch, oid: head?.oid ?? "" }}
        connected={!disconnected}
        onClose={() => setOpen(null)}
        onDiscard={() => { useGitPatch.getState().forget(key, entry.id); setOpen(null); }}
        onRestart={start}
      />}
    </div>
  );
}
