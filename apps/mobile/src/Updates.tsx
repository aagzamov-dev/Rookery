import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Download } from "lucide-react";
import { version } from "../../../crates/rookery-tauri/tauri.android.conf.json";

type Update = { version: string; notes: string; digest: string };
const prefix = "android-v";
const endpoint =
  "https://api.github.com/repos/aagzamov-dev/Rookery/releases?per_page=50";

function order(value: string) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})(-beta)?$/.exec(value);
  if (!match) return -1;
  return (
    (+match[1] * 1000000 + +match[2] * 1000 + +match[3]) * 2 +
    (match[4] ? 0 : 1)
  );
}

function isAndroid(
  value: unknown,
): value is { tag_name: string; assets?: unknown; body?: unknown } {
  return (
    !!value &&
    typeof value === "object" &&
    "draft" in value &&
    value.draft === false &&
    "tag_name" in value &&
    typeof value.tag_name === "string" &&
    value.tag_name.startsWith(prefix) &&
    order(value.tag_name.slice(prefix.length)) >= 0
  );
}

async function discover(signal: AbortSignal) {
  for (let page = 1; ; page++) {
    const response = await fetch(endpoint + "&page=" + page, {
      signal,
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw Error();
    const releases: unknown = await response.json();
    if (!Array.isArray(releases)) throw Error();
    if (releases.length < 50 || releases.some(isAndroid))
      return latestAndroid(releases);
  }
}

export function latestAndroid(releases: unknown): Update | undefined {
  if (!Array.isArray(releases)) throw Error();
  const release = releases
    .filter(isAndroid)
    .sort(
      (a, b) =>
        order(b.tag_name.slice(prefix.length)) -
        order(a.tag_name.slice(prefix.length)),
    )[0];
  if (!release) return;
  const candidate = release.tag_name.slice(prefix.length);
  if (order(candidate) <= order(version)) return;
  const apk =
    Array.isArray(release.assets) &&
    release.assets.find(
      (asset: unknown) =>
        asset &&
        typeof asset === "object" &&
        "name" in asset &&
        asset.name === "Rookery-arm64.apk",
    );
  if (
    typeof apk?.digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(apk.digest)
  )
    throw Error();
  return {
    version: candidate,
    digest: apk.digest.slice(7),
    notes: typeof release.body === "string" ? release.body.slice(0, 4000) : "",
  };
}

let lastCheck = 0;
let cached: Update | undefined;

export function useUpdates(automatic: boolean) {
  const [update, setUpdate] = useState(cached);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  async function check() {
    setBusy(true);
    setStatus("Checking GitHub…");
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15000);
    try {
      cached = await discover(controller.signal);
      lastCheck = Date.now();
      setUpdate(cached);
      setStatus("");
    } catch {
      setStatus("Could not check GitHub. Try again later.");
    } finally {
      window.clearTimeout(timer);
      setBusy(false);
    }
  }
  useEffect(() => {
    if (automatic && Date.now() - lastCheck >= 6 * 60 * 60 * 1000) void check();
  }, [automatic]);
  async function install() {
    if (!update) return;
    setBusy(true);
    setStatus("Downloading and verifying APK…");
    try {
      const result = await invoke<string>("install_update", {
        version: update.version,
        digest: update.digest,
      });
      setStatus(
        result === "permission"
          ? "Allow installs from Rookery in Android Settings, then tap Download and install again."
          : "Confirm installation in Android.",
      );
    } catch {
      setStatus(
        "Could not download or verify this update. Check for updates and try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return { update, status, busy, check, install };
}

export function Updates({
  state,
  automatic,
  onAutoChange,
  hasShells,
}: {
  state: ReturnType<typeof useUpdates>;
  automatic: boolean;
  onAutoChange: (enabled: boolean) => void;
  hasShells: boolean;
}) {
  const { update, status, busy, check, install } = state;
  return (
    <section className="card">
      <h2>
        <Download /> App updates
      </h2>
      <p>Rookery {version} · Android</p>
      <label className="bar">
        Check GitHub after unlock
        <input
          type="checkbox"
          aria-label="Automatic update checks"
          checked={automatic}
          onChange={(e) => onAutoChange(e.target.checked)}
        />
      </label>
      {update && (
        <>
          <b>Rookery {update.version} available</b>
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {update.notes}
          </p>
          {hasShells && <p>Close open shells before installing.</p>}
          <button disabled={busy || hasShells} onClick={install}>
            Download and install
          </button>
        </>
      )}
      <p role="status">
        {status ||
          (!update && lastCheck > 0 && "No newer Android release found.")}
      </p>
      <button disabled={busy} onClick={check}>
        Check for updates
      </button>
    </section>
  );
}
