/**
 * Regenerates conformance/answer-vectors.json from fixed seeds. Run only when the answer or the
 * blank deliberately changes (README rule 3): `bun conformance/src/generate-answer-vectors.ts`.
 *
 * The two records the key holder signs about a write (plan/api-redesign.md, 15.0 part 3 and 15.1
 * part 4): its answer, and the blank that stands in a log where a refused write would. Under the
 * same seeds as the receipt vectors: the key holder is the holder there, the author the author.
 */
import type {
  ColumnName,
  PartitionKey,
  Procedure,
  RowKey,
  SyncEvent,
  TableName,
} from "@syncmesh/kernel";
import type { AnswerVerdict } from "@syncmesh/wire";

import { createHlcClock, eventId, parseSeqNum } from "@syncmesh/kernel";
import { answerFrame } from "@syncmesh/transport";
import {
  bytesToHex,
  contentHash,
  createIdentity,
  encodeEventCore,
  hexToBytes,
  issueAnswer,
  issueBlank,
  signEvent,
} from "@syncmesh/wire";

import { blankContentVectors, laterBlank } from "./blank-content-vectors.js";
import { AUTHOR_SEED, HOLDER_SEED, NOW } from "./generate-receipt-vectors.js";

const seq = (n: number) => parseSeqNum(n).unwrap();

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixtures: the names a schema would brand */
const NOTES = "notes" as TableName;
const BODY = "body" as ColumnName;
const ACME = "org:acme" as PartitionKey;
const EDIT = "notes.edit" as Procedure;
const key = (k: string) => k as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** The write the blank vectors rule out: two rows of one table, by the author, in one partition. */
const refusedWrite = () => {
  const identity = createIdentity(AUTHOR_SEED).unwrap();
  const seqNum = seq(4);
  return {
    v: 1,
    id: eventId(identity.peerId, seqNum),
    peerId: identity.peerId,
    seqNum,
    hlc: createHlcClock({ now: () => NOW }).tick(),
    procedure: EDIT,
    partition: ACME,
    changes: [
      { kind: "update", table: NOTES, key: key("n1"), patch: new Map([[BODY, "not allowed"]]) },
      { kind: "delete", table: NOTES, key: key("n2") },
    ],
  } satisfies SyncEvent;
};

/** `[core, sig]` with the core's first content byte flipped under a signature made before it. */
const tampered = (wire: Uint8Array): Uint8Array => {
  const altered = Uint8Array.from(wire);
  // the last byte of the envelope is the signature's: the core no longer matches what it covers
  altered[altered.length - 1] = (altered.at(-1) ?? 0) ^ 1;
  return altered;
};

/**
 * Answers and blanks a device must not act on. `verifies` says whether the signature covers the
 * core under the key the core names; one that does is still not the key holder's, which is the
 * receiver's to check against the key holder it believes.
 */
const negativeVectors = (
  holder: ReturnType<typeof createIdentity> extends { unwrap: () => infer I } ? I : never,
  author: typeof holder,
  write: SyncEvent,
) => {
  const answer = issueAnswer(holder, {
    author: author.peerId,
    seq: seq(1),
    verdict: "accepted",
    now: NOW,
  });
  const selfAnswer = issueAnswer(author, {
    author: author.peerId,
    seq: seq(1),
    verdict: "accepted",
    now: NOW,
  });
  const blank = issueBlank(holder, write, { reason: "refused", tag: "NotAllowed" });
  const selfBlank = issueBlank(author, write, { reason: "refused", tag: "NotAllowed" });
  return [
    {
      description: "an answer whose signature does not cover its core",
      kind: "answer",
      verifies: false,
      wireHex: bytesToHex(tampered(answer)),
    },
    {
      description:
        "an answer the author signed for its own write: it verifies, and its signer is not the key holder",
      kind: "answer",
      verifies: true,
      signer: author.peerId,
      wireHex: bytesToHex(selfAnswer),
    },
    {
      description: "a blank whose signature does not cover its core",
      kind: "blank",
      verifies: false,
      wireHex: bytesToHex(tampered(blank.wire)),
    },
    {
      description:
        "a blank the author signed naming itself: it verifies, and its signer is not the key holder",
      kind: "blank",
      verifies: true,
      signer: author.peerId,
      wireHex: bytesToHex(selfBlank.wire),
    },
  ];
};

export function answerVectors() {
  const holder = createIdentity(HOLDER_SEED).unwrap();
  const author = createIdentity(AUTHOR_SEED).unwrap();
  const answers = [
    {
      description: "accepted: the key holder judged one write and stored it",
      seq: 1,
      verdict: "accepted",
    },
    {
      description: "accepted: one answer for a run of an author's writes",
      seq: 2,
      through: 65,
      verdict: "accepted",
    },
    {
      description: "refused for good, with the rule's refusal as its tag",
      seq: 4,
      verdict: "refused",
      tag: "NotAllowed",
    },
    {
      description: "waiting: the row it changes has not arrived",
      seq: 5,
      verdict: "waiting",
      tag: "row-not-arrived",
    },
    {
      description: "waiting: its author's access has not arrived",
      seq: 6,
      verdict: "waiting",
      tag: "access",
    },
    {
      description: "later: dropped for its organization's budget, held nowhere",
      seq: 7,
      verdict: "later",
    },
  ] satisfies readonly {
    description: string;
    seq: number;
    through?: number;
    verdict: AnswerVerdict;
    tag?: string;
  }[];
  const write = refusedWrite();
  const blanks = [
    {
      description:
        "a blank for a refused write: its id, stamp and partition, no changes, the rows it wrote",
      reason: "refused",
      tag: "NotAllowed",
    },
    { description: "a blank for an erased write", reason: "erased", tag: "erased" },
  ] as const;
  return {
    holderId: holder.peerId,
    authorId: author.peerId,
    answers: answers.map(({ description, seq: first, through, verdict, tag }) => ({
      description,
      seq: first,
      through: through ?? first,
      verdict,
      tag: tag ?? null,
      wireHex: bytesToHex(
        issueAnswer(holder, {
          author: author.peerId,
          seq: seq(first),
          ...(through !== undefined && { through: seq(through) }),
          verdict,
          ...(tag !== undefined && { tag }),
          now: NOW,
        }),
      ),
    })),
    // what must not be believed: each is refused, or is somebody else's word and not the key holder's
    negatives: negativeVectors(holder, author, write),
    refusedWireHex: bytesToHex(signEvent(write, author).wire),
    blanks: [
      ...blanks.map(({ description, reason, tag }) => ({
        description,
        reason,
        named: null,
        tag,
        eventId: write.id,
        touched: TOUCHED,
        hashHex: bytesToHex(contentHash(encodeEventCore(write))),
        wireHex: bytesToHex(issueBlank(holder, write, { reason, tag }).wire),
      })),
      {
        description:
          "a blank whose reason this build has no name for: a blank all the same, its reason read as unknown and kept as written (15.0 part 1)",
        reason: "unknown",
        named: "vetoed",
        tag: "NotAllowed",
        eventId: write.id,
        touched: TOUCHED,
        hashHex: bytesToHex(contentHash(encodeEventCore(write))),
        wireHex: bytesToHex(laterBlank(holder, write).wire),
      },
    ],
    // what a blank stands for: the write it was made from, and no other under the same number
    rulesOut: blankContentVectors(holder, author, write),
  };
}

const TOUCHED = [
  ["notes", "n1"],
  ["notes", "n2"],
] as const;

/** The first answer above as the session frame that carries it between two devices, tag 11. */
export const sessionAnswerWire = (): Uint8Array =>
  answerFrame(hexToBytes(answerVectors().answers[0]?.wireHex ?? "").unwrap());

if (import.meta.main) {
  const out = new URL("../answer-vectors.json", import.meta.url);
  await Bun.write(out, `${JSON.stringify(answerVectors(), null, 2)}\n`);
}
