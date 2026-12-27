import type { LogEntry } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

import { eventTrace } from "@syncmesh/engine";
import { eventFrame } from "@syncmesh/transport";
import { describe, expect, test } from "bun:test";

import { joinFrame } from "../frames.js";
import {
  dialRequest,
  decodeTestEntry,
  fakeSocket,
  memoryHost,
  peer,
  tick,
  write,
} from "./fixtures.js";

const join = (peerId: PeerId) => joinFrame([1], peerId, new Map());

/** A host that keeps every entry it logged, with one device that joins `jobs` and writes once. */
const driven = async (identify: boolean) => {
  const entries: LogEntry[] = [];
  const host = memoryHost({
    log: (entry) => entries.push(entry),
    identify,
    posture: { rooms: ["jobs"], announce: false },
    // a v1 join, in the clear: what the handshake proves is `secure.test.ts`'s business
    versions: [1, 2],
  });
  const a = peer(40, "acct_a");
  // a room nobody listed is refused before any socket exists
  expect((await host.gate(dialRequest("made-up"), "made-up"))?.status).toBe(404);
  expect(await host.gate(dialRequest("jobs"), "jobs")).toBeUndefined();
  const session = host.accept(fakeSocket().socket, "jobs");
  session.receive(join(a.identity.peerId));
  await tick();
  const wire = await write(a, "n1", "one");
  session.receive(eventFrame(wire));
  await tick();
  session.closed(1001);
  await host.close();
  const of = (event: string) => entries.filter((entry) => entry.event === event);
  return { entries, of, author: a.identity.peerId, event: decodeTestEntry(wire).event.id };
};

describe("what a relay host logs (D51)", () => {
  test("a socket's whole life: refused, room opened, accepted, joined, an event, closed", async () => {
    const { of } = await driven(false);
    expect(of("relay.socket.refused").map((entry) => entry.fields)).toEqual([
      { status: 404, reason: "no-such-room" },
    ]);
    expect(of("relay.room.opened")).toHaveLength(1);
    const [accepted] = of("relay.socket.accepted");
    const socket = accepted?.fields.socket;
    expect(socket).toMatch(/^s\d+$/);
    // the same label on every entry about this socket is what ties them together
    expect(of("relay.join")[0]?.fields).toMatchObject({ socket, cursors: 0 });
    expect(of("relay.event")[0]?.fields).toMatchObject({ socket, receivers: 0 });
    expect(of("relay.socket.closed")[0]?.fields).toMatchObject({ socket, code: 1001 });
    expect(of("relay.socket.closed")[0]?.fields.ms).toBeGreaterThanOrEqual(0);
  });

  test("by default no entry names the room, the peer or the event", async () => {
    const { entries, author, event } = await driven(false);
    const said = JSON.stringify(
      entries.map(({ fields, message, trace }) => ({ fields, message, trace })),
    );
    expect(said).not.toContain("jobs");
    expect(said).not.toContain(author);
    expect(said).not.toContain(event);
    expect(entries.every((entry) => entry.trace === undefined)).toBe(true);
  });

  test("with identify, the entries name them, and the event's entry is in the trace its id derives", async () => {
    const { of, author, event } = await driven(true);
    expect(of("relay.room.opened")[0]?.fields).toEqual({ room: "jobs" });
    expect(of("relay.socket.refused")[0]?.fields).toMatchObject({ room: "made-up" });
    expect(of("relay.join")[0]?.fields).toMatchObject({ room: "jobs", peer: author });
    expect(of("relay.socket.closed")[0]?.fields).toMatchObject({ room: "jobs" });
    const [appended] = of("relay.event");
    expect(appended?.fields).toMatchObject({ room: "jobs", eventId: event });
    const trace = eventTrace(event);
    expect(appended?.trace).toMatchObject({ traceId: trace.traceId, parentSpanId: trace.spanId });
  });

  test("a hang-up says why: a peer that joins twice has its older socket hung up on, with the reason", async () => {
    const entries: LogEntry[] = [];
    const host = memoryHost({ log: (entry) => entries.push(entry), versions: [1, 2] });
    const a = peer(40, "acct_a");
    const older = fakeSocket();
    host.accept(older.socket, "jobs").receive(join(a.identity.peerId));
    await tick();
    host.accept(fakeSocket().socket, "jobs").receive(join(a.identity.peerId));
    await tick();
    const [hangup] = entries.filter((entry) => entry.event === "relay.socket.hangup");
    expect(hangup?.fields.reason).toBe("superseded by a newer join");
    expect(older.closedWith).toEqual(["superseded by a newer join"]);
    await host.close();
  });
});
