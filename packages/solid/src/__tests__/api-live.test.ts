import { sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { rowSyncState } from "@syncmesh/drizzle";
import { parsePeerId, type SeqNum } from "@syncmesh/kernel";
import { mutation, query } from "@syncmesh/procedures";
import { meshApi } from "@syncmesh/procedures/internal";
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { asc } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createComputed } from "solid-js";
import { z } from "zod";

import { createCan } from "../can.js";
import { createLiveQuery } from "../live-query.js";
import { mount } from "./mount.js";

const book = sqliteTable("book", { id: text().primaryKey(), title: text().notNull() });

const org = partition("org", { roles: ladder("owner", "member") });
const schema = syncSchema({
  tables: {
    book: {
      columns: { id: t.text().primaryKey(), title: t.text() },
      partition: org,
      allow: ({ role }) => ({ $default: role("member") }),
    },
  },
});

const books = {
  list: query
    .input(z.object({ orgId: z.string() }))
    .handler(({ db }) => db.select().from(book).orderBy(asc(book.id))),
  reach: query
    .input(z.object({ orgId: z.string() }))
    .handler(({ db, self }) =>
      db.select({ id: book.id, sync: rowSyncState(self, book) }).from(book),
    ),

  create: mutation
    .input(z.object({ orgId: z.string(), id: z.string(), title: z.string().min(1) }))
    .handler(async ({ input, db }) => {
      await db.insert(book).values({ id: input.id, title: input.title });
      return { id: input.id };
    }),
};

const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 3 + i)).unwrap();
const device = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const ORG = "acme";
const ACME = `org:${ORG}`;

const open = async () => {
  const mesh = (
    await createMesh({
      schema,
      identity: device,
      now: () => T0,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      trust: { issuer: issuer.peerId },
    })
  ).unwrap();
  mesh.grants
    .register(
      issueGrant(issuer, {
        account: "acct_me",
        device: device.peerId,
        role: "member",
        // SAFETY: a test fixture instance in the documented kind:id form
        partitions: [ACME] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  return { mesh, api: meshApi({ ...mesh, self: device.peerId }, { books }) };
};

describe("createLiveQuery over api.*", () => {
  test("a screen names the call and nothing else; a write updates it", async () => {
    const { mesh, api } = await open();
    const runs: string[] = [];
    const { settle } = await mount(() => {
      const books = createLiveQuery(() => api.books.list({ orgId: ORG }));
      createComputed(() =>
        runs.push(
          books.error !== undefined
            ? `err:${books.error.message}`
            : `${books.isPending ? "…" : books.data.map((b) => b.title).join(",")}|${books.answered}`,
        ),
      );
    });
    await settle();
    // no transports: every source has answered, and the list is empty because it is empty
    expect(runs.at(-1)).toBe("|settled");

    (await api.books.create({ orgId: ORG, id: "b1", title: "Dune" }).committed).unwrap();
    await settle();
    expect(runs.at(-1)).toBe("Dune|settled");

    (await api.books.create({ orgId: ORG, id: "b2", title: "Ubik" }).committed).unwrap();
    await settle();
    expect(runs.at(-1)).toBe("Dune,Ubik|settled");
    await mesh.stop();
  });

  test("a rehearsal gates a button without the screen naming a mesh or an instance", async () => {
    const { mesh, api } = await open();
    const { value: allowed, settle } = await mount(() =>
      createCan(() => api.books.create.can({ orgId: ORG, id: "b0", title: "Gate" })),
    );
    await settle();
    expect(allowed()).toBe(true);
    // rehearsed and rolled back: the row the verdict was about was never written
    expect(await api.books.list({ orgId: ORG })["~mesh"].run()).toEqual([]);
    await mesh.stop();
  });

  test("a row's reach arrives with the row, and moves when the acknowledgement lands", async () => {
    const { mesh, api } = await open();
    (await api.books.create({ orgId: ORG, id: "b1", title: "Dune" }).committed).unwrap();
    const { value: reach, settle } = await mount(() =>
      createLiveQuery(() => api.books.reach({ orgId: ORG })),
    );
    await settle();
    expect(reach.data[0]?.sync).toBe("local");

    const peer = parsePeerId("a".repeat(64)).unwrap();
    // SAFETY: the sequence this device has reached; zero is the floor before any write
    const none = 0 as SeqNum;
    const mine = mesh.engine.coverage().synced.get(device.peerId) ?? none;
    mesh.engine.acknowledge(peer, new Map([[device.peerId, mine]]), T0);
    await settle();
    expect(reach.data[0]?.sync).toBe("delivered");
    await mesh.stop();
  });

  test("input the schema refuses never reaches the table", async () => {
    const { mesh, api } = await open();
    const refused = await api.books.create({ orgId: ORG, id: "b3", title: "" }).committed;
    expect(refused.isErr()).toBe(true);
    expect(await api.books.list({ orgId: ORG })["~mesh"].run()).toEqual([]);
    await mesh.stop();
  });
});
