import type { Coverage } from "@syncmesh/engine";
import type { KeyedRecord, PeerId, SeqNum, TableName } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { parseSeqNum } from "@syncmesh/kernel";
import { decodeSnapshotRows, encodeRecord, verifyCheckpoint } from "@syncmesh/wire";

import type { RelayFrame } from "./frames.js";
import type { RoomCustody } from "./room-custody.js";

type RowsFrame = Extract<RelayFrame, { kind: "rows" }>;

/** The rows of one set by table, as a repair takes them. */
const byTable = (rows: readonly KeyedRecord[]) => {
  const tables = new Map<TableName, KeyedRecord[]>();
  for (const row of rows) tables.set(row.table, [...(tables.get(row.table) ?? []), row]);
  return tables;
};

/** A statement's coverage as cursors: a count that is no sequence is left out. */
const cursors = (coverage: ReadonlyMap<PeerId, number>): Map<PeerId, SeqNum> => {
  const synced = new Map<PeerId, SeqNum>();
  for (const [peer, seq] of coverage) {
    const parsed = parseSeqNum(seq);
    if (parsed.isOk()) synced.set(peer, parsed.value);
  }
  return synced;
};

/**
 * What a device does with rows as they stand off a relay link (plan/api-redesign.md, 15.0 part 3
 * and 15.1 part 7). Pages are gathered until a set's last one. A set with no statement is merged
 * by the engine's repair and adopts no position: what comes with a blank. A set that ends with
 * the key holder's signed statement is installed with the coverage the statement names, once the
 * signature is the key holder's and the rows hash to what it signed; a set that fails either
 * check is dropped whole, and said.
 *
 * @returns What to hand each `rows` frame, in order; it answers once the frame is acted on.
 */
export function createStandingRows(
  context: Pick<TransportContext, "engine" | "answers" | "trust">,
  dropped: (why: string) => void,
) {
  const { engine } = context;
  let pages: KeyedRecord[] = [];
  let broken = false;

  const merge = async (rows: readonly KeyedRecord[]): Promise<void> => {
    for (const [table, records] of byTable(rows)) {
      const repaired = await engine.repairRows(table, records);
      if (repaired.isErr()) dropped(`rows as they stand were refused: ${repaired.error.message}`);
    }
  };

  const install = async (
    rows: readonly KeyedRecord[],
    statement: Uint8Array,
    scope: string | undefined,
  ): Promise<void> => {
    const signer = context.answers?.keyHolder ?? context.trust;
    if (signer === undefined) {
      dropped("rows as they stand came with a statement and this device believes no key holder");
      return;
    }
    const hashed = rows.map((row) => ({
      table: String(row.table),
      key: String(row.key),
      record: encodeRecord(row.record),
    }));
    const verified = verifyCheckpoint(statement, signer, hashed);
    if (verified.isErr()) {
      dropped(`rows as they stand do not match their statement: ${verified.error.message}`);
      return;
    }
    // the positions are true for the slice the room served this device, and adopted as that:
    // unscoped, they would claim every write of those authors, in rooms this one never serves
    const adopted: Coverage = {
      synced: cursors(verified.value.coverage),
      local: new Map(),
      ...(scope !== undefined && { scope }),
    };
    const installed = await engine.installSnapshot({ rows, coverage: adopted });
    if (installed.isErr()) dropped(`rows as they stand were refused: ${installed.error.message}`);
  };

  return async (frame: RowsFrame): Promise<void> => {
    const decoded = decodeSnapshotRows(frame.page);
    if (decoded.isErr()) {
      broken = true;
      dropped(`a page of rows as they stand does not decode: ${decoded.error.message}`);
    } else pages.push(...decoded.value);
    if (frame.more) return;
    const rows = pages;
    const whole = !broken;
    pages = [];
    broken = false;
    // a set with a page missing is not the rows the statement signed, and is not merged either
    if (!whole) return;
    if (frame.statement === undefined) await merge(rows);
    else await install(rows, frame.statement, frame.scope);
  };
}

/**
 * A session's custody with the two frames of the key holder's beside it: its signed answer to a
 * write, handed to this device's carrier of answers, and rows as they stand. Rows are taken one
 * set after another on a chain of their own: a set joins what the device holds, whichever of the
 * set and the events around it lands first.
 */
export function takingAnswers(
  custody: RoomCustody,
  context: Pick<TransportContext, "engine" | "answers" | "trust">,
  hooks: { readonly onDropped: (why: string) => void },
): RoomCustody {
  const standing = createStandingRows(context, hooks.onDropped);
  let rows: Promise<void> = Promise.resolve();
  return {
    ...custody,
    take: (frame) => {
      if (frame.kind === "answer") {
        const dropped = context.answers?.take(frame.wire);
        if (dropped !== undefined) hooks.onDropped(dropped);
      } else if (frame.kind === "rows") {
        rows = rows
          .then(() => standing(frame))
          .catch((cause: unknown) =>
            hooks.onDropped(`rows as they stand failed: ${String(cause)}`),
          );
      } else return custody.take(frame);
      return true;
    },
  };
}
