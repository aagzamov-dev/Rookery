// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { useLogs } from "../../stores/logs";
import { HistoryLogViewer } from "./HistoryLogViewer";

it("pauses just the selected stream, preserves filtering and releases pause on close", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const click = async (name: string) => {
    const button = [...node.querySelectorAll("button")].find(b => b.textContent?.trim() === name);
    expect(button, name).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => root.render(<HistoryLogViewer hostId="lab" source="docker" target="api" visible title="Logs" lines={["WARN retry failed", "ERROR stopped"]} ended={null} live />));
    await click("Warnings 1");
    await click("Pause");
    expect(useLogs.getState().paused["lab|docker:api"]).toBe(true);
    expect(node.textContent).toContain("1 shown");
    await click("Resume");
    expect(useLogs.getState().paused["lab|docker:api"]).toBe(false);
    await click("Pause");
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
  expect(useLogs.getState().paused["lab|docker:api"]).toBe(false);
});

it("freezes the file view without stopping its tail and resumes with the retained live lines", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const onClear = vi.fn();
  const render = (lines: string[], ended: string | null = null) => act(async () => {
    root.render(<HistoryLogViewer hostId="lab" source="file" target="/var/log/rookery.log" visible title="File logs" lines={lines} ended={ended} live onClear={onClear} />);
  });
  const click = async (name: string) => {
    const button = [...node.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === name || b.textContent?.trim() === name);
    expect(button, name).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await render(["WARN first"]);
    await click("Pause");
    expect(useLogs.getState().paused["lab|file:/var/log/rookery.log"]).toBeFalsy();
    await render(["WARN first", "WARN second"]);
    expect(node.textContent).toContain("1 shown · 1 retained");
    await click("Clear local log view");
    expect(onClear).toHaveBeenCalledOnce();
    expect(node.textContent).toContain("0 shown · 0 retained");
    await render(["WARN third"], "Disconnected");
    expect(node.textContent).toContain("0 shown · 0 retained");
    await click("Resume");
    expect(node.textContent).toContain("1 shown · 1 retained");
    expect(node.textContent).toContain("Disconnected");
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
});

it("loads journal history for the selected service and resumes its live subscription", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const history = vi.spyOn(api, "logHistory").mockResolvedValue(["INFO yesterday"]);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => root.render(<HistoryLogViewer hostId="lab" source="journal" target="worker.service" visible title="Worker logs" lines={["INFO live", "WARN live"]} ended={null} live />));
    const period = node.querySelector<HTMLSelectElement>('select[aria-label="Log period"]')!;
    await act(async () => {
      period.value = "yesterday";
      period.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(history).toHaveBeenCalledExactlyOnceWith("lab", "journal", "worker.service", expect.any(String), expect.any(String));
    expect(useLogs.getState().paused["lab|journal:worker.service"]).toBe(true);
    expect(node.textContent).toContain("1 shown · 1 retained");
    const follow = [...node.querySelectorAll("button")].find((button) => button.textContent === "Follow live")!;
    await act(async () => follow.click());
    expect(useLogs.getState().paused["lab|journal:worker.service"]).toBe(false);
    expect(node.textContent).toContain("2 shown · 2 retained");
  } finally {
    await act(async () => root.unmount());
    node.remove();
    history.mockRestore();
    vi.unstubAllGlobals();
  }
});
