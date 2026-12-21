import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { parsePeerId, parseSeqNum } from "@syncmesh/kernel";
import { Result, panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import { decodeCbor } from "./cbor-decode.js";
import { isSafeNonNegative, isString } from "./cbor-guards.js";
import { encodeCbor, type CborKey, type CborValue } from "./cbor.js";
import { MalformedEnvelope, splitEnvelope } from "./envelope.js";
import { bytesToHex, hexToBytes } from "./hex.js";
import { verify, type Identity } from "./identity.js";
import { BadReceiptSignature, MalformedReceipt, type ReceiptError } from "./receipt.js";

/**
 * What the key holder made of a write, once it has judged it (plan/api-redesign.md, 15.1 part 4).
 * `later` is the answer to a waiting write the key holder dropped because its organization's
 * budget was full: it holds nothing of it, and the author sends it again.
 */
export type AnswerVerdict = "accepted" | "refused" | "waiting" | "later";

const VERDICTS: ReadonlySet<string> = new Set<AnswerVerdict>([
  "accepted",
  "refused",
  "waiting",
  "later",
]);

const isVerdict = (value: string): value is AnswerVerdict => VERDICTS.has(value);

/**
 * The key holder's signed answer to one author's run of writes `seq..through`: every event in it
 * was judged the same way. Signed, so a device that is not the author can carry it to an author
 * with no path to the key holder; who the key holder is, is the receiver's to judge.
 *
 * `accepted` says the key holder's engine judged the events and its database committed them. An
 * answer never moves a row: a refused write is taken out by its blank.
 */
export interface Answer {
  readonly v: 1;
  /** Who judged; the signature is checked against this key. */
  readonly signer: PeerId;
  readonly author: PeerId;
  /** The first sequence the answer covers. */
  readonly seq: SeqNum;
  /** The last sequence it covers; `seq` again for one event. */
  readonly through: SeqNum;
  readonly verdict: AnswerVerdict;
  /** With `refused`, the verdict's tag; with `waiting`, what the write waits for. */
  readonly tag?: string;
  readonly issuedAt: Temporal.Instant;
}

const KEY = {
  v: 0,
  signer: 1,
  author: 2,
  seq: 3,
  through: 4,
  verdict: 5,
  tag: 6,
  issuedAt: 7,
} as const;

/** A reason travels as a tag and never a sentence: the author's own build owns the sentence. */
const ANSWER_TAG = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

export interface AnswerRequest {
  readonly author: PeerId;
  readonly seq: SeqNum;
  /** Absent, the answer covers `seq` alone. */
  readonly through?: SeqNum;
  readonly verdict: AnswerVerdict;
  readonly tag?: string;
  readonly now: Temporal.Instant;
}

/**
 * Signs one, as wire bytes `[core, sig]`; the signer is the signing identity, never a parameter.
 *
 * @throws {Panic} If `tag` is not a tag, or `through` is below `seq`: a definition mistake.
 */
export function issueAnswer(holder: Identity, request: AnswerRequest): Uint8Array {
  const { author, seq, through = seq, verdict, tag, now } = request;
  if (tag !== undefined && !ANSWER_TAG.test(tag))
    panic(`an answer's reason is a tag, not ${JSON.stringify(tag)}`);
  if (through < seq) panic(`an answer covers ${seq} to ${through}, which is no run`);
  const core = new Map<CborKey, CborValue>([
    [KEY.v, 1],
    [KEY.signer, hexToBytes(holder.peerId).unwrap()],
    [KEY.author, hexToBytes(author).unwrap()],
    [KEY.seq, seq],
    [KEY.through, through],
    [KEY.verdict, verdict],
    [KEY.issuedAt, now.epochMilliseconds],
  ]);
  if (tag !== undefined) core.set(KEY.tag, tag);
  const bytes = encodeCbor(core);
  return encodeCbor([bytes, holder.sign(bytes)]);
}

/**
 * Verifies against the received core bytes and against the signer the core names, the rule
 * `verifyReceipt` keeps. Never throws.
 */
export function verifyAnswer(wire: Uint8Array): Result<Answer, ReceiptError> {
  return Result.gen(function* () {
    const { core, sig } = yield* splitEnvelope(wire).mapError((error) =>
      error instanceof MalformedEnvelope ? new MalformedReceipt({ message: error.message }) : error,
    );
    const answer = yield* decodeCbor(core).andThen(decodeAnswerValue);
    if (!verify(core, sig, hexToBytes(answer.signer).unwrap()))
      return Result.err(
        new BadReceiptSignature({
          message: "signature does not cover the received core, or is not the signer's",
        }),
      );
    return Result.ok(answer);
  });
}

const malformed = (message: string) => Result.err(new MalformedReceipt({ message }));

/** One of the answer's two device keys, read from its bytes. */
const readPeer = (value: CborValue | undefined): Result<PeerId, MalformedReceipt> =>
  value instanceof Uint8Array
    ? parsePeerId(bytesToHex(value)).mapError((e) => new MalformedReceipt({ message: e.message }))
    : malformed("answer names a device it cannot read");

const readSeq = (value: CborValue | undefined): Result<SeqNum, MalformedReceipt> =>
  isSafeNonNegative(value)
    ? parseSeqNum(value).mapError(() => new MalformedReceipt({ message: "seq is not a sequence" }))
    : malformed("seq is not a sequence");

function decodeAnswerValue(value: CborValue): Result<Answer, MalformedReceipt> {
  if (!(value instanceof Map)) return malformed("answer core is not a map");
  if (value.get(KEY.v) !== 1) return malformed("unsupported answer version");
  const verdict = value.get(KEY.verdict);
  const tag = value.get(KEY.tag);
  const issuedAt = value.get(KEY.issuedAt);
  if (!isString(verdict) || !isVerdict(verdict)) return malformed("verdict is not known");
  if (tag !== undefined && (!isString(tag) || !ANSWER_TAG.test(tag)))
    return malformed("tag is not a tag");
  if (!isSafeNonNegative(issuedAt)) return malformed("issuedAt is not a timestamp");
  return Result.gen(function* () {
    const signer = yield* readPeer(value.get(KEY.signer));
    const author = yield* readPeer(value.get(KEY.author));
    const seq = yield* readSeq(value.get(KEY.seq));
    const through = yield* readSeq(value.get(KEY.through));
    if (through < seq) return malformed("through is below seq");
    // an instant past Temporal's range throws; here it is a malformed answer
    const issued = yield* Result.try({
      try: () => Temporal.Instant.fromEpochMilliseconds(issuedAt),
      catch: () => new MalformedReceipt({ message: "issuedAt is not a timestamp" }),
    });
    return Result.ok({
      v: 1 as const,
      signer,
      author,
      seq,
      through,
      verdict,
      ...(tag !== undefined && { tag }),
      issuedAt: issued,
    });
  });
}
