import { eventFrame, grantFrame } from "@syncmesh/transport";
import { verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import {
  ACME,
  GLOBEX,
  createRelayGrant,
  dialTo,
  gatedRoom,
  peer,
  relayNoteBody,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, join, openServer } from "./one-copy-server.js";

/**
 * A room over a slice of a server's one log (plan/api-redesign.md, 15.1): the room keeps its
 * sockets, seats and fan-out and no log. Everything here is the real room, the real engine and
 * the real event table, on a database in memory.
 */
const { peerId: HOLDER_ID } = HOLDER;

describe("a room over a server's one log (plan/api-redesign.md, 15.1)", () => {
  test("an event is stored once, by the server's engine, and reaches the other devices of the room", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await join(room, 41, "acct_author");
    const reader = await join(room, 42, "acct_reader");
    await write(author, "a1", "acme one");
    expect(await until(() => relayNoteBody(reader, "a1") === "acme one")).toBe(true);
    // one row in the event table, and the row it wrote in the server's own state
    expect(await server.stored()).toBe(1);
    expect(server.engine["~rows"]?.held()).toBe(0);
    // the server's own seat was sent no event and sent none: nothing was offered a second time
    expect(Number(server.engine.coverage().synced.get(author.identity.peerId))).toBe(1);
    room.close();
  });

  test("the acknowledgement is not sent before the server's engine has stored the event", async () => {
    const server = await openServer();
    const log = server.rooms.open(String(ACME));
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    // the room's own log, with its append held back at the door of the server's engine
    const room = await gatedRoom({
      name: String(ACME),
      store: {
        ...log,
        append: async (entry) => {
          await held;
          return log.append(entry);
        },
      },
    });
    const author = peer(43, "acct_author");
    const wire = await write(author, "a1", "acme one");
    const probe = await secureProbe(dialTo(room).dial, author.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(author.identity, "acct_author")));
    await tick(30);
    server.grants.register(createRelayGrant(author.identity, "acct_author")).unwrap();
    probe.send(eventFrame(wire));
    await tick(60);
    expect(probe.ofKind("ack")).toHaveLength(0);
    expect(await server.stored()).toBe(0);
    release();
    expect(await until(() => probe.ofKind("ack").length === 1)).toBe(true);
    expect(await server.stored()).toBe(1);
    room.close();
  });

  test("an event the server refuses is not acknowledged, not stored and not sent on; once it is taken it is all three", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const reader = await join(room, 44, "acct_reader");
    const author = peer(45, "acct_author");
    const refused = await write(author, "g1", "globex one", GLOBEX);
    const probe = await secureProbe(dialTo(room).dial, author.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(author.identity, "acct_author")));
    await tick(30);
    server.refusing.add(GLOBEX);
    probe.send(eventFrame(refused));
    await tick(80);
    expect(probe.ofKind("ack")).toHaveLength(0);
    expect(await server.stored()).toBe(0);
    expect(relayNoteBody(reader, "g1")).toBeUndefined();
    // it waits in the server's database, and its author is told what for, under the server's key
    expect(server.rooms.kept.counts().get(String(GLOBEX))?.events).toBe(1);
    const said = () => probe.ofKind("answer").map((frame) => verifyAnswer(frame.wire).unwrap());
    expect(said().map((a) => [a.verdict, a.tag, a.signer])).toEqual([
      ["waiting", "access", HOLDER_ID],
    ]);
    // what it waited for arrives: judged again, stored, sent on, and answered
    server.refusing.delete(GLOBEX);
    await server.rooms.retry({ author: author.identity.peerId });
    expect(await until(() => relayNoteBody(reader, "g1") === "globex one")).toBe(true);
    expect(await server.stored()).toBe(1);
    expect(await until(() => probe.ofKind("ack").length === 1)).toBe(true);
    expect(said().at(-1)?.verdict).toBe("accepted");
    expect(server.rooms.kept.counts().size).toBe(0);
    room.close();
  });

  test("a write stuck in one organization does not hold the author's run back in another", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await join(room, 46, "acct_author");
    server.refusing.add(GLOBEX);
    await write(author, "a1", "acme one", ACME);
    await write(author, "g1", "globex stuck", GLOBEX);
    await write(author, "a2", "acme two", ACME);
    await tick(60);
    expect(await server.stored()).toBe(2);
    const log = server.rooms.open(String(ACME));
    // for a reader of acme alone the run goes through the stuck write; for one of both it stops below it
    expect(Number(log.shared?.run(author.identity.peerId))).toBe(3);
    expect(Number(log.shared?.run(author.identity.peerId, [GLOBEX]))).toBe(1);
    log.release();

    // a device of acme alone, joining after: it is sent acme's events and told the run, and folds both
    const reader = await join(room, 47, "acct_reader", [ACME]);
    expect(await until(() => relayNoteBody(reader, "a2") === "acme two")).toBe(true);
    expect(relayNoteBody(reader, "a1")).toBe("acme one");
    expect(Number(reader.engine.coverage().synced.get(author.identity.peerId))).toBe(3);
    // and live: the next acme write after another stuck one still folds
    await write(author, "g2", "globex stuck too", GLOBEX);
    await write(author, "a3", "acme three", ACME);
    expect(await until(() => relayNoteBody(reader, "a3") === "acme three")).toBe(true);
    expect(relayNoteBody(reader, "g1")).toBeUndefined();
    room.close();
  });
});
