import type { Blank, RowKey, TableName } from "@syncmesh/kernel";

import { parsePeerId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { CborValue } from "./cbor.js";

import { isString } from "./cbor-guards.js";
import { bytesToHex, hexToBytes } from "./hex.js";
import { MalformedEvent, malformed } from "./malformed-event.js";
import { asKey, asTable } from "./row-codec.js";

/** The reasons this build has a name for; any other is read as `unknown` and kept as written. */
const BLANK_REASONS = new Set<string>(["refused", "erased"] satisfies Blank["reason"][]);

const isBlankReason = (value: string): value is Exclude<Blank["reason"], "unknown"> =>
  BLANK_REASONS.has(value);

/** The bytes of a content hash: SHA-256's. */
export const HASH_BYTES = 32;

export const blankToCbor = (blank: Blank): CborValue => [
  hexToBytes(blank.signer).unwrap(),
  blank.named ?? blank.reason,
  blank.tag,
  blank.touched.map(([table, key]): CborValue => [table, key]),
  blank.hash,
];

/**
 * Key 12 as a {@link Blank}, or `undefined` when the core has none. A reason with no name here
 * reads as `unknown` and the entry is a blank all the same; elements past the hash are a later
 * build's and are set aside. Anything else is malformed.
 */
export function blankFromCbor(
  value: CborValue | undefined,
): Result<Blank | undefined, MalformedEvent> {
  if (value === undefined) return Result.ok(undefined);
  if (!Array.isArray(value) || value.length < 5) return malformed("blank is not five things");
  const [signer, reason, tag, touched, hash] = value;
  if (!(signer instanceof Uint8Array)) return malformed("blank signer is not bytes");
  if (!isString(reason)) return malformed("blank reason is not text");
  if (!isString(tag)) return malformed("blank tag is not text");
  if (!Array.isArray(touched)) return malformed("blank rows are not an array");
  if (!(hash instanceof Uint8Array) || hash.byteLength !== HASH_BYTES)
    return malformed("blank content hash is not a hash");
  const read = isBlankReason(reason) ? { reason } : { reason: "unknown" as const, named: reason };
  return Result.gen(function* () {
    const rows = yield* touchedFromCbor(touched);
    const by = yield* parsePeerId(bytesToHex(signer)).mapError(
      (e) => new MalformedEvent({ message: e.message }),
    );
    return Result.ok({ signer: by, ...read, tag, touched: rows, hash });
  });
}

/** The rows a blank names, each `[table, key]`. */
function touchedFromCbor(touched: readonly CborValue[]): Result<Blank["touched"], MalformedEvent> {
  const rows: [TableName, RowKey][] = [];
  for (const row of touched) {
    if (!Array.isArray(row) || row.length !== 2) return malformed("a blank row is not a pair");
    const [table, key] = row;
    if (!isString(table) || !isString(key)) return malformed("a blank row is not text");
    rows.push([asTable(table), asKey(key)]);
  }
  return Result.ok(rows);
}
