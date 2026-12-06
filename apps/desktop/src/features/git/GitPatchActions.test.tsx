// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GitReview } from "../../ipc/bindings/GitReview";
import type { GitStatus } from "../../ipc/bindings/GitStatus";
import { gitKey, useGit } from "../../stores/git";
import { useGitPatch } from "../../stores/gitPatch";
import { useEditor } from "../../stores/editor";
import { COMPUTER_ID } from "../local/target";
import { GitPatchActions } from "./GitPatchActions";

const calls = vi.hoisted(() => ({
  start: vi.fn(), status: vi.fn(), review: vi.fn(), files: vi.fn(), diff: vi.fn(),
  apply: vi.fn(), cancel: vi.fn(), range: vi.fn(), export: vi.fn(), open: vi.fn(), save: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: calls.open, save: calls.save }));
vi.mock("../../ipc/api", () => ({
  api: {
    gitStatus: calls.status, gitPatchSource: (folder: string) => calls.status(COMPUTER_ID, folder), gitReviewStart: calls.start, gitReviewStatus: calls.review,
    gitReviewFiles: calls.files, gitReviewDiff: calls.diff, gitReviewApply: calls.apply,
    gitReviewCancel: calls.cancel, gitPatchRange: calls.range, gitPatchExport: calls.export,
  },
  asCoreError: (cause: unknown) => ({ message: String(cause) }),
}));
vi.mock("../editor/Dialogs", () => ({
  DiffView: ({ left, right }: { left: string; right: string }) => <output>{left} → {right}</output>,
}));

const oid = "a".repeat(40);
const tree = "b".repeat(40);
const tip = "c".repeat(40);
const file = { path: "compose.yml", old_path: null, status: "modified" as const, mode_changed: false };
const status: GitStatus = {
  root: "/deploy", branch: "main", head: { oid, tree, subject: "Deployed config", committed_at: 1_762_000_000 },
  upstream: null, ahead: 0, behind: 0, operation: null, files: [], branches: ["main"], remotes: [], stashes: [],
};
const patchRange = { base: oid, base_tree: tree, tip, tip_tree: "d".repeat(40), commit_count: 1, matched_by_tree: false };
const ready: GitReview = {
  id: "review-1", host_id: "server", host_name: "Production", production: true,
  root: "/deploy", branch: "main", base: oid, tip, source: patchRange,
  declared_base: null, requires_message: false, state: "ready", message: null,
  bytes: 20, total: 20, commits: [{ oid: tip, author: "Patch author", subject: "Update Compose", time: 1_762_000_000 }], files: [file],
};

let root: Root;
let container: HTMLDivElement;

function getButton(label: string) {
  const element = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.getAttribute("aria-label") === label || button.textContent?.trim() === label);
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}
async function click(label: string) {
  await act(async () => getButton(label).click());
}
async function type(label: string, value: string) {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
      ?? [...document.querySelectorAll("label")].find((field) => field.textContent === label)?.querySelector("input");
    if (!input) throw new Error(`Missing input: ${label}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function render(local = false, shown = true, disconnected = false, targetStatus = status) {
  await act(async () => root.render(<>
    <GitPatchActions hostId={local ? COMPUTER_ID : "server"} host="Production" status={local ? { ...targetStatus, root: "/local" } : targetStatus} shown={shown} disabled={disconnected} disconnected={disconnected} onNotice={() => {}} />
  </>));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  useGitPatch.setState({ reviews: {} });
  useGit.setState({ byHost: { [COMPUTER_ID]: { folders: ["/local"], selected: "/local", initialized: true } }, cache: {} });
  useEditor.setState({ byHost: {} });
  for (const fn of Object.values(calls)) fn.mockReset();
  calls.status.mockResolvedValue({ ...status, root: "/local" });
  calls.start.mockResolvedValue("review-1");
  calls.review.mockResolvedValue(ready);
  calls.diff.mockResolvedValue({ left: "before", right: "after", notice: null });
  calls.files.mockResolvedValue([file]);
  calls.apply.mockResolvedValue(undefined);
  calls.cancel.mockResolvedValue(undefined);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("reviews local HEAD, loads cumulative and commit diffs, and requires the exact production name", async () => {
  await render();
  await click("Compare with This computer…");
  await click("Review changes");
  expect(calls.start).toHaveBeenCalledWith("server", "/deploy", { kind: "compare", source_folder: "/local", source_tip: oid });
  expect(calls.diff).toHaveBeenCalledWith("review-1", null, 0);
  expect(document.querySelector("output")?.textContent).toContain("before → after");

  await click("Commits 1");
  expect(document.body.textContent).toContain("Patch author");
  const commit = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Update Compose"));
  await act(async () => commit!.click());
  expect(calls.files).toHaveBeenCalledWith("review-1", 0);
  expect(calls.diff).toHaveBeenCalledWith("review-1", 0, 0);

  await click("Apply to server branch");
  await type("Production server name", "production");
  expect(getButton("Confirm apply").disabled).toBe(true);
  expect(calls.apply).not.toHaveBeenCalled();

  await type("Production server name", "Production");
  await click("Confirm apply");
  expect(calls.apply).toHaveBeenCalledWith("review-1", "Production");
});

it("reopens an SSH-paused review without sending another patch", async () => {
  useGitPatch.getState().remember(gitKey("server", "/deploy"), { id: "review-1", input: { kind: "upload", path: "/tmp/change.patch", message: null } });
  calls.review.mockResolvedValue({ ...ready, state: "paused", bytes: 10 });
  await render(false, true, true);
  await click("Open patch review");
  expect(document.body.textContent).toContain("Waiting for SSH to resume");
  await click("Close");
  await render(false, false, true);
  expect(document.body.querySelector('[aria-label="Review server update"]')).toBeNull();
  await render(false, true, true);
  await click("Open patch review");
  expect(document.body.textContent).toContain("Waiting for SSH to resume");
  expect(calls.start).not.toHaveBeenCalled();
});

it("prompts for a plain patch's commit message after inspection", async () => {
  calls.open.mockResolvedValue("/tmp/compose.diff");
  calls.review.mockResolvedValueOnce({ ...ready, state: "failed", source: null, requires_message: true });
  calls.start.mockResolvedValueOnce("review-1").mockResolvedValueOnce("review-2");
  await render();
  await click("Upload patch…");
  await type("Patch commit message", "Update configuration");
  await click("Review changes");
  expect(calls.cancel).toHaveBeenCalledWith("review-1");
  expect(calls.start.mock.calls[1]).toEqual(["server", "/deploy", { kind: "upload", path: "/tmp/compose.diff", message: "Update configuration" }]);
});

it("pins the export to the previewed commit and base after choosing a path", async () => {
  calls.range.mockResolvedValue(patchRange);
  calls.save.mockResolvedValue("/tmp/update.patch");
  calls.export.mockResolvedValue(patchRange);
  await render(true);
  await click("Export patch…");
  await type("Base commit SHA", oid);
  await click("Preview export");
  expect(calls.range).toHaveBeenCalledWith("/local", oid, { commit: oid, tree: null });
  expect(document.body.textContent).toContain("1 commit");
  await click("Save patch…");
  expect(calls.export).toHaveBeenCalledWith("/local", tip, { commit: oid, tree }, "/tmp/update.patch");
});

it("blocks apply if an unsaved draft appears during confirmation", async () => {
  useGitPatch.getState().remember(gitKey("server", "/deploy"), { id: "review-1", input: { kind: "upload", path: "/tmp/compose.diff", message: null } });
  await render();
  await click("Open patch review");
  await click("Apply to server branch");
  await type("Production server name", "Production");
  const doc = useEditor.getState().put("server", {
    path: "/deploy/compose.yml", real_path: "/deploy/compose.yml", content: "local draft",
    version: { size: 11, mtime: 1, sha256: "test" }, eol: "lf", mixed_eol: false, bom: false,
    read_only: false, read_only_reason: null, owned: true, mode: "644", sudo: false,
  });
  useEditor.getState().patch(doc.key, { dirty: true });
  await click("Confirm apply");
  expect(calls.apply).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Save the unsaved drafts before applying the patch: compose.yml");
});

it("checks an interrupted apply after reconnect without applying again", async () => {
  useGitPatch.getState().remember(gitKey("server", "/deploy"), { id: "review-1", input: { kind: "upload", path: "/tmp/compose.diff", message: null } });
  calls.review.mockResolvedValue({ ...ready, state: "checking_apply" });
  await render(false, true, true);
  await click("Open patch review");
  expect(document.body.textContent).toContain("Checking apply result");
  expect([...document.querySelectorAll("button")].some((button) => button.textContent === "Cancel review")).toBe(false);

  calls.status.mockResolvedValue({ ...status, head: { ...status.head!, oid: tip } });
  calls.review.mockResolvedValue({ ...ready, state: "applied" });
  await render(false, true, false);
  expect(document.body.textContent).toContain(`Applied ${tip.slice(0, 12)} to main.`);
  expect(calls.status).toHaveBeenCalledWith("server", "/deploy");
  expect(calls.apply).not.toHaveBeenCalled();
});

it("clears approval across reconnect and blocks applying a known stale review", async () => {
  useGitPatch.getState().remember(gitKey("server", "/deploy"), { id: "review-1", input: { kind: "upload", path: "/tmp/compose.diff", message: null } });
  await render();
  await click("Open patch review");
  await click("Apply to server branch");
  await type("Production server name", "Production");
  expect(getButton("Confirm apply").disabled).toBe(false);

  await render(false, true, true);
  expect(getButton("Apply to server branch").disabled).toBe(true);
  await render();
  await click("Apply to server branch");
  expect(getButton("Confirm apply").disabled).toBe(true);

  await render(false, true, false, { ...status, head: { ...status.head!, oid: tip } });
  expect(getButton("Apply to server branch").disabled).toBe(true);
  expect(document.body.textContent).toContain("The server target changed since review");
  expect(calls.apply).not.toHaveBeenCalled();
});
