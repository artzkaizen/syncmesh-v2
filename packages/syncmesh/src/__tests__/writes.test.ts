import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { notes, organization, procedures, schema, until } from "./fixtures.js";

const ada = { id: "ada", name: "Ada" };
// taking back an insert deletes the row, and the schema lets an admin delete
const member = organization.membership("acme", "admin");
const about = { organizationId: "acme" };

describe("client.writes", () => {
  test("undo takes a write back on this device, and everywhere it had reached", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, { user: ada, membership: member });
    const laptop = await createTestDevice(server, { user: ada, membership: member });
    const kept = (await phone.api.notes.add({ ...about, id: "n1", body: "kept" })).unwrap();
    const mistake = (await phone.api.notes.add({ ...about, id: "n2", body: "a slip" })).unwrap();
    await server.settled();
    const ids = async (device: typeof phone) =>
      (await device.api.notes.list(about)).unwrap().data.map((note) => note.id);
    expect(await until(async () => (await ids(laptop)).length === 2)).toBe(true);

    const undone = await phone.writes.undo(mistake);
    expect(undone.isErr() ? undone.error : "undone").toBe("undone");
    expect(await ids(phone)).toEqual(["n1"]);
    await server.settled();
    expect(await until(async () => (await ids(laptop)).join() === "n1")).toBe(true);
    // an entry of the ledger is taken back the same way
    const entry = (await phone.writes.get(kept.id)).unwrap();
    expect(entry?.procedure).toBe("notes.add");
    expect((await phone.writes.undo(entry ?? kept)).isOk()).toBe(true);
    expect(await ids(phone)).toEqual([]);
    // and what the ledger does not hold is a value, not a throw
    const unknown = await phone.writes.undo({ id: "no-such-write" });
    expect(unknown.isErr() && unknown.error._tag).toBe("NothingWritten");
    await phone.close();
    await laptop.close();
    await server.close();
  });

  test("an undo is a write like any other: the schema's rules decide whether it is made", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, {
      user: ada,
      membership: organization.membership("acme", "member"),
    });
    const written = (await phone.api.notes.add({ ...about, id: "n1", body: "hers" })).unwrap();
    // a member may not delete, so may not take an insert back either
    const undone = await phone.writes.undo(written);
    expect(undone.isErr() && undone.error._tag).toBe("NotAllowed");
    expect((await phone.api.notes.list(about)).unwrap().data).toMatchObject([{ id: "n1" }]);
    await phone.close();
    await server.close();
  });

  test("an answer that arrives while a rehearsal is open is kept when the rehearsal rolls back", async () => {
    let entered = (): void => undefined;
    let release = (): void => undefined;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = {
      notes: {
        ...procedures.notes,
        // what `useCan` rehearses as a new note is drawn, on a device slow to answer it
        remove: schema.mutation
          .partition(organization)
          .input(z.object({ id: z.string() }))
          .handler(async ({ db, input }) => {
            await db.delete(notes).where(eq(notes.id, input.id));
            entered();
            await gate;
          }),
      },
    };
    const server = await createTestServer({ schema, procedures: slow });
    const phone = await createTestDevice(server, { user: ada, membership: member });
    const written = (await phone.api.notes.add({ ...about, id: "n1", body: "hers" })).unwrap();
    const asked = Promise.resolve(phone.api.notes.remove.can({ ...about, id: "n1" }));
    await inside;
    const stored = async () => (await server.api.notes.list(about)).unwrap().data.length === 1;
    expect(await until(stored)).toBe(true);
    // the server's answer is on its way here, and lands while the rehearsal's transaction is open
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect((await asked).isOk()).toBe(true);
    expect((await written.accepted({ within: { seconds: 2 } })).isOk()).toBe(true);
    await phone.close();
    await server.close();
  });
});
