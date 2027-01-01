// Docker → Images: list with the containers using each image, multi-select, delete, download as
// .tar / .tar.gz and clean up. Loaded when the tab is first opened; not kept live.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Box, Download, Eraser, Loader2, RotateCw, Search, ShieldCheck, Trash2, Upload, X } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import { askChoice, askConfirm } from "../../stores/dialogs";
import { useDockerImages, useDockerSudo, useImageImports } from "../../stores/docker";
import { useHosts } from "../../stores/hosts";
import { useSessions } from "../../stores/sessions";
import { Button, IconButton } from "../../ui/primitives";
import { COMPUTER_ID } from "../local/target";
import { shellQuote } from "../files/quote";
import { ImageExportStatus, ImageImportStatus, SudoButton, SudoDialog } from "./DockerTools";
import {
  agoText,
  archivePath,
  archivePreviewRows,
  exportFileName,
  filterImages,
  formatBytes,
  imageKey,
  imageName,
  importedImages,
  inUse,
  isUnused,
  isUntagged,
  pinImported,
  shortId,
  sortNewest,
  totalSize,
  uniqueRefs,
  type ImageUsage,
} from "./images";

export type DockerTab = "containers" | "images";

/** "Containers | Images" switch in the Docker header. */
export function DockerTabs({ value, onChange }: { value: DockerTab; onChange: (tab: DockerTab) => void }) {
  return (
    <div role="tablist" aria-label="Docker" className="flex items-center rounded-md border border-line bg-bg p-0.5">
      {(["containers", "images"] as const).map((t) => (
        <button
          key={t}
          role="tab"
          aria-selected={value === t}
          onClick={() => onChange(t)}
          className={clsx("density-control min-h-7 rounded px-2 text-xs font-medium", value === t ? "bg-accent-bg text-text" : "text-muted hover:text-text")}
        >
          {t === "containers" ? "Containers" : "Images"}
        </button>
      ))}
    </div>
  );
}

const COLS = "grid-cols-[1rem_minmax(0,1fr)_4rem_4rem] @min-[640px]:grid-cols-[1rem_minmax(0,1fr)_6rem_4rem_6rem_4rem]";
const ACTION = "h-8 shrink-0 px-2 text-xs";
/** Most images in one download (the core enforces the same limit). */
const DOWNLOAD_MAX = 100;
const USAGE_FILTERS = [
  { value: "all", label: "All" },
  { value: "used", label: "Used" },
  { value: "unused", label: "Unused" },
] as const;
const ARCHIVE_STATUS = { new: "New", present: "Already present", replaces: "Replaces existing tag" };
type ImportPreview = { path: string; result: Awaited<ReturnType<typeof api.dockerImageArchiveInspect>> };

export function ImagesView({ hostId, visible: active = true, disconnected = false, onTab }: { hostId: string; visible?: boolean; disconnected?: boolean; onTab: (tab: DockerTab) => void }) {
  const d = useDockerImages((s) => s.byHost[hostId]);
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const [q, setQ] = useState("");
  const [usage, setUsage] = useState<ImageUsage>("all");
  const [sel, setSel] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<"delete" | "prune" | "download" | "import" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [prepareStage, setPrepareStage] = useState<"reading" | "checking" | null>(null);
  const [pendingPreview, setPendingPreview] = useState<ImportPreview | null>(null);
  const [focusImported, setFocusImported] = useState(false);
  const imageList = useRef<HTMLDivElement>(null);
  const refreshOnReconnect = useRef(false);
  const [dialog, setDialog] = useState<"sudo" | null>(null);
  const remote = hostId !== COMPUTER_ID;
  const prod = host?.env_label === "prod";
  const where = remote ? (host?.name ?? "this server") : "this computer";

  useEffect(() => {
    if (disconnected) refreshOnReconnect.current = true;
    if (active && !disconnected && (!d || refreshOnReconnect.current)) {
      refreshOnReconnect.current = false;
      void useDockerImages.getState().load(hostId);
    }
  }, [active, disconnected, d, hostId]);

  // What the last import loaded stays at the top (its images are often older builds, so "newest first" would bury them).
  const recent = useImageImports((s) => s.recent[hostId]);
  const images = useMemo(() => pinImported(sortNewest(d?.images ?? []), recent ?? []), [d?.images, recent]);
  const importedKeys = useMemo(() => new Set(importedImages(images, recent ?? []).map(imageKey)), [images, recent]);
  const shown = useMemo(() => filterImages(images, q, usage), [images, q, usage]);
  useEffect(() => {
    if (focusImported && imageList.current) {
      imageList.current.scrollTop = 0;
      imageList.current.focus();
      setFocusImported(false);
    }
  }, [focusImported, shown]);
  // Only rows that are visible count as selected: what the actions act on is what the user sees.
  const picked = useMemo(() => shown.filter((i) => sel.has(imageKey(i))), [shown, sel]);
  const allShown = shown.length > 0 && picked.length === shown.length;

  const selectAll = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = picked.length > 0 && !allShown;
  }, [picked.length, allShown]);

  const toggle = (key: string) =>
    setSel((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const toggleAll = () =>
    setSel((s) => {
      const n = new Set(s);
      for (const i of shown) {
        if (allShown) n.delete(imageKey(i));
        else n.add(imageKey(i));
      }
      return n;
    });

  const reload = () => {
    setErr(null);
    void useDockerImages.getState().load(hostId);
  };

  const canRunRemoteAction = () => !remote || useSessions.getState().byHost[hostId]?.state === "connected";
  const viewImported = (refs: string[]) => {
    useImageImports.getState().show(hostId, refs);
    setQ("");
    setUsage("all");
    setFocusImported(true);
  };

  const docker = () => (useDockerSudo.getState().byHost[hostId]?.enabled ? "sudo docker" : "docker");

  const remove = async () => {
    const chosen = picked;
    const refs = uniqueRefs(chosen);
    if (refs.length === 0) return;
    const used = inUse(chosen);
    const chosenIds = new Set(chosen.map(imageKey));
    const otherTags = chosen.some((c) => images.some((i) => i.id === c.id && !chosenIds.has(imageKey(i))));
    const lines: string[] = [];
    lines.push(`${refs.length === 1 ? "This image is" : `These ${refs.length} images are`} deleted from ${where}. Containers are not touched.`);
    if (used.length > 0) {
      lines.push(
        `In use: ${used.map((i) => `${imageName(i)} (${i.containers.join(", ")})`).join("; ")}. Docker will refuse to delete an image while a container uses it (nothing is forced). Remove those containers first.`,
      );
    }
    if (otherTags) lines.push("Some of these images have other tags: deleting a tag only removes that tag until the last one is gone.");
    const what = `${refs.length} ${refs.length === 1 ? "image" : "images"}`;
    const ok = await askConfirm({
      title: prod ? `Delete ${what} on PRODUCTION server ${host?.name}?` : `Delete ${what}?`,
      body: lines.join(" "),
      preview: refs.map((r) => `${docker()} rmi ${r}`).join("\n"),
      confirmLabel: refs.length === 1 ? "Delete image" : `Delete ${refs.length} images`,
      danger: true,
      typeToConfirm: prod ? host?.name : undefined,
    });
    if (!ok || !canRunRemoteAction()) return;
    setErr(null);
    setNote(null);
    setBusy("delete");
    try {
      const r = await api.dockerImagesRemove(hostId, refs, ok);
      if (r.failed.length > 0) {
        setErr(`Deleted ${r.removed.length} of ${refs.length}. Could not delete:\n${r.failed.map((f) => `${f.reference}: ${f.message}`).join("\n")}`);
      } else {
        setNote(`Deleted ${r.removed.length} ${r.removed.length === 1 ? "image" : "images"}.`);
      }
      setSel(new Set());
    } catch (e) {
      setErr(asCoreError(e).message);
    } finally {
      setBusy(null);
      void useDockerImages.getState().load(hostId); // also after failures: some may have gone
    }
  };

  const cleanUp = async () => {
    const choice = await askChoice({
      title: `Clean up images on ${where}`,
      focusCancel: true,
      body: [
        prod ? `This is a PRODUCTION server (${host?.name}). ` : "",
        `Remove dangling images (docker image prune -f): untagged images no container uses. `,
        `Remove all unused images (docker image prune -a -f): every image no container uses, tagged ones too; images of stopped containers stay. `,
        `Deleted images must be pulled or loaded again to use them.`,
      ].join(""),
      choices: [
        { id: "dangling", label: "Remove dangling images", variant: "danger" },
        { id: "all", label: "Remove all unused images", variant: "danger" },
      ],
    });
    if (choice !== "dangling" && choice !== "all") return;
    if (prod) {
      const ok = await askConfirm({
        title: `Clean up images on PRODUCTION server ${host?.name}?`,
        body: choice === "all" ? "Every image no container uses is deleted, tagged ones too." : "Untagged images no container uses are deleted.",
        preview: `${docker()} image prune ${choice === "all" ? "-a " : ""}-f`,
        confirmLabel: "Clean up",
        danger: true,
        typeToConfirm: host?.name,
      });
      if (!ok) return;
    }
    if (!canRunRemoteAction()) return;
    setErr(null);
    setNote(null);
    setBusy("prune");
    try {
      const r = await api.dockerImagesPrune(hostId, choice === "all", true);
      setNote(`Clean up finished: reclaimed ${r.reclaimed}.`);
      setSel(new Set());
    } catch (e) {
      setErr(asCoreError(e).message);
    } finally {
      setBusy(null);
      void useDockerImages.getState().load(hostId);
    }
  };

  const download = async () => {
    const chosen = picked;
    const refs = uniqueRefs(chosen);
    if (refs.length === 0) return;
    if (refs.length > DOWNLOAD_MAX) {
      setErr(`Download at most ${DOWNLOAD_MAX} images at once (${refs.length} are selected).`);
      return;
    }
    const bytes = totalSize(chosen);
    const choice = await askChoice({
      title: `Download ${refs.length} ${refs.length === 1 ? "image" : "images"}`,
      body: `About ${formatBytes(bytes)} of images, saved as one archive that docker load -i can read. ${
        remote
          ? "They are sent over SSH, so large images take a while and load the server's disk and network. "
          : ""
      }.tar.gz is compressed on this computer (smaller file, slower to write).`,
      choices: [
        { id: "tar", label: "Save .tar", variant: "primary" },
        { id: "gz", label: "Save .tar.gz", variant: "outline" },
      ],
    });
    if (choice !== "tar" && choice !== "gz") return;
    const gzip = choice === "gz";
    setErr(null);
    setNote(null);
    setBusy("download");
    try {
      const path = await saveDialog({
        defaultPath: exportFileName(remote ? (host?.name ?? "server") : "computer", gzip),
        filters: [{ name: gzip ? "Compressed Docker image archive" : "Docker image archive", extensions: gzip ? ["gz", "tgz"] : ["tar"] }],
      });
      if (!path) return;
      const target = archivePath(path, gzip);
      if ("error" in target) {
        setErr(target.error);
        return;
      }
      // The OS dialog asked about `path`; a corrected name was never confirmed, so it must not exist yet.
      if (target.changed && (await api.editorStat(COMPUTER_ID, target.path)).exists) {
        setErr(`${target.path} already exists. Choose a different name.`);
        return;
      }
      if (!canRunRemoteAction()) return;
      await api.dockerImagesExport({ host_id: hostId, refs, expected_bytes: bytes, path: target.path });
      // Progress shows under the header.
    } catch (e) {
      setErr(asCoreError(e).message);
    } finally {
      setBusy(null);
    }
  };

  // The file picker, the file scan and the checks take a while: an answer for another server, or for a view that is gone, must not open a dialog.
  const alive = useRef(true);
  const hostNow = useRef(hostId);
  hostNow.current = hostId;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const importing = useImageImports((s) => Object.values(s.jobs).some((j) => j.host_id === hostId && j.state === "running"));

  const importFile = async (retry?: ImportPreview, selectedPath?: string) => {
    const stale = () => !alive.current || hostNow.current !== hostId;
    setErr(null);
    setNote(null);
    setBusy("import");
    if (!retry) setPendingPreview(null);
    try {
      let preview = retry;
      if (!preview) {
        const path = selectedPath ?? await openDialog({
          multiple: false,
          title: "Docker image file (made with docker save)",
          filters: [{ name: "Docker image archive", extensions: ["tar", "gz", "tgz"] }],
        });
        if (typeof path !== "string" || stale()) return;
        setPrepareStage("reading");
        preview = { path, result: await api.dockerImageArchiveInspect(hostId, path) };
      }
      if (stale()) return;
      setPendingPreview(preview);
      if (!canRunRemoteAction()) {
        setErr("Server disconnected. Reconnect to check this archive.");
        return;
      }
      setPrepareStage("checking");
      const { path, result } = preview;
      const { info } = result;
      const { space, images: inventory } = await api.dockerImageImportCheck(hostId, result.id);
      if (stale()) return;
      setPrepareStage(null);
      if (space.problem) {
        setErr(space.problem);
        return;
      }
      const name = path.split(/[\\/]/).pop() ?? path;
      const rows = archivePreviewRows(info.tags, inventory, info.tag_ids);
      const replacesTags = rows.some((row) => row.status === "replaces");
      const tmp = `${space.upload_dir ?? "/var/tmp"}/rookery-import-<id>.tar${info.gzip ? ".gz" : ""}`;
      setPendingPreview(null);
      const ok = await askConfirm({
        title: prod ? `Import images into PRODUCTION server ${host?.name}?` : `Import images into ${where}?`,
        content: (
          <div className="flex min-w-0 flex-col gap-3 text-sm">
            <div>
              <p className="m-0 break-all font-medium text-text">{name}</p>
              <p className="m-0 mt-1 text-xs text-muted">
                {remote ? `${formatBytes(info.file_bytes)} to upload` : formatBytes(info.file_bytes)}
                {info.gzip && ` · ${formatBytes(info.tar_bytes)} unpacked`}
                {rows.length > 0 && ` · ${rows.length} image ${rows.length === 1 ? "tag" : "tags"}`}
              </p>
            </div>
            {replacesTags && <p className="m-0 text-xs text-warn">Existing tags marked for replacement will point to the new images. Old images remain on the server.</p>}
            {rows.length > 0 ? (
              <ul aria-label="Image tags in the archive" tabIndex={0} className="m-0 max-h-52 list-none divide-y divide-line overflow-auto rounded-md border border-line p-0">
                {rows.map(({ tag, status }) => (
                  <li key={tag} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 px-3 py-2 text-xs">
                    <span className="min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere] font-mono text-text">{tag}</span>
                    <span className={clsx("shrink-0", status === "replaces" ? "text-warn" : "text-muted")}>{ARCHIVE_STATUS[status]}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="m-0 text-xs text-muted">The archive contains no readable image tags. Images without tags appear as untagged.</p>
            )}
            {info.unreadable_names > 0 && <p className="m-0 text-xs text-warn">{info.unreadable_names} {info.unreadable_names === 1 ? "tag could" : "tags could"} not be read from the archive.</p>}
            {space.warning && <p className="m-0 text-xs text-warn">{space.warning}</p>}
            {!remote && <p className="m-0 text-xs text-muted">Free disk space on this computer is not checked.</p>}
          </div>
        ),
        preview: remote ? `Upload ${name} to ${tmp}\n${docker()} load -i ${shellQuote(tmp)}` : `docker load -i ${shellQuote(path)}`,
        collapsePreview: true,
        confirmLabel: "Import",
        danger: replacesTags,
        typeToConfirm: prod ? host?.name : undefined,
      });
      if (!ok || stale()) return;
      if (!canRunRemoteAction()) {
        setPendingPreview(preview);
        setErr("Server disconnected. Reconnect to check the archive again.");
        return;
      }
      await api.dockerImagesImport({ host_id: hostId, preview_id: result.id }, ok);
    } catch (e) {
      if (!stale()) setErr(asCoreError(e).message);
    } finally {
      if (!stale()) {
        setBusy(null);
        setPrepareStage(null);
      }
    }
  };

  const loading = !d || (d.at === null && d.loading);
  const failedFirst = !!d?.error && images.length === 0;
  const sudoLink = remote && (
    <button className="underline" onClick={() => setDialog("sudo")}>
      Use sudo…
    </button>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 bg-bg p-3">
      <section aria-label="Images" className="@container flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-line bg-panel">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
          <DockerTabs value="images" onChange={onTab} />
          {d?.at && !failedFirst && (
            <span className="text-xs tabular-nums text-muted">
              {images.length} {images.length === 1 ? "image" : "images"} · {formatBytes(totalSize(images))}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
          <label className="density-control flex h-8 min-w-0 flex-[1_1_9rem] items-center gap-2 rounded-md border border-line bg-bg px-2 text-muted focus-within:border-accent-line">
            <Search size={12} className="shrink-0" />
            <input aria-label="Filter images" placeholder="Filter images" value={q} onChange={(e) => setQ(e.target.value)} className="min-w-0 flex-1 bg-transparent text-xs text-text" />
          </label>
          <div role="group" aria-label="Image usage" className="flex items-center rounded-md border border-line bg-bg p-0.5">
            {USAGE_FILTERS.map(({ value, label }) => (
              <button key={value} aria-pressed={usage === value} onClick={() => setUsage(value)} className={clsx("density-control min-h-7 rounded px-2 text-xs", usage === value ? "bg-accent-bg text-text" : "text-muted hover:text-text")}>
                {label}
              </button>
            ))}
          </div>
          <Button
            aria-label="Refresh images"
            onClick={reload}
            disabled={disconnected || !d || d.loading || !!busy}
            className={ACTION}
          >
            {d?.loading ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />} Refresh
          </Button>
          <Button
            onClick={() => void importFile()}
            disabled={disconnected || !!busy || importing}
            title={importing ? "An import to this server is still running" : "Load images from a .tar or .tar.gz file made with docker save"}
            className={ACTION}
          >
            {busy === "import" ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} Import…
          </Button>
          <Button
            onClick={() => void cleanUp()}
            disabled={disconnected || !d?.at || failedFirst || !!busy}
            title="Remove dangling or all unused images"
            className={ACTION}
          >
            {busy === "prune" ? <Loader2 size={12} className="animate-spin" /> : <Eraser size={12} />} Clean up…
          </Button>
          {remote && <SudoButton hostId={hostId} onOpen={() => setDialog("sudo")} disabled={disconnected} />}
        </div>
        {d?.error && !failedFirst && (
          <div role="status" className="border-b border-line px-3 py-2 text-xs [overflow-wrap:anywhere] text-warn">
            {d.error}
            {sudoLink && <> · {sudoLink}</>}
          </div>
        )}
        <ImageExportStatus hostId={hostId} />
        <ImageImportStatus hostId={hostId} disconnected={disconnected} onViewImages={viewImported} onReviewImport={!busy && !importing ? (path) => void importFile(undefined, path) : undefined} />
        {disconnected && <p className="m-0 border-b border-line px-3.5 py-2 text-xs text-warn">Server disconnected. Cached images may be out of date. Reconnect to use Docker actions.</p>}
        {prepareStage && (
          <div role="status" className="flex items-center gap-2 border-b border-line bg-panel2 px-3.5 py-2 text-xs text-muted">
            <Loader2 size={12} className="animate-spin text-accent" />
            {prepareStage === "reading" ? "Reading archive…" : "Checking destination images and space…"}
          </div>
        )}
        {!busy && pendingPreview && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel2 px-3 py-2 text-xs">
            <span className="min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]" title={pendingPreview.path}>
              {pendingPreview.path.split(/[\\/]/).pop()} · {formatBytes(pendingPreview.result.info.file_bytes)} · {pendingPreview.result.info.tags.length} tags
            </span>
            <Button className={ACTION} disabled={disconnected} onClick={() => void importFile(pendingPreview)}>
              {remote ? "Retry server check" : "Retry Docker check"}
            </Button>
            <IconButton label="Dismiss archive preview" onClick={() => setPendingPreview(null)}><X size={12} /></IconButton>
          </div>
        )}
        {picked.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel2 px-3 py-2 text-xs">
            <span className="text-muted tabular-nums">
              {picked.length} selected · {formatBytes(totalSize(picked))}
            </span>
            <Button variant="ghost" className={ACTION} onClick={() => setSel(new Set())}>Clear selection</Button>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Button
                onClick={() => void download()}
                disabled={disconnected || !!busy}
                className={ACTION}
              >
                {busy === "download" ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} Download ({picked.length})
              </Button>
              <Button
                onClick={() => void remove()}
                disabled={disconnected || !!busy}
                className={clsx(ACTION, "text-bad")}
              >
                {busy === "delete" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />} Delete ({picked.length})
              </Button>
            </div>
          </div>
        )}
        {err && <div className="flex items-center gap-2 border-b border-line bg-panel2 px-3 py-2 text-xs">
          <span role="alert" className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere] text-bad">{err}</span>
          <IconButton label="Dismiss error" onClick={() => setErr(null)}><X size={12} /></IconButton>
        </div>}
        {note && (
          <div className="flex items-center gap-2 border-b border-line bg-panel2 px-3 py-2 text-xs">
            <span role="status" className="min-w-0 flex-1 [overflow-wrap:anywhere]">{note}</span>
            <IconButton label="Dismiss message" onClick={() => setNote(null)}><X size={12} /></IconButton>
          </div>
        )}

        {disconnected && !d?.at ? (
          <div className="grid flex-1 place-items-center text-muted">Reconnect to load images</div>
        ) : loading ? (
          <div className="grid flex-1 place-items-center text-muted">
            <span className="flex items-center gap-2">
              <Loader2 size={14} className="animate-spin" /> Loading images…
            </span>
          </div>
        ) : failedFirst ? (
          <div className="grid flex-1 place-items-center p-6">
            <div className="max-w-md text-center">
              <Box size={26} className="mx-auto mb-3 text-muted" />
              <p className="m-0 leading-relaxed text-muted">{d?.error}</p>
              <div className="mt-3 flex justify-center gap-2">
                {remote && !disconnected && (
                  <button className="flex items-center gap-1.5 rounded-md border border-accent-line bg-accent-bg px-3 py-1.5" onClick={() => setDialog("sudo")}>
                    <ShieldCheck size={13} className="text-accent" /> Use sudo…
                  </button>
                )}
                <button className="rounded-md border border-line px-3 py-1.5" disabled={disconnected} onClick={() => useDockerImages.getState().forget(hostId)}>
                  Reload images
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div ref={imageList} tabIndex={-1} aria-label="Docker images" className="min-h-0 flex-1 overflow-auto focus-visible:outline-offset-[-2px]">
            <div>
              <div className={clsx("grid items-center gap-x-2 border-b border-line bg-panel2 px-3 py-2 text-xs text-muted", COLS)}>
                <input
                  ref={selectAll}
                  type="checkbox"
                  aria-label="Select all visible images"
                  title="Select all visible images"
                  checked={allShown}
                  disabled={shown.length === 0}
                  onChange={toggleAll}
                  className="size-4 accent-accent"
                />
                <span>Image</span>
                <span className="hidden @min-[640px]:block">ID</span>
                <span className="text-right">Size</span>
                <span className="hidden @min-[640px]:block">Created</span>
                <span className="min-w-14">Use</span>
              </div>
              {shown.map((i) => {
                const key = imageKey(i);
                const on = sel.has(key);
                return (
                  <div
                    key={key}
                    onClick={() => toggle(key)}
                    className={clsx("grid min-h-10 cursor-pointer items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2 focus-within:bg-panel2", COLS, on ? "bg-accent-bg focus-within:bg-accent-bg" : "hover:bg-panel2")}
                  >
                    <input type="checkbox" aria-label={`Select ${i.reference}`} checked={on} onChange={() => toggle(key)} onClick={(e) => e.stopPropagation()} className="size-4 accent-accent" />
                    <span className={clsx("min-w-0 text-xs [overflow-wrap:anywhere]", isUntagged(i) ? "text-muted" : "font-medium")} title={isUntagged(i) ? (i.repository !== "<none>" ? `${i.repository} (no tag)` : "untagged") : imageName(i)}>
                      {imageName(i)}
                    </span>
                    <span className="text-right font-mono text-xs tabular-nums">{formatBytes(i.size)}</span>
                    <span className="min-w-14 @min-[640px]:col-start-6 @min-[640px]:row-start-1">
                      {!isUnused(i) ? (
                        <span title={`Used by: ${i.containers.join(", ")}`} className="inline-flex h-5 items-center rounded-full border border-accent-line bg-accent-bg px-2 text-[11px] text-text">
                          In use
                        </span>
                      ) : (
                        importedKeys.has(key) && (
                          <span title="Loaded by the last import" className="inline-flex h-5 items-center rounded-full border border-line px-2 text-[11px] text-muted">
                            Imported
                          </span>
                        )
                      )}
                    </span>
                    <div className="col-span-3 col-start-2 flex min-w-0 flex-wrap gap-x-2 text-xs text-muted @min-[640px]:contents">
                      <span className="font-mono [overflow-wrap:anywhere] @min-[640px]:col-start-3 @min-[640px]:row-start-1" title={i.id}>
                        {shortId(i.id)}
                      </span>
                      <span className="@min-[640px]:col-start-5 @min-[640px]:row-start-1" title={i.created_at ? new Date(i.created_at * 1000).toLocaleString() : undefined}>
                        {agoText(i.created_at)}
                      </span>
                    </div>
                  </div>
                );
              })}
              {images.length === 0 && <div className="px-4 py-6 text-center text-muted">No images.</div>}
              {images.length > 0 && shown.length === 0 && (
                <div className="px-4 py-6 text-center text-muted">
                  No images match{usage !== "all" ? ` the ${usage === "used" ? "Used" : "Unused"} filter` : ""}
                  {q.trim() ? ` “${q.trim()}”` : ""}.{" "}
                  <button
                    className="underline"
                    onClick={() => {
                      setQ("");
                      setUsage("all");
                    }}
                  >
                    Show all
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </section>
      {!disconnected && dialog === "sudo" && <SudoDialog hostId={hostId} onClose={() => setDialog(null)} />}
    </div>
  );
}
