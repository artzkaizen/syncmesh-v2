import type { Ahead, Cursors } from "@syncmesh/engine";

import type { MalformedFrame } from "./frame-parts.js";
import type { CursorsFrame, Frame } from "./frame.js";
import type { FullName, MovedFrame } from "./moved.js";
import type { RouteExchange } from "./route-exchange.js";
import type { SnapshotFrame } from "./snap-frame.js";

import { unbundled } from "./bundle.js";
import { decodeFrame, grantFrame } from "./frame.js";
import { unpackedGrants } from "./packed.js";
import { readRecordsFrame, type RecordsSaid } from "./records.js";

/**
 * One arriving frame to the handler that owns it (the bridge's switchboard).
 *
 * Its own seam because the ordering rule lives here rather than in any one handler: the join
 * exchange and the digest are **queued behind the events**, because an install or a comparison
 * that raced the fold would speak about a state this device has not caught up with.
 */
export interface FrameHandlers {
  readonly queued: (run: () => Promise<void> | void) => void;
  readonly onCursors: (frame: CursorsFrame) => void;
  readonly onMoved: (frame: MovedFrame) => void;
  readonly onEvent: (wire: Uint8Array, ahead: boolean) => void;
  readonly onPresence?: (wire: Uint8Array) => void;
  readonly onDigest: (
    scope: string,
    at: Cursors,
    digests: ReadonlyMap<string, bigint>,
    ahead: Ahead | undefined,
    answers: number | undefined,
  ) => void;
  readonly onSnapshot: (frame: SnapshotFrame) => Promise<void>;
  /** Sequences the far side may not send us, which our holdback must stop waiting for (D40). */
  readonly onWithheld: (scope: string, withheld: Ahead) => void;
  readonly routing: RouteExchange;
  /** Grants, the ask for one, and custody — the frames that carry credentials, not data. */
  readonly control: (frame: Frame) => void;
}

const isSnapshotFrame = (frame: Frame): frame is SnapshotFrame => frame.kind.startsWith("snap-");

export function createDispatch(handlers: FrameHandlers): (frame: Frame) => void {
  return (frame) => {
    if (isSnapshotFrame(frame)) {
      handlers.queued(() => handlers.onSnapshot(frame));
      return;
    }
    switch (frame.kind) {
      case "cursors":
        return handlers.onCursors(frame);
      case "moved":
        return handlers.onMoved(frame);
      case "event":
        return handlers.onEvent(frame.wire, frame.ahead === true);
      case "presence":
        return handlers.onPresence?.(frame.wire);
      case "digest":
        return handlers.onDigest(frame.scope, frame.at, frame.digests, frame.ahead, frame.answers);
      case "routes":
        return handlers.routing.learn(frame.ads);
      case "withheld":
        return handlers.onWithheld(frame.scope, frame.withheld);
      default:
        return handlers.control(frame);
    }
  };
}

/** Reads what arrived, each frame of a bundle in its order, and hands it to whoever it is for. */
export const createReader =
  (
    dispatch: (frame: Frame) => void,
    records: (said: RecordsSaid) => void,
    unreadable: (error: MalformedFrame) => void,
    full: FullName,
  ) =>
  (bytes: Uint8Array): void => {
    const frames = unbundled(bytes).flatMap(
      (each) => unpackedGrants(each)?.map(grantFrame) ?? [each],
    );
    for (const each of frames) {
      const said = readRecordsFrame(each);
      if (said !== undefined) {
        records(said);
        continue;
      }
      const frame = decodeFrame(each, full);
      if (frame.isErr()) unreadable(frame.error);
      else dispatch(frame.value);
    }
  };
