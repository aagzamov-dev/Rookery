import { expect, it } from "vitest";
import { effectiveIdentityId, identityUsage } from "./identityUsage";

const groups = [
  { id: "root", parent_id: null, identity_id: "shared" },
  { id: "child", parent_id: "root", identity_id: null },
  { id: "leaf", parent_id: "child", identity_id: "nearby" },
  { id: "other", parent_id: null, identity_id: "shared" },
];

it("resolves and counts direct and inherited host logins once, plus groups that assign the identity", () => {
  const hosts = [
    { group_id: "root", identity_id: "shared" },
    { group_id: "child", identity_id: null },
    { group_id: "leaf", identity_id: null },
    { group_id: "root", identity_id: "nearby" },
    { group_id: null, identity_id: null },
  ];

  expect(hosts.map((host) => effectiveIdentityId(host, groups))).toEqual([
    "shared", "shared", "nearby", "nearby", null,
  ]);
  expect(identityUsage("shared", hosts, groups)).toEqual({ hostCount: 2, groupCount: 2 });
  expect(identityUsage("nearby", hosts, groups)).toEqual({ hostCount: 2, groupCount: 1 });
  expect(identityUsage("unused", hosts, groups)).toEqual({ hostCount: 0, groupCount: 0 });
});

it("stops at missing groups and at the backend's 32-group limit", () => {
  const chain = Array.from({ length: 33 }, (_, index) => ({
    id: `${index}`,
    parent_id: `${index + 1}`,
    identity_id: index === 32 ? "too-deep" : null,
  }));
  const host = { group_id: "0", identity_id: null };

  expect(effectiveIdentityId(host, chain)).toBeNull();
  chain[31].identity_id = "last-allowed";
  expect(effectiveIdentityId(host, chain)).toBe("last-allowed");
  expect(effectiveIdentityId({ group_id: "missing", identity_id: null }, chain)).toBeNull();
  expect(effectiveIdentityId(host, [{ id: "0", parent_id: "0", identity_id: null }])).toBeNull();
});
