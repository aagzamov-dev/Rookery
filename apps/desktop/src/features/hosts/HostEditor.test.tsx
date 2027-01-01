// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import * as clipboard from "../../ipc/clipboard";
import { askConfirm, askText } from "../../stores/dialogs";
import { emptyGroup, emptyHost, emptyIdentity, useHosts } from "../../stores/hosts";
import { HostEditor } from "./HostEditor";

vi.mock("../../stores/dialogs", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../stores/dialogs")>(),
  askConfirm: vi.fn(),
  askText: vi.fn(),
}));

const saveHost = vi.fn();
const saveHostLogin = vi.fn();
const onClose = vi.fn();
const login = { ...emptyIdentity(), id: "ops", name: "Operations", username: "deploy", has_password: true };
const privateLogin = { ...login, id: "private-ops", name: "Local operations" };
const group = { ...emptyGroup(), id: "production", name: "Production", identity_id: login.id };
const server = { ...emptyHost(group.id), id: "web", name: "Web", address: "example.test" };
const previous = useHosts.getState();
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  useHosts.setState({ hosts: [server], groups: [group], identities: [login], saveHost, saveHostLogin });
  saveHost.mockImplementation(async (host) => host);
  saveHostLogin.mockImplementation(async (host) => host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useHosts.setState(previous, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function button(text: string) {
  const element = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((candidate) => candidate.textContent?.trim() === text);
  if (!element) throw new Error(`Missing button "${text}"`);
  return element;
}

async function click(text: string) {
  await act(async () => button(text).click());
}

function field(label: string) {
  return Array.from(document.querySelectorAll("label"))
    .find((candidate) => candidate.firstElementChild?.textContent === label || candidate.textContent === label);
}

function inputByLabel(label: string) {
  const matching = Array.from(document.querySelectorAll<HTMLLabelElement>("label"))
    .find((candidate) => candidate.textContent?.trim() === label);
  return field(label)?.control ?? matching?.control ??
    document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
}

async function check(label: string) {
  const input = inputByLabel(label);
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing checkbox "${label}"`);
  await act(async () => input.click());
}

async function fill(label: string, value: string) {
  const input = inputByLabel(label);
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input "${label}"`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("defaults a new server to its own login and names it automatically", async () => {
  const collision = { ...login, id: "duplicate", name: "deploy@Web" };
  useHosts.setState({ identities: [login, collision] });
  await act(async () => root.render(<HostEditor draft={{ groupId: group.id, quick: { user: "deploy", address: "Web", port: 22 } }} onClose={onClose} />));
  expect(button("This server").getAttribute("aria-selected")).toBe("true");
  await click("Save");
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ group_id: group.id, name: "Web" }),
    null,
    expect.objectContaining({ name: "deploy@Web (2)", username: "deploy" }),
    expect.anything(),
    false,
    false,
    true,
  );
});

it("requires a group default when a new server chooses From group", async () => {
  useHosts.setState({ groups: [{ ...group, identity_id: null }] });
  await act(async () => root.render(<HostEditor draft={{ groupId: group.id, quick: { user: "deploy", address: "Web", port: 22 } }} onClose={onClose} />));
  await click("From group");
  await click("Save");
  expect(saveHost).not.toHaveBeenCalled();
  expect(saveHostLogin).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("default login");
});

it("keeps a new server draft open if its cached group default has disappeared", async () => {
  saveHost.mockImplementationOnce(async (_host, requireGroupLogin) => {
    if (requireGroupLogin) throw new Error("Choose a group with a default login.");
  });
  await act(async () => root.render(<HostEditor draft={{ groupId: group.id, quick: { user: "deploy", address: "Web", port: 22 } }} onClose={onClose} />));
  await click("From group");
  await click("Save");
  expect(saveHost).toHaveBeenCalledWith(expect.objectContaining({ group_id: group.id, identity_id: null }), true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("default login");
  expect(onClose).not.toHaveBeenCalled();
});

it("requires a group default when replacing a configured login with From group", async () => {
  const direct = { ...server, identity_id: login.id };
  useHosts.setState({ groups: [{ ...group, identity_id: null }], hosts: [direct] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await click("From group");
  await click("Save");
  expect(saveHost).not.toHaveBeenCalled();
  expect(saveHostLogin).not.toHaveBeenCalled();
});

it("allows editing an existing server that is already missing a login", async () => {
  useHosts.setState({ groups: [{ ...group, identity_id: null }] });
  await act(async () => root.render(<HostEditor draft={{ host: server }} onClose={onClose} />));
  await fill("Name", "Renamed");
  await click("Save");
  expect(saveHost).toHaveBeenCalledWith(expect.objectContaining({ name: "Renamed", identity_id: null }));
});

it("copies an inherited login without replacing or revealing its existing credentials", async () => {
  const reveal = vi.spyOn(api, "identityRevealPassword");
  await act(async () => root.render(<HostEditor draft={{ host: server }} onClose={onClose} />));
  expect(button("From group").getAttribute("aria-selected")).toBe("true");
  await click("Use a separate copy");
  expect(button("This server").getAttribute("aria-selected")).toBe("true");
  await click("Save");
  expect(saveHost).not.toHaveBeenCalled();
  expect(reveal).not.toHaveBeenCalled();
  expect(askConfirm).not.toHaveBeenCalled();
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ id: server.id }),
    login,
    expect.objectContaining({ id: "", name: "deploy@Web" }),
    {},
    true,
    false,
    true,
  );
});

it("preserves an inherited legacy private login without offering to copy it", async () => {
  useHosts.setState({
    groups: [{ ...group, identity_id: privateLogin.id }],
    identities: [privateLogin],
  });
  await act(async () => root.render(<HostEditor draft={{ host: server }} onClose={onClose} />));
  expect(document.querySelector('[role="tabpanel"]')?.textContent).toContain(`Uses ${privateLogin.name}`);
  expect(document.querySelector('[role="tabpanel"]')?.textContent).not.toContain("Use a separate copy");
  await click("Save");
  expect(saveHostLogin).not.toHaveBeenCalled();
  expect(saveHost).toHaveBeenCalledWith(expect.objectContaining({ identity_id: null }));
});

it("asks before editing a shared identity and applies credentials only on approval", async () => {
  vi.mocked(askConfirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const direct = { ...server, identity_id: login.id };
  useHosts.setState({ hosts: [direct] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await fill("Change password (optional)", "replacement");
  await click("Save");
  expect(askConfirm).toHaveBeenCalledOnce();
  expect(saveHost).not.toHaveBeenCalled();
  expect(saveHostLogin).not.toHaveBeenCalled();
  await click("Save");
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ identity_id: login.id }),
    login,
    login,
    { password: "replacement" },
    false,
    true,
  );
});

it("keeps an untouched sudo password and confirms explicit removal from a shared login", async () => {
  const saved = { ...login, has_sudo: true };
  const direct = { ...server, identity_id: saved.id };
  useHosts.setState({ identities: [saved], hosts: [direct] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));

  await click("Save");
  expect(askConfirm).not.toHaveBeenCalled();
  expect(saveHostLogin).toHaveBeenLastCalledWith(direct, saved, saved, {}, false, false);
  saveHostLogin.mockClear();

  await check("Use a separate sudo password");
  vi.mocked(askConfirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await click("Save");
  expect(askConfirm).toHaveBeenCalledOnce();
  expect(saveHostLogin).not.toHaveBeenCalled();
  await click("Save");
  expect(saveHostLogin).toHaveBeenCalledWith(direct, saved, saved, { sudo: "" }, false, true);
});

it("drops the saved sudo password from a separate copy only when unchecked", async () => {
  const saved = { ...login, has_sudo: true };
  useHosts.setState({ identities: [saved] });
  await act(async () => root.render(<HostEditor draft={{ host: server }} onClose={onClose} />));

  await click("Use a separate copy");
  await click("Save");
  expect(saveHostLogin).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: server.id }), saved, expect.objectContaining({ id: "" }), {}, true, false, true,
  );

  await check("Use a separate sudo password");
  await click("Save");
  expect(askConfirm).not.toHaveBeenCalled();
  expect(saveHostLogin).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: server.id }), saved, expect.objectContaining({ id: "" }), { sudo: "" }, true, false, true,
  );
});

it("discards a credential draft when switching away from the selected identity", async () => {
  await act(async () => root.render(<HostEditor draft={{ host: { ...server, identity_id: login.id } }} onClose={onClose} />));
  expect(button("Saved identity").getAttribute("aria-selected")).toBe("true");
  await fill("Change password (optional)", "replacement");
  await click("From group");
  await click("Save");
  expect(askConfirm).not.toHaveBeenCalled();
  expect(saveHostLogin).not.toHaveBeenCalled();
  expect(saveHost).toHaveBeenCalledWith(expect.objectContaining({ identity_id: null }));
});

it("can replace the password on a separate copy without updating the shared login", async () => {
  await act(async () => root.render(<HostEditor draft={{ host: server }} onClose={onClose} />));
  await click("Use a separate copy");
  await fill("Password", "copy password");
  await click("Save");
  expect(askConfirm).not.toHaveBeenCalled();
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ id: server.id }),
    login,
    expect.objectContaining({ id: "", name: "deploy@Web" }),
    { password: "copy password" },
    true,
    false,
    true,
  );
});

it("shows a private identity under This server and preserves it on a host-only save", async () => {
  const direct = { ...server, identity_id: privateLogin.id };
  useHosts.setState({ groups: [], hosts: [direct], identities: [privateLogin] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  expect(button("This server").getAttribute("aria-selected")).toBe("true");
  await fill("Name", "Renamed");
  await click("Save");
  expect(saveHost).not.toHaveBeenCalled();
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Renamed", identity_id: privateLogin.id }),
    privateLogin,
    privateLogin,
    {},
    false,
    false,
  );
  const renamed = { ...direct, name: "Renamed" };
  await act(async () => root.render(<HostEditor key="reopened" draft={{ host: renamed }} onClose={onClose} />));
  expect(button("This server").getAttribute("aria-selected")).toBe("true");
  expect((inputByLabel("Password") as HTMLInputElement).value).toBe("");
  expect(button("Set up passwordless login").disabled).toBe(false);
});

it("searches saved identities by username and hides private logins", async () => {
  const another = { ...emptyIdentity(), id: "staging", name: "Staging", username: "builder", auth: "key_file" as const };
  useHosts.setState({ identities: [login, another, privateLogin] });
  await act(async () => root.render(<HostEditor draft={{ host: server }} onClose={onClose} />));
  await click("Saved identity");
  const results = document.querySelector('[aria-label="Saved identities"]');
  expect(results?.textContent).toContain("Password");
  expect(results?.textContent).not.toContain(privateLogin.name);
  await fill("Search saved identities", "BUILD");
  expect(results?.textContent).not.toContain("Operations");
  expect(results?.textContent).toContain("builder");
  expect(results?.textContent).toContain("Key file");
  await act(async () => results?.querySelector<HTMLButtonElement>("button")?.click());
  await click("Save");
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ identity_id: another.id }),
    another,
    another,
    {},
    false,
    false,
  );
});

it("requires the master password each time credentials are copied and clears the password from the clipboard", async () => {
  vi.useFakeTimers();
  vi.mocked(askText).mockResolvedValueOnce(null).mockResolvedValueOnce("master");
  const reveal = vi.spyOn(api, "identityRevealPassword").mockResolvedValue("server password");
  const copyText = vi.spyOn(clipboard, "copyText").mockResolvedValue();
  vi.spyOn(clipboard, "readClipboard").mockImplementation(async () => copyText.mock.calls[0]?.[0] ?? "");
  await act(async () => root.render(<HostEditor draft={{ host: server }} onClose={onClose} />));
  await click("Copy credentials");
  expect(reveal).not.toHaveBeenCalled();
  expect(copyText).not.toHaveBeenCalled();
  await click("Copy credentials");
  expect(askText).toHaveBeenCalledTimes(2);
  expect(reveal).toHaveBeenCalledWith(login.id, "master");
  expect(copyText).toHaveBeenCalledWith(expect.stringContaining("Password: server password"));
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(copyText).toHaveBeenLastCalledWith("");
});

it("updates a dedicated login and clears the draft from the previous auth method", async () => {
  vi.spyOn(api, "systemKeys").mockResolvedValue(["id_work"]);
  const direct = { ...server, identity_id: privateLogin.id };
  useHosts.setState({ groups: [], hosts: [direct], identities: [privateLogin] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await fill("Password", "discarded password");
  await fill("Username", "ops-admin");
  const authentication = field("Authentication")?.control;
  if (!(authentication instanceof HTMLSelectElement)) throw new Error("Missing authentication selector");
  await act(async () => {
    authentication.value = "key_file";
    authentication.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Add custom path");
  await fill("Custom private key path", "~/.ssh/id_work");
  await click("Add");
  await fill("Key passphrase", "key passphrase");
  await click("Save");
  expect(askConfirm).not.toHaveBeenCalled();
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ identity_id: privateLogin.id }),
    privateLogin,
    expect.objectContaining({ id: privateLogin.id, username: "ops-admin", auth: "key_file", key_path: "~/.ssh/id_work" }),
    { passphrase: "key passphrase" },
    false,
    false,
  );
});

it("keeps the editor open when an unchanged saved identity fails version validation", async () => {
  const direct = { ...server, identity_id: login.id };
  saveHostLogin.mockRejectedValueOnce(new Error("The saved login changed. Reopen the server and try again."));
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await click("Save");
  expect(saveHost).not.toHaveBeenCalled();
  expect(saveHostLogin).toHaveBeenCalledWith(direct, login, login, {}, false, false);
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("The saved login changed");
});

it("keeps the typed password when making a copy after declining a shared update", async () => {
  vi.mocked(askConfirm).mockResolvedValueOnce(false);
  const direct = { ...server, identity_id: login.id };
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await fill("Change password (optional)", "draft replacement");
  await click("Save");
  await click("Use a separate copy");
  await click("Save");
  expect(askConfirm).toHaveBeenCalledOnce();
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ id: direct.id }),
    login,
    expect.objectContaining({ id: "", name: "deploy@Web" }),
    { password: "draft replacement" },
    true,
    false,
    true,
  );
});

it("disables saves and copies until a pending custom path is resolved", async () => {
  vi.spyOn(api, "systemKeys").mockResolvedValue(["id_work"]);
  const key = { ...privateLogin, auth: "key_file" as const, key_path: "~/.ssh/id_work" };
  const direct = { ...server, identity_id: key.id };
  useHosts.setState({ identities: [key, login], hosts: [direct] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await click("Add custom path");
  await fill("Custom private key path", "~/.ssh/id_other");
  for (const label of ["Save", "Save & open", "Copy connection", "Copy credentials"]) {
    expect(button(label).disabled).toBe(true);
  }
  await click("Saved identity");
  expect(button("Save").disabled).toBe(false);
  await click("This server");
  expect(button("Copy connection").disabled).toBe(false);
  await click("Add custom path");
  await fill("Custom private key path", "~/.ssh/id_other");
  await click("Add");
  await click("Save");
  expect(saveHostLogin).toHaveBeenCalledWith(
    direct, key, { ...key, key_path: "~/.ssh/id_other" }, {}, false, false,
  );
});

it("clears an existing passphrase only with the explicit remove option", async () => {
  vi.spyOn(api, "systemKeys").mockResolvedValue(["id_work"]);
  const key = { ...privateLogin, auth: "key_file" as const, key_path: "~/.ssh/id_work", has_passphrase: true };
  const direct = { ...server, identity_id: key.id };
  useHosts.setState({ identities: [key], groups: [], hosts: [direct] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await fill("Key passphrase", "draft passphrase for original key");
  await click("Add custom path");
  await fill("Custom private key path", "~/.ssh/id_other");
  await click("Add");
  await click("Save");
  expect(saveHostLogin).toHaveBeenLastCalledWith(direct, key, { ...key, key_path: "~/.ssh/id_other" }, {}, false, false);
  const removePassphrase = field("Remove saved passphrase")?.control;
  if (!(removePassphrase instanceof HTMLInputElement)) throw new Error("Missing passphrase removal checkbox");
  await act(async () => removePassphrase.click());
  await click("Save");
  expect(saveHostLogin).toHaveBeenLastCalledWith(direct, key, { ...key, key_path: "~/.ssh/id_other" }, { passphrase: "" }, false, false);
});


it("opens a legacy direct identity on Saved identity and shows affected inherited servers", async () => {
  const direct = { ...server, identity_id: login.id };
  const inherited = { ...server, id: "worker", name: "Worker" };
  useHosts.setState({ groups: [group], hosts: [direct, inherited] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  expect(button("Saved identity").getAttribute("aria-selected")).toBe("true");
  expect(document.querySelector('[role="tabpanel"]')?.textContent).toContain("also affects Worker.");
});

it("opens an exclusively assigned legacy identity on Saved identity", async () => {
  const direct = { ...server, identity_id: login.id };
  useHosts.setState({ groups: [], hosts: [direct] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  expect(button("Saved identity").getAttribute("aria-selected")).toBe("true");
});

it("creates a reusable identity and includes the separate sudo password when enabled", async () => {
  await act(async () => root.render(<HostEditor draft={{ quick: { user: "deploy", address: "Web", port: 22 } }} onClose={onClose} />));
  expect(inputByLabel("sudo password (optional)")).toBeNull();
  await check("Save as a reusable identity");
  await check("Use a separate sudo password");
  await fill("sudo password (optional)", "sudo secret");
  await click("Save");
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Web" }),
    null,
    expect.objectContaining({ name: "deploy@Web", auth: "password" }),
    { sudo: "sudo secret" },
    false,
    false,
    false,
  );
});

it("saves a reusable copy of a private login with its existing credentials", async () => {
  const direct = { ...server, identity_id: privateLogin.id };
  useHosts.setState({ groups: [], hosts: [direct], identities: [privateLogin] });
  await act(async () => root.render(<HostEditor draft={{ host: direct }} onClose={onClose} />));
  await check("Save as a reusable identity");
  await fill("Username", "ops-admin");
  await click("Save");
  expect(saveHostLogin).toHaveBeenCalledWith(
    expect.objectContaining({ id: server.id }),
    privateLogin,
    expect.objectContaining({ id: "", name: "ops-admin@Web", username: "ops-admin" }),
    {},
    true,
    false,
    false,
  );
});
