import type { ColumnName, KeyedRecord, PeerId, RowKey, SeqNum, TableName } from "@syncmesh/kernel";
import type { Identity, PageCheckpoint } from "@syncmesh/wire";

import { createHlc, parseAdapterId } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import {
  checkpointHash,
  createIdentity,
  encodeRecord,
  encodeSnapshotPage,
  encodeSnapshotRows,
  issueCheckpoint,
  signCheckpoint,
  snapshotHash,
} from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { createStandingRows } from "../standing.js";
import { ACME, T0, peer, relayNoteBody, write } from "./fixtures.js";
import { HOLDER } from "./one-copy-server.js";

/**
 * The document that comes with a row as it stands (plan/api-redesign.md, 15.1 part 7), as a
 * device checks it: the key holder's statement names the document's signed checkpoint beside
 * the rows, and the checkpoint names its snapshot's bytes. A document altered, swapped, left
 * out or signed by anybody else is refused, and the device adopts no position past it.
 */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const NOTES = "notes" as TableName;
const N1 = "n1" as RowKey;
const CONTENT = "content" as ColumnName;
const AT = 2 as SeqNum;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
const OPLOG = parseAdapterId("oplog@1").unwrap();
const ADDRESS = { table: NOTES, key: N1, column: CONTENT };
const SNAPSHOT = new TextEncoder().encode("the document as the server holds it");

/** One note as its author keeps it, and that author. */
const noteRows = async () => {
  const author = peer(82, "acct_82", 82_000);
  await write(author, "n1", "one", ACME);
  const rows: KeyedRecord[] = author.engine
    .rowRecords(NOTES, [N1])
    .map((row) => ({ table: NOTES, ...row }));
  return { rows, author: author.identity.peerId };
};

/** A checkpoint of the note's document over `snapshot`, signed by `producer`. */
const checkpoint = (author: PeerId, snapshot = SNAPSHOT, producer: Identity = HOLDER) => ({
  producer: producer.peerId,
  snapshot,
  checkpoint: signCheckpoint(
    {
      ...ADDRESS,
      adapter: OPLOG,
      covers: new Map([[author, AT]]),
      version: Uint8Array.of(1),
      snapshot: { hash: snapshotHash(snapshot), size: snapshot.length },
      derived: new Map(),
      at: createHlc(T0.epochMilliseconds, 0),
    },
    producer,
  ).wire,
});

/** The key holder's statement over a room's rows and the documents sent with them. */
const statement = (
  rows: readonly KeyedRecord[],
  documents: readonly PageCheckpoint[],
  author: PeerId,
  partition?: typeof ACME,
) =>
  issueCheckpoint(HOLDER, {
    ...(partition !== undefined && { partition }),
    stateHash: checkpointHash(
      rows.map((row) => ({ table: row.table, key: row.key, record: encodeRecord(row.record) })),
      documents.map((document) => document.checkpoint),
    ),
    coverage: new Map([[author, AT]]),
    now: T0,
  });

/** A device of acme, handed acme's set as `sent` and signed as `signed`, then the closing set. */
const take = async (
  rows: readonly KeyedRecord[],
  author: PeerId,
  sent: readonly PageCheckpoint[],
  signed: readonly PageCheckpoint[],
) => {
  const device = peer(81, "acct_81", 81_000, { keyHolder: HOLDER.peerId, partitions: [ACME] });
  const dropped: string[] = [];
  let abandoned = 0;
  const standing = createStandingRows(
    device.context,
    (why) => dropped.push(why),
    () => void (abandoned += 1),
  );
  const page =
    sent.length === 0
      ? encodeSnapshotRows(rows)
      : encodeSnapshotPage({ rows, docs: { checkpoints: sent, complete: true } });
  await standing.take({
    kind: "rows",
    page,
    more: false,
    statement: statement(rows, signed, author, ACME),
  });
  await standing.take({
    kind: "rows",
    page: encodeSnapshotRows([]),
    more: false,
    statement: statement([], [], author),
    role: "closing",
  });
  const head = (await device.engine.docHead(ADDRESS)).unwrap();
  const position = (await device.engine.cursors()).unwrap().get(author);
  return { device, dropped, abandoned, head, position };
};

describe("a document that comes with a row as it stands", () => {
  test("is kept as the key holder signed it, and the position is adopted after it", async () => {
    const { rows, author } = await noteRows();
    const document = checkpoint(author);
    const { device, dropped, abandoned, head, position } = await take(
      rows,
      author,
      [document],
      [document],
    );
    expect(dropped).toEqual([]);
    expect(abandoned).toBe(0);
    expect(relayNoteBody(device, "n1")).toBe("one");
    expect(head?.mode).toBe("checkpoint");
    expect(head?.covers.get(author)).toBe(AT);
    expect((await device.engine.docTail(ADDRESS)).unwrap().snapshot?.bytes).toEqual(SNAPSHOT);
    expect(position).toBe(AT);
  });

  test("with its bytes altered is refused, and no position is adopted", async () => {
    const { rows, author } = await noteRows();
    const document = checkpoint(author);
    const altered = {
      ...document,
      snapshot: SNAPSHOT.map((byte, at) => (at === 0 ? byte ^ 1 : byte)),
    };
    const { dropped, abandoned, head, position } = await take(rows, author, [altered], [document]);
    expect(dropped).toEqual([
      "a document that came with rows as they stand was refused: no position is adopted",
    ]);
    expect(abandoned).toBe(1);
    expect(head).toBeUndefined();
    expect(position).toBeUndefined();
  });

  test("swapped for another the key holder signed is not what the statement names", async () => {
    const { rows, author } = await noteRows();
    const document = checkpoint(author);
    const older = checkpoint(author, new TextEncoder().encode("an earlier document"));
    const { dropped, abandoned, head, position } = await take(rows, author, [older], [document]);
    expect(dropped.join()).toContain("do not match their statement");
    expect(abandoned).toBe(1);
    expect(head).toBeUndefined();
    expect(position).toBeUndefined();
  });

  test("left out of its page is not what the statement names either", async () => {
    const { rows, author } = await noteRows();
    const { dropped, abandoned, position } = await take(rows, author, [], [checkpoint(author)]);
    expect(dropped.join()).toContain("do not match their statement");
    expect(abandoned).toBe(1);
    expect(position).toBeUndefined();
  });

  test("signed by anybody but the key holder is refused, whatever the statement names", async () => {
    const { rows, author } = await noteRows();
    const forged = checkpoint(author, SNAPSHOT, createIdentity(seed(77)).unwrap());
    const { dropped, abandoned, head, position } = await take(rows, author, [forged], [forged]);
    expect(dropped).toHaveLength(1);
    expect(abandoned).toBe(1);
    expect(head).toBeUndefined();
    expect(position).toBeUndefined();
  });
});
