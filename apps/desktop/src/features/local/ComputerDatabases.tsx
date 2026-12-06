import { allowDatabaseSessionClose, databaseSessionsForTabs } from "../sql/jobGuard";
import { useEffect, useState } from "react";
import { Database, Plus, RefreshCw, X } from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import type { DbConnection } from "../../ipc/bindings/DbConnection";
import type { LocalDb } from "../../ipc/bindings/LocalDb";
import { useTabs } from "../../stores/tabs";
import { useSql } from "../../stores/sql";
import { Button, EnvTag } from "../../ui/primitives";
import { DbTab, tabPasswords } from "../sql/DbTab";
import { useConnDialog } from "../sql/connDialog";
import { sqlKeyForHost } from "../sql/registry";
import { detectedConnection, isLocalAddress } from "../sql/shortcuts";
import { openTransactions, settleTransactions } from "../sql/txGuard";
import { COMPUTER_ID } from "./target";

export const isLocalConnection = (connection: DbConnection) =>
  connection.via === "direct" && isLocalAddress(connection.address);
const tabId = sqlKeyForHost(COMPUTER_ID);

export function ComputerDatabases({
  visible,
  requestsActive,
}: {
  visible: boolean;
  requestsActive: boolean;
}) {
  const connections = useSql((s) => s.conns);
  const prefill = useSql((s) => s.serverPrefill[COMPUTER_ID]);
  const [selected, setSelected] = useState<DbConnection | null>(null);
  const [detected, setDetected] = useState<LocalDb[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanVersion, setScanVersion] = useState(0);
  const showingConnections = selected === null;
  useEffect(() => {
    if (!requestsActive || !showingConnections) return;
    let cancelled = false;
    setScanning(true);
    setScanError(null);
    queueMicrotask(() => {
      if (cancelled) return;
      void api.sqlDetectLocal().then(
        (found) => { if (!cancelled) setDetected(found); },
        (error) => { if (!cancelled) setScanError(asCoreError(error).message); },
      ).finally(() => { if (!cancelled) setScanning(false); });
    });
    return () => { cancelled = true; };
  }, [requestsActive, scanVersion, showingConnections]);

  const saved = connections.filter(isLocalConnection);
  const unsaved = detected.filter((db) => !saved.some((connection) =>
    connection.engine === db.engine && connection.port === db.port &&
    ["127.0.0.1", "localhost"].includes(connection.address.trim().toLowerCase()),
  ));
  const pick = async (connection: DbConnection | null) => {
    if (!(await allowDatabaseSessionClose(databaseSessionsForTabs([tabId])))) return;
    if (
      !(await settleTransactions(
        openTransactions([tabId]),
        "switching local databases",
      ))
    )
      return;
    tabPasswords.delete(tabId);
    if (connection && !isLocalConnection(connection)) {
      useTabs
        .getState()
        .openDb({ kind: "saved", id: connection.id }, connection.name);
      return;
    }
    setSelected(connection);
  };
  useEffect(() => {
    if (!requestsActive || !prefill) return;
    useSql.getState().setServerPrefill(COMPUTER_ID, null);
    useConnDialog
      .getState()
      .open(
        {
          prefill: {
            name: prefill.name,
            via: "direct",
            host_id: null,
            address: prefill.address,
            port: prefill.port,
            engine: prefill.engine,
            username: prefill.user,
            database: prefill.database,
            ssl_mode: "disable",
          },
        },
        (connection) => void pick(connection),
      );
  }, [requestsActive, prefill]);
  return (
    <div className="flex h-full flex-col bg-bg">
      <div className="flex items-center gap-3 border-b border-line bg-panel px-4 py-2">
        <Database size={15} className="text-muted" />
        <span className="font-semibold">Local databases</span>
        {selected && (
          <>
            <span className="text-muted">{selected.name}</span>
            <Button className="ml-auto h-7" onClick={() => void pick(null)}>
              <X size={12} /> Connections
            </Button>
          </>
        )}
        {!selected && (
          <>
            <Button className="ml-auto" disabled={!requestsActive || scanning} onClick={() => setScanVersion((version) => version + 1)}>
              <RefreshCw size={13} className={scanning ? "animate-spin" : ""} /> Scan again
            </Button>
            <Button
              disabled={!requestsActive}
              onClick={() =>
                useConnDialog
                  .getState()
                  .open(
                    {
                      prefill: {
                        via: "direct",
                        host_id: null,
                        address: "127.0.0.1",
                        ssl_mode: "disable",
                      },
                    },
                    (connection) => void pick(connection),
                  )
              }
            >
              <Plus size={13} /> Add connection
            </Button>
          </>
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        {selected ? (
          <DbTab
            key={selected.id}
            tab={{
              id: tabId,
              kind: "db",
              target: { kind: "saved", id: selected.id },
              title: selected.name,
            }}
            active={visible}
            requestsActive={requestsActive}
          />
        ) : (
          <div className="h-full overflow-auto">
            <div className="mx-auto flex max-w-3xl flex-col gap-3 p-5">
              {saved.map((connection) => (
                <button
                  key={connection.id}
                  disabled={!requestsActive}
                  onClick={() => void pick(connection)}
                  className="flex items-center gap-3 rounded-xl border border-line bg-panel p-4 text-left hover:bg-panel2"
                >
                  <Database size={17} className="text-accent" />
                  <span className="flex-1">
                    <b>{connection.name}</b>
                    <span className="ml-3 text-xs text-muted">
                      {connection.engine} · {connection.address}:{connection.port}
                    </span>
                  </span>
                  <EnvTag env={connection.env_label} />
                </button>
              ))}
              {unsaved.map((db) => (
                <button
                  key={db.port}
                  type="button"
                  disabled={!requestsActive}
                  onClick={() => useConnDialog.getState().open({ prefill: detectedConnection(db) }, (connection) => void pick(connection))}
                  className="flex items-center gap-3 rounded-xl border border-line bg-panel p-4 text-left hover:bg-panel2"
                >
                  <Database size={17} className="shrink-0 text-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold">{db.product}</span>
                    <span className="ml-3 font-mono text-xs text-muted">localhost:{db.port}</span>
                    {db.container && <span className="block truncate text-xs text-muted">{db.container}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-accent">Set up</span>
                </button>
              ))}
              {scanning && <p role="status" className="m-0 text-muted">Looking for local databases…</p>}
              {scanError && <p role="alert" className="m-0 text-bad">Could not scan for local databases. {scanError}</p>}
              {!scanning && !scanError && saved.length === 0 && unsaved.length === 0 && (
                <p className="m-0 text-muted">No local databases found. Start MySQL or PostgreSQL and scan again, or add a connection manually.</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
