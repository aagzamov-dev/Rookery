import { useBack } from "./back";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Container } from "../../desktop/src/ipc/bindings/Container";
import type { ContainerStats } from "../../desktop/src/ipc/bindings/ContainerStats";
import { unwatch, type CoreEvent, type Host } from "./api";

type Action = "start" | "stop" | "restart";
export function Operations({
  host,
  docker,
  container,
  logs,
}: {
  host: Host;
  docker: boolean;
  container?: Container;
  logs: (c: Container) => void;
}) {
  const [list, setList] = useState<Container[]>();
  const [stats, setStats] = useState<ContainerStats[]>([]);
  const [confirm, setConfirm] = useState<{
    target: Container;
    action: Action;
  }>();
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [paused, setPaused] = useState(false);
  const [failure, setFailure] = useState("");
  const [retry, setRetry] = useState(0);
  useBack(
    !!confirm,
    () => {
      if (!busy) setConfirm(undefined);
    },
    true,
  );
  const out = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (paused) return;
    let done = false;
    const ids: string[] = [];
    let off: (() => void) | undefined;
    const stream = container ? "docker:" + container.id : "journal";
    const release = (id: string) => void unwatch(id).catch(() => {});
    function stop() {
      if (done) return;
      done = true;
      off?.();
      ids.forEach(release);
    }
    function fail(reason: string) {
      if (!done) {
        setFailure(reason);
        stop();
      }
    }
    async function start() {
      const unsubscribe = await listen<CoreEvent>("core", ({ payload: e }) => {
        if (done) return;
        if (e.type === "events_lost")
          return fail("Updates interrupted. Reconnect to resume.");
        if (!("host_id" in e) || e.host_id !== host.id) return;
        if (docker) {
          if (e.type === "docker_list") {
            if (e.error) return fail(e.error);
            setList(e.containers);
          }
          if (e.type === "docker_stats") setStats(e.stats);
        } else if ("stream" in e && e.stream === stream) {
          if (e.type === "log_lines")
            setLines((old) =>
              old
                .concat(e.lines.slice(-500).map((l) => l.slice(0, 4096)))
                .slice(-500),
            );
          if (e.type === "log_ended") fail(e.reason || "Stream ended");
        }
        if (
          e.type === "collector_error" &&
          e.source ===
            (docker ? "docker" : container ? "docker.logs" : "system.journal")
        )
          fail(e.message);
      });
      if (done) {
        unsubscribe();
        return;
      }
      off = unsubscribe;
      for (const source of docker
        ? ["docker", "docker.stats"]
        : [container ? "docker.logs" : "system.journal"]) {
        const id = await invoke<string>("watch_operations", {
          hostId: host.id,
          source,
          container: container?.id ?? null,
        });
        if (done) {
          release(id);
          return;
        }
        ids.push(id);
      }
    }
    void start().catch((e) => fail(e.message || "Cannot connect"));
    return stop;
  }, [host.id, docker, container?.id, paused, retry]);
  useEffect(() => {
    if (!paused && out.current)
      out.current.scrollTop = out.current.scrollHeight;
  }, [lines, paused, query]);
  function reconnect() {
    setFailure("");
    setLines([]);
    setList(undefined);
    setStats([]);
    setPaused(false);
    setRetry((n) => n + 1);
  }
  async function apply() {
    if (!confirm || busy) return;
    setBusy(true);
    try {
      await invoke("container_action", {
        hostId: host.id,
        container: confirm.target.id,
        action: confirm.action,
        confirmed: true,
      });
      reconnect();
    } catch (e) {
      setFailure(
        (e as Error).message ||
          "Action failed. Check the container before retrying.",
      );
    } finally {
      setBusy(false);
      setConfirm(undefined);
    }
  }
  const text = lines
    .filter((l) => l.toLowerCase().includes(query.toLowerCase()))
    .join("\n");
  return (
    <>
      <p>
        {host.env_label === "prod" && <small>PROD</small>} {host.name} ·{" "}
        {container?.name || host.address}
      </p>
      {failure && (
        <>
          <p role="alert">{failure}</p>
          <button onClick={reconnect}>Reconnect</button>
        </>
      )}
      {docker ? (
        <>
          {!failure && !list && <p>Loading containers…</p>}
          {list?.length === 0 && <p>No containers</p>}
          {list?.map((c) => {
            const stat = stats.find((s) => s.id === c.id || s.name === c.name);
            return (
              <article className="card" key={c.id}>
                <h2>{c.name}</h2>
                <p>
                  {c.image} · {c.status || c.state}
                </p>
                {stat && (
                  <p>
                    CPU {stat.cpu_pct.toFixed(1)}% · RAM {stat.mem_usage}
                  </p>
                )}
                <div className="bar">
                  <button onClick={() => logs(c)}>Logs</button>
                  {(c.state === "running"
                    ? (["restart", "stop"] as const)
                    : c.state === "exited" || c.state === "created"
                      ? (["start"] as const)
                      : []
                  ).map((action) => (
                    <button
                      key={action}
                      disabled={busy || !!failure}
                      className={action === "stop" ? "danger" : ""}
                      onClick={() => setConfirm({ target: c, action })}
                    >
                      {action[0].toUpperCase() + action.slice(1)}
                    </button>
                  ))}
                </div>
              </article>
            );
          })}
          {confirm && (
            <div className="overlay">
              <section className="sheet" role="dialog" aria-modal="true">
                <h2>
                  {confirm.action[0].toUpperCase() + confirm.action.slice(1)}{" "}
                  {confirm.target.name} on {host.name}?
                </h2>
                <p>
                  {host.env_label === "prod" ? "Production · " : ""}
                  {host.address} · {confirm.target.id}
                </p>
                <div className="bar">
                  <button disabled={busy} onClick={() => setConfirm(undefined)}>
                    Cancel
                  </button>
                  <button
                    className="danger"
                    disabled={busy || !!failure}
                    onClick={apply}
                  >
                    Confirm {confirm.action}
                  </button>
                </div>
              </section>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="bar">
            <input
              type="search"
              aria-label="Search logs"
              placeholder="Search logs"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button onClick={paused ? reconnect : () => setPaused(true)}>
              {paused ? "Resume" : "Pause"}
            </button>
          </div>
          <pre ref={out} className="log-output">
            {text ||
              (query
                ? "No matching events"
                : paused
                  ? "Paused"
                  : "Waiting for events…")}
          </pre>
          <p>Latest 500 lines · Resume reloads recent logs</p>
        </>
      )}
    </>
  );
}
