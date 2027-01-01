// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Host } from "../../ipc/bindings/Host";
import { emptyGroup, emptyHost, emptyIdentity, useHosts } from "../../stores/hosts";
import { HostsTable } from "./HostsTable";

it.each([
  { action: "Set login", value: "__inherit" },
  { action: "Move to group", value: "__none" },
])("checks every selected server before using $action", async ({ action, value }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useHosts.getState();
  const saveHost = vi.fn(async (host: Host) => host);
  const parent = { ...emptyGroup(), id: "parent", identity_id: "shared" };
  const child = { ...emptyGroup(), id: "child", parent_id: parent.id };
  const direct = { ...emptyHost(child.id), id: "direct", name: "Direct", identity_id: "private-login" };
  const blocked = { ...emptyHost(action === "Set login" ? null : child.id), id: "blocked", name: "Blocked",
    identity_id: action === "Set login" ? "private-other" : null };
  useHosts.setState({
    hosts: [direct, blocked],
    groups: [child, parent],
    identities: ["shared", "private-login", "private-other"].map((id) => ({ ...emptyIdentity(), id })),
    saveHost,
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostsTable onEditHost={vi.fn()} />));
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all shown"]')!.click());
    const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${action}"]`)!;
    const change = async () => {
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    await change();
    expect(saveHost).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Blocked needs a group with a default login");

    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select Blocked"]')!.click());
    await change();
    expect(saveHost).toHaveBeenCalledExactlyOnceWith(action === "Set login"
      ? { ...direct, identity_id: null }
      : { ...direct, group_id: null });
  } finally {
    await act(async () => root.unmount());
    useHosts.setState(previous);
    vi.unstubAllGlobals();
  }
});
