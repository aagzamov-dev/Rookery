import { allowDatabaseSessionClose, databaseSessionsForTabs } from "../features/sql/jobGuard";
import { COMPUTER_ID } from "../features/local/target";
import { terminalRegistry } from "../features/server-tab/terminal/registry";
import { tabPasswords } from "../features/sql/DbTab";
import { sqlKeyForHost } from "../features/sql/registry";
import { openTransactions, settleTransactions } from "../features/sql/txGuard";
import { needsLockScreen, useVault } from "../stores/vault";
import { askChoice, askConfirm } from "../stores/dialogs";
import { dirtyDocs, useEditor } from "../stores/editor";
import { forgetHost as forgetEditor, stateOf } from "../features/editor/actions";
import { api, hasPendingNativeWork } from "../ipc/api";
import { useDatabaseFiles } from "../stores/databaseFiles";
import { useDocker } from "../stores/docker";
import { useFiles } from "../stores/files";
import { useLogs } from "../stores/logs";
import { useSessions } from "../stores/sessions";
import { useSql } from "../stores/sql";
import { useTabs, type Tab } from "../stores/tabs";
import { useFinalShutdown } from "./finalShutdown";

/**
 * Closing a server tab frees everything for that server: terminals, SFTP, edit watchers, buffers, lease.
 * Uncommitted SQL changes in the tab (database tab or a server's Database view) and unsaved files
 * in its Editor are asked about first.
 */
export async function closeTab(tab: Tab): Promise<boolean> {
  if ((tab.kind === "server" || tab.kind === "computer") && !(await settleEditor(tab.hostId, "closing this tab"))) return false;
  const keys = tab.kind === "db" ? [tab.id] : (tab.kind === "server" || tab.kind === "computer") ? [sqlKeyForHost(tab.hostId)] : [];
  if (!(await allowDatabaseSessionClose(databaseSessionsForTabs(keys)))) return false;
  if (keys.length && !(await settleTransactions(openTransactions(keys), "closing this tab"))) return false;
  useTabs.getState().close(tab.id);
  if (tab.kind === "local") terminalRegistry.disposeHost(tab.id);
  if (tab.kind === "db") tabPasswords.delete(tab.id); // the tab's session closes when it unmounts
  if ((tab.kind === "server" || tab.kind === "computer")) {
    terminalRegistry.disposeHost(tab.hostId);
    if (tab.kind === "server") void api.sftpClose(tab.hostId);
    if (tab.kind === "computer") tabPasswords.delete(sqlKeyForHost(COMPUTER_ID));
    useFiles.getState().forget(tab.hostId);
    useDocker.getState().forget(tab.hostId);
    useLogs.getState().forgetHost(tab.hostId);
    forgetEditor(tab.hostId);
    if (tab.kind === "server") void useSessions.getState().detach(tab.hostId);
  }
  return true;
}

const runningDatabaseSessions = () => Object.values(useDatabaseFiles.getState().jobs)
  .filter((job) => job.state === "running").map((job) => job.session_id);

const queryRunning = () => Object.values(useSql.getState().runs).some((query) => !query.finished);

let shuttingDown = false;

export async function requestAppShutdown(
  action: "closing Rookery" | "updating Rookery",
  finish: () => Promise<void>,
  reviewRestart?: () => Promise<boolean>,
): Promise<boolean> {
  if (shuttingDown || useFinalShutdown.getState().active) return false;
  shuttingDown = true;
  try {
    const { status, pinSkipped } = useVault.getState();
    const locked = needsLockScreen(status, pinSkipped);
    const sameWorkspace = () => useVault.getState().status === status && useVault.getState().pinSkipped === pinSkipped;
    if (locked) {
      // A locked workspace cannot present a decision safely.
      if (reviewRestart) return false;
      if (dirtyDocs().length || openTransactions().length || runningDatabaseSessions().length || queryRunning()) {
        useVault.setState({ closeRequiresUnlock: true });
        return false;
      }
      return await finishShutdown(action, finish, sameWorkspace, () => dirtyDocs().length > 0 || openTransactions().length > 0);
    }
    if (!(await allowDatabaseSessionClose(runningDatabaseSessions())) || !sameWorkspace()) return false;
    if (queryRunning()) {
      await askConfirm({
        title: "Database query is running",
        body: "Wait for the query to finish or cancel it before closing Rookery.",
        confirmLabel: "Keep Rookery open",
      });
      return false;
    }
    if (reviewRestart && !(await reviewRestart())) return false;
    if (!sameWorkspace()) return false;

    const reviewed = new Map(dirtyDocs().map((doc) => [doc.key, { doc, text: stateOf(doc.key)?.doc }]));
    if (!(await settleEditor(null, action)) || !sameWorkspace()) return false;
    const transactions = openTransactions();
    if (!(await settleTransactions(transactions, action)) || !sameWorkspace()) return false;
    const newlyDirty = () => dirtyDocs().some((doc) => {
      const before = reviewed.get(doc.key);
      return !before || before.doc !== doc || before.text !== stateOf(doc.key)?.doc;
    });
    return await finishShutdown(action, finish, sameWorkspace, () =>
      newlyDirty() || openTransactions().some((transaction) => !transactions.includes(transaction)));
  } finally {
    shuttingDown = false;
  }
}

async function finishShutdown(
  action: "closing Rookery" | "updating Rookery",
  finish: () => Promise<void>,
  sameWorkspace: () => boolean,
  workChanged: () => boolean,
): Promise<boolean> {
  useFinalShutdown.setState({ active: true });
  let complete = false;
  try {
    const nativeWork = hasPendingNativeWork() || await api.shutdownHasWork(action === "updating Rookery");
    if (!sameWorkspace()) return false;
    if (!nativeWork && !workChanged() && !runningDatabaseSessions().length && !queryRunning()) {
      await finish();
      complete = true;
      return true;
    }
  } finally {
    if (!complete) useFinalShutdown.setState({ active: false });
  }
  const { status, pinSkipped } = useVault.getState();
  if (needsLockScreen(status, pinSkipped)) {
    useVault.setState({ closeRequiresUnlock: true });
  } else {
    await askConfirm({
      title: "Work changed during review",
      body: "Review the latest changes and running operations before trying again.",
      confirmLabel: "Keep Rookery open",
    });
  }
  return false;
}

export async function requestWindowClose(destroy: () => Promise<void>) {
  await requestAppShutdown("closing Rookery", destroy);
}

/** Lock from the button / shortcut: ask about uncommitted SQL changes first (auto-lock can't ask). */
export async function lockApp() {
  if (!(await settleTransactions(openTransactions(), "locking"))) return;
  await useVault.getState().lock();
}

/**
 * Unsaved files in the Editor (one server, or all): "Show them" goes to the first one and stops,
 * "Don't save" goes on. Returns true to go on.
 */
export async function settleEditor(hostId: string | null, action: string): Promise<boolean> {
  const dirty = dirtyDocs(hostId ?? undefined);
  if (dirty.length === 0) return true;
  const list = dirty.map((d) => `• ${d.realPath}`).join("\n");
  const c = await askChoice({
    title: dirty.length === 1 ? "A file has unsaved changes" : `${dirty.length} files have unsaved changes`,
    body: `${list}\n\nBefore ${action}: look at them (and save), or drop the changes?`,
    choices: [
      { id: "discard", label: "Don't save", variant: "danger" },
      { id: "show", label: "Show them", variant: "primary" },
    ],
  });
  if (c === "discard") return true;
  if (c === "show") {
    const d = dirty[0];
    const tabs = useTabs.getState();
    const t = tabs.tabs.find((x) => (x.kind === "server" || x.kind === "computer") && x.hostId === d.hostId);
    if (t) tabs.activate(t.id);
    tabs.setView(d.hostId, "editor");
    useEditor.getState().activate(d.hostId, d.key);
  }
  return false;
}

/** Host id of the active tab if it is a server tab. */
export function activeServerHostId(): string | null {
  const { tabs, activeTabId } = useTabs.getState();
  const t = tabs.find((x) => x.id === activeTabId);
  return t?.kind === "server" || t?.kind === "computer" ? t.hostId : null;
}

export function cycleTab(dir: 1 | -1) {
  const { tabs, activeTabId, activate } = useTabs.getState();
  if (tabs.length < 2) return;
  const i = tabs.findIndex((t) => t.id === activeTabId);
  activate(tabs[(i + dir + tabs.length) % tabs.length].id);
}
