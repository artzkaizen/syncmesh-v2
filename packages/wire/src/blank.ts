import type { Blank, RowKey, SyncEvent, TableName } from "@syncmesh/kernel";

import { sha256 } from "@noble/hashes/sha2.js";

import type { VerifiedEvent } from "./envelope.js";
import type { Identity } from "./identity.js";

import { signEvent } from "./envelope.js";
import { contentBytes, encodeEventCore } from "./event-codec.js";

/** The rows an event wrote, by table and key, once each: what its blank names. */
export const touchedRows = (event: Pick<SyncEvent, "changes">): Blank["touched"] => {
  const seen = new Map<string, readonly [TableName, RowKey]>();
  for (const { table, key } of event.changes) seen.set(`${table}\u0000${key}`, [table, key]);
  return [...seen.values()];
};

/**
 * The content hash a blank carries for the event with this signed core: over the core, or for a
 * sealed one over the core without its payload (`contentBytes`).
 *
 * @throws {Panic} When `core` is not an event's core: a blank is made of an event that decoded.
 */
export const contentHash = (core: Uint8Array): Uint8Array =>
  sha256(contentBytes(core).unwrap().whole);

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.byteLength === b.byteLength && a.every((byte, at) => byte === b[at]);

/** A write as a log holds it: the event, and the bytes its author signed where it has them. */
interface HeldWrite {
  readonly event: SyncEvent;
  readonly core?: Uint8Array | undefined;
}

/**
 * Whether `hash` is the content hash of the write `held`: the same content, and not merely the
 * same number. A holder of the clear event is also asked as the sealed core would hash, since
 * whoever took the hash may have held the write sealed. `false` for a core that does not decode.
 */
export function sameContent(hash: Uint8Array, held: HeldWrite): boolean {
  const bytes = contentBytes(held.core ?? encodeEventCore(held.event));
  if (bytes.isErr()) return false;
  const { whole, sealed } = bytes.value;
  return sameBytes(hash, sha256(whole)) || sameBytes(hash, sha256(sealed));
}

/** Whether `blank` stands for the write `held` is, by its {@link sameContent content}. */
export const blankRulesOut = (blank: Pick<Blank, "hash">, held: HeldWrite): boolean =>
  sameContent(blank.hash, held);

/**
 * Signs the blank of one event (plan/api-redesign.md, 15.0 part 3): an entry at that event's id,
 * with its stamp, its procedure and its partition and none of its changes, under the key holder's
 * signature, bound to the event's content by its hash. A log keeps it where the event would be,
 * and whoever holds it hands it over in the event's place.
 *
 * @param holder The key holder ruling the event out; the signer is this identity, never a parameter.
 * @param core The bytes the event's author signed, where the key holder has them. Absent, the
 *   event's own encoding, which is those bytes for every event that is not sealed.
 */
export function issueBlank(
  holder: Identity,
  event: SyncEvent,
  ruling: Pick<Blank, "reason" | "tag">,
  core?: Uint8Array,
): VerifiedEvent {
  const { v, id, peerId, seqNum, hlc, procedure, partition } = event;
  return signEvent(
    {
      v,
      id,
      peerId,
      seqNum,
      hlc,
      procedure,
      ...(partition !== undefined && { partition }),
      changes: [],
      blank: {
        signer: holder.peerId,
        ...ruling,
        touched: touchedRows(event),
        hash: contentHash(core ?? encodeEventCore(event)),
      },
    },
    holder,
  );
}
