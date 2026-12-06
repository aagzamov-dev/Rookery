import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { GitDiff } from "../../ipc/bindings/GitDiff";
import type { GitReview } from "../../ipc/bindings/GitReview";
import type { GitReviewFile } from "../../ipc/bindings/GitReviewFile";
import type { GitReviewInput } from "../../ipc/bindings/GitReviewInput";
import { useEditor } from "../../stores/editor";
import { useGit } from "../../stores/git";
import { Button, Field, Modal, Select, TextInput } from "../../ui/primitives";
import { bytes } from "../../ui/format";
import { DiffView } from "../editor/Dialogs";
import { langOf } from "../editor/lang";
import { shortOid } from "./PatchSourceDialog";

const phases: Record<GitReview["state"], string> = {
  preparing: "Preparing patch",
  uploading: "Uploading patch over SSH",
  paused: "Waiting for SSH to resume the upload",
  checking: "Checking patch against the server commit",
  ready: "Ready to review",
  applying: "Applying reviewed commits",
  checking_apply: "Checking apply result",
  applied: "Patch applied",
  failed: "Patch review stopped",
  cancelled: "Review cancelled",
};

const finished = (state: GitReview["state"]) => state === "applied" || state === "failed" || state === "cancelled";
const inApply = (state?: GitReview["state"]) => state === "applying" || state === "checking_apply";

interface Props {
  id: string;
  input: GitReviewInput;
  sourceLabel?: string;
  target: { hostId: string; host: string; root: string; branch: string; oid: string };
  connected: boolean;
  onClose: () => void;
  onDiscard: () => void;
  onRestart: (input: GitReviewInput) => Promise<void>;
}

function draftNames(hostId: string, root: string): string[] {
  const prefix = `${root.replace(/\/+$/, "")}/`;
  return useEditor.getState().byHost[hostId]?.docs
    .filter((doc) => doc.dirty && (doc.realPath.startsWith(prefix) || doc.path.startsWith(prefix)))
    .map(({ name }) => name) ?? [];
}

export function PatchReviewDialog({ id, input, sourceLabel, target, connected, onClose, onDiscard, onRestart }: Props) {
  const [review, setReview] = useState<GitReview | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollVersion, setPollVersion] = useState(0);
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [confirmation, setConfirmation] = useState("");

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    async function poll() {
      try {
        const next = await api.gitReviewStatus(id);
        if (stopped) return;
        setReview(next);
        setPollError(null);
        if (!finished(next.state)) timer = setTimeout(() => void poll(), next.state === "ready" ? 1500 : 450);
      } catch (cause) {
        if (!stopped) setPollError(asCoreError(cause).message);
      }
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [id, pollVersion, connected]);

  useEffect(() => {
    if (review?.state !== "applied") return;
    useGit.getState().invalidate(target.hostId, target.root);
    void useGit.getState().refresh(target.hostId, target.root);
  }, [review?.state, target.hostId, target.root]);

  const staleTarget = !!review && review.state === "ready" &&
    (review.host_id !== target.hostId || review.host_name !== target.host || review.root !== target.root ||
      review.branch !== target.branch || review.base !== target.oid);
  const canApply = connected && !pollError && !staleTarget && review?.state === "ready";

  useEffect(() => {
    if (!canApply) {
      setConfirming(false);
      setConfirmation("");
    }
  }, [canApply]);

  function beginConfirmation() {
    if (!canApply) return;
    const drafts = draftNames(target.hostId, target.root);
    if (drafts.length) {
      setActionError(`Save the unsaved drafts before applying the patch: ${drafts.join(", ")}`);
      return;
    }
    setActionError(null);
    setConfirmation("");
    setConfirming(true);
  }

  async function apply() {
    if (!review || !canApply || pending || !confirming) return;
    if (review.production && confirmation !== review.host_name) return;
    const drafts = draftNames(target.hostId, target.root);
    if (drafts.length) {
      setActionError(`Save the unsaved drafts before applying the patch: ${drafts.join(", ")}`);
      return;
    }
    setPending(true);
    setActionError(null);
    try {
      await api.gitReviewApply(id, review.production ? confirmation : null);
      setConfirming(false);
      setReview((current) => current?.state === "ready" ? { ...current, state: "applying" } : current);
      setPollVersion((value) => value + 1);
    } catch (cause) {
      setActionError(asCoreError(cause).message);
    } finally {
      setPending(false);
    }
  }

  async function discard() {
    if (inApply(review?.state) || pending) return;
    setPending(true);
    setActionError(null);
    try {
      await api.gitReviewCancel(id);
      if (review && finished(review.state)) onDiscard();
      else {
        setReview((current) => current ? { ...current, state: "checking", message: "Cancelling review and cleaning up the temporary files." } : current);
        setPollVersion((value) => value + 1);
      }
    } catch (cause) {
      setActionError(asCoreError(cause).message);
    } finally {
      setPending(false);
    }
  }

  async function retryUpload() {
    if (input.kind !== "upload" || !note.trim() || pending || !connected) return;
    setPending(true);
    setActionError(null);
    try {
      await api.gitReviewCancel(id);
      await onRestart({ ...input, message: note.trim() });
    } catch (cause) {
      setActionError(asCoreError(cause).message);
    } finally {
      setPending(false);
    }
  }

  const state = review?.state;
  const ready = state === "ready";
  const terminal = !!state && finished(state);
  const waiting = !state || !terminal && !ready;
  const targetLabel = review ? `${review.host_name} · ${review.branch}` : `${target.host} · ${target.branch}`;
  return (
    <Modal title="Review server update" width={1100} onClose={onClose} footer={<>
      <Button onClick={onClose}>Close</Button>
      {pollError && !state && <Button disabled={pending} onClick={onDiscard}>Dismiss review</Button>}
      {!inApply(state) && !(pollError && !state) && <Button disabled={pending} onClick={() => void discard()}>{terminal ? "Dismiss result" : ready ? "Discard review" : "Cancel review"}</Button>}
      {ready && !confirming && <Button variant={review?.production ? "danger" : "primary"} disabled={!canApply || pending} onClick={beginConfirmation}>Apply to server branch</Button>}
      {ready && confirming && <>
        <Button disabled={pending} onClick={() => setConfirming(false)}>Back to review</Button>
        <Button variant={review?.production ? "danger" : "primary"} disabled={!canApply || pending || (review?.production && confirmation !== review.host_name)} onClick={() => void apply()}>Confirm apply</Button>
      </>}
    </>}>
      {staleTarget && <p role="alert" className="mb-3 text-sm text-warn">The server target changed since review. Discard this review and start again.</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-semibold">{targetLabel}</div>
          <div className="break-all font-mono text-xs text-muted">{review?.root ?? target.root}</div>
        </div>
        <div className="font-mono text-xs text-muted">
          {shortOid(review?.base || target.oid)}{review?.tip && <> → {shortOid(review.tip)}</>}
        </div>
      </div>
      {input.kind === "compare" && <div className="break-all rounded-md border border-line bg-bg px-3 py-2 text-xs">
        <span className="font-semibold">This computer</span> · {input.source_folder} · {sourceLabel ?? input.source_tip}
        {review?.source && <> · <code>{shortOid(review.source.tip)}</code>
          <span className="mt-1 block text-muted">Source base <code>{shortOid(review.source.base)}</code> · {review.source.matched_by_tree ? "Matched by committed file content" : "Matched by commit SHA"}</span>
        </>}
      </div>}
      {input.kind === "upload" && ready && <p className="m-0 text-xs text-muted">
        {review?.declared_base ? <>Declared patch base <code>{shortOid(review.declared_base)}</code></> : <>Patch tested against server commit <code>{shortOid(review?.base || target.oid)}</code></>}
      </p>}
      {waiting && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted">
        {state !== "paused" && <Loader2 size={15} className="animate-spin" />}
        {state ? phases[state] : "Starting review"}
        {(state === "uploading" || state === "paused") && !!review?.total && <span>{bytes(review.bytes)} / {bytes(review.total)}</span>}
      </div>}
      {state === "applied" && <p role="status" className="m-0 text-sm">Applied <code>{shortOid(review?.tip ?? "")}</code> to {review?.branch}.</p>}
      {state === "cancelled" && <p role="status" className="m-0 text-sm text-muted">{phases.cancelled}</p>}
      {review?.message && <p role={state === "failed" ? "alert" : "status"} className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm text-warn">{review.message}</p>}
      {state === "failed" && !review?.message && <p role="alert" className="m-0 text-sm text-prod-fg">{phases.failed}</p>}
      {review?.requires_message && input.kind === "upload" && <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-64 flex-1"><Field label="Commit message for this plain diff"><TextInput aria-label="Patch commit message" value={note} onChange={(event) => setNote(event.target.value)} /></Field></div>
        <Button variant="primary" disabled={!note.trim() || pending || !connected} onClick={() => void retryUpload()}>Review changes</Button>
      </div>}
      {pollError && <div className="flex flex-wrap items-center gap-2 text-sm"><span role="alert" className="text-prod-fg">{pollError}</span><Button onClick={() => setPollVersion((value) => value + 1)}>Reload review</Button></div>}
      {ready && confirming && review && <div className="rounded-md border border-line bg-bg px-3 py-2">
        <p className="m-0 text-sm">Update <strong>{targetLabel}</strong> to <code>{shortOid(review.tip ?? review.base)}</code>?</p>
        {review.production && <div className="mt-2"><Field label={`Type ${review.host_name} to confirm`}>
          <TextInput autoFocus aria-label="Production server name" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
        </Field></div>}
      </div>}
      {actionError && <p role="alert" className="m-0 whitespace-pre-wrap break-words text-sm text-prod-fg">{actionError}</p>}
      {!connected && <p className="m-0 text-sm text-warn">Server disconnected. Reconnect to load changes or apply this review.</p>}
      {ready && review && <ReviewChanges review={review} connected={connected} />}
    </Modal>
  );
}

const fileLabels: Record<GitReviewFile["status"], string> = { added: "Added", deleted: "Deleted", modified: "Modified", renamed: "Renamed" };

function ReviewChanges({ review, connected }: { review: GitReview; connected: boolean }) {
  const [tab, setTab] = useState<"commits" | "files">("files");
  const [scope, setScope] = useState<number | null>(null);

  function showCommit(index: number) {
    setScope(index);
    setTab("files");
  }

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="flex items-center gap-1 border-b border-line" role="group" aria-label="Patch review views">
        <Button variant={tab === "commits" ? "primary" : "ghost"} aria-pressed={tab === "commits"} onClick={() => setTab("commits")}>Commits <span>{review.commits.length}</span></Button>
        <Button variant={tab === "files" ? "primary" : "ghost"} aria-pressed={tab === "files"} onClick={() => setTab("files")}>Files changed <span>{review.files.length}</span></Button>
      </div>
      {tab === "commits" ? (
        <ol className="m-0 max-h-[45vh] list-none overflow-auto rounded-md border border-line p-0">
          {review.commits.map((commit, index) => <li key={commit.oid} className="border-b border-line last:border-b-0">
            <button onClick={() => showCommit(index)} className="w-full px-3 py-2 text-left hover:bg-panel2">
              <span className="block text-sm">{commit.subject}</span>
              <span className="text-xs text-muted"><code>{shortOid(commit.oid)}</code> · {commit.author} · {new Date(commit.time * 1000).toLocaleString()}</span>
            </button>
          </li>)}
        </ol>
      ) : <>
        <div className="flex items-center gap-2 text-xs text-muted">
          <label htmlFor="git-review-scope">Changes in</label>
          <Select id="git-review-scope" aria-label="Review changes for" className="max-w-[min(70%,36rem)]" value={scope ?? ""} onChange={(event) => setScope(event.target.value === "" ? null : Number(event.target.value))}>
            <option value="">All commits</option>
            {review.commits.map((commit, index) => <option key={commit.oid} value={index}>{shortOid(commit.oid)} · {commit.subject}</option>)}
          </Select>
        </div>
        <ReviewFiles key={scope ?? "all"} review={review} scope={scope} connected={connected} />
      </>}
    </div>
  );
}

function ReviewFiles({ review, scope, connected }: { review: GitReview; scope: number | null; connected: boolean }) {
  const [files, setFiles] = useState<GitReviewFile[] | null>(scope === null ? review.files : null);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (scope === null || !connected) return;
    let stale = false;
    setError(null);
    void api.gitReviewFiles(review.id, scope).then((result) => {
      if (!stale) setFiles(result);
    }).catch((cause: unknown) => { if (!stale) setError(asCoreError(cause).message); });
    return () => { stale = true; };
  }, [review.id, scope, connected]);
  const file = files?.[selected];
  return (
    <div className="flex min-h-[21rem] min-w-0 flex-col gap-2 md:flex-row">
      <div className="max-h-44 min-w-0 overflow-auto rounded-md border border-line bg-bg md:w-64 md:max-h-[45vh] md:shrink-0">
        {error && <div role="alert" className="p-3 text-xs text-prod-fg">{error}</div>}
        {!files && !error && <div role="status" className="p-3 text-xs text-muted">{connected ? "Loading changed files…" : "Reconnect to load changed files."}</div>}
        {files?.length === 0 && <div className="p-3 text-xs text-muted">No file changes.</div>}
        {files?.map((item, index) => <button key={item.path} aria-pressed={index === selected} onClick={() => setSelected(index)} className={`block w-full border-b border-line px-3 py-2 text-left hover:bg-panel2 ${index === selected ? "bg-accent-bg" : ""}`}>
          <span className="block break-all font-mono text-xs">{item.path}</span>
          <span className="text-[11px] text-muted">{fileLabels[item.status]}{item.mode_changed ? " · executable bit changed" : ""}</span>
        </button>)}
      </div>
      {file && <ReviewFileDiff key={selected} id={review.id} scope={scope} index={selected} file={file} connected={connected} />}
    </div>
  );
}

function ReviewFileDiff({ id, scope, index, file, connected }: { id: string; scope: number | null; index: number; file: GitReviewFile; connected: boolean }) {
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!connected) return;
    let stale = false;
    setError(null);
    void api.gitReviewDiff(id, scope, index).then((result) => {
      if (!stale) setDiff(result);
    }).catch((cause: unknown) => { if (!stale) setError(asCoreError(cause).message); });
    return () => { stale = true; };
  }, [id, scope, index, connected]);
  const left = diff?.left.replace(/\r\n/g, "\n");
  const right = diff?.right.replace(/\r\n/g, "\n");
  return <div className="flex max-h-[48vh] min-w-0 flex-1 flex-col gap-2 overflow-auto rounded-md border border-line bg-bg p-2">
    {file.old_path && <p className="m-0 break-all font-mono text-xs text-muted">{file.old_path} → {file.path}</p>}
    {error && <p role="alert" className="m-0 p-2 text-xs text-prod-fg">{error}</p>}
    {!diff && !error && <p role="status" className="m-0 p-2 text-xs text-muted">{connected ? "Loading file diff…" : "Reconnect to load the file diff."}</p>}
    {diff?.notice && <p className="m-0 p-2 text-xs text-muted">{diff.notice}</p>}
    {diff && left === right && diff.left !== diff.right && <p className="m-0 p-2 text-xs text-muted">Line endings changed.</p>}
    {diff && !diff.notice && <DiffView left={left ?? ""} right={right ?? ""} lang={langOf(file.path)} autoHeight resizeId="git-patch-review" labels={{ left: scope === null ? "Server before update" : "Parent commit", right: scope === null ? "Prepared on server" : "Reviewed commit" }} />}
  </div>;
}
