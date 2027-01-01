// Docker view extras: auto sudo for the server, and "Download logs" (chosen containers and period → zip).
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Download, Loader2, ShieldCheck, Upload, X } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { Container } from "../../ipc/bindings/Container";
import type { ImageExportJob } from "../../ipc/bindings/ImageExportJob";
import type { LogExportJob } from "../../ipc/bindings/LogExportJob";
import { useDocker, useDockerImages, useDockerSudo, useImageExports, useImageImports, useLogExports, type ImageImportProgress } from "../../stores/docker";
import { matchedImportRefs, normalizeRef } from "./images";
import { useHosts } from "../../stores/hosts";
import { effectiveIdentityId, identityUsage } from "../hosts/identityUsage";
import { COMPUTER_ID } from "../local/target";
import { Button, Field, IconButton, Modal, Select, TextInput } from "../../ui/primitives";
import { dateInputValue } from "../logs/history";
import { UploadMetrics, uploadPercent, useUploadPauseLabel } from "../../ui/UploadMetrics";

// ------------------------------------------------------------------ sudo

/** Turn auto sudo on (optionally with a password) or off for one server. */
export function SudoDialog({ hostId, onClose }: { hostId: string; onClose: () => void }) {
  const hosts = useHosts((s) => s.hosts);
  const groups = useHosts((s) => s.groups);
  const host = hosts.find((h) => h.id === hostId);
  const identityId = host ? effectiveIdentityId(host, groups) : null;
  const usage = identityId ? identityUsage(identityId, hosts, groups) : null;
  const shared = !!identityId && (!identityId.startsWith("private-") || !!usage?.groupCount || (usage?.hostCount ?? 0) > 1);
  const state = useDockerSudo((s) => s.byHost[hostId]);
  const [password, setPassword] = useState("");
  const [saveChoice, setSaveChoice] = useState<{ hostId: string; identityId: string; shared: boolean; save: boolean } | null>(null);
  const [changePassword, setChangePassword] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const savePw = identityId !== null && (
    saveChoice?.hostId === hostId && saveChoice.identityId === identityId && saveChoice.shared === shared
      ? saveChoice.save
      : !shared
  );

  useEffect(() => {
    let current = true;
    void useDockerSudo.getState().load(hostId).then(() => { if (current) setReady(true); });
    return () => { current = false; };
  }, [hostId]);

  const apply = async (enabled: boolean) => {
    if (!ready || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const newPassword = enabled && password ? password : undefined;
      const saveToIdentityId = newPassword && savePw ? identityId ?? undefined : undefined;
      await useDockerSudo.getState().set(hostId, enabled, newPassword, saveToIdentityId);
      // A stopped Docker view (permission error) starts again; running collectors were restarted in the core.
      if (useDocker.getState().byHost[hostId]?.error) useDocker.getState().forget(hostId);
      if (useDockerImages.getState().byHost[hostId]?.error) useDockerImages.getState().forget(hostId);
      onClose();
    } catch (e) {
      setErr(asCoreError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const on = !!state?.enabled;
  // Paused after a refused password: saving again needs a new one (no silent retry of the wrong one).
  const needsNew = on && !!state?.error && !password;
  const showPassword = ready && (!state?.has_password || !!state.error || changePassword);
  return (
    <Modal
      title={`Use sudo on ${host?.name ?? "this server"}`}
      onClose={onClose}
      width={500}
      footer={
        <>
          {on && (
            <Button variant="ghost" className="mr-auto" disabled={!ready || busy} onClick={() => void apply(false)}>
              Turn off
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ready || busy || needsNew} onClick={() => void apply(true)}>
            {busy && <Loader2 size={13} className="animate-spin" />}
            {on ? "Save" : "Use sudo"}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!needsNew) void apply(true);
        }}
      >
        <p className="m-0 text-[13px] leading-relaxed text-muted">
          Docker on this server runs as <code className="font-mono text-text">sudo docker</code>, and this server's terminals fill the{" "}
          <code className="font-mono text-text">[sudo]</code> password prompt of commands that run sudo. Saving files with sudo in the editor still asks first.
        </p>
        <p className="m-0 rounded-md border border-[#6A5828] bg-[#352F20] px-3 py-2 text-xs leading-relaxed text-[#F7CB6A]">
          <code className="font-mono">sudo docker</code> has full root access to the server. Adding your login to the <code className="font-mono">docker</code> group
          is the long-term fix.
        </p>
        {state?.error && <p className="m-0 rounded-md border border-[#5A2D33] bg-[#33232A] px-3 py-2 text-xs text-[#FFA8A8]">{state.error}</p>}
        {showPassword && (
          <>
            <Field
              label="Sudo password"
              hint={state?.error ? "Enter the correct password to resume automatic sudo." : state?.has_password ? undefined : "Leave empty if sudo works without a password on this server."}
            >
              <TextInput type="password" autoFocus autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <label className={clsx("flex items-center gap-2 text-xs", (!password || !identityId) && "opacity-50")}>
              <input
                type="checkbox"
                disabled={!password || !identityId}
                checked={savePw}
                onChange={(e) => {
                  if (identityId) setSaveChoice({ hostId, identityId, shared, save: e.target.checked });
                }}
              />
              Save the password in the vault for this login
            </label>
            {shared && (
              <p className="m-0 text-xs text-warn">
                Saving changes the sudo password for this shared login. The new password can also be used by other servers using this login.
              </p>
            )}
          </>
        )}
        {ready && !showPassword && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <span>Use the password already available for this login.</span>
            <Button className="ml-auto" type="button" onClick={() => setChangePassword(true)}>Use a different password</Button>
          </div>
        )}
        {err && <p role="alert" className="m-0 text-xs [overflow-wrap:anywhere] text-bad">{err}</p>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** Header button: shows whether auto sudo is on and opens [`SudoDialog`]. */
export function SudoButton({ hostId, onOpen, disabled }: { hostId: string; onOpen: () => void; disabled?: boolean }) {
  const state = useDockerSudo((s) => s.byHost[hostId]);
  useEffect(() => {
    if (!disabled) void useDockerSudo.getState().load(hostId);
  }, [disabled, hostId]);
  const on = !!state?.enabled;
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={disabled}
      title={on ? (state?.error ?? "Docker runs with sudo on this server") : "Use sudo for Docker on this server"}
      className={clsx(
        "density-control flex h-8 shrink-0 items-center gap-2 rounded-md border px-2 text-xs hover:bg-panel2",
        on ? (state?.error ? "border-line text-warn" : "border-accent-line bg-accent-bg text-text") : "border-line text-muted hover:text-text",
      )}
    >
      <ShieldCheck size={12} className={on && !state?.error ? "text-accent" : undefined} /> sudo{on ? (state?.error ? " paused" : " on") : ""}
    </button>
  );
}

// ------------------------------------------------------------- download logs

type Period = "15m" | "1h" | "6h" | "24h" | "7d" | "all" | "custom";
const PERIODS: { id: Period; label: string; ms?: number }[] = [
  { id: "15m", label: "Last 15 minutes", ms: 15 * 60_000 },
  { id: "1h", label: "Last hour", ms: 3_600_000 },
  { id: "6h", label: "Last 6 hours", ms: 6 * 3_600_000 },
  { id: "24h", label: "Last 24 hours", ms: 24 * 3_600_000 },
  { id: "7d", label: "Last 7 days", ms: 7 * 24 * 3_600_000 },
  { id: "all", label: "Everything Docker keeps" },
  { id: "custom", label: "Choose time…" },
];

/** The chosen period as RFC 3339 (null = open end). */
export function periodRange(period: Period, from: string, to: string, now = Date.now()): { since: string | null; until: string | null } | null {
  if (period === "all") return { since: null, until: null };
  if (period === "custom") {
    const a = new Date(from);
    const b = new Date(to);
    if (!Number.isFinite(a.getTime()) || !Number.isFinite(b.getTime()) || a >= b) return null;
    return { since: a.toISOString(), until: b.toISOString() };
  }
  const ms = PERIODS.find((p) => p.id === period)?.ms ?? 3_600_000;
  return { since: new Date(now - ms).toISOString(), until: null };
}

const stamp = (d: Date) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;

export function DownloadLogsDialog({ hostId, containers, preselect, onClose }: { hostId: string; containers: Container[]; preselect: string | null; onClose: () => void }) {
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(preselect ? [preselect] : containers.map((c) => c.id)));
  const [q, setQ] = useState("");
  const [period, setPeriod] = useState<Period>("24h");
  const [from, setFrom] = useState(() => dateInputValue(new Date(Date.now() - 24 * 3_600_000)));
  const [to, setTo] = useState(() => dateInputValue(new Date()));
  const [timestamps, setTimestamps] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const f = q.trim().toLowerCase();
  const shown = useMemo(
    () => containers.filter((c) => !f || c.name.toLowerCase().includes(f) || (c.project ?? "").toLowerCase().includes(f) || c.image.toLowerCase().includes(f)),
    [containers, f],
  );
  const picked = containers.filter((c) => chosen.has(c.id));
  const range = periodRange(period, from, to);
  const toggle = (id: string) =>
    setChosen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const start = async () => {
    if (!range || picked.length === 0) return;
    setErr(null);
    const name = (host?.name ?? "server").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "server";
    const path = await saveDialog({ defaultPath: `${name}-docker-logs-${stamp(new Date())}.zip`, filters: [{ name: "Zip archive", extensions: ["zip"] }] });
    if (!path) return;
    // "Last hour" means the hour before Download is clicked (the dialogs may stay open a while).
    const now = periodRange(period, from, to);
    if (!now) return;
    setBusy(true);
    try {
      await api.dockerLogsExport({
        host_id: hostId,
        containers: picked.map((c) => ({ id: c.id, name: c.name })),
        since: now.since,
        until: now.until,
        timestamps,
        path: path.toLowerCase().endsWith(".zip") ? path : `${path}.zip`,
      });
      onClose(); // progress shows in the Docker view header
    } catch (e) {
      setErr(asCoreError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Download logs"
      onClose={onClose}
      width={560}
      footer={
        <>
          <span className="mr-auto self-center text-xs text-muted">
            {picked.length} of {containers.length} containers
          </span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || !range || picked.length === 0} onClick={() => void start()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} Download zip…
          </Button>
        </>
      }
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Period">
          <Select aria-label="Period" value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
            {PERIODS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </Select>
        </Field>
        {period === "custom" && (
          <>
            <Field label="From">
              <TextInput aria-label="From" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <Field label="Until">
              <TextInput aria-label="Until" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
            </Field>
          </>
        )}
      </div>
      {!range && <p className="m-0 text-xs text-bad">Choose a start time before the end time.</p>}
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={timestamps} onChange={(e) => setTimestamps(e.target.checked)} />
        Add Docker's timestamp to every line
      </label>
      <div className="flex flex-col overflow-hidden rounded-lg border border-line">
        <div className="flex flex-wrap items-center gap-1 border-b border-line bg-panel2 px-2 py-1 text-xs">
          <input aria-label="Filter containers" placeholder="Filter containers" value={q} onChange={(e) => setQ(e.target.value)} className="h-8 min-w-0 flex-[1_1_8rem] rounded-md bg-transparent px-2 text-text" />
          <Button variant="ghost" className={TRANSFER_ACTION} onClick={() => setChosen(new Set(containers.map((c) => c.id)))}>
            All
          </Button>
          <Button variant="ghost" className={TRANSFER_ACTION} onClick={() => setChosen(new Set(containers.filter((c) => c.state === "running").map((c) => c.id)))}>
            Running
          </Button>
          <Button variant="ghost" className={TRANSFER_ACTION} onClick={() => setChosen(new Set())}>
            None
          </Button>
        </div>
        <div className="max-h-[260px] overflow-auto">
          {shown.map((c) => (
            <label key={c.id} className="flex cursor-pointer items-center gap-2 border-b border-line px-2 py-2 text-xs last:border-b-0 hover:bg-panel2">
              <input type="checkbox" aria-label={c.name} checked={chosen.has(c.id)} onChange={() => toggle(c.id)} className="size-4 shrink-0 accent-accent" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="font-medium">{c.name}</span>
                {c.project && <span className="block text-muted">{c.project}</span>}
              </span>
              <span className={clsx("shrink-0", c.state === "running" ? "text-ok" : "text-muted")}>{c.state}</span>
            </label>
          ))}
          {shown.length === 0 && <div className="px-3 py-4 text-center text-xs text-muted">No containers match.</div>}
        </div>
      </div>
      <p className="m-0 text-[11px] leading-relaxed text-muted">
        Containers are read one at a time, straight into the zip. Only what Docker still keeps can be included: rotated logs and log drivers that send logs elsewhere
        are listed in manifest.txt.
      </p>
      {err && <p role="alert" className="m-0 text-xs [overflow-wrap:anywhere] text-bad">{err}</p>}
    </Modal>
  );
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);
const TRANSFER_ACTION = "h-8 shrink-0 px-2 text-xs";
const TRANSFER_ROW = "flex flex-wrap items-center gap-x-2 gap-y-1 bg-panel2 px-3 py-2 text-xs";
const TRANSFER_MESSAGE = "min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]";

/** Running and finished exports of this server, under the Docker header. */
export function LogExportStatus({ hostId }: { hostId: string }) {
  const all = useLogExports((s) => s.jobs);
  const jobs = Object.values(all).filter((j) => j.host_id === hostId);
  if (jobs.length === 0) return null;
  return (
    <div className="flex flex-col divide-y divide-line border-b border-line">
      {jobs.map((j) => (
        <ExportRow key={j.id} job={j} />
      ))}
    </div>
  );
}

function ExportRow({ job }: { job: LogExportJob }) {
  const dismiss = useLogExports((s) => s.dismiss);
  const running = job.state === "running";
  const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
  return (
    <div className={TRANSFER_ROW}>
      {running ? <Loader2 size={12} className="shrink-0 animate-spin text-accent" /> : <Download size={12} className="shrink-0 text-muted" />}
      <span className={clsx(TRANSFER_MESSAGE, job.state === "failed" && "text-bad")}>
        {running && `Downloading logs: ${job.current ?? "starting"} (${Math.min(job.done + 1, job.total)} of ${job.total}) · ${size(job.bytes)}`}
        {job.state === "done" && `Logs saved (${job.total} containers, ${size(job.bytes)})${job.failed.length ? ` · not readable: ${job.failed.join(", ")}` : ""}`}
        {job.state === "cancelled" && "Log download cancelled; nothing was saved."}
        {job.state === "failed" && `Log download failed: ${job.error ?? "unknown error"}`}
      </span>
      {running && (
        <span className="h-1 w-24 shrink-0 overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Log download" aria-valuenow={pct}>
          <span className="block h-full bg-accent" style={{ width: `${pct}%` }} />
        </span>
      )}
      {running && (
        <Button className={TRANSFER_ACTION} onClick={() => void api.dockerLogsExportCancel(job.id)}>
          Cancel
        </Button>
      )}
      {job.state === "done" && (
        <Button className={TRANSFER_ACTION} onClick={() => void revealItemInDir(job.path).catch(() => {})}>
          Show in folder
        </Button>
      )}
      {!running && (
        <IconButton label="Dismiss log download" onClick={() => dismiss(job.id)}>
          <X size={12} />
        </IconButton>
      )}
    </div>
  );
}

/** Running and finished image downloads of this server, under the Docker header. */
export function ImageExportStatus({ hostId }: { hostId: string }) {
  const all = useImageExports((s) => s.jobs);
  const jobs = Object.values(all).filter((j) => j.host_id === hostId);
  if (jobs.length === 0) return null;
  return (
    <div className="flex flex-col divide-y divide-line border-b border-line">
      {jobs.map((j) => (
        <ImageExportRow key={j.id} job={j} />
      ))}
    </div>
  );
}

function ImageExportRow({ job }: { job: ImageExportJob }) {
  const dismiss = useImageExports((s) => s.dismiss);
  const running = job.state === "running";
  // The estimate is the sum of the image sizes; shared layers are saved once, so never show 100% before the end.
  const pct = job.expected_bytes ? Math.min(99, Math.round((job.bytes / job.expected_bytes) * 100)) : 0;
  const noun = job.total === 1 ? "image" : "images";
  return (
    <div className={TRANSFER_ROW}>
      {running ? <Loader2 size={12} className="shrink-0 animate-spin text-accent" /> : <Download size={12} className="shrink-0 text-muted" />}
      <span className={clsx(TRANSFER_MESSAGE, job.state === "failed" && "text-bad")} title={job.state === "done" ? job.path : undefined}>
        {running && `Saving ${job.current ?? "images"} · ${size(job.bytes)}${job.expected_bytes ? ` of about ${size(job.expected_bytes)}` : ""}`}
        {job.state === "done" && `Saved ${job.total} ${noun} to ${baseName(job.path)} (${size(job.file_bytes)}${job.gzip ? `, compressed from ${size(job.bytes)}` : ""})`}
        {job.state === "cancelled" && "Image download cancelled; nothing was saved."}
        {job.state === "failed" && `Image download failed: ${job.error ?? "unknown error"}`}
      </span>
      {running && job.expected_bytes > 0 && (
        <span className="h-1 w-24 shrink-0 overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Image download" aria-valuenow={pct}>
          <span className="block h-full bg-accent" style={{ width: `${pct}%` }} />
        </span>
      )}
      {running && (
        <Button className={TRANSFER_ACTION} onClick={() => void api.dockerImagesExportCancel(job.id)}>
          Cancel
        </Button>
      )}
      {job.state === "done" && (
        <Button className={TRANSFER_ACTION} onClick={() => void revealItemInDir(job.path).catch(() => {})}>
          Show in folder
        </Button>
      )}
      {!running && (
        <IconButton label="Dismiss image download" onClick={() => dismiss(job.id)}>
          <X size={12} />
        </IconButton>
      )}
    </div>
  );
}

/** Running and finished image imports of this server, under the Docker header. */
export function ImageImportStatus({ hostId, disconnected = false, activeOnly = false, onViewImages, onReviewImport }: { hostId: string; disconnected?: boolean; activeOnly?: boolean; onViewImages?: (refs: string[]) => void; onReviewImport?: (path: string) => void }) {
  const all = useImageImports((s) => s.jobs);
  const jobs = Object.values(all).filter((j) => j.host_id === hostId && (!activeOnly || j.state === "running"));
  if (jobs.length === 0) return null;
  return (
    <div className="flex flex-col divide-y divide-line border-b border-line">
      {jobs.map((j) => (
        <ImageImportRow key={j.id} job={j} disconnected={disconnected} onViewImages={onViewImages} onReviewImport={onReviewImport} />
      ))}
    </div>
  );
}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

function importPhase(phase: string, name: string, pauseLabel: string): string {
  switch (phase) {
    case "paused": return pauseLabel;
    case "resuming": return `Resuming upload of ${name}…`;
    case "uploading": return `Uploading ${name}`;
    case "verifying_upload": return "Verifying uploaded archive…";
    case "loading": return "Loading archive into Docker…";
    case "verifying_images": return pauseLabel;
    default: return `Checking ${name}…`;
  }
}

function ImageImportRow({ job, disconnected, onViewImages, onReviewImport }: { job: ImageImportProgress; disconnected: boolean; onViewImages?: (refs: string[]) => void; onReviewImport?: (path: string) => void }) {
  const dismiss = useImageImports((s) => s.dismiss);
  const inventory = useDockerImages((s) => s.byHost[job.host_id]);
  const running = job.state === "running";
  const paused = running && job.phase === "paused";
  const uploading = running && job.phase === "uploading";
  const loading = running && job.phase === "loading";
  const pauseLabel = useUploadPauseLabel(job.host_id, job.retry_attempt, job.phase === "verifying_images");
  const showUploadProgress = uploading || paused || (running && job.phase === "resuming");
  const pct = uploadPercent(job.bytes, job.total);
  const name = baseName(job.path);
  const remote = job.host_id !== COMPUTER_ID;
  const stopsWaiting = remote && (loading || job.phase === "verifying_images");
  const done = job.state === "done";
  const uncertain = job.state === "unknown";
  // A host's current image list may belong to a different Docker daemon after reconnect.
  const verified = remote && uncertain ? new Set(job.loaded.map(normalizeRef)) : null;
  const expected = uncertain
    ? job.expected.filter(({ tag, ids }) => ids.length > 0 && (!verified || verified.has(normalizeRef(tag))))
    : job.expected;
  const knownRefs = new Set([...job.loaded, ...expected.map(({ tag }) => tag)].map(normalizeRef));
  const canCheck = done || (uncertain && knownRefs.size > 0);
  const checking = canCheck && !!inventory?.loading;
  const matches = canCheck && !disconnected && inventory && !inventory.error && !checking
    ? matchedImportRefs(inventory.images, job.loaded, expected)
    : [];
  const allExpectedPresent = expected.length > 0 && expected.length === job.expected.length && matches.length === knownRefs.size;
  const needsCheck = canCheck && !checking && (!inventory || !!inventory.error || matches.length < knownRefs.size);
  const message = running ? importPhase(job.phase, name, pauseLabel)
    : job.state === "cancelled" ? "Image import cancelled"
    : job.state === "failed" ? `Image import failed · ${job.error ?? "Unknown error"}`
    : checking ? "Checking imported images…"
    : uncertain ? allExpectedPresent ? "Expected images are present. Load result unconfirmed." : "Import result unknown"
    : disconnected ? "Docker load finished. Reconnect to check the image list."
    : inventory?.error || !inventory ? "Docker load finished. Image list couldn’t refresh."
    : matches.length < knownRefs.size ? `Docker load finished. Found ${matches.length} of ${knownRefs.size} reported image references.`
    : matches.length > 0 ? `Imported ${name} · ${matches.length} ${matches.length === 1 ? "match" : "matches"} in the image list`
    : `Docker load finished for ${name}. No image references were reported.`;
  return (
    <div className={TRANSFER_ROW}>
      <span className="shrink-0">{(running && !paused) || checking ? <Loader2 size={12} className="animate-spin text-accent" /> : <Upload size={12} className="text-muted" />}</span>
      <span className={TRANSFER_MESSAGE}>
        <span className={clsx("block", job.state === "failed" && "text-bad", paused && "text-warn")} aria-live="polite">{message}</span>
        {showUploadProgress && <UploadMetrics hostId={job.host_id} sent={job.bytes} total={job.total} sample={uploading && !disconnected ? job.uploadSample : undefined} />}
        {job.note && <span className="block text-muted">{job.note}</span>}
        {(done || uncertain) && inventory?.error && <span className="block text-muted">{inventory.error}</span>}
      </span>
      {showUploadProgress && (
        <span className="h-1 w-24 shrink-0 overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Archive upload" aria-valuenow={pct}>
          <span className={clsx("block h-full", paused ? "bg-warn" : "bg-accent")} style={{ width: `${pct}%` }} />
        </span>
      )}
      {needsCheck && (
        <Button className={TRANSFER_ACTION} disabled={disconnected} onClick={() => void useDockerImages.getState().load(job.host_id)}>
          Retry image check
        </Button>
      )}
      {matches.length > 0 && onViewImages && (
        <Button className={TRANSFER_ACTION} onClick={() => onViewImages(matches)}>View imported images</Button>
      )}
      {(uncertain || job.state === "failed") && onReviewImport && (
        <Button className={TRANSFER_ACTION} disabled={disconnected} onClick={() => onReviewImport(job.path)}>Review import again</Button>
      )}
      {running && (
        <Button
          className={TRANSFER_ACTION}
          title={stopsWaiting ? "Stops waiting while Docker may continue loading on the server." : undefined}
          onClick={() => void api.dockerImagesImportCancel(job.id)}
        >
          {stopsWaiting ? "Stop waiting" : "Cancel"}
        </Button>
      )}
      {!running && (
        <IconButton label="Dismiss image import" onClick={() => dismiss(job.id)}>
          <X size={12} />
        </IconButton>
      )}
    </div>
  );
}
