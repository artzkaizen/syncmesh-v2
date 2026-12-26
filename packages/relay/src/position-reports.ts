import type { PeerId } from "@syncmesh/kernel";
import type { Frame } from "@syncmesh/transport";

import { Temporal, durationMs } from "@syncmesh/temporal";

import type { RelayFrame } from "./frames.js";
import type { Sender } from "./sender.js";
import type { RoomState } from "./state.js";

import { forwardCursors } from "./access-view.js";
import { kaFrame } from "./frames.js";

/** What a device says of its position: all of it, or what moved since it last said it. */
export type Report =
  | Extract<Frame, { kind: "cursors" }>
  | Extract<RelayFrame, { readonly kind: "moved" }>;

/** The newest of two reports of one device: what moved is added to what waits already. */
const joined = (before: Report | undefined, now: Report): Report =>
  before === undefined || now.kind === "cursors"
    ? now
    : { ...before, cursors: new Map([...before.cursors, ...now.cursors]) };

/** How long a device's next report waits after the last one was handed on, at least. */
const REPORT_EVERY = Temporal.Duration.from({ milliseconds: 50 });
/** So much longer for each device there is: what they all tell each other grows with their square. */
const FOR_EACH = Temporal.Duration.from({ milliseconds: 25 });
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
  room: Pick<RoomState, "store" | "clients" | "enqueue"> & Partial<Pick<RoomState, "trust">>,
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
  const waits = (): number =>
    Math.max(durationMs(REPORT_EVERY), room.clients.size * durationMs(FOR_EACH), spent * REST_FOR);
  const rest = (): void => {
    timer ??= setTimeout(round, waits());
  };
  return {
    hand: (report, bytes) => {
      if (said.has(report.from)) {
        const before = newest.get(report.from)?.[0];
        const both = joined(before, report);
        newest.set(report.from, [both, both === report ? bytes : undefined]);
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

/**
 * What moved of a position arrived, or the question whether the room is there. Whoever says it reads it from others, and says that with one
 * that names nobody. Only the key that joined speaks for itself.
 */
export const hearClient = (
  room: Pick<RoomState, "clients" | "reports">,
  sender: Sender,
  report: Extract<RelayFrame, { readonly kind: "moved" | "ka" }>,
  bytes: Uint8Array,
): void => {
  if (report.kind === "ka") {
    // at once, and not behind the room's work: a busy room is there
    if (report.about !== undefined) sender.send(kaFrame(report.about));
    return;
  }
  const client = room.clients.get(report.from);
  if (client?.sender !== sender) return;
  client.readsMoved = true;
  if (report.cursors.size > 0) room.reports.hand(report, bytes);
};
