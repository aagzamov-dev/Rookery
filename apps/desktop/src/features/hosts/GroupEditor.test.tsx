// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { emptyGroup, emptyIdentity, useHosts } from "../../stores/hosts";
import { GroupEditor } from "./GroupEditor";

it("shows an inherited group default and saves an explicit assignment", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = { ...emptyGroup(), id: "parent", identity_id: "shared" };
  const child = { ...emptyGroup(), id: "child", parent_id: "parent", name: "Staging" };
  const previous = useHosts.getState();
  const saveGroup = vi.fn(async () => child);
  useHosts.setState({
    groups: [parent, child],
    identities: [
      { ...emptyIdentity(), id: "shared", name: "Shared login" },
      { ...emptyIdentity(), id: "override", name: "Override" },
      { ...emptyIdentity(), id: "private-login", name: "Server-only login" },
    ],
    saveGroup,
  });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<GroupEditor group={child} onClose={vi.fn()} />));
    const field = Array.from(document.querySelectorAll("label"))
      .find((label) => label.firstChild?.textContent === "Default identity")!;
    const select = field.querySelector("select")!;
    expect(select.selectedOptions[0].textContent).toBe("Inherit Shared login");
    expect(select.querySelector('option[value="private-login"]')).toBeNull();

    await act(async () => {
      select.value = "override";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const save = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Save")!;
    await act(async () => save.click());
    expect(saveGroup).toHaveBeenCalledWith({ ...child, identity_id: "override" });
  } finally {
    await act(async () => root.unmount());
    useHosts.setState(previous);
    vi.unstubAllGlobals();
  }
});

it("requires replacing an imported server-only group default before saving", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const group = { ...emptyGroup(), id: "legacy", name: "Legacy", identity_id: "private-login" };
  const previous = useHosts.getState();
  const saveGroup = vi.fn(async () => group);
  useHosts.setState({
    groups: [group],
    identities: [{ ...emptyIdentity(), id: "private-login", name: "Server-only name" }],
    saveGroup,
  });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<GroupEditor group={group} onClose={vi.fn()} />));
    const field = Array.from(document.querySelectorAll("label"))
      .find((label) => label.firstChild?.textContent === "Default identity")!;
    const select = field.querySelector("select")!;
    const save = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Save")!;
    expect(save.disabled).toBe(true);
    expect(select.selectedOptions[0].disabled).toBe(true);
    expect(select.textContent).not.toContain("Server-only name");

    await act(async () => {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(saveGroup).toHaveBeenCalledWith({ ...group, identity_id: null });
  } finally {
    await act(async () => root.unmount());
    useHosts.setState(previous);
    vi.unstubAllGlobals();
  }
});
