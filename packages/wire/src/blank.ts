import type { Blank, RowKey, SyncEvent, TableName } from "@syncmesh/kernel";

import type { VerifiedEvent } from "./envelope.js";
import type { Identity } from "./identity.js";

import { signEvent } from "./envelope.js";

/** The rows an event wrote, by table and key, once each: what its blank names. */
export const touchedRows = (event: Pick<SyncEvent, "changes">): Blank["touched"] => {
  const seen = new Map<string, readonly [TableName, RowKey]>();
  for (const { table, key } of event.changes) seen.set(`${table}\u0000${key}`, [table, key]);
  return [...seen.values()];
};

/**
 * Signs the blank of one event (plan/api-redesign.md, 15.0 part 3): an entry at that event's id,
 * with its stamp, its procedure and its partition and none of its changes, under the key holder's
 * signature. A log keeps it where the event would be, and whoever holds it hands it over in the
 * event's place.
 *
 * @param holder The key holder ruling the event out; the signer is this identity, never a parameter.
 */
export function issueBlank(
  holder: Identity,
  event: SyncEvent,
  ruling: Pick<Blank, "reason" | "tag">,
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
      blank: { signer: holder.peerId, ...ruling, touched: touchedRows(event) },
    },
    holder,
  );
}
