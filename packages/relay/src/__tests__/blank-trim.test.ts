import { Temporal } from "@syncmesh/temporal";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { signEvent } from "@syncmesh/wire";
import { expect, test } from "bun:test";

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

const HOUR = Temporal.Duration.from({ hours: 1 });
const TRUSTED = { trust: { issuers: [ISSUER.peerId, HOLDER.peerId] } };

test("a sweep keeps the blank of a write younger than the history kept, and its author is told it was refused", async () => {
  const server = await openServer();
  let clock = T0;
  const { room } = await server.room(ACME, {
    ...TRUSTED,
    now: () => clock,
    retention: { keepEventsFor: HOUR },
  });
  const mk = (n: number) =>
    peer(n, `acct_${n}`, 100 + n * 1_000, { partitions: [ACME, GLOBEX], keyHolder: HOLDER.peerId });
  const author = mk(41);
  const reader = mk(42);
  const start = async (who: ReturnType<typeof mk>) => {
    const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await transport.start(who.context);
    await transport.whenReady();
    await tick(20);
    return transport;
  };
  const authorLink = await start(author);
  await start(reader);
  await write(author, "a1", "kept");
  expect(await until(() => relayNoteBody(reader, "a1") === "kept")).toBe(true);
  clock = T0.add({ minutes: 10 });
  await room.sweep();

  // the author loses its connection, edits the row, and a neighbour carries the edit in
  await authorLink.stop();
  server.forbidden.add("forbidden");
  const refused = signEvent(await editNote(author, "a1", "forbidden"), author.identity).wire;
  const carrier = mk(43);
  const probe = await secureProbe(dialTo(room).dial, carrier.identity);
  probe.join();
  probe.send(grantFrame(createRelayGrant(carrier.identity, "acct_43")));
  await tick(30);
  clock = T0.add({ minutes: 50 });
  probe.send(eventFrame(refused));
  expect(await until(() => probe.ofKind("answer").length === 1)).toBe(true);
  const count = async (table: string) =>
    Number((await server.stores.driver.all(`SELECT COUNT(*) FROM syncmesh.${table}`))[0]?.[0]);
  expect(await count("blanks")).toBe(1);
  expect(relayNoteBody(reader, "a1")).toBe("kept");

  // twenty minutes later a sweep trims the first write, an hour old; the refused one is 20 minutes old
  clock = T0.add({ minutes: 70 });
  await room.sweep();
  console.log(
    "after the sweep: events kept:",
    await count("events"),
    "blank records kept:",
    await count("blanks"),
    "floor:",
    [...room.floor().values()],
  );
  // the author comes back and offers the write nobody answered to it
  await start(author);
  expect(
    await until(
      () => author.told.length > 1 || author.told.some((a) => a.seq <= 2 && a.through >= 2),
      1_500,
    ),
  ).toBe(true);
  await tick(200);
  const said = author.told
    .filter((a) => a.seq <= 2 && a.through >= 2)
    .map((a) => `${a.verdict}:${a.tag ?? ""}`);
  console.log(
    "the author is told of its refused write:",
    said,
    "and shows:",
    relayNoteBody(author, "a1"),
    "while a reader shows:",
    relayNoteBody(reader, "a1"),
  );
  expect(await count("blanks")).toBe(1);
  expect(said).toEqual(["refused:NotAllowed"]);
  expect(relayNoteBody(author, "a1")).toBe("kept");
  room.close();
});
