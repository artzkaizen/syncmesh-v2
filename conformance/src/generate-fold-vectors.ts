/**
 * Regenerates conformance/fold-vectors.json from fixed seeds. Run only when the fold or what a
 * blank takes out of a row deliberately changes: `bun conformance/src/generate-fold-vectors.ts`.
 *
 * What a device's rows are after a set of signed events, as both runtimes must fold them: a
 * delete takes the last-writer cells it passed, so a key written again shows the same row where
 * its tombstone was collected and where it was still held (gaps O1); a delete stamp a later write
 * beat is no part of a visible row's digest; and a blank takes out what its write left, a
 * counter's own increment included, and nothing else (plan/api-redesign.md, 15.0 part 3). Each
 * case names its events in one arrival order; a port folds them in every order and reaches the
 * same records, byte for byte, and the same table digests.
 */
import type {
  CellValue,
  Change,
  ColumnName,
  MergeSpec,
  Procedure,
  RowKey,
  SyncEvent,
  TableName,
} from "@syncmesh/kernel";

import { createEngine, createMemoryEventStore, tableDigests } from "@syncmesh/engine";
import { createHlc, createHlcClock, eventId, parseSeqNum } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, createIdentity, encodeRecord, issueBlank, signEvent } from "@syncmesh/wire";

import { AUTHOR_SEED, HOLDER_SEED } from "./generate-receipt-vectors.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixtures: the names a schema would brand */
const NOTES = "notes" as TableName;
const VIEWS = "views" as ColumnName;
const WRITE = "notes.write" as Procedure;
const key = (k: string) => k as RowKey;
const cells = (values: Record<string, CellValue>) =>
  new Map(Object.entries(values).map(([name, value]) => [name as ColumnName, value]));
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const HOLDER = createIdentity(HOLDER_SEED).unwrap();
const ADA = createIdentity(AUTHOR_SEED).unwrap();
const BOB = createIdentity(Uint8Array.from({ length: 32 }, () => 77)).unwrap();
const MERGE: MergeSpec = new Map([[NOTES, new Map([[VIEWS, "counter" as const]])]]);

const insert = (k: string, row: Record<string, CellValue>): Change => ({
  kind: "insert",
  table: NOTES,
  key: key(k),
  row: cells(row),
});
const update = (k: string, patch: Record<string, CellValue>): Change => ({
  kind: "update",
  table: NOTES,
  key: key(k),
  patch: cells(patch),
});
const remove = (k: string): Change => ({ kind: "delete", table: NOTES, key: key(k) });
const bump = (k: string, by: number) => update(k, { views: { "+": by } });

/** One signed write: `author`'s `n`th, stamped `ms` after the epoch. */
const write = (author: typeof ADA, n: number, ms: number, changes: readonly Change[]) => {
  const seqNum = parseSeqNum(n).unwrap();
  const event: SyncEvent = {
    v: 1,
    id: eventId(author.peerId, seqNum),
    peerId: author.peerId,
    seqNum,
    hlc: createHlc(ms, 0),
    procedure: WRITE,
    changes,
  };
  return signEvent(event, author);
};
const blankOf = (refused: ReturnType<typeof write>) =>
  issueBlank(HOLDER, refused.event, { reason: "refused", tag: "NotAllowed" });

type Signed = ReturnType<typeof write>;

const CASES: readonly { readonly description: string; readonly events: readonly Signed[] }[] = [
  {
    description: "a key written again after its delete, with fewer columns: the old cell is gone",
    events: [
      write(ADA, 1, 100, [insert("n1", { id: "n1", body: "first", title: "old title" })]),
      write(ADA, 2, 110, [remove("n1")]),
      write(ADA, 3, 120, [insert("n1", { id: "n1", body: "again" })]),
    ],
  },
  {
    description: "an edit stamped after a delete that crossed it brings back what it wrote alone",
    events: [
      write(ADA, 1, 100, [insert("n1", { id: "n1", body: "first", title: "old title" })]),
      write(ADA, 2, 200, [remove("n1")]),
      write(BOB, 1, 300, [update("n1", { body: "edited" })]),
    ],
  },
  {
    description: "a delete hides the row and preserves individual counter changes",
    events: [
      write(ADA, 1, 100, [insert("n1", { id: "n1", body: "first" }), bump("n1", 2)]),
      write(BOB, 1, 150, [bump("n1", 3)]),
      write(ADA, 2, 200, [remove("n1")]),
    ],
  },
  (() => {
    const refused = write(BOB, 1, 110, [
      update("n1", { body: "refused value" }),
      insert("n9", { id: "n9", body: "a refused row" }),
    ]);
    return {
      description:
        "a blank takes out the value its write set and the row it made, and the older value is back",
      events: [
        write(ADA, 1, 100, [insert("n1", { id: "n1", body: "one" })]),
        refused,
        write(ADA, 2, 120, [update("n1", { title: "kept" })]),
        blankOf(refused),
      ],
    };
  })(),
  (() => {
    const refused = write(BOB, 1, 108, [
      bump("n1", 5),
      bump("n1", -2),
      update("n1", { body: "refused" }),
    ]);
    return {
      description: "a blank removes only its own changes from repeated increments and decrements",
      events: [
        write(ADA, 1, 100, [insert("n1", { id: "n1", body: "one" }), bump("n1", 1)]),
        refused,
        write(BOB, 2, 115, [bump("n1", 2), bump("n1", 2), bump("n1", -1)]),
        write(ADA, 2, 120, [bump("n1", 1)]),
        blankOf(refused),
      ],
    };
  })(),
  (() => {
    const refused = write(BOB, 1, 110, [remove("n1")]);
    return {
      description: "a blank over a delete gives the row and the cells the delete took back",
      events: [
        write(ADA, 1, 100, [insert("n1", { id: "n1", body: "one" })]),
        refused,
        blankOf(refused),
      ],
    };
  })(),
];

/** The records and digests a device holds once it has folded `events` in the order given. */
const folded = async (events: readonly Signed[]) => {
  const engine = createEngine({
    peerId: createIdentity(Uint8Array.from({ length: 32 }, () => 9)).unwrap().peerId,
    clock: createHlcClock({ now: () => Temporal.Instant.fromEpochMilliseconds(50) }),
    store: createMemoryEventStore(),
    keyHolder: HOLDER.peerId,
    merge: MERGE,
  });
  for (const { event, core, sig } of events)
    (await engine.receiveJudged([{ event, core, sig }])).unwrap();
  const rows = [...(engine.state().get(NOTES) ?? [])]
    .map(([k, record]) => ({
      table: String(NOTES),
      key: String(k),
      recordHex: bytesToHex(encodeRecord(record)),
    }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const digests = Object.fromEntries(
    [...tableDigests(engine.state())].map(([table, sum]) => [String(table), String(sum)]),
  );
  return { rows, digests };
};

export async function foldVectors() {
  const cases = [];
  for (const { description, events } of CASES)
    cases.push({
      description,
      events: events.map(({ wire }) => bytesToHex(wire)),
      ...(await folded(events)),
    });
  return {
    holder: HOLDER.peerId,
    merge: { notes: { views: "counter" } },
    cases,
  };
}

if (import.meta.main) {
  const out = new URL("../fold-vectors.json", import.meta.url);
  await Bun.write(out, `${JSON.stringify(await foldVectors(), null, 2)}\n`);
}
