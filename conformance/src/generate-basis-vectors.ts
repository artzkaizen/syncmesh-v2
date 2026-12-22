/**
 * Regenerates conformance/basis-vectors.json from fixed seeds. Run only when event key 13
 * deliberately changes (README rule 3): `bun conformance/src/generate-basis-vectors.ts`.
 *
 * The events a write's permission rested on (D53), frozen in both halves:
 *
 * - **events**: key 13 as each build reads it. A list that is not one to sixteen references in
 *   the two forms reads as no reference, and never as a reason to refuse the event: a build
 *   without the key folds the event whatever it holds. `basis` is what the event decodes to.
 * - **matches**: a reference's content hash against the events a holder may have under that
 *   number, by the two hashes a blank is checked by.
 */
import type { ColumnName, PartitionKey, Procedure, RowKey, TableName } from "@syncmesh/kernel";
import type { EventRef, PeerId, SyncEvent } from "@syncmesh/kernel";

import { MAX_BASIS, createHlc, eventId, parseSeqNum } from "@syncmesh/kernel";
import {
  bytesToHex,
  contentHash,
  createIdentity,
  decodeCbor,
  encodeCbor,
  encodeEventCore,
  hexToBytes,
  signEvent,
  type CborKey,
  type CborValue,
} from "@syncmesh/wire";

import { AUTHOR_SEED, HOLDER_SEED } from "./generate-receipt-vectors.js";

const T0 = 1_700_000_000_000;

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixtures: the names a schema would brand */
const NOTES = "notes" as TableName;
const N1 = "n1" as RowKey;
const OWNER = "ownerId" as ColumnName;
const BODY = "body" as ColumnName;
const EDIT = "notes.edit" as Procedure;
const ACME = "org:acme" as PartitionKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const seq = (n: number) => parseSeqNum(n).unwrap();

const update = (peerId: PeerId, n: number, column: ColumnName, value: string) => {
  const seqNum = seq(n);
  return {
    v: 1,
    id: eventId(peerId, seqNum),
    peerId,
    seqNum,
    hlc: createHlc(T0 + n, 0),
    procedure: EDIT,
    partition: ACME,
    changes: [{ kind: "update", table: NOTES, key: N1, patch: new Map([[column, value]]) }],
  } satisfies SyncEvent;
};

/** The core with key 13 replaced by `value`: what a device that wrote something odd there sends. */
function withKey13(core: Uint8Array, value: CborValue): Uint8Array {
  const map = decodeCbor(core).unwrap();
  if (!(map instanceof Map)) throw new Error("fixture: a core is a map");
  return encodeCbor(new Map<CborKey, CborValue>([...map, [13, value]]));
}

/** A sealing that is only a marker byte: enough to make a core whose content is sealed. */
const marked = (salt: number) => ({
  seal: (_partition: PartitionKey, plain: Uint8Array) => Uint8Array.from([salt, ...plain]),
});

/** The hand-over the vectors turn on: one event in `org:acme`, by the holder's key. */
export const createTransfer = () =>
  update(createIdentity(HOLDER_SEED).unwrap().peerId, 2, OWNER, "acct_author");

export function basisVectors() {
  const giver = createIdentity(HOLDER_SEED).unwrap();
  const author = createIdentity(AUTHOR_SEED).unwrap();
  const transfer = createTransfer();
  const hash = contentHash(encodeEventCore(transfer));
  const theirs = { peerId: giver.peerId, seqNum: seq(2), hash };
  const own = { peerId: author.peerId, seqNum: seq(3) };
  const edit = update(author.peerId, 4, BODY, "mine now");
  const plain = encodeEventCore(edit);
  const wireRef = [hexToBytes(giver.peerId).unwrap(), 2, hash];
  const odd = (description: string, value: CborValue) => ({
    description,
    core: withKey13(plain, value),
    basis: [] satisfies EventRef[],
  });
  const cases: { description: string; core: Uint8Array; basis: readonly EventRef[] }[] = [
    { description: "an edit that refers to nothing carries no key 13", core: plain, basis: [] },
    {
      description: "an edit that rests on another device's transfer names it by id and content",
      core: encodeEventCore({ ...edit, basis: [theirs] }),
      basis: [theirs],
    },
    {
      description: "an edit that rests on its author's own write names its sequence alone",
      core: encodeEventCore({ ...edit, basis: [own] }),
      basis: [own],
    },
    {
      description: "both at once, in the order they were written",
      core: encodeEventCore({ ...edit, basis: [own, theirs] }),
      basis: [own, theirs],
    },
    odd("text where the list should be reads as no reference", "transfer"),
    odd("an empty list reads as no reference", []),
    odd("an own reference to the event itself reads as no reference", [4]),
    odd("an own reference to a later event reads as no reference", [5]),
    odd("sequence 0 reads as no reference", [0]),
    odd("a hash of 31 bytes reads as no reference", [
      [hexToBytes(giver.peerId).unwrap(), 2, hash.slice(1)],
    ]),
    odd("another device's event with no hash reads as no reference", [
      [hexToBytes(giver.peerId).unwrap(), 2],
    ]),
    odd("the author's own event in the long form reads as no reference", [
      [hexToBytes(author.peerId).unwrap(), 3, hash],
    ]),
    odd("one reference that is not one spoils the list", [wireRef, "x"]),
    odd(
      `more than ${MAX_BASIS} references read as none`,
      Array.from({ length: MAX_BASIS + 1 }, () => wireRef),
    ),
  ];
  const sealed = signEvent(transfer, giver, marked(1));
  const held = (description: string, matches: boolean, wire: Uint8Array) => ({
    description,
    matches,
    heldWireHex: bytesToHex(wire),
  });
  const reused = update(giver.peerId, 2, OWNER, "acct_somebody_else");
  return {
    authorId: author.peerId,
    events: cases.map(({ description, core, basis }) => ({
      description,
      coreHex: bytesToHex(core),
      sigHex: bytesToHex(author.sign(core)),
      basis: basis.map((ref) => ({
        peerId: ref.peerId,
        seq: Number(ref.seqNum),
        hashHex: ref.hash === undefined ? null : bytesToHex(ref.hash),
      })),
      reencodes: bytesToHex(core) === bytesToHex(plain) || basis.length > 0,
    })),
    matches: [
      {
        description: "a reference to a transfer its author read in the clear",
        hashHex: bytesToHex(hash),
        held: [
          held("the transfer itself", true, signEvent(transfer, giver).wire),
          held("another write under the same number", false, signEvent(reused, giver).wire),
        ],
      },
      {
        description: "a reference to a transfer its author held sealed",
        hashHex: bytesToHex(contentHash(sealed.core)),
        held: [
          held("the same write sealed again", true, signEvent(transfer, giver, marked(2)).wire),
          held("the transfer in the clear", true, signEvent(transfer, giver).wire),
          held(
            "another write under the same number, stamped at another time",
            false,
            signEvent({ ...reused, hlc: createHlc(T0 + 9, 0) }, giver, marked(1)).wire,
          ),
        ],
      },
    ],
  };
}

if (import.meta.main) {
  const out = new URL("../basis-vectors.json", import.meta.url);
  await Bun.write(out, `${JSON.stringify(basisVectors(), null, 2)}\n`);
}
