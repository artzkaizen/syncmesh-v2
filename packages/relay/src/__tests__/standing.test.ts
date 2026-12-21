import type { Cursors } from "@syncmesh/engine";

import { Temporal } from "@syncmesh/temporal";
import { grantFrame } from "@syncmesh/transport";
import { decodeSnapshotRows, encodeRecord, verifyCheckpoint } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { createStandingRows } from "../standing.js";
import { relayTransport } from "../transport.js";
import {
  ACME,
  GLOBEX,
  ISSUER,
  T0,
  createRelayGrant,
  dialTo,
  editNote,
  peer,
  relayNoteBody,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/**
 * Rows for a new device, and trimming (plan/api-redesign.md, 15.1 parts 7 and 8): a device with
 * nothing, or one behind the trim floor, is sent the rows as they stand under the key holder's
 * signed statement, then the events after them. The real room over a real one-copy engine.
 */
const HOUR = Temporal.Duration.from({ hours: 1 });
/** The room admits devices by the server's own word too: its statements are then checkable. */
const TRUSTED = { trust: { issuers: [ISSUER.peerId, HOLDER.peerId] } };

type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];

const device = async (room: Room, n: number) => {
  const joined = peer(n, `acct_${n}`, 100 + n * 1_000, {
    partitions: [ACME, GLOBEX],
    keyHolder: HOLDER.peerId,
  });
  const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await transport.start(joined.context);
  await transport.whenReady();
  await tick(20);
  return { ...joined, transport };
};

const held = async (who: ReturnType<typeof peer>) =>
  (await who.engine.eventsSince(new Map())).unwrap().map(({ event }) => event.id);
const position = (who: ReturnType<typeof peer>, author: ReturnType<typeof peer>) =>
  Number(who.engine.coverage().synced.get(author.identity.peerId));

describe("rows for a new device (15.1 part 7)", () => {
  test("a device with nothing is sent the rows as they stand, then the events after them", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME, TRUSTED);
    const author = await device(room, 71);
    await write(author, "a1", "one");
    await write(author, "a2", "two");
    await editNote(author, "a1", "one, edited");
    expect(await until(() => author.told.length >= 3 || author.told.at(-1)?.through === 3)).toBe(
      true,
    );
    const late = await device(room, 72);
    expect(await until(() => relayNoteBody(late, "a2") === "two")).toBe(true);
    expect(relayNoteBody(late, "a1")).toBe("one, edited");
    // it holds the rows and the positions they stand for, and none of the events behind them
    expect(position(late, author)).toBe(3);
    expect(await held(late)).toEqual([]);
    // and it is live after them: the next write arrives as an event
    const next = await write(author, "a3", "three");
    expect(next.byteLength).toBeGreaterThan(0);
    expect(await until(() => relayNoteBody(late, "a3") === "three")).toBe(true);
    expect(await held(late)).toHaveLength(1);
    room.close();
  });

  test("the statement is the server's, over exactly the rows sent: a tampered page is refused whole", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME, TRUSTED);
    const author = await device(room, 73);
    await write(author, "a1", "one");
    await write(author, "a2", "two");
    await tick(60);
    // a scripted socket, to read the frames a device with nothing is sent
    const reader = peer(74, "acct_74", 74_000, { keyHolder: HOLDER.peerId, partitions: [ACME] });
    const probe = await secureProbe(dialTo(room).dial, reader.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(reader.identity, "acct_74", { partitions: [ACME] })));
    // one set for the rows in no partition, then the room's own, which closes them
    expect(await until(() => probe.ofKind("rows").some((f) => f.role === "closing"))).toBe(true);
    const [everyone, frame] = probe.ofKind("rows");
    if (everyone?.statement === undefined || frame?.statement === undefined)
      throw new Error("fixture: no statement on a set's last page");
    expect(verifyCheckpoint(everyone.statement, HOLDER.peerId).unwrap().partition).toBeUndefined();
    expect(decodeSnapshotRows(everyone.page).unwrap()).toEqual([]);
    const rows = decodeSnapshotRows(frame.page).unwrap();
    const hashed = rows.map((row) => ({
      table: String(row.table),
      key: String(row.key),
      record: encodeRecord(row.record),
    }));
    const statement = verifyCheckpoint(frame.statement, HOLDER.peerId, hashed).unwrap();
    expect(statement.partition).toBe(ACME);
    expect(Number(statement.coverage.get(author.identity.peerId))).toBe(2);
    // signed once for this state of the partition and reused: a second reader is sent the same
    const again = await secureProbe(dialTo(room).dial, peer(75, "acct_75").identity);
    again.join();
    const second = createRelayGrant(peer(75, "acct_75").identity, "acct_75", {
      partitions: [ACME],
    });
    again.send(grantFrame(second));
    expect(await until(() => again.ofKind("rows").length > 1)).toBe(true);
    expect(again.ofKind("rows")[1]?.statement).toEqual(frame.statement);

    // a device handed one row fewer, a row altered, or another signer's statement installs nothing
    const dropped: string[] = [];
    const { take } = createStandingRows(reader.context, (why) => dropped.push(why));
    const fewer = rows.slice(1);
    const { encodeSnapshotRows, issueCheckpoint, checkpointHash } = await import("@syncmesh/wire");
    await take(everyone);
    await take({ ...frame, page: encodeSnapshotRows(fewer) });
    const forged = issueCheckpoint(reader.identity, {
      partition: ACME,
      stateHash: checkpointHash(hashed),
      coverage: statement.coverage,
      now: T0,
    });
    await take(everyone);
    await take({ ...frame, statement: forged });
    expect(dropped).toHaveLength(2);
    expect(dropped.every((why) => why.includes("do not match their statement"))).toBe(true);
    expect(relayNoteBody(reader, "a1")).toBeUndefined();
    expect(reader.engine.coverage().synced.size).toBe(0);
    // the room's own set without the one for the rows in no partition: the rows, and no position
    await take(frame);
    expect(dropped.at(-1)).toContain("no set for the rows in no partition");
    expect(relayNoteBody(reader, "a1")).toBe("one");
    expect(reader.engine.coverage().synced.size).toBe(0);
    // every set of the slice installs, with the positions they stand for together
    await take(everyone);
    await take(frame);
    expect(position(reader, author)).toBe(2);
    room.close();
  });
});

describe("trimming (15.1 part 8)", () => {
  test("below the history kept the rows are the record: a device behind the floor is sent them, and no refusal", async () => {
    const server = await openServer();
    let clock = T0;
    const { room } = await server.room(ACME, {
      ...TRUSTED,
      now: () => clock,
      retention: { keepEventsFor: HOUR },
    });
    const author = await device(room, 76);
    // a device that has the first write and then goes away
    const away = await device(room, 77);
    await write(author, "a1", "one");
    expect(await until(() => relayNoteBody(away, "a1") === "one")).toBe(true);
    await away.transport.stop();
    server.forbidden.add("forbidden");
    await editNote(author, "a1", "forbidden");
    await write(author, "a2", "two");
    await editNote(author, "a1", "one, edited");
    expect(await until(() => author.told.some((a) => a.through === 4))).toBe(true);
    expect(await server.stored()).toBe(4);
    const blanks = async () =>
      Number((await server.stores.driver.all("SELECT COUNT(*) FROM syncmesh.blanks"))[0]?.[0]);
    expect(await blanks()).toBe(1);

    // a full window later the history is trimmed: the events and the blank go, the rows stay.
    // The room samples where its log reached once a step, and trims what was here a window ago
    clock = T0.add({ minutes: 10 });
    await room.sweep();
    clock = T0.add({ hours: 2 });
    await room.sweep();
    const floor: Cursors = room.floor();
    expect(Number(floor.get(author.identity.peerId))).toBe(4);
    expect(await server.stored()).toBe(0);
    expect(await blanks()).toBe(0);

    // the device that was away is behind the floor: it is sent the rows as they stand
    const back = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await back.start(away.context);
    expect(await until(() => relayNoteBody(away, "a2") === "two")).toBe(true);
    expect(relayNoteBody(away, "a1")).toBe("one, edited");
    expect(position(away, author)).toBe(4);
    // and a write after the floor reaches it as an event
    await write(author, "a3", "three");
    expect(await until(() => relayNoteBody(away, "a3") === "three")).toBe(true);
    room.close();
  });
});
