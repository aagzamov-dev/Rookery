import { useEffect, useState, type FormEvent } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Loader2 } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { GitHead } from "../../ipc/bindings/GitHead";
import type { GitReviewInput } from "../../ipc/bindings/GitReviewInput";
import type { PatchSource } from "../../ipc/bindings/PatchSource";
import type { PatchBase } from "../../ipc/bindings/PatchBase";
import type { PatchRange } from "../../ipc/bindings/PatchRange";
import { useGit } from "../../stores/git";
import { useHosts } from "../../stores/hosts";
import { Button, Field, Modal, Select, TextInput } from "../../ui/primitives";
import { COMPUTER_ID } from "../local/target";

const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export const shortOid = (oid: string) => oid.slice(0, 12);

interface RemoteBase {
  key: string;
  label: string;
  head: GitHead;
}

function useRemoteBases(): RemoteBase[] {
  const cache = useGit((state) => state.cache);
  const hosts = useHosts((state) => state.hosts);
  return Object.entries(cache).flatMap(([key, entry]) => {
    const [hostId] = JSON.parse(key) as [string, string];
    const host = hosts.find((item) => item.id === hostId);
    const status = entry.status;
    if (hostId === COMPUTER_ID || !status?.head || !host) return [];
    return [{ key, label: `${host.name} · ${status.root} · ${status.branch}`, head: status.head }];
  });
}

type Props = {
  mode: "compare" | "export";
  target?: { host: string; root: string; branch: string; head: GitHead };
  folder?: string;
  disconnected?: boolean;
  onStart?: (input: GitReviewInput, sourceLabel: string) => Promise<void>;
  onSaved: (path: string) => void;
  onClose: () => void;
};

export function PatchSourceDialog({ mode, target, folder: initialFolder, disconnected = false, onStart, onSaved, onClose }: Props) {
  const saved = useGit((state) => state.byHost[COMPUTER_ID]);
  const bases = useRemoteBases();
  const [folder, setFolder] = useState(initialFolder ?? saved?.selected ?? "");
  const [loaded, setLoaded] = useState<{ folder: string; status: PatchSource } | null>(null);
  const [sourceTip, setSourceTip] = useState("HEAD");
  const [baseChoice, setBaseChoice] = useState("");
  const [baseCommit, setBaseCommit] = useState("");
  const [range, setRange] = useState<PatchRange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const local = loaded?.folder === folder ? loaded.status : null;
  const savedBase = bases.find((item) => item.key === baseChoice);
  const base: PatchBase | null = savedBase
    ? { commit: savedBase.head.oid, tree: savedBase.head.tree }
    : fullCommit.test(baseCommit.trim()) ? { commit: baseCommit.trim().toLowerCase(), tree: null } : null;
  const localDefault = local?.head && (sourceTip === "HEAD" || sourceTip === local.branch || sourceTip === `refs/heads/${local.branch}`) ? local.head : null;

  useEffect(() => {
    void useGit.getState().load(COMPUTER_ID, null).catch(() => {});
  }, []);

  useEffect(() => {
    if (!folder) return;
    let stale = false;
    void api.gitPatchSource(folder).then((status) => {
      if (!stale) setLoaded({ folder, status });
    }).catch((cause: unknown) => {
      if (!stale) setError(asCoreError(cause).message);
    });
    return () => { stale = true; };
  }, [folder]);

  function chooseFolder(path: string) {
    setFolder(path);
    setSourceTip("HEAD");
    setRange(null);
    setError(null);
  }

  async function browse() {
    setError(null);
    try {
      const path = await openDialog({ directory: true, multiple: false, title: "Choose a local Git repository" });
      if (typeof path === "string") chooseFolder(path);
    } catch (cause) {
      setError(asCoreError(cause).message);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!local?.head || !sourceTip.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "compare") {
        if (disconnected) return;
        await onStart?.({ kind: "compare", source_folder: local.root, source_tip: localDefault?.oid ?? sourceTip.trim() }, localDefault ? local.branch : sourceTip.trim());
      } else if (range) {
        const path = await saveDialog({ title: "Export Git patch", defaultPath: `git-update-${range.tip.slice(0, 8)}.patch`, filters: [{ name: "Git patch", extensions: ["patch"] }] });
        if (path) {
          await api.gitPatchExport(local.root, range.tip, { commit: range.base, tree: range.base_tree }, path);
          onSaved(path);
        }
      } else if (base) {
        setRange(await api.gitPatchRange(local.root, localDefault?.oid ?? sourceTip.trim(), base));
      }
    } catch (cause) {
      setError(asCoreError(cause).message);
    } finally {
      setBusy(false);
    }
  }

  const options = [...new Set([...(saved?.folders ?? []), folder].filter(Boolean))];
  return (
    <Modal title={mode === "compare" ? "Compare with This computer" : "Export patch"} onClose={onClose} width={650}>
      <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
        {target && <p className="m-0 break-all rounded-md border border-line bg-bg px-3 py-2 text-sm">
          <span className="font-semibold">{target.host}</span> · {target.branch} · <code>{shortOid(target.head.oid)}</code>
          <span className="block text-xs text-muted">{target.root}</span>
        </p>}
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1"><Field label="Repository on This computer">
            <Select aria-label="Local repository" className="w-full" value={folder} disabled={busy} onChange={(event) => chooseFolder(event.target.value)}>
              <option value="">Select a saved repository</option>
              {options.map((path) => <option key={path} value={path}>{path}</option>)}
            </Select>
          </Field></div>
          <Button type="button" disabled={busy} onClick={() => void browse()}><FolderOpen size={14} /> Browse…</Button>
        </div>
        {local && <Field label="Local branch or commit" hint={localDefault ? `${local.branch} · ${shortOid(localDefault.oid)} · ${localDefault.subject}` : undefined}>
          <TextInput aria-label="Local branch or commit" mono list="git-patch-source-branches" value={sourceTip} disabled={busy} onChange={(event) => { setSourceTip(event.target.value); setRange(null); }} />
          <datalist id="git-patch-source-branches"><option value="HEAD" />{local.branches.map((branch) => <option key={branch} value={branch} />)}</datalist>
        </Field>}
        {local && !local.head && <p className="m-0 text-sm text-warn">No commits yet in this repository.</p>}
        {mode === "export" && <>
          <Field label="Patch base">
            <Select aria-label="Patch base" disabled={busy} value={baseChoice} onChange={(event) => { setBaseChoice(event.target.value); setRange(null); }}>
              <option value="">Enter a full commit SHA</option>
              {bases.map(({ key, head, label }) => <option key={key} value={key}>{label} · {shortOid(head.oid)}</option>)}
            </Select>
          </Field>
          {!baseChoice && <Field label="Base commit SHA"><TextInput mono aria-label="Base commit SHA" disabled={busy} value={baseCommit} onChange={(event) => { setBaseCommit(event.target.value); setRange(null); }} /></Field>}
          {range && <p role="status" className="m-0 rounded-md border border-line bg-bg px-3 py-2 text-sm">
            <code>{shortOid(range.base)}..{shortOid(range.tip)}</code> · {range.commit_count} {range.commit_count === 1 ? "commit" : "commits"}
            {range.matched_by_tree && <span className="block text-xs text-muted">Base matched by committed file content</span>}
          </p>}
        </>}
        {mode === "compare" && disconnected && <p className="m-0 text-sm text-warn">Reconnect to the server to prepare the review.</p>}
        {error && <p role="alert" className="m-0 break-words text-sm text-prod-fg">{error}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted">Uses committed changes</span>
          <Button type="button" onClick={onClose}>Close</Button>
          <Button type="submit" variant="primary" disabled={busy || !local?.head || !sourceTip.trim() || (mode === "compare" ? disconnected : !base && !range)}>
            {busy && <Loader2 size={14} className="animate-spin" />}
            {mode === "compare" ? "Review changes" : range ? "Save patch…" : "Preview export"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
