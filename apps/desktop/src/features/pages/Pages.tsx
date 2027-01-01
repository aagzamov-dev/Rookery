import { useEffect, useMemo, useState, type ReactNode } from "react";
import { KeyRound, ShieldCheck, Trash2 } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { KnownHost } from "../../ipc/bindings/KnownHost";
import type { AuthKind } from "../../ipc/bindings/AuthKind";
import { askConfirm } from "../../stores/dialogs";
import type { Host } from "../../ipc/bindings/Host";
import type { Identity } from "../../ipc/bindings/Identity";
import { useHosts } from "../../stores/hosts";
import type { PageKind } from "../../stores/tabs";
import { SnippetsPage } from "../snippets/SnippetsPage";
import { SettingsPage } from "../settings/SettingsPage";
import { ShortcutsPage } from "../shortcuts/ShortcutsPage";
import { DashboardPage } from "../dashboard/DashboardPage";
import { BackupPage } from "../backup/BackupPage";
import { HostsTable } from "../hosts/HostsTable";
import { identityUsageById } from "../hosts/identityUsage";
import { Button, TextInput } from "../../ui/primitives";

const AUTH_LABELS: Record<AuthKind, string> = {
  password: "Password",
  key_file: "Local key file",
  key_in_vault: "Private key in vault",
  agent: "SSH agent",
};

/** Page tabs. None of them touch the network on open. */
export function PageTab({ page, active, onEditHost }: { page: PageKind; active: boolean; onEditHost: (h: Host) => void }) {
  return (
    <div className={page === "snippets" ? "absolute inset-0 bg-bg" : "absolute inset-0 overflow-auto bg-bg"} style={{ display: active ? "block" : "none" }}>
      {page === "dashboard" && <DashboardPage active={active} />}
      {page === "hosts" && <HostsPage onEditHost={onEditHost} />}
      {page === "snippets" && <SnippetsPage />}
      {page === "tunnels" && <Soon title="Tunnels" version="Planned" text="Port forwarding with on/off switches. Each tunnel keeps its server session alive." />}
      {page === "settings" && <SettingsPage />}
      {page === "shortcuts" && <ShortcutsPage />}
      {page === "backup" && <BackupPage />}
    </div>
  );
}

function Soon({ title, version, text }: { title: string; version: string; text: string }) {
  return (
    <div className="grid h-full place-items-center p-6">
      <div className="max-w-md text-center">
        <h2 className="m-0 mb-2 text-base font-semibold">
          {title} <span className="ml-1 rounded-full bg-panel2 px-2 py-0.5 text-[11px] font-medium text-muted">{version}</span>
        </h2>
        <p className="m-0 leading-relaxed text-muted">{text}</p>
      </div>
    </div>
  );
}

function HostsPage({ onEditHost }: { onEditHost: (h: Host) => void }) {
  const hosts = useHosts((s) => s.hosts);
  const groups = useHosts((s) => s.groups);
  const identities = useHosts((s) => s.identities);
  const [search, setSearch] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const usage = useMemo(() => identityUsageById(hosts, groups), [hosts, groups]);
  const savedIdentities = identities.filter((identity) => !identity.id.startsWith("private-"));
  const unusedLogins = identities.filter((identity) => identity.id.startsWith("private-") && !usage.has(identity.id));
  const query = search.trim().toLowerCase();
  const matching = savedIdentities.filter((identity) =>
    [identity.name, identity.username, AUTH_LABELS[identity.auth]].some((text) => text.toLowerCase().includes(query)),
  );

  const removeUnusedLogin = async (identity: Identity) => {
    setDeleting(true);
    setDeleteError("");
    try {
      const confirmed = await askConfirm({
        title: `Delete login “${identity.name}”?`,
        body: "This removes the saved credentials for this unused server login.",
        confirmLabel: "Delete login",
        danger: true,
      });
      if (!confirmed) return;
      const current = useHosts.getState();
      if (current.hosts.some((host) => host.identity_id === identity.id) ||
          current.groups.some((group) => group.identity_id === identity.id)) return;
      await current.deleteIdentity(identity.id);
    } catch (error) {
      setDeleteError(asCoreError(error).message);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-wrap gap-6 p-6">
      <HostsTable onEditHost={onEditHost} />
      <Section title="Identities" icon={<KeyRound size={16} />}>
        {savedIdentities.length > 0 && (
          <TextInput
            type="search"
            aria-label="Search identities"
            placeholder="Search identities"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        )}
        {matching.map((identity) => {
          const { hostCount, groupCount } = usage.get(identity.id) ?? { hostCount: 0, groupCount: 0 };
          return (
            <div key={identity.id} className="flex flex-col gap-1 rounded-lg border border-line bg-panel2 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <span className="font-medium break-all">{identity.name}</span>
                <span className="text-xs text-muted tabular-nums">
                  {hostCount} {hostCount === 1 ? "host" : "hosts"}
                  {groupCount > 0 && ` · ${groupCount} ${groupCount === 1 ? "group" : "groups"}`}
                </span>
              </div>
              <span className="text-xs text-muted">
                <span className="font-mono break-all">{identity.username}</span> · {AUTH_LABELS[identity.auth]}
                {identity.has_password && " · password saved"}
                {identity.has_passphrase && " · passphrase saved"}
              </span>
            </div>
          );
        })}
        {savedIdentities.length === 0 && <p className="m-0 text-sm text-muted">Save a reusable identity when adding or editing a host.</p>}
        {savedIdentities.length > 0 && matching.length === 0 && <p role="status" className="m-0 text-sm text-muted">No matching identities</p>}
      </Section>
      {unusedLogins.length > 0 && (
        <details className="w-full rounded-lg border border-line bg-panel p-3">
          <summary className="cursor-pointer text-sm font-medium">Unused server logins ({unusedLogins.length})</summary>
          <div className="mt-2 flex flex-col gap-2">
            {unusedLogins.map((identity) => (
              <div key={identity.id} className="flex items-center justify-between gap-3 border-t border-line pt-2">
                <div className="min-w-0">
                  <div className="break-all font-medium">{identity.name}</div>
                  <div className="text-xs text-muted">
                    <span className="break-all font-mono">{identity.username}</span> · {AUTH_LABELS[identity.auth]}
                  </div>
                </div>
                <Button type="button" variant="ghost" disabled={deleting} aria-label={`Delete login ${identity.name}`} onClick={() => void removeUnusedLogin(identity)}>
                  <Trash2 size={14} /> Delete
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}
      {deleteError && <p role="alert" className="m-0 w-full text-sm text-prod-fg">{deleteError}</p>}
      <KnownHosts />
    </div>
  );
}

/** Trusted server keys. Forget one and the next connection asks again (e.g. after a reinstall). */
function KnownHosts() {
  const hosts = useHosts((s) => s.hosts);
  const [list, setList] = useState<KnownHost[] | null>(null);
  const load = () => void api.knownHostsList().then(setList).catch(() => setList([]));
  useEffect(load, []);
  return (
    <section className="flex w-full flex-col gap-2">
      <h2 className="m-0 mb-1 flex items-center gap-2 text-lg font-semibold">
        <ShieldCheck size={16} className="text-accent" /> Trusted host keys
      </h2>
      {list?.length === 0 && <p className="m-0 text-muted">No trusted keys yet — you approve each server's key the first time you connect.</p>}
      {list?.map((k) => {
        const h = hosts.find((x) => x.id === k.host_id);
        return (
          <div key={k.host_id} className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-panel px-3 py-2.5">
            <span className="min-w-[140px] font-medium">{h?.name ?? "deleted host"}</span>
            <span className="text-xs text-muted">{k.key_type}</span>
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{k.fingerprint}</code>
            <span className="text-xs text-muted">last seen {new Date(k.last_seen).toLocaleDateString()}</span>
            <button
              onClick={async () => {
                const ok = await askConfirm({
                  title: `Forget the key of ${h?.name ?? "this host"}?`,
                  body: "The next connection will show the server's fingerprint and ask you to trust it again. Do this after reinstalling a server.",
                  preview: k.fingerprint,
                  confirmLabel: "Forget key",
                  danger: true,
                });
                if (!ok) return;
                await api.knownHostForget(k.host_id);
                load();
              }}
              className="flex items-center gap-1.5 text-xs text-[#FFA8A8] hover:underline"
            >
              <Trash2 size={12} /> Forget
            </button>
          </div>
        );
      })}
    </section>
  );
}

function Section({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-[280px] flex-1 flex-col gap-2">
      <h2 className="m-0 mb-2 flex items-center gap-2 text-lg font-semibold">
        <span className="text-accent">{icon}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}
