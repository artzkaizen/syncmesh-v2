import type { FileRef, RadioStatus } from "@syncmesh/procedures/device";

import { syncSchema } from "@syncmesh/procedures";
import { awdl, ble, fileRef, lan, sharedKey, wifiAware } from "@syncmesh/procedures/device";
import { partition, ranked } from "@syncmesh/schema";
import { virtualLan } from "@syncmesh/transports/testing";
import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { readdirSync } from "node:fs";
import { z } from "zod";

import { directory, standInPhone } from "./phone.js";

standInPhone(virtualLan());
const { createClient } = await import("../create.js");
const { meshName } = await import("../radios.js");

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  siteId: text().notNull(),
  photo: text({ mode: "json" }).$type<FileRef>(),
});
const site = partition("site", { roles: ranked("owner", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: site,
      files: { photo: {} },
      allow: ({ user }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("owner"),
      }),
    },
  },
});
const procedures = {
  list: schema.query.partition(site).handler(({ db }) => db.select().from(notes)),
  add: schema.mutation
    .partition(site)
    .input(z.object({ id: z.string(), photo: fileRef().optional() }))
    .handler(async ({ db, input }) => {
      await db.insert(notes).values({ id: input.id, photo: input.photo });
    }),
};
const phone = (name: string) =>
  createClient({
    schema,
    procedures,
    name,
    transports: [ble(), lan(), awdl(), wifiAware()],
    log: () => undefined,
    access: sharedKey("a long shared secret", { partition: site.membership("crew-7", "member") }),
  });
type Phone = ReturnType<typeof phone>;

const ids = async (from: Phone) => (await from.api.list()).unwrap().data.map((note) => note.id);
const until = async (holds: () => Promise<boolean> | boolean): Promise<boolean> => {
  for (let turn = 0; turn < 700; turn += 1) {
    if (await holds()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
};
const reads = (client: Phone, state: RadioStatus["state"]) =>
  until(() => client.transports.status.get().state === state);

describe("createClient on a phone", () => {
  test("opens no radio before its owner was asked, then reaches the phone beside it", async () => {
    const one = phone("one");
    (await one.api.add({ id: "n1" })).unwrap();
    expect(await reads(one, "no-permission")).toBe(true);
    await one.transports.request();
    expect(await reads(one, "on")).toBe(true);
    // a screen compares what it read with what it reads now, and draws again where they differ
    expect(one.transports.status.get()).toBe(one.transports.status.get());
    // an owner who was asked is not asked again by the next client on this phone
    const two = phone("two");
    expect(await until(async () => (await ids(two)).includes("n1"))).toBe(true);
    await Promise.all([one.close(), two.close()]);
    // two phones announce themselves every two seconds, as they do on a real network
  }, 20_000);

  test("shows a photo from where it lies in the app's own files", async () => {
    const client = phone("camera");
    const photo = (await client.files.put(new Uint8Array(300_000).fill(7))).unwrap();
    (await client.api.add({ id: "n1", photo })).unwrap();
    const url = await (await client.files.get(photo)).unwrap().url?.();
    expect(url).toStartWith(`file://${directory}/syncmesh-files/syncmesh-camera/`);
    expect((await Bun.file(new URL(url ?? "")).bytes()).byteLength).toBe(300_000);
    await client.close();
  });

  test("keeps its copy in the app's files, and finds it there after a restart", async () => {
    const again = phone("one");
    expect(await ids(again)).toEqual(["n1"]);
    await again.close();
    expect(readdirSync(directory)).toContain("syncmesh-one.db");
  });

  test("says so where the server's address is not a whole one", async () => {
    const client = createClient({ schema, procedures, url: "/sync", log: () => undefined });
    expect(await until(() => client.status.get().state === "blocked")).toBe(true);
    expect(client.status.get().message).toContain("whole address");
    await client.close();
  });

  test("advertises a name that does not say whose mesh it is", () => {
    expect(meshName("ab".repeat(32))).toMatch(/^[0-9a-f]{16}$/);
    expect(meshName("ab".repeat(32))).not.toBe(meshName("cd".repeat(32)));
  });
});
