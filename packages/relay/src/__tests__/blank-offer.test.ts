import { eventFrame, grantFrame } from "@syncmesh/transport";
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
  secureProbe,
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
  const refuseEdit = async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = mk(24);
    await start(author, room);
    await write(author, "a1", "kept");
    expect(await until(() => author.told.some((a) => a.verdict === "accepted"))).toBe(true);
    server.forbidden.add("forbidden");
    await editNote(author, "a1", "forbidden");
    expect(await until(() => author.told.some((a) => a.verdict === "refused"))).toBe(true);
    return { server, room, author };
  };

  test("the last page follows the missed blank and its repair rows", async () => {
    const { room, author } = await refuseEdit();
    const reader = mk(25);
    const probe = await secureProbe(dialTo(room).dial, reader.identity);
    probe.join(author.engine.coverage().synced);
    probe.send(grantFrame(createRelayGrant(reader.identity, "acct_25")));
    expect(
      await until(() => probe.ofKind("rows").length > 0 && probe.ofKind("page").length > 0),
    ).toBe(true);
    expect(
      probe.frames
        .map((f) => f.kind)
        .filter((kind) => kind === "relayed" || kind === "rows" || kind === "page"),
    ).toEqual(["relayed", "rows", "page"]);
    expect(probe.ofKind("relayed")[0]?.offset).toBe(0);
    expect(probe.ofKind("page")[0]?.offset).toBe(2);
    room.close();
  });

  test("a live blank carries no progress until its repair is sent", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = mk(27);
    const probe = await secureProbe(dialTo(room).dial, author.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(author.identity, "acct_27")));
    expect(await until(() => probe.ofKind("page").length === 1)).toBe(true);
    probe.send(eventFrame(await write(author, "a1", "kept")));
    expect(await until(() => probe.ofKind("ack").length === 1)).toBe(true);
    server.forbidden.add("forbidden");
    const edit = await editNote(author, "a1", "forbidden");
    probe.send(eventFrame(signEvent(edit, author.identity).wire));
    expect(await until(() => probe.ofKind("rows").length > 0)).toBe(true);
    expect(probe.ofKind("relayed")[0]?.offset).toBe(0);
    const after = probe.frames.slice(probe.frames.findIndex((frame) => frame.kind === "rows") + 1);
    expect(after.some((frame) => frame.kind === "page" && frame.offset === 2)).toBe(true);
    room.close();
  });

  for (const table of ["syncmesh.blanks", "syncmesh_state_rows"])
    test(`a failed read of ${table} stops catch-up before it advertises progress`, async () => {
      const { server, room, author } = await refuseEdit();
      const reader = mk(26);
      await server.stores.driver.run(`DROP TABLE ${table}`);
      const probe = await secureProbe(dialTo(room).dial, reader.identity);
      probe.join(author.engine.coverage().synced);
      probe.send(grantFrame(createRelayGrant(reader.identity, "acct_26")));
      expect(
        await until(() => probe.ofKind("error").length > 0 || probe.ofKind("page").length > 0),
      ).toBe(true);
      expect(probe.ofKind("page")).toHaveLength(0);
      expect(probe.ofKind("error")[0]?.code).toBe("store");
      room.close();
    });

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
