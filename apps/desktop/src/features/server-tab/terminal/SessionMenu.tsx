import { useEffect, useState } from "react";
import { ChevronDown, PanelsTopLeft, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { api, asCoreError } from "../../../ipc/api";
import type { TmuxSession } from "../../../ipc/bindings/TmuxSession";
import { askConfirm, askText } from "../../../stores/dialogs";
import { useHosts } from "../../../stores/hosts";
import { useSessions } from "../../../stores/sessions";
import { serverTabId, useTabs } from "../../../stores/tabs";
import { useVault } from "../../../stores/vault";
import { useContextMenu } from "../../../ui/ContextMenu";
import { Button, IconButton, Modal } from "../../../ui/primitives";
import { terminalRegistry } from "./registry";

export function SessionMenu({ hostId }: { hostId: string }) {
  const [open, setOpen] = useState(false);
  const menu = useContextMenu();
  const connected = useSessions((s) => s.byHost[hostId]?.state === "connected");
  const unlocked = useVault((s) => !!s.status?.unlocked);
  const selected = useTabs((s) => s.activeTabId === serverTabId(hostId));
  const cwd = useHosts((s) => s.hostById(hostId)?.start_folder ?? undefined);
  const available = connected && unlocked && selected;
  useEffect(() => {
    if (!available) setOpen(false);
  }, [available]);

  return (
    <>
      <IconButton
        label="Terminal options"
        aria-haspopup="menu"
        aria-expanded={menu.isOpen}
        disabled={!available}
        className="h-7! w-5! shrink-0"
        onClick={menu.below([
          { label: "New tmux session", onClick: () => useTabs.getState().addTerminal(hostId, { mode: "persistent", cwd }) },
          { label: "New standard SSH terminal", onClick: () => useTabs.getState().addTerminal(hostId, { mode: "standard", cwd }) },
          { kind: "separator" },
          { label: "Manage tmux sessions", disabled: !available, onClick: () => setOpen(true) },
        ])}
      >
        <ChevronDown size={14} aria-hidden />
      </IconButton>
      {menu.node}
      <Button
        className="h-7! shrink-0 px-2! text-xs!"
        title="Manage tmux sessions"
        aria-label="tmux"
        aria-haspopup="dialog"
        disabled={!available}
        onClick={() => setOpen(true)}
      >
        <PanelsTopLeft size={14} aria-hidden />
        tmux
      </Button>
      {open && available && <SessionList hostId={hostId} onClose={() => setOpen(false)} />}
    </>
  );
}

function SessionList({ hostId, onClose }: { hostId: string; onClose: () => void }) {
  const host = useHosts((s) => s.hostById(hostId));
  const slots = useTabs((s) => s.views[hostId]?.terminals);
  const [rows, setRows] = useState<TmuxSession[] | null>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);

  useEffect(() => {
    let live = true;
    setBusy(true);
    setError("");
    api
      .tmuxSessions(hostId, { action: "list" })
      .then((sessions) => {
        if (live) setRows(sessions);
      })
      .catch((e) => {
        if (live) setError(asCoreError(e).message);
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
  }, [hostId, revision]);

  function detach(key: string) {
    terminalRegistry.dispose(key);
    useTabs.getState().closeTerminal(hostId, key);
  }

  function attach(session: TmuxSession, key?: string) {
    const tabs = useTabs.getState();
    if (key) {
      tabs.setActiveTerminal(hostId, key);
      terminalRegistry.reconnect(key);
    } else {
      tabs.addTerminal(hostId, { mode: "persistent", tmuxId: session.id, title: session.name });
    }
    onClose();
  }

  async function change(row: TmuxSession, action: "rename" | "terminate") {
    setBusy(true);
    try {
      const name =
        action === "rename"
          ? await askText({
              title: "Rename tmux session",
              label: "Session name",
              value: row.name,
              confirmLabel: "Rename",
            })
          : null;
      if (action === "rename" && (!name || name === row.name)) return;
      if (
        action === "terminate" &&
        !(await askConfirm({
          title: `Terminate “${row.name}” on ${host?.name ?? "this server"}?`,
          body: "This ends the tmux session for everyone attached and may stop running commands. Detach the tab to leave the session running.",
          danger: true,
          confirmLabel: "Terminate session",
        }))
      )
        return;
      const result = await api.tmuxSessions(
        hostId,
        name ? { action: "rename", id: row.id, name } : { action: "terminate", id: row.id, confirmed: true },
      );
      if (result === null) throw new Error("tmux is unavailable");
      for (const slot of useTabs.getState().views[hostId]?.terminals ?? []) {
        if (slot.tmuxId !== row.id) continue;
        if (name) useTabs.getState().updateTerminal(hostId, slot.key, { title: name });
        else detach(slot.key);
      }
      refresh((n) => n + 1);
    } catch (err) {
      setError(asCoreError(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={host ? `tmux sessions · ${host.name}` : "tmux sessions"}
      onClose={onClose}
      width={640}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || rows == null}
            onClick={() => {
              useTabs.getState().addTerminal(hostId, { mode: "persistent", cwd: host?.start_folder ?? undefined });
              onClose();
            }}
          >
            New tmux session
          </Button>
        </>
      }
    >
      <div className="flex items-center justify-between gap-3 text-xs text-muted">
        Detach a tab to keep the session running on the server.
        <IconButton label="Refresh sessions" disabled={busy} onClick={() => refresh((n) => n + 1)}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
      {error && (
        <p role="alert" className="text-prod-fg">
          {error}
        </p>
      )}
      {busy && !rows && <p role="status">Checking tmux…</p>}
      {rows === null && <p>tmux is unavailable. Install it with the server’s package manager, then refresh. Standard SSH still works.</p>}
      {rows?.length === 0 && <p>No tmux sessions on this server</p>}
      {rows?.map((row) => {
        const slot = slots?.find((t) => t.tmuxId === row.id);
        return (
          <div key={row.id} className="flex items-center gap-2 border-t border-line py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium" title={row.name}>
                {row.name}
              </div>
              <div className="truncate text-xs text-muted" title={row.cwd}>
                {row.attached ? "Attached" : "Detached"} · {new Date(row.created * 1000).toLocaleString()} · {row.cwd}
              </div>
            </div>
            <Button disabled={busy} onClick={() => attach(row, slot?.key)}>
              {slot ? "Open" : "Attach"}
            </Button>
            {slot && (
              <Button
                disabled={busy}
                onClick={() => {
                  detach(slot.key);
                  onClose();
                }}
              >
                Detach tab
              </Button>
            )}
            <IconButton label={"Rename " + row.name} title="Rename tmux session" disabled={busy} onClick={() => void change(row, "rename")}>
              <Pencil size={14} aria-hidden />
            </IconButton>
            <Button variant="danger" aria-label={"Terminate " + row.name} disabled={busy} onClick={() => void change(row, "terminate")}>
              <Trash2 size={14} aria-hidden />
              Terminate
            </Button>
          </div>
        );
      })}
    </Modal>
  );
}
