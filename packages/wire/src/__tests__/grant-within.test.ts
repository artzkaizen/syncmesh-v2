import type { PartitionKey } from "@syncmesh/kernel";

import { parsePartitionKey } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import {
  createGrantRegistry,
  createIdentity,
  grantIn,
  issueGrant,
  parseGrant,
  sliceGrant,
} from "../index.js";

/** Access to every partition of a kind within another (plan/api-redesign.md, 15.8). */
const issuer = createIdentity(seed(1)).unwrap();
const device = createIdentity(seed(2)).unwrap().peerId;
const key = (text: string): PartitionKey => parsePartitionKey(text).unwrap();
const ACME = key("organization:acme");
const DESIGN = key("workspace:acme/design");
const T0 = Temporal.Instant.from("2026-12-23T09:00:00Z");
const DAY = Temporal.Duration.from({ hours: 24 });

const admin = (now = T0, replaces?: ReturnType<typeof read>) =>
  issueGrant(issuer, {
    account: "root",
    device,
    partitions: [ACME],
    roles: { [ACME]: "admin" },
    within: [
      { partition: ACME, of: "workspace", role: "editor", outer: { organization: "admin" } },
    ],
    validFor: DAY,
    now,
    replaces,
  });
const read = (wire: Uint8Array) => parseGrant(wire, issuer.peerId).unwrap();

describe("access to every workspace of an organization", () => {
  test("names none by itself, and covers one that was never listed", () => {
    const grant = read(admin());
    expect(grant.partitions).toEqual([ACME]);
    const inside = grantIn(grant, DESIGN);
    expect(inside.entries.get(DESIGN)).toMatchObject({ partition: DESIGN, role: "editor" });
    // another organization's workspace, and another kind inside this one, are not covered
    expect(grantIn(grant, key("workspace:globex/design"))).toBe(grant);
    expect(grantIn(grant, key("project:acme/design"))).toBe(grant);
    // an id that only begins like the organization's is not inside it
    expect(grantIn(grant, key("workspace:acmecorp/design"))).toBe(grant);
  });

  test("a registry names the ones this device opens, says so once, and lets them go", () => {
    const registry = createGrantRegistry({ issuer: issuer.peerId, now: () => T0 });
    registry.register(admin()).unwrap();
    const heard: string[][] = [];
    registry.onRegistered((grant) => void heard.push(grant.partitions.map(String)));
    registry.open([DESIGN]);
    registry.open([DESIGN]);
    registry.close([DESIGN]);
    expect(heard).toEqual([[ACME, DESIGN], [ACME]]);
    expect(registry.latest(device)?.named).toEqual([ACME]);
  });

  test("reaches a reader in a workspace it covers, and none in another organization", () => {
    const wire = admin();
    const other = createIdentity(seed(3)).unwrap().peerId;
    const cut = sliceGrant(wire, { device: other, partitions: [DESIGN] });
    expect(cut === undefined ? undefined : grantIn(read(cut), DESIGN).entries.has(DESIGN)).toBe(
      true,
    );
    const stranger = { device: other, partitions: [key("workspace:globex/design")] };
    expect(sliceGrant(wire, stranger)).toBeUndefined();
  });

  test("is ended by a grant that no longer asks for it, and earlier writes keep their standing", () => {
    const later = T0.add({ hours: 1 });
    const ended = read(
      issueGrant(issuer, {
        account: "root",
        device,
        partitions: [],
        validFor: DAY,
        now: later,
        replaces: read(admin()),
      }),
    );
    expect(ended.within.map((each) => each.endedAt?.toString())).toEqual([later.toString()]);
    expect(grantIn(ended, DESIGN).partitions).toEqual([]);
  });
});
