import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import * as api from "./api";

export function Metrics({ sample: m }: { sample?: api.MetricsSample | null }) {
  if (!m) return null;
  const values = {
    CPU: m.cpu_pct,
    RAM: m.ram_total_bytes
      ? (100 * m.ram_used_bytes) / m.ram_total_bytes
      : null,
    Disk: m.disk_pct,
  };
  return (
    <div className="metrics">
      {Object.entries(values).map(([name, v]) => (
        <div key={name}>
          {name} <b>{v == null ? "—" : Math.round(v) + "%"}</b>
          {v != null && <progress aria-label={name} value={v} max={100} />}
        </div>
      ))}
    </div>
  );
}
export function Health({
  host,
  seconds,
  onProblem,
}: {
  host: api.Host;
  seconds: number;
  onProblem: (e: unknown) => void;
}) {
  const [sample, setSample] = useState<api.MetricsSample>();
  const [history, setHistory] = useState<number[]>([]);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let live = true,
      id: string | undefined,
      off: (() => void) | undefined;
    const stop = () => {
      live = false;
      off?.();
      if (id) void api.unwatch(id).catch(() => {});
    };
    async function start() {
      const unsubscribe = await listen<api.CoreEvent>(
        "core",
        ({ payload: e }) => {
          if (!live) return;
          if (e.type === "metrics" && e.host_id === host.id) {
            setSample(e.sample);
            const v = e.sample.cpu_pct;
            if (v != null)
              setHistory((old) => [
                ...old.slice(1 - Math.ceil(180 / seconds)),
                v,
              ]);
          } else if (
            (e.type === "collector_error" &&
              e.host_id === host.id &&
              e.source === "metrics") ||
            (id &&
              e.type === "session" &&
              e.info.host_id === host.id &&
              e.info.state === "error") ||
            e.type === "events_lost"
          ) {
            setFailure(
              e.type === "collector_error"
                ? e.message
                : "Connection interrupted. Reconnect to resume.",
            );
            stop();
          }
        },
      );
      if (!live) {
        unsubscribe();
        return;
      }
      off = unsubscribe;
      id = await api.watch(host.id, seconds);
      if (!live) void api.unwatch(id).catch(() => {});
    }
    void start().catch((e) => {
      if (live) {
        stop();
        setFailure("Health unavailable. Reconnect to retry.");
        onProblem(e);
      }
    });
    return stop;
  }, [host.id, seconds]);
  return (
    <section className="card">
      <div className="bar">
        <span>
          {failure
            ? sample
              ? "Last reading"
              : "Offline"
            : sample
              ? "Live · " + seconds + "s"
              : "Connecting…"}
        </span>
        {sample && (
          <span>
            Up {Math.floor(sample.uptime_s / 3600)}h{" "}
            {Math.floor(sample.uptime_s / 60) % 60}m
          </span>
        )}
      </div>
      {sample && (
        <>
          <p>CPU · Last 3 minutes</p>
          <svg
            className="graph"
            viewBox="0 0 320 104"
            role="img"
            aria-label="CPU history"
          >
            <path
              d="M0 25H320 M0 50H320 M0 75H320 M0 100H320"
              stroke="var(--line)"
            />
            <polyline
              points={history
                .map((v, i) =>
                  [
                    318 - ((history.length - 1 - i) * seconds * 316) / 180,
                    101 - v,
                  ].join(","),
                )
                .join(" ")}
              fill="none"
              stroke="var(--blue)"
              strokeWidth="2"
            />
            {history.length > 0 && (
              <circle
                cx={318}
                cy={101 - history[history.length - 1]}
                r={2}
                fill="var(--blue)"
              />
            )}
          </svg>
          <Metrics sample={sample} />
          <p>
            In {rate(sample.net_rx_bps)} · Out {rate(sample.net_tx_bps)}
          </p>
        </>
      )}
      {failure && <p role="alert">{failure}</p>}
    </section>
  );
}
function rate(bytes: number | null) {
  return bytes === null ? "—" : (bytes / 1024).toFixed(1) + " KiB/s";
}
