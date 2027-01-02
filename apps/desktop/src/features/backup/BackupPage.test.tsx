// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import type { BackupStatus } from "../../ipc/bindings/BackupStatus";
import { useBackup } from "../../stores/backup";
import { BackupPage } from "./BackupPage";

it("keeps Drive connection, manual sync and auto sync separate from folder sync", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const status: BackupStatus = {
    config: { device_id: "a", device_name: "Office", folder: "/shared", auto: true },
    has_password: true, syncing: false, last_sync_at: null, last_error: null, last_summary: null,
    drive: { configured: true, connected: false, auto: false, syncing: false, last_sync_at: null, last_error: null, last_summary: null },
    conflicts: [], peers: [],
  };
  const connected = { ...status, drive: { ...status.drive, connected: true } };
  vi.spyOn(api, "backupStatus").mockResolvedValue(status);
  vi.spyOn(api, "driveConnect").mockResolvedValue(connected);
  vi.spyOn(api, "driveSync").mockResolvedValue(connected);
  vi.spyOn(api, "driveAuto").mockResolvedValue({ ...connected, drive: { ...connected.drive, auto: true } });
  vi.spyOn(api, "backupSyncNow").mockResolvedValue(status);
  vi.spyOn(api, "backupSetConfig").mockResolvedValue(status);
  const button = (text: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === text)!;
  try {
    await act(async () => root.render(<BackupPage />));
    await act(async () => button("Connect Google Drive").click());
    expect(api.driveConnect).toHaveBeenCalledOnce();
    expect(api.driveSync).not.toHaveBeenCalled();
    expect(api.driveAuto).not.toHaveBeenCalled();
    await act(async () => button("Sync now").click());
    expect(api.driveSync).toHaveBeenCalledOnce();
    const auto = Array.from(container.querySelectorAll("label")).find((l) => l.textContent?.includes("5 minutes"))!.querySelector("input")!;
    expect(auto.checked).toBe(false);
    await act(async () => auto.click());
    expect(api.driveAuto).toHaveBeenCalledWith(true);
    expect(api.backupSetConfig).not.toHaveBeenCalled();
    expect(api.backupSyncNow).not.toHaveBeenCalled();
    expect(useBackup.getState().status?.config).toEqual(status.config);
    await act(async () => button("Change…").click());
    expect(container.textContent).toContain("Changing it can stop Drive sync on every device");
  } finally {
    await act(async () => root.unmount());
    useBackup.setState({ status: null });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
