import type { PartitionKey } from "@syncmesh/kernel";

import { parsePartitionKey } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import type { CborKey, CborValue } from "../cbor.js";

import { encodeCbor } from "../cbor.js";
import {
  deviceRecord,
  joinGrant,
  mergeGrantWires,
  readGrantOrigin,
  sliceGrant,
  splitGrant,
} from "../grant-bundle.js";
import { issueGrant, type GrantRequest } from "../grant-issue.js";
import { GRANT_VERSION } from "../grant-record.js";
import { createGrantRegistry } from "../grant-registry.js";
import { parseGrant, partitionPrincipal, standingsAt, unreadRecord, type Grant } from "../grant.js";
import { hexToBytes } from "../hex.js";
import { IDENTITY_A as ISSUER, IDENTITY_B as DEVICE } from "./fixtures.js";

const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const at = (minutes: number) => T0.add({ minutes });
const key = (text: string) => parsePartitionKey(text).unwrap();
const ACME = key("organization:acme");
const GLOBEX = key("organization:globex");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Ada's grant at `minutes`: a role per partition, over whatever she held before. */
const ada = (
  minutes: number,
  roles: Readonly<Record<string, string>>,
  over: Partial<GrantRequest> = {},
) =>
  issueGrant(ISSUER, {
    account: "ada",
    device: DEVICE.peerId,
    // SAFETY: every key a test writes is a partition key
    partitions: Object.keys(roles) as PartitionKey[],
    roles,
    claims: { name: "Ada" },
    validFor: Temporal.Duration.from({ hours: 1 }),
    now: at(minutes),
    ...over,
  });
const registry = (minutes = 0) =>
  createGrantRegistry({ issuer: ISSUER.peerId, now: () => at(minutes) });
const roleIn = (grant: Grant | undefined, partition: PartitionKey) =>
  grant && partitionPrincipal(grant, partition).role;
const rolesAt = (grant: Grant, partition: PartitionKey, when: Temporal.Instant) =>
  standingsAt(grant.entries.get(partition)!, when).map((standing) => standing.role);
const both = { [ACME]: "admin", [GLOBEX]: "member" };

describe("a role per partition", () => {
  test("each partition has its own, and one role for all is said only where it is one", () => {
    const grant = parseGrant(ada(0, both), ISSUER.peerId).unwrap();
    expect(grant.partitions).toEqual([ACME, GLOBEX]);
    expect([roleIn(grant, ACME), roleIn(grant, GLOBEX)]).toEqual(["admin", "member"]);
    expect(grant.role).toBeUndefined();
    expect(roleIn(grant, key("organization:initech"))).toBeUndefined();
    const same = parseGrant(ada(0, { [ACME]: "admin", [GLOBEX]: "admin" }), ISSUER.peerId);
    expect(same.unwrap().role).toBe("admin");
  });

  test("a slice names no other partition, verifies by itself, and merges with the rest", () => {
    const wire = ada(0, both);
    const slice = sliceGrant(wire, { partitions: [ACME] });
    expect(slice && text(slice)).not.toContain("globex");
    const seen = parseGrant(slice!, ISSUER.peerId).unwrap();
    expect(seen.partitions).toEqual([ACME]);
    // the reader cannot tell that something was left out: every record stands alone
    expect(seen.role).toBe("admin");
    expect(sliceGrant(wire, { partitions: [key("organization:initech")] })).toBeUndefined();
    expect(sliceGrant(wire, { device: DEVICE.peerId, partitions: [] })).toEqual(wire);
    expect(text(deviceRecord(wire)!)).not.toContain("organization");

    const grants = registry();
    const heard: number[] = [];
    grants.onRegistered((grant) => heard.push(grant.partitions.length));
    grants.register(slice!).unwrap();
    grants.register(sliceGrant(wire, { partitions: [GLOBEX] })!).unwrap();
    grants.register(wire).unwrap();
    expect(heard).toEqual([1, 2]);
    expect(roleIn(grants.get(DEVICE.peerId), GLOBEX)).toBe("member");
    expect(mergeGrantWires(slice!, wire)).toEqual(wire);
    expect(mergeGrantWires(wire, slice!)).toBeUndefined();
  });

  test("a scope this build does not know is left out, and the records beside it stand", () => {
    const core = encodeCbor(
      new Map<CborKey, CborValue>([
        [0, GRANT_VERSION],
        [1, "ada"],
        [2, hexToBytes(DEVICE.peerId).unwrap()],
        [3, "admin"],
        [4, [1, "workspace", ACME]],
        [5, 1],
        [6, 2],
      ]),
    );
    const records = splitGrant(ada(0, both)).unwrap();
    const wire = joinGrant([...records, { core, sig: ISSUER.sign(core) }]);
    expect(parseGrant(wire, ISSUER.peerId).unwrap().partitions).toEqual([ACME, GLOBEX]);
    expect(readGrantOrigin(wire).unwrap().issuedAt).toEqual(T0);
    expect(parseGrant(joinGrant([{ core, sig: ISSUER.sign(core) }]), ISSUER.peerId).isErr()).toBe(
      true,
    );
  });
});

describe("what a changed grant says of the time before it", () => {
  const first = parseGrant(ada(0, both), ISSUER.peerId).unwrap();

  test("a lowered role is kept as past, and the new one binds what is written after", () => {
    const lowered = ada(10, { [ACME]: "member", [GLOBEX]: "member" }, { replaces: first });
    const grant = parseGrant(lowered, ISSUER.peerId).unwrap();
    expect(roleIn(grant, ACME)).toBe("member");
    expect(rolesAt(grant, ACME, at(5))).toEqual(["admin", "member"]);
    expect(rolesAt(grant, ACME, at(10))).toEqual(["member"]);
    // nothing changed in the other, so it has no past
    expect(grant.entries.get(GLOBEX)?.past).toEqual([]);
  });

  test("changed vouched fields are kept as past too", () => {
    const renamed = ada(10, both, { replaces: first, claims: { name: "Ada L." } });
    const entry = parseGrant(renamed, ISSUER.peerId).unwrap().entries.get(ACME)!;
    expect(standingsAt(entry, at(1)).map((each) => each.claims["name"])).toEqual(["Ada", "Ada L."]);
  });

  test("a partition left out is ended, from its withdrawal where there was one", () => {
    const left = ada(10, { [GLOBEX]: "member" }, { replaces: first, withdrawnAt: () => at(7) });
    const grant = parseGrant(left, ISSUER.peerId).unwrap();
    expect(grant.partitions).toEqual([GLOBEX]);
    expect(roleIn(grant, ACME)).toBeUndefined();
    expect(rolesAt(grant, ACME, at(6))).toEqual(["admin"]);
    expect(rolesAt(grant, ACME, at(7))).toEqual([]);
    // readmitted as a member later: what she wrote as an admin before she left still stands
    const back = ada(20, { [ACME]: "member", [GLOBEX]: "member" }, { replaces: grant });
    const again = parseGrant(back, ISSUER.peerId).unwrap();
    expect(rolesAt(again, ACME, at(6))).toEqual(["admin", "member"]);
    expect(rolesAt(again, ACME, at(8))).toEqual(["member"]);
  });

  test("each standing is in the past once, and no write is judged by another set for it", () => {
    let grant = first;
    const roles = ["member", "admin", "guest"] as const;
    const held: { readonly role: string; readonly from: number }[] = [{ role: "admin", from: 0 }];
    for (let turn = 1; turn <= 90; turn += 1) {
      const role = roles[(turn * turn) % 3] ?? "member";
      held.push({ role, from: turn });
      const next = ada(turn, { [ACME]: role }, { replaces: grant });
      grant = parseGrant(next, ISSUER.peerId).unwrap();
    }
    expect(grant.entries.get(ACME)?.past.length).toBeLessThan(3);
    for (let when = 0; when < 90; when += 1) {
      const since = held.filter(
        ({ from }, i) => (held[i + 1]?.from ?? Infinity) > when || from > when,
      );
      expect(new Set(rolesAt(grant, ACME, at(when)))).toEqual(
        new Set(since.map(({ role }) => role)),
      );
    }
  });

  test("every value of a field some rule reads is kept, and a field none reads makes no standing", () => {
    let kept = first;
    let folded = first;
    const reads = () => new Set(["team"]);
    for (let turn = 1; turn <= 40; turn += 1) {
      const claims = { name: "Ada", team: `t${String(turn)}`, seen: turn };
      const [all, some] = [
        ada(turn, { [ACME]: "admin" }, { replaces: kept, claims }),
        ada(
          turn,
          { [ACME]: "admin" },
          { replaces: folded, claims: { ...claims, team: "t" }, reads },
        ),
      ];
      kept = parseGrant(all, ISSUER.peerId).unwrap();
      folded = parseGrant(some, ISSUER.peerId).unwrap();
    }
    expect(kept.entries.get(ACME)?.past).toHaveLength(40);
    // the one standing with no team at all, and what no rule reads is not in it
    expect(folded.entries.get(ACME)?.past.map(({ claims }) => claims)).toEqual([{}]);
    expect(folded.claims["seen"]).toBe(40);
  });

  test.each([
    ["live", { [ACME]: "member", [GLOBEX]: "member" }],
    ["ended", { [GLOBEX]: "member" }],
  ])(
    "a withdrawal stamped after the record still leaves it readable, its access %s",
    (_, roles) => {
      const wire = ada(10, roles, { replaces: first, withdrawnAt: () => at(11) });
      expect(unreadRecord(wire, ISSUER.peerId)).toBeUndefined();
      const grants = registry(12);
      grants.register(ada(0, both)).unwrap();
      grants.register(wire).unwrap();
      const held = grants.get(DEVICE.peerId);
      expect(held?.partitions.map(String)).toEqual(Object.keys(roles));
      expect(rolesAt(held!, ACME, at(9))[0]).toBe("admin");
    },
  );
});

describe("what a registry does not take", () => {
  test("an older record, replayed after the role was lowered or the access ended", () => {
    const grants = registry(30);
    const first = grants.register(ada(0, both)).unwrap();
    grants.register(ada(10, { [GLOBEX]: "member" }, { replaces: first })).unwrap();
    grants.register(ada(0, both)).unwrap();
    // the acme record alone, as a forwarder in acme would hold it
    grants.register(sliceGrant(ada(0, both), { partitions: [ACME] })!).unwrap();
    expect(grants.get(DEVICE.peerId)?.partitions).toEqual([GLOBEX]);
  });

  test("one partition's record made into another's, and records of two devices in one grant", () => {
    const [own, acme] = splitGrant(ada(0, both)).unwrap();
    const lifted = encodeCbor(
      new Map<CborKey, CborValue>([
        [0, GRANT_VERSION],
        [1, "ada"],
        [2, hexToBytes(DEVICE.peerId).unwrap()],
        [3, "admin"],
        [4, [0, GLOBEX]],
        [5, T0.epochMilliseconds],
        [6, at(60).epochMilliseconds],
        [7, new Map([["name", "Ada"]])],
      ]),
    );
    const grants = registry();
    // acme's signature beside globex's words
    expect(grants.register(joinGrant([{ core: lifted, sig: acme!.sig }])).isErr()).toBe(true);
    // the issuer's record of somebody else's device, carried among Ada's
    const other = splitGrant(ada(1, { [GLOBEX]: "admin" }, { device: ISSUER.peerId })).unwrap();
    const held = grants.register(joinGrant([own!, acme!, ...other])).unwrap();
    expect(held.device).toBe(DEVICE.peerId);
    expect(held.partitions).toEqual([ACME]);
  });

  test("a device signed over to another account keeps nothing it held under the first", () => {
    const grants = registry(30);
    grants.register(ada(0, both)).unwrap();
    grants.register(ada(10, { [ACME]: "member" }, { account: "bob" })).unwrap();
    expect(grants.get(DEVICE.peerId)?.partitions).toEqual([ACME]);
    grants.register(ada(0, both)).unwrap();
    expect(grants.get(DEVICE.peerId)?.partitions).toEqual([ACME]);
  });

  test("a signed record it cannot read, and says so once", () => {
    const said: string[] = [];
    const grants = createGrantRegistry({
      issuer: ISSUER.peerId,
      now: () => at(20),
      onUnread: (error) => said.push(error.message),
    });
    grants.register(ada(0, both)).unwrap();
    const records = splitGrant(ada(10, { [GLOBEX]: "member" })).unwrap();
    // an end later than the record that says it: what an older issuer signed
    const ended = encodeCbor(
      new Map<CborKey, CborValue>([
        [0, GRANT_VERSION],
        [1, "ada"],
        [2, hexToBytes(DEVICE.peerId).unwrap()],
        [4, [0, ACME]],
        [5, at(10).epochMilliseconds],
        [6, at(10).epochMilliseconds],
        [10, at(11).epochMilliseconds],
      ]),
    );
    const wire = joinGrant([...records, { core: ended, sig: ISSUER.sign(ended) }]);
    for (let offered = 0; offered < 3; offered += 1) grants.register(wire).unwrap();
    // one somebody else signed is not the issuer's word, and nothing is said of it
    grants.register(joinGrant([...records, { core: ended, sig: DEVICE.sign(ended) }])).unwrap();
    expect(said).toEqual(["endedAt is not an epoch ms before the record was issued"]);
    expect(unreadRecord(wire, ISSUER.peerId)?.message).toBe(said[0]!);
    expect(grants.get(DEVICE.peerId)?.partitions).toEqual([ACME, GLOBEX]);
  });
});
