import type { DocumentAdapter } from "@syncmesh/schema";
import type { WirePort } from "@syncmesh/sqlite-wasm";

import { createPlaintextVault } from "@syncmesh/client";
import { append, oplog, values, type OpLog } from "@syncmesh/docs/testing";
import { parseSeqNum } from "@syncmesh/kernel";
import { partition, ranked, sqlite, syncSchema } from "@syncmesh/procedures";
import { FileUnavailable, openClient } from "@syncmesh/procedures/device";
import { Result } from "@syncmesh/result";
import { t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { blobHash, operationStore } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { blob, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { MeshLink } from "../link.js";
import type { MemberPush } from "../member-protocol.js";

import { createAdapterLookup } from "../adapter-lookup.js";
import { NoRendezvous } from "../errors.js";
import { serveMesh } from "../host.js";
import { openLastingWire } from "../lasting-wire.js";
import { linkOver } from "../link.js";
import { everyTable, tabClientOver } from "../tab-client.js";
import { openTab, origin, settle } from "./origin.js";

/**
 * The client a tab gets from `createClient`, over an origin built in this process: a lock room
 * for `navigator.locks`, a real rendezvous, and a worker per tab whose host is the real one over a
 * real device. What is not here is a browser, which `packages/syncmesh`'s own test drives.
 */
const pages = sqliteTable("pages", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  title: text().notNull(),
  content: blob({ mode: "buffer" }),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const OPLOG = { id: "oplog@1" } satisfies DocumentAdapter<OpLog>;
const schema = syncSchema({
  tables: {
    pages: {
      table: pages,
      partition: organization,
      merge: { content: OPLOG },
      allow: ({ user }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("admin"),
      }),
    },
  },
  presence: { cursor: { partition: organization, of: { x: t.integer(), y: t.integer() } } },
});
const { query, mutation } = schema;
const procedures = {
  pages: {
    list: query
      .partition(organization)
      .handler(({ db }) => db.select({ id: pages.id }).from(pages)),
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), title: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(pages).values({ id: input.id, title: input.title });
      }),
  },
};

const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const FAST = {
  idle: Temporal.Duration.from({ milliseconds: 5 }),
  max: Temporal.Duration.from({ milliseconds: 20 }),
};
const documents = { adapters: [oplog()], pacing: FAST };
const options = { schema, procedures, documents };
const DOC = { table: "pages", key: "p1", column: "content" };

const until = async (holds: () => boolean | Promise<boolean>): Promise<boolean> => {
  for (let turn = 0; turn < 400; turn += 1) {
    if (await holds()) return true;
    await new Promise((next) => setTimeout(next, 5));
  }
  return false;
};

const scratch: string[] = [];
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** One origin's copy on disk, and what a tab's worker does when it is the one elected to hold it. */
const copy = () => {
  const directory = mkdtempSync(join(tmpdir(), "syncmesh-tab-client-"));
  scratch.push(directory);
  const file = join(directory, "copy.sqlite");
  /** The device a worker opens: signed in as ada, a member of acme. */
  const hold = async () => {
    const driver = bunSqliteDriver(file);
    const device = openClient(
      { ...options, storage: sqlite({ driver }), clock: () => T0 },
      { vault: createPlaintextVault(), trust: { issuer: issuer.peerId } },
    );
    const mesh = await device["~mesh"].opened;
    const grant = mesh.grants
      .register(
        issueGrant(issuer, {
          account: "ada",
          device: mesh.engine.peerId,
          role: "member",
          // SAFETY: a test fixture partition in the documented kind:id form
          partitions: ["organization:acme"] as never,
          validFor: Temporal.Duration.from({ hours: 1 }),
          now: T0,
        }),
      )
      .unwrap();
    mesh.auth.update({ principal: grant, expiresAt: grant.expiresAt });
    const host = serveMesh(mesh, {
      members: {
        mesh,
        files: device.files,
        adapterAt: createAdapterLookup(schema, documents.adapters),
      },
    });
    return { device, host, driver };
  };
  return { hold };
};

/** What a tab posts to its host, as far as a test reads it: which call, and which ask it is. */
interface Posted {
  readonly id?: number;
  readonly kind?: string;
  readonly span?: number;
}

/**
 * A link that loses its host at a moment a test picks: the host has done what `cutAt` matched,
 * and its answer never arrives. `gone` is the host's tab closing, and once it has the link says
 * so, as the election does when a tab dies.
 */
const cutting = (cutAt: (posted: Posted) => boolean, gone: () => Promise<void>) => {
  let armed = true;
  return (link: MeshLink): MeshLink => {
    const lost = new Set<() => void>();
    let watched: number | undefined;
    let cut = false;
    const port: WirePort = {
      postMessage: (message) => {
        // SAFETY: a tab's every post is an ask, read here for its kind and its number only
        const posted = message as Posted;
        if (armed && watched === undefined && cutAt(posted)) watched = posted.id;
        if (!cut) link.port.postMessage(message);
      },
      set onmessage(deliver: ((event: MessageEvent) => void) | null) {
        link.port.onmessage = (event) => {
          if (cut) return;
          // SAFETY: a host's every post is a reply or a push, read here for the same two fields
          const said = event.data as Posted;
          // what the host pushed about the watched call is lost with it
          if (watched !== undefined && said.kind === "commit") return;
          if (watched === undefined || said.kind !== undefined || said.id !== watched)
            return deliver?.(event);
          cut = true;
          armed = false;
          void gone().then(() => {
            for (const listener of lost) listener();
          });
        };
      },
      get onmessage() {
        return link.port.onmessage;
      },
    };
    return {
      port,
      role: link.role,
      onLost: (listener) => {
        lost.add(listener);
        const off = link.onLost(listener);
        return () => {
          lost.delete(listener);
          off();
        };
      },
      close: link.close,
    };
  };
};

/** A tab of the origin: its worker, its place in the election, and the client `createClient` makes. */
const tabOf = async (
  where: ReturnType<typeof origin>,
  held: ReturnType<typeof copy>,
  id: string,
  through: (link: MeshLink) => MeshLink = (link) => link,
) => {
  let holding: ReturnType<ReturnType<typeof copy>["hold"]> | undefined;
  const tab = await openTab(where, id, true, (port: WirePort) => {
    // only the elected worker is ever handed a port, and it opens the copy at the first one
    holding ??= held.hold();
    void holding.then(({ host }) => host.accept(port));
  });
  const wire = openLastingWire({
    open: () => Promise.resolve(tab.mesh.open().map(through)),
    mayLift: (failure) => failure instanceof NoRendezvous,
    afterChange: everyTable(schema),
  });
  const client = tabClientOver(options, wire);
  client.active.set({ organizationId: "acme" });
  return {
    client,
    wire,
    /** The tab goes away: its worker's lock is released, and the copy it held is let go. */
    close: async () => {
      await client.close();
      tab.close();
      await (await holding)?.device.close();
    },
    /**
     * The tab dies: nothing is finished and nothing is said. Its worker's connection to the
     * database goes with it, and whatever transaction was open on it with that.
     */
    die: async () => {
      const { driver } = (await holding) ?? {};
      await Promise.resolve(driver?.close?.());
      tab.close();
    },
  };
};

describe("createClient in a tab: the whole client, across the worker link", () => {
  test("two tabs read and write one copy; presence, a file and a document cross to it", async () => {
    const where = origin();
    const held = copy();
    const one = await tabOf(where, held, "one");
    const two = await tabOf(where, held, "two");

    // usable at once: nothing was awaited between making the client and calling it
    (await one.client.api.pages.add({ id: "p1", title: "Plan" })).unwrap();
    expect((await two.client.api.pages.list()).unwrap().data).toEqual([{ id: "p1" }]);

    // presence: the device is one person at the topic, whichever of its tabs set the value
    const cursor = two.client.presence.cursor();
    expect(two.client.presence.cursor()).toBe(cursor);
    const seen: number[] = [];
    const off = cursor.subscribe(() => seen.push(cursor.peers().length));
    one.client.presence.cursor().set({ x: 3, y: 4 });
    expect(await until(() => cursor.peers().length === 1)).toBe(true);
    expect(cursor.peers()[0]).toMatchObject({ account: "ada", value: { x: 3, y: 4 } });
    expect(cursor.peers()[0]?.at).toBeInstanceOf(Temporal.Instant);
    expect(seen.at(-1)).toBe(1);
    one.client.presence.cursor().clear();
    expect(await until(() => cursor.peers().length === 0)).toBe(true);
    off();

    // a file: the bytes are kept by the device, so the other tab reads them back
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const put = await one.client.files.put(bytes);
    expect(put.unwrap()).toMatchObject({ hash: blobHash(bytes), size: 4 });
    const got = await two.client.files.get({ hash: blobHash(bytes) });
    expect(Array.from(new Uint8Array(await got.unwrap().arrayBuffer()))).toEqual([1, 2, 3, 4]);
    two.client.files.keep({ hash: blobHash(bytes) });
    two.client.files.release({ hash: blobHash(bytes) });
    const missing = await two.client.files.get({ hash: blobHash(new Uint8Array([9])) });
    // the failure crosses as the class it was
    expect(missing.isErr() && missing.error).toBeInstanceOf(FileUnavailable);

    // a document: each tab edits a replica of its own, and the device writes the log
    const mine = (await one.client.documents.open<OpLog>(DOC)).unwrap();
    const theirs = (await two.client.documents.open<OpLog>(DOC)).unwrap();
    append(mine.value, "hello");
    expect(await until(() => values(theirs.value).includes("hello"))).toBe(true);
    append(theirs.value, "world");
    (await theirs.flush()).unwrap();
    expect(await until(() => values(mine.value).includes("world"))).toBe(true);
    expect(mine.status()).toBe("current");
    expect(two.client.documents.ref(DOC)).toBe(two.client.documents.ref({ ...DOC }));
    const nowhere = await one.client.documents.open({ ...DOC, column: "title" });
    expect(nowhere.isErr() && nowhere.error.message).toContain("opens no document there");
    (await mine.close()).unwrap();
    (await theirs.close()).unwrap();

    // what is stuck: nothing, read from the device's own reading
    expect(one.client.recovery.list()).toEqual([]);
    expect((await one.client.recovery.run()).isOk()).toBe(true);
    expect((await one.client.recovery.stranded()).unwrap()).toEqual([]);
    expect(one.client.recovery.belowFloor()).toEqual([]);

    await two.close();
    await one.close();
  });

  test("device and browser clients pass the exact approved positions to the recovery view", async () => {
    const held = await copy().hold();
    const mesh = await held.device["~mesh"].opened;
    const accept = spyOn(mesh.recovery, "acceptState");
    const tab = await tabOf(origin(), { hold: async () => held }, "one");
    const peer = issuer.peerId;
    const through = new Map([[peer, parseSeqNum(7).unwrap()]]);
    try {
      expect(await held.device.recovery.acceptState(peer, through)).toBe("nothing-to-accept");
      expect(await tab.client.recovery.acceptState(peer, through)).toBe("nothing-to-accept");
      expect(accept.mock.calls).toEqual([
        [peer, through],
        [peer, through],
      ]);
    } finally {
      accept.mockRestore();
      await tab.close();
    }
  });

  test("the tab holding the copy closes: another is elected and the client goes on by itself", async () => {
    const where = origin();
    const held = copy();
    const one = await tabOf(where, held, "one");
    const two = await tabOf(where, held, "two");
    (await one.client.api.pages.add({ id: "p1", title: "Plan" })).unwrap();
    expect((await two.client.api.pages.list()).unwrap().data).toHaveLength(1);
    expect(two.wire.role()).toBe("follower");
    two.client.presence.cursor().set({ x: 1, y: 1 });
    const doc = (await two.client.documents.open<OpLog>(DOC)).unwrap();
    append(doc.value, "before");
    (await doc.flush()).unwrap();
    const heard: string[] = [];
    two.client.status.subscribe(() => heard.push(two.client.status.get().state));

    await one.close();
    await settle();
    // the second tab's worker holds the copy now: the same rows, read through a new link
    expect(await until(() => two.wire.role() === "leader")).toBe(true);
    expect((await two.client.api.pages.list()).unwrap().data).toEqual([{ id: "p1" }]);
    (await two.client.api.pages.add({ id: "p2", title: "After" })).unwrap();
    expect((await two.client.api.pages.list()).unwrap().data).toHaveLength(2);
    // what this tab had set is said to the new holder, and its open document goes on
    const cursor = two.client.presence.cursor();
    expect(await until(() => cursor.peers().length === 1)).toBe(true);
    expect(values(doc.value)).toContain("before");
    append(doc.value, "after");
    (await doc.flush()).unwrap();
    expect(doc.status()).toBe("current");
    expect(two.client.status.get().state).not.toBe("blocked");
    expect(heard.length).toBeGreaterThan(0);
    (await doc.close()).unwrap();

    // a third tab arrives and finds the second one's copy, with the document as both left it
    const three = await tabOf(where, held, "three");
    const read = (await three.client.documents.open<OpLog>(DOC)).unwrap();
    expect(values(read.value)).toEqual(["before", "after"]);
    (await read.close()).unwrap();
    await three.close();
    await two.close();
  });

  test("what a write's ledger heard as its holder went away is read from the next holder", async () => {
    const where = origin();
    const held = copy();
    let holder: Awaited<ReturnType<typeof held.hold>> | undefined;
    const one = await tabOf(where, { hold: async () => (holder = await held.hold()) }, "one");
    const two = await tabOf(where, held, "two");
    const written = (await two.client.api.pages.add({ id: "p1", title: "Plan" })).unwrap();
    const off = written.subscribe(() => undefined);
    const row = (await holder?.device.writes.get(written.id))?.unwrap();
    const { driver, device } = holder ?? {};
    if (driver === undefined || device === undefined || row === undefined)
      throw new Error("the first tab holds no copy with the write in it");
    await settle();
    expect(written.status().heldBy).toEqual([]);
    // the holder writes down what it heard, and goes away with no tab told
    const { peerId } = (await device["~mesh"].opened).engine;
    const ledger = (await operationStore(driver)).unwrap();
    const first = parseSeqNum(1).unwrap();
    (await ledger.vouch(issuer.peerId, peerId, first, "lineage", 1)).unwrap();
    await one.close();
    expect(await until(() => two.wire.role() === "leader")).toBe(true);
    expect(await until(() => written.status().heldBy.length === 1)).toBe(true);
    off();
    await two.close();
  });

  test("the holder dies after a write was kept and before it said so: the write is answered as kept, once", async () => {
    const where = origin();
    const held = copy();
    const one = await tabOf(where, held, "one");
    // the second tab's write is committed by the first tab's worker, which then dies with the answer
    const two = await tabOf(
      where,
      held,
      "two",
      cutting(
        (posted) => posted.kind === "leave",
        () => one.die(),
      ),
    );
    (await one.client.api.pages.add({ id: "p1", title: "Plan" })).unwrap();
    expect((await two.client.api.pages.list()).unwrap().data).toHaveLength(1);

    // a result, never a rejection; and the write it names is the one the copy holds
    const written = await two.client.api.pages.add({ id: "p2", title: "Kept" });
    expect(written.isOk()).toBe(true);
    expect(await until(() => two.wire.role() === "leader")).toBe(true);
    const rows = (await two.client.api.pages.list()).unwrap().data;
    expect(rows.map((row) => row.id).sort()).toEqual(["p1", "p2"]);
    const kept = written.unwrap();
    expect((await two.client.writes.get(kept.id)).unwrap()?.id).toBe(kept.id);
    await two.close();
  });

  test("the holder dies before a write was kept: the write fails as a value, and making it again writes once", async () => {
    const where = origin();
    const held = copy();
    const one = await tabOf(where, held, "one");
    // the holder dies with the write's statement run and its transaction still open
    const two = await tabOf(
      where,
      held,
      "two",
      cutting(
        (posted) => posted.kind === "sql" && posted.span !== undefined,
        () => one.die(),
      ),
    );
    (await one.client.api.pages.add({ id: "p1", title: "Plan" })).unwrap();
    expect((await two.client.api.pages.list()).unwrap().data).toHaveLength(1);

    const written = await two.client.api.pages.add({ id: "p2", title: "Lost" });
    expect(written.isErr() && written.error._tag).toBe("StoreFailed");
    expect(await until(() => two.wire.role() === "leader")).toBe(true);
    expect((await two.client.api.pages.list()).unwrap().data).toEqual([{ id: "p1" }]);
    // nothing was written, so the same write made again is the first
    (await two.client.api.pages.add({ id: "p2", title: "Lost" })).unwrap();
    const rows = (await two.client.api.pages.list()).unwrap().data;
    expect(rows.map((row) => row.id).sort()).toEqual(["p1", "p2"]);
    await two.close();
  });

  test("a copy that cannot be reached reads `blocked` with the reason, and lifts when it can be", async () => {
    let reachable = false;
    const where = origin();
    const held = copy();
    const tab = await openTab(where, "only", true, (port: WirePort) => {
      void held.hold().then(({ host }) => host.accept(port));
    });
    const wire = openLastingWire({
      open: () =>
        Promise.resolve(
          reachable
            ? tab.mesh.open()
            : Result.err(
                new NoRendezvous({
                  reason: "unsupported",
                  message: "this browser has no SharedWorker",
                }),
              ),
        ),
      mayLift: (failure) => failure instanceof NoRendezvous,
    });
    const client = tabClientOver(options, wire);
    expect(client.status.get().state).toBe("opening");
    expect(await until(() => client.status.get().state === "blocked")).toBe(true);
    expect(client.status.get().message).toBe(
      "This device's copy could not open: this browser has no SharedWorker",
    );
    // the tab holding the copy went away, and this one was elected: it asks again
    reachable = true;
    wire.retry();
    expect(await until(() => client.status.get().state !== "blocked")).toBe(true);
    // signed in on the device, and nothing here connects it to anything
    expect(await until(() => client.status.get().state === "offline")).toBe(true);
    await client.close();
    tab.close();
  });

  test("a worker whose copy is not open yet says what it waits on, and the tab's status reads it", async () => {
    const channel = new MessageChannel();
    const waitingOn =
      "This device has never reached its server, and its copy cannot open until it has once.";
    const say = (payload: string | null): void =>
      channel.port2.postMessage({
        kind: "member",
        member: "opening",
        key: "",
        payload,
      } satisfies MemberPush);
    const wire = openLastingWire({
      open: () => Promise.resolve(Result.ok(linkOver(channel.port1, "leader"))),
      mayLift: () => false,
    });
    const client = tabClientOver(options, wire);
    const heard: string[] = [];
    client.status.subscribe(() => heard.push(client.status.get().message));
    say(null);
    say(waitingOn);
    expect(await until(() => heard.includes(waitingOn))).toBe(true);
    expect(client.status.get()).toMatchObject({ state: "opening", message: waitingOn });
    await client.close();
  });

  test("a worker that cannot open the copy says so: status `blocked`, and a call fails at once", async () => {
    const channel = new MessageChannel();
    const said = "the browser refused this origin a private file system";
    channel.port2.postMessage({
      kind: "member",
      member: "blocked",
      key: "",
      payload: said,
    } satisfies MemberPush);
    const wire = openLastingWire({
      open: () => Promise.resolve(Result.ok(linkOver(channel.port1, "leader"))),
      mayLift: () => false,
    });
    const client = tabClientOver(options, wire);
    client.active.set({ organizationId: "acme" });
    expect(await until(() => client.status.get().state === "blocked")).toBe(true);
    expect(client.status.get().message).toBe(`This device's copy could not open: ${said}`);
    const read = await client.api.pages.list().then(
      (answered) => (answered.isErr() ? answered.error.message : "answered"),
      (cause: Error) => cause.message,
    );
    expect(read).toContain(said);
    const put = await client.files.put(new Uint8Array([1]));
    expect(put.isErr() && put.error.message).toBe(said);
    await client.close();
  });
});
