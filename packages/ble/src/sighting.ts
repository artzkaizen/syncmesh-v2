import type { PeerId } from "@syncmesh/kernel";
import type { Backoff, Need, Neighbourhood } from "@syncmesh/transport";

import { createIslands, isWorthDialling, readNeed } from "@syncmesh/transport";

import type { AirNameOptions } from "./air-name.js";
import type { discovery } from "./dial.js";
import type { BleAdvertisement } from "./radio.js";

import { hintFrom, hintNames, inFleet, markIn, needIn } from "./advert.js";
import { createAirName } from "./air-name.js";
import { shouldDial } from "./dial.js";
import { createPassedOver } from "./passed-over.js";

/**
 * What this radio decided about one advertisement, and which rung decided it.
 *
 * Discovery on BLE is six judgements in a row, and until this existed every one of them was a
 * bare `return`. That made the whole of "nobody is finding anybody" report as silence — the
 * transport says `ok`, it reaches nothing, and no line anywhere distinguishes *our fleet is not
 * in the air* from *we saw them and it is their turn to dial* from *we tried and are backing
 * off*. Those are three different bugs in three different places, and a person holding two
 * phones cannot tell them apart by looking at the phones.
 *
 * So the rung is the finding. A verdict that is not `dialling` is not a failure — four of the
 * six are this medium working exactly as designed — which is why these are sightings rather than
 * drops, and why a caller is expected to report a *change* of verdict rather than every one.
 */
export type BleVerdict =
  /**
   * It put something in the air and none of it was ours to read — another vendor's device.
   *
   * Distinct from {@link BleVerdict} `dialling-unnamed`, and the distinction is the whole of what
   * keeps this safe: a peripheral announcing `AirPods` **said a name**, it just was not a hint. A
   * backgrounded iPhone says nothing at all.
   */
  | "unreadable"
  /** Our own advertisement, echoed back — which some platforms do. Dialling it is a link to self. */
  | "self"
  /** Carried a group tag, and it was not ours. The one refusal BLE can make before spending a dial. */
  | "another-fleet"
  /** Seen already and still within its TTL: a peer re-advertises about once a second. */
  | "already-known"
  /** One of the two has links enough: this device looks for none, or that one has no place. */
  | "enough"
  /** Theirs to dial. Exactly one end connects; this one waits to be written to. */
  | "theirs-to-dial"
  /** A dial to this peer failed recently and the backoff has not run out. */
  | "backing-off"
  /** Nothing refused it: a connection is being opened. */
  | "dialling"
  /**
   * Dialled on the peripheral id alone, because the advertisement named nobody.
   *
   * **A backgrounded iPhone is this.** iOS ignores `CBAdvertisementDataLocalNameKey` while an app
   * is in the background and cannot advertise service data at any time, so both fields the hint
   * could travel in are empty; the service uuid moves to a private overflow area that a scanner
   * matches on but cannot read back. What arrives is a peripheral id and nothing else.
   *
   * Dialling it anyway is sound because **the scan filter is the proof**: this callback only
   * fires for a device advertising our service uuid, which is the same thing the hint was ever
   * evidence of. What is lost without a name is only `shouldDial`, and losing it is the right way
   * round — the end that could not announce itself is the backgrounded one, whose own scanning is
   * throttled to the point where it will not dial us. So this end must.
   *
   * **Silence is the test, not unreadability.** A device that announced *something* unreadable is
   * somebody else's and stays refused: on Android the local name survives backgrounding, so a
   * nameless advertisement is not an Android peer, and Android will hand a scanner results its
   * own filter excluded whenever another app is scanning unfiltered. Dialling on "no hint" rather
   * than on "no announcement" would spend a connection on every headphone in the room.
   *
   * Identity is unaffected. A hint never established it; the handshake does, exactly as it does
   * for every other verdict, so a dial at the wrong device costs one connection and proves nobody.
   */
  | "dialling-unnamed";

/** One advertisement judged, as a caller reports it. */
export interface BleSighting {
  /** The advertisement's hint — a lossy derivation of a peer id, and all an advert has room for. */
  readonly hint: string | undefined;
  readonly peripheralId: string;
  readonly verdict: BleVerdict;
}

/**
 * The rungs, in the order a scan result meets them.
 *
 * Thunks rather than values because two of them **record** as they answer: `fresh` is what enters
 * the sighting into discovery, and asking it about an advertisement that was already refused
 * higher up would keep a stranger's phone alive in our own table.
 */
export interface Rungs {
  readonly self: () => boolean;
  /** Whether the advertisement carried any identifying field at all, hint-shaped or not. */
  readonly announced: () => boolean;
  readonly ours: () => boolean;
  readonly fresh: () => boolean;
  readonly enough: () => boolean;
  readonly mine: () => boolean;
  readonly ready: () => boolean;
}

/**
 * The verdict, and the rung that reached it.
 *
 * An unnamed advertisement is judged by every rung a named one is, bar the two that need a name:
 * `self`, which compares hints, and `mine`, which is `shouldDial`. It is not skipped — see
 * `dialling-unnamed` for why a peer that announced nothing is still worth a connection.
 */
export const judge = (hint: string | undefined, rungs: Rungs): BleVerdict => {
  if (rungs.self()) return "self";
  if (!rungs.ours()) return "another-fleet";
  if (hint === undefined && rungs.announced()) return "unreadable";
  if (!rungs.fresh()) return "already-known";
  if (rungs.enough()) return "enough";
  if (hint !== undefined && !rungs.mine()) return "theirs-to-dial";
  if (!rungs.ready()) return "backing-off";
  return hint === undefined ? "dialling-unnamed" : "dialling";
};

/** What an advertisement is held against: who this device is, its fleet, and whom it knows. */
interface Judging {
  readonly serviceUuid: string;
  readonly group: string | undefined;
  readonly self: PeerId;
  /** What this device is called in the air now. */
  readonly hint: () => string;
  /** The peers it is linked to, which are called something else in the air after a while. */
  readonly linked: () => Iterable<PeerId>;
  readonly seen: ReturnType<typeof discovery>;
  readonly backoff: Backoff;
  /** How many links it has or is making, and how many its radio carries. */
  readonly links: () => number;
  readonly most: number;
  /** Whether it looks for links at all. */
  readonly looks: () => boolean;
  /** Whether it has had no link for so long that whose turn it is no longer matters. */
  readonly lonely: () => boolean;
}

/** One advertisement judged, with the key its link is known by. */
export const judgeAdvert = (advert: BleAdvertisement, on: Judging) => {
  const hint = hintFrom(advert, on.serviceUuid);
  /**
   * What this link is known by: the hint where one arrived, the peripheral id where none
   * did — a backgrounded iPhone announces no readable name (`./sighting.ts`), and keying
   * it by the only identifier it did supply is what keeps it dialable.
   */
  const key = hint ?? advert.peripheralId;
  /**
   * The rungs, named rather than fallen through.
   *
   * Each was a bare `return`, which made every way of finding nobody look the same from
   * outside — see `./sighting.ts`. The order and the short-circuiting are unchanged:
   * `fresh` records as it answers, so a stranger's phone must be refused above it.
   */
  const verdict = judge(hint, {
    self: () => hint !== undefined && hintNames(hint, on.self),
    // said *something*, whether or not we could read it — which is what separates
    // somebody's headphones from an iPhone that has gone quiet behind a lock screen
    announced: () => advert.localName !== undefined || advert.serviceDataBase64 !== undefined,
    // the only refusal this medium has room for: another fleet's phone is not a threat,
    // merely not ours to spend a connection and a handshake on
    ours: () => inFleet(advert, on.group, on.serviceUuid),
    fresh: () => {
      if (!on.seen.sighted(key, advert.peripheralId)) return false;
      if (hint === undefined || ![...on.linked()].some((peer) => hintNames(hint, peer)))
        return true;
      // asked again next time: once that link ends, this is how the peer is found
      on.seen.forget(key);
      return false;
    },
    enough: () =>
      !on.looks() ||
      !isWorthDialling(on.links(), on.most, hint === undefined ? "room" : needIn(hint)),
    // where only one of the two looks for a link, it is the one that dials
    mine: () =>
      hint !== undefined &&
      (needIn(hint) !== "wants" || shouldDial(on.hint(), hint) || on.lonely()),
    ready: () => on.backoff.ready(key),
  });
  /**
   * A sighting turned away for its backoff is not one this device has acted on. `fresh` recorded
   * it, so the advertisement after the backoff ran out read as `already-known` — and since every
   * advertisement refreshes the record, a peer whose door refused once, or whose dial failed, was
   * never dialled again for as long as it stayed in range (chaos soak, `--grants fault`, seed 6).
   */
  if (verdict === "backing-off") on.seen.forget(key);
  return { hint, key, verdict };
};

const TICK_MS = 5000;
/** The one whose turn it is may not be able to: a phone alone for so many ticks dials as well. */
const LONELY_AFTER = 2;
/** One link too many goes each minute. */
const SPARES_EVERY = 12;

/** Judges what is in the air, under the name this device has in it now. */
export const createJudge = (
  self: PeerId,
  options: AirNameOptions & { readonly name?: string; readonly tickMs?: number },
  on: Pick<Judging, "seen" | "backoff" | "linked" | "links" | "most"> & {
    readonly say: Parameters<typeof createAirName>[2]["said"];
    readonly hood: Neighbourhood | undefined;
    /** Links to one though it has links enough: it holds something else, and nobody passes it on. */
    readonly ask: (key: string) => void;
    readonly release: (peer: PeerId) => void;
  },
) => {
  const { seen, linked, links, most, say, hood } = on;
  const { serviceUuid, group, name: radio = "ble" } = options;
  const name = createAirName(self, options, {
    mark: hood?.mark,
    renamed: (says) => {
      // which of two connects goes by both names, so everybody is judged again under the new one
      seen.forgetAll();
      say(says);
    },
    said: say,
  });
  /** On a network with others it looks for nobody, and has a place for who is not on it. */
  const need = (): Need => {
    const alone = readNeed(links(), most);
    return alone === "wants" && hood?.networked(radio) === true ? "room" : alone;
  };
  const looks = (): boolean => need() === "wants";
  let isLonely = false;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const lonely = (): boolean => isLonely;
  /** Counts how long it is alone, and has everybody judged again once that is too long. */
  const alone = (): void => {
    if (links() > 0) {
      clearTimeout(waiting);
      [isLonely, waiting] = [false, undefined];
    } else
      waiting ??= setTimeout(
        () => {
          isLonely = true;
          seen.forgetAll();
        },
        LONELY_AFTER * (options.tickMs ?? TICK_MS),
      );
  };
  alone();
  const judging: Judging = { ...on, group, hint: name.hint, lonely, looks, self, serviceUuid };
  /** A link was made or ended, over this radio or another. */
  const counted = (): void => {
    name.stands(need());
    alone();
    // alone, even a device that is full is worth asking
    if (links() === 0) seen.forgetAll();
  };
  const isReached = (key: string): boolean =>
    [...linked(), ...(hood?.elsewhere(radio) ?? [])].some((peer) => hintNames(key, peer));
  const islands =
    hood && createIslands({ ask: on.ask, hood, isReached, looks, tickMs: options.tickMs });
  const passedOver = createPassedOver({ ask: on.ask, isReached, looks, tickMs: options.tickMs });
  const offLinks = hood?.onLinks(counted);
  // on a network with others already, it does not begin by looking for somebody here
  name.stands(need());
  /**
   * Lets go of who is reached on the network as well, but for one: that one goes on at once when the
   * network is gone, and the others are found again then.
   */
  const sparing = setInterval(
    () => {
      if (hood?.networked(radio) !== true) return;
      const there = hood.elsewhere(radio);
      const [, second] = [...linked()].filter((peer) => there.has(peer));
      if (second !== undefined) on.release(second);
    },
    SPARES_EVERY * (options.tickMs ?? TICK_MS),
  );
  return {
    judge: (advert: BleAdvertisement) => {
      const judged = judgeAdvert(advert, judging);
      const mark = markIn(advert, serviceUuid);
      const isOurs = judged.verdict !== "self" && judged.verdict !== "another-fleet";
      if (judged.hint !== undefined && mark !== undefined && isOurs)
        islands?.heard(judged.hint, mark);
      if (judged.hint !== undefined && isOurs) passedOver.heard(judged.hint, needIn(judged.hint));
      return judged;
    },
    /** Whether it still looks for a link by the time it is about to make one. */
    looks,
    counted,
    says: name.says,
    stop: (): void => {
      name.stop();
      islands?.stop();
      clearInterval(sparing);
      clearTimeout(waiting);
      offLinks?.();
    },
  };
};
