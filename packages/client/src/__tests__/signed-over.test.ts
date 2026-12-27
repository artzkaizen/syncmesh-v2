import type { PartitionKey } from "@syncmesh/kernel";

import { parsePartitionKey } from "@syncmesh/kernel";
import { claimHas } from "@syncmesh/policy";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import {
  createGrantRegistry,
  createIdentity,
  issueGrant,
  joinGrant,
  mergeGrantWires,
  openGrant,
  splitGrant,
} from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { createMeshGrants, openGrants } from "../grants.js";

/** A device is one person's: a phone that was Alice's is not signed for Bob (D54). */
const ISSUER = createIdentity(new Uint8Array(32).fill(1)).unwrap();
const PHONE = createIdentity(new Uint8Array(32).fill(2)).unwrap();
const ACME = parsePartitionKey("organization:acme").unwrap();
const GLOBEX = parsePartitionKey("organization:globex").unwrap();
const SCHEMA = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), teamId: t.text() },
      partition: partition("organization", { roles: ranked("admin", "member") }),
      allow: () => ({ $default: claimHas("teams.led", "teamId") }),
    },
  },
});
const HOURS = Temporal.Duration.from({ hours: 24 });
const START = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

const createAuthority = () => {
  let at = START;
  const now = () => at;
  const registry = createGrantRegistry({ issuer: ISSUER.peerId, now });
  const grants = createMeshGrants(registry, { issuerKey: ISSUER, now });
  return {
    grants,
    advance: (by: Temporal.DurationLike) => (at = at.add(by)),
    issue: (account: string, roles: Readonly<Record<string, string>>) => {
      at = at.add({ seconds: 1 });
      return grants.issue({
        account,
        device: PHONE.peerId,
        roles,
        partitions: Object.keys(roles),
        validFor: HOURS,
      });
    },
  };
};
/** One account's grant as an issuer that signed the phone over would have made it. */
const minted = (account: string, partition: PartitionKey, seconds: number) =>
  issueGrant(ISSUER, {
    account,
    device: PHONE.peerId,
    role: "member",
    partitions: [partition],
    validFor: HOURS,
    now: START.add({ seconds }),
  });

describe("a phone signed for Alice", () => {
  test("is not signed for Bob, now or once her access has run out, and hers stands", () => {
    const { grants, issue, advance } = createAuthority();
    issue("alice", { [ACME]: "admin" }).unwrap();
    const refused = issue("bob", { [GLOBEX]: "member" });
    expect(refused.isErr() && refused.error._tag).toBe("DeviceOfAnother");
    expect(grants.get(PHONE.peerId)).toMatchObject({ account: "alice", partitions: [ACME] });
    advance({ hours: 48 });
    expect(grants.get(PHONE.peerId)).toBeUndefined();
    expect(issue("bob", { [GLOBEX]: "member" }).isErr()).toBe(true);
    expect(issue("alice", { [GLOBEX]: "member" }).isOk()).toBe(true);
    expect(grants.get(PHONE.peerId)?.partitions).toEqual([GLOBEX]);
  });

  test("whose parts of two accounts' grants meet reads as the newest one's, wherever it is read", () => {
    const [alices, bobs] = [minted("alice", ACME, 1), minted("bob", GLOBEX, 5)];
    // her acme record alone, as a forwarder in acme holds it
    const part = joinGrant(splitGrant(alices).unwrap().slice(1));
    const orders = [
      mergeGrantWires(part, bobs)!,
      mergeGrantWires(bobs, part)!,
      joinGrant([...splitGrant(alices).unwrap(), ...splitGrant(bobs).unwrap()]),
    ];
    for (const wire of orders) {
      const opened = openGrant(wire, ISSUER.peerId).unwrap();
      const registry = createGrantRegistry({ issuer: ISSUER.peerId, now: () => START });
      const held = registry.register(wire).unwrap();
      const wanted = { account: "bob", partitions: [GLOBEX] };
      expect([opened.grant, held]).toMatchObject([wanted, wanted]);
      // and a gated room keeps no record of hers to hand on
      expect(splitGrant(opened.wire).unwrap()).toHaveLength(2);
    }
  });
});

describe("what the past of a mesh's grant keeps", () => {
  test("the fields its schema's rules read, and none that change by themselves", () => {
    let at = START;
    const now = () => at;
    const registry = createGrantRegistry({ issuer: ISSUER.peerId, now });
    const { grants } = openGrants(registry, { issuerKey: ISSUER, now, schema: SCHEMA });
    for (const [seen, led] of [
      [1, "a"],
      [2, "a"],
      [3, "b"],
      [4, "b"],
    ] as const) {
      at = at.add({ seconds: 1 });
      grants
        .issue({
          account: "alice",
          device: PHONE.peerId,
          role: "member",
          partitions: [ACME],
          claims: { seen, teams: { led: [led] } },
          validFor: HOURS,
        })
        .unwrap();
    }
    expect(grants.get(PHONE.peerId)?.entries.get(ACME)).toMatchObject({
      claims: { seen: 4, teams: { led: ["b"] } },
      past: [{ role: "member", claims: { teams: { led: ["a"] } } }],
    });
  });
});
