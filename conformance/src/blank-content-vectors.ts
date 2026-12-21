import type { ColumnName, PartitionKey, RowKey, SyncEvent, TableName } from "@syncmesh/kernel";
import type { Identity } from "@syncmesh/wire";

import { bytesToHex, issueBlank, signEvent } from "@syncmesh/wire";

/**
 * The blanks of the answer vectors that say what a blank is bound to (plan/api-redesign.md, 15.0
 * parts 1 and 3): one under a reason a later build named, and blanks held against the writes a
 * device may hold under their number. Part of `answer-vectors.json`; regenerated with it.
 */

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixtures: the names a schema would brand */
const NOTES = "notes" as TableName;
const BODY = "body" as ColumnName;
const key = (k: string) => k as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** The blank of `write` as a later build's key holder would sign it, under a reason of its own. */
export const laterBlank = (holder: Identity, write: SyncEvent) => {
  const made = issueBlank(holder, write, { reason: "refused", tag: "NotAllowed" }).event;
  if (made.blank === undefined) throw new Error("fixture: no blank");
  return signEvent(
    { ...made, blank: { ...made.blank, reason: "unknown", named: "vetoed" } },
    holder,
  );
};

/** A sealing that is only a marker byte: enough to make a core whose content is sealed. */
const marked = (salt: number) => ({
  seal: (_partition: PartitionKey, plain: Uint8Array) => Uint8Array.from([salt, ...plain]),
});

/**
 * One blank against the writes a device may hold under its number: `stands` says whether the
 * device takes its write out for it. The blank of a sealed write is over the core without its
 * payload, which its author, who holds the write in the clear, and every carrier can both hash.
 */
export const blankContentVectors = (holder: Identity, author: Identity, write: SyncEvent) => {
  const renumbered = {
    ...write,
    hlc: [write.hlc[0].add({ milliseconds: 5_000 }), write.hlc[1]],
    changes: [
      { kind: "insert", table: NOTES, key: key("n9"), row: new Map([[BODY, "after a restore"]]) },
    ],
  } satisfies SyncEvent;
  const sealed = signEvent(write, author, marked(1));
  const held = (description: string, stands: boolean, wire: Uint8Array) => ({
    description,
    stands,
    heldWireHex: bytesToHex(wire),
  });
  return [
    {
      description: "the blank of a write whose content the key holder read",
      blankWireHex: bytesToHex(issueBlank(holder, write, { reason: "refused", tag: "x" }).wire),
      held: [
        held("the write it was made from", true, signEvent(write, author).wire),
        held(
          "another write under the same number, as a device restored from a backup makes",
          false,
          signEvent(renumbered, author).wire,
        ),
        held(
          "the same changes stamped at another time",
          false,
          signEvent({ ...write, hlc: renumbered.hlc }, author).wire,
        ),
      ],
    },
    {
      description: "the blank of a write the key holder held sealed",
      blankWireHex: bytesToHex(
        issueBlank(holder, write, { reason: "refused", tag: "x" }, sealed.core).wire,
      ),
      held: [
        held("the sealed core the key holder judged", true, sealed.wire),
        held(
          "the same write sealed again under another nonce",
          true,
          signEvent(write, author, marked(2)).wire,
        ),
        held("the write in the clear, as its author holds it", true, signEvent(write, author).wire),
        held(
          "another write under the same number, sealed",
          false,
          signEvent(renumbered, author, marked(1)).wire,
        ),
      ],
    },
  ];
};
