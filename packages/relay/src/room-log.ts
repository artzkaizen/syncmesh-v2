import type { Log, LogEntry, Logger } from "@syncmesh/engine";
import type { EventId, PeerId } from "@syncmesh/kernel";

import { childSpan, createLogger, eventTrace } from "@syncmesh/engine";
import { Temporal } from "@syncmesh/temporal";

import type { ConnectionOptions, RelayConnection } from "./connection.js";
import type { RelaySocket } from "./sender.js";
import type { RelayTelemetry } from "./telemetry.js";

/** Who or what an entry concerns. The log carries a name only when the host asked (D51). */
export interface Concerning {
  /** The socket's label, unique in this process and nobody's name: `s12`. */
  readonly socket?: string;
  readonly peer?: PeerId;
  readonly event?: EventId;
}

/** One socket as the log follows it: what the room sends and hangs up through, and its two endings. */
export interface WatchedSocket {
  readonly label: string;
  readonly socket: RelaySocket;
  /** The socket ended, with the close code where the host has one. Said once. */
  readonly closed: (code?: number) => void;
}

/**
 * What one room reports, and to where (D51). Telemetry stays the anonymous union it was (D48);
 * the log entry beside each event names the room, the peer and the event only under `identify`.
 */
export interface RoomLog {
  readonly log: Logger;
  /** The fields that say who an entry concerns: the socket's label always, names only when asked. */
  readonly named: (who?: Concerning) => LogEntry["fields"];
  /**
   * Emits a telemetry event, and logs it as a `debug` entry. One that concerns an event is logged
   * in that event's trace, when names are on: the trace id is a function of the event id.
   */
  readonly report: (event: RelayTelemetry, who?: Concerning) => void;
  readonly watch: (socket: RelaySocket) => WatchedSocket;
  /** A room task threw: said as an error, so the room's queue can go on past it. */
  readonly taskFailed: (cause: unknown) => void;
}

/** Labels are per process, so two rooms never hand out the same one. */
let sockets = 0;

export function createRoomLog(
  room: string,
  options: {
    readonly log?: Log | undefined;
    readonly identify?: boolean | undefined;
    /** The room's telemetry hub: every reported event goes to it first, anonymous (D48). */
    readonly emit?: (event: RelayTelemetry) => void;
  } = {},
): RoomLog {
  const log = createLogger(options.log);
  const identify = options.identify === true;

  const named: RoomLog["named"] = (who = {}) => {
    const fields = {};
    if (who.socket !== undefined) Object.assign(fields, { socket: who.socket });
    if (!identify) return fields;
    Object.assign(fields, { room });
    if (who.peer !== undefined) Object.assign(fields, { peer: who.peer });
    if (who.event !== undefined) Object.assign(fields, { eventId: who.event });
    return fields;
  };

  return {
    log,
    named,
    report: (event, who) => {
      options.emit?.(event);
      if (!log.listening) return;
      const fields = { ...event.sizes, ms: event.duration.total("milliseconds"), ...named(who) };
      const detail = { fields };
      if (identify && who?.event !== undefined)
        Object.assign(detail, { trace: childSpan(eventTrace(who.event)) });
      log.debug(event.type, event.type, detail);
    },
    taskFailed: (cause) =>
      log.error("relay.notice", "a room task failed", { fields: named(), cause }),
    watch: (raw) => {
      sockets += 1;
      const label = `s${String(sockets)}`;
      const openedAt = Temporal.Now.instant();
      let ended = false;
      const who = { socket: label };
      log.info("relay.socket.accepted", "a socket was accepted", { fields: named(who) });
      return {
        label,
        socket: {
          send: raw.send,
          close: (reason) => {
            log.info("relay.socket.hangup", `the room hung up: ${reason ?? "no reason given"}`, {
              fields: { ...named(who), reason: reason ?? "" },
            });
            raw.close(reason);
          },
        },
        closed: (code) => {
          if (ended) return;
          ended = true;
          const fields = {
            ...named(who),
            ms: openedAt.until(Temporal.Now.instant()).total("milliseconds"),
          };
          if (code !== undefined) Object.assign(fields, { code });
          log.info("relay.socket.closed", "a socket closed", { fields });
        },
      };
    },
  };
}

/**
 * A connection over a watched socket: the room talks through the watched half, its conversation
 * carries the socket's label, and the socket's ending is said once, with its close code.
 */
export const watchedConnection = (
  watched: WatchedSocket,
  options: ConnectionOptions,
  connect: (socket: RelaySocket, options: ConnectionOptions) => RelayConnection,
): RelayConnection => {
  const connection = connect(watched.socket, { ...options, label: watched.label });
  return {
    ...connection,
    closed: (code) => {
      watched.closed(code);
      connection.closed(code);
    },
  };
};

/**
 * Says, once at open, that a room keeps its log forever (gap audit №8): which rooms grow without
 * bound is a thing an operator should learn from a dashboard, not from a disk alert.
 */
export const reportUnbounded = (report: RoomLog["report"], blobBytes: number): void =>
  report({
    type: "relay.retention.unbounded",
    sizes: { blobBytes },
    duration: Temporal.Duration.from({ seconds: 0 }),
  });
