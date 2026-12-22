import type { EventRef, SyncEvent } from "@syncmesh/kernel";

import { MAX_BASIS, parsePeerId, parseSeqNum } from "@syncmesh/kernel";

import type { CborValue } from "./cbor.js";

import { HASH_BYTES } from "./blank-codec.js";
import { isSafeNonNegative } from "./cbor-guards.js";
import { bytesToHex, hexToBytes } from "./hex.js";

/** One reference of an event's basis (event key 13): a sequence alone for its author's own event. */
export const refToCbor = ({ peerId, seqNum, hash }: EventRef): CborValue =>
  hash === undefined ? seqNum : [hexToBytes(peerId).unwrap(), seqNum, hash];

/** One reference of an event by `author` at `seqNum`; `undefined` for anything that is not one. */
function refFromCbor(
  value: CborValue,
  { peerId: author, seqNum }: Pick<SyncEvent, "peerId" | "seqNum">,
): EventRef | undefined {
  if (!Array.isArray(value)) {
    // an author's own reference is to a write it had already made
    const own = isSafeNonNegative(value) ? parseSeqNum(value).unwrapOr(undefined) : undefined;
    return own === undefined || own >= seqNum ? undefined : { peerId: author, seqNum: own };
  }
  const [peer, seq, hash] = value;
  if (value.length !== 3 || !(peer instanceof Uint8Array) || !isSafeNonNegative(seq))
    return undefined;
  if (!(hash instanceof Uint8Array) || hash.byteLength !== HASH_BYTES) return undefined;
  const peerId = parsePeerId(bytesToHex(peer)).unwrapOr(undefined);
  const at = parseSeqNum(seq).unwrapOr(undefined);
  if (peerId === undefined || at === undefined || peerId === author) return undefined;
  return { peerId, seqNum: at, hash };
}

/**
 * Key 13 as this build reads it: one to {@link MAX_BASIS} references, or nothing. Lenient for the
 * reason `schemaVersion` is: a build without the key folds the event whatever it holds.
 */
export function basisFromCbor(
  value: CborValue | undefined,
  by: Pick<SyncEvent, "peerId" | "seqNum">,
): readonly EventRef[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BASIS) return undefined;
  const refs = value.flatMap((ref) => refFromCbor(ref, by) ?? []);
  return refs.length === value.length ? refs : undefined;
}
