import type { Ahead, Cursors } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { CborValue } from "@syncmesh/wire";

import { encodeCbor } from "@syncmesh/wire";

import {
  KIND,
  aheadPairs,
  cursorPairs,
  decodeAheadPairs,
  decodeCursorPairs,
  peerBytes,
} from "./frame-parts.js";
import { SHORT_BYTES, shortName } from "./short-names.js";

/** What somebody asks for: all they lack, or what they lack of these. */
export type Asks = "all" | ReadonlySet<PeerId>;

/** The authors whose position moved since the sender last said where it stands. */
export interface MovedFrame {
  readonly kind: "moved";
  readonly cursors: Cursors;
  /** Absent, it is what it was when the sender last said it. */
  readonly ahead?: Ahead;
  /** What it asks for; nothing, it only says how far it is. */
  readonly asks?: Asks;
  /** It named somebody by a short name nobody here goes by: what it said of them is not in here. */
  readonly unknown?: true;
}

/** Whose device a short name is. */
export type FullName = (short: Uint8Array) => PeerId | undefined;

/**
 * @param ahead Left out where it did not change, to a far side that reads that.
 * @param isKnown Who the far side knows already, and is told of by the short of their name.
 */
export const movedFrame = (
  cursors: Cursors,
  ahead: Ahead | undefined,
  asks?: Asks,
  isKnown: (peer: PeerId) => boolean = () => false,
): Uint8Array => {
  const name = (peer: PeerId) => (isKnown(peer) ? shortName(peer) : peerBytes(peer));
  const body = [cursorPairs(cursors, name), ahead === undefined ? null : aheadPairs(ahead, name)];
  const wants = asks === undefined ? [] : [asks === "all" ? 1 : [...asks].map(name)];
  return encodeCbor([KIND.moved, ...body, ...wants]);
};

/** `pairs` with each short name in full, and without those of nobody known here. */
const inFull = (pairs: CborValue | undefined, full: FullName) => {
  if (!Array.isArray(pairs)) return { pairs, unknown: false };
  let unknown = false;
  const named = pairs.flatMap((pair: CborValue): readonly CborValue[] => {
    const short = Array.isArray(pair) ? pair[0] : undefined;
    if (!Array.isArray(pair) || !(short instanceof Uint8Array) || short.length !== SHORT_BYTES)
      return [pair];
    const peer = full(short);
    if (peer !== undefined) return [[peerBytes(peer), ...pair.slice(1)]];
    unknown = true;
    return [];
  });
  return { pairs: named, unknown };
};

/** Whom it asks for, in full; a name of nobody known here is left out and said to be. */
const readAsks = (value: CborValue | undefined, full: FullName) => {
  if (value === 1) return { asks: "all" as const, unknown: false };
  if (!Array.isArray(value)) return { asks: undefined, unknown: false };
  const named = inFull(
    value.map((name: CborValue): CborValue => [name, 1]),
    full,
  );
  return {
    asks: decodeCursorPairs(named.pairs)
      .map((all): Asks => new Set(all.keys()))
      .unwrapOr(undefined),
    unknown: named.unknown,
  };
};

export const decodeMoved = (
  payload: CborValue | undefined,
  extra: CborValue | undefined,
  wants: CborValue | undefined,
  full: FullName = () => undefined,
) => {
  const [moved, above] = [inFull(payload, full), inFull(extra, full)];
  const { asks, unknown } = readAsks(wants, full);
  return decodeCursorPairs(moved.pairs).andThen((cursors) =>
    decodeAheadPairs(extra === null ? [] : above.pairs).map((ahead): MovedFrame => ({
      kind: "moved",
      cursors,
      ...(extra !== null && { ahead }),
      ...(asks !== undefined && { asks }),
      ...((moved.unknown || above.unknown || unknown) && { unknown: true }),
    })),
  );
};
