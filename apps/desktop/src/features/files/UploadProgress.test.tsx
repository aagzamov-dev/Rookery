// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { useImageImports } from "../../stores/docker";
import { useFiles } from "../../stores/files";
import { emptyHost, useHosts } from "../../stores/hosts";
import { useSessions } from "../../stores/sessions";
import { ImageImportStatus } from "../docker/DockerTools";
import { TransfersStrip } from "./TransfersStrip";

vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), revealItemInDir: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));

const hostId = "test-server";
const id = "large-upload";
const total = 10 * 1024 ** 3;
const mib = 1024 ** 2;
type Stage = "preparing" | "uploading" | "paused" | "resuming" | "verifying" | "finishing" | "cancelled";

function file(stage: Stage, bytes: number, retry_attempt?: number) {
  const transfer = {
    id, host_id: hostId, name: "large-file", remote: "/tmp/large-file", upload: true, bytes, total, error: null,
    state: stage === "paused" || stage === "verifying" || stage === "cancelled" ? stage : "running" as const,
    upload_phase: stage === "finishing" ? "publishing" : stage,
    retry_attempt,
  };
  useFiles.getState().setTransfer(transfer);
}

function archive(stage: Stage, bytes: number, retry_attempt?: number) {
  const job = {
    id, host_id: hostId, path: "/tmp/large-archive.tar", bytes, total, loaded: [], expected: [], error: null, note: null,
    state: stage === "cancelled" ? "cancelled" : "running",
    phase: stage === "preparing" ? "checking" : stage === "verifying" ? "verifying_upload" : stage === "finishing" ? "loading" : stage,
    retry_attempt,
  };
  useImageImports.getState().received(job);
}

const flows = [
  { name: "Files", row: <TransfersStrip hostId={hostId} />, receive: file, cancel: "transferCancel", prepare: /Preparing upload/, finish: /Publishing upload/ },
  { name: "Docker", row: <ImageImportStatus hostId={hostId} />, receive: archive, cancel: "dockerImagesImportCancel", prepare: /Checking large-archive.tar/, finish: /Loading archive into Docker/ },
] as const;

describe.each(flows)("$name upload progress", ({ row, receive, cancel, prepare, finish }) => {
  let element: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const session = { host_id: hostId, latency_ms: 1, leases: 1, error: null };
  const text = () => element.textContent;
  const progress = () => element.querySelector('[role="progressbar"]');

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    useSessions.setState({ byHost: { [hostId]: { ...session, state: "connected" } } });
    element = document.createElement("div");
    root = createRoot(element);
    await act(async () => root.render(row));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    useFiles.setState({ transfers: {} });
    useImageImports.setState({ jobs: {} });
    useSessions.setState({ byHost: {} });
    useHosts.setState({ hosts: [] });
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the byte count and estimates remaining time for slow, large uploads, then expires stale estimates", async () => {
    await act(async () => receive("preparing", 0));
    expect(text()).toMatch(prepare);
    await act(async () => receive("uploading", 5 * 1024 ** 3));
    expect(text()).toContain("50% · 5.0 GB / 10 GB");
    expect(progress()?.getAttribute("aria-valuenow")).toBe("50");
    expect(text()).not.toContain("/s");

    await act(async () => {
      vi.advanceTimersByTime(6000);
      receive("uploading", 5 * 1024 ** 3 + mib);
    });
    expect(text()).toMatch(/171 KB\/s · About \d+h \d+m left to upload/);
    await act(async () => {
      vi.advanceTimersByTime(1000);
      receive("uploading", 5 * 1024 ** 3 + mib);
      vi.advanceTimersByTime(4000);
    });
    expect(text()).not.toContain("/s");
    expect(text()).not.toContain("left to upload");
    expect(progress()?.getAttribute("aria-valuenow")).toBe("50");

    await act(async () => receive("verifying", total));
    expect(text()).toMatch(/Verifying upload/);
    expect(text()).not.toMatch(/Done|Imported|left to upload/);
    await act(async () => receive("finishing", total));
    expect(text()).toMatch(finish);
    expect(text()).not.toMatch(/Done|Imported|left to upload/);
  });

  it("distinguishes a scheduled connection retry from a manual reconnect", async () => {
    const host = { ...emptyHost(null), id: hostId };
    await act(async () => {
      useHosts.setState({ hosts: [host] });
      useSessions.getState().setInfo({ ...session, state: "error" });
      receive("paused", 0, 2);
    });
    expect(text()).toContain("upload retry 2");
    expect(text()).not.toContain("reconnect to resume");
    await act(async () => useHosts.setState({ hosts: [{ ...host, auto_reconnect: false }] }));
    expect(text()).toContain("reconnect to resume");
  });

  it("shows a leftover staging path alongside successful completion", async () => {
    const warning = "Temporary file may remain at /tmp/rookery.part";
    await act(async () => {
      receive("finishing", total);
      if (receive === archive) {
        useImageImports.getState().received({ ...useImageImports.getState().jobs[id], state: "done", phase: "", note: warning });
      } else {
        useFiles.getState().setTransfer({ ...useFiles.getState().transfers[id], state: "done", error: warning });
      }
    });
    expect(text()).toContain(warning);
    expect(text()).toMatch(/Done|Docker load finished/);
    expect(progress()).toBeNull();
  });

  if (receive === archive) {
    it("keeps Stop waiting while the Docker image check reconnects and retries", async () => {
      await act(async () => {
        archive("finishing", total);
        const job = useImageImports.getState().jobs[id];
        useImageImports.getState().received({ ...job, phase: "verifying_images", retry_attempt: 2 });
      });
      expect(text()).toContain("image check retry 2");
      await act(async () => useSessions.getState().setInfo({ ...session, state: "reconnecting", reconnect_attempt: 3 }));
      expect(text()).toContain("reconnecting · attempt 3");
      expect(text()).toContain("Stop waiting");
      expect(text()).not.toContain("upload retry");
      expect(progress()).toBeNull();
    });
  }

  it("resets estimates through repeated disconnects and keeps cancel available", async () => {
    const cancelUpload = vi.spyOn(api, cancel).mockResolvedValue(undefined);
    await act(async () => receive("uploading", 2 * mib));
    await act(async () => {
      vi.advanceTimersByTime(1000);
      receive("uploading", 3 * mib);
    });
    expect(text()).toContain("1.0 MB/s");
    await act(async () => {
      vi.advanceTimersByTime(1000);
      receive("uploading", 6 * mib);
    });
    expect(text()).toContain("2.0 MB/s");

    await act(async () => receive("paused", 6 * mib, 1));
    expect(text()).toContain("upload retry 1");
    expect(text()).not.toContain("/s");
    await act(async () => receive("resuming", 6 * mib));
    expect(text()).toContain("Resuming upload");
    await act(async () => receive("uploading", 7 * mib));
    expect(text()).not.toContain("/s");

    await act(async () => {
      vi.advanceTimersByTime(1000);
      receive("uploading", 8 * mib);
    });
    expect(text()).toContain("1.0 MB/s");
    // Two engine events can arrive before React renders either of them.
    await act(async () => {
      receive("paused", 8 * mib, 2);
      receive("uploading", 9 * mib);
    });
    expect(text()).not.toContain("/s");

    await act(async () => {
      useSessions.getState().setInfo({ ...session, state: "reconnecting" });
      receive("paused", 9 * mib, 2);
    });
    expect(text()).toContain("Paused · reconnecting · upload retry 2");
    await act(async () => useSessions.getState().setInfo({ ...session, state: "reconnecting", reconnect_attempt: 3 }));
    expect(text()).toContain("Paused · reconnecting · attempt 3");
    expect(text()).not.toContain("upload retry 2");
    await act(async () => receive("paused", 9 * mib));
    expect(text()).toContain("Paused · reconnecting");
    expect(text()).not.toContain("upload retry");
    await act(async () => useSessions.getState().setInfo({ ...session, state: "error" }));
    expect(text()).toContain("Paused · reconnect to resume");
    expect(text()).not.toContain("upload retry");
    await act(async () => [...element.querySelectorAll("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent) === "Cancel")?.click());
    expect(cancelUpload).toHaveBeenCalledWith(id);
    await act(async () => receive("cancelled", 9 * mib));
    expect(text()).toMatch(/upload cancelled|import cancelled|Cancelled/i);
    expect(progress()).toBeNull();
    expect(text()).not.toContain("left to upload");
  });
});
