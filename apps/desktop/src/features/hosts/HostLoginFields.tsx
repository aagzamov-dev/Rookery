import { Check } from "lucide-react";
import { useId, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { IdentitySecrets } from "../../ipc/api";
import type { AuthKind } from "../../ipc/bindings/AuthKind";
import type { Identity } from "../../ipc/bindings/Identity";
import { Field, Select, TextInput } from "../../ui/primitives";
import { PrivateKeyPicker } from "./PrivateKeyPicker";

const AUTH_LABELS: Record<AuthKind, string> = {
  password: "Password",
  key_file: "Key file",
  key_in_vault: "Vault key",
  agent: "SSH agent",
};

const AUTH_OPTIONS: Record<AuthKind, string> = {
  password: "Password",
  key_file: "Key file on this computer",
  key_in_vault: "Paste private key (stored in vault)",
  agent: "SSH agent (unsupported)",
};

const MODES = [
  { id: "server", label: "This server" },
  { id: "saved", label: "Saved identity" },
  { id: "group", label: "From group" },
] as const;
export type LoginMode = typeof MODES[number]["id"];

export function LoginTabs({ mode, onChange, actions, children }: {
  mode: LoginMode;
  onChange: (mode: LoginMode) => void;
  actions: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const [focused, setFocused] = useState<LoginMode | null>(null);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-1.5">
        <div className="host-login-choice" role="tablist" aria-label="Login source"
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(null); }}>
          {MODES.map((m, index) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              id={`${id}-${m.id}`}
              aria-controls={`${id}-panel`}
              aria-selected={mode === m.id}
              tabIndex={(focused ?? mode) === m.id ? 0 : -1}
              onFocus={() => setFocused(m.id)}
              onClick={() => onChange(m.id)}
              onKeyDown={(e) => {
                let next = index;
                if (e.key === "ArrowLeft") next = (index + MODES.length - 1) % MODES.length;
                else if (e.key === "ArrowRight") next = (index + 1) % MODES.length;
                else if (e.key === "Home") next = 0;
                else if (e.key === "End") next = MODES.length - 1;
                else return;
                e.preventDefault();
                document.getElementById(`${id}-${MODES[next].id}`)?.focus();
              }}
            >
              {m.label}
            </button>
          ))}
        </div>
        <div className="host-login-copies">{actions}</div>
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${mode}`} className="flex min-w-0 flex-col gap-2">
        {children}
      </div>
    </>
  );
}

export function isPrivateLogin(id: string): boolean {
  return id.startsWith("private-");
}

export function SavedIdentityPicker({ identities, selectedId, onSelect }: {
  identities: Identity[];
  selectedId: string | null;
  onSelect: (identity: Identity) => void;
}) {
  const [query, setQuery] = useState("");
  const filter = query.trim().toLowerCase();
  const reusable = identities.filter((identity) => !isPrivateLogin(identity.id));
  const matches = reusable.filter((identity) => `${identity.name} ${identity.username}`.toLowerCase().includes(filter));
  if (!reusable.length) return <p className="m-0 text-xs text-muted">No saved identities yet</p>;
  return (
    <>
      <TextInput
        type="search"
        aria-label="Search saved identities"
        className="host-identity-search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search name or username"
      />
      <div role="group" aria-label="Saved identities" className="host-identity-list">
        {matches.map((identity) => (
          <button key={identity.id} type="button" aria-pressed={identity.id === selectedId} onClick={() => onSelect(identity)}>
            <span title={identity.name}>{identity.name}</span>
            <span className="font-mono" title={identity.username}>{identity.username}</span>
            <span>{AUTH_LABELS[identity.auth]}</span>
            {identity.id === selectedId && <Check size={14} aria-hidden />}
          </button>
        ))}
        {matches.length === 0 && <p className="m-0 px-2 py-1.5 text-xs text-muted">No matching identities</p>}
      </div>
    </>
  );
}

export interface LoginDraft {
  username: string;
  auth: AuthKind;
  keyPath: string;
  keyPathPending: boolean;
  secret: string;
  passphrase: string;
  clearPassphrase: boolean;
  // An empty string removes a saved sudo password. An omitted value keeps it.
  sudo: string | undefined;
  showSudo: boolean;
}

const DEFAULT_KEY = "~/.ssh/id_ed25519";

export function loginDraft(identity?: Identity | null, username = ""): LoginDraft {
  return {
    username: identity?.username ?? username,
    auth: identity?.auth ?? "password",
    keyPath: identity?.auth === "key_file" ? identity.key_path ?? "" : DEFAULT_KEY,
    keyPathPending: false,
    secret: "",
    passphrase: "",
    clearPassphrase: false,
    sudo: undefined,
    showSudo: !!identity?.has_sudo,
  };
}

export function draftSecrets(draft: LoginDraft): IdentitySecrets {
  const usesKey = draft.auth === "key_file" || draft.auth === "key_in_vault";
  const passphrase = draft.clearPassphrase ? "" : draft.passphrase || undefined;
  return {
    ...(draft.auth === "password" && draft.secret ? { password: draft.secret } : {}),
    ...(draft.auth === "key_in_vault" && draft.secret ? { key: draft.secret } : {}),
    ...(usesKey && passphrase !== undefined ? { passphrase } : {}),
    ...(draft.sudo !== undefined ? { sudo: draft.sudo } : {}),
  };
}

export function LoginFields({ draft, identity, editMetadata, shared, onChange, children }: {
  draft: LoginDraft;
  identity: Identity | null;
  editMetadata: boolean;
  shared: boolean;
  onChange: Dispatch<SetStateAction<LoginDraft>>;
  children?: ReactNode;
}) {
  const keepSaved = "Leave blank to keep the saved value";
  const sharedHint = shared && identity ? `Shared by every host using “${identity.name}”.` : undefined;
  const usesKey = draft.auth === "key_file" || draft.auth === "key_in_vault";
  return (
    <>
      {editMetadata && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Username">
            <TextInput mono value={draft.username} onChange={(e) => onChange((current) => ({ ...current, username: e.target.value }))} placeholder="deploy" autoComplete="off" />
          </Field>
          <Field label="Authentication">
            <Select value={draft.auth} onChange={(e) => onChange((current) => ({
              ...current,
              auth: e.target.value as AuthKind,
              keyPath: identity?.auth === "key_file" ? identity.key_path ?? "" : DEFAULT_KEY,
              keyPathPending: false,
              secret: "",
              passphrase: "",
              clearPassphrase: false,
            }))}>
              {Object.entries(AUTH_OPTIONS).filter(([auth]) => auth !== "agent" || draft.auth === "agent")
                .map(([auth, label]) => <option key={auth} value={auth} disabled={auth === "agent"}>{label}</option>)}
            </Select>
          </Field>
        </div>
      )}
      {draft.auth === "key_file" && editMetadata && (
        <PrivateKeyPicker
          value={draft.keyPath}
          onChange={(keyPath) => onChange((current) =>
            current.keyPath === keyPath ? current : { ...current, keyPath, passphrase: "" }
          )}
          onPendingChange={(keyPathPending) => onChange((current) => ({ ...current, keyPathPending }))}
        />
      )}
      {draft.auth === "key_in_vault" && (
        <Field label="Private key (OpenSSH / PEM)" hint={identity?.has_key ? keepSaved : undefined}>
          <textarea
            rows={4}
            value={draft.secret}
            onChange={(e) => onChange((current) => ({ ...current, secret: e.target.value }))}
            className="rounded-lg border border-line bg-panel p-3 font-mono text-xs outline-none focus:border-accent-line"
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      )}
      {draft.auth === "password" && (
        <Field label={shared ? "Change password (optional)" : "Password"} hint={sharedHint ?? (identity?.has_password ? keepSaved : undefined)}>
          <TextInput type="password" autoComplete="new-password" placeholder={shared ? "unchanged" : undefined} value={draft.secret} onChange={(e) => onChange((current) => ({ ...current, secret: e.target.value }))} />
        </Field>
      )}
      {usesKey && (
        <Field label={shared ? "Change key passphrase (optional)" : "Key passphrase"}
          hint={sharedHint ?? (identity?.has_passphrase ? keepSaved : "Leave empty if the key has none.")}>
          <TextInput type="password" autoComplete="new-password" placeholder={shared ? "unchanged" : undefined} value={draft.passphrase} disabled={draft.clearPassphrase}
            onChange={(e) => onChange((current) => ({ ...current, passphrase: e.target.value }))} />
        </Field>
      )}
      {usesKey && identity?.has_passphrase && (
        <label className="host-login-check">
          <input type="checkbox" checked={draft.clearPassphrase}
            onChange={(e) => onChange((current) => ({ ...current, clearPassphrase: e.target.checked }))} />
          Remove saved passphrase
        </label>
      )}
      {children}
      <label className="host-login-check">
        <input type="checkbox" checked={draft.showSudo} onChange={(e) => {
          const showSudo = e.target.checked;
          onChange((current) => ({ ...current, showSudo, sudo: !showSudo && identity?.has_sudo ? "" : undefined }));
        }} />
        Use a separate sudo password
      </label>
      {draft.showSudo && (
        <Field label={identity?.has_sudo ? "sudo password (saved — type to change)" : "sudo password (optional)"}
          hint="Lets the terminal offer “Fill sudo password” at a [sudo] prompt. The password is sent directly to the server.">
          <TextInput type="password" autoComplete="new-password" value={draft.sudo ?? ""} placeholder={identity?.has_sudo ? "unchanged" : undefined}
            onChange={(e) => onChange((current) => ({ ...current, sudo: e.target.value || undefined }))} />
        </Field>
      )}
    </>
  );
}
