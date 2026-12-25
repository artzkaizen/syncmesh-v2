import type { Ahead, Cursors } from "@syncmesh/engine";
import type { CborValue } from "@syncmesh/wire";

import { encodeCbor } from "@syncmesh/wire";

import {
  KIND,
  aheadPairs,
  cursorPairs,
  decodeAheadPairs,
  decodeCursorPairs,
} from "./frame-parts.js";

/** The authors whose position moved since the sender last said where it stands. */
export interface MovedFrame {
  readonly kind: "moved";
  readonly cursors: Cursors;
  readonly ahead: Ahead;
  /** It lacks what the far side has, and asks for it. Else it only says how far it is. */
  readonly asks: boolean;
}

export const movedFrame = (cursors: Cursors, ahead: Ahead, asks = false): Uint8Array =>
  encodeCbor([KIND.moved, cursorPairs(cursors), aheadPairs(ahead), ...(asks ? [1] : [])]);

export const decodeMoved = (
  payload: CborValue | undefined,
  extra: CborValue | undefined,
  asks: CborValue | undefined,
) =>
  decodeCursorPairs(payload).andThen((cursors) =>
    decodeAheadPairs(extra).map((ahead): MovedFrame => ({
      kind: "moved",
      cursors,
      ahead,
      asks: asks === 1,
    })),
  );
