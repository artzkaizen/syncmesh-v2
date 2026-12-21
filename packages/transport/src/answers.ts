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
}

const DEFAULT_CARRIED = 1024;

/**
 * A device's carrier of answers. What it carries for others is kept in memory: a carrier that
 * restarts carries nothing, and the author learns its answer from the next device that has it or
 * from the key holder itself.
 */
export function createAnswerCarrier(options: AnswerCarrierOptions): AnswerCarrier {
  const { self, keyHolder, onAnswer, most = DEFAULT_CARRIED } = options;
  /** Insertion-ordered, one entry per author and run: a newer answer to the same run replaces. */
  const held = new Map<string, { readonly author: PeerId; readonly wire: Uint8Array }>();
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
      const key = `${answer.author}:${answer.seq}:${answer.through}`;
      held.delete(key);
      held.set(key, { author: answer.author, wire });
      while (held.size > most) {
        const oldest = held.keys().next().value;
        if (oldest === undefined) break;
        held.delete(oldest);
      }
      return undefined;
    },
    carried: (author) =>
      [...held.values()].flatMap((one) => (one.author === author ? [one.wire] : [])),
  };
}
