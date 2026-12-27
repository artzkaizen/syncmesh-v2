import { expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import { ACME, GLOBEX, dialTo, peer, relayNoteBody, tick, until, write } from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

const mk = (n: number) =>
  peer(n, `acct_${n}`, 100 + n * 1_000, { partitions: [ACME, GLOBEX], keyHolder: HOLDER.peerId });

test("a waiting write the budget dropped (`later`) is sent again while its author stays connected, and its later writes reach every reader", async () => {
  const server = await openServer({ events: 2, bytes: 1_000_000 });
  const { room } = await server.room(ACME);
  const author = mk(11);
  const reader = mk(12);
  for (const who of [author, reader]) {
    const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await transport.start(who.context);
    await transport.whenReady();
  }
  await tick(30);
  // the author's access has not reached the server yet: its writes wait
  server.refusing.add(ACME);
  for (const n of [1, 2, 3]) await write(author, `w${n}`, `write ${n}`);
  expect(await until(() => author.told.some((a) => a.verdict === "later"))).toBe(true);
  // the access arrives; what waited is judged again and taken
  server.refusing.delete(ACME);
  await server.rooms.retry({ author: author.identity.peerId });
  await write(author, "w4", "write 4");
  const arrived = await until(() => relayNoteBody(reader, "w4") === "write 4", 3_000);
  console.log(
    "answers:",
    author.told.map((a) => `${a.seq}:${a.verdict}`).join(" "),
    "| server stored:",
    await server.stored(),
    "| reader holds w1..w4:",
    [1, 2, 3, 4].map((n) => relayNoteBody(reader, `w${n}`)),
    "| reader's run of the author:",
    Number(reader.engine.coverage().synced.get(author.identity.peerId) ?? 0),
  );
  expect(arrived).toBe(true);
  room.close();
});

/**
 * A write the server could not judge for a reason of its own (plan/api-redesign.md, 15.1 part 4):
 * a rule that walks a table a one-copy server does not hold throws out of the judging. The
 * author is answered `later` and offers the write again with a wait that doubles; its socket is
 * not refused, since a refused socket redials at once and sends the same write for ever.
 */
test("a write the server fails on for a reason of its own is answered `later`, logged, and taken once the server can judge it", async () => {
  const server = await openServer();
  const { room } = await server.room(ACME);
  const author = mk(21);
  const reader = mk(22);
  let dials = 0;
  const dial = dialTo(room).dial;
  const transport = relayTransport({
    dial: () => {
      dials += 1;
      return dial();
    },
    reconnectMs: 10,
  });
  await transport.start(author.context);
  await transport.whenReady();
  const other = relayTransport({ dial, reconnectMs: 10 });
  await other.start(reader.context);
  await other.whenReady();
  await tick(30);
  server.breaking.add("walks a table");
  await write(author, "w1", "walks a table");
  // a write behind it is taken all the same: one write the server fails on stops no other
  await write(author, "w2", "an ordinary write");
  expect(await until(() => author.told.some((a) => a.verdict === "later"))).toBe(true);
  const later = author.told.filter((a) => a.verdict === "later");
  expect(later.map((a) => Number(a.seq))).toContain(1);
  expect(await until(() => author.told.some((a) => a.verdict === "accepted"))).toBe(true);
  // offered again on the same socket, and answered `later` again, with a wait between that grows
  await tick(700);
  const asked = author.told.filter((a) => a.verdict === "later" && Number(a.seq) === 1).length;
  expect(asked).toBeGreaterThanOrEqual(2);
  expect(asked).toBeLessThanOrEqual(4);
  expect(dials).toBe(1);
  expect(await server.stored()).toBe(1);
  // the server can judge it now: the next offer is taken, and readers get both writes
  server.breaking.clear();
  expect(await until(() => relayNoteBody(reader, "w1") === "walks a table", 5_000)).toBe(true);
  expect(relayNoteBody(reader, "w2")).toBe("an ordinary write");
  expect(dials).toBe(1);
  await transport.stop();
  await other.stop();
  room.close();
});
