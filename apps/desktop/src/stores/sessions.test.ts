import { beforeEach, expect, it, vi } from "vitest";
import type { SessionInfo } from "../ipc/bindings/SessionInfo";

const ipc = vi.hoisted(() => ({ sessionAttach: vi.fn(), sessionDetach: vi.fn(), sessionInfo: vi.fn(), sessionsAll: vi.fn(), sessionNetworkRestored: vi.fn() }));
vi.mock("../ipc/api", () => ({ api: ipc, asCoreError: (error: unknown) => error }));

import { useSessions } from "./sessions";

const session = (host_id: string, state: SessionInfo["state"]): SessionInfo => ({
  host_id, state, latency_ms: null, error: null, leases: 1,
});

beforeEach(() => {
  ipc.sessionsAll.mockReset();
  ipc.sessionNetworkRestored.mockReset();
  useSessions.setState({ byHost: {}, attachIds: {}, attaching: {}, errors: {} });
});

it("refreshes leased hosts from SSH when the computer comes online", async () => {
  useSessions.setState({ byHost: { open: session("open", "reconnecting") }, attachIds: { open: "lease" } });
  ipc.sessionsAll.mockResolvedValue([session("open", "connected"), session("unopened", "connected")]);

  await useSessions.getState().refreshAttached();

  expect(ipc.sessionNetworkRestored).toHaveBeenCalledWith(["open"]);
  expect(useSessions.getState().byHost).toEqual({ open: session("open", "connected") });
});

it("does not overwrite a newer SSH event with a snapshot taken before it", async () => {
  useSessions.setState({ byHost: { open: session("open", "reconnecting") }, attachIds: { open: "lease" } });
  let finish!: (values: SessionInfo[]) => void;
  ipc.sessionsAll.mockReturnValue(new Promise<SessionInfo[]>((resolve) => { finish = resolve; }));

  const refresh = useSessions.getState().refreshAttached();
  await Promise.resolve();
  useSessions.getState().setInfo(session("open", "connected"));
  finish([session("open", "reconnecting")]);
  await refresh;

  expect(useSessions.getState().byHost.open.state).toBe("connected");
});

it("releases a late lease without replacing a reopened tab", async () => {
  let finish!: (id: string) => void;
  ipc.sessionAttach.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; })).mockResolvedValueOnce("new");
  ipc.sessionInfo.mockResolvedValue(session("h", "connected"));
  const old = useSessions.getState().attach("h");
  await useSessions.getState().detach("h");
  await useSessions.getState().attach("h");
  finish("old");
  await old;
  expect(ipc.sessionDetach).toHaveBeenCalledWith("old");
  expect(useSessions.getState().attachIds.h).toBe("new");
  expect(useSessions.getState().attaching.h).toBe(false);
});

it("cancels retry if the tab closes during detach", async () => {
  useSessions.setState({ attachIds: { h: "prior" } });
  let finish!: () => void;
  ipc.sessionDetach.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  ipc.sessionAttach.mockClear();
  const retry = useSessions.getState().attach("h", true);
  await useSessions.getState().detach("h");
  finish();
  await retry;
  expect(ipc.sessionAttach).not.toHaveBeenCalled();
  expect(useSessions.getState().attachIds.h).toBeUndefined();
});

it("ignores a stale initial snapshot after a newer session event", async () => {
  let finish!: (info: SessionInfo) => void;
  ipc.sessionAttach.mockResolvedValueOnce("attached");
  ipc.sessionInfo.mockReturnValueOnce(new Promise<SessionInfo>(resolve => { finish = resolve; }));
  const attaching = useSessions.getState().attach("h");
  await Promise.resolve();
  useSessions.getState().setInfo(session("h", "reconnecting"));
  finish(session("h", "connected"));
  await attaching;
  expect(useSessions.getState().byHost.h.state).toBe("reconnecting");
});
