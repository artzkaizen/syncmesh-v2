import { createIdentity } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  dialTo,
  openRoom,
  peer,
  relayNoteBody,
  secureProbe,
  seed,
  until,
  write,
} from "./fixtures.js";

/** What a page may weigh, and a little for what goes around its events. */
const MOST = 34 * 1024;

test("a long history comes as pages small enough for a slow network, and all of it arrives in order", async () => {
  const room = await openRoom();
  const author = peer(40, "acct_a");
  const body = "x".repeat(900);
  const NOTES = 150;
  for (let note = 1; note <= NOTES; note += 1) await write(author, `n${String(note)}`, body);
  const pushing = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await pushing.start(author.context);
  expect(await until(() => room.offset() === NOTES)).toBe(true);

  const probe = await secureProbe(dialTo(room).dial, createIdentity(seed(7)).unwrap());
  probe.join();
  expect(await until(() => probe.ofKind("page").some(({ more }) => !more))).toBe(true);
  const pages = probe.ofKind("page");
  expect(pages.length).toBeGreaterThan(3);
  expect(pages.filter(({ more }) => !more)).toHaveLength(1);
  expect(pages.at(-1)?.more).toBe(false);
  expect(pages.reduce((sum, { events }) => sum + events.length, 0)).toBe(NOTES);
  for (const { events } of pages)
    expect(events.reduce((sum, wire) => sum + wire.length, 0)).toBeLessThan(MOST);
  probe.close();

  // and a device takes them in as it would one page
  const reader = peer(80, "acct_b");
  const joining = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await joining.start(reader.context);
  expect(await until(() => relayNoteBody(reader, `n${String(NOTES)}`) === body)).toBe(true);
  expect(relayNoteBody(reader, "n1")).toBe(body);
  await Promise.all([pushing.stop(), joining.stop()]);
  room.close();
});
