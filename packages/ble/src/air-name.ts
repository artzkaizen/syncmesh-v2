import type { PeerId } from "@syncmesh/kernel";
import type { Need } from "@syncmesh/transport";

import { advertisement, newSalt, peerHint, withNeed } from "./advert.js";

/** How long a device keeps one name in the air: as long as phones keep one radio address. */
const RENAME_MS = 15 * 60_000;

export interface AirNameOptions {
  readonly serviceUuid: string;
  readonly group?: string;
  /** How long a device is called the same in the air, about; a quarter of an hour. */
  readonly renameMs?: number;
  /** How often it may say that it holds something else; fifteen seconds. */
  readonly markMs?: number;
  /** What its name is mixed with, new each time; random where nothing is said. */
  readonly salt?: () => Uint8Array;
}

/** What a device holds changes with each note, and what it says of it no more often than this. */
const MARK_MS = 15_000;
/** A device that fills up says so once, and not at each link on the way there. */
const SETTLE_MS = 300;

/** What this device is called in the air, and a word each time it is called something else. */
export const createAirName = (
  peer: PeerId,
  options: AirNameOptions,
  on: {
    readonly renamed: (says: ReturnType<typeof advertisement>) => void;
    /** It is called the same and says something else beside its name. */
    readonly said: (says: ReturnType<typeof advertisement>) => void;
    readonly mark?: (() => number) | undefined;
  },
) => {
  const { group, serviceUuid, renameMs = RENAME_MS, salt = newSalt, markMs = MARK_MS } = options;
  let need: Need = "wants";
  let now = withNeed(salt(), need);
  let timer: ReturnType<typeof setTimeout>;
  let settling: ReturnType<typeof setTimeout> | undefined;
  let marked = on.mark?.() ?? 0;
  const says = () => advertisement(peer, serviceUuid, { group, mark: marked, salt: now });
  const marking = setInterval(() => {
    const mark = on.mark?.() ?? 0;
    if (mark === marked) return;
    marked = mark;
    on.said(says());
  }, markMs);
  const next = (): void => {
    // not to the minute, or a room of phones would change together and be told apart by it
    timer = setTimeout(
      () => {
        now = withNeed(salt(), need);
        on.renamed(says());
        next();
      },
      renameMs * (0.75 + Math.random() / 2),
    );
  };
  next();
  return {
    hint: (): string => peerHint(peer, now),
    says,
    /** How it stands with its links now, which is in the name. */
    stands: (as: Need): void => {
      need = as;
      settling ??= setTimeout(() => {
        settling = undefined;
        const other = withNeed(now, need);
        if (other[0] === now[0]) return;
        now = other;
        on.renamed(says());
      }, SETTLE_MS);
    },
    stop: (): void => {
      clearTimeout(timer);
      clearTimeout(settling);
      clearInterval(marking);
    },
  };
};
