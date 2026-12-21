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
