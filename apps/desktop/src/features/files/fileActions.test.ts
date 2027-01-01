import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { api } from "../../ipc/api";
import type { FileEntry } from "../../ipc/bindings/FileEntry";
import * as dialogs from "../../stores/dialogs";
import { useFiles } from "../../stores/files";
import { emptyHost, useHosts } from "../../stores/hosts";
import { COMPUTER_ID } from "../local/target";
import { archiveEntry, useArchiveJobs, archiveKind, copyName, deleteEntry, deleteMany, extractName, nameError, renameEntry, within } from "./fileActions";

describe("destructive file actions", () => {
  const folder: FileEntry = { path: "/srv/demo", name: "demo", kind: "dir", size: 0, mtime: 0, mode: null };
  const file: FileEntry = { ...folder, path: "/srv/demo.txt", name: "demo.txt", kind: "file" };
  const ctx = { hostId: "server", note: vi.fn() };

  afterEach(() => {
    vi.restoreAllMocks();
    useHosts.setState({ hosts: [] });
    useFiles.setState({ edits: {} });
    ctx.note.mockClear();
  });

  it("reviews the exact production server and every path before batch deletion", async () => {
    useHosts.setState({ hosts: [{ ...emptyHost(), id: ctx.hostId, name: "Web", address: "web.prod.test", port: 2222, env_label: "prod" }] });
    const remove = vi.spyOn(api, "sftpDelete").mockResolvedValue(undefined);
    const confirm = vi.spyOn(dialogs, "askConfirm").mockResolvedValue(false);
    await expect(deleteMany(ctx, [file, folder])).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      body: expect.stringMatching(/Web \(web\.prod\.test:2222\).*PRODUCTION/),
      preview: "/srv/demo.txt\n/srv/demo/",
      typeToConfirm: "2 items",
      danger: true,
    }));
    expect(remove).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    await expect(deleteMany(ctx, [file, folder])).resolves.toBe(true);
    expect(remove.mock.calls).toEqual([
      [ctx.hostId, file.path, false, false, true],
      [ctx.hostId, folder.path, true, true, true],
    ]);
  });

  it("labels computer deletion and keeps recursive deletion behind confirmation", async () => {
    const remove = vi.spyOn(api, "sftpDelete").mockResolvedValue(undefined);
    const confirm = vi.spyOn(dialogs, "askConfirm").mockResolvedValue(false);
    await expect(deleteEntry({ ...ctx, hostId: COMPUTER_ID }, folder)).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      body: expect.stringContaining("this computer"),
      preview: folder.path,
      danger: true,
    }));
    expect(remove).not.toHaveBeenCalled();
  });

  it("preserves pending local changes when a folder deletion is being reviewed", async () => {
    const remove = vi.spyOn(api, "sftpDelete").mockResolvedValue(undefined);
    const edit = { hostId: ctx.hostId, remote: "/srv/demo/config.txt", local: "/cache/config.txt", state: "pending" as const, at: 1, message: null };
    vi.spyOn(dialogs, "askConfirm").mockImplementationOnce(async () => {
      useFiles.getState().setEdit(edit);
      return true;
    });
    await expect(deleteEntry(ctx, folder)).resolves.toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(Object.values(useFiles.getState().edits)).toEqual([edit]);
    expect(ctx.note).toHaveBeenCalledWith(expect.stringContaining(edit.remote));
  });

  it("blocks renaming the remote path of a conflicted local draft", async () => {
    useFiles.getState().setEdit({ hostId: ctx.hostId, remote: file.path, local: "/cache/demo.txt", state: "conflict", at: 1, message: null });
    const rename = vi.spyOn(api, "sftpRename").mockResolvedValue(undefined);
    const prompt = vi.spyOn(dialogs, "askText").mockResolvedValue("renamed.txt");
    await expect(renameEntry(ctx, file)).resolves.toBeNull();
    expect(prompt).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
  });
});

describe("file names", () => {
  it("accepts names without an extension and dot files", () => {
    for (const name of ["Dockerfile", "Makefile", ".env", "a.b.c", "with space", "файл"]) expect(nameError(name)).toBeNull();
  });
  it("rejects separators, dot names and edge spaces", () => {
    for (const name of ["", ".", "..", "a/b", "a\\b", "a\0b", " lead", "trail "]) expect(nameError(name)).not.toBeNull();
  });
  it("names copies before the extension", () => {
    expect(copyName("report.txt")).toBe("report copy.txt");
    expect(copyName("Dockerfile")).toBe("Dockerfile copy");
    expect(copyName(".env")).toBe(".env copy");
  });
});

describe("archives", () => {
  it("keeps uncertain remote cancellations visible but hides declined confirmations", async () => {
    const prompt = vi.spyOn(dialogs, "askText").mockResolvedValue("demo");
    const message = "Cancelled. Remote outcome is unknown. Check the server before retrying.";
    const archive = vi.spyOn(api, "sftpArchive").mockRejectedValueOnce("Change cancelled.").mockRejectedValueOnce(message);
    const extract = () => archiveEntry({ hostId: "server", note: vi.fn() },
      { path: "/demo.zip", name: "demo.zip", kind: "file", size: 100, mtime: 0, mode: null }, "unzip");
    try {
      await extract();
      expect(useArchiveJobs.getState().jobs).toHaveLength(0);
      await extract();
      expect(useArchiveJobs.getState().jobs).toMatchObject([{ error: message, label: "Extract demo.zip" }]);
    } finally {
      useArchiveJobs.setState({ jobs: [] });
      prompt.mockRestore();
      archive.mockRestore();
    }
  });

  it("detects zip and tar.gz", () => {
    expect(archiveKind("a.ZIP")).toBe("zip");
    expect(archiveKind("a.tar.gz")).toBe("targz");
    expect(archiveKind("a.tgz")).toBe("targz");
    expect(archiveKind("a.gz")).toBeNull();
  });
  it("extracts into a folder named after the archive", () => {
    expect(extractName("site.zip")).toBe("site");
    expect(extractName("backup.tar.gz")).toBe("backup");
    expect(extractName(".zip")).toBe("extracted");
  });
});

it("within matches the path itself and children only", () => {
  expect(within("/srv/app", "/srv/app")).toBe(true);
  expect(within("/srv/app/x", "/srv/app")).toBe(true);
  expect(within("/srv/app2", "/srv/app")).toBe(false);
});

it("views inside a renamed folder follow it; inside a deleted one they go up", async () => {
  const { relocate } = await import("./fileActions");
  expect(relocate("/srv/app/src", { from: "/srv/app", to: "/srv/web" })).toBe("/srv/web/src");
  expect(relocate("/srv/app", { from: "/srv/app", to: null })).toBe("/srv");
  expect(relocate("/srv/app2", { from: "/srv/app", to: null })).toBeNull();
});
