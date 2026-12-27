import type { FileRef, StoredFile } from "syncmesh";

import { createPlaintextVault } from "@syncmesh/client";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { createFrameTransport, loopbackPair } from "@syncmesh/transport";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { MB, fileRef, partition, ranked, sharedKey, syncSchema } from "syncmesh";
import { createServer } from "syncmesh/server";
import { createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { until } from "./fixtures.js";
import { carrier } from "./http-as.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  photo: text({ mode: "json" }).$type<FileRef>(),
  scan: text({ mode: "json" }).$type<FileRef>(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const member = organization.membership("acme", "member");
const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    notes: {
      table: notes,
      partition: organization,
      files: {
        photo: { maxBytes: 2 * MB, accept: ["image/*"] },
        scan: { review: true, fetch: "on-demand" },
      },
      allow: ({ user }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("member"),
      }),
    },
  },
});
const { query, mutation } = schema;
const procedures = {
  list: query.partition(organization).handler(({ db }) => db.select().from(notes)),
  add: mutation
    .partition(organization)
    .input(z.object({ id: z.string(), photo: fileRef().optional(), scan: fileRef().optional() }))
    .handler(async ({ db, input }) => {
      await db.insert(notes).values({ id: input.id, photo: input.photo, scan: input.scan });
    }),
  remove: mutation
    .partition(organization)
    .input(z.object({ id: z.string() }))
    .handler(async ({ db, input }) => {
      await db.delete(notes).where(eq(notes.id, input.id));
    }),
};

/** The part of a file an outside store is asked for: its last byte is in it. */
interface ByteRange {
  readonly start: number;
  readonly end?: number;
}

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});
const quiet = { schema, procedures, log: () => undefined };
const open = async () => {
  const server = await createTestServer(quiet);
  closing.push(() => server.close());
  const device = (id: string, memberships = [member], reachable = () => true) => {
    const client = openTestDevice(server, { user: { id, name: id }, memberships }, { reachable });
    closing.push(() => client.close());
    return client;
  };
  return { server, device };
};
const image = (size: number, seed = 1) =>
  new File([new Uint8Array(size).map((_, at) => (at * seed) % 251)], "photo.png", {
    type: "image/png",
  });
const same = async (got: Pick<StoredFile, "arrayBuffer"> | undefined, file: File) =>
  got !== undefined &&
  Buffer.from(await got.arrayBuffer()).equals(Buffer.from(await file.arrayBuffer()));
const acme = { organizationId: "acme" };

describe("client.files", () => {
  test("takes what a form hands over, a stream, and bare bytes, and says what each is", async () => {
    const { device } = await open();
    const phone = device("ada");
    const file = new File(["hello"], "hello.txt", { type: "text/plain" });
    const put = (await phone.files.put(file)).unwrap();
    expect(put).toMatchObject({ size: 5, name: "hello.txt" });
    expect(put.type).toStartWith("text/plain");
    const got = (await phone.files.get(put)).unwrap();
    expect([await got.text(), got.name]).toEqual(["hello", "hello.txt"]);
    // the same bytes are the same file, whatever they came in as
    const bare = (await phone.files.put(new TextEncoder().encode("hello"))).unwrap();
    const streamed = (await phone.files.put(new Blob(["hello"]).stream())).unwrap();
    expect([bare.hash, streamed.hash, streamed.size]).toEqual([put.hash, put.hash, 5]);
  });

  test("a column refuses what it does not take, before anything is copied and in the write", async () => {
    const { device } = await open();
    const phone = device("ada");
    expect((await phone.files.fits(image(10), notes.photo)).isOk()).toBe(true);
    const large = await phone.files.fits(image(3 * MB), notes.photo);
    expect(large.isErr() && large.error._tag).toBe("FileTooLarge");
    const wrong = new File(["x"], "x.pdf", { type: "application/pdf" });
    const refused = await phone.files.fits(wrong, notes.photo);
    expect(refused.isErr() && refused.error._tag).toBe("FileNotAccepted");
    const photo = (await phone.files.put(wrong)).unwrap();
    await until(() => phone.auth.user?.id === "ada");
    const added = await phone.api.add({ ...acme, id: "n1", photo });
    expect(added.isErr() && added.error.message).toContain("image/*");
  });

  test("a photo taken offline follows its row to the server, and to who may see the row", async () => {
    const { server, device } = await open();
    let online = true;
    const [ada, bob] = [device("ada", [member], () => online), device("bob")];
    await until(() => ada.auth.user?.id === "ada");
    online = false;
    const file = image(MB + 12_345);
    const photo = (await ada.files.put(file)).unwrap();
    const write = (await ada.api.add({ ...acme, id: "n1", photo })).unwrap();
    expect((await write.accepted({ within: { milliseconds: 50 } })).isErr()).toBe(true);
    online = true;
    // accepted is the row and the bytes: the file is on the server by then
    expect((await write.accepted({ within: { seconds: 10 } })).isOk()).toBe(true);
    expect(write.status().files).toEqual({ total: 1, onServer: 1 });
    expect(await same((await server.files.get(photo)).unwrap(), file)).toBe(true);
    // it comes to the other device with the row, before anybody opens it
    expect(await until(() => bob.files["~standing"](photo).status === "here")).toBe(true);
    expect(await same((await bob.files.get(photo)).unwrap(), file)).toBe(true);
  }, 20_000);

  test("a row that names a hash gives nobody the bytes", async () => {
    const { server, device } = await open();
    const beta = organization.membership("beta", "member");
    const [ada, eve] = [device("ada"), device("eve", [beta])];
    await until(() => ada.auth.user !== undefined && eve.auth.user !== undefined);
    const photo = (await ada.files.put(image(1000))).unwrap();
    const write = (await ada.api.add({ ...acme, id: "n1", photo })).unwrap();
    (await write.accepted({ within: { seconds: 10 } })).unwrap();
    // eve saw the hash somewhere, and names it in a row of her own organization
    (await eve.api.add({ organizationId: "beta", id: "n2", photo })).unwrap();
    const got = await eve.files.get(photo);
    expect(got.isErr() && got.error._tag).toBe("FileUnavailable");
    // somebody who does hold it is believed without sending it again
    const partitions = await server.files.put(image(1000), { partition: "organization:beta" });
    expect(partitions.unwrap().hash).toBe(photo.hash);
    expect((await eve.files.get(photo)).isOk()).toBe(true);
  }, 20_000);

  test("a file that is to be looked at waits for the server's own code", async () => {
    const { server, device } = await open();
    const [ada, bob] = [device("ada"), device("bob")];
    await until(() => ada.auth.user !== undefined && bob.auth.user !== undefined);
    const scan = (await ada.files.put(image(500))).unwrap();
    const write = (await ada.api.add({ ...acme, id: "n1", scan })).unwrap();
    (await write.accepted({ within: { seconds: 10 } })).unwrap();
    await until(async () => (await bob.api.list(acme)).unwrap().data.length === 1);
    expect((await bob.files.get(scan)).isErr()).toBe(true);
    await server.files.approve(scan);
    expect(await until(async () => (await bob.files.get(scan)).isOk())).toBe(true);
  }, 20_000);

  test("over HTTP a member is served a file as an attachment, in part or whole, and sends one", async () => {
    const { server, device } = await open();
    const ada = device("ada");
    await until(() => ada.auth.user !== undefined);
    const send = (under: string, init?: RequestInit) => {
      return carrier(server, "ada", member)(under, init);
    };
    const partitionPath = `/files/${encodeURIComponent("organization:acme")}`;
    const sent = await send(`${partitionPath}?name=a.png`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: await image(100).arrayBuffer(),
    });
    expect(sent.status).toBe(201);
    const ref: FileRef = await sent.json();
    expect(ref).toMatchObject({ size: 100, type: "image/png", name: "a.png" });
    const whole = await send(`${partitionPath}/${ref.hash}`);
    expect(whole.headers.get("content-disposition")).toStartWith("attachment");
    expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
    const part = await send(`${partitionPath}/${ref.hash}`, { headers: { range: "bytes=10-19" } });
    expect([part.status, part.headers.get("content-range")]).toEqual([206, "bytes 10-19/100"]);
    expect((await part.arrayBuffer()).byteLength).toBe(10);
    const nobody = await server.handler(
      new Request(`http://localhost/sync${partitionPath}/${ref.hash}`),
    );
    expect(nobody.status).toBe(401);
    const elsewhere = await send(`/files/${encodeURIComponent("organization:beta")}/${ref.hash}`);
    expect(elsewhere.status).toBe(404);
  }, 20_000);
});

describe("server.files on an app's own database", () => {
  test("keeps whole files in the store it was given, and a watcher looks at each", async () => {
    const outside = new Map<string, Uint8Array>();
    const fileStore = {
      upload: async (key: string, body: ReadableStream<Uint8Array>) => {
        outside.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
      },
      download: (key: string, { range = { start: 0 } }: { range?: ByteRange } = {}) => {
        const { start, end } = range;
        const bytes = (outside.get(key) ?? new Uint8Array()).slice(start, end && end + 1);
        return Promise.resolve({ stream: () => new Blob([bytes]).stream() });
      },
      delete: (key: string) => Promise.resolve(void outside.delete(key)),
    };
    const client = new Database(":memory:");
    client.run(
      "CREATE TABLE notes (id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, photo TEXT, scan TEXT)",
    );
    const server = await createServer({
      ...quiet,
      database: drizzle({ client }),
      fileStore,
      auth: {
        user: () => Promise.resolve({ id: "ada", name: "Ada" }),
        memberships: () => Promise.resolve([member]),
      },
    });
    closing.push(() => server.close());
    const seen: string[] = [];
    server.watch(notes, async ({ row }, { files }) => {
      if (row?.scan === undefined || row.scan === null) return;
      const file = (await files.get(row.scan)).unwrap();
      seen.push(`${file.type} ${(await file.arrayBuffer()).byteLength}`);
      await files.approve(row.scan);
    });
    const scan = (
      await server.files.put(image(600_000), { partition: "organization:acme" })
    ).unwrap();
    expect([...outside.keys()]).toEqual([`organization:acme/${scan.hash}`]);
    const asked = () =>
      server.handler(
        new Request(
          `http://localhost/sync/files/${encodeURIComponent("organization:acme")}/${scan.hash}`,
          { headers: { range: "bytes=599990-" } },
        ),
      );
    (await server.api.add({ ...acme, id: "n1", scan })).unwrap();
    expect(await until(async () => (await asked()).status === 206)).toBe(true);
    expect((await (await asked()).arrayBuffer()).byteLength).toBe(10);
    expect(seen).toEqual(["image/png 600000"]);
    await server.files.remove(scan);
    expect([(await asked()).status, outside.size]).toEqual([404, 0]);
  }, 20_000);
});

describe("a file with no server in reach", () => {
  const crew = { partition: organization.membership("crew", "member") };
  const phone = () => {
    const driver = bunSqliteDriver(":memory:");
    const client = openClient(
      {
        ...quiet,
        storage: { dialect: "sqlite", driver },
        access: sharedKey("a long shared secret", crew),
      },
      { vault: createPlaintextVault() },
    );
    closing.push(() => client.close());
    return client;
  };
  const meet = async (one: ReturnType<typeof phone>, other: ReturnType<typeof phone>) => {
    const { a, b } = loopbackPair();
    const add = async (device: typeof one, end: typeof a) => {
      const { transports } = await device["~mesh"].opened;
      const radio = createFrameTransport({
        name: "radio",
        kind: "lan",
        route: () => ({ direct: true, bandwidthBps: 100_000_000 }),
        open: (_ctx, _attach, upgrade) => void upgrade.frames(end),
      });
      (await transports.add(radio)).unwrap();
    };
    await Promise.all([add(one, a), add(other, b)]);
  };

  test("goes from the phone that took it to the one beside it", async () => {
    const [one, two] = [phone(), phone()];
    const file = image(700_000, 3);
    const photo = (await one.files.put(file)).unwrap();
    (await one.api.add({ organizationId: "crew", id: "n1", photo })).unwrap();
    await meet(one, two);
    expect(await until(() => two.files["~standing"](photo).status === "here")).toBe(true);
    expect(await same((await two.files.get(photo)).unwrap(), file)).toBe(true);
  }, 20_000);
});
