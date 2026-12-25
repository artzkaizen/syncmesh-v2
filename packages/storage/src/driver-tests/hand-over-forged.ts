import type { StoredEvent, SuiteCase } from "@syncmesh/engine";
import type { EventRef, PartitionKey, RowKey } from "@syncmesh/kernel";

import { check, equal } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { contentHash, encodeEventCore, issueBlank } from "@syncmesh/wire";

import type { OpenDriver } from "./index.js";

import { ACME, N1, N2, seq } from "./fixtures.js";
import {
  SERVER,
  createWorld,
  edit,
  forged,
  give,
  insert,
  person,
  shown,
} from "./hand-over-world.js";

const GLOBEX = parsePartitionKey("org:globex").unwrap();
const [ADA, BOB, CAROL, MALLORY] = [person(1), person(2), person(3), person(4)];
// SAFETY: a fixture's key; naming rules are not under test
const N9 = "n9" as RowKey;

/** What a device that saw `entry` refers to it by. */
const ref = ({ event, core }: StoredEvent): EventRef => ({
  peerId: event.peerId,
  seqNum: event.seqNum,
  hash: contentHash(core ?? encodeEventCore(event)),
});

/** A server that holds Ada's note, and everybody's access. */
const withNote = async (openDriver: OpenDriver, name: string) => {
  const world = createWorld();
  const everywhere: PartitionKey[] = [ACME, GLOBEX];
  world.admit(ADA, "ada", "member", everywhere);
  world.admit(BOB, "bob", "member", everywhere);
  world.admit(CAROL, "carol");
  world.admit(MALLORY, "mallory");
  const server = await world.server(await openDriver(name));
  const made = forged(ADA, 1, 1, insert(N1, "ada"));
  equal(await server.take(made), "", "Ada's note is taken");
  return { world, server, made };
};

const kept = JSON.stringify(["ada", "first"]);
/** Ada's transfer of her note to Bob. */
const toBob = forged(ADA, 2, 10, give(N1, "bob"));
const bobsEdit = (basis: readonly EventRef[], n = 1): StoredEvent =>
  forged(BOB, n, 20 + n, edit(N1, "bob's"), { basis });

interface Forgery {
  readonly name: string;
  readonly what: string;
  /** What reaches the server before the edit, and what the server says of each. */
  readonly before: readonly (readonly [StoredEvent, string])[];
  readonly basis: readonly EventRef[];
  /** What the server says of the edit when it is offered. */
  readonly why: string;
  /** What reaches the server afterwards, once the edit was seen to wait. */
  readonly after?: readonly StoredEvent[];
  readonly answer: "accepted" | "refused";
  readonly row: string;
}

const REFUSED = `the server did not take this write: update on notes denied by the $default rule (manifest): owner("ownerId"), role("admin")`;
const WAITS = "the server did not take this write: an event it refers to has not arrived";
const at = (entry: StoredEvent): string => `; it refers to ${entry.event.id}, which`;

/** The transfer Ada's restored phone made under the number the one Bob saw had. */
const toCarol = forged(ADA, 2, 12, give(N1, "carol"));
const otherNote = forged(ADA, 2, 10, insert(N2, "ada"));
const otherGift = forged(ADA, 3, 11, give(N2, "bob"));
const elsewhere = forged(ADA, 2, 10, insert(N9, "ada"), { partition: GLOBEX });
const giftElsewhere = forged(ADA, 3, 11, give(N9, "bob"), { partition: GLOBEX });
/** Ada's next write in the partition of the note: what she made before it has arrived. */
const laterHere = forged(ADA, 4, 14, insert(N2, "ada"));
const stolen = forged(MALLORY, 1, 10, give(N1, "bob"));
const secondGift = forged(ADA, 3, 15, give(N1, "bob"));

const forgeries: readonly Forgery[] = [
  {
    name: "wrong-hash",
    what: "a reference with the wrong hash waits for that number, then the rules decide: the owner's edit is taken",
    before: [],
    basis: [{ peerId: ADA.peerId, seqNum: seq(2), hash: new Uint8Array(32) }],
    why: WAITS,
    after: [toBob],
    answer: "accepted",
    row: JSON.stringify(["bob", "bob's"]),
  },
  {
    name: "reused-number",
    what: "a reference to a write whose number a restored device reused is refused by the rules",
    before: [[toCarol, ""]],
    basis: [ref(toBob)],
    why: `${REFUSED}${at(toCarol)} is another write here`,
    answer: "refused",
    row: JSON.stringify(["carol", "first"]),
  },
  {
    name: "other-row",
    what: "a reference to a write of another row grants nothing",
    before: [
      [otherNote, ""],
      [otherGift, ""],
    ],
    basis: [ref(otherGift)],
    why: `${REFUSED}${at(otherGift)} wrote another row`,
    answer: "refused",
    row: kept,
  },
  {
    name: "other-partition",
    what: "a reference to a write of another partition reads as one to a write that is not here",
    before: [
      [elsewhere, ""],
      [giftElsewhere, ""],
      [laterHere, ""],
    ],
    basis: [ref(giftElsewhere)],
    why: `${REFUSED}${at(giftElsewhere)} is no write this partition holds`,
    answer: "refused",
    row: kept,
  },
  {
    name: "refused-transfer",
    what: "a reference to a transfer that was refused waits for its blank, and is then refused",
    before: [],
    basis: [ref(stolen)],
    why: WAITS,
    after: [stolen],
    answer: "refused",
    row: kept,
  },
  {
    name: "blanked-transfer",
    what: "a reference to a transfer that is already a blank grants nothing",
    before: [[stolen, REFUSED]],
    basis: [ref(stolen)],
    why: `${REFUSED}${at(stolen)} was refused`,
    answer: "refused",
    row: kept,
  },
  {
    name: "another-transfer",
    what: "a different transfer to the same person is not the awaited one: the edit waits on",
    before: [[toBob, ""]],
    basis: [ref(secondGift)],
    why: WAITS,
    after: [secondGift],
    answer: "accepted",
    row: JSON.stringify(["bob", "bob's"]),
  },
];

const forgedCase = (openDriver: OpenDriver, one: Forgery): SuiteCase => ({
  name: `hand-over: ${one.what}`,
  run: async () => {
    const { server } = await withNote(openDriver, `forged-${one.name}`);
    for (const [entry, why] of one.before) equal(await server.take(entry), why, "before the edit");
    const written = bobsEdit(one.basis);
    equal(await server.take(written), one.why, "the edit");
    if (one.after !== undefined) check(server.rooms.kept.has(written.event.id), "it waits");
    for (const entry of one.after ?? []) await server.take(entry);
    check(!server.rooms.kept.has(written.event.id), "it waits no longer");
    equal(server.said.at(-1) ?? "", `${BOB.peerId.slice(0, 2)}#1:${one.answer}`, "its answer");
    equal(shown(await server.row()), one.row, "the row");
    await server.close();
  },
});

const madeUpCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "hand-over: references to events that never were hold no more than their seat's share",
  run: async () => {
    const world = createWorld();
    for (const [who, account] of [
      [ADA, "ada"],
      [MALLORY, "mallory"],
      [BOB, "bob"],
    ] as const)
      world.admit(who, account);
    const server = await world.server(await openDriver("forged-made-up"), {
      events: 3,
      bytes: 1_000_000,
    });
    equal(await server.take(forged(ADA, 1, 1, insert(N1, "ada"))), "", "Ada's note is taken");
    // of a device that is in the organization: one that is not would be waited for by nobody
    world.admit(CAROL, "carol");
    const nobody = { peerId: CAROL.peerId, seqNum: seq(7), hash: new Uint8Array(32) };
    const honest = bobsEdit([ref(toBob)]);
    equal(await server.take(honest), WAITS, "Bob's edit waits for the transfer");
    const flood = Array.from({ length: 10 }, (_, i) =>
      forged(MALLORY, i + 1, 30 + i, edit(N1, "mine"), {
        basis: [{ ...nobody, seqNum: seq(i + 1) }],
      }),
    );
    for (const entry of flood) await server.take(entry);
    equal(server.rooms.kept.counts().get(String(ACME))?.events, 3, "never more than the budget");
    check(server.rooms.kept.has(honest.event.id), "Bob's edit was not the one pushed out");
    equal(shown(await server.row()), kept, "none of them reached the row");
    const later = server.said.filter((one) => one.endsWith(":later")).length;
    equal(later, 8, "each one pushed out was answered later");
    await server.take(toBob);
    equal(shown(await server.row()), JSON.stringify(["bob", "bob's"]), "Bob's edit is taken");
    await server.close();
  },
});

const restartCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "hand-over: an edit waits over a restart, and one whose transfer landed as the server stopped is judged at the next start",
  run: async () => {
    const { world, server } = await withNote(openDriver, "hand-over-restart");
    const written = bobsEdit([ref(toBob)]);
    equal(await server.take(written), WAITS, "the edit waits");
    await server.close();

    const again = await world.server(await openDriver("hand-over-restart"));
    await again.settled();
    check(again.rooms.kept.has(written.event.id), "it waits after the restart");
    // the transfer is stored and the server stops before it looks at what waited for it
    (await again.engine.receiveBatch([toBob])).unwrap();
    check(again.rooms.kept.has(written.event.id), "nothing has looked");
    await again.close();

    const last = await world.server(await openDriver("hand-over-restart"));
    await last.settled();
    equal(shown(await last.row()), JSON.stringify(["bob", "bob's"]), "judged at the start");
    check(!last.rooms.kept.has(written.event.id), "and it waits no longer");
    await last.close();
  },
});

const blankCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "hand-over: an edit whose transfer arrives as its blank is judged, and refused",
  run: async () => {
    const { server } = await withNote(openDriver, "hand-over-blank");
    const written = bobsEdit([ref(toBob)]);
    equal(await server.take(written), WAITS, "the edit waits");
    // a server that lost its database is handed the blank it once signed by a device that kept it
    const { event, core, sig } = issueBlank(
      SERVER,
      toBob.event,
      { reason: "refused", tag: "NotAllowed" },
      toBob.core,
    );
    equal(await server.take({ event, core, sig }), "", "the blank is taken");
    equal(server.said.at(-1) ?? "", `${BOB.peerId.slice(0, 2)}#1:refused`, "the edit is refused");
    equal(shown(await server.row()), kept, "the row is Ada's");
    await server.close();
  },
});

/** What a reference that does not hold ends with (D53): the ordinary rules, and never a permission. */
export const forgedCases = (openDriver: OpenDriver): readonly SuiteCase[] => [
  ...forgeries.map((one) => forgedCase(openDriver, one)),
  madeUpCase(openDriver),
  restartCase(openDriver),
  blankCase(openDriver),
];
