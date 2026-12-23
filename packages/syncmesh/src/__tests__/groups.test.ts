import type { DeviceClient } from "@syncmesh/procedures/device";
import type { FrameLink } from "@syncmesh/transport";

import { createPlaintextVault } from "@syncmesh/client";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { createFrameTransport, loopbackPair } from "@syncmesh/transport";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { partition, ranked, sharedKey, syncSchema } from "syncmesh";
import { syncmesh as mountOnBun } from "syncmesh/bun";
import { createRelay } from "syncmesh/relay";
import { z } from "zod";

import { until } from "./fixtures.js";

/**
 * Groups with no server (plan/api-redesign.md, 5.9 and 15.15): real devices, each with its own
 * database, that reach each other over a radio and nothing else.
 */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  siteId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const site = partition("site", { roles: ranked("owner", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: site,
      allow: ({ user, row, and, eq: same }) => ({
        read: user.role("member"),
        insert: and(user.role("member"), same(row.authorId, user.id)),
        update: user.role("member"),
        delete: user.role("owner"),
      }),
    },
  },
});
const { query, mutation } = schema;
const id = z.object({ id: z.string() });
const procedures = {
  list: query.partition(site).handler(({ db }) => db.select().from(notes)),
  add: mutation
    .partition(site)
    .input(id)
    .handler(async ({ db, input, user }) => {
      await db.insert(notes).values({ id: input.id, body: "hello", authorId: user.id });
    }),
  remove: mutation
    .partition(site)
    .input(id)
    .handler(async ({ db, input }) => {
      await db.delete(notes).where(eq(notes.id, input.id));
    }),
};
type Device = DeviceClient<typeof procedures>;

const storage = (driver = bunSqliteDriver(":memory:")) => ({
  dialect: "sqlite" as const,
  // reopened by a later client over the same database, as a restart is
  driver: { ...driver, close: () => Promise.resolve() },
});
const quiet = { schema, procedures, log: () => undefined };
// a phone's own key store seals its keys; here they are kept as they are
const vault = { vault: createPlaintextVault() };

/** A radio between two devices that are in reach of each other. */
const meet = async (one: Device, other: Device) => {
  const { a, b, control } = loopbackPair();
  const add = async (device: Device, end: FrameLink) => {
    const { transports } = await device["~mesh"].opened;
    const name = `radio-${crypto.randomUUID()}`;
    const radio = createFrameTransport({
      name,
      kind: "ble",
      open: (_ctx, _attach, upgrade) => void upgrade.frames(end),
    });
    (await transports.add(radio)).unwrap();
  };
  await Promise.all([add(one, a), add(other, b)]);
  return control;
};
const ids = async (device: Device) => (await device.api.list()).unwrap().data.map((n) => n.id);
const sees = (device: Device, wanted: string) =>
  until(async () => (await ids(device)).includes(wanted));

describe("a group that shares a key", () => {
  const crew = { partition: site.membership("crew-7", "member") };
  const opened = (secret: string) =>
    openClient({ ...quiet, storage: storage(), access: sharedKey(secret, crew) }, vault);

  test("lets in every device with the key, each as itself, and no other", async () => {
    const [one, two] = [opened("a long shared secret"), opened("a long shared secret")];
    await meet(one, two);
    (await one.api.add({ id: "n1" })).unwrap();
    expect(await sees(two, "n1")).toBe(true);
    expect(one.auth.user?.id).not.toBe(two.auth.user?.id);
    // a rule over who wrote a row holds with nobody to vouch for a name
    expect((await two.api.list()).unwrap().data[0]?.authorId).toBe(one.auth.user?.id ?? "");
    const stranger = opened("quite another secret");
    await meet(two, stranger);
    (await stranger.api.add({ id: "theirs" })).unwrap();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await ids(stranger)).toEqual(["theirs"]);
    expect(await ids(two)).toEqual(["n1"]);
    await Promise.all([one.close(), two.close(), stranger.close()]);
  });

  test("refuses a secret anybody could guess", () => {
    expect(() => sharedKey("short", crew)).toThrow("needs at least 16");
  });
});

describe("a group an owner's phone signs for", () => {
  // a device that is to meet others and has no server is in no group until it says which
  const phone = (kept = storage()) => openClient({ ...quiet, storage: kept, nearby: true }, vault);

  test("starts, lets somebody in with nobody else in reach, and takes them out", async () => {
    const [owner, member] = [phone(), phone()];
    expect((await member.api.list()).isErr()).toBe(true);
    const crew = (await owner.access.create(site, { name: "Site 12" })).unwrap();
    expect(crew.words.split(" ")).toHaveLength(24);
    (await owner.api.add({ id: "n1" })).unwrap();

    const invite = (await owner.access.invite(crew, { role: "member" })).unwrap();
    expect((await member.access.accept(invite)).unwrap()).toMatchObject({ name: "Site 12" });
    // the member works before ever meeting the owner
    (await member.api.add({ id: "n2" })).unwrap();
    await meet(owner, member);
    expect([await sees(member, "n1"), await sees(owner, "n2")]).toEqual([true, true]);
    expect((await member.api.remove.can({ id: "n1" })).isErr()).toBe(true);

    const them = member.auth.user?.id ?? "";
    expect(owner.access.members(crew).map((each) => [each.user === them, each.role])).toEqual([
      [false, "owner"],
      [true, "member"],
    ]);
    (await owner.access.setRole(crew, them, "owner")).unwrap();
    expect(await until(async () => (await member.api.remove.can({ id: "n1" })).isOk())).toBe(true);

    (await owner.access.remove(crew, them)).unwrap();
    expect(await until(async () => (await member.api.add.can({ id: "n3" })).isErr())).toBe(true);
    expect(owner.access.members(crew)).toHaveLength(1);
    // only the phone with the key does any of this
    expect((await member.access.invite(crew, { role: "member" })).isErr()).toBe(true);
    await Promise.all([owner.close(), member.close()]);
  });

  test("a restart is in the same group, a second device is the same person, and an old invite is refused", async () => {
    const kept = storage();
    const owner = phone(kept);
    const crew = (await owner.access.create(site, { name: "Depot" })).unwrap();
    (await owner.api.add({ id: "n1" })).unwrap();
    const tablet = phone();
    (await tablet.access.accept((await owner.access.linkDevice()).unwrap())).unwrap();
    expect(tablet.auth.user?.id).toBe(owner.auth.user?.id ?? "");
    const late = (
      await owner.access.invite(crew, { role: "member", expiresIn: { seconds: -1 } })
    ).unwrap();
    const refused = await phone().access.accept(late);
    expect(refused.isErr() && refused.error.message).toContain("could be taken up until");
    await owner.close();

    const again = phone(kept);
    expect(await sees(again, "n1")).toBe(true);
    expect(again.access.group).toMatchObject({ id: crew.id, name: "Depot" });
    expect((await again.access.create(site, { name: "Other" })).isErr()).toBe(true);
    await Promise.all([again.close(), tablet.close()]);
  });

  test("the words start it again on another phone", async () => {
    const owner = phone();
    const crew = (await owner.access.create(site, { name: "Depot" })).unwrap();
    const member = phone();
    (
      await member.access.accept((await owner.access.invite(crew, { role: "member" })).unwrap())
    ).unwrap();
    (await member.api.add({ id: "n1" })).unwrap();
    await owner.close();

    const found = phone();
    const restored = (await found.access.restore(site, crew.words, { name: "Depot" })).unwrap();
    expect(restored.id).toBe(crew.id);
    await meet(found, member);
    expect(await sees(found, "n1")).toBe(true);
    expect((await found.access.restore(site, "not the words", { name: "x" })).isErr()).toBe(true);
    await Promise.all([found.close(), member.close()]);
  });
});

describe("a group that meets at a relay", () => {
  test("reaches the devices no radio does, and leaves out whoever has another key", async () => {
    const relay = createRelay({
      dataDir: mkdtempSync(join(tmpdir(), "relay-")),
      secret: "5e".repeat(32),
      log: () => undefined,
    });
    const host = Bun.serve({ port: 0, ...mountOnBun(relay) });
    const crew = { partition: site.membership("crew-7", "member") };
    const opened = (secret: string) =>
      openClient(
        {
          ...quiet,
          storage: storage(),
          access: sharedKey(secret, crew),
          relay: `http://localhost:${String(host.port)}/sync`,
        },
        vault,
      );
    const [one, stranger] = [opened("a long shared secret"), opened("quite another secret")];
    (await one.api.add({ id: "n1" })).unwrap();
    // what the relay keeps is there for a device that comes after the writer has gone
    expect(await until(async () => (await one.writes.unsent()).unwrap().length === 0)).toBe(true);
    await one.close();
    const later = opened("a long shared secret");
    expect(await sees(later, "n1")).toBe(true);
    expect(await ids(stranger)).toEqual([]);
    // a relay's room is also a file's name: nothing but a group's own shape of one is opened
    const odd = await fetch(`http://localhost:${String(host.port)}/sync/..%2Fescape`);
    expect(odd.status).toBe(404);
    await Promise.all([later.close(), stranger.close()]);
    await relay.close();
    await host.stop(true);
  });
});
