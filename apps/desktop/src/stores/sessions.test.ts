import { beforeEach, expect, it, vi } from "vitest";
import type { SessionInfo } from "../ipc/bindings/SessionInfo";

const ipc = vi.hoisted(() => ({ sessionsAll: vi.fn(), sessionNetworkRestored: vi.fn() }));
vi.mock("../ipc/api", () => ({ api: ipc }));

import { useSessions } from "./sessions";

const session = (host_id: string, state: SessionInfo["state"]): SessionInfo => ({
  host_id, state, latency_ms: null, error: null, leases: 1,
});

beforeEach(() => {
  ipc.sessionsAll.mockReset();
  ipc.sessionNetworkRestored.mockReset();
  useSessions.setState({ byHost: {}, attachIds: {}, errors: {} });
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
