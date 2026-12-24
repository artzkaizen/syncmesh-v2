import type { FileRef } from "syncmesh";

import { afterEach, describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { MB, fileRef, partition, ranked, syncSchema } from "syncmesh";
import { createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { until } from "./fixtures.js";

/**
 * Files in a store of their own (plan/api-redesign.md, 15.4): a bucket that signs addresses, one
 * file moved between it and the database, and files whose bytes the server may not read.
 */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  photo: text({ mode: "json" }).$type<FileRef>(),
});
const reports = sqliteTable("reports", {
  id: text().primaryKey(),
  embargoId: text().notNull(),
  scan: text({ mode: "json" }).$type<FileRef>(),
});
const organization = partition("organization", { roles: ranked("member") });
const embargo = partition("embargo", { sealed: true, roles: ranked("member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      files: { photo: {} },
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
    reports: {
      table: reports,
      partition: embargo,
      files: { scan: {} },
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const { query, mutation } = schema;
const named = z.object({ id: z.string(), file: fileRef() });
const procedures = {
  notes: query.partition(organization).handler(({ db }) => db.select().from(notes)),
  add: mutation
    .partition(organization)
    .input(named)
    .handler(async ({ db, input }) => {
      await db.insert(notes).values({ id: input.id, photo: input.file });
    }),
  report: mutation
    .partition(embargo)
    .input(named)
    .handler(async ({ db, input }) => {
      await db.insert(reports).values({ id: input.id, scan: input.file });
    }),
};
const acme = { organizationId: "acme" };
const cve = { embargoId: "cve" };
const memberships = [
  organization.membership("acme", "member"),
  embargo.membership("cve", "member"),
];

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** A bucket over HTTP that signs addresses, as S3 does: whoever has one needs nothing else. */
const openBucket = () => {
  const objects = new Map<string, Uint8Array>();
  const seen = { put: 0, get: 0 };
  const signed = new Set<string>();
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url);
      const key = decodeURIComponent(pathname.slice(1));
      if (!signed.has(`${request.method} ${key}${search}`))
        return new Response(null, { status: 403 });
      if (request.method === "PUT") {
        seen.put += 1;
        objects.set(key, new Uint8Array(await request.arrayBuffer()));
        return new Response(null);
      }
      seen.get += 1;
      const bytes = objects.get(key) ?? new Uint8Array();
      const from = Number(/^bytes=(\d+)-$/.exec(request.headers.get("range") ?? "")?.[1] ?? 0);
      return new Response(Uint8Array.from(bytes.subarray(from)), {
        status: from === 0 ? 200 : 206,
      });
    },
  });
  closing.push(() => http.stop(true));
  const sign = (method: "PUT" | "GET", key: string): string => {
    const search = `?signature=${crypto.randomUUID()}`;
    signed.add(`${method} ${key}${search}`);
    return `http://127.0.0.1:${String(http.port)}/${encodeURIComponent(key)}${search}`;
  };
  const store = {
    upload: async (key: string, body: ReadableStream<Uint8Array>) => {
      objects.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
    },
    download: (key: string, options: { range?: { start: number; end?: number } } = {}) => {
      const { start, end } = options.range ?? { start: 0 };
      const held = objects.get(key);
      if (held === undefined) return Promise.reject(new Error(`no object ${key}`));
      const bytes = Uint8Array.from(held.slice(start, end === undefined ? end : end + 1));
      return Promise.resolve({ stream: () => new Blob([bytes]).stream() });
    },
    delete: (key: string) => Promise.resolve(void objects.delete(key)),
    copy: (from: string, to: string) => {
      const held = objects.get(from);
      if (held === undefined) return Promise.reject(new Error(`no object ${from}`));
      objects.set(to, held);
      return Promise.resolve();
    },
    url: (key: string) => Promise.resolve(sign("GET", key)),
    signedUploadUrl: (key: string) =>
      Promise.resolve({ method: "PUT" as const, url: sign("PUT", key) }),
  };
  return { objects, seen, store };
};
const file = (size: number, seed = 1) =>
  new File([new Uint8Array(size).map((_, at) => (at * seed) % 251)], "photo.png", {
    type: "image/png",
  });
const open = async (fileStore?: ReturnType<typeof openBucket>["store"]) => {
  const server = await createTestServer(
    { schema, procedures, log: () => undefined },
    fileStore === undefined ? {} : { fileStore },
  );
  closing.push(() => server.close());
  const device = async (id: string, reachable = () => true) => {
    const client = openTestDevice(server, { user: { id }, memberships }, { reachable });
    closing.push(() => client.close());
    await until(() => client.auth.user !== undefined);
    return client;
  };
  return { server, device };
};
const same = async (got: { arrayBuffer: () => Promise<ArrayBuffer> }, sent: File) =>
  Buffer.from(await got.arrayBuffer()).equals(Buffer.from(await sent.arrayBuffer()));

describe("a store that signs addresses", () => {
  test("takes a file from the device that has it and hands it to the next, past the server", async () => {
    const { objects, seen, store } = openBucket();
    const { server, device } = await open(store);
    const [ada, bob] = [await device("ada"), await device("bob")];
    const photo = file(MB + 77);
    const ref = (await ada.files.put(photo)).unwrap();
    const write = (await ada.api.add({ ...acme, id: "n1", file: ref })).unwrap();
    (await write.accepted({ within: { seconds: 10 } })).unwrap();
    // one object, under its own name, and nothing left where it arrived
    expect([...objects.keys()]).toEqual([`organization:acme/${ref.hash}`]);
    expect(seen.put).toBe(1);
    expect(await until(() => bob.files["~standing"](ref).status === "here", 10_000)).toBe(true);
    expect(seen.get).toBe(1);
    expect(await same((await bob.files.get(ref)).unwrap(), photo)).toBe(true);
    expect(await same((await server.files.get(ref)).unwrap(), photo)).toBe(true);
    // where a page shows it from before it is on the device
    const address = await bob.files["~address"](ref);
    expect(await same(await fetch(address ?? ""), photo)).toBe(true);
  }, 20_000);

  test("one a device cannot reach is gone round, a part at a time", async () => {
    const { objects, store } = openBucket();
    const nowhere = "http://127.0.0.1:1/unreachable";
    const { device } = await open({
      ...store,
      url: () => Promise.resolve(nowhere),
      signedUploadUrl: () => Promise.resolve({ method: "PUT", url: nowhere }),
    });
    const [ada, bob] = [await device("ada"), await device("bob")];
    const photo = file(600_000);
    const ref = (await ada.files.put(photo)).unwrap();
    const write = (await ada.api.add({ ...acme, id: "n1", file: ref })).unwrap();
    (await write.accepted({ within: { seconds: 10 } })).unwrap();
    expect(objects.size).toBe(1);
    expect(await until(() => bob.files["~standing"](ref).status === "here", 10_000)).toBe(true);
    expect(await same((await bob.files.get(ref)).unwrap(), photo)).toBe(true);
  }, 20_000);

  test("bytes that are not the file's are not taken, however they arrived", async () => {
    const { objects, store } = openBucket();
    const { device } = await open({
      ...store,
      copy: (_from, to) => Promise.resolve(void objects.set(to, new Uint8Array(400_000))),
    });
    const ada = await device("ada");
    const ref = (await ada.files.put(file(400_000))).unwrap();
    const write = (await ada.api.add({ ...acme, id: "n1", file: ref })).unwrap();
    expect((await write.accepted({ within: { seconds: 1 } })).isErr()).toBe(true);
    expect(write.status().files).toEqual({ total: 1, onServer: 0 });
    expect(objects.has(`organization:acme/${ref.hash}`)).toBe(false);
  }, 20_000);

  test("files move into it and back while the server answers", async () => {
    const { objects, store } = openBucket();
    const { server, device } = await open(store);
    const ada = await device("ada");
    const photo = file(700_000);
    const ref = (await ada.files.put(photo)).unwrap();
    const write = (await ada.api.add({ ...acme, id: "n1", file: ref })).unwrap();
    (await write.accepted({ within: { seconds: 10 } })).unwrap();
    const { move } = server["~lent"].files;
    expect(await move("database")).toEqual({ files: 1, bytes: 700_000 });
    objects.clear();
    expect(await same((await server.files.get(ref)).unwrap(), photo)).toBe(true);
    expect(await move("database")).toEqual({ files: 0, bytes: 0 });
    expect(await move("store")).toEqual({ files: 1, bytes: 700_000 });
    expect(objects.size).toBe(1);
    expect(await same((await server.files.get(ref)).unwrap(), photo)).toBe(true);
  }, 20_000);
});

describe("a file of a sealed partition", () => {
  test("reaches whoever is in it, and the server keeps bytes and a name that say nothing", async () => {
    const { objects, store } = openBucket();
    const { device } = await open(store);
    const [ada, bob] = [await device("ada"), await device("bob")];
    const scan = file(MB + 5);
    const ref = (await ada.files.put(scan)).unwrap();
    const write = (await ada.api.report({ ...cve, id: "r1", file: ref })).unwrap();
    (await write.accepted({ within: { seconds: 10 } })).unwrap();
    expect(write.status().files).toEqual({ total: 1, onServer: 1 });
    const [name = "", kept = new Uint8Array()] = [...objects][0] ?? [];
    expect(name).toStartWith("embargo:cve/");
    expect(name).not.toContain(ref.hash);
    const plain = Buffer.from(await scan.arrayBuffer());
    expect(Buffer.from(kept).includes(plain.subarray(0, 64))).toBe(false);
    expect(await until(() => bob.files["~standing"](ref).status === "here", 10_000)).toBe(true);
    expect(await same((await bob.files.get(ref)).unwrap(), scan)).toBe(true);
    // an address would show a page the sealed bytes
    expect(await bob.files["~address"](ref)).toBeUndefined();
  }, 20_000);
});

test("a device says how many files nobody else has", async () => {
  const { device } = await open();
  let online = true;
  const ada = await device("ada", () => online);
  online = false;
  const { transports } = await ada["~mesh"].opened;
  for (const transport of transports.list()) transport.wake?.();
  const ref = (await ada.files.put(file(300_000))).unwrap();
  // no row names it: nothing of anybody's is lost with it
  expect(ada.status.get().filesOnlyHere).toBe(0);
  (await ada.api.add({ ...acme, id: "n1", file: ref })).unwrap();
  let told = 0;
  const off = ada.status.subscribe(() => (told += 1));
  expect(await until(() => ada.status.get().filesOnlyHere === 1)).toBe(true);
  expect(ada.status.get().message).toContain("One file put here is on no other device yet");
  online = true;
  expect(await until(() => ada.status.get().filesOnlyHere === 0)).toBe(true);
  expect(told).toBeGreaterThan(0);
  off();
}, 20_000);

describe("a file of a row the server keeps from somebody", () => {
  const scans = sqliteTable("scans", {
    id: text().primaryKey(),
    organizationId: text().notNull(),
    patientId: text().notNull(),
    image: text({ mode: "json" }).$type<FileRef>(),
  });
  const theirs = syncSchema({
    tables: {
      scans: {
        table: scans,
        partition: organization,
        writes: "server",
        visibility: "server",
        files: { image: {} },
        allow: ({ user, row, eq }) => ({ read: eq(row.patientId, user.id) }),
      },
    },
  });
  const calls = {
    scans: theirs.query.partition(organization).handler(({ db }) => db.select().from(scans)),
  };

  test("is served to whoever may read the row, and is not there for anybody else", async () => {
    const server = await createTestServer({
      schema: theirs,
      procedures: calls,
      log: () => undefined,
    });
    closing.push(() => server.close());
    const membership = organization.membership("acme", "member");
    const device = async (id: string) => {
      const client = openTestDevice(server, { user: { id }, membership });
      closing.push(() => client.close());
      await until(() => client.auth.user !== undefined);
      return client;
    };
    const [pat, quinn] = [await device("pat"), await device("quinn")];
    const sent = file(3000);
    const ref = (await server.files.put(sent, { partition: "organization:acme" })).unwrap();
    const row = { id: "s1", ...acme, patientId: "pat", image: ref };
    (await server.import(scans, [row])).unwrap();
    const named = async () => (await pat.api.scans(acme)).unwrap().data[0]?.image ?? undefined;
    expect(await until(async () => (await named()) !== undefined)).toBe(true);
    expect(await same((await pat.files.get(ref)).unwrap(), sent)).toBe(true);
    expect((await quinn.api.scans(acme)).unwrap().data).toEqual([]);
    // even with the hash in hand
    expect((await quinn.files.get(ref)).isErr()).toBe(true);
  });
});
