import type { Engine } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";

import type { Asks } from "./moved.js";

import { createPace } from "./pace.js";

/** What was asked of one peer comes within this, or the next one that has it is asked. */
const COMES_WITHIN_MS = 1000;

/** In a burst one question asks for all that was mentioned within this. */
const GATHER_MS = 25;

interface Asked {
  readonly seq: SeqNum;
  readonly at: number;
  /** How far this device was when it asked, or when more of it last came. */
  readonly had: number;
}
/** What each device is waiting for, over all of its links: author by author, how far and since when. */
const waiting = new WeakMap<object, Map<PeerId, Asked>>();

/**
 * Asks for what a peer has and this device lacks.
 *
 * In a crowd every neighbour mentions the same note within a moment. The first one is asked, and
 * the others only if it does not come: so a note arrives once and not from everybody.
 */
export const createMissing = (deps: {
  readonly engine: Engine;
  readonly self: PeerId;
  /** Whether the peer hands over what is long only to who asks for it by its author. */
  readonly namesWhom: () => boolean;
  /**
   * Says where this device stands: with whom it `asks` for, only how far it came; and else all of
   * it, which has everything sent again that did not arrive.
   */
  readonly ask: (asks?: Asks) => void;
}) => {
  const { engine, self, namesWhom, ask } = deps;
  const asked = waiting.get(engine) ?? new Map<PeerId, Asked>();
  waiting.set(engine, asked);
  let requested: ReadonlyMap<PeerId, SeqNum> = new Map();
  let latest: ReadonlyMap<PeerId, SeqNum> = new Map();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const whom = new Set<PeerId>();
  const asking = createPace(() => {
    const asks = namesWhom() ? new Set(whom) : "all";
    whom.clear();
    ask(asks);
  }, GATHER_MS);

  const lacking = (): Map<PeerId, SeqNum> => {
    const ours = engine.coverage().synced;
    const missing = new Map<PeerId, SeqNum>();
    for (const [author, seq] of latest)
      if (author !== self && (ours.get(author) ?? 0) < seq) missing.set(author, seq);
    return missing;
  };
  /** How far this device is with those it lacks something of; what comes meanwhile changes it. */
  const standing = (missing: ReadonlyMap<PeerId, SeqNum>): string => {
    const { synced } = engine.coverage();
    const ahead = engine.ahead();
    return [...missing.keys()]
      .map((author) => `${String(synced.get(author))}+${String(ahead.get(author)?.length)}`)
      .join();
  };
  /** Asks the peer itself where nothing came for a while. What is long comes a part at a time. */
  const watch = (before: string): void => {
    timer = setTimeout(() => {
      timer = undefined;
      const missing = lacking();
      if (missing.size === 0) return;
      const now = standing(missing);
      if (now === before) insist();
      else watch(now);
    }, COMES_WITHIN_MS);
  };
  /** Asks for what no other peer was asked for a moment ago, or what did not come from it. */
  const askSome = (missing: ReadonlyMap<PeerId, SeqNum>): void => {
    const at = performance.now();
    const { synced } = engine.coverage();
    for (const [author, seq] of missing) {
      const before = asked.get(author);
      const had = synced.get(author) ?? 0;
      // it is coming, whoever sends it
      const isComing = before !== undefined && had > before.had;
      const isDue = before === undefined || before.seq < seq || at - before.at > COMES_WITHIN_MS;
      if (isComing) asked.set(author, { at, had, seq: before.seq });
      if (isComing ? before.seq >= seq : !isDue) continue;
      asked.set(author, { at, had, seq });
      whom.add(author);
    }
    if (whom.size > 0) asking.ask();
  };
  /**
   * Once for each run: two devices below each other's trim floors can otherwise echo the same
   * cursors until timers stop running. Resync still asks unconditionally.
   */
  const insist = (): void => {
    const missing = lacking();
    const changed = [...missing].some(([author, seq]) => requested.get(author) !== seq);
    requested = missing;
    if (!changed) return;
    if (namesWhom()) askSome(missing);
    else ask();
  };
  return {
    /** The peer said where it stands; `moving`, it said so while more may be under way. */
    heard: (theirs: ReadonlyMap<PeerId, SeqNum>, moving: boolean): void => {
      latest = theirs;
      if (!moving && !namesWhom()) {
        clearTimeout(timer);
        timer = undefined;
        return insist();
      }
      const missing = lacking();
      if (missing.size === 0) return;
      if (timer === undefined) watch(standing(missing));
      askSome(missing);
    },
    flush: asking.flush,
    /** Part of a frame is coming in: what is waited for may be just that, so the wait starts again. */
    busy: (): void => {
      if (timer === undefined) return;
      clearTimeout(timer);
      watch(standing(lacking()));
    },
    close: (): void => {
      clearTimeout(timer);
      asking.close();
    },
  };
};
