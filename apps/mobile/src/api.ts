import type { Snippet } from "../../desktop/src/ipc/bindings/Snippet";
import type { Group } from "../../desktop/src/ipc/bindings/Group";
import type { KnownHost } from "../../desktop/src/ipc/bindings/KnownHost";
import type { MetricsSample } from "../../desktop/src/ipc/bindings/MetricsSample";
import type { CoreEvent } from "../../desktop/src/ipc/bindings/CoreEvent";
import { invoke } from "@tauri-apps/api/core";
import type { Host } from "../../desktop/src/ipc/bindings/Host";
import type { Identity } from "../../desktop/src/ipc/bindings/Identity";
import type { Snapshot } from "../../desktop/src/ipc/bindings/Snapshot";
import type { VaultStatus } from "../../desktop/src/ipc/bindings/VaultStatus";

export type {
  Host,
  Snapshot,
  VaultStatus,
  Identity,
  Group,
  Snippet,
  CoreEvent,
  MetricsSample,
};

export const status = () => invoke<VaultStatus>("vault_status");
export const lock = () =>
  invoke<VaultStatus>("vault_lock", { closeSessions: true });
export const unlock = (master: string, create: boolean) =>
  invoke<VaultStatus>(create ? "vault_create" : "vault_unlock_master", {
    master,
  });

export async function dashboard() {
  const [hosts, snapshots, groups, identities, known, snippets] =
    await Promise.all([
      invoke<Host[]>("hosts_list"),
      invoke<Snapshot[]>("snapshots_list"),
      invoke<Group[]>("groups_list"),
      invoke<Identity[]>("identities_list"),
      invoke<KnownHost[]>("known_hosts_list"),
      invoke<Snippet[]>("snippets_list"),
    ]);
  return {
    hosts,
    groups,
    identities,
    trusted: new Set(known.map((k) => k.host_id)),
    snippets: snippets.filter(
      (s) =>
        s.kind === "shell" &&
        s.scope === "all" &&
        !s.steps.length &&
        !s.vars.length,
    ),
    snapshots: new Map(snapshots.map((s) => [s.host_id, s])),
  };
}

export async function saveServer(
  form: FormData,
  editing?: Host,
  source?: Identity,
) {
  const text = (key: string) => String(form.get(key) ?? "");
  const name = text("name").trim(),
    address = text("address").trim();
  const username = text("username").trim(),
    port = Number(text("port"));
  if (!name || !address || !username || /\s/.test(address))
    throw Error("Enter a name, host address and username.");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Use a port between 1 and 65535.");
  const host: Host = {
    id: "",
    name,
    address,
    port,
    group_id: null,
    env_label: form.has("production") ? "prod" : "none",
    tags: [],
    identity_id: null,
    jump_host_id: null,
    theme: null,
    start_view: "terminal",
    start_folder: null,
    auto_reconnect: false,
    keepalive_s: 15,
    terminal_mode: "standard",
    restore_terminals: false,
    log_session: false,
    sort: 0,
    created_at: 0,
    updated_at: 0,
    refresh: {
      mode: "inherit",
      interval_s: null,
      collect: null,
      desktop: null,
      mobile: null,
      wifi_only: null,
    },
  };
  if (editing) {
    if (!source || editing.identity_id !== source.id)
      throw Error("Reopen this server to update its login.");
    Object.assign(host, editing, {
      name,
      address,
      port,
      env_label: form.has("production")
        ? "prod"
        : editing.env_label === "prod"
          ? "none"
          : editing.env_label,
    });
  }
  host.group_id = text("group") || null;
  const keyAuth = text("auth") === "key";
  const identity: Identity = {
    id: "",
    name,
    username,
    auth: keyAuth ? "key_in_vault" : "password",
    key_path: null,
    has_password: false,
    has_key: false,
    has_passphrase: false,
    has_sudo: false,
    updated_at: 0,
  };
  const same = source?.auth === identity.auth;
  if (!same && !text(keyAuth ? "key" : "password"))
    throw Error("Enter your SSH credentials.");
  if (editing) await disconnect(editing.id);
  await invoke<[Host, Identity]>("host_login_save", {
    host,
    identity,
    sourceId: source?.id ?? null,
    sourceVersion: source?.updated_at ?? null,
    copy: false,
    privateLogin: true,
    allowShared: false,
    password: keyAuth
      ? source && !same
        ? ""
        : null
      : text("password") || null,
    key: keyAuth ? text("key") || null : source && !same ? "" : null,
    passphrase: keyAuth
      ? text("passphrase") ||
        (text("key") || form.has("clearPassphrase") ? "" : null)
      : source && !same
        ? ""
        : null,
    sudo: null,
  });
}

export async function refresh(hostId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  await invoke("refresh_host", { hostId });
}

export function saveGroup(name: string, existing?: Group) {
  const group: Group = existing
    ? { ...existing, name }
    : {
        id: "",
        name,
        parent_id: null,
        color: "#8AB4FF",
        sort: 0,
        identity_id: null,
        jump_host_id: null,
        theme: null,
        start_folder: null,
        refresh: {
          mode: "inherit",
          interval_s: null,
          collect: null,
          desktop: null,
          mobile: null,
          wifi_only: null,
        },
        auto_sync_enabled: false,
        updated_at: 0,
      };
  return invoke<Group>("group_save", { group });
}
export function saveSnippet(name: string, command: string, existing?: Snippet) {
  const snippet: Snippet = existing
    ? { ...existing, name, command }
    : {
        id: "",
        name,
        command,
        alias: null,
        vars: [],
        scope: "all",
        scope_value: null,
        run_mode: "paste",
        hotkey: null,
        ask_prod: true,
        pack: null,
        steps: [],
        continue_on_error: false,
        kind: "shell",
        sort: 0,
        created_at: 0,
        updated_at: 0,
      };
  return invoke<Snippet>("snippet_save", { snippet });
}
export const deleteSnippet = (id: string) =>
  invoke<void>("snippet_delete", { id });
export const trust = (hostId: string, fingerprint: string) =>
  invoke<void>("host_trust_key", { hostId, fingerprint });
export const disconnect = (hostId: string) =>
  invoke<void>("disconnect_host", { hostId });
export const watch = (hostId: string, seconds: number) =>
  invoke<string>("watch_health", { hostId, seconds });
export const unwatch = (subId: string) =>
  invoke<void>("unsubscribe", { subId });
export const conditions = () =>
  invoke<import("./controls").Conditions>("device_conditions");
export const open = (hostId: string, utf8: boolean) =>
  invoke<string>("open_shell", { hostId, utf8 });
export const ready = (termId: string) => invoke<void>("term_ready", { termId });
export const close = (termId: string) => invoke<void>("term_close", { termId });
export const resize = (termId: string, cols: number, rows: number) =>
  invoke<void>("term_resize", { termId, cols, rows });
export const write = (termId: string, data: string) =>
  invoke<void>("term_write", { termId, data });
export const readClipboard = () => invoke<string>("clipboard_read");
export const copy = (text: string) => invoke<void>("clipboard_write", { text });

export async function snapshots() {
  const list = await invoke<Snapshot[]>("snapshots_list");
  return new Map(list.map((s) => [s.host_id, s]));
}
