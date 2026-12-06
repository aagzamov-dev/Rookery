import { describe, expect, it } from "vitest";
import type { DockerImage } from "../../ipc/bindings/DockerImage";
import { archivePreviewRows, importedImages, matchedImportRefs, normalizeRef, pinImported, agoText, exportFileName, filterImages, formatBytes, imageName, inUse, isUnused, sortNewest, totalSize, uniqueRefs, archivePath, imageKey } from "./images";

const img = (over: Partial<DockerImage>): DockerImage => ({
  id: "a".repeat(64),
  repository: "nginx",
  tag: "latest",
  reference: "nginx:latest",
  size: 100,
  created_at: 1000,
  containers: [],
  ...over,
});

describe("image list helpers", () => {
  const old = img({ id: "1".repeat(64), reference: "app:1", repository: "app", tag: "1", created_at: 100, size: 10 });
  const fresh = img({ id: "2".repeat(64), reference: "app:2", repository: "app", tag: "2", created_at: 300, size: 20, containers: ["web-1"] });
  const dangling = img({ id: "3".repeat(64), repository: "<none>", tag: "<none>", reference: "333333333333", created_at: 200, size: 5 });

  it("sorts newest first without touching the input", () => {
    const input = [old, fresh, dangling];
    expect(sortNewest(input).map((i) => i.created_at)).toEqual([300, 200, 100]);
    expect(input[0]).toBe(old);
  });

  it("filters unused images, dangling ones included", () => {
    expect(filterImages([old, fresh, dangling], "", "unused").map((i) => i.reference)).toEqual(["app:1", "333333333333"]);
    expect(isUnused(fresh)).toBe(false);
    expect(filterImages([old, fresh, dangling], "APP", "used")).toEqual([fresh]);
    expect(filterImages([old, fresh, dangling], "APP:1", "used")).toEqual([]);
  });

  it("searches repository, tag and id", () => {
    const all = [old, fresh, dangling];
    expect(filterImages(all, "APP:2", "all")).toEqual([fresh]);
    expect(filterImages(all, "latest", "all")).toEqual([]);
    expect(filterImages(all, "sha256:3333", "all")).toEqual([dangling]);
    expect(filterImages(all, "  ", "all")).toHaveLength(3);
    expect(filterImages(all, "app", "unused")).toEqual([old]);
  });

  it("counts an image shown under several tags once in the total", () => {
    const tagged = [img({ reference: "a:1", size: 50 }), img({ reference: "a:2", size: 50 }), fresh];
    expect(totalSize(tagged)).toBe(70);
    expect(totalSize([])).toBe(0);
  });

  it("names untagged images and picks unique references", () => {
    expect(imageName(dangling)).toBe("untagged");
    expect(imageName(fresh)).toBe("app:2");
    expect(imageName(img({ repository: "repo", tag: "<none>" }))).toBe("repo");
    expect(uniqueRefs([old, old, fresh])).toEqual(["app:1", "app:2"]);
    expect(inUse([old, fresh])).toEqual([fresh]);
  });

  it("formats sizes and times", () => {
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(77_800_000)).toBe("77.8 MB");
    expect(formatBytes(1_500_000_000)).toBe("1.5 GB");
    expect(formatBytes(192_000_000)).toBe("192 MB");
    const now = Date.UTC(2026, 10, 20) ;
    expect(agoText(now / 1000 - 3 * 86400, now)).toBe("3 days ago");
    expect(agoText(now / 1000 - 86400, now)).toBe("1 day ago");
    expect(agoText(now / 1000 - 3 * 3600, now)).toBe("3 hours ago");
    expect(agoText(now / 1000 - 20, now)).toBe("just now");
    expect(agoText(now / 1000 - 400 * 86400, now)).toBe("1 year ago");
    expect(agoText(0, now)).toBe("unknown");
  });

  it("builds a safe default file name", () => {
    const d = new Date(2026, 10, 5);
    expect(exportFileName("prod web/1", false, d)).toBe("prod-web-1-images-20261105.tar");
    expect(exportFileName("", true, d)).toBe("server-images-20261105.tar.gz");
  });

  it("never invents a file name", () => {
    expect(archivePath("/x/a.tar", false)).toEqual({ path: "/x/a.tar", changed: false });
    expect(archivePath("/x/a.TAR", false)).toEqual({ path: "/x/a.TAR", changed: false });
    expect(archivePath("/x/a", false)).toHaveProperty("error");
    expect(archivePath("/x/a.tar.gz", false)).toHaveProperty("error");
    expect(archivePath("/x/a.tar.gz", true)).toEqual({ path: "/x/a.tar.gz", changed: false });
    expect(archivePath("/x/a.tgz", true)).toEqual({ path: "/x/a.tgz", changed: false });
    expect(archivePath("/x/a.gz", true)).toEqual({ path: "/x/a.tar.gz", changed: true });
    expect(archivePath("/x/a.GZ", true)).toEqual({ path: "/x/a.tar.gz", changed: true });
    expect(archivePath("/x/a.tar", true)).toHaveProperty("error");
    expect(archivePath("/x/a", true)).toHaveProperty("error");
  });

  it("keeps digest-only rows of different repositories apart", () => {
    const a = img({ repository: "reg/a", tag: "<none>", reference: "aaaaaaaaaaaa" });
    const b = img({ repository: "reg/b", tag: "<none>", reference: "aaaaaaaaaaaa" });
    expect(imageKey(a)).not.toBe(imageKey(b));
    expect(imageKey(a)).toBe(imageKey({ ...a }));
  });
});

describe("importing: names that would be taken over", () => {
  const web = img({ id: "1".repeat(64), repository: "myapp", tag: "latest", reference: "myapp:latest" });
  const api = img({ id: "2".repeat(64), repository: "registry.local:5000/team/api", tag: "v3", reference: "registry.local:5000/team/api:v3" });
  const dangling = img({ id: "3".repeat(64), repository: "<none>", tag: "<none>", reference: "333333333333" });
  const repoOnly = img({ id: "4".repeat(64), repository: "myapp", tag: "<none>", reference: "444444444444" });

  it("classifies new, unchanged, and replacement tags in archive order", () => {
    expect(archivePreviewRows(
      ["myapp:latest", "myapp:2", "registry.local:5000/team/api:v3"],
      [web, api, dangling, repoOnly],
      [{ tag: "myapp:latest", ids: [web.id] }],
    )).toEqual([
      { tag: "myapp:latest", status: "present" },
      { tag: "myapp:2", status: "new" },
      { tag: "registry.local:5000/team/api:v3", status: "replaces" },
    ]);
  });

  it("treats unproven IDs as replacements and normalizes duplicate names", () => {
    expect(normalizeRef("docker.io/library/myapp:latest")).toBe("myapp:latest");
    expect(archivePreviewRows(
      ["docker.io/library/myapp:latest", "myapp:latest"],
      [{ ...web, id: `sha256:${web.id}` }],
      [{ tag: "docker.io/library/myapp:latest", ids: [web.id] }],
    )).toEqual([{ tag: "myapp:latest", status: "present" }]);
    expect(archivePreviewRows(["myapp:latest"], [web], [{ tag: "other:1", ids: [web.id] }]))
      .toEqual([{ tag: "myapp:latest", status: "replaces" }]);
    expect(archivePreviewRows(["myapp:latest"], [web], [{ tag: "myapp:latest", ids: [api.id] }]))
      .toEqual([{ tag: "myapp:latest", status: "replaces" }]);
    expect(archivePreviewRows(["myapp:latest"], [repoOnly, dangling], []))
      .toEqual([{ tag: "myapp:latest", status: "new" }]);
    expect(archivePreviewRows([], [web, api], [])).toEqual([]);
  });

  it("requires the expected ID when checking a known tag after load", () => {
    const expected = [{ tag: "docker.io/library/myapp:latest", ids: [web.id] }];
    expect(matchedImportRefs([web], [], expected)).toEqual(["myapp:latest"]);
    expect(matchedImportRefs([{ ...web, id: api.id }], ["myapp:latest"], expected)).toEqual([]);
    expect(matchedImportRefs([dangling], [`sha256:${dangling.id}`], [])).toEqual([`sha256:${dangling.id}`]);
  });

  it("puts what docker load reported first", () => {
    const old = img({ id: "5".repeat(64), repository: "old", tag: "1", reference: "old:1", created_at: 9000 });
    const list = [old, web, api, dangling];
    expect(importedImages(list, ["myapp:latest", `sha256:${"3".repeat(12)}`]).map((i) => i.reference)).toEqual(["myapp:latest", "333333333333"]);
    expect(pinImported(list, ["registry.local:5000/team/api:v3"]).map((i) => i.reference)).toEqual(["registry.local:5000/team/api:v3", "old:1", "myapp:latest", "333333333333"]);
    expect(pinImported(list, [])).toBe(list);
    expect(pinImported(list, ["nothing:here"])).toEqual(list);
  });
});
