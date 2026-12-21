import { describe, expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  ACME,
  GLOBEX,
  ISSUER,
  dialTo,
  peer,
  relayNoteBody,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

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
const on = async (who: ReturnType<typeof peer>, room: Room) => {
  const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await transport.start(who.context);
  await transport.whenReady();
  await tick(40);
  return transport;
};

describe("rows as they stand, for a device in two organizations", () => {
  test("a new device in both ends with the rows a device that replayed history has", async () => {
    const server = await openServer();
    const acme = (await server.room(ACME, TRUSTED)).room;
    const globex = (await server.room(GLOBEX, TRUSTED)).room;
    // one author, in both, writes in globex first and then in acme
    const author = await device(globex, 61);
    await on(author, acme);
    await write(author, "g1", "globex one", GLOBEX);
    await write(author, "g2", "globex two", GLOBEX);
    await write(author, "a1", "acme one", ACME);
    expect(
      await until(() => author.told.some((a) => a.through === 3 && a.verdict === "accepted")),
    ).toBe(true);
    await tick(80);
    expect(await server.stored()).toBe(3);

    // a device that was there all along holds all three rows
    // a new device of both organizations joins acme, then globex
    const late = await device(acme, 62);
    await tick(150);
    await on(late, globex);
    await until(() => relayNoteBody(late, "g2") === "globex two", 1_500);
    console.log(
      "late holds a1:",
      relayNoteBody(late, "a1"),
      "g1:",
      relayNoteBody(late, "g1"),
      "g2:",
      relayNoteBody(late, "g2"),
      "position:",
      Number(late.engine.coverage().synced.get(author.identity.peerId)),
      "events held:",
      (await late.engine.eventsSince(new Map())).unwrap().map(({ event }) => event.id.slice(-2)),
    );
    expect(relayNoteBody(late, "a1")).toBe("acme one");
    expect(relayNoteBody(late, "g1")).toBe("globex one");
    expect(relayNoteBody(late, "g2")).toBe("globex two");
    acme.close();
    globex.close();
  });

  test("a cached Acme statement cannot cover a reader's first waiting Globex write", async () => {
    const server = await openServer();
    const { room: acme, log } = await server.room(ACME, TRUSTED);
    const seed = await device(acme, 56);
    await write(seed, "seed", "present", ACME);
    expect(await until(() => seed.told.some((a) => a.verdict === "accepted"))).toBe(true);
    const author = await device(acme, 57);
    const id = author.identity.peerId;
    server.refusing.add(GLOBEX);
    await write(author, "g1", "later", GLOBEX);
    expect(await until(() => author.told.some((a) => a.verdict === "waiting"))).toBe(true);
    await write(author, "a1", "now", ACME);
    expect(await until(() => author.told.some((a) => a.verdict === "accepted"))).toBe(true);
    const narrow = (await log.shared?.standingRows?.([ACME]))?.unwrap();
    expect(narrow?.sets.some((set) => set.coverage.get(id) === 2)).toBe(true);
    const late = await device(acme, 58);
    expect(await until(() => relayNoteBody(late, "a1") === "now", 1000)).toBe(true);
    expect(late.engine.coverage().synced.has(id)).toBe(false);
    server.refusing.delete(GLOBEX);
    await server.rooms.retry({ author: id });
    expect(await until(() => relayNoteBody(late, "g1") === "later", 1000)).toBe(true);
    expect(Number(late.engine.coverage().synced.get(id))).toBe(2);
    acme.close();
  });
});
