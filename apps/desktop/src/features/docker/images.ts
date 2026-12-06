// Pure helpers for the Docker Images tab (list order, filters, totals, labels).
import type { DockerImage } from "../../ipc/bindings/DockerImage";
import type { ImageTagIds } from "../../ipc/bindings/ImageTagIds";

/** One list row: an image id can appear once per tag. */
export const imageKey = (i: DockerImage) => `${i.id}|${i.repository}|${i.tag}`;

export const isUntagged = (i: DockerImage) => i.repository === "<none>" || i.tag === "<none>";

/** Newest first; equal times keep a stable order by reference. */
export function sortNewest(images: DockerImage[]): DockerImage[] {
  return [...images].sort((a, b) => b.created_at - a.created_at || a.reference.localeCompare(b.reference));
}

/** No container (running or stopped) uses it; dangling images are included. */
export const isUnused = (i: DockerImage) => i.containers.length === 0;

export type ImageUsage = "all" | "used" | "unused";

/** Search in repository, tag and id (the id also matches by prefix with or without `sha256:`). */
export function filterImages(images: DockerImage[], query: string, usage: ImageUsage): DockerImage[] {
  const q = query.trim().toLowerCase().replace(/^sha256:/, "");
  return images.filter((i) => {
    if (usage !== "all" && isUnused(i) !== (usage === "unused")) return false;
    if (!q) return true;
    return i.repository.toLowerCase().includes(q) || i.tag.toLowerCase().includes(q) || `${i.repository}:${i.tag}`.toLowerCase().includes(q) || i.id.toLowerCase().includes(q);
  });
}

/** Disk size of the images: an image shown under several tags counts once. */
export function totalSize(images: DockerImage[]): number {
  const seen = new Set<string>();
  let sum = 0;
  for (const i of images) {
    if (seen.has(i.id)) continue;
    seen.add(i.id);
    sum += i.size;
  }
  return sum;
}

export const shortId = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);

/** `repository:tag`, or "untagged" for images without one. */
export const imageName = (i: DockerImage) => (isUntagged(i) ? (i.repository !== "<none>" ? i.repository : "untagged") : `${i.repository}:${i.tag}`);

export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let v = n;
  let u = -1;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[u]}`;
}

/** "3 days ago" for a unix time in seconds. */
export function agoText(createdAt: number, now = Date.now()): string {
  if (!createdAt) return "unknown";
  const s = Math.max(0, Math.floor(now / 1000 - createdAt));
  const units: [number, string][] = [
    [365 * 86400, "year"],
    [30 * 86400, "month"],
    [7 * 86400, "week"],
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ];
  for (const [secs, name] of units) {
    const n = Math.floor(s / secs);
    if (n >= 1) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "just now";
}

const two = (n: number) => String(n).padStart(2, "0");

/** `<host>-images-<yyyymmdd>.tar` (or `.tar.gz`), safe as a file name. */
export function exportFileName(hostName: string, gzip: boolean, d = new Date()): string {
  const host = hostName.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "server";
  return `${host}-images-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}.${gzip ? "tar.gz" : "tar"}`;
}

/** Docker refuses to remove images that containers use: which of the chosen ones are those. */
export function inUse(images: DockerImage[]): DockerImage[] {
  return images.filter((i) => !isUnused(i));
}

/** Unique `docker rmi` / `docker save` references of the chosen rows. */
export const uniqueRefs = (images: DockerImage[]): string[] => [...new Set(images.map((i) => i.reference))];

/**
 * The file to write for what the save dialog returned, never invented silently:
 * - tar: must end in `.tar`;
 * - gzip: `.tar.gz` / `.tgz` as chosen; a bare `.gz` becomes `.tar.gz` (`changed`, so the caller
 *   checks that this file does not exist, the OS dialog did not ask about it);
 * - anything else is an error.
 */
export function archivePath(path: string, gzip: boolean): { path: string; changed: boolean } | { error: string } {
  const p = path.toLowerCase();
  if (!gzip) return p.endsWith(".tar") ? { path, changed: false } : { error: "Name the file with a .tar ending, or choose Save .tar.gz." };
  if (p.endsWith(".tar.gz") || p.endsWith(".tgz")) return { path, changed: false };
  if (p.endsWith(".gz")) return { path: `${path.slice(0, -3)}.tar.gz`, changed: true };
  return { error: "Name the file with a .tar.gz ending." };
}

/** `docker.io/library/nginx:latest` → `nginx:latest`, the way `docker image ls` writes names. */
export function normalizeRef(ref: string): string {
  let r = ref.trim().replace(/^(?:index\.)?docker\.io\//, "");
  if (/^library\/[^/]+$/.test(r)) r = r.slice("library/".length);
  return r;
}

/** Classify each tag against the live inventory used for confirmation. */
export function archivePreviewRows(tags: string[], inventory: DockerImage[], tagIds: ImageTagIds[]) {
  const existing = new Map<string, DockerImage>();
  for (const image of inventory) {
    if (isUntagged(image)) continue;
    const ref = normalizeRef(`${image.repository}:${image.tag}`);
    if (!existing.has(ref)) existing.set(ref, image);
  }
  const proven = new Map(tagIds.map(({ tag, ids }) => [normalizeRef(tag), ids]));
  return [...new Set(tags.map(normalizeRef))].map((tag) => {
    const match = existing.get(tag);
    const same = match && proven.get(tag)?.includes(match.id.replace(/^sha256:/, ""));
    return { tag, status: !match ? "new" : same ? "present" : "replaces" } as const;
  });
}

const isLoaded = (i: DockerImage, loaded: string[]): boolean =>
  loaded.some((l) => (l.startsWith("sha256:") ? i.id.startsWith(l.slice("sha256:".length)) : !isUntagged(i) && normalizeRef(`${i.repository}:${i.tag}`) === normalizeRef(l)));

/** Rows `docker load` just reported, in the list's order. */
export const importedImages = (images: DockerImage[], loaded: string[]): DockerImage[] => images.filter((i) => isLoaded(i, loaded));

/** Match an expected tag only to its proven image ID when the archive supplied one. */
export function matchedImportRefs(images: DockerImage[], loaded: string[], expected: ImageTagIds[]): string[] {
  const known = new Map(expected.map((item) => [normalizeRef(item.tag), item.ids]));
  return [...new Set([...loaded.map(normalizeRef), ...known.keys()])].filter((ref) =>
    images.some((image) => {
      if (!isLoaded(image, [ref])) return false;
      const ids = known.get(ref);
      return !ids?.length || ids.includes(image.id.replace(/^sha256:/, ""));
    }),
  );
}

/** The imported rows first (in list order), then the rest: a new import is not lost among older-built images. */
export function pinImported(images: DockerImage[], loaded: string[]): DockerImage[] {
  if (loaded.length === 0) return images;
  const mine = importedImages(images, loaded);
  const ids = new Set(mine.map(imageKey));
  return [...mine, ...images.filter((i) => !ids.has(imageKey(i)))];
}
