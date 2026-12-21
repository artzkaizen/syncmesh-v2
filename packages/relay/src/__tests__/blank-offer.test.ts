import { signEvent } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  ACME,
  GLOBEX,
  createRelayGrant,
  dialTo,
  editNote,
  peer,
  relayNoteBody,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

const mk = (n: number) =>
  peer(n, `acct_${n}`, 100 + n * 1_000, { partitions: [ACME, GLOBEX], keyHolder: HOLDER.peerId });
type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];
const start = async (who: ReturnType<typeof mk>, room: Room) => {
  const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await transport.start(who.context);
  await transport.whenReady();
  await tick(30);
  return transport;
};

describe("a device that holds a refused write and was not connected when it was blanked", () => {
  test("is handed the blank when it reaches the server, and loses the write", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = mk(21);
    const nearby = mk(22);
    const online = mk(23);
    await start(online, room);
    // with no server in reach, the author writes and hands both writes to the device beside it
    await write(author, "a1", "kept");
    server.forbidden.add("forbidden");
    await editNote(author, "a1", "forbidden");
    nearby.grants.register(createRelayGrant(author.identity, "acct_21")).unwrap();
    for (const entry of (await author.engine.eventsSince(new Map())).unwrap()) {
      const { core, sig } = signEvent(entry.event, author.identity);
      (await nearby.engine.receive({ event: entry.event, core, sig })).unwrap();
    }
    expect(relayNoteBody(nearby, "a1")).toBe("forbidden");
    // the author reaches the server: the first write is accepted, the second refused and blanked
    await start(author, room);
    expect(await until(() => author.told.some((a) => a.verdict === "refused"))).toBe(true);
    expect(await until(() => relayNoteBody(author, "a1") === "kept")).toBe(true);
    expect(relayNoteBody(online, "a1")).toBe("kept");
    // then the device that was beside it reaches the server too
    const link = await start(nearby, room);
    const reverted = await until(() => relayNoteBody(nearby, "a1") === "kept", 1_500);
    console.log(
      "author shows:",
      relayNoteBody(author, "a1"),
      "| a device that was online shows:",
      relayNoteBody(online, "a1"),
      "| the device that was handed the write shows:",
      relayNoteBody(nearby, "a1"),
      "| blanks it holds:",
      (await nearby.engine.blanksBy(author.identity.peerId)).unwrap().length,
    );
    // and again after a reconnect
    await link.stop();
    await start(nearby, room);
    await tick(300);
    console.log("after a second join it shows:", relayNoteBody(nearby, "a1"));
    expect(reverted).toBe(true);
    room.close();
  });
});
