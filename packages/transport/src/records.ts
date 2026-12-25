import type { CborValue } from "@syncmesh/wire";

import { bytesToHex, decodeCbor, encodeCbor, hexToBytes, sha256 } from "@syncmesh/wire";

import { KIND, frameClass } from "./frame-parts.js";

/** A record goes by the first eight bytes of its hash: enough to tell those of one mesh apart. */
const NAME_BYTES = 8;
const MENTION = 0;
const ANSWER = 1;

/** What two devices say of the access records they hold, by name. */
export type RecordsSaid =
  /** The sender has these. */
  | { readonly kind: "mention"; readonly names: readonly string[] }
  /**
   * Of the ones mentioned, the sender lacks these and wants them from this device; and lacks `later`
   * too, which it asked somebody else for. The rest it has.
   */
  | {
      readonly kind: "answer";
      readonly names: readonly string[];
      readonly later: readonly string[];
    };

const joined = (names: readonly string[]): Uint8Array => hexToBytes(names.join("")).unwrap();
const split = (value: CborValue | undefined): readonly string[] | undefined => {
  if (!(value instanceof Uint8Array) || value.length % NAME_BYTES !== 0) return undefined;
  return bytesToHex(value).match(new RegExp(`.{${String(2 * NAME_BYTES)}}`, "g")) ?? [];
};

export const recordsFrame = (said: RecordsSaid): Uint8Array =>
  encodeCbor(
    said.kind === "mention"
      ? [KIND.records, MENTION, joined(said.names)]
      : [KIND.records, ANSWER, joined(said.names), joined(said.later)],
  );

export const readRecordsFrame = (frame: Uint8Array): RecordsSaid | undefined => {
  if (frameClass(frame) !== KIND.records) return undefined;
  const parts = decodeCbor(frame).unwrapOr(undefined);
  if (!Array.isArray(parts)) return undefined;
  const [names, later] = [split(parts[2]), split(parts[3])];
  if (names === undefined) return undefined;
  if (parts[1] === MENTION) return { kind: "mention", names };
  return parts[1] === ANSWER && later !== undefined ? { kind: "answer", later, names } : undefined;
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
