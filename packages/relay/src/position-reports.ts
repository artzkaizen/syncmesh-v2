import type { PeerId } from "@syncmesh/kernel";
import type { Frame } from "@syncmesh/transport";

import { Temporal, durationMs } from "@syncmesh/temporal";

import type { RoomState } from "./state.js";

import { forwardCursors } from "./access-view.js";

type Report = Extract<Frame, { kind: "cursors" }>;

/** How long a device's next report waits after the last one was handed on. */
const REPORT_EVERY = Temporal.Duration.from({ milliseconds: 50 });
/** How many times longer the room rests than handing a round of reports on took it. */
const REST_FOR = 9;

/** What each device in a room says it holds, on its way to the others. */
export interface PositionReports {
  /** Hands one report on: at once, or as the newest of its device when the round's wait is over. */
  readonly hand: (report: Report, bytes?: Uint8Array) => void;
  readonly stop: () => void;
}

/**
 * Hands on what each device says it holds. A device says it after everything it folds and a room
 * tells every other device, so a write to a crowd is that crowd squared in reports: only the
 * newest of each device goes on, once a round, and a round waits longer the more the last one cost.
 */
export function createPositionReports(
  room: Pick<RoomState, "store" | "clients" | "toClients" | "enqueue"> &
    Partial<Pick<RoomState, "trust">>,
): PositionReports {
  const newest = new Map<PeerId, readonly [report: Report, bytes: Uint8Array | undefined]>();
  /** Whose report went on in the round under way: their next one is the next round's. */
  const said = new Set<PeerId>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let spent = 0;
  const forward = (report: Report, bytes: Uint8Array | undefined): void => {
    const began = performance.now();
    forwardCursors({ ...room, trust: room.trust }, report, bytes);
    spent += performance.now() - began;
  };
  const round = (): void => {
    timer = undefined;
    said.clear();
    spent = 0;
    if (newest.size === 0) return;
    for (const [device] of newest) {
      said.add(device);
      // behind the events the room has yet to send, and each a task of its own
      room.enqueue(async () => {
        const held = newest.get(device);
        newest.delete(device);
        if (held !== undefined) forward(...held);
      });
    }
    room.enqueue(async () => rest());
  };
  const rest = (): void => {
    timer ??= setTimeout(round, Math.max(durationMs(REPORT_EVERY), spent * REST_FOR));
  };
  return {
    hand: (report, bytes) => {
      if (said.has(report.from)) {
        newest.set(report.from, [report, bytes]);
        return;
      }
      said.add(report.from);
      forward(report, bytes);
      rest();
    },
    stop: () => {
      clearTimeout(timer);
      newest.clear();
    },
  };
}
