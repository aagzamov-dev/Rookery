// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { useDialogs } from "../../stores/dialogs";
import { emptyGroup, emptyHost, emptyIdentity, useHosts } from "../../stores/hosts";
import { PageTab } from "./Pages";

it("shows inherited and direct host counts and filters saved identities by authentication method", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "knownHostsList").mockResolvedValue([]);
  const previous = useHosts.getState();
  useHosts.setState({
    groups: [
      { ...emptyGroup(), id: "parent", identity_id: "work" },
      { ...emptyGroup(), id: "child", parent_id: "parent" },
      { ...emptyGroup(), id: "old", identity_id: "private-group" },
    ],
    hosts: [
      { ...emptyHost(), id: "direct", identity_id: "work" },
      { ...emptyHost("child"), id: "inherited" },
      { ...emptyHost("child"), id: "override", identity_id: "other" },
      { ...emptyHost(), id: "server", identity_id: "private-current" },
    ],
    identities: [
      { ...emptyIdentity(), id: "work", name: "Work login", username: "alice", auth: "key_file" },
      { ...emptyIdentity(), id: "other", name: "Other login", username: "bob", auth: "agent" },
      { ...emptyIdentity(), id: "private-current", name: "Current server login" },
      { ...emptyIdentity(), id: "private-group", name: "Legacy group login" },
      { ...emptyIdentity(), id: "private-orphan", name: "Unused server login" },
    ],
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PageTab page="hosts" active onEditHost={vi.fn()} />));
    const identities = Array.from(container.querySelectorAll("section"))
      .find((section) => section.querySelector("h2")?.textContent === "Identities")!;
    expect(identities.textContent).toContain("2 hosts");
    expect(identities.textContent).toContain("1 host");
    expect(identities.textContent).not.toContain("Current server login");
    expect(identities.textContent).not.toContain("Legacy group login");
    expect(identities.textContent).not.toContain("Unused server login");
    const unused = container.querySelector("details")!;
    expect(unused.open).toBe(false);
    expect(unused.textContent).toContain("Unused server login");
    expect(unused.textContent).not.toContain("Current server login");
    expect(unused.textContent).not.toContain("Legacy group login");

    const search = identities.querySelector<HTMLInputElement>('[aria-label="Search identities"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "agent");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(identities.textContent).toContain("Other login");
    expect(identities.textContent).not.toContain("Work login");
  } finally {
    await act(async () => root.unmount());
    useHosts.setState(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("deletes an unused server login only after confirmation and a fresh usage check", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "knownHostsList").mockResolvedValue([]);
  const remove = vi.spyOn(api, "identityDelete").mockResolvedValue(undefined);
  const previous = useHosts.getState();
  const previousDialogs = useDialogs.getState();
  const identity = { ...emptyIdentity(), id: "private-orphan", name: "Old login" };
  useHosts.setState({ groups: [], hosts: [], identities: [identity] });
  const container = document.createElement("div");
  const root = createRoot(container);
  const answer = (ok: boolean) => {
    const dialogs = useDialogs.getState();
    const request = dialogs.current;
    if (request?.kind !== "confirm") throw new Error("Expected delete confirmation");
    request.resolve(ok);
    dialogs.done();
  };
  const clickDelete = () => container.querySelector<HTMLButtonElement>("details button")!.click();

  try {
    await act(async () => root.render(<PageTab page="hosts" active onEditHost={vi.fn()} />));
    await act(async () => clickDelete());
    await act(async () => answer(false));
    expect(remove).not.toHaveBeenCalled();
    expect(useHosts.getState().identities).toEqual([identity]);

    await act(async () => clickDelete());
    await act(async () => useHosts.setState({ hosts: [
      { ...emptyHost(), id: "new-host", identity_id: identity.id },
    ] }));
    await act(async () => answer(true));
    expect(remove).not.toHaveBeenCalled();

    await act(async () => useHosts.setState({ hosts: [] }));
    await act(async () => clickDelete());
    await act(async () => answer(true));
    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(identity.id);
    expect(useHosts.getState().identities).toEqual([]);
    expect(container.querySelector("details")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useHosts.setState(previous);
    useDialogs.setState(previousDialogs);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
