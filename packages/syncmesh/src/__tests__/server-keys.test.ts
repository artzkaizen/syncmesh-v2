import type { ColumnName, Procedure, RowKey, SyncEvent, TableName } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { SqlDriver, SqlRow } from "@syncmesh/storage";

import { createHlc, eventId, parsePartitionKey, parseSeqNum } from "@syncmesh/kernel";
import {
  declareRestored,
  detachDatabase,
  makeSecret,
  readSecret,
  replaceSecret,
} from "@syncmesh/procedures/internal";
import { sqliteDriver } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant, sha256, signEvent } from "@syncmesh/wire";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { signer, type Signer } from "syncmesh/server";
import { createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { T0, createTime, hours, until } from "./fixtures.js";

/** A server whose key is replaced, and what its devices do about it (plan/api-redesign.md, 15.2 and 15.3). */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const { query, mutation } = schema;
const procedures = {
  list: query
    .partition(organization)
    .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
  add: mutation
    .partition(organization)
    .input(z.object({ id: z.string() }))
    .handler(async ({ db, input }) => {
      await db.insert(notes).values({ id: input.id, body: input.id });
    }),
};
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});
const acme = { organizationId: "acme" };
const now = T0;
const overlap = Temporal.Duration.from({ hours: 24 * 7 });
/** Whatever can list the notes: a device, or the server itself. */
interface Reader {
  readonly api: {
    readonly list: (
      about: typeof acme,
    ) => PromiseLike<Result<{ readonly data: readonly { readonly id: string }[] }, Error>>;
  };
}
const read = async (from: Reader) =>
  (await from.api.list(acme)).unwrap().data.map((note) => note.id);

/** Somebody in the organization, as a host that signed them in names them. */
const person = (account: string) => ({
  account,
  claims: {},
  partitions: ["organization:acme"],
  roles: { "organization:acme": "member" },
});

const world = async (secret: string | Signer, driver?: SqlDriver) => {
  const time = createTime();
  const options = { schema, procedures, now: time.now, log: () => undefined };
  const server = await createTestServer(options, {
    secret,
    ...(driver !== undefined && { driver }),
  });
  closing.push(() => server.close());
  const device = async (name: string, reachable = () => true) => {
    const client = openTestDevice(
      server,
      { user: { id: name }, membership: organization.membership("acme", "member") },
      { reachable, schedule: time.schedule },
    );
    closing.push(() => client.close());
    expect(await until(() => client.auth.user?.id === name)).toBe(true);
    return client;
  };
  return { time, server, device };
};
/** A database in memory as it is now, for a server that is started over it later. */
const copy = (from: Database): Database => Database.deserialize(from.serialize(), { strict: true });
/** A server's one database, with its log beside its tables, as `file.db` is. */
const driver = (database: Database) => ({
  ...sqliteDriver({
    exec: (statement) => database.run(statement),
    run: (statement, params) => void database.run(statement, [...params]),
    // SAFETY: SQLite hands back text, numbers, blobs and NULL, which is what a row is
    all: (statement, params) => database.query(statement).values(...params) as readonly SqlRow[],
    close: () => undefined,
  }),
  log: "inline" as const,
});
const holds = (from: Reader, wanted: string) =>
  until(async () => (await read(from)).join() === wanted);

describe("a server whose key is in a key service", () => {
  const service = () => {
    const key = createIdentity(sha256(new TextEncoder().encode("in the service"))).unwrap();
    const asked: Uint8Array[] = [];
    const sign = (bytes: Uint8Array): Promise<Uint8Array> => {
      asked.push(bytes);
      return Promise.resolve(key.sign(bytes));
    };
    return { asked, secret: signer({ publicKey: key.peerId, sign }) };
  };

  test("asks it at each start and not while it runs, and is the same server afterwards", async () => {
    const { asked, secret } = service();
    const { server, device } = await world(secret);
    const ada = await device("ada");
    (await ada.api.add({ ...acme, id: "a1" })).unwrap();
    await server.settled();
    expect(asked).toHaveLength(3);
    await server["~testing"].restart();
    expect(asked).toHaveLength(4);
    (await ada.api.add({ ...acme, id: "a2" })).unwrap();
    expect(await holds(server, "a1,a2")).toBe(true);
    // the same keys: a device has nothing to follow, and nothing to ask anybody about
    expect(ada.status.get().state).not.toBe("keys-changed");
  });

  test("refuses one that would answer another key after a restart", async () => {
    const { secret } = service();
    let turn = 0;
    const other = createIdentity(sha256(new TextEncoder().encode("another"))).unwrap();
    const odd = signer({
      publicKey: secret.publicKey,
      sign: (bytes) => ((turn += 1) > 1 ? other.sign(bytes) : secret.sign(bytes)),
    });
    await expect(world(odd)).rejects.toThrow("no signature of those bytes");
    expect(() => signer({ publicKey: "not a key", sign: secret.sign })).toThrow("32 bytes");
  });
});

describe("replacing a server's signing key", () => {
  test("a device follows a replacement the recovery key signed, and keeps what it had", async () => {
    const { secret, words } = makeSecret();
    const { server, device } = await world(secret);
    let online = true;
    const ada = await device("ada");
    const bob = await device("bob", () => online);
    (await ada.api.add({ ...acme, id: "a1" })).unwrap();
    expect(await holds(bob, "a1")).toBe(true);
    await server.settled();
    online = false;
    for (const transport of (await bob["~mesh"].opened).transports.list()) transport.wake?.();
    (await bob.api.add({ ...acme, id: "b1" })).unwrap();

    const next = replaceSecret(secret, words, { now, overlap }).unwrap();
    await server["~testing"].restart({ secret: next });
    expect(await until(async () => (await ada.api.add({ ...acme, id: "a2" })).isOk())).toBe(true);
    expect(await holds(server, "a1,a2")).toBe(true);
    // one that was away follows when it is back, and what it wrote meanwhile is taken
    online = true;
    expect(await holds(server, "a1,a2,b1")).toBe(true);
    expect(await holds(ada, "a1,a2,b1")).toBe(true);
    expect(await holds(bob, "a1,a2,b1")).toBe(true);
    expect(ada.status.get().state).not.toBe("keys-changed");
    // a device that never knew the old key joins, and reads what was written under it
    const cy = await device("cy");
    expect(await holds(cy, "a1,a2,b1")).toBe(true);
  }, 30_000);

  test("after a theft what the server never signed is not believed, and what it did still is", async () => {
    const { secret, words } = makeSecret();
    const { server, device } = await world(secret);
    const ada = await device("ada");
    (await ada.api.add({ ...acme, id: "a1" })).unwrap();
    // whoever has the key signs a device of their own in, and writes
    const thief = createIdentity(sha256(new Uint8Array([7]))).unwrap();
    const { mesh } = server;
    const partition = parsePartitionKey("organization:acme").unwrap();
    const access = issueGrant(readSecret(secret)?.signing ?? expect.unreachable(), {
      account: "mallory",
      device: thief.peerId,
      partitions: [partition],
      roles: { [partition]: "admin" },
      now: T0,
      validFor: hours(48),
    });
    mesh.grants.register(access).unwrap();
    const seqNum = parseSeqNum(1).unwrap();
    /* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- names as the schema and a procedure's label spell them */
    const event = {
      v: 1,
      id: eventId(thief.peerId, seqNum),
      peerId: thief.peerId,
      seqNum,
      hlc: createHlc(T0.epochMilliseconds, 0),
      procedure: "add" as Procedure,
      partition,
      changes: [
        {
          kind: "insert",
          table: "notes" as TableName,
          key: "m1" as RowKey,
          row: new Map([
            ["id" as ColumnName, "m1"],
            ["body" as ColumnName, "m1"],
          ]),
        },
      ],
    } satisfies SyncEvent;
    /* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
    const { core, sig } = signEvent(event, thief);
    expect((await mesh.engine.receiveJudged([{ event, core, sig }])).unwrap().stored).toHaveLength(
      1,
    );
    expect(await holds(server, "a1,m1")).toBe(true);
    const next = replaceSecret(secret, words, { now, overlap, stolen: true, since: now }).unwrap();
    await server["~testing"].restart({ secret: next });
    expect(await until(async () => (await ada.api.add({ ...acme, id: "a2" })).isOk())).toBe(true);
    expect(await holds(server, "a1,a2")).toBe(true);
    const cy = await device("cy");
    expect(await holds(cy, "a1,a2")).toBe(true);
  }, 30_000);

  test("a key nobody vouches for is taken only once the app says so", async () => {
    const { server, device } = await world(makeSecret().secret);
    const ada = await device("ada");
    (await ada.api.add({ ...acme, id: "a1" })).unwrap();
    expect(await holds(server, "a1")).toBe(true);
    await server["~testing"].restart({ secret: makeSecret().secret });
    expect(
      await until(async () => {
        await ada.auth.refresh();
        return ada.status.get().state === "keys-changed";
      }),
    ).toBe(true);
    (await ada.api.add({ ...acme, id: "a2" })).unwrap();
    expect(await read(server)).toEqual(["a1"]);
    await ada.auth.acceptKeys();
    expect(await holds(server, "a1,a2")).toBe(true);
    expect(ada.status.get().state).not.toBe("keys-changed");
  }, 30_000);

  test("the words of another secret replace nothing", () => {
    const { secret } = makeSecret();
    const refused = replaceSecret(secret, makeSecret().words, { now, overlap });
    expect(refused.isErr() && refused.error._tag).toBe("SecretRefused");
  });
});

describe("a server whose database went back to a backup", () => {
  test("takes back from devices what it lost, and speaks once they are back", async () => {
    const database = new Database(":memory:", { strict: true });
    const { secret } = makeSecret();
    const { server, device, time } = await world(secret, driver(database));
    let online = true;
    const ada = await device("ada");
    const bob = await device("bob", () => online);
    (await ada.api.add({ ...acme, id: "a1" })).unwrap();
    expect(await holds(bob, "a1")).toBe(true);
    await server.settled();
    const backup = copy(database);
    time.advance(Temporal.Duration.from({ minutes: 5 }));
    const lost = (await ada.api.add({ ...acme, id: "a2" })).unwrap();
    (await lost.accepted({ within: { seconds: 5 } })).unwrap();
    (await server.api.add({ ...acme, id: "s1" })).unwrap();
    expect(await holds(bob, "a1,a2,s1")).toBe(true);
    online = false;
    for (const transport of (await bob["~mesh"].opened).transports.list()) transport.wake?.();

    const before = driver(backup);
    await declareRestored(before, T0);
    await server["~testing"].restart({ driver: before });
    // what a device wrote, and what the server itself wrote and lost, come back from ada
    expect(await holds(server, "a1,a2,s1")).toBe(true);
    expect(await until(() => lost.status().server === "accepted")).toBe(true);
    // bob is not back: a caller without the client is asked to come again
    const asked = await server.call("list", acme, { caller: person("ada") });
    expect(asked).toMatchObject({ outcome: "refused", error: { _tag: "Recovering" } });
    (await server.recovery.release("acme")).unwrap();
    const again = await server.call("list", acme, { caller: person("ada") });
    expect(again.outcome).toBe("answered");
    // what it writes from now on is under another key, and reaches the device that was away
    (await server.api.add({ ...acme, id: "s2" })).unwrap();
    online = true;
    expect(await holds(bob, "a1,a2,s1,s2")).toBe(true);
    expect(await holds(ada, "a1,a2,s1,s2")).toBe(true);
  }, 30_000);
});

describe("what a restore leaves to settle", () => {
  test("somebody removed after the backup stays out until an operator says otherwise", async () => {
    const database = new Database(":memory:", { strict: true });
    const { server, device, time } = await world(makeSecret().secret, driver(database));
    const ada = await device("ada");
    const bob = await device("bob");
    (await ada.api.add({ ...acme, id: "a1" })).unwrap();
    expect(await holds(bob, "a1")).toBe(true);
    await server.settled();
    const backup = copy(database);
    time.advance(Temporal.Duration.from({ minutes: 5 }));
    // removed in the app's tables, which the backup has as they were
    const { members } = server["~testing"];
    const bobs = [...members].find(([, member]) => member.user.id === "bob");
    if (bobs === undefined) return;
    members.delete(bobs[0]);
    await server.access.refresh("bob");
    expect(await until(async () => (await bob.api.add.can({ ...acme, id: "b1" })).isErr())).toBe(
      true,
    );
    members.set(...bobs);

    const before = driver(backup);
    await declareRestored(before, T0);
    time.advance(Temporal.Duration.from({ minutes: 5 }));
    await server["~testing"].restart({ driver: before });
    expect(await until(() => (server.status.get().unsettled?.length ?? 0) === 1)).toBe(true);
    expect(server.status.get().unsettled).toMatchObject([
      { what: "removed", organization: "acme", user: "bob" },
    ]);
    (await server.recovery.release("acme")).unwrap();
    await bob.auth.refresh();
    expect((await bob.api.add.can({ ...acme, id: "b2" })).isErr()).toBe(true);

    expect((await server.recovery.resolve("acme", { user: "bob", as: "member" })).unwrap()).toBe(1);
    expect(server.status.get().unsettled ?? []).toEqual([]);
    await bob.auth.refresh();
    expect(await until(async () => (await bob.api.add({ ...acme, id: "b3" })).isOk())).toBe(true);
    expect((await server.recovery.resolve("acme", { user: "bob", as: "removed" })).unwrap()).toBe(
      0,
    );
  }, 30_000);
});

describe("an erasure made since the backup", () => {
  test("is made again from the file store, before anybody is served", async () => {
    const objects = new Map<string, Uint8Array>();
    const fileStore = {
      upload: async (key: string, body: ReadableStream<Uint8Array>) => {
        objects.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
      },
      download: (key: string) => {
        const held = objects.get(key);
        return held === undefined
          ? Promise.reject(new Error(`NotFound: ${key}`))
          : Promise.resolve({ stream: () => new Blob([Uint8Array.from(held)]).stream() });
      },
      delete: (key: string) => Promise.resolve(void objects.delete(key)),
    };
    const database = new Database(":memory:", { strict: true });
    const server = await createTestServer(
      { schema, procedures, log: () => undefined },
      { secret: makeSecret().secret, driver: driver(database), fileStore },
    );
    closing.push(() => server.close());
    for (const id of ["a1", "a2", "a3"]) (await server.api.add({ ...acme, id })).unwrap();
    const backup = copy(database);
    const row = (id: string) => ({ rows: { table: notes, where: eq(notes.id, id) } });
    (await server.erase(row("a1"), { after: { seconds: 0 } })).unwrap();
    const undone = (await server.erase(row("a2"))).unwrap();
    (await server.erasures.rescind(undone.id)).unwrap();
    // the store says which rows, and nothing of what they held
    expect([...objects.values()].map((each) => new TextDecoder().decode(each)).join()).toContain(
      "a1",
    );

    const before = driver(backup);
    await declareRestored(before, Temporal.Now.instant());
    await server["~testing"].restart({ driver: before });
    expect(await read(server)).toEqual(["a2", "a3"]);
    expect((await server.erasures.list()).unwrap()).toMatchObject([{ state: "done", rows: 1 }]);
  }, 30_000);
});

describe("a copy of a server's database, detached", () => {
  test("is no server to the devices it was copied with, and keeps what was restricted", async () => {
    const { secret } = makeSecret();
    const { server, device } = await world(secret);
    const ada = await device("ada");
    for (const id of ["a1", "a2", "a3"]) (await ada.api.add({ ...acme, id })).unwrap();
    await server.settled();
    const row = (id: string) => ({ rows: { table: notes, where: eq(notes.id, id) } });
    const held = (await server.restrict(row("a1"), { reason: "in dispute" })).unwrap();
    (await server.erase(row("a2"))).unwrap();
    // the server stops, and what is copied is the database as it left it
    await server["~testing"].restart({
      before: async (driver) => {
        const made = await detachDatabase(driver);
        expect(made.restrictions).toBe(1);
        return made.secret;
      },
    });
    // an erasure that had days left is final, and a restriction still holds
    expect(await read(server)).toEqual(["a3"]);
    expect((await server.erasures.list()).unwrap()).toEqual([]);
    (await server.restrictions.lift(held.id)).unwrap();
    expect(await read(server)).toEqual(["a1", "a3"]);
    // and a device of the first server takes nothing from this one
    await ada.auth.refresh();
    expect(ada.status.get().state).toBe("keys-changed");
  });
});
