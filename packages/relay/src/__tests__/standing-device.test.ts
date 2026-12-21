import type { KeyedRecord, RowKey, TableName } from "@syncmesh/kernel";

import {
  checkpointHash,
  encodeRecord,
  encodeSnapshotRows,
  issueBlank,
  issueCheckpoint,
} from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { createStandingRows } from "../standing.js";
import { ACME, GLOBEX, T0, editNote, peer, relayNoteBody, write } from "./fixtures.js";
import { HOLDER } from "./one-copy-server.js";

/**
 * What a device makes of rows as they stand, whoever sent them (plan/api-redesign.md, 15.0 part
 * 3 and 15.1 part 7): an unsigned set is believed only for rows a blank of the key holder's
 * names, in that blank's partition; no set may hold a row outside what the device's access
 * names; rows the server's gate admitted are joined only for tables the device knows it decides;
 * and a position is adopted only with a set for every room of the device's slice in hand.
 */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const NOTES = "notes" as TableName;
const key = (k: string) => k as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** A device of acme alone, and what it says it dropped. */
const reader = (n: number) => {
  const device = peer(n, `acct_${n}`, n * 1_000, { keyHolder: HOLDER.peerId, partitions: [ACME] });
  const dropped: string[] = [];
  const standing = createStandingRows(device.context, (why) => dropped.push(why));
  return { ...device, dropped, standing };
};
/** One note as another device keeps it: the record a set of rows would carry. */
const noteRows = async (n: number, id: string, body: string, partition = ACME) => {
  const holder = peer(n, `acct_${n}`, n * 1_000);
  await write(holder, id, body, partition);
  const edit = await editNote(holder, id, `${body}, edited`, partition);
  const rows: KeyedRecord[] = holder.engine
    .rowRecords(NOTES, [key(id)])
    .map((row) => ({ table: NOTES, ...row }));
  return { rows, edit };
};
const page = (rows: readonly KeyedRecord[]) => ({
  kind: "rows" as const,
  page: encodeSnapshotRows(rows),
  more: false,
});
const blankFor = (edit: Awaited<ReturnType<typeof noteRows>>["edit"], signer = HOLDER) =>
  issueBlank(signer, edit, { reason: "refused", tag: "NotAllowed" }).event;
const statement = (rows: readonly KeyedRecord[], partition?: typeof ACME) =>
  issueCheckpoint(HOLDER, {
    ...(partition !== undefined && { partition }),
    stateHash: checkpointHash(
      rows.map((row) => ({ table: row.table, key: row.key, record: encodeRecord(row.record) })),
    ),
    coverage: new Map(),
    now: T0,
  });

describe("rows with no statement", () => {
  test("are joined when a blank of the key holder's names them, in the blank's partition", async () => {
    const device = reader(81);
    const { rows, edit } = await noteRows(82, "n1", "one");
    device.standing.saw(blankFor(edit));
    await device.standing.take(page(rows));
    expect(device.dropped).toEqual([]);
    expect(relayNoteBody(device, "n1")).toBe("one, edited");
  });

  test("are dropped whole when no blank names them, or the blank is not the key holder's", async () => {
    const { rows, edit } = await noteRows(84, "n1", "one");
    const unnamed = reader(83);
    await unnamed.standing.take(page(rows));
    const forged = reader(85);
    forged.standing.saw(blankFor(edit, peer(86, "acct_86").identity));
    await forged.standing.take(page(rows));
    // one row named and one not: the set is dropped whole
    const partly = reader(87);
    const other = await noteRows(88, "n2", "two");
    partly.standing.saw(blankFor(edit));
    await partly.standing.take(page([...rows, ...other.rows]));
    for (const device of [unnamed, forged, partly]) {
      expect(device.dropped).toHaveLength(1);
      expect(device.dropped[0]).toContain("named by no blank of the key holder's");
      expect(relayNoteBody(device, "n1")).toBeUndefined();
    }
  });

  test("are dropped when the record is in another partition than the blank that names its key", async () => {
    // a device of both organizations: the globex row is one it may hold, and still not this blank's
    const device = peer(89, "acct_89", 89_000, { keyHolder: HOLDER.peerId });
    const dropped: string[] = [];
    const standing = createStandingRows(device.context, (why) => dropped.push(why));
    const acme = await noteRows(90, "n1", "acme's");
    const globex = await noteRows(91, "n1", "globex's", GLOBEX);
    standing.saw(blankFor(acme.edit));
    await standing.take(page(globex.rows));
    expect(dropped).toHaveLength(1);
    expect(relayNoteBody(device, "n1")).toBeUndefined();
  });
});

describe("any set of rows", () => {
  test("is dropped when it holds a row of a partition the device's access does not name", async () => {
    const { rows, edit } = await noteRows(93, "g1", "globex's", GLOBEX);
    const unsigned = reader(92);
    unsigned.standing.saw(blankFor(edit));
    await unsigned.standing.take(page(rows));
    const signed = reader(94);
    await signed.standing.take({ ...page([]), statement: statement([]) });
    await signed.standing.take({
      ...page(rows),
      statement: statement(rows, GLOBEX),
      role: "closing",
    });
    for (const device of [unsigned, signed]) {
      expect(device.dropped.some((why) => why.includes("access does not name"))).toBe(true);
      expect(relayNoteBody(device, "g1")).toBeUndefined();
      expect(device.engine.coverage().synced.size).toBe(0);
    }
  });

  test("that came through the server's gate is joined only for tables the device knows the server decides", async () => {
    const { rows } = await noteRows(96, "n1", "one");
    const plain = reader(95);
    await plain.standing.take({ ...page(rows), role: "gated" });
    expect(plain.dropped[0]).toContain("whose visibility it does not decide");
    expect(relayNoteBody(plain, "n1")).toBeUndefined();
    // the same rows, on a device whose manifest says the server decides who sees `notes`
    const device = peer(97, "acct_97", 97_000, { keyHolder: HOLDER.peerId, partitions: [ACME] });
    const dropped: string[] = [];
    const gated = createStandingRows(
      { ...device.context, withheld: { tables: new Set(["notes"]), author: HOLDER.peerId } },
      (why) => dropped.push(why),
    );
    await gated.take({ ...page(rows), role: "gated" });
    expect(dropped).toEqual([]);
    expect(relayNoteBody(device, "n1")).toBe("one, edited");
    expect(device.engine.coverage().synced.size).toBe(0);
  });
});
