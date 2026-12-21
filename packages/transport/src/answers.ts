import type { PeerId } from "@syncmesh/kernel";
import type { Answer } from "@syncmesh/wire";

import { verifyAnswer } from "@syncmesh/wire";

/**
 * What a device does with the key holder's signed answers (plan/api-redesign.md, 15.0 part 3,
 * 15.1 part 4): it takes the ones about its own writes, and carries the ones about another
 * device's to that device, which may have no path to the key holder.
 */
export interface AnswerCarrier {
  /** The key holder this device believes, for whatever else of its a link checks. */
  readonly keyHolder: PeerId | undefined;
  /**
   * One answer off a link. Kept when the key holder signed it: handed on when it is about this
   * device's own write, carried when it is about another's. Answers why it was dropped, when it
   * was.
   */
  readonly take: (wire: Uint8Array) => string | undefined;
  /** The answers carried for one author, to hand it over a link; they are carried on until it has them. */
  readonly carried: (author: PeerId) => readonly Uint8Array[];
}

export interface AnswerCarrierOptions {
  readonly self: PeerId;
  /** The key holder this device believes; absent, it believes no answer and drops each unsaid. */
  readonly keyHolder: PeerId | undefined;
  /** A verified answer to one of this device's own writes. */
  readonly onAnswer: (answer: Answer) => void;
  /** The most answers carried for other devices. Default 1024; the oldest goes first. */
  readonly most?: number;
  /**
   * Where what is carried for others is kept across a restart: read once as the carrier is made,
   * and written as each answer is taken. Absent, a carrier that restarts carries nothing.
   */
  readonly kept?: CarriedAnswers;
}

/** A device's durable record of the answers it carries for others. */
export interface CarriedAnswers {
  readonly keep: (answer: Answer, wire: Uint8Array) => void;
  /** Every answer kept, as signed, oldest first. */
  readonly all: () => Promise<readonly Uint8Array[]>;
}

const DEFAULT_CARRIED = 1024;

/**
 * A device's carrier of answers. What it carries for others is held here and, where the device
 * keeps a record of them (`kept`), there too: a carrier that restarts still hands an author the
 * answer it was told for it.
 */
export function createAnswerCarrier(options: AnswerCarrierOptions): AnswerCarrier {
  const { self, keyHolder, onAnswer, kept, most = DEFAULT_CARRIED } = options;
  /** Insertion-ordered, one entry per author and run: a newer answer to the same run replaces. */
  const held = new Map<
    string,
    { readonly author: PeerId; readonly wire: Uint8Array; readonly issuedMs: number }
  >();
  const run = (answer: Answer) => `${answer.author}:${answer.seq}:${answer.through}`;
  const hold = (answer: Answer, wire: Uint8Array): void => {
    const key = run(answer);
    held.delete(key);
    held.set(key, { author: answer.author, wire, issuedMs: answer.issuedAt.epochMilliseconds });
    while (held.size > most) {
      const oldest = held.keys().next().value;
      if (oldest === undefined) break;
      held.delete(oldest);
    }
  };
  // what the last run of this device carried, unless a link has said something newer since
  void kept?.all().then((wires) => {
    for (const wire of wires) {
      const answer = verifyAnswer(wire).unwrapOr(undefined);
      if (answer === undefined || answer.signer !== keyHolder || answer.author === self) continue;
      const before = held.get(run(answer));
      if (before === undefined || before.issuedMs < answer.issuedAt.epochMilliseconds)
        hold(answer, wire);
    }
  });
  return {
    keyHolder,
    take: (wire) => {
      const verified = verifyAnswer(wire);
      if (verified.isErr()) return `an answer did not verify: ${verified.error.message}`;
      const answer = verified.value;
      // a device told of no key holder has nobody's answer to believe, and nothing to say of one
      if (keyHolder === undefined) return undefined;
      if (answer.signer !== keyHolder)
        return "an answer is signed by a device that is not this device's key holder";
      if (answer.author === self) {
        onAnswer(answer);
        return undefined;
      }
      hold(answer, wire);
      kept?.keep(answer, wire);
      return undefined;
    },
    carried: (author) =>
      [...held.values()].flatMap((one) => (one.author === author ? [one.wire] : [])),
  };
}
