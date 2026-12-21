import type { Cursors } from "@syncmesh/engine";
import type {
  KeyedRecord,
  PartitionKey,
  PeerId,
  Procedure,
  SeqNum,
  SyncEvent,
} from "@syncmesh/kernel";

import { eventId, isVisible } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { encodeSnapshotRows } from "@syncmesh/wire";

import type { Sender } from "./sender.js";
import type { RoomState } from "./state.js";

import { rowsFrame } from "./frames.js";
import { belowFloor } from "./retention.js";
import { servesStanding } from "./shared-log.js";

/** Whether a reader holds nothing of what a room's log holds: no position for any author in it. */
const holdsNothing = (theirs: Cursors, runs: Cursors): boolean =>
  runs.size > 0 && [...runs.keys()].every((author) => !theirs.has(author));

/** What sending rows as they stand needs of the socket they go to. */
export interface StandingReader {
  readonly theirs: Cursors;
  /** The slice the socket is served, as its coverage names it. */
  readonly scope: string | undefined;
  /** The partitions the socket's access names; absent in an open room. */
  readonly partitions: readonly PartitionKey[] | undefined;
  /** The live filter, the gate included: asked of each row whose visibility the server decides. */
  readonly wants: (event: SyncEvent) => boolean;
}

/**
 * A row whose visibility the server decides, as the event the gate is asked about: the row as
 * it stands, written by the log's holder. The gate reads events, and below the trim floor the
 * row is all that is left of them.
 */
const rowAsEvent = (holder: PeerId, { table, key, record }: KeyedRecord): SyncEvent | undefined => {
  const stamp = isVisible(record) ? record.writeStamp : record.deleteStamp;
  if (stamp === undefined) return undefined;
  // SAFETY: the first sequence number; the gate reads the change, never the id
  const seqNum = 1 as SeqNum;
  return {
    v: 1,
    id: eventId(holder, seqNum),
    peerId: holder,
    seqNum,
    hlc: stamp.hlc,
    // SAFETY: no procedure wrote a row as it stands; the gate reads the change
    procedure: "" as Procedure,
    ...(record.partition !== undefined && { partition: record.partition }),
    changes: [
      isVisible(record)
        ? {
            kind: "insert",
            table,
            key,
            row: new Map([...record.cells].map(([column, cell]) => [column, cell.value])),
          }
        : { kind: "delete", table, key },
    ],
  };
};

/** One room's set as it goes out: its pages, the statement on the last, the closing mark on the last set's. */
function sendSet(
  sender: Sender,
  set: { readonly pages: readonly Uint8Array[]; readonly statement: Uint8Array },
  closing: { readonly scope: string | undefined } | undefined,
): void {
  for (const [n, page] of set.pages.entries()) {
    const last = n === set.pages.length - 1;
    const ends = last && closing !== undefined;
    sender.send(
      rowsFrame(
        page,
        !last,
        last ? set.statement : undefined,
        ends ? closing.scope : undefined,
        ends ? "closing" : undefined,
      ),
    );
  }
}

/** Per author, the lowest position any of these sets names: what all of them stand for together. */
const lowest = (sets: readonly { readonly coverage: Cursors }[]): Map<PeerId, SeqNum> => {
  const found = new Map<PeerId, SeqNum>();
  for (const { coverage } of sets)
    for (const [author, seq] of coverage)
      if (seq < (found.get(author) ?? Infinity)) found.set(author, seq);
  return found;
};

/**
 * What a reader with nothing, or one below the room's floor, is sent before any event
 * (plan/api-redesign.md, 15.1 part 7): the rows as they stand of every room its slice covers,
 * the rows in no partition among them, each room's in pages with the holder's signed statement
 * on the last; and the rows of tables whose visibility the server decides, as the gate admits
 * each, in no statement. The last set is marked closing: only with every set in hand may the
 * reader adopt a position. Answers the positions the catch-up after them starts from: per
 * author the lowest any set names, where that is past the reader's own; `theirs` when no rows
 * were owed. `undefined` when rows were owed and none could be sent: a room of the slice holds a
 * document, or the log could not be read.
 */
export async function sendStanding(
  room: RoomState,
  sender: Sender,
  reader: StandingReader,
): Promise<Cursors | undefined> {
  const { shared } = room.store;
  const { theirs } = reader;
  if (shared === undefined || !servesStanding(room)) return undefined;
  if (!belowFloor(theirs, room.floor()) && !holdsNothing(theirs, shared.runs(reader.partitions)))
    return theirs;
  const read = (await shared.standingRows?.(reader.partitions)) ?? Result.ok(undefined);
  if (read.isErr() || read.value === undefined) return undefined;
  const { sets, gated } = read.value;
  const admitted = gated.filter((row) => {
    const asked = rowAsEvent(shared.holder, row);
    return asked !== undefined && reader.wants(asked);
  });
  if (admitted.length > 0)
    sender.send(rowsFrame(encodeSnapshotRows(admitted), false, undefined, undefined, "gated"));
  for (const [at, set] of sets.entries())
    sendSet(sender, set, at === sets.length - 1 ? { scope: reader.scope } : undefined);
  const from = new Map(theirs);
  for (const [author, seq] of lowest(sets))
    if (seq > (from.get(author) ?? 0)) from.set(author, seq);
  return from;
}
