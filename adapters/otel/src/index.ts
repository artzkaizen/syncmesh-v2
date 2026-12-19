import type { Meter, Tracer } from "@opentelemetry/api";
import type { Log, LogEntry, TraceContext } from "@syncmesh/engine";

import {
  ROOT_CONTEXT,
  SpanStatusCode,
  TraceFlags,
  isSpanContextValid,
  trace,
} from "@opentelemetry/api";
import { traceparent } from "@syncmesh/engine";
import { Temporal } from "@syncmesh/temporal";

/**
 * The W3C `traceparent` of the span OpenTelemetry has active, or `undefined` outside one. What a
 * client, a server and `httpLink` take as their `traceparent` hook, so a write links to the work
 * that made it and a procedure call joins the trace of the request that carried it.
 *
 * @example
 * createServer({ schema, procedures, traceparent: activeTraceparent });
 */
export const activeTraceparent = (): string | undefined => {
  const active = trace.getActiveSpan()?.spanContext();
  return active !== undefined && isSpanContextValid(active) ? traceparent(active) : undefined;
};

const remote = (context: TraceContext, spanId: string) => ({
  traceId: context.traceId,
  spanId,
  traceFlags: TraceFlags.SAMPLED,
  isRemote: true,
});

const milliseconds = (entry: LogEntry): number =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a field is a string, a number or a boolean, and only a number is a duration
  typeof entry.fields.ms === "number" ? entry.fields.ms : 0;

/**
 * A {@link Log} that turns each entry carrying a trace into a span of that trace: one hop of an
 * event from the device through the room to a node's fold, or one procedure call under the
 * request that carried it. The span runs for the entry's `ms` and ends now, carries the entry's
 * fields as attributes, and is marked failed for an `error`. An entry with no trace makes none.
 *
 * @example
 * const spans = otelLog(trace.getTracer("syncmesh"));
 * createServer({ log: (entry) => { spans(entry); mine(entry); } });
 */
export const otelLog =
  (tracer: Tracer): Log =>
  (entry) => {
    if (entry.trace === undefined) return;
    const parent = trace.setSpanContext(
      ROOT_CONTEXT,
      remote(entry.trace, entry.trace.parentSpanId ?? entry.trace.spanId),
    );
    const ended = Temporal.Now.instant().epochMilliseconds;
    const options = { startTime: ended - milliseconds(entry), attributes: { ...entry.fields } };
    if (entry.link !== undefined)
      Object.assign(options, { links: [{ context: remote(entry.link, entry.link.spanId) }] });
    const span = tracer.startSpan(entry.event, options, parent);
    if (entry.level === "error")
      span.setStatus({ code: SpanStatusCode.ERROR, message: entry.message });
    span.end(ended);
  };

/** Seconds, the unit OpenTelemetry's conventions give a duration. */
const seconds = (entry: LogEntry): number => milliseconds(entry) / 1000;

/**
 * A {@link Log} that records the metric catalogue (D51) on `meter`: sockets open, attempted,
 * joined and failed, catch-up and event time on a relay; procedure calls by outcome; store
 * commits; and how far behind an author's stamp this node folded. Every instrument is a count
 * or a duration: none carries a room, a peer or an event.
 *
 * @example
 * const metrics = otelMetrics(metrics.getMeter("syncmesh"));
 * createServer({ log: (entry) => { metrics(entry); mine(entry); } });
 */
export const otelMetrics = (meter: Meter): Log => {
  const duration = { unit: "s" };
  const open = meter.createUpDownCounter("syncmesh_relay_open_connections");
  const attempts = meter.createCounter("syncmesh_relay_connection_attempts");
  const successes = meter.createCounter("syncmesh_relay_connection_successes");
  const failures = meter.createCounter("syncmesh_relay_connection_failures");
  const catchup = meter.createHistogram("syncmesh_relay_catchup_duration", duration);
  const event = meter.createHistogram("syncmesh_relay_event_duration", duration);
  const calls = meter.createCounter("syncmesh_procedure_calls");
  const call = meter.createHistogram("syncmesh_procedure_call_duration", duration);
  const commits = meter.createCounter("syncmesh_store_commits");
  const commit = meter.createHistogram("syncmesh_store_commit_duration", duration);
  const lag = meter.createHistogram("syncmesh_fold_lag", duration);

  /** Sockets accepted that have not joined yet: one that ends in this set never got in. */
  const unjoined = new Set<string>();
  const label = (entry: LogEntry): string => String(entry.fields.socket ?? "");

  const record = {
    "relay.socket.refused": () => {
      attempts.add(1);
      failures.add(1);
    },
    "relay.socket.accepted": (entry) => {
      attempts.add(1);
      open.add(1);
      unjoined.add(label(entry));
    },
    "relay.join": (entry) => {
      successes.add(1);
      unjoined.delete(label(entry));
    },
    "relay.socket.closed": (entry) => {
      open.add(-1);
      if (unjoined.delete(label(entry))) failures.add(1);
    },
    "relay.catchup": (entry) => catchup.record(seconds(entry)),
    "relay.event": (entry) => event.record(seconds(entry)),
    "procedure.call": (entry) => {
      const outcome = { outcome: String(entry.fields.outcome ?? "") };
      calls.add(1, outcome);
      call.record(seconds(entry), outcome);
    },
    "engine.store.commit": (entry) => {
      commits.add(1);
      commit.record(seconds(entry));
    },
    "mesh.event.folded": (entry) => lag.record(Number(entry.fields.lagMs ?? 0) / 1000),
  } satisfies { readonly [event in LogEntry["event"]]?: (entry: LogEntry) => void };
  const recorded = new Map<string, (entry: LogEntry) => void>(Object.entries(record));
  return (entry) => recorded.get(entry.event)?.(entry);
};
