import { useState } from "react";
import { Check, Copy, KeyRound } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { EnvLabel } from "../../ipc/bindings/EnvLabel";
import type { Group } from "../../ipc/bindings/Group";
import type { Host } from "../../ipc/bindings/Host";
import type { Identity } from "../../ipc/bindings/Identity";
import { copyText, readClipboard } from "../../ipc/clipboard";
import { askConfirm, askText } from "../../stores/dialogs";
import { emptyHost, emptyIdentity, useHosts } from "../../stores/hosts";
import { useTabs } from "../../stores/tabs";
import { closeTab } from "../../app/tabActions";
import { Button, Field, Modal, Select, TextInput } from "../../ui/primitives";
import { CLEAR_AFTER_MS, connectionCommand, credentialsText } from "./credentials";
import { HostEditorOptions } from "./HostEditorOptions";
import { draftSecrets, isPrivateLogin, loginDraft, LoginFields, LoginTabs, SavedIdentityPicker, type LoginMode } from "./HostLoginFields";
import { effectiveIdentityId, hostsUsingIdentity } from "./identityUsage";
import { PasswordlessSetup } from "./PasswordlessSetup";
import "./HostEditor.css";

export interface HostDraft {
  host?: Host;
  groupId?: string | null;
  quick?: { user: string; address: string; port: number };
}

type LoginChoice =
  | { mode: "server"; source: Identity | null; copy: boolean }
  | { mode: "saved"; source: Identity | null }
  | { mode: "group" };

function dedicatedIdentity(host: Host, candidate: Identity | null, hosts: Host[], groups: Group[]): Identity | null {
  if (!candidate || host.identity_id !== candidate.id) return null;
  if (groups.some((group) => group.identity_id === candidate.id)) return null;
  if (hosts.some((other) => other.id !== host.id && other.identity_id === candidate.id)) return null;
  return candidate;
}

function identityName(username: string, server: string, identities: Identity[]): string {
  const base = `${username}@${server}`;
  const names = new Set(identities.map((identity) => identity.name.toLowerCase()));
  let name = base;
  for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base} (${n})`;
  return name;
}

export function HostEditor({ draft, onClose }: { draft: HostDraft; onClose: () => void }) {
  const hosts = useHosts((s) => s.hosts);
  const groups = useHosts((s) => s.groups);
  const identities = useHosts((s) => s.identities);
  const saveHost = useHosts((s) => s.saveHost);
  const saveHostLogin = useHosts((s) => s.saveHostLogin);
  const deleteHost = useHosts((s) => s.deleteHost);
  const openServer = useTabs((s) => s.openServer);

  const [initial, setInitial] = useState<Host>(() => {
    if (draft.host) return draft.host;
    const host = emptyHost(draft.groupId ?? null);
    if (!draft.quick) return host;
    return { ...host, name: draft.quick.address, address: draft.quick.address, port: draft.quick.port };
  });
  const [h, setH] = useState(initial);
  const [tags, setTags] = useState(initial.tags.join(", "));
  const initialDirect = identities.find((i) => i.id === initial.identity_id) ?? null;
  const privateLogin = initialDirect && isPrivateLogin(initialDirect.id) ? initialDirect : null;
  const reusableLogin = initialDirect && !isPrivateLogin(initialDirect.id) ? initialDirect : null;
  const [login, setLogin] = useState<LoginChoice>(() => {
    if (privateLogin || !draft.host) return { mode: "server", source: privateLogin, copy: false };
    if (initial.identity_id) return { mode: "saved", source: reusableLogin };
    return { mode: "group" };
  });
  const [fields, setFields] = useState(() => loginDraft(initialDirect, draft.quick?.user));
  const [reuse, setReuse] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<"user" | "all" | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const groupIdentityId = effectiveIdentityId({ ...h, identity_id: null }, groups);
  const source = login.mode === "group" ? identities.find((i) => i.id === groupIdentityId) ?? null : login.source;
  const copy = login.mode === "server" && login.copy;
  const editMetadata = login.mode === "server" && !copy;
  const username = editMetadata ? fields.username.trim() : source?.username ?? "";
  const auth = editMetadata ? fields.auth : source?.auth;
  const keyPath = auth === "key_file" ? (editMetadata ? fields.keyPath.trim() : source?.key_path ?? null) : null;
  const secrets = draftSecrets(fields);
  const changedCredentials = Object.keys(secrets).length > 0;
  const changedLogin = editMetadata && !!source && (fields.username !== source.username || auth !== source.auth ||
    (auth === "key_file" && fields.keyPath !== (source.key_path ?? "")));
  const directId = login.mode === "group" ? null : source?.id ?? null;
  const affectedServers = login.mode === "saved" && source
    ? hostsUsingIdentity(source.id, hosts, groups).filter((host) => host.id !== h.id)
    : [];
  const hasChanges = fields.keyPathPending || reuse || h !== initial || tags !== initial.tags.join(", ") || directId !== initial.identity_id || copy ||
    (login.mode !== "group" && !source) || changedCredentials || changedLogin;
  const connection = h.address.trim() && username ? connectionCommand({ address: h.address.trim(), port: h.port, username, keyPath }) : "";
  const set = <K extends keyof Host>(key: K, value: Host[K]) => setH((host) => ({ ...host, [key]: value }));

  const choose = (choice: LoginChoice, nextFields = loginDraft(choice.mode === "group" ? null : choice.source, draft.quick?.user)) => {
    setLogin(choice);
    setFields(nextFields);
    setReuse(false);
    setCopied(null);
    setNote(null);
    setErr(null);
  };

  const chooseMode = (mode: LoginMode) => {
    if (login.mode === mode) return;
    if (mode === "server") choose({ mode, source: privateLogin, copy: false });
    else if (mode === "saved") choose({ mode, source: reusableLogin });
    else choose({ mode });
  };

  const separateCopy = (identity: Identity) => {
    const baseline = loginDraft(identity);
    const nextFields = login.mode === "group" ? baseline : {
      ...baseline,
      sudo: fields.sudo,
      showSudo: fields.showSudo,
      ...(!changedLogin ? {
        secret: fields.secret,
        passphrase: fields.passphrase,
        clearPassphrase: fields.clearPassphrase,
      } : {}),
    };
    choose({ mode: "server", source: identity, copy: true }, nextFields);
  };

  const flash = (what: "user" | "all") => {
    setCopied(what);
    setTimeout(() => setCopied((current) => current === what ? null : current), 1500);
  };

  const copyConnection = async () => {
    if (fields.keyPathPending || !connection) return;
    try {
      await copyText(connection);
      flash("user");
    } catch (e) {
      setErr(e instanceof Error ? e.message : asCoreError(e).message);
    }
  };

  const copyCredentials = async () => {
    setErr(null);
    setNote(null);
    if (fields.keyPathPending || !h.address.trim() || !username || !auth) return;
    const master = await askText({ title: "Copy credentials", label: "Master password (asked every time)", value: "", confirmLabel: "Copy", secret: true, exact: true });
    if (!master) return;
    try {
      const savedId = auth === "password" && !secrets.password && source?.auth === "password" ? source.id : null;
      const savedPassword = await api.identityRevealPassword(savedId, master);
      const password = secrets.password ?? savedPassword;
      const text = credentialsText({ address: h.address.trim(), port: h.port, username, auth, password, keyPath });
      await copyText(text);
      flash("all");
      if (password) {
        setNote("Copied with the password. The clipboard is emptied in 30 seconds.");
        setTimeout(() => {
          void readClipboard()
            .then((now) => (now === text ? copyText("") : undefined))
            .catch(() => {});
        }, CLEAR_AFTER_MS);
      } else setNote("Copied without a password.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : asCoreError(e).message);
    }
  };

  const save = async (connect: boolean) => {
    setErr(null);
    if (fields.keyPathPending) return;
    if (!h.name.trim() || !h.address.trim()) return setErr("Name and address are required.");
    if (login.mode === "saved" && !source) return setErr("Choose a saved identity.");
    const keepsExistingInheritance = draft.host && !initial.identity_id && h.group_id === initial.group_id;
    if (login.mode === "group" && !source && !keepsExistingInheritance) {
      return setErr("Choose a group with a default login or choose another login source.");
    }
    if (editMetadata && (!source || changedLogin)) {
      if (!username) return setErr("Username is required.");
      if (auth === "key_file" && !keyPath) return setErr("Private key path is required.");
    }
    setBusy(true);
    try {
      const host = {
        ...h,
        name: h.name.trim(),
        address: h.address.trim(),
        identity_id: directId,
        tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean),
      };
      let saved: Host;
      if (source && login.mode === "server" && (copy || reuse)) {
        const name = identityName(username, host.name, useHosts.getState().identities);
        const identity = changedLogin ? { ...source, username, auth: fields.auth, key_path: keyPath } : source;
        saved = await saveHostLogin(host, source, { ...identity, id: "", name }, secrets, true, false, !reuse);
      } else if (login.mode === "server" && !source) {
        const name = identityName(username, host.name, useHosts.getState().identities);
        const identity = { ...emptyIdentity(), name, username, auth: fields.auth, key_path: keyPath };
        saved = await saveHostLogin(host, null, identity, secrets, false, false, !reuse);
      } else if (login.mode === "group" || !source) {
        saved = !draft.host && login.mode === "group" ? await saveHost(host, true) : await saveHost(host);
      } else {
        let allowShared = false;
        if (changedCredentials || changedLogin) {
          const { hosts: currentHosts, groups: currentGroups } = useHosts.getState();
          const shared = login.mode === "saved" || !dedicatedIdentity(initial, source, currentHosts, currentGroups);
          if (shared && changedLogin) {
            throw new Error("This login is now shared. Reopen the server to save a separate copy.");
          }
          if (shared) {
            allowShared = await askConfirm({
              title: `Update “${source.name}”?`,
              body: "These credential changes apply to every server that uses this saved identity.",
              confirmLabel: "Update saved identity",
            });
            if (!allowShared) return;
          }
        }
        const identity = changedLogin ? { ...source, username, auth: fields.auth, key_path: keyPath } : source;
        saved = await saveHostLogin(host, source, identity, secrets, false, allowShared);
      }
      onClose();
      if (connect) openServer(saved.id, saved.start_view, saved.start_folder);
    } catch (e) {
      setErr(e instanceof Error ? e.message : asCoreError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!draft.host) return;
    if (!confirm(`Delete ${draft.host.name}? Its saved login stays in Identities.`)) return;
    const tab = useTabs.getState().tabs.find((t) => t.id === `server:${draft.host!.id}`);
    if (tab) closeTab(tab);
    await deleteHost(draft.host.id);
    onClose();
  };

  if (setup && source) {
    return <PasswordlessSetup host={initial} identity={source} onClose={(saved) => saved ? onClose() : setSetup(false)}
      onDone={(id) => {
        const state = useHosts.getState();
        const savedHost = state.hostById(initial.id) ?? initial;
        const savedIdentity = state.identities.find((identity) => identity.id === id) ?? null;
        setInitial(savedHost);
        setH(savedHost);
        if (savedIdentity && !isPrivateLogin(savedIdentity.id)) choose({ mode: "saved", source: savedIdentity });
        else choose({ mode: "server", source: savedIdentity, copy: false });
        setSetup(false);
        setNote("Key login verified and saved. Copy connection to use it in your terminal.");
      }} />;
  }

  const close = () => { if (!busy) onClose(); };

  return (
    <Modal
      title={draft.host ? `Edit ${draft.host.name}` : "New host"}
      onClose={close}
      width={620}
      footer={
        <>
          {draft.host && <Button variant="danger" className="mr-auto" disabled={busy} onClick={() => void remove()}>Delete</Button>}
          <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
          <Button disabled={busy || fields.keyPathPending} onClick={() => void save(false)}>Save</Button>
          <Button variant="primary" disabled={busy || fields.keyPathPending} onClick={() => void save(true)}>Save & open</Button>
        </>
      }
    >
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_80px] gap-3">
          <Field label="Name">
            <TextInput autoFocus className="min-w-0" value={h.name} onChange={(e) => set("name", e.target.value)} placeholder="prod-api-01" />
          </Field>
          <Field label="Address">
            <TextInput mono className="min-w-0" value={h.address} onChange={(e) => set("address", e.target.value)} placeholder="203.0.113.10" />
          </Field>
          <Field label="Port">
            <TextInput mono inputMode="numeric" value={h.port} onChange={(e) => set("port", Number(e.target.value.replace(/\D/g, "")) || 22)} />
          </Field>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Group">
            <Select className="min-w-0" value={h.group_id ?? ""} onChange={(e) => {
              set("group_id", e.target.value || null);
              if (login.mode === "group") choose({ mode: "group" });
            }}>
              <option value="">No group</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </Select>
          </Field>
          <Field label="Environment">
            <Select value={h.env_label} onChange={(e) => set("env_label", e.target.value as EnvLabel)}>
              {(["none", "prod", "staging", "dev", "lab", "client"] as const).map((env) => (
                <option key={env} value={env}>{env === "none" ? "None" : env.toUpperCase()}</option>
              ))}
            </Select>
          </Field>
          <Field label="Tags" hint="comma separated">
            <TextInput className="min-w-0" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="laravel, docker" />
          </Field>
        </div>

        <section aria-label="Server login" className="flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-bg p-3">
          <LoginTabs mode={login.mode} onChange={chooseMode} actions={<>
            <button type="button" disabled={fields.keyPathPending || !connection} onClick={() => void copyConnection()} title={connection ? `Copy “${connection}”` : "Enter the address and choose a login first"}>
              {copied === "user" ? <Check size={13} className="text-ok" /> : <Copy size={13} />} {copied === "user" ? "Copied" : "Copy connection"}
            </button>
            <button type="button" disabled={fields.keyPathPending || !username || !h.address.trim()} onClick={() => void copyCredentials()} title="Copy address, port, username and password (asks for your master password)">
              {copied === "all" ? <Check size={13} className="text-ok" /> : <KeyRound size={13} />} {copied === "all" ? "Copied" : "Copy credentials"}
            </button>
          </>}>
            {note && <p role="status" className="m-0 text-xs text-muted">{note}</p>}
            {login.mode === "server" && (
              <p className="m-0 text-xs text-muted">
                {copy
                  ? `Copying ${source?.name} · ${source?.username}. Saving keeps the source username and authentication method.`
                  : "Login for this server only."}
              </p>
            )}
            {login.mode === "group" && (
              <p className="m-0 text-xs text-muted">
                {source ? `Uses ${source.name} · ${source.username}` : h.group_id
                  ? "This group has no default login. Choose another group or use This server."
                  : "Choose a group to inherit its login."}
              </p>
            )}
            {login.mode === "saved" && (
              <>
                <SavedIdentityPicker identities={identities} selectedId={directId}
                  onSelect={(identity) => { if (identity.id !== directId) choose({ mode: "saved", source: identity }); }} />
                {affectedServers.length > 0 && (
                  <p className="m-0 text-xs text-warn">
                    Changing this login also affects {affectedServers.map((host) => host.name).join(", ")}.
                  </p>
                )}
              </>
            )}
            {source?.auth === "key_file" && (login.mode === "saved" || copy) && (
              <p className="m-0 break-all font-mono text-xs text-muted">{source.key_path}</p>
            )}
            {(login.mode === "server" || (login.mode === "saved" && source)) && (
              <LoginFields draft={fields} identity={source} editMetadata={editMetadata} shared={login.mode === "saved"} onChange={setFields}>
                {login.mode === "server" && (
                  <label className="host-login-check">
                    <input type="checkbox" checked={reuse} onChange={(e) => setReuse(e.target.checked)} />
                    Save as a reusable identity
                  </label>
                )}
              </LoginFields>
            )}
            {source && login.mode !== "server" && !isPrivateLogin(source.id) && (
              <Button type="button" className="h-7 self-start px-2 text-xs" onClick={() => separateCopy(source)}>Use a separate copy</Button>
            )}
          </LoginTabs>
          {draft.host && !copy && source?.auth === "password" && (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" disabled={hasChanges} onClick={() => setSetup(true)}>
                <KeyRound size={14} /> Set up passwordless login
              </Button>
              {hasChanges && <p className="m-0 text-xs text-muted">Save your changes before setup.</p>}
            </div>
          )}
        </section>

        <HostEditorOptions host={h} onChange={set} />
        {err && <div role="alert" className="rounded-lg border border-[#5A2D33] bg-[#33232A] px-3 py-2 text-prod-fg">{err}</div>}
      </fieldset>
    </Modal>
  );
}
