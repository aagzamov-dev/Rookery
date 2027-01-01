// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorFile } from "../../ipc/bindings/EditorFile";
import type { SaveOutcome } from "../../ipc/bindings/SaveOutcome";

const ipc = vi.hoisted(() => ({ open: vi.fn(), stat: vi.fn(), save: vi.fn(), choose: vi.fn(), confirm: vi.fn(), format: vi.fn() }));
vi.mock("../../ipc/api", () => ({
  api: { editorOpen: ipc.open, editorStat: ipc.stat, editorSave: ipc.save, settingGet: async () => null, settingSet: async () => {} },
  asCoreError: (cause: Error) => cause,
}));
vi.mock("../../stores/dialogs", () => ({ askChoice: ipc.choose, askConfirm: ipc.confirm, askText: vi.fn() }));
vi.mock("./FileTree", () => ({ FileTree: () => null }));
vi.mock("./languages", () => ({ supportFor: async () => [] }));
vi.mock(import("./format"), async (original) => ({ ...await original(), formatText: ipc.format }));

import { dirtyDocs, useEditor } from "../../stores/editor";
import { emptyHost, useHosts } from "../../stores/hosts";
import { useVault } from "../../stores/vault";
import { checkServer, close, forgetHost, hooks, noteChange, openFile, queueLineReveal, reload, replaceText, saveRaw, stateOf, textOf } from "./actions";
import { EditorWorkspace } from "./EditorWorkspace";

const hostId = "host";
const original: EditorFile = {
  path: "/draft.txt", real_path: "/draft.txt", content: "original",
  version: { size: 8, mtime: 1, sha256: "original" }, eol: "lf", bom: false, mixed_eol: false,
  read_only: false, read_only_reason: null, owned: true, mode: "644", sudo: false,
};
const remote: EditorFile = {
  ...original, content: "remote update",
  version: { size: 13, mtime: 2, sha256: "remote" },
};
const saved: SaveOutcome = { kind: "saved", version: { size: 5, mtime: 3, sha256: "draft" }, method: "atomic" };
const conflict: SaveOutcome = { kind: "conflict", theirs: "draft", theirs_version: remote.version, deleted: false };

function pending<T>() {
  let finish!: (value: T) => void;
  const result = new Promise<T>((resolve) => { finish = resolve; });
  return { result, finish };
}

function edit(key: string, text: string) {
  replaceText(key, text);
  noteChange(key);
}

async function withWorkspace(test: (element: HTMLElement, showEditor: () => Promise<void>) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<EditorWorkspace hostId={hostId} visible={false} />));
    await test(element, async () => { await act(async () => root.render(<EditorWorkspace hostId={hostId} visible />)); });
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
}

function dialogButton(element: HTMLElement, label: string): HTMLButtonElement {
  const buttons = [...element.querySelectorAll<HTMLButtonElement>("[role=dialog] button")];
  return buttons.find((button) => button.textContent?.trim() === label)!;
}

beforeEach(() => {
  ipc.open.mockReset().mockResolvedValue(original);
  ipc.stat.mockReset().mockResolvedValue({ exists: true, ...original.version });
  ipc.save.mockReset().mockResolvedValue(saved);
  ipc.choose.mockReset().mockResolvedValue("save");
  ipc.confirm.mockReset().mockResolvedValue(false);
  ipc.format.mockReset();
  useHosts.setState({ hosts: [] });
});
afterEach(() => {
  for (const { key } of useEditor.getState().byHost[hostId]?.docs ?? []) close(key);
  forgetHost(hostId);
});

it.each([
  { name: "conflict", outcome: conflict },
  { name: "deleted file", outcome: { ...conflict, deleted: true } },
  { name: "sudo", outcome: { kind: "needs_sudo", message: "access denied" } },
] satisfies { name: string; outcome: SaveOutcome }[])("does not ask about a delayed $name after the draft changes", async ({ outcome }) => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  const write = pending<SaveOutcome>();
  ipc.save.mockReturnValueOnce(write.result);
  await withWorkspace(async (element) => {
    await act(async () => hooks.get(hostId)!.save(key));
    expect(ipc.save).toHaveBeenCalledOnce();
    await act(async () => edit(key, "later changes"));
    await act(async () => write.finish(outcome));
    expect(element.querySelector("[role=dialog]")).toBeNull();
    expect(ipc.choose).not.toHaveBeenCalled();
    expect(ipc.confirm).not.toHaveBeenCalled();
    expect(textOf(key)).toBe("later changes");
  });
});

it("keeps newer edits when an open merge is accepted", async () => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  ipc.save.mockResolvedValueOnce(conflict);
  await withWorkspace(async (element) => {
    await act(async () => hooks.get(hostId)!.save(key));
    const button = dialogButton(element, "Save merged");
    expect(button.disabled).toBe(false);
    await act(async () => edit(key, "later changes"));
    await act(async () => button.click());
    expect(textOf(key)).toBe("later changes");
    expect(ipc.save).toHaveBeenCalledOnce();
  });
});

it.each(["Overwrite with mine…", "Use the stored version"])("drops a stale merge confirmation for %s after reopen", async (label) => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  ipc.save.mockResolvedValueOnce(conflict);
  const confirm = pending<boolean>();
  ipc.confirm.mockReturnValueOnce(confirm.result);
  await withWorkspace(async (element) => {
    await act(async () => hooks.get(hostId)!.save(key));
    await act(async () => dialogButton(element, label).click());
    expect(ipc.confirm).toHaveBeenCalledOnce();
    await act(async () => {
      close(key);
      await openFile(hostId, original.path);
      edit(key, "new file instance");
    });
    await act(async () => confirm.finish(true));
    expect(ipc.save).toHaveBeenCalledOnce();
    expect(ipc.open).toHaveBeenCalledTimes(2);
    expect(textOf(key)).toBe("new file instance");
  });
});

it.each(["Overwrite with mine…", "Use the stored version"])("does not ask to %s for an outdated merge", async (label) => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  ipc.save.mockResolvedValueOnce(conflict);
  await withWorkspace(async (element) => {
    await act(async () => hooks.get(hostId)!.save(key));
    await act(async () => edit(key, "later changes"));
    await act(async () => dialogButton(element, label).click());
    expect(ipc.confirm).not.toHaveBeenCalled();
    expect(textOf(key)).toBe("later changes");
  });
});

it.each(["deleted", "sudo"] as const)("does not retry a %s save after typing during confirmation", async (mode) => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  const choosing = pending<string>();
  const confirming = pending<boolean>();
  if (mode === "deleted") {
    ipc.save.mockResolvedValueOnce({ ...conflict, deleted: true });
    ipc.choose.mockReturnValueOnce(choosing.result);
  } else {
    ipc.save.mockResolvedValueOnce({ kind: "needs_sudo", message: "access denied" });
    ipc.confirm.mockReturnValueOnce(confirming.result);
  }
  await withWorkspace(async () => {
    await act(async () => hooks.get(hostId)!.save(key));
    expect(mode === "deleted" ? ipc.choose : ipc.confirm).toHaveBeenCalledOnce();
    await act(async () => edit(key, "later changes"));
    await act(async () => {
      if (mode === "deleted") choosing.finish("create");
      else confirming.finish(true);
    });
    expect(ipc.save).toHaveBeenCalledOnce();
  });
});

it.each([false, true])("retries against the destination reviewed in confirmation (deleted: %s)", async (deleted) => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  const theirsVersion = deleted ? { size: 0, mtime: 0, sha256: "" } : remote.version;
  ipc.save.mockResolvedValueOnce({ ...conflict, deleted, theirs_version: theirsVersion });
  ipc.choose.mockResolvedValueOnce("create");
  ipc.confirm.mockResolvedValueOnce(true);
  await withWorkspace(async (element) => {
    await act(async () => hooks.get(hostId)!.save(key));
    if (!deleted) await act(async () => dialogButton(element, "Overwrite with mine…").click());
    expect(ipc.save).toHaveBeenNthCalledWith(2, hostId, original.path, "draft", "lf", false, theirsVersion, "overwrite", true);
  });
});

it("tracks formatting finished after switching away from the file as unsaved work", async () => {
  const json = { ...original, path: "/draft.json", real_path: "/draft.json", content: '{"value":1}' };
  ipc.open.mockResolvedValueOnce(json);
  const { key } = await openFile(hostId, json.path);
  const formatted = pending<string>();
  ipc.format.mockReturnValueOnce(formatted.result);
  await withWorkspace(async () => {
    await act(async () => hooks.get(hostId)!.format(key));
    await act(async () => { await openFile(hostId, original.path); });
    expect(dirtyDocs(hostId)).toHaveLength(0);
    await act(async () => formatted.finish('{"value": 1}\n'));
    expect(textOf(key)).toBe('{"value": 1}\n');
    expect(dirtyDocs(hostId).map((doc) => doc.key)).toEqual([key]);
  });
});

it.each([false, true])("saves only the reviewed production revision (edited during review: %s)", async (edited) => {
  useHosts.setState({ hosts: [{ ...emptyHost(), id: hostId, name: "Production", env_label: "prod" }] });
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  await withWorkspace(async (element) => {
    await act(async () => hooks.get(hostId)!.save(key));
    expect(ipc.save).not.toHaveBeenCalled();
    if (edited) await act(async () => edit(key, "unreviewed changes"));
    await act(async () => dialogButton(element, "Save to PROD").click());
    if (edited) {
      expect(ipc.save).not.toHaveBeenCalled();
      expect(textOf(key)).toBe("unreviewed changes");
    } else {
      expect(ipc.save).toHaveBeenCalledExactlyOnceWith(hostId, original.path, "draft", "lf", false, original.version, "normal", true);
    }
  });
});

it.each([false, true])("formats only the current draft (edited while formatting: %s)", async (edited) => {
  const json = { ...original, path: "/draft.json", real_path: "/draft.json" };
  ipc.open.mockResolvedValueOnce(json);
  const { key } = await openFile(hostId, json.path);
  const formatted = pending<string>();
  ipc.format.mockReturnValueOnce(formatted.result);
  edit(key, '{"value":1}');
  await withWorkspace(async () => {
    await act(async () => hooks.get(hostId)!.format(key));
    expect(ipc.format).toHaveBeenCalledExactlyOnceWith("json", '{"value":1}');
    if (edited) await act(async () => edit(key, '{"value":2}'));
    await act(async () => formatted.finish('{"value": 1}\n'));
    expect(textOf(key)).toBe(edited ? '{"value":2}' : '{"value": 1}\n');
  });
});

it("keeps edits made after a reload began", async () => {
  const { key } = await openFile(hostId, original.path);
  const read = pending<EditorFile>();
  ipc.open.mockReturnValueOnce(read.result);
  const reloading = reload(key);
  edit(key, "new draft");
  read.finish(remote);
  await reloading;
  expect(textOf(key)).toBe("new draft");
  expect(useEditor.getState().byHost[hostId].docs[0]).toMatchObject({ dirty: true, base: original.version });
});

it("automatically reloads a changed clean file using a single read", async () => {
  const { key } = await openFile(hostId, original.path);
  ipc.stat.mockResolvedValue({ exists: true, ...remote.version });
  ipc.open.mockResolvedValue(remote);
  await checkServer(hostId);
  expect(ipc.open).toHaveBeenCalledTimes(2); // Initial open plus one refresh.
  expect(textOf(key)).toBe(remote.content);
  expect(useEditor.getState().byHost[hostId].docs[0]).toMatchObject({ dirty: false, base: remote.version });
});

it("shows the remote change without replacing edits made during the automatic read", async () => {
  const { key } = await openFile(hostId, original.path);
  const read = pending<EditorFile>();
  ipc.stat.mockResolvedValue({ exists: true, ...remote.version });
  ipc.open.mockReturnValueOnce(read.result);
  const checking = checkServer(hostId);
  await Promise.resolve();
  expect(ipc.open).toHaveBeenCalledTimes(2);
  edit(key, "new draft");
  read.finish(remote);
  await checking;
  expect(textOf(key)).toBe("new draft");
  expect(useEditor.getState().byHost[hostId].docs[0]).toMatchObject({
    dirty: true, base: original.version, changed: { exists: true, mtime: remote.version.mtime },
  });
});

it("does not apply a delayed reload to a tab reopened at the same path", async () => {
  const { key } = await openFile(hostId, original.path);
  const read = pending<EditorFile>();
  ipc.open.mockReturnValueOnce(read.result);
  const reloading = reload(key);
  close(key);
  await openFile(hostId, original.path);
  read.finish(remote);
  await reloading;
  expect(textOf(key)).toBe(original.content);
});

it("does not apply a delayed save result to a tab reopened at the same path", async () => {
  const { key } = await openFile(hostId, original.path);
  const write = pending<SaveOutcome>();
  ipc.save.mockReturnValueOnce(write.result);
  edit(key, "draft");
  const saving = saveRaw(key, "draft", "normal");
  close(key);
  await openFile(hostId, original.path);
  write.finish(saved);
  await saving;
  expect(textOf(key)).toBe(original.content);
  expect(useEditor.getState().byHost[hostId].docs[0]).toMatchObject({ dirty: false, base: original.version });
});

it.each([false, true])("closes only when save includes the latest text (typed while saving: %s)", async (typeWhileSaving) => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  const write = pending<SaveOutcome>();
  ipc.save.mockReturnValueOnce(write.result);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<EditorWorkspace hostId={hostId} visible={false} />));
    const button = element.querySelector<HTMLButtonElement>('button[aria-label="Close draft.txt (unsaved changes)"]')!;
    await act(async () => button.click());
    expect(ipc.save).toHaveBeenCalledExactlyOnceWith(hostId, original.path, "draft", "lf", false, original.version, "normal", false);
    if (typeWhileSaving) await act(async () => edit(key, "later changes"));
    await act(async () => write.finish(saved));
    if (typeWhileSaving) {
      expect(textOf(key)).toBe("later changes");
      expect(useEditor.getState().byHost[hostId].docs[0]).toMatchObject({ dirty: true, baseText: "draft" });
    } else {
      expect(useEditor.getState().byHost[hostId].docs).toHaveLength(0);
    }
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it("shows the full file path and save state beside labeled editor actions", async () => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  const write = pending<SaveOutcome>();
  ipc.save.mockReturnValueOnce(write.result);
  await withWorkspace(async (element) => {
    const toolbar = element.querySelector('[role="group"][aria-label="File actions"]')!;
    const action = (label: string) => [...toolbar.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!;
    expect(toolbar.textContent).toContain(original.path);
    expect(toolbar.querySelector('[role="status"]')?.textContent).toBe("Unsaved changes");
    expect(action("Find / replace")).toBeDefined();
    expect(action("History")).toBeDefined();
    expect(element.querySelector('button[role="tab"][aria-selected="true"]')?.getAttribute("aria-label")).toBe("draft.txt, unsaved changes");
    await act(async () => action("Save").click());
    expect(toolbar.querySelector('[role="status"]')?.textContent).toBe("Saving…");
    await act(async () => write.finish(saved));
    expect(toolbar.querySelector('[role="status"]')?.textContent).toBe("Saved");
  });
});

it("shows each conflict and the available choices before enabling the merged save", async () => {
  const { key } = await openFile(hostId, original.path);
  edit(key, "draft");
  ipc.save.mockResolvedValueOnce({ ...conflict, theirs: remote.content });
  await withWorkspace(async (element) => {
    await act(async () => hooks.get(hostId)!.save(key));
    const group = element.querySelector('[role="group"][aria-label="Conflict 1"]')!;
    const keep = [...group.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Keep mine")!;
    expect(keep.getAttribute("aria-pressed")).toBe("false");
    expect(dialogButton(element, "Save merged").disabled).toBe(true);
    expect(dialogButton(element, "Next change")).toBeDefined();
    await act(async () => keep.click());
    expect(keep.getAttribute("aria-pressed")).toBe("true");
    expect(dialogButton(element, "Save merged").disabled).toBe(false);
    expect(ipc.save).toHaveBeenCalledOnce();
  });
});

it("reveals the queued search line in an already mounted tab once the editor is visible", async () => {
  ipc.open.mockResolvedValueOnce({ ...original, content: "first\nsecond\nthird" });
  const { key } = await openFile(hostId, original.path);
  await withWorkspace(async (_element, showEditor) => {
    expect(stateOf(key)?.selection.main.head).toBe(0);
    queueLineReveal(key, 3);
    expect(stateOf(key)?.selection.main.head).toBe(0);
    await showEditor();
    expect(stateOf(key)?.selection.main.head).toBe("first\nsecond\n".length);
  });
});

it("exposes editor View options as keyboard-accessible checked menu items", async () => {
  const { status } = useVault.getState();
  const { prefs } = useEditor.getState();
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: false, pin_disabled: false, pin_length: null, pin_attempts_left: null } });
  try {
    const path = "/app/.env";
    ipc.open.mockResolvedValueOnce({ ...original, path, real_path: path });
    await openFile(hostId, path);
    await withWorkspace(async (element, showEditor) => {
      await showEditor();
      const view = element.querySelector<HTMLButtonElement>('button[title="View"]')!;
      const items = () => [...document.querySelectorAll<HTMLButtonElement>('button[role="menuitemcheckbox"]')];
      await act(async () => view.click());
      expect(items().map((item) => item.textContent?.trim())).toEqual(["Word wrap", "Show spaces", "Hide values except on the active line"]);
      const [wrap, spaces] = items();
      expect(wrap.getAttribute("aria-checked")).toBe(String(prefs.wrap));
      expect(document.activeElement).toBe(wrap);
      await act(async () => wrap.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      expect(document.activeElement).toBe(spaces);
      await act(async () => spaces.click());
      await act(async () => view.click());
      expect(items()[1].getAttribute("aria-checked")).toBe(String(!prefs.whitespace));
    });
  } finally {
    useVault.setState({ status });
    useEditor.setState({ prefs });
  }
});
