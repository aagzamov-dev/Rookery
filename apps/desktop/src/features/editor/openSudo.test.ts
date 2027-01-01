import { beforeEach, expect, it, vi } from "vitest";
import type { EditorFile } from "../../ipc/bindings/EditorFile";

const ipc = vi.hoisted(() => ({ open: vi.fn(), openSudo: vi.fn(), sudoState: vi.fn(), confirm: vi.fn() }));
vi.mock("../../ipc/api", () => ({
  api: { editorOpen: ipc.open, editorOpenSudo: ipc.openSudo, sudoState: ipc.sudoState },
  asCoreError: (error: Error) => error,
}));
vi.mock("../../stores/dialogs", () => ({ askConfirm: ipc.confirm }));

import { COMPUTER_ID } from "../local/target";
import { useEditor } from "../../stores/editor";
import { useRecent } from "../../stores/recent";
import { openFileOrSudo } from "./actions";

const denied = new Error("Permission denied");
const sudoDenied = new Error("sudo refused the saved password");
const path = "/etc/private.conf";

beforeEach(() => {
  ipc.open.mockReset().mockRejectedValue(denied);
  ipc.openSudo.mockReset().mockRejectedValue(sudoDenied);
  ipc.sudoState.mockReset().mockResolvedValue({ enabled: true, has_password: true, error: null });
  ipc.confirm.mockReset().mockResolvedValue(false);
});

it("tries the saved sudo credential on a protected server file without confirmation", async () => {
  await expect(openFileOrSudo("server", path)).rejects.toBe(sudoDenied);
  expect(ipc.openSudo).toHaveBeenCalledExactlyOnceWith("server", path);
  expect(ipc.confirm).not.toHaveBeenCalled();
});

it("asks before elevating when automatic sudo is off", async () => {
  ipc.sudoState.mockResolvedValue({ enabled: false, has_password: true, error: null });
  await expect(openFileOrSudo("server", path)).resolves.toBeNull();
  expect(ipc.confirm).toHaveBeenCalledOnce();
  expect(ipc.openSudo).not.toHaveBeenCalled();
});

it("keeps protected local files outside the sudo workflow", async () => {
  await expect(openFileOrSudo(COMPUTER_ID, path)).rejects.toBe(denied);
  expect(ipc.sudoState).not.toHaveBeenCalled();
  expect(ipc.openSudo).not.toHaveBeenCalled();
});

it("does not retry an automatic sudo credential the server has refused", async () => {
  ipc.sudoState.mockResolvedValue({ enabled: true, has_password: true, error: sudoDenied.message });
  await expect(openFileOrSudo("server", path)).rejects.toThrow(sudoDenied.message);
  expect(ipc.openSudo).not.toHaveBeenCalled();
  expect(ipc.confirm).not.toHaveBeenCalled();
});

it("does not open or record a file when its read finishes after leaving search", async () => {
  const hostId = "closed-server";
  let finish!: (file: EditorFile) => void;
  ipc.open.mockReturnValueOnce(new Promise<EditorFile>((resolve) => { finish = resolve; }));
  let current = true;
  const opening = openFileOrSudo(hostId, path, false, () => current);

  current = false;
  finish({ path, real_path: path, content: "old result", version: { size: 10, mtime: 0, sha256: "test" }, eol: "lf", mixed_eol: false, bom: false, read_only: false, read_only_reason: null, owned: true, mode: "644", sudo: false });
  await expect(opening).resolves.toBeNull();
  expect(useRecent.getState().files[hostId]).toBeUndefined();
  expect(useEditor.getState().byHost[hostId]).toBeUndefined();
});

it("does not prompt or retry once the protected search result is stale", async () => {
  let finish!: (state: { enabled: boolean; has_password: boolean; error: null }) => void;
  ipc.sudoState.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  let current = true;
  const opening = openFileOrSudo("server", path, false, () => current);
  await vi.waitFor(() => expect(ipc.sudoState).toHaveBeenCalledOnce());

  current = false;
  finish({ enabled: false, has_password: true, error: null });
  await expect(opening).resolves.toBeNull();
  expect(ipc.confirm).not.toHaveBeenCalled();
  expect(ipc.openSudo).not.toHaveBeenCalled();
});
