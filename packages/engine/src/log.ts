import type { EventId, SyncEvent } from "@syncmesh/kernel";

import { sha256 } from "@noble/hashes/sha2.js";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Hub } from "./listeners.js";
import type { TelemetryEvent } from "./telemetry.js";

/** How loud an entry is: `debug` is every measurement, `info` an occurrence, `warn` and `error` a fault. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Every name an entry can carry, declared once (D51): the telemetry union's own types, the
 * occurrences an operator reads, and the faults the library used to print.
 */
export type LogEventName =
  | TelemetryEvent["type"]
  // a relay's sockets and rooms
  | "relay.socket.accepted"
  | "relay.socket.refused"
  | "relay.socket.hangup"
  | "relay.socket.closed"
  | "relay.room.opened"
  | "relay.room.evicted"
  | "relay.room.failed"
  | "relay.posture.open"
  | "relay.custody.unsigned"
  | "relay.notice"
  // a server's procedures
  | "procedure.call"
  | "procedure.unserved"
  // which process of a server runs sync, and what the others pass to it
  | "server.owner"
  | "server.passed"
  | "watch.failed"
  // a server's sign-in, its key, and the access it signs for devices
  | "auth.dev"
  | "auth.key"
  | "access.changed"
  | "access.ability"
  | "access.failed"
  // a node's own mesh
  | "mesh.event.written"
  | "mesh.event.folded"
  | "mesh.grant.issued"
  | "mesh.grant.revoked"
  | "mesh.grant.unsaved"
  | "mesh.grant.unread"
  | "mesh.custody.unrecorded"
  | "mesh.operation.unread"
  | "mesh.narrowing.failed"
  | "mesh.recovery.failed"
  | "mesh.correction.failed"
  | "mesh.store.empty"
  | "mesh.link"
  // which link a neighbour's changes go over, and how much goes over each
  | "mesh.route"
  | "mesh.sent"
  | "mesh.notice"
  | "storage.notice";

/** One hop of a W3C trace: 32 hex characters of trace id, 16 of span id. */
export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
}

/** One thing the library has to say, as plain data a host sends wherever its logs go (D51). */
export interface LogEntry {
  readonly level: LogLevel;
  readonly event: LogEventName;
  /** One sentence for a person. */
  readonly message: string;
  /**
   * Counts, milliseconds and reasons. A relay names a room, a peer or an event here only when it
   * was built with `identify: true`.
   */
  readonly fields: Readonly<Record<string, string | number | boolean>>;
  /** The error behind a warning, as it was thrown or returned. */
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- a cause is whatever was thrown: a driver's error, a string, a rejection with no value
  readonly cause?: unknown;
  /** The trace this entry belongs to: an event's own ({@link eventTrace}), or the caller's. */
  readonly trace?: TraceContext;
  /** A trace that led to this entry without containing it: the work in progress when a write was made. */
  readonly link?: TraceContext;
}

/**
 * The one seam everything the library reports leaves through. Given at construction; absent,
 * {@link consoleLog}.
 *
 * @example
 * createServer({ log: (entry) => logger[entry.level]({ event: entry.event, ...entry.fields }, entry.message) });
 */
export type Log = (entry: LogEntry) => void;

/**
 * The default {@link Log}: warnings and errors on the console, as the library printed them
 * before it had a seam, and nothing below a warning. The only place the library prints.
 */
export const consoleLog: Log = (entry) => {
  if (entry.level !== "warn" && entry.level !== "error") return;
  const line = `[syncmesh] ${entry.event}: ${entry.message}`;
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- what console takes: a line, then whatever rides beside it
  const said: unknown[] = [line];
  if (Object.keys(entry.fields).length > 0) said.push(entry.fields);
  if (entry.cause !== undefined) said.push(entry.cause);
  if (entry.level === "error") console.error(...said);
  else console.warn(...said);
};

/**
 * A warning on {@link consoleLog}, for the few places that report before any log was given to
 * them: a notice nothing routes, a pool with no owner left to answer.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a cause is whatever was thrown
export const consoleWarning = (event: LogEventName, message: string, cause?: unknown): void =>
  consoleLog(
    cause === undefined
      ? { level: "warn", event, message, fields: {} }
      : { level: "warn", event, message, fields: {}, cause },
  );

/** What rides beside a message: its fields, the error behind it, the trace it belongs to. */
export type LogDetail = Partial<Pick<LogEntry, "fields" | "cause" | "trace" | "link">>;

/** The seam as the library writes to it: one verb per level, and whether anyone asked to listen. */
export interface Logger {
  /**
   * Whether a host gave a {@link Log} of its own. Hot paths build their `debug` and `info`
   * entries only then; the console default would drop them unread.
   */
  readonly listening: boolean;
  readonly debug: (event: LogEventName, message: string, detail?: LogDetail) => void;
  readonly info: (event: LogEventName, message: string, detail?: LogDetail) => void;
  readonly warn: (event: LogEventName, message: string, detail?: LogDetail) => void;
  readonly error: (event: LogEventName, message: string, detail?: LogDetail) => void;
  /** A telemetry event as a `debug` entry: its sizes and its duration in milliseconds. */
  readonly measured: (event: TelemetryEvent) => void;
}

/**
 * The library's side of the seam. A sink that throws is contained: a log never decides the work
 * it describes (D17).
 */
export function createLogger(log?: Log): Logger {
  const sink = log ?? consoleLog;
  const listening = log !== undefined;
  const write = (entry: LogEntry): void => {
    Result.try({ try: () => sink(entry), catch: () => undefined });
  };
  const at =
    (level: LogLevel) =>
    (event: LogEventName, message: string, detail: LogDetail = {}): void => {
      if (!listening && (level === "debug" || level === "info")) return;
      write({ level, event, message, fields: {}, ...detail });
    };
  return {
    listening,
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    measured: (event) => {
      if (!listening) return;
      const fields = { ...event.sizes, ms: event.duration.total("milliseconds") };
      write({ level: "debug", event: event.type, message: event.type, fields });
    },
  };
}

const HEX = "0123456789abcdef";
const hex = (bytes: Uint8Array): string => {
  let out = "";
  // oxlint-disable-next-line no-bitwise -- a byte as two hex digits
  for (const byte of bytes) out += `${HEX[byte >> 4] ?? ""}${HEX[byte & 15] ?? ""}`;
  return out;
};

const TRACE_ID_BYTES = 16;
const SPAN_ID_BYTES = 8;

/**
 * The trace one event is followed by (D51): a trace id and a root span id derived from the
 * event's id, so every node that touches the event names the same trace with nothing added to
 * the wire. A hop logs under it as a child of the root.
 *
 * @example
 * log.info("mesh.event.folded", "an event was folded", { trace: childSpan(eventTrace(id)) });
 */
export const eventTrace = (id: EventId): TraceContext => {
  const digest = sha256(new TextEncoder().encode(`syncmesh-trace:${id}`));
  return {
    traceId: hex(digest.subarray(0, TRACE_ID_BYTES)),
    spanId: hex(digest.subarray(TRACE_ID_BYTES, TRACE_ID_BYTES + SPAN_ID_BYTES)),
  };
};

/** A fresh span under `parent`, in its trace: one hop of the work `parent` started. */
export const childSpan = (parent: TraceContext): TraceContext => ({
  traceId: parent.traceId,
  spanId: hex(crypto.getRandomValues(new Uint8Array(SPAN_ID_BYTES))),
  parentSpanId: parent.spanId,
});

/**
 * One event a node wrote or folded, said in the trace its id names (D51), so the same write is
 * followed from the device that made it to every node that folds it. A fold says how far behind
 * the author's own stamp it ran; a write links to the work in progress when it was made.
 */
export const logEvent = (
  log: Logger,
  hop: "written" | "folded",
  event: SyncEvent,
  working?: string,
): void => {
  if (!log.listening) return;
  const fields = { eventId: event.id, author: event.peerId, procedure: event.procedure };
  if (event.partition !== undefined) Object.assign(fields, { partition: event.partition });
  if (hop === "folded")
    Object.assign(fields, {
      lagMs: Temporal.Now.instant().epochMilliseconds - event.hlc[0].epochMilliseconds,
    });
  const detail = { fields, trace: childSpan(eventTrace(event.id)) };
  const link = hop === "written" ? parseTraceparent(working) : undefined;
  if (link !== undefined) Object.assign(detail, { link });
  log.info(`mesh.event.${hop}`, `an event was ${hop}`, detail);
};

/**
 * `notify`, saying each remote event the batch made durable in its own trace, after the fold's
 * listeners have heard of the batch (D51).
 */
export const saidFolds =
  <B>(log: Logger, notify: (batch: B) => void) =>
  (batch: B, folded: readonly { readonly event: SyncEvent }[] = []): void => {
    notify(batch);
    for (const { event } of folded) logEvent(log, "folded", event);
  };

/**
 * An engine's logger: the seam it was constructed with, hearing its telemetry and each event it
 * writes, in that event's trace.
 */
export const createEngineLog = (
  options: { readonly log?: Log; readonly traceparent?: () => string | undefined },
  heard: { readonly telemetry: Hub<TelemetryEvent>; readonly outbound: Hub<SyncEvent> },
): Logger => {
  const log = createLogger(options.log);
  heard.telemetry.subscribe(log.measured);
  heard.outbound.subscribe((event) => logEvent(log, "written", event, options.traceparent?.()));
  return log;
};

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const NO_TRACE = /^0+$/;

/**
 * A W3C `traceparent` header as the trace it names; `undefined` for anything else, because a
 * header is the caller's text and a malformed one names no trace.
 */
export const parseTraceparent = (header: string | undefined): TraceContext | undefined => {
  const [, traceId, spanId] = TRACEPARENT.exec(header ?? "") ?? [];
  if (traceId === undefined || spanId === undefined) return undefined;
  return NO_TRACE.test(traceId) || NO_TRACE.test(spanId) ? undefined : { traceId, spanId };
};

/** A trace as the W3C `traceparent` header that continues it, sampled. */
export const traceparent = (trace: TraceContext): string =>
  `00-${trace.traceId}-${trace.spanId}-01`;
