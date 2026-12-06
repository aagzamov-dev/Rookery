import { beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ open: vi.fn(), openSudo: vi.fn(), sudoState: vi.fn(), confirm: vi.fn() }));
vi.mock("../../ipc/api", () => ({
  api: { editorOpen: ipc.open, editorOpenSudo: ipc.openSudo, sudoState: ipc.sudoState },
  asCoreError: (error: Error) => error,
}));
vi.mock("../../stores/dialogs", () => ({ askConfirm: ipc.confirm }));

import { COMPUTER_ID } from "../local/target";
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
