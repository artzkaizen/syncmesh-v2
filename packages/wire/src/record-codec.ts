import type { Cell, ColumnName, PeerId, RowRecord, Stamp } from "@syncmesh/kernel";

import {
  codePointOrder,
  compareStamp,
  createHlc,
  parsePartitionKey,
  parsePeerId,
} from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";

import type { CborValue } from "./cbor.js";

import { decodeCbor } from "./cbor-decode.js";
import { isSafeNonNegative, isString } from "./cbor-guards.js";
import { encodeCbor } from "./cbor.js";
import { bytesToHex, hexToBytes } from "./hex.js";
import { cellFromCbor, cellToCbor } from "./row-codec.js";

export class MalformedRecord extends TaggedError("MalformedRecord")<{ message: string }> {}

const malformed = (message: string) => Result.err(new MalformedRecord({ message }));

/** A peer's id as bytes, converted once per device rather than once per cell; never mutated. */
const peerBytes = new Map<PeerId, Uint8Array>();

const stampToCbor = (stamp: Stamp): CborValue => {
  let bytes = peerBytes.get(stamp.peer);
  if (bytes === undefined) {
    bytes = hexToBytes(stamp.peer).unwrap();
    peerBytes.set(stamp.peer, bytes);
  }
  return [stamp.hlc[0].epochMilliseconds, stamp.hlc[1], bytes];
};

const optional = (stamp: Stamp | undefined): CborValue =>
  stamp === undefined ? null : stampToCbor(stamp);

/**
 * A record's cells in one order everywhere: by column name, compared as UTF-8 bytes (gaps U34).
 * A `Map` keeps the order its cells were first written in, which two devices that folded the same
 * events in different orders do not share, and which a Rust record (a sorted map) never had.
 *
 * @example
 * canonicalCells(record).map(([column]) => column); // ["body", "id", "title"]
 */
export function canonicalCells(record: RowRecord) {
  return [...record.cells].sort(([a], [b]) => codePointOrder(a, b));
}

/**
 * `[cells[[column, value, stamp]], writeStamp | null, deleteStamp | null, partition | null]`,
 * stamps as `[ms, logical, peer]`, the cells in {@link canonicalCells} order: one record has one
 * encoding, whichever order its cells were written in, so a checkpoint over it hashes the same on
 * every device and in both runtimes.
 */
export function encodeRecord(record: RowRecord): Uint8Array {
  const cells = canonicalCells(record).map(([column, cell]): CborValue => [
    column,
    cellToCbor(cell.value),
    stampToCbor(cell.stamp),
  ]);
  return encodeCbor([
    cells,
    optional(record.writeStamp),
    optional(record.deleteStamp),
    record.partition ?? null,
  ]);
}

/**
 * A record as {@link encodeRecord} writes it, with one difference: a cell stamped like the record's
 * `writeStamp` is written `[column, value]` and the stamp is left to the record. What a row costs
 * held in memory rather than on the wire; read back with {@link unpackRecord}, never hashed.
 */
export function packRecord(record: RowRecord): Uint8Array {
  const { writeStamp } = record;
  const cells = canonicalCells(record).map(([column, cell]): CborValue =>
    writeStamp !== undefined && compareStamp(cell.stamp, writeStamp) === 0
      ? [column, cellToCbor(cell.value)]
      : [column, cellToCbor(cell.value), stampToCbor(cell.stamp)],
  );
  return encodeCbor([
    cells,
    optional(writeStamp),
    optional(record.deleteStamp),
    record.partition ?? null,
  ]);
}

export function decodeRecord(bytes: Uint8Array): Result<RowRecord, MalformedRecord> {
  return readRecord(bytes, false);
}

/** A record from {@link packRecord}'s bytes or {@link encodeRecord}'s, whichever `bytes` holds. */
export function unpackRecord(bytes: Uint8Array): Result<RowRecord, MalformedRecord> {
  return readRecord(bytes, true);
}

function readRecord(bytes: Uint8Array, packed: boolean): Result<RowRecord, MalformedRecord> {
  return Result.gen(function* () {
    const value = yield* decodeCbor(bytes).mapError(
      (e) => new MalformedRecord({ message: e.message }),
    );
    if (!Array.isArray(value) || value.length !== 4) return malformed("record is not a quadruple");
    const [cellsValue, writeValue, deleteValue, partitionValue] = value;
    if (!Array.isArray(cellsValue)) return malformed("cells are not an array");
    const writeStamp = yield* optionalStamp(writeValue);
    const deleteStamp = yield* optionalStamp(deleteValue);
    const cells = new Map<ColumnName, Cell>();
    // a run of cells written by one event shares one stamp object, as the fold that made it did
    let last = writeStamp;
    for (const entry of cellsValue) {
      const [column, cell] = yield* decodeCell(entry, packed ? writeStamp : undefined, last);
      cells.set(column, cell);
      last = cell.stamp;
    }
    const stamped = withStamps(cells, writeStamp, deleteStamp);
    if (partitionValue === null) return Result.ok(stamped);
    if (!isString(partitionValue)) return malformed("partition is not text");
    const partition = yield* parsePartitionKey(partitionValue).mapError(
      (e) => new MalformedRecord({ message: e.message }),
    );
    return Result.ok({ ...stamped, partition });
  });
}

function withStamps(
  cells: ReadonlyMap<ColumnName, Cell>,
  writeStamp: Stamp | undefined,
  deleteStamp: Stamp | undefined,
): RowRecord {
  if (writeStamp !== undefined && deleteStamp !== undefined)
    return { cells, writeStamp, deleteStamp };
  if (writeStamp !== undefined) return { cells, writeStamp };
  if (deleteStamp !== undefined) return { cells, deleteStamp };
  return { cells };
}

/**
 * One cell. `implied` is the stamp a packed `[column, value]` pair stands for, and `undefined` where
 * only a triple is a cell; `last` is the stamp the cell before it decoded to, handed back again
 * when this one is the same.
 */
function decodeCell(
  value: CborValue,
  implied: Stamp | undefined,
  last: Stamp | undefined,
): Result<readonly [ColumnName, Cell], MalformedRecord> {
  if (!Array.isArray(value)) return malformed("cell is not a triple");
  if (value.length === 2 && implied === undefined) return malformed("cell is not a triple");
  if (value.length !== 3 && value.length !== 2) return malformed("cell is not a triple");
  const [column, cellValue, stampValue] = value;
  if (!isString(column)) return malformed("column name is not text");
  return Result.gen(function* () {
    const decoded = yield* cellFromCbor(cellValue ?? null).mapError(
      (e) => new MalformedRecord({ message: e.message }),
    );
    const read = stampValue === undefined ? implied : yield* stampFromCbor(stampValue);
    if (read === undefined) return malformed("cell has no stamp");
    const stamp = last !== undefined && compareStamp(read, last) === 0 ? last : read;
    // SAFETY: column naming rules are owned by the schema; the cache only requires text
    return Result.ok([column as ColumnName, { value: decoded, stamp }] as const);
  });
}

const optionalStamp = (value: CborValue | undefined): Result<Stamp | undefined, MalformedRecord> =>
  value === null ? Result.ok(undefined) : stampFromCbor(value);

/**
 * The devices this process has already decoded a stamp for, keyed by their raw bytes.
 *
 * The population is a mesh's device set — a handful, and the same handful for the life of the
 * process — while the *lookups* are one per cell, which is thousands per boot. The key is the
 * bytes read as latin-1 rather than as hex because it is only ever compared, never shown: one
 * string of 32 characters against `bytesToHex`'s loop of 32 `toString`/`padStart`/concat triples,
 * which is the work this exists to stop repeating.
 */
const peers = new Map<string, PeerId>();

const peerKey = (bytes: Uint8Array): string => String.fromCharCode(...bytes);

/** The peer id for these bytes, validated the first time and remembered after. */
function internPeer(bytes: Uint8Array): Result<PeerId, MalformedRecord> {
  const key = peerKey(bytes);
  const known = peers.get(key);
  if (known !== undefined) return Result.ok(known);
  return parsePeerId(bytesToHex(bytes))
    .mapError((e) => new MalformedRecord({ message: e.message }))
    .map((peerId) => {
      peers.set(key, peerId);
      return peerId;
    });
}

function stampFromCbor(value: CborValue | undefined): Result<Stamp, MalformedRecord> {
  if (!Array.isArray(value) || value.length !== 3) return malformed("stamp is not a triple");
  const [ms, logical, peer] = value;
  if (!isSafeNonNegative(ms) || !isSafeNonNegative(logical))
    return malformed("stamp clock is not a pair of integers");
  if (!(peer instanceof Uint8Array)) return malformed("stamp peer is not bytes");
  return internPeer(peer).map((peerId) => ({ hlc: createHlc(ms, logical), peer: peerId }));
}
