import type { CborValue } from "@syncmesh/wire";

import { omitUndefined } from "@syncmesh/result";
import {
  bytesToHex,
  decodeCbor,
  encodeCbor,
  hexToBytes,
  isSafeNonNegative,
  sha256,
} from "@syncmesh/wire";

import { KIND, frameClass } from "./frame-parts.js";

/** A record goes by the first eight bytes of its hash: enough to tell those of one mesh apart. */
const NAME_BYTES = 8;
const MENTION = 0;
const ANSWER = 1;

/** What two devices say of the access records they hold, by name. */
export type RecordsSaid =
  /** The sender has these. `id` is what an answer goes by; a peer of before gives none. */
  | { readonly kind: "mention"; readonly names: readonly string[]; readonly id?: number }
  /**
   * Of the ones mentioned, the sender lacks these and wants them from this device; and lacks `later`
   * too, which it asked somebody else for. The rest of what the mention `to` named it has.
   */
  | {
      readonly kind: "answer";
      readonly names: readonly string[];
      readonly later: readonly string[];
      readonly to?: number;
    };

const joined = (names: readonly string[]): Uint8Array => hexToBytes(names.join("")).unwrap();
const split = (value: CborValue | undefined): readonly string[] | undefined => {
  if (!(value instanceof Uint8Array) || value.length % NAME_BYTES !== 0) return undefined;
  return bytesToHex(value).match(new RegExp(`.{${String(2 * NAME_BYTES)}}`, "g")) ?? [];
};

const numbered = (value: number | undefined): readonly number[] =>
  value === undefined ? [] : [value];
const number = (value: CborValue | undefined): number | undefined =>
  isSafeNonNegative(value) ? value : undefined;

export const recordsFrame = (said: RecordsSaid): Uint8Array =>
  encodeCbor(
    said.kind === "mention"
      ? [KIND.records, MENTION, joined(said.names), ...numbered(said.id)]
      : [KIND.records, ANSWER, joined(said.names), joined(said.later), ...numbered(said.to)],
  );

export const readRecordsFrame = (frame: Uint8Array): RecordsSaid | undefined => {
  if (frameClass(frame) !== KIND.records) return undefined;
  const parts = decodeCbor(frame).unwrapOr(undefined);
  if (!Array.isArray(parts)) return undefined;
  const [, kind, named, ...rest] = parts;
  const names = split(named);
  if (names === undefined) return undefined;
  if (kind === MENTION)
    return { kind: "mention", names, ...omitUndefined({ id: number(rest[0]) }) };
  const later = split(rest[0]);
  if (kind !== ANSWER || later === undefined) return undefined;
  return { kind: "answer", later, names, ...omitUndefined({ to: number(rest[1]) }) };
};

const names = new WeakMap<Uint8Array, string>();
/** What a record goes by. */
export const nameRecord = (wire: Uint8Array): string => {
  const known = names.get(wire);
  if (known !== undefined) return known;
  const name = bytesToHex(sha256(wire).subarray(0, NAME_BYTES));
  names.set(wire, name);
  return name;
};
