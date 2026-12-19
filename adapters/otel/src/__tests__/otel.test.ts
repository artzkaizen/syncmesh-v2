import type { LogEntry } from "@syncmesh/engine";

import { ROOT_CONTEXT, createNoopMeter, trace } from "@opentelemetry/api";
import { eventTrace } from "@syncmesh/engine";
import { eventId, parseEventId } from "@syncmesh/kernel";
import { describe, expect, test } from "bun:test";

import { activeTraceparent, otelLog, otelMetrics } from "../index.js";

/** A tracer that keeps what `startSpan` was asked for; the spans themselves do nothing. */
const recording = () => {
  const started: {
    name: string;
    options: object;
    parent: ReturnType<typeof trace.getSpanContext>;
  }[] = [];
  const noop = trace.getTracer("noop");
  const tracer = {
    ...noop,
    startSpan: (name: string, options = {}, parent = ROOT_CONTEXT) => {
      started.push({ name, options, parent: trace.getSpanContext(parent) });
      return noop.startSpan(name, options, parent);
    },
    startActiveSpan: noop.startActiveSpan.bind(noop),
  };
  return { started, tracer };
};

const parsed = parseEventId(`${"ab".repeat(32)}-7`).unwrap();
const EVENT = { id: eventId(parsed.peerId, parsed.seqNum) };

describe("@syncmesh/otel", () => {
  test("activeTraceparent is nothing outside a span, so a hook that reads it sends no header", () => {
    // with no SDK registered there is no active span: what a process that traces nothing answers
    expect(activeTraceparent()).toBeUndefined();
  });

  test("an entry in an event's trace becomes a span of that trace, under the event's root", () => {
    const { started, tracer } = recording();
    const root = eventTrace(EVENT.id);
    const entry = {
      level: "info",
      event: "mesh.event.folded",
      message: "an event was folded",
      fields: { eventId: EVENT.id, lagMs: 12, ms: 5 },
      trace: { traceId: root.traceId, spanId: "1111111111111111", parentSpanId: root.spanId },
    } satisfies LogEntry;
    otelLog(tracer)(entry);
    // an entry with no trace makes no span
    otelLog(tracer)({ level: "debug", event: "engine.fold", message: "", fields: {} });

    expect(started).toHaveLength(1);
    expect(started[0]?.name).toBe("mesh.event.folded");
    expect(started[0]?.parent).toMatchObject({ traceId: root.traceId, spanId: root.spanId });
    expect(started[0]?.options).toMatchObject({ attributes: { eventId: EVENT.id, lagMs: 12 } });
  });

  test("the metric catalogue records without a room, a peer or an event in any attribute", () => {
    const attributes: object[] = [];
    const noop = createNoopMeter();
    const meter = {
      ...noop,
      createCounter: (name: string) => ({
        add: (_value: number, given: Readonly<Record<string, string>> = {}) =>
          void attributes.push({ name, ...given }),
      }),
      createUpDownCounter: (name: string) => ({
        add: (_value: number, given: Readonly<Record<string, string>> = {}) =>
          void attributes.push({ name, ...given }),
      }),
      createHistogram: (name: string) => ({
        record: (_value: number, given: Readonly<Record<string, string>> = {}) =>
          void attributes.push({ name, ...given }),
      }),
    };
    // SAFETY: the three instrument factories the catalogue uses, recorded; the rest is the no-op meter
    const log = otelMetrics(meter as typeof noop);
    const said = (event: LogEntry["event"], fields: LogEntry["fields"] = {}) =>
      log({ level: "info", event, message: "", fields });
    said("relay.socket.refused", { status: 404, room: "acme" });
    said("relay.socket.accepted", { socket: "s1", room: "acme" });
    said("relay.join", { socket: "s1", peer: "p", ms: 2 });
    said("relay.socket.closed", { socket: "s1", ms: 900 });
    said("relay.socket.accepted", { socket: "s2" });
    said("relay.socket.closed", { socket: "s2" });
    said("procedure.call", { name: "notes.add", outcome: "refused", ms: 3 });
    said("mesh.event.folded", { eventId: EVENT.id, lagMs: 40 });

    const count = (name: string) =>
      attributes.filter((entry) => "name" in entry && entry.name === name).length;
    expect(count("syncmesh_relay_connection_attempts")).toBe(3);
    expect(count("syncmesh_relay_connection_successes")).toBe(1);
    // the refusal, and the socket that closed without ever joining
    expect(count("syncmesh_relay_connection_failures")).toBe(2);
    expect(attributes).toContainEqual({ name: "syncmesh_procedure_calls", outcome: "refused" });
    const named = JSON.stringify(attributes);
    expect(named).not.toContain("acme");
    expect(named).not.toContain(EVENT.id);
  });
});
