import type { WirePort } from "@syncmesh/sqlite-wasm";

import { createPlaintextVault } from "@syncmesh/client";
import { partition, ranked, sqlite, syncSchema } from "@syncmesh/procedures";
import { ble, openClient } from "@syncmesh/procedures/device";
import { Result } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { hostClient } from "../host-client.js";
import { tabClientFrom } from "../tab-client.js";
import { openTab, origin, settle } from "./origin.js";

/**
 * A group with no server, owned from a browser: the key is on the one device the tabs share, and
 * every tab reads the group and steers it.
 */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  siteId: text().notNull(),
  body: text().notNull(),
});
const site = partition("site", { roles: ranked("owner", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: site,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const { query, mutation } = schema;
const procedures = {
  list: query.partition(site).handler(({ db }) => db.select().from(notes)),
  add: mutation
    .partition(site)
    .input(z.object({ id: z.string() }))
    .handler(async ({ db, input }) => {
      await db.insert(notes).values({ id: input.id, body: "hello" });
    }),
};
const options = { schema, procedures, transports: [ble()], log: () => undefined } as const;

const scratch: string[] = [];
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const until = async (holds: () => boolean | Promise<boolean>): Promise<boolean> => {
  for (let turn = 0; turn < 400; turn += 1) {
    if (await holds()) return true;
    await new Promise((next) => setTimeout(next, 5));
  }
  return false;
};

/** An origin whose elected worker holds one device over one file, and as many tabs as asked for. */
const browser = () => {
  const directory = mkdtempSync(join(tmpdir(), "syncmesh-group-tabs-"));
  scratch.push(directory);
  const where = origin();
  let accept: ((port: WirePort) => void) | undefined;
  /** What the worker runs once it is elected: the module's `createClient`, over a file. */
  const hold = () => {
    if (accept !== undefined) return;
    hostClient(
      {
        asked: () => undefined,
        host: (_directory, take) => (accept = take),
        inspector: undefined,
      },
      options,
      {
        openDatabase: () =>
          Promise.resolve(Result.ok(bunSqliteDriver(join(directory, "copy.sqlite")))),
        vault: createPlaintextVault(),
      },
    );
  };
  const tab = async (id: string) => {
    const opened = await openTab(where, id, true, (port) => {
      hold();
      accept?.(port);
    });
    return tabClientFrom(options, () => Promise.resolve(Result.ok(opened.mesh)));
  };
  return { tab };
};

describe("a group with no server, in a browser", () => {
  test("is started, read and steered from any tab, and its copy opens again under another key", async () => {
    const { tab } = browser();
    const one = await tab("one");
    const two = await tab("two");
    await settle();
    // in no group there is no key to open a copy under, and the status says what would give one
    expect(await until(() => one.status.get().message.includes("in no group yet"))).toBe(true);
    expect(one.access.group).toBeUndefined();

    const started = (await one.access.create(site, { name: "North" })).unwrap();
    expect(started.words.split(" ")).toHaveLength(24);
    (await one.api.add({ siteId: started.id, id: "n1" })).unwrap();
    // the other tab is of the same device: it is in the group too, and reads what was written
    expect(await until(() => two.access.group?.name === "North")).toBe(true);
    const ids = async (client: typeof one) =>
      (await client.api.list({ siteId: started.id })).unwrap().data.map((note) => note.id);
    expect(await until(async () => (await ids(two)).join() === "n1")).toBe(true);
    const [me, ...others] = two.access.members(started);
    expect([me?.you, me?.owner, me?.role, others.length]).toEqual([true, true, "owner", 0]);

    // an invite written by the browser lets a phone in, with nobody in reach
    const invite = (
      await two.access.invite(started, { role: "member", expiresIn: { days: 2 } })
    ).unwrap();
    const phone = openClient(
      { ...options, storage: sqlite({ driver: bunSqliteDriver(":memory:") }) },
      { vault: createPlaintextVault() },
    );
    expect((await phone.access.accept(invite)).unwrap()).toMatchObject({ name: "North" });
    await phone.close();
    // what only a server or another owner does is refused with the reason, as a value
    const refused = await two.access.setRole(started, "nobody", "member");
    expect(refused.isErr() && refused.error._tag).toBe("GroupRefused");

    // another key signs from here on: the copy closes and opens under it, and both tabs go on
    const { words } = started;
    (await one.access.replaceKey(started, { words })).unwrap();
    (await one.api.add({ siteId: started.id, id: "n2" })).unwrap();
    expect(await until(async () => (await ids(two)).sort().join() === "n1,n2")).toBe(true);

    // an owner erases from the browser as from a phone
    const erased = await two.erase(
      { rows: { table: notes, where: eq(notes.id, "n1") } },
      { after: { seconds: 0 } },
    );
    expect(erased.unwrap()).toMatchObject({ state: "done", rows: 1 });
    expect(await until(async () => (await ids(one)).join() === "n2")).toBe(true);
    expect((await one.erasures.list()).unwrap()).toHaveLength(1);
    await one.close();
    await two.close();
  }, 30_000);
});
