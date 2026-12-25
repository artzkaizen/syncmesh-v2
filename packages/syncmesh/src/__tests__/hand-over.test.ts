import { encodeEventCore } from "@syncmesh/wire";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { notes, organization, procedures, schema, until } from "./fixtures.js";

/**
 * What an app's edit says it rests on (D53), as a device meets a server: the author's own writes
 * the server has not counted yet, and nothing once it has.
 */
const editing = {
  notes: {
    ...procedures.notes,
    edit: schema.mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string() }))
      .handler(async ({ db, input }) => {
        await db.update(notes).set({ body: input.body }).where(eq(notes.id, input.id));
      }),
    give: schema.mutation
      .partition(organization)
      .input(z.object({ id: z.string(), to: z.string() }))
      .handler(async ({ db, input }) => {
        await db.update(notes).set({ authorId: input.to }).where(eq(notes.id, input.id));
      }),
  },
};
const about = { organizationId: "acme" };
const member = organization.membership("acme", "member");
const quiet = () => undefined;

test("an edit names its author's writes the server has not counted, and nothing once it has", async () => {
  const server = await createTestServer({ schema, procedures: editing, log: quiet });
  let reachable = true;
  const his = openTestDevice(
    server,
    { user: { id: "bob", name: "Bob" }, membership: member },
    { reachable: () => reachable },
  );
  const mesh = await his["~mesh"].opened;
  await his.auth.refresh();
  await mesh.settled();
  reachable = false;
  /** Bob's newest event as his log holds it. */
  const newest = async () => {
    const own = (await mesh.engine.eventsSince(new Map())).unwrap();
    const last = own.filter(({ event }) => event.peerId === mesh.engine.peerId).at(-1)?.event;
    if (last === undefined) throw new Error("Bob wrote nothing");
    return last;
  };
  (await his.api.notes.add({ ...about, id: "n1", body: "first" })).unwrap();
  (await his.api.notes.edit({ ...about, id: "n1", body: "second" })).unwrap();
  const offline = await newest();
  expect(offline.basis?.map(({ seqNum }) => Number(seqNum))).toEqual([Number(offline.seqNum) - 1]);
  const { basis: _, ...bare } = offline;
  const added = encodeEventCore(offline).byteLength - encodeEventCore(bare).byteLength;
  expect(added).toBeLessThanOrEqual(5);

  reachable = true;
  const heard = () => mesh.engine.acks().get(server.$mesh.engine.peerId)?.get(mesh.engine.peerId);
  expect(await until(() => (heard() ?? 0) >= offline.seqNum)).toBe(true);
  const online = (await his.api.notes.edit({ ...about, id: "n1", body: "third" })).unwrap();
  expect((await online.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
  expect((await newest()).basis).toBeUndefined();
  await his.close();
  await server.close();
});

test("a note given away on one device is edited on the other, and the server takes both", async () => {
  const server = await createTestServer({ schema, procedures: editing, log: quiet });
  const hers = await createTestDevice(server, {
    user: { id: "ada", name: "Ada" },
    membership: member,
  });
  const his = await createTestDevice(server, {
    user: { id: "bob", name: "Bob" },
    membership: member,
  });
  (await hers.api.notes.add({ ...about, id: "n1", body: "Ada's" })).unwrap();
  (await hers.api.notes.give({ ...about, id: "n1", to: "bob" })).unwrap();
  const row = async (device: typeof hers) => (await device.api.notes.list(about)).unwrap().data[0];
  expect(await until(async () => (await row(his))?.authorId === "bob")).toBe(true);
  const edited = (await his.api.notes.edit({ ...about, id: "n1", body: "Bob's" })).unwrap();
  expect((await edited.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
  expect(await until(async () => (await row(hers))?.body === "Bob's")).toBe(true);
  await hers.close();
  await his.close();
  await server.close();
});
