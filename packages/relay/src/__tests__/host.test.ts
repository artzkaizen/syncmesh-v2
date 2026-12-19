import type { LogEntry } from "@syncmesh/engine";

import { createMemoryEventStore } from "@syncmesh/engine";
import { describe, expect, test } from "bun:test";

import { createRelayHost } from "../host.js";
import { dialRequest, fakeSocket, memoryHost, tick } from "./fixtures.js";

describe("the room's socket cap (gap audit №5)", () => {
  test("a full room refuses the next upgrade with 503 while another room still admits", async () => {
    const host = memoryHost({ limits: { maxRoomConnections: 2 } });
    const first = host.accept(fakeSocket().socket, "jobs");
    host.accept(fakeSocket().socket, "jobs");

    expect((await host.gate(dialRequest("jobs"), "jobs"))?.status).toBe(503);
    expect(await host.gate(dialRequest("notes"), "notes")).toBeUndefined();

    first.closed(); // the seat frees on close, once the room it was waiting on hands it back
    await tick();
    expect(await host.gate(dialRequest("jobs"), "jobs")).toBeUndefined();
    await host.close();
  });
});

describe("the open-room cap", () => {
  test("a name that would open a room past the cap gets 503, and an open room still admits", async () => {
    const host = memoryHost({ limits: { maxRooms: 1 } });
    host.accept(fakeSocket().socket, "jobs");

    expect((await host.gate(dialRequest("notes"), "notes"))?.status).toBe(503);
    expect(await host.gate(dialRequest("jobs"), "jobs")).toBeUndefined();
    await host.close();
  });

  /** Without this, a host that never idles rooms out is 503 for good once `maxRooms` names were ever opened. */
  test("a room whose last socket left gives its seat to a new name", async () => {
    const host = memoryHost({ limits: { maxRooms: 1 } });
    const jobs = host.accept(fakeSocket().socket, "jobs");
    await tick();
    jobs.closed();
    await tick();

    expect(await host.gate(dialRequest("notes"), "notes")).toBeUndefined();
    const notes = host.accept(fakeSocket().socket, "notes");
    await tick();
    // the seat is the new name's now, and it has a socket on it
    expect((await host.gate(dialRequest("jobs"), "jobs"))?.status).toBe(503);
    notes.closed();
    await host.close();
  });
});

describe("a room whose log fails to open while a socket is being accepted", () => {
  test("the socket is hung up on with the reason, the failure is logged, and the next dial opens the room", async () => {
    const entries: LogEntry[] = [];
    let failing = true;
    const host = createRelayHost({
      keepaliveMs: 60_000,
      openRoomStore: () =>
        failing
          ? Promise.reject(new Error("disk full"))
          : Promise.resolve({
              store: createMemoryEventStore(),
              epoch: "epoch-1",
              release: () => undefined,
            }),
      log: (entry) => entries.push(entry),
      identify: true,
    });
    const refused = fakeSocket();
    const session = host.accept(refused.socket, "jobs");
    session.receive(new Uint8Array([1]));
    await tick();
    await tick();

    // an unhandled rejection here would fail this file: bun reports one between tests
    expect(refused.closedWith).toEqual(["room-unavailable"]);
    const failed = entries.find((entry) => entry.event === "relay.room.failed");
    expect(failed).toMatchObject({ level: "error", fields: { room: "jobs" } });
    expect(String(failed?.cause)).toContain("disk full");
    session.closed();
    expect(host.live()).toBe(0);

    // the failure is not kept: the room opens the next time somebody dials it
    failing = false;
    const seated = fakeSocket();
    host.accept(seated.socket, "jobs");
    await tick();
    await tick();
    expect(seated.closedWith).toEqual([]);
    expect(entries.some((entry) => entry.event === "relay.room.opened")).toBe(true);
    await host.close();
  });
});
