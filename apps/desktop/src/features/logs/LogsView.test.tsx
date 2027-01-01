// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { useLogs } from "../../stores/logs";
import { LogsView } from "./LogsView";

it("returns focus to the file picker when closing expanded logs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const settings = vi.spyOn(api, "settingGet").mockResolvedValue(null);
  const hostId = "logs-close-focus";
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  useLogs.getState().setFileTarget(hostId, "/var/log/syslog");
  try {
    await act(async () => root.render(<LogsView hostId={hostId} visible />));
    const expand = element.querySelector<HTMLButtonElement>('[aria-label="Expand logs"]')!;
    await act(async () => expand.click());
    expect(element.querySelector('[aria-label="Log file path"]')).toBeNull();

    const close = element.querySelector<HTMLButtonElement>('[aria-label="Close logs"]')!;
    await act(async () => { close.focus(); close.click(); });
    const pathInput = element.querySelector('[aria-label="Log file path"]');
    expect(pathInput).not.toBeNull();
    expect(document.activeElement).toBe(pathInput);
    expect(useLogs.getState().fileTarget[hostId]).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useLogs.getState().setFileTarget(hostId, null);
    element.remove();
    settings.mockRestore();
    vi.unstubAllGlobals();
  }
});
