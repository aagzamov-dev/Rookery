// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SqlOpened } from "../../ipc/bindings/SqlOpened";
const ipc = vi.hoisted(() => ({ open: vi.fn(), close: vi.fn() }));
vi.mock("../../ipc/api", () => ({ api: { sqlOpen: ipc.open, sqlClose: ipc.close }, asCoreError: (e: Error) => e }));
vi.mock("./SqlTab", () => ({ SqlTab: () => <div>Connected editor</div> }));
import { DbTab, tabPasswords } from "./DbTab";
import { useSql } from "../../stores/sql";
import { useTabs } from "../../stores/tabs";

const tab = { id: "fixture", kind: "db", target: { kind: "url", url: "postgres://localhost/test" }, title: "test" } as const;
const opened = (id: string): SqlOpened => ({ session_id: id, engine: "postgres", server_version: "test", read_only: false, database: "test", conn_key: "fixture" });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ipc.open.mockReset();
  ipc.close.mockReset().mockResolvedValue(undefined);
  useSql.setState({ sessions: {}, conns: [] });
  useTabs.setState({ deferred: {} });
});

afterEach(() => {
  tabPasswords.clear();
  vi.unstubAllGlobals();
});

it("closes late opens and reconnects correctly after StrictMode effect replay", async () => {
  const pending: ((opened: SqlOpened) => void)[] = [];
  ipc.open.mockImplementation(() => new Promise<SqlOpened>((resolve) => pending.push(resolve)));
  const element = document.createElement("div"); document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<StrictMode><DbTab tab={tab} active /></StrictMode>));
    expect(pending).toHaveLength(2);
    await act(async () => { pending[0](opened("stale")); pending[1](opened("live")); await Promise.resolve(); });
    expect(ipc.close).toHaveBeenCalledWith("stale");
    expect(useSql.getState().sessions.live).toBeDefined();
    expect(useSql.getState().sessions.stale).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
  expect(ipc.close).toHaveBeenCalledWith("live");
});

it("offers a password retry after a passwordless URL fails with a generic error", async () => {
  ipc.open.mockRejectedValueOnce(new Error("could not connect: invalid configuration")).mockResolvedValueOnce(opened("live"));
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<DbTab tab={tab} active />));
    expect(ipc.open).toHaveBeenLastCalledWith({ ...tab.target, password: null });
    expect(element.querySelector('input[type="password"]')).toBeNull();
    const enterPassword = Array.from(element.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Enter password");
    expect(enterPassword).toBeDefined();
    await act(async () => enterPassword!.click());
    expect(element.querySelector('[role="alert"]')?.textContent).toBe("could not connect: invalid configuration");
    const input = element.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "fixture-password");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(tabPasswords.has(tab.id)).toBe(false);
    await act(async () => element.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(ipc.open).toHaveBeenCalledTimes(2);
    expect(ipc.open).toHaveBeenLastCalledWith({ ...tab.target, password: "fixture-password" });
    expect(tabPasswords.get(tab.id)).toBe("fixture-password");
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});

it("waits for an explicit connection on a deferred tab and opens once per attempt", async () => {
  ipc.open.mockRejectedValue(new Error("Connection refused"));
  useTabs.setState({ deferred: { [tab.id]: true } });
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<DbTab tab={tab} active />));
    expect(ipc.open).not.toHaveBeenCalled();
    await act(async () => element.querySelector("button")!.click());
    expect(ipc.open).toHaveBeenCalledTimes(1);
    expect(element.querySelector('[role="alert"]')?.textContent).toContain("Connection refused");
    expect(element.querySelector("button")?.textContent?.trim()).toBe("Retry connection");
    await act(async () => element.querySelector("button")!.click());
    expect(ipc.open).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});
