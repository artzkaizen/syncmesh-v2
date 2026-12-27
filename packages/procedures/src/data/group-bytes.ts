import type { CellValue, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { CborValue, GroupKeys, Identity, SignedRecord } from "@syncmesh/wire";

import { parsePeerId } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import {
  bytesToHex,
  cellFromCbor,
  cellToCbor,
  decodeCbor,
  encodeCbor,
  hexToBytes,
  readGroups,
  verify,
} from "@syncmesh/wire";

/** What was handed over is no group's rows, or not from somebody who owns that group. */
export class GroupUnreadable extends TaggedError("GroupUnreadable")<{ message: string }> {}

/** One row of a group: its key, and its columns by the names the schema gives them. */
export type GroupRow = readonly [key: string, row: Readonly<Record<string, CellValue>>];

/** One document of a group's rows, as the bytes a new one starts from. */
export interface GroupDocument {
  readonly table: string;
  readonly key: string;
  readonly column: string;
  readonly snapshot: Uint8Array;
}

/** A group's rows as an owner's phone had them. */
export interface GroupRows {
  readonly partition: string;
  readonly id: string;
  readonly name: string;
  readonly at: Temporal.Instant;
  /** Everybody in the group, by the id its rows know them by. */
  readonly people: readonly string[];
  readonly tables: Readonly<Record<string, readonly GroupRow[]>>;
  readonly documents: readonly GroupDocument[];
}

/** The same, and whose group it was. */
export interface ReadGroupRows extends GroupRows {
  readonly recovery: PeerId;
}

const KIND = "syncmesh/group-rows";

const writeRow = ([key, row]: GroupRow): CborValue => [
  key,
  Object.entries(row).map(([name, value]) => [name, cellToCbor(value)]),
];

/** A group's rows as bytes its owner signed, with the records that say who owns it. */
export function writeGroupRows(
  { partition, id, name, at, people, tables, documents }: GroupRows,
  signer: Identity,
  records: readonly SignedRecord[],
): Uint8Array {
  const said: readonly CborValue[] = [
    KIND,
    [partition, id, name],
    at.epochMilliseconds,
    people,
    Object.entries(tables).map(([table, rows]) => [table, rows.map(writeRow)]),
    documents.map((each) => [each.table, each.key, each.column, each.snapshot]),
  ];
  const core = encodeCbor(said);
  const keys = records.map((record) => [record.core, record.sig]);
  return encodeCbor([core, signer.sign(core), hexToBytes(signer.peerId).unwrap(), keys]);
}

/* oxlint-disable anti-slop/no-runtime-typeof -- the wire boundary of what a phone wrote: each part is narrowed here before anything believes it */
const isList = (value: CborValue | undefined): value is readonly CborValue[] =>
  Array.isArray(value);
const list = (value: CborValue | undefined): readonly CborValue[] => (isList(value) ? value : []);
const text = (value: CborValue | undefined): string => (typeof value === "string" ? value : "");
const bytesOf = (value: CborValue | undefined): Uint8Array =>
  value instanceof Uint8Array ? value : new Uint8Array();
const instant = (value: CborValue | undefined): Temporal.Instant =>
  Temporal.Instant.fromEpochMilliseconds(typeof value === "number" ? Math.trunc(value) : 0);
/* oxlint-enable anti-slop/no-runtime-typeof */

const readRow = (value: CborValue): GroupRow => {
  const [key, cells] = list(value);
  const row = list(cells).flatMap((cell) => {
    const [name, held = null] = list(cell);
    return cellFromCbor(held)
      .map((read) => [[text(name), read] as const])
      .unwrapOr([]);
  });
  return [text(key), Object.fromEntries(row)];
};

const readDocument = (value: CborValue): GroupDocument => {
  const [table, key, column, snapshot] = list(value);
  return { table: text(table), key: text(key), column: text(column), snapshot: bytesOf(snapshot) };
};

const refused = (message: string) => Result.err(new GroupUnreadable({ message }));

/** The group whose owner has this key now, by what its words signed. */
const ownedWith = (records: readonly SignedRecord[], key: PeerId): GroupKeys | undefined =>
  readGroups(records).find(({ owners, ended }) =>
    owners.some(({ signing }) => signing === key && !ended.has(signing)),
  );

/** A group's rows read from bytes, once they are found to be signed by somebody who owns it. */
export function readGroupRows(bytes: Uint8Array): ResultType<ReadGroupRows, GroupUnreadable> {
  const [core, sig, by, keys] = list(decodeCbor(bytes).unwrapOr(null));
  const key = parsePeerId(bytesToHex(bytesOf(by))).unwrapOr(undefined);
  if (key === undefined || !verify(bytesOf(core), bytesOf(sig), bytesOf(by)))
    return refused("these bytes are not a group's rows");
  const records = list(keys).map((each) => {
    const [said, signature] = list(each);
    return { core: bytesOf(said), sig: bytesOf(signature) };
  });
  const group = ownedWith(records, key);
  if (group === undefined)
    return refused("nobody who owns the group signed these rows, or their key was replaced since");
  const [kind, named, at, people, tables, documents] = list(
    decodeCbor(bytesOf(core)).unwrapOr(null),
  );
  if (kind !== KIND) return refused("these bytes are not a group's rows");
  const [partition, id, name] = list(named);
  return Result.ok({
    recovery: group.recovery,
    partition: text(partition),
    id: text(id),
    name: text(name),
    at: instant(at),
    people: list(people).map(text),
    tables: Object.fromEntries(
      list(tables).map((each) => {
        const [table, rows] = list(each);
        return [text(table), list(rows).map(readRow)];
      }),
    ),
    documents: list(documents).map(readDocument),
  });
}
