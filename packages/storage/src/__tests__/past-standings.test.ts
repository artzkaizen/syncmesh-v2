import type { Change, Procedure } from "@syncmesh/kernel";

import { createEngine, createMemoryEventStore, createValidator } from "@syncmesh/engine";
import { createHlcClock, eventId, parsePartitionKey } from "@syncmesh/kernel";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createGrantRegistry, issueGrant, signEvent } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { ACME, BODY, N1, N2, NOTES, at, hlc, seq } from "../driver-tests/fixtures.js";
import { person } from "../driver-tests/hand-over-world.js";

const OTHER = parsePartitionKey("org:other").unwrap();
// SAFETY: a fixture's procedure name; naming rules are not under test
const WRITE = "w" as Procedure;
const ISSUER = person(1);
const ADA = person(2);
const BOB = person(3);
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: partition("org", { roles: ranked("admin", "member") }),
      allow: ({ role }) => ({ $default: role("member"), delete: role("admin") }),
    },
  },
});
const registry = () => createGrantRegistry({ issuer: ISSUER.peerId, now: () => at(100_000) });
const issue = (
  grants: ReturnType<typeof registry>,
  device: typeof ADA,
  role: string,
  ms: number,
  claims = {},
  more = {},
) => {
  const wire = issueGrant(ISSUER, {
    account: "a" + device.peerId.slice(0, 4),
    device: device.peerId,
    role,
    partitions: [ACME],
    claims,
    validFor: Temporal.Duration.from({ days: 30 }),
    now: at(ms),
    replaces: grants.latest(device.peerId),
    ...more,
  });
  grants.register(wire).unwrap();
  return wire;
};
const device = (grants: ReturnType<typeof registry>, n: number) =>
  createEngine({
    peerId: person(n).peerId,
    clock: createHlcClock({ now: () => at(100_000) }),
    store: createMemoryEventStore(),
    validate: createValidator({ schema, getGrant: (p) => grants.latest(p) }),
  });
const event = (author: typeof ADA, n: number, ms: number, change: Change) => {
  const seqNum = seq(n);
  const made = {
    v: 1 as const,
    id: eventId(author.peerId, seqNum),
    peerId: author.peerId,
    seqNum,
    hlc: hlc(ms),
    procedure: WRITE,
    partition: ACME,
    changes: [change],
  };
  const { core, sig } = signEvent(made, author);
  return { event: made, core, sig };
};
const insert: Change = {
  kind: "insert",
  table: NOTES,
  key: N1,
  row: new Map([
    [schema.tables.notes.columnNames.id, N1],
    [BODY, "x"],
  ]),
};
const remove: Change = { kind: "delete", table: NOTES, key: N1 };

test("an admin's delete reads the same to a device that heard it then and to one that joins 100 changes later", async () => {
  const grants = registry();
  issue(grants, BOB, "member", 10);
  issue(grants, ADA, "admin", 10);
  const log = [event(BOB, 1, 20, insert), event(ADA, 1, 30, remove)];
  const early = device(grants, 10);
  (await early.receiveBatch(log)).unwrap();
  issue(grants, ADA, "member", 40);
  for (let n = 1; n <= 100; n += 1) issue(grants, ADA, "member", 40 + n, { seen: n });
  const late = device(grants, 11);
  (await late.receiveBatch(log)).unwrap();
  expect(early.row(NOTES, N1)).toBeUndefined();
  expect(late.row(NOTES, N1)).toBeUndefined();
  // a write she makes as the member she is now is judged as that, by both
  const second = [
    event(BOB, 2, 200, { ...insert, key: N2 }),
    event(ADA, 2, 210, { ...remove, key: N2 }),
  ];
  for (const each of [early, late]) {
    (await each.receiveBatch(second)).unwrap();
    expect(each.row(NOTES, N2)).toBeDefined();
  }
});

test("an access ended under a withdrawal stamped a little ahead is still ended", () => {
  const grants = registry();
  issue(grants, ADA, "admin", 10);
  const over = { partitions: [OTHER], withdrawnAt: () => at(41) };
  issue(grants, ADA, "admin", 40, {}, over);
  expect(grants.get(ADA.peerId)?.partitions).toEqual([OTHER]);
});
