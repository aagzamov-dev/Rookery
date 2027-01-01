import { beforeEach, describe, expect, it } from "vitest";
import { levelOf, LOG_BYTES, LOG_LINE_CHARS, streamKey, useLogs } from "./logs";
const host = "log-test";
const stream = "docker:c";
const line = "2026-10-25T10:00:00.000000001Z message";
const current = () => useLogs.getState().streams[streamKey(host, stream)];
beforeEach(() => useLogs.getState().forgetHost(host));
describe("log stream recovery", () => {
  it("keeps distinct emissions with equal timestamps, including identical messages", () => {
    useLogs.getState().push(host, stream, [line, line, line.replace("message", "other")]);
    expect(current().lines).toHaveLength(3);
  });
  it("removes only counted replay overlap and keeps new identical messages", () => {
    useLogs.getState().push(host, stream, [line, line]);
    useLogs.getState().resume(host, stream);
    useLogs.getState().push(host, stream, [line]);
    useLogs.getState().push(host, stream, [line, line, "2026-10-25T10:00:01Z later"]);
    expect(current().lines).toEqual([line, line, line, "2026-10-25T10:00:01Z later"]);
  });
  it("bounds long lines and retained memory", () => {
    useLogs.getState().push(host, stream, Array.from({ length: 1000 }, () => "x".repeat(LOG_LINE_CHARS + 1)));
    expect(current().lines.reduce((sum, value) => sum + value.length * 2, 0)).toBeLessThanOrEqual(LOG_BYTES);
    expect(current().dropped).toBeGreaterThan(0);
    expect(current().lines[0]).toContain("[line truncated]");
  });
});

describe("log severity", () => {
  it.each([
    ["2026-12-06T01:00:00Z 2026-12-06T01:00:00Z WARN request failed", "warn"],
    ['{"message":"error in upstream","level":"warning"}', "warn"],
    ["time=12:00 level=info msg=\"last error cleared\"", "info"],
    ["[INFO] 0 failed requests", "info"],
    ["ERROR warning could not be recorded", "error"],
    ["Traceback (most recent call last)", "error"],
    ["request failed", "error"],
    ["No severity reported", null],
  ])("reads %s", (line, expected) => expect(levelOf(line)).toBe(expected));
});

it("resumes a UTC journal at microsecond precision without repeating the boundary", () => {
  const id = "journal:web";
  const logs = useLogs.getState();
  const record = "2026-10-25T10:00:00.123456+00:00 host web[22]: ready";
  logs.setJournalTarget(host, "web");
  logs.push(host, id, [record]);
  logs.resume(host, id);
  logs.push(host, id, [record]);
  const result = useLogs.getState().streams[streamKey(host, id)];
  expect(result.lastTs).toBe("2026-10-25T10:00:00.123456Z");
  expect(result.lines).toHaveLength(1);
  logs.forgetHost(host);
  expect(useLogs.getState().journalTarget[host]).toBeUndefined();
});
