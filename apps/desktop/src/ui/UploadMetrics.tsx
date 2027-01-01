import { useEffect, useState } from "react";
import { useHosts } from "../stores/hosts";
import { useSessions } from "../stores/sessions";
import { UPLOAD_RATE_STALE_MS, type UploadSample } from "../stores/uploadProgress";
import { bytes, rate } from "./format";

export function uploadPercent(sent: number, total: number): number {
  return total > 0 ? Math.min(100, Math.floor((100 * sent) / total)) : 0;
}

export function useUploadPauseLabel(hostId: string, retryAttempt?: number | null, checkingImages = false): string {
  const session = useSessions((s) => s.byHost[hostId]);
  const attaching = useSessions((s) => s.attaching[hostId]);
  const autoRetry = useHosts((s) => session?.state === "error" && retryAttempt && s.hostById(hostId)?.auto_reconnect);
  const prefix = checkingImages ? "Image check" : "Paused";
  if (!attaching && !autoRetry && (session?.state === "error" || session?.state === "idle")) {
    return `${prefix} · reconnect to resume`;
  }
  if (session?.state === "reconnecting" && session.reconnect_attempt) {
    return `${prefix} · reconnecting · attempt ${session.reconnect_attempt}`;
  }
  const retry = retryAttempt ? `${checkingImages ? "image check" : "upload"} retry ${retryAttempt}` : null;
  if (attaching || session?.state === "connecting" || session?.state === "reconnecting") {
    return retry ? `${prefix} · reconnecting · ${retry}` : `${prefix} · reconnecting`;
  }
  if (checkingImages) return retry ? `Docker · ${retry}` : "Checking Docker for imported images…";
  return `Paused · ${retry ?? "waiting for server"}`;
}

function uploadDuration(seconds: number): string {
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function UploadMetrics({ hostId, sent, total, sample, direction = "upload" }: {
  hostId: string;
  sent: number;
  total: number;
  sample?: UploadSample;
  direction?: "upload" | "download";
}) {
  const session = useSessions((s) => s.byHost[hostId]?.state);
  const [expired, setExpired] = useState<UploadSample>();
  const measuredRate = sample?.bytesPerSecond;
  useEffect(() => {
    if (!sample || !measuredRate) return;
    const remaining = sample.at + UPLOAD_RATE_STALE_MS - performance.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setExpired(sample), remaining);
    return () => clearTimeout(timer);
  }, [sample, measuredRate]);

  const fresh = sample && sample !== expired && performance.now() - sample.at < UPLOAD_RATE_STALE_MS;
  const showEstimate = fresh && (!session || session === "connected") && !!measuredRate && sent < total;
  return (
    <span className="block min-w-0 tabular-nums text-muted">
      {uploadPercent(sent, total)}% · {bytes(sent)} / {bytes(total)}
      {showEstimate && ` · ${rate(measuredRate)} · About ${uploadDuration((total - sent) / measuredRate)} left to ${direction}`}
    </span>
  );
}
