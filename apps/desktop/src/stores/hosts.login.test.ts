import { afterEach, expect, it, vi } from "vitest";
import { emptyHost, emptyIdentity, useHosts } from "./hosts";
import { hasPendingNativeWork } from "../ipc/api";
import { useFinalShutdown } from "../app/finalShutdown";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const source = { ...emptyIdentity(), id: "shared", username: "ops", updated_at: 17, has_password: true };
const draft = { ...emptyHost(), name: "Lab", identity_id: source.id };

afterEach(() => {
  invoke.mockReset();
  useHosts.setState(useHosts.getInitialState());
  useFinalShutdown.setState({ active: false });
});

it("copies by reference and publishes the saved host and login together", async () => {
  const target = { ...emptyIdentity(), name: "Lab login" };
  const saved = { ...draft, id: "host", identity_id: "copy" };
  const login = { ...source, name: target.name, id: "copy" };
  useHosts.setState({ identities: [source] });
  invoke.mockResolvedValueOnce([saved, login]);
  const changed = vi.fn();
  const unsubscribe = useHosts.subscribe(changed);
  const request = useHosts.getState().saveHostLogin(draft, source, target, {}, true);
  expect(hasPendingNativeWork()).toBe(true);
  await expect(request).resolves.toEqual(saved);
  unsubscribe();
  expect(hasPendingNativeWork()).toBe(false);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("host_login_save", {
    host: draft, identity: target, sourceId: "shared", sourceVersion: 17, copy: true,
    allowShared: false, privateLogin: false, password: null, key: null, passphrase: null, sudo: null,
  });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(useHosts.getState().identities).toEqual([source, login]);
  expect(useHosts.getState().hosts).toEqual([saved]);
});

it("keeps the previous host and credentials when a shared update is refused", async () => {
  useHosts.setState({ hosts: [draft], identities: [source] });
  invoke.mockRejectedValueOnce(new Error("Login changed"));
  await expect(useHosts.getState().saveHostLogin(draft, source, source, { sudo: "fixture" }, false, true)).rejects.toThrow("Login changed");
  expect(invoke).toHaveBeenCalledWith("host_login_save", expect.objectContaining({ allowShared: true, copy: false, sudo: "fixture" }));
  expect(useHosts.getState().hosts).toEqual([draft]);
  expect(useHosts.getState().identities).toEqual([source]);
  expect(hasPendingNativeWork()).toBe(false);
});

it("blocks new login writes during final shutdown", async () => {
  useFinalShutdown.setState({ active: true });
  await expect(useHosts.getState().saveHostLogin(draft, null, emptyIdentity(), {}, false)).rejects.toThrow("shutting down");
  expect(invoke).not.toHaveBeenCalled();
});

it("duplicates private logins inside the vault without linking two servers to one private ID", async () => {
  const login = { ...source, id: "private-original" };
  const host = { ...draft, id: "original", identity_id: login.id };
  useHosts.setState({ hosts: [host], identities: [login] });
  const saved = { ...host, id: "new", identity_id: "private-new" };
  invoke.mockResolvedValueOnce([saved, { ...login, id: saved.identity_id }]);
  await expect(useHosts.getState().duplicateHost(host)).resolves.toEqual(saved);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("host_login_save", expect.objectContaining({
    sourceId: login.id, sourceVersion: login.updated_at, copy: true, privateLogin: true,
    host: expect.objectContaining({ id: "", name: "Lab (copy)" }),
  }));
  expect(useHosts.getState().hosts).toEqual([host, saved]);
});

it("keeps reusable logins linked when duplicating a server", async () => {
  const saved = { ...draft, id: "new" };
  invoke.mockResolvedValueOnce(saved);
  await expect(useHosts.getState().duplicateHost(draft)).resolves.toEqual(saved);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("host_save", {
    host: { ...draft, name: "Lab (copy)" },
  });
});

it("forwards the requirement to inherit a group login when saving a new server", async () => {
  const host = { ...draft, group_id: "group", identity_id: null };
  const saved = { ...host, id: "new" };
  invoke.mockResolvedValueOnce(saved);
  await expect(useHosts.getState().saveHost(host, true)).resolves.toEqual(saved);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("host_save", { host, requireGroupLogin: true });
});
