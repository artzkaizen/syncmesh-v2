import type { Engine, StoredEvent } from "@syncmesh/engine";
import type { PeerId, SyncEvent } from "@syncmesh/kernel";

import { heldAhead } from "@syncmesh/engine";

import type { CursorsFrame } from "./frame.js";
import type { Asks } from "./moved.js";
import type { createOffered } from "./offered.js";
import type { BridgeError } from "./outbound.js";
import type { sendOwed as SendOwed } from "./withhold.js";

import { blanksBelow } from "./hand-over.js";
import { sendOwed } from "./withhold.js";

type Gates = Omit<Parameters<typeof SendOwed>[1], "ahead">;

/** So many events of one author are read at a time. */
const PAGE = 32;
/** Of a long run the last ones go first: they are what somebody looks at. */
const [LONG, LAST] = [100, 30];
/** So few go to whoever says where it stands, unasked: a question would take as long. */
const FEW = 8;
/** So many past a gap at most: the far side says each of them by its number until it is closed. */
const MOST_AHEAD = 200;

/** Where the handing over to one peer stands. */
interface Round {
  readonly far: CursorsFrame;
  /** By author, how far their events were read and handed over, whatever arrived of them. */
  readonly at: Map<PeerId, number>;
  /** By author, how far this device was when it was asked. What comes after is mentioned instead. */
  readonly until: ReadonlyMap<PeerId, number>;
  /** Whose record went with their events already. */
  readonly introduced: Set<PeerId>;
  /** Said once it has everything. */
  then: (() => void) | undefined;
}

/**
 * Sends a peer what it lacks, a part at a time: as much as is confirmed in a moment, then the next.
 * Whoever it lacks least of goes first, so one long run holds up nobody else's note.
 */
export const createOwing = (deps: {
  readonly engine: Engine;
  readonly offered: Pick<
    ReturnType<typeof createOffered>,
    "sent" | "isUnderWay" | "hasRoom" | "isHalfEmpty"
  >;
  /** Read each time: the peer may not be known yet, and who may read what can change. */
  readonly gates: () => Gates;
  /** Whether the far side asks by name for what is long, and takes in what comes ahead. */
  readonly namesWhom: () => boolean;
  readonly report: (error: BridgeError) => void;
  /** Says that this device is further, without what it is. */
  readonly mention: () => void;
}) => {
  const { engine, offered } = deps;
  let round: Round | undefined;

  /** How far this device has an author's run, with what it holds past a gap. */
  const top = (author: PeerId): number =>
    Math.max(engine.coverage().synced.get(author) ?? 0, engine.ahead().get(author)?.at(-1) ?? 0);
  const at = (now: Omit<Round, "until">, author: PeerId): number =>
    Math.max(now.at.get(author) ?? 0, now.far.cursors.get(author) ?? 0);
  /**
   * How far each author's run is to be handed over now. A long run goes to who asks for it by its
   * author: of all its neighbours a device asks one, and so it comes once.
   */
  const wanted = (now: Omit<Round, "until">, asks: Asks | undefined, before?: Round) => {
    const until = new Map(before?.until);
    for (const author of [...engine.coverage().synced.keys(), ...engine.ahead().keys()]) {
      const to = top(author);
      const isShort = to - at(now, author) <= FEW || author === now.far.from;
      const isWanted =
        asks === undefined ? isShort || !deps.namesWhom() : asks === "all" || asks.has(author);
      if (isWanted) until.set(author, to);
    }
    return until;
  };
  /** Everybody it lacks something of, whom it lacks least of first. */
  const lacking = (now: Round): readonly { author: PeerId; left: number }[] =>
    [...now.until]
      .map(([author, until]) => ({ author, left: until - at(now, author) }))
      .filter(({ left }) => left > 0)
      .sort((one, other) => one.left - other.left);

  const hand = (
    now: Round,
    entries: readonly StoredEvent[],
    ahead: boolean,
    blanks: readonly StoredEvent[] = [],
  ): void => {
    const gates = deps.gates();
    // an event they said they already hold above their cursor is not sent again: without that,
    // a peer parking one event it cannot read (D13) is sent the whole tail above the hole on
    // every exchange, and answers with the same cursor every time
    const owed = entries.filter(
      (entry) => !heldAhead(now.far.ahead, entry) && !offered.isUnderWay(entry.event.id),
    );
    const again = owed.some(({ event }) => !now.introduced.has(event.peerId));
    for (const { event } of owed) now.introduced.add(event.peerId);
    const encodeEnvelope = (entry: StoredEvent): Uint8Array | undefined => {
      const wire = gates.encodeEnvelope(entry);
      // asked only for what this peer is really sent, and not for what is kept back from it
      if (wire !== undefined) offered.sent(entry.event, wire.length);
      return wire;
    };
    const beside: Gates["beside"] = (events) => gates.beside(events, { again });
    sendOwed(owed, { ...gates, ahead, beside, encodeEnvelope }, blanks);
  };

  const read = async (author: PeerId, above: number, most: number) => {
    const entries = await engine.eventsAfter(author, above, most);
    if (entries.isErr()) deps.report(entries.error);
    return entries.unwrapOr(undefined);
  };

  /** Hands over the next part of one author's run, and of a long one its end first. */
  const part = async (now: Round, author: PeerId, left: number): Promise<boolean> => {
    const from = at(now, author);
    // read before the events are: one written meanwhile is not among them
    const upTo = top(author);
    if (left > LONG && !now.introduced.has(author) && deps.namesWhom()) {
      const last = await read(author, upTo - LAST, LAST);
      if (last === undefined) return false;
      hand(now, last, true);
    }
    const next = await read(author, from, PAGE);
    if (next === undefined) return false;
    hand(now, next, false);
    const reached = next.length < PAGE ? undefined : next.at(-1)?.event.seqNum;
    now.at.set(author, reached ?? Math.max(upTo, from));
    return true;
  };

  /** Hands over parts for as long as there is room for them; again as they are confirmed. */
  const go = async (now: Round): Promise<void> => {
    let [next] = lacking(now);
    while (next !== undefined && offered.hasRoom()) {
      if (!(await part(now, next.author, next.left))) return;
      [next] = lacking(now);
    }
    if (next !== undefined) return;
    now.then?.();
    now.then = undefined;
  };

  const asked = async (
    far: CursorsFrame,
    again: boolean,
    asks: Asks | undefined,
    then?: () => void,
  ): Promise<void> => {
    const before = again ? undefined : round;
    const began = {
      at: before?.at ?? new Map<PeerId, number>(),
      far,
      introduced: before?.introduced ?? new Set<PeerId>(),
      then: then ?? round?.then,
    };
    // asked for by name, it did not come: from where the far side stands, but for what is under way
    if (asks !== undefined && asks !== "all") for (const author of asks) began.at.delete(author);
    const now: Round = { ...began, until: wanted(began, asks, round) };
    round = now;
    // positions say nothing of the blanks at or below them, so those go once, beside the first part
    hand(now, [], false, await blanksBelow(engine, far.from, far.cursors));
    await go(now);
  };

  return {
    /**
     * The far side asks for what it lacks, or has to be told it `again` because it was lost.
     *
     * @param asks Whose events it asks for; absent, it only said where it stands.
     * @param then Runs once it was handed everything that is wanted.
     */
    asked,
    /** Hands over again what the far side did not say it has. */
    again: async (): Promise<void> => {
      if (round !== undefined) await asked(round.far, true, undefined);
    },
    /** It says how far it came, and asked for nothing. */
    arrived: async (far: CursorsFrame): Promise<void> => {
      if (round === undefined) return;
      round = { ...round, far };
      if (offered.isHalfEmpty()) await go(round);
    },
    /**
     * Sends an event of this device's own, just written: in its turn, ahead of the ones before it
     * that are still to go, or with them once they do.
     *
     * @param offer Sends it, and answers how many bytes left; `undefined`, another link carries it.
     */
    own: (event: SyncEvent, offer: (ahead: boolean) => number | undefined): void => {
      const { peerId: author, seqNum: seq } = event;
      const isNext = round === undefined || at(round, author) >= seq - 1;
      const past = round?.far.ahead?.get(author)?.length ?? 0;
      if (!isNext && (!deps.namesWhom() || past >= MOST_AHEAD)) return;
      const bytes = offer(!isNext);
      // what the other link does not bring after all is asked for here
      if (bytes === undefined) return deps.mention();
      if (isNext) round?.at.set(author, seq);
      if (bytes > 0) offered.sent(event, bytes);
    },
  };
};
