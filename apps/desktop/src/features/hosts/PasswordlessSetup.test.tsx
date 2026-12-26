// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { emptyHost, emptyIdentity, useHosts } from "../../stores/hosts";
import { PasswordlessSetup } from "./PasswordlessSetup";

it("defaults to a system key, requires production confirmation and only switches after success", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const host = { ...emptyHost(), id: "web", env_label: "prod" as const };
  const identity = { ...emptyIdentity(), id: "shared", username: "alice", has_password: true };
  const done = vi.fn();
  const load = vi.spyOn(useHosts.getState(), "load").mockRejectedValueOnce(new Error("Reload failed")).mockResolvedValue();
  vi.spyOn(api, "systemKeys").mockResolvedValue(["id_ed25519", "other"]);
  const setup = vi.spyOn(api, "setupPasswordless").mockRejectedValueOnce(new Error("Access denied")).mockResolvedValue("new");
  try {
    await act(async () => root.render(<PasswordlessSetup host={host} identity={identity} onClose={vi.fn()} onDone={done} />));
    const submit = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Set up and verify")!;
    expect(submit.disabled).toBe(true);
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => submit.click());
    expect(setup).toHaveBeenCalledWith(host, identity, "id_ed25519", "", "", true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Access denied");
    expect(done).not.toHaveBeenCalled();
    await act(async () => submit.click());
    expect(load).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    expect(submit.textContent).toBe("Reload saved login");
    await act(async () => submit.click());
    expect(setup).toHaveBeenCalledTimes(2);
    expect(done).toHaveBeenCalledWith("new");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
