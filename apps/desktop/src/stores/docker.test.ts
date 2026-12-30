import { beforeEach, describe, expect, it } from "vitest";
import type { Container } from "../ipc/bindings/Container";
import type { ContainerStats } from "../ipc/bindings/ContainerStats";
import { statsFor, useDocker } from "./docker";

const stat = (id: string, name: string, cpu: number): ContainerStats => ({ id, name, cpu_pct: cpu, mem_pct: 0, mem_usage: "1MiB / 1GiB" });
const current = () => useDocker.getState().byHost.host;

describe("statsFor", () => {
  beforeEach(() => useDocker.getState().forget("host"));

  it("prefers the id over a stale entry with the same name (recreated container)", () => {
    const c = { id: "bbbbbbbbbbbb0000", name: "shop-app-1" } as Container;
    useDocker.getState().setStats("host", [stat("aaaaaaaaaaaa", c.name, 99), stat("bbbbbbbbbbbb", c.name, 5)]);
    expect(statsFor(current(), c)?.cpu_pct).toBe(5);
  });

  it("waits for a recreated container's own stats when the old ID is still in the snapshot", () => {
    const before = { id: "aaaaaaaaaaaa0000", name: "shop-app-1" } as Container;
    const after = { ...before, id: "bbbbbbbbbbbb0000" };
    const docker = useDocker.getState();
    docker.setList("host", [before], null);
    docker.setStats("host", [stat("aaaaaaaaaaaa", before.name, 99)]);
    expect(statsFor(current(), before)?.cpu_pct).toBe(99);

    docker.setList("host", [after], null);
    expect(statsFor(current(), after)).toBeUndefined();

    docker.setStats("host", [stat("bbbbbbbbbbbb", after.name, 5)]);
    expect(statsFor(current(), after)?.cpu_pct).toBe(5);
  });

  it("prefers an exact ID and drops the sample when the collector sends an empty snapshot", () => {
    const c = { id: "bbbbbbbbbbbb0000", name: "db" } as Container;
    const docker = useDocker.getState();
    docker.setStats("host", [stat("bbbbbbbbbbbb", c.name, 99), stat(c.id, c.name, 5)]);
    expect(statsFor(current(), c)?.cpu_pct).toBe(5);

    docker.setStats("host", []);
    expect(statsFor(current(), c)).toBeUndefined();
  });

  it("clears stats at a list error and ignores queued samples until the list recovers", () => {
    const c = { id: "bbbbbbbbbbbb0000", name: "db" } as Container;
    const docker = useDocker.getState();
    const samples = [stat(c.id, c.name, 5)];
    docker.setList("host", [c], null);
    docker.setStats("host", samples);
    expect(statsFor(current(), c)?.cpu_pct).toBe(5);

    docker.setList("host", [], "Docker is unavailable");
    expect(current().containers).toEqual([c]);
    expect(statsFor(current(), c)).toBeUndefined();
    docker.setStats("host", samples);
    expect(statsFor(current(), c)).toBeUndefined();

    docker.setList("host", [c], null);
    docker.setStats("host", samples);
    expect(statsFor(current(), c)?.cpu_pct).toBe(5);
  });
});
