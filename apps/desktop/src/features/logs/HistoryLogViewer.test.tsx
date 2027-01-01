// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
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
