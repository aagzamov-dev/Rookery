import { useBack } from "./back";
import { useState, useEffect, useRef, type FormEvent } from "react";
import {
  ArrowLeft,
  Braces,
  LockKeyhole,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Pencil,
  Settings as Gear,
  Terminal as Prompt,
  X,
  Unplug,
} from "lucide-react";
import * as api from "./api";
import {
  defaults,
  readPreferences,
  pauseReason,
  safeInsertion,
  type Preferences,
} from "./controls";
import { Updates, useUpdates } from "./Updates";
import { Settings } from "./Settings";
import { Health, Metrics } from "./Health";
import { TerminalPane, type Shell } from "./Terminal";
import { ServerForm } from "./ServerForm";

import { Operations } from "./Operations";
import type { Container } from "../../desktop/src/ipc/bindings/Container";
import { Security } from "./Security";
type Page =
  | "Docker"
  | "Logs"
  | "Security"
  | "Servers"
  | "Overview"
  | "Terminal"
  | "Snippets"
  | "Settings"
  | "Add server"
  | "Edit server"
  | "Groups"
  | "Snippet";
type Sheet = "sessions" | "disconnect" | "delete" | "close" | "insert";
type Operation = "refresh" | "health" | "open";
const key = "rookery.android.preferences";
function preferences() {
  try {
    return readPreferences(JSON.parse(localStorage.getItem(key) ?? "null"));
  } catch {
    return defaults;
  }
}
function message(error: unknown) {
  return error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : "Request failed. Try again.";
}
const navigation = [
  ["Servers", Server],
  ["Terminal", Prompt],
  ["Snippets", Braces],
  ["Settings", Gear],
] as const;
export function Dashboard({
  lock,
  backup,
  backupVisible = false,
}: {
  lock: () => void;
  backup: () => void;
  backupVisible?: boolean;
}) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.dashboard>>>();
  const [container, setContainer] = useState<Container>();
  const [prefs, setPrefs] = useState(preferences);
  const updates = useUpdates(prefs.checkUpdates);
  const [page, setPage] = useState<Page>(
    backupVisible ? "Settings" : "Servers",
  );
  const [sheet, setSheet] = useState<Sheet>();
  const [group, setGroup] = useState("");
  const [groupEdit, setGroupEdit] = useState<api.Group>();
  const [snippet, setSnippet] = useState<api.Snippet>();
  const [target, setTarget] = useState("");
  const [shells, setShells] = useState<Shell[]>([]);
  const [current, setCurrent] = useState("");
  const [closing, setClosing] = useState<Shell>();
  const [insertion, setInsertion] = useState<{ id: string; text: string }>();
  const [retry, setRetry] = useState(0);
  const [trust, setTrust] = useState<{
    host: api.Host;
    fingerprint: string;
    operation: Operation;
  }>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [paused, setPaused] = useState("");
  const history = useRef<{ page: Page; target: string; shell: string }[]>([]);
  const lifetime = useRef(new AbortController());
  const serial = useRef(0);
  const autoBusy = useRef(false);
  const host = data?.hosts.find((h) => h.id === target);
  const source = data?.identities.find((i) => i.id === host?.identity_id);
  const active = shells.find((s) => s.id === current);
  const visible =
    data?.hosts.filter((h) => !group || h.group_id === group) || [];
  const hostShells = shells.filter((s) => s.host.id === target);
  const terminalVisible = page === "Terminal" && !sheet && !trust;
  function change(patch: Partial<Preferences>) {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      setError("Settings could not be saved on this device.");
    }
  }
  function setUtf8(id: string, enabled: boolean) {
    const hosts = new Set(prefs.utf8Hosts);
    if (enabled) hosts.add(id);
    else hosts.delete(id);
    change({ utf8Hosts: [...hosts] });
  }
  async function load() {
    const signal = lifetime.current.signal;
    const d = await api.dashboard();
    if (!signal.aborted) setData(d);
  }
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void load().catch((e) => setError(message(e)));
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!data || page !== "Servers" || !prefs.auto || sheet || trust || busy)
      return;
    let cancelled = false;
    const queue = data.hosts.filter(
      (h) =>
        (!group || h.group_id === group) &&
        data.trusted.has(h.id) &&
        h.refresh?.mode !== "never" &&
        h.refresh?.mobile !== false,
    );
    let next = 0;
    const tick = async () => {
      if (document.hidden || autoBusy.current || cancelled || !queue.length)
        return;
      autoBusy.current = true;
      try {
        const device = await api.conditions();
        if (cancelled || document.hidden) return;
        const reason = pauseReason(prefs, device);
        setPaused(reason);
        if (reason) return;
        const h = queue[next++ % queue.length];
        await api.refresh(h.id, lifetime.current.signal);
        if (!cancelled) {
          const snapshots = await api.snapshots();
          if (!cancelled) setData((old) => (old ? { ...old, snapshots } : old));
        }
      } catch (e) {
        if (!cancelled) setPaused(message(e));
      } finally {
        autoBusy.current = false;
      }
    };
    setPaused(queue.length ? "" : "Verify a server manually to enable refresh");
    const timer = setInterval(() => void tick(), prefs.interval * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [page, group, data?.hosts, data?.trusted, prefs, sheet, trust, busy]);
  function resetServers() {
    history.current = [];
    go("Servers", false);
  }
  function go(p: Page, remember = true) {
    if (remember) {
      if (page !== p || p === "Terminal") {
        history.current.push({ page, target, shell: current });
      }
    }
    setPage(p);
    setSheet(undefined);
    setTrust(undefined);
    setError("");
    setInsertion(undefined);
  }
  function select(s: Shell) {
    setTarget(s.host.id);
    setCurrent(s.id);
    go("Terminal", page !== "Terminal" || s.id !== current);
  }
  function problem(e: unknown, h: api.Host, operation: Operation) {
    if (
      e &&
      typeof e === "object" &&
      "kind" in e &&
      e.kind === "unknown_host_key" &&
      "fingerprint" in e &&
      typeof e.fingerprint === "string"
    ) {
      setSheet(undefined);
      setTrust({ host: h, fingerprint: e.fingerprint, operation });
    } else setError(message(e));
  }
  async function run(task: () => Promise<void>, label = "working") {
    if (busy) return;
    setBusy(label);
    setError("");
    try {
      await task();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy("");
    }
  }
  function connect(h: api.Host, operation: Operation, fingerprint?: string) {
    const signal = lifetime.current.signal;
    void run(async () => {
      try {
        if (fingerprint) {
          await api.trust(h.id, fingerprint);
          signal.throwIfAborted();
          await load();
          signal.throwIfAborted();
          setTrust(undefined);
        }
        if (operation === "health") {
          setRetry((x) => x + 1);
          return;
        }
        if (operation === "refresh") {
          await api.refresh(h.id, signal);
          if (!signal.aborted) await load();
          return;
        }
        const utf8 = prefs.utf8Hosts.includes(h.id);
        const id = await api.open(h.id, utf8);
        if (signal.aborted) {
          void api.close(id).catch(() => {});
          return;
        }
        const session = { id, host: h, number: ++serial.current, utf8 };
        setShells((old) => [...old, session]);
        select(session);
      } catch (e) {
        problem(e, h, operation);
      }
    }, h.id);
  }
  function back() {
    if (busy) return;
    if (sheet) {
      setError("");
      setSheet(sheet === "close" ? "sessions" : undefined);
      return;
    }
    if (trust) {
      setTrust(undefined);
      if (page !== "Overview") return;
    }
    previous(shells);
  }
  function previous(available: Shell[]) {
    while (history.current.length) {
      const prev = history.current.pop()!;
      if (prev.page === "Terminal") {
        if (
          !available.some((s) => s.id === prev.shell) ||
          (page === "Terminal" && current === prev.shell)
        )
          continue;
        setCurrent(prev.shell);
      }
      setTarget(prev.target);
      go(prev.page, false);
      return;
    }
    go("Servers", false);
  }
  useBack(
    !backupVisible &&
      (!!busy ||
        !!sheet ||
        !!trust ||
        page !== "Servers" ||
        history.current.length > 0),
    back,
  );
  if (backupVisible) return null;
  function editServer() {
    if (hostShells.length) {
      setError("Disconnect this server before editing its login.");
      return;
    }
    go("Edit server");
  }
  function saveServer(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    void run(async () => {
      if (page === "Edit server" && host)
        await api.saveServer(form, host, source);
      else await api.saveServer(form);
      setGroup("");
      resetServers();
      await load();
    });
  }
  function openTerminal() {
    const existing = active?.host.id === target ? active : hostShells[0];
    if (existing) select(existing);
    else if (host) connect(host, "open");
  }
  function insert(text: string) {
    if (!active) return;
    select(active);
    setInsertion({ id: active.id, text });
  }
  function snippets(insertOnly: boolean) {
    return !data?.snippets.length ? (
      <p>No saved commands. Create a snippet from the Snippets tab.</p>
    ) : (
      data.snippets.map((s) => (
        <article key={s.id} className="card">
          <header>
            <h2>{s.name}</h2>
            {!insertOnly && (
              <button
                aria-label={"Edit " + s.name}
                onClick={() => {
                  setSnippet(s);
                  go("Snippet");
                }}
              >
                <Pencil />
              </button>
            )}
          </header>
          <code>{s.command}</code>
          {active && active.host.id === target ? (
            <button
              disabled={!safeInsertion(s.command)}
              onClick={() => insert(s.command)}
            >
              Insert in {active.host.name} · Shell {active.number}
            </button>
          ) : (
            <p>Open a shell to insert this command.</p>
          )}
        </article>
      ))
    );
  }
  function finishClose(s: Shell) {
    const rest = shells.filter((x) => x.id !== s.id);
    setShells(rest);
    if (s.id === current) {
      const replacement = rest.find((x) => x.host.id === target);
      setCurrent(replacement?.id ?? "");
      if (!replacement && page === "Terminal") {
        previous(rest);
        return;
      }
    }
    setSheet("sessions");
  }
  function sheetBody() {
    if (sheet === "sessions")
      return (
        <>
          <h2>Terminal sessions</h2>
          {!shells.length && <p>No open sessions</p>}
          {shells.map((s) => (
            <div key={s.id} className="bar session">
              <button onClick={() => select(s)}>
                <Prompt />
                {s.host.name} · Shell {s.number}
                {s.id === current && page === "Terminal" ? " · Active" : ""}
              </button>
              <button
                aria-label={"Close shell " + s.number + " on " + s.host.name}
                onClick={() => {
                  setClosing(s);
                  setSheet("close");
                }}
              >
                <X />
              </button>
            </div>
          ))}
          {host && (
            <button
              className="primary"
              disabled={!!busy}
              onClick={() => connect(host, "open")}
            >
              <Plus /> New session on {host.name}
            </button>
          )}
          <button onClick={() => go("Servers")}>
            {host ? "Choose another host" : "Choose a host"}
          </button>
        </>
      );
    if (sheet === "insert")
      return (
        <>
          <h2>Insert snippet</h2>
          {snippets(true)}
        </>
      );
    if (sheet === "close" && closing)
      return (
        <>
          <h2>
            Close shell {closing.number} on {closing.host.name}?
          </h2>
          <p>Unsaved input will be lost. Other sessions stay open.</p>
          <div className="bar">
            <button onClick={() => setSheet("sessions")}>Cancel</button>
            <button
              className="danger"
              onClick={() =>
                void run(async () => {
                  try {
                    await api.close(closing.id);
                  } catch (e) {
                    if (
                      !e ||
                      typeof e !== "object" ||
                      !("kind" in e) ||
                      e.kind !== "not_found"
                    )
                      throw e;
                  }
                  finishClose(closing);
                })
              }
            >
              Close shell
            </button>
          </div>
        </>
      );
    if (sheet === "disconnect" && host)
      return (
        <>
          <h2>Disconnect {host.name}?</h2>
          <p>Close all {hostShells.length} shells on this host.</p>
          <div className="bar">
            <button onClick={() => setSheet(undefined)}>Cancel</button>
            <button
              className="danger"
              onClick={() =>
                void run(async () => {
                  await api.disconnect(host.id);
                  setShells((old) => old.filter((s) => s.host.id !== host.id));
                  if (active?.host.id === host.id) setCurrent("");
                  resetServers();
                })
              }
            >
              Disconnect
            </button>
          </div>
        </>
      );
    if (sheet === "delete" && snippet)
      return (
        <>
          <h2>Delete {snippet.name}?</h2>
          <div className="bar">
            <button onClick={() => setSheet(undefined)}>Cancel</button>
            <button
              className="danger"
              onClick={() =>
                void run(async () => {
                  await api.deleteSnippet(snippet.id);
                  history.current.pop();
                  go("Snippets", false);
                  await load();
                })
              }
            >
              Delete snippet
            </button>
          </div>
        </>
      );
  }
  function body() {
    if (trust)
      return (
        <section className="card">
          <ShieldAlert />
          <h2>{trust.host.name}</h2>
          <p>
            {trust.host.address}:{trust.host.port}
          </p>
          <code>{trust.fingerprint}</code>
          <p>
            Compare the fingerprint with your administrator’s copy before
            trusting this server.
          </p>
          <button
            className="primary"
            disabled={!!busy}
            onClick={() =>
              connect(trust.host, trust.operation, trust.fingerprint)
            }
          >
            Trust and {trust.operation === "refresh" ? "refresh" : "connect"}
          </button>
          <button disabled={!!busy} onClick={back}>
            Cancel
          </button>
        </section>
      );
    if (!data)
      return error ? (
        <button onClick={() => void run(load)}>Retry</button>
      ) : (
        <p>Loading saved servers…</p>
      );
    if ((page === "Docker" || page === "Logs") && host)
      return (
        <Operations
          key={page}
          host={host}
          docker={page === "Docker"}
          container={page === "Logs" ? container : undefined}
          logs={(c) => {
            setContainer(c);
            go("Logs");
          }}
        />
      );
    if (page === "Security") return <Security />;
    if (page === "Settings")
      return (
        <>
          <button className="bar" onClick={() => go("Security")}>
            Security
          </button>
          <button className="bar" disabled={shells.length > 0} onClick={backup}>
            Backup &amp; restore
          </button>
          {shells.length > 0 && <p>Close all shells before opening backups.</p>}
          <Updates
            automatic={prefs.checkUpdates}
            onAutoChange={(checkUpdates) => change({ checkUpdates })}
            state={updates}
            hasShells={shells.length > 0}
          />
          <Settings prefs={prefs} change={change} />
        </>
      );
    if (page === "Snippets") return snippets(false);
    if (page === "Snippet")
      return (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            const name = String(form.get("name")).trim(),
              command = String(form.get("command"));
            if (!name || !command.trim() || !safeInsertion(command)) {
              setError("Enter a name and one line of shell text.");
              return;
            }
            void run(async () => {
              await api.saveSnippet(name, command, snippet);
              history.current.pop();
              go("Snippets", false);
              await load();
            });
          }}
        >
          <label>
            Name
            <input name="name" defaultValue={snippet?.name} required />
          </label>
          <label>
            Shell command
            <textarea
              rows={4}
              name="command"
              defaultValue={snippet?.command}
              spellCheck={false}
              autoCapitalize="none"
              required
            />
          </label>
          <p>
            Snippets are stored outside the vault. Keep passwords out of
            commands.
          </p>
          <button className="primary" disabled={!!busy}>
            Save snippet
          </button>
          {snippet && (
            <button
              className="danger"
              type="button"
              onClick={() => setSheet("delete")}
            >
              Delete
            </button>
          )}
        </form>
      );
    if (page === "Groups")
      return (
        <>
          <form
            key={groupEdit?.id ?? "new"}
            onSubmit={(e) => {
              e.preventDefault();
              const name = String(
                new FormData(e.currentTarget).get("name"),
              ).trim();
              if (!name) return setError("Enter a group name.");
              void run(async () => {
                await api.saveGroup(name, groupEdit);
                setGroupEdit(undefined);
                resetServers();
                await load();
              });
            }}
          >
            <label>
              Group name
              <input name="name" defaultValue={groupEdit?.name} required />
            </label>
            <button disabled={!!busy} className="primary">
              {groupEdit ? "Rename group" : "Create group"}
            </button>
          </form>
          {data.groups.map((g) => (
            <button className="bar" key={g.id} onClick={() => setGroupEdit(g)}>
              {g.name}
              <Pencil size={18} />
            </button>
          ))}
        </>
      );
    if (page === "Add server" || page === "Edit server")
      return (
        <ServerForm
          groups={data.groups}
          host={page === "Edit server" ? host : undefined}
          source={page === "Edit server" ? source : undefined}
          group={group}
          busy={!!busy}
          save={saveServer}
        />
      );
    if (page === "Overview" && host)
      return (
        <>
          <p>
            {host.env_label === "prod" && <small>PROD</small>}{" "}
            {source?.username && source.username + "@"}
            {host.address}:{host.port}
          </p>
          {!sheet && !busy && (
            <Health
              key={host.id + ":" + retry}
              host={host}
              seconds={prefs.interval}
              onProblem={(e) => problem(e, host, "health")}
            />
          )}
          <button className="primary" disabled={!!busy} onClick={openTerminal}>
            <Prompt /> Open terminal
          </button>
          <button
            className="bar"
            onClick={() => {
              setError("");
              setRetry((x) => x + 1);
            }}
          >
            Reconnect health
            <RefreshCw />
          </button>
          <button className="bar" onClick={() => go("Docker")}>
            Docker
          </button>
          <button
            className="bar"
            onClick={() => {
              setContainer(undefined);
              go("Logs");
            }}
          >
            System logs
          </button>
          <button className="bar" onClick={() => go("Snippets")}>
            Snippets
            <Braces />
          </button>
          <label className="bar">
            Request UTF-8 for new shells
            <input
              type="checkbox"
              aria-label="Request UTF-8 for new shells"
              checked={prefs.utf8Hosts.includes(host.id)}
              onChange={(e) => setUtf8(host.id, e.target.checked)}
            />
          </label>
          {prefs.utf8Hosts.includes(host.id) && (
            <p>
              Requests LC_ALL=C.UTF-8 on this server. SSH or the login profile
              can override it.
            </p>
          )}
          <button className="bar" onClick={() => setSheet("disconnect")}>
            Disconnect
            <Unplug />
          </button>
        </>
      );
    return (
      <>
        <div className="filters">
          {[{ id: "", name: "All" }, ...data.groups].map((g) => (
            <button
              key={g.id}
              aria-pressed={group === g.id}
              onClick={() => setGroup(g.id)}
            >
              {g.name}
            </button>
          ))}
          <button
            onClick={() => {
              setGroupEdit(undefined);
              go("Groups");
            }}
          >
            Manage groups
          </button>
        </div>
        <p>
          {prefs.auto
            ? paused || "Automatic refresh on"
            : "Saved snapshots · Tap refresh to connect"}
        </p>
        {!visible.length && (
          <section className="empty">
            <Server size={40} />
            <h2>No servers here</h2>
            <button className="primary" onClick={() => go("Add server")}>
              Add server
            </button>
          </section>
        )}
        {visible.map((h) => {
          const snapshot = data.snapshots.get(h.id);
          return (
            <article className="card" key={h.id}>
              <header>
                <button
                  className="host"
                  disabled={!!busy}
                  onClick={() => {
                    setTarget(h.id);
                    go("Overview");
                  }}
                >
                  <strong>
                    {h.name} {h.env_label === "prod" && <small>PROD</small>}
                  </strong>
                  <span>
                    {h.address}:{h.port}
                  </span>
                </button>
                <button
                  aria-label={"Refresh " + h.name}
                  disabled={!!busy}
                  onClick={() => connect(h, "refresh")}
                >
                  <RefreshCw size={20} />
                </button>
              </header>
              {busy === h.id ? (
                <p role="status">Connecting and refreshing…</p>
              ) : (
                <>
                  <Metrics sample={snapshot?.metrics} />
                  <p>
                    {snapshot?.last_ok_at
                      ? "Last success · " +
                        new Date(snapshot.last_ok_at).toLocaleString()
                      : "No successful check yet"}
                  </p>
                  {snapshot?.error && <p role="alert">{snapshot.error}</p>}
                </>
              )}
            </article>
          );
        })}
      </>
    );
  }
  return (
    <div className={prefs.light ? "mobile light" : "mobile"}>
      {shells.map((s) => (
        <TerminalPane
          key={s.id}
          shell={s}
          enableUtf8={() => setUtf8(s.host.id, true)}
          prefs={prefs}
          active={terminalVisible && s.id === current}
          sessions={() => setSheet("sessions")}
          snippets={() => setSheet("insert")}
          back={back}
          settings={() => {
            go("Settings");
          }}
          toggle={() => change({ extra: !prefs.extra })}
          reconnect={() => {
            setShells((old) => old.filter((x) => x.id !== s.id));
            setCurrent("");
            go("Overview", false);
            connect(s.host, "open");
          }}
          switchShell={(d) =>
            select(
              hostShells[
                (hostShells.indexOf(s) + d + hostShells.length) %
                  hostShells.length
              ],
            )
          }
          insertion={insertion?.id === s.id ? insertion.text : undefined}
          clear={() => setInsertion(undefined)}
        />
      ))}
      {(page !== "Terminal" || trust) && (
        <main className="workspace" hidden={!!sheet}>
          <header>
            {(trust || !["Servers", "Snippets"].includes(page)) && (
              <button aria-label="Back" onClick={back} disabled={!!busy}>
                <ArrowLeft />
              </button>
            )}
            <h1>
              {trust
                ? "Verify server"
                : page === "Overview"
                  ? host?.name
                  : page}
            </h1>
            <button aria-label="Lock vault" onClick={lock}>
              <LockKeyhole />
            </button>
            {!trust && page === "Servers" && (
              <button
                disabled={!!busy}
                aria-label="Add server"
                onClick={() => go("Add server")}
              >
                <Plus />
              </button>
            )}
            {!trust && page === "Overview" && (
              <button
                disabled={!!busy}
                aria-label="Edit server"
                onClick={editServer}
              >
                <Pencil />
              </button>
            )}
            {!trust && page === "Snippets" && (
              <button
                aria-label="New snippet"
                onClick={() => {
                  setSnippet(undefined);
                  go("Snippet");
                }}
              >
                <Plus />
              </button>
            )}
          </header>
          {error && <p role="alert">{error}</p>}
          {page === "Servers" && !trust && updates.update && (
            <button className="bar" onClick={() => go("Settings")}>
              Rookery {updates.update.version} available
            </button>
          )}
          <div className="content">{body()}</div>
          {!trust &&
            ["Servers", "Overview", "Snippets", "Settings"].includes(page) && (
              <nav>
                {navigation.map(([label, Icon]) => (
                  <button
                    disabled={!!busy}
                    key={label}
                    aria-current={
                      page === label ||
                      (label === "Servers" && page === "Overview")
                        ? "page"
                        : undefined
                    }
                    onClick={() => {
                      if (label === "Terminal") {
                        setError("");
                        setSheet("sessions");
                        return;
                      }
                      go(label);
                    }}
                  >
                    <Icon />
                    {label}
                  </button>
                ))}
              </nav>
            )}
        </main>
      )}
      {sheet && (
        <div className="overlay">
          <section className="sheet" role="dialog" aria-modal="true">
            <button
              className="dismiss"
              aria-label="Dismiss"
              disabled={!!busy}
              onClick={back}
            >
              <X />
            </button>
            {error && <p role="alert">{error}</p>}
            <fieldset disabled={!!busy}>{sheetBody()}</fieldset>
          </section>
        </div>
      )}
    </div>
  );
}
