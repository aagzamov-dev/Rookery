import type { Group } from "../../ipc/bindings/Group";
import type { Host } from "../../ipc/bindings/Host";

type HostLogin = Pick<Host, "group_id" | "identity_id">;
type GroupLogin = Pick<Group, "id" | "parent_id" | "identity_id">;

function resolveIdentityId(host: HostLogin, groupsById: ReadonlyMap<string, GroupLogin>): string | null {
  if (host.identity_id !== null) return host.identity_id;

  let groupId = host.group_id;
  // Match the SSH backend's inheritance limit, including for cyclic or deeper trees.
  for (let depth = 0; groupId !== null && depth < 32; depth++) {
    const group = groupsById.get(groupId);
    if (!group) break;
    if (group.identity_id !== null) return group.identity_id;
    groupId = group.parent_id;
  }
  return null;
}

export function effectiveIdentityId(host: HostLogin, groups: readonly GroupLogin[]): string | null {
  return resolveIdentityId(host, new Map(groups.map((group) => [group.id, group])));
}

export function hostsUsingIdentity<T extends HostLogin>(
  id: string,
  hosts: readonly T[],
  groups: readonly GroupLogin[],
): T[] {
  const groupsById = new Map(groups.map((group) => [group.id, group]));
  return hosts.filter((host) => resolveIdentityId(host, groupsById) === id);
}

type IdentityUsage = { hostCount: number; groupCount: number };

export function identityUsageById(hosts: readonly HostLogin[], groups: readonly GroupLogin[]): Map<string, IdentityUsage> {
  const groupsById = new Map(groups.map((group) => [group.id, group]));
  const usage = new Map<string, IdentityUsage>();
  const add = (id: string | null, count: keyof IdentityUsage) => {
    if (id === null) return;
    const current = usage.get(id) ?? { hostCount: 0, groupCount: 0 };
    current[count]++;
    usage.set(id, current);
  };
  for (const group of groups) add(group.identity_id, "groupCount");
  for (const host of hosts) add(resolveIdentityId(host, groupsById), "hostCount");
  return usage;
}

export function identityUsage(id: string, hosts: readonly HostLogin[], groups: readonly GroupLogin[]): IdentityUsage {
  return identityUsageById(hosts, groups).get(id) ?? { hostCount: 0, groupCount: 0 };
}
