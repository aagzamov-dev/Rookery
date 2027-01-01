// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { useDockerSudo } from "../../stores/docker";
import { emptyGroup, emptyHost, emptyIdentity, useHosts } from "../../stores/hosts";
import { SudoDialog } from "./DockerTools";

const previous = useHosts.getState();
const sudoState = { enabled: false, has_password: false, error: null };
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  vi.spyOn(api, "sudoState").mockResolvedValue(sudoState);
  vi.spyOn(api, "sudoSet").mockResolvedValue({ ...sudoState, enabled: true });
  vi.spyOn(api, "identitiesList").mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useHosts.setState(previous);
  useDockerSudo.getState().clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openWithPassword(scope: "saved" | "inherited" | "private") {
  const identity = { ...emptyIdentity(), id: scope === "private" ? "private-deploy" : "deploy" };
  const parent = { ...emptyGroup(), id: "parent", identity_id: identity.id };
  const child = { ...emptyGroup(), id: "child", parent_id: parent.id };
  const host = { ...emptyHost(child.id), id: "web", identity_id: scope === "inherited" ? null : identity.id };
  useHosts.setState({ hosts: [host], groups: scope === "inherited" ? [parent, child] : [], identities: [identity] });
  await act(async () => root.render(<SudoDialog hostId={host.id} onClose={vi.fn()} />));
  const input = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "password");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const savePassword = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const submit = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Use sudo")!;
  return { savePassword, submit };
}

it.each(["saved", "inherited"] as const)("keeps a %s login's sudo password session-only by default", async (scope) => {
  const { savePassword, submit } = await openWithPassword(scope);
  expect(savePassword.checked).toBe(false);
  expect(document.body.textContent).toContain("other servers using this login");
  await act(async () => submit.click());
  expect(api.sudoSet).toHaveBeenCalledWith("web", true, "password", undefined);
});

it("saves an inherited login's sudo password after explicit opt-in", async () => {
  const { savePassword, submit } = await openWithPassword("inherited");
  await act(async () => savePassword.click());
  await act(async () => submit.click());
  expect(api.sudoSet).toHaveBeenCalledWith("web", true, "password", "deploy");
});

it("keeps the save default for a login private to this server", async () => {
  const { savePassword, submit } = await openWithPassword("private");
  expect(savePassword.checked).toBe(true);
  await act(async () => submit.click());
  expect(api.sudoSet).toHaveBeenCalledWith("web", true, "password", "private-deploy");
});
