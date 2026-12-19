import { mutation, query } from "@syncmesh/procedures";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { connectClient } from "../connect-client.js";
import { linkOver } from "../link.js";
import { ORG, book, meshOrigin, schema, settled } from "./origin-mesh.js";

const books = {
  list: query.input(z.object({ orgId: z.string() })).handler(({ db }) => db.select().from(book)),
  create: mutation
    .input(z.object({ orgId: z.string(), id: z.string(), title: z.string().min(1) }))
    .handler(async ({ input, db }) => {
      await db.insert(book).values({ id: input.id, title: input.title });
      return { id: input.id };
    }),
};

/** A tab's client in the shape `createClient` hands a device, over a port to the origin's copy. */
const tab = (origin: Awaited<ReturnType<typeof meshOrigin>>) => {
  const channel = new MessageChannel();
  origin.host.accept(channel.port2);
  return connectClient({
    link: linkOver(channel.port1, "follower"),
    schema,
    procedures: { books },
  });
};

describe("a tab's client, in the shape a device's has", () => {
  test("a write resolves to the write, with the rows the origin's copy wrote", async () => {
    const origin = await meshOrigin();
    const client = tab(origin);
    const other = tab(origin);
    // usable at once: nothing is awaited between making the client and calling it
    const write = (await client.api.books.create({ orgId: ORG, id: "b1", title: "Dune" })).unwrap();
    expect(write.data).toEqual({ id: "b1" });
    expect(write.changes).toEqual([
      { table: "book", kind: "insert", key: "b1", row: { id: "b1", title: "Dune" } },
    ]);
    expect(write.status()).toEqual({ server: "not-reached", heldBy: [], refusedBy: [] });
    await settled();
    // one ledger for the origin: the other tab reads the same write by its id
    expect((await other.writes.get(write.id)).unwrap()).toMatchObject({
      id: write.id,
      procedure: "books.create",
    });
    expect((await other.writes.unsent()).unwrap().map((each) => each.id)).toEqual([write.id]);
    const read = (await other.api.books.list({ orgId: ORG })).unwrap();
    expect(read.data).toEqual([{ id: "b1", title: "Dune" }]);
    await client.close();
    await other.close();
    await origin.stop();
  });

  test("a rehearsal is awaited for its answer, and the status is read without a provider", async () => {
    const origin = await meshOrigin();
    const client = tab(origin);
    expect(client.status.get().state).toBe("opening");
    const heard: string[] = [];
    const off = client.status.subscribe(() => heard.push(client.status.get().state));
    expect(
      (await client.api.books.create.can({ orgId: ORG, id: "r1", title: "Asked" })).isOk(),
    ).toBe(true);
    const refused = await client.api.books.create.can({ orgId: ORG, id: "r1", title: "" });
    expect(refused.isErr() && refused.error._tag).toBe("InputInvalid");
    expect((await client.api.books.list({ orgId: ORG })).unwrap().data).toEqual([]);
    expect(heard.at(-1)).toBe("offline");
    expect(client.devices.get()).toEqual([]);
    off();
    await client.close();
    await origin.stop();
  });
});
