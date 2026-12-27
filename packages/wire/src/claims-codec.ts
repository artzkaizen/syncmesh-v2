import type { JsonValue } from "@syncmesh/kernel";

import { isJsonArray } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";

import type { CborKey, CborValue } from "./cbor.js";

import { encodeCbor } from "./cbor.js";

/** What a server vouches for about a user beside their id and role: JSON, by field name. */
export type Claims = Readonly<Record<string, JsonValue>>;

/** Vouched fields that are not JSON all the way down: bytes, or a key that is no name. */
export class MalformedClaims extends TaggedError("MalformedClaims")<{ message: string }> {}

const malformed = (message: string) => Result.err(new MalformedClaims({ message }));

/* oxlint-disable anti-slop/no-runtime-typeof -- decoding is the I/O boundary; these are the parsers */
export const claimsToCbor = (claims: Claims): CborValue =>
  new Map<CborKey, CborValue>(Object.entries(claims).map(([k, x]) => [k, jsonToCbor(x)]));

const jsonToCbor = (v: JsonValue): CborValue => {
  if (v === null || typeof v !== "object") return v;
  return isJsonArray(v) ? v.map(jsonToCbor) : claimsToCbor(v);
};

function jsonFromCbor(value: CborValue): Result<JsonValue, MalformedClaims> {
  if (value === null || typeof value !== "object") return Result.ok(value);
  if (value instanceof Uint8Array) return malformed("claims cannot carry bytes");
  if (Array.isArray(value)) {
    const items: JsonValue[] = [];
    for (const item of value) {
      const decoded = jsonFromCbor(item);
      if (decoded.isErr()) return decoded;
      items.push(decoded.value);
    }
    return Result.ok(items);
  }
  return value instanceof Map ? claimsFromMap(value) : malformed("unsupported claim shape");
}

function claimsFromMap(map: ReadonlyMap<CborKey, CborValue>): Result<Claims, MalformedClaims> {
  const claims: Record<string, JsonValue> = {};
  for (const [k, x] of map) {
    if (typeof k !== "string") return malformed("claim keys must be text");
    const decoded = jsonFromCbor(x);
    if (decoded.isErr()) return decoded;
    claims[k] = decoded.value;
  }
  return Result.ok(claims);
}
/* oxlint-enable anti-slop/no-runtime-typeof */

/** Absent claims read as none. */
export const claimsFromCbor = (value: CborValue | undefined): Result<Claims, MalformedClaims> => {
  if (value === undefined) return Result.ok({});
  if (value instanceof Uint8Array) return malformed("claims cannot carry bytes");
  return value instanceof Map ? claimsFromMap(value) : malformed("claims is not an object");
};

/** Compares the canonical signed representation, independent of object insertion order. */
export function equalClaims(left: Claims, right: Claims): boolean {
  const a = encodeCbor(claimsToCbor(left));
  const b = encodeCbor(claimsToCbor(right));
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
