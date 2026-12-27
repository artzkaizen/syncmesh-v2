import type { LogAnswer, StoredEvent } from "@syncmesh/engine";
import type { SeqNum, SyncEvent } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { AnswerVerdict, Identity } from "@syncmesh/wire";

import { blankRulesOut, encodeEventCore, issueAnswer } from "@syncmesh/wire";

import type { BlankLog } from "./blank-log.js";

import { eventRoom } from "./server-log.js";

/** One author's sequences as the fewest runs that cover them. */
const runs = (seqs: readonly SeqNum[]): readonly (readonly [SeqNum, SeqNum])[] => {
  const out: [SeqNum, SeqNum][] = [];
  for (const seq of [...seqs].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last !== undefined && seq === last[1] + 1) last[1] = seq;
    else out.push([seq, seq]);
  }
  return out;
};

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.byteLength === b.byteLength && a.every((byte, at) => byte === b[at]);

/** Who an answer is about, and the room its write is in. */
type Answered = Pick<SyncEvent, "peerId"> &
  ({ readonly partition?: SyncEvent["partition"] } | { readonly room: string });

/**
 * The key holder's signed answers (plan/api-redesign.md, 15.1 part 4): one per run of accepted
 * writes, one per write that waits or is refused, and the answer given again to a write the log
 * judged before, which is read off what the log holds at its id and never assumed.
 */
export function createAnswers(deps: {
  readonly holder: Identity;
  readonly now: () => Temporal.Instant;
  readonly blanks: Pick<BlankLog, "stored">;
}) {
  const { holder, now } = deps;

  const answer = (
    about: Answered,
    span: readonly [SeqNum, SeqNum],
    verdict: AnswerVerdict,
    tag?: string,
    blank?: StoredEvent,
  ): LogAnswer => ({
    author: about.peerId,
    seq: span[0],
    through: span[1],
    room: "room" in about ? about.room : eventRoom(about.partition),
    final: verdict === "accepted" || verdict === "refused",
    wire: issueAnswer(holder, {
      author: about.peerId,
      seq: span[0],
      through: span[1],
      verdict,
      ...(tag !== undefined && { tag }),
      now: now(),
    }),
    ...(blank !== undefined && { blank }),
  });

  /** One answer per run of each author's accepted writes in each room. */
  const accepted = (events: readonly SyncEvent[]): LogAnswer[] => {
    const byAuthor = new Map<string, SyncEvent[]>();
    for (const event of events) {
      // a blank the log stored is no write of its author's that was accepted
      if (event.blank !== undefined) continue;
      const key = `${event.peerId}\u0000${eventRoom(event.partition)}`;
      byAuthor.set(key, [...(byAuthor.get(key) ?? []), event]);
    }
    return [...byAuthor.values()].flatMap((own) => {
      const [first] = own;
      if (first === undefined) return [];
      return runs(own.map((event) => event.seqNum)).map((span) => answer(first, span, "accepted"));
    });
  };

  /**
   * The answer to a write judged before, for a sender that offers it again. `accepted` only when
   * the entry the log holds at its id is that very write, byte for byte; `refused` when the blank
   * of that very write stands there; nothing when the log holds neither, or holds another write
   * or another write's blank under that id.
   */
  const answered = async (offered: StoredEvent): Promise<LogAnswer | undefined> => {
    const { event } = offered;
    const span = [event.seqNum, event.seqNum] as const;
    const held = await deps.blanks.stored(event.peerId, event.seqNum);
    if (held === undefined) return undefined;
    const ruled = held.event.blank;
    if (ruled !== undefined)
      return blankRulesOut(ruled, offered)
        ? answer(event, span, "refused", ruled.tag, held)
        : undefined;
    const core = (entry: StoredEvent) => entry.core ?? encodeEventCore(entry.event);
    return sameBytes(core(held), core(offered)) ? answer(event, span, "accepted") : undefined;
  };

  /**
   * The answers to writes the log judged before, by id, as the log holds each now: one
   * `accepted` per run of an author's writes that stand, one `refused` per blank with the blank
   * beside it. A write the log holds nothing of is left out.
   */
  const derived = async (
    writes: readonly (readonly [SyncEvent["peerId"], SeqNum])[],
  ): Promise<LogAnswer[]> => {
    const standing: SyncEvent[] = [];
    const refused: LogAnswer[] = [];
    for (const [author, seq] of writes) {
      const held = await deps.blanks.stored(author, seq);
      if (held === undefined) continue;
      const ruled = held.event.blank;
      if (ruled === undefined) standing.push(held.event);
      else refused.push(answer(held.event, [seq, seq], "refused", ruled.tag, held));
    }
    return [...accepted(standing), ...refused];
  };

  return { answer, accepted, answered, derived };
}
