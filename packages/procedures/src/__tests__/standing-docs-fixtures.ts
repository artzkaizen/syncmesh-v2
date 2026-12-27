import type { DocumentAdapter as RuntimeAdapter } from "@syncmesh/docs";
import type { Identity } from "@syncmesh/wire";

import { sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { append, oplog, values, type OpLog } from "@syncmesh/docs/testing";
import { parsePartitionKey, type Procedure, type RowKey } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { loro } from "@syncmesh/loro";
import { createRelayHost, hostDial, relayTransport } from "@syncmesh/relay";
import { panic } from "@syncmesh/result";
import {
  drizzleTable,
  from,
  partition,
  ranked,
  syncSchema,
  type DocumentAdapter,
} from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { blob, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { openOneCopy, standingDocs } from "../one-copy.js";

/**
 * A server whose database is its only store, with a table that has a document column, and the
 * devices of its room (plan/api-redesign.md, 15.1 part 7): what the tests of documents in rows
 * as they stand are built from. One kit per document adapter, so each test runs on both.
 */

/** A document adapter with the one edit and the one read a test makes through it. */
export interface Kit<D> {
  /** The adapter's id, as a schema names it on the column. */
  readonly name: DocumentAdapter<D>["id"];
  readonly adapter: () => RuntimeAdapter<D>;
  readonly write: (doc: D, word: string) => void;
  /** The document's words, in an order every holder of the same updates reads. */
  readonly read: (doc: D) => readonly string[];
}

const oplogKit: Kit<OpLog> = {
  name: "oplog@1",
  adapter: () => oplog(),
  write: (doc, word) => append(doc, word),
  read: (doc) => [...values(doc)].sort(),
};

type LoroDoc = ReturnType<ReturnType<typeof loro>["create"]>;

const loroKit: Kit<LoroDoc> = {
  name: "loro@1",
  adapter: () => loro(),
  write: (doc, word) => {
    doc.getMap("words").set(word, true);
    doc.commit();
  },
  read: (doc) => Object.keys(doc.getMap("words").toJSON()).sort(),
};

// oxlint-disable-next-line typescript/no-explicit-any -- the kits are of two libraries' documents; each test names neither
export const KITS: readonly Kit<any>[] = [oplogKit, loroKit];

export const SERVER = createIdentity(seed(90)).unwrap();
export const W1 = parsePartitionKey("workspace:w1").unwrap();
const HOUR = Temporal.Duration.from({ hours: 1 });
const FAST = {
  idle: Temporal.Duration.from({ milliseconds: 2 }),
  max: Temporal.Duration.from({ milliseconds: 10 }),
};
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixture names; naming rules are not under test */
const CREATE = "notes.create" as Procedure;
export const rowKey = (id: string) => id as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

export const until = async (check: () => boolean | Promise<boolean>, ms = 4000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await Bun.sleep(5);
  return check();
};

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  title: text().notNull().default(""),
  content: blob({ mode: "buffer" }),
});

/** The schema of one kit: notes in a workspace, whose `content` several people edit at once. */
const schemaOf = <D>(kit: Kit<D>) =>
  syncSchema({
    tables: {
      notes: drizzleTable(notes, {
        partition: partition("workspace", { roles: ranked("editor", "viewer") }),
        merge: { content: { id: kit.name } satisfies DocumentAdapter<D> },
        derive: { title: from("content", (doc: D) => kit.read(doc).join(" ")) },
        allow: ({ allow, role }) => ({ $default: allow, update: role("editor") }),
      }),
    },
  });

/** How long the server's rooms keep an event before a sweep takes it. */
const KEPT = Temporal.Duration.from({ milliseconds: 30 });

/** A one-copy server with its document runtime, and the room of `W1` over its log. */
export async function startServer<D>(kit: Kit<D>, runtime = true, path = ":memory:") {
  const schema = schemaOf(kit);
  const driver = bunSqliteDriver(path);
  const trust = { issuer: SERVER.peerId, authority: SERVER.peerId };
  const documents = { adapters: [kit.adapter()], pacing: FAST };
  const mesh = (
    await createMesh({
      schema,
      identity: SERVER,
      storage: sqlite({ driver, oneCopy: true }),
      trust: { ...trust, issuerKey: SERVER },
      ...(runtime && { documents }),
    })
  ).unwrap();
  const { log } = mesh.engine;
  const oneCopy = await openOneCopy({
    driver,
    engine: mesh.engine,
    log,
    identity: SERVER,
    grants: mesh.grants,
    now: () => Temporal.Now.instant(),
    docs: standingDocs(new Set(schema.docs?.keys()), mesh.docs, SERVER, log),
  });
  const host = createRelayHost({
    openRoomStore: (name) => oneCopy.openRoomStore(name),
    posture: { trust: { issuers: [SERVER.peerId] } },
    retention: { keepEventsFor: KEPT },
  });
  const room = String(W1);
  (
    await mesh.transports.add(
      relayTransport({
        dial: hostDial(host, room),
        name: `custody:${room}`,
        holds: { cursors: () => oneCopy.runs(room) },
      }),
    )
  ).unwrap();
  const { name: table, columnNames } = schema.tables.notes;
  const address = (id: string) => ({ table, key: rowKey(id), column: columnNames.content });
  /** Access for one device, as the wire it registers. */
  const access = (device: Identity, role = "editor") =>
    mesh.grants
      .issue({ device: device.peerId, account: "a", role, partitions: [W1], validFor: HOUR })
      .unwrap();
  const own = access(SERVER);

  /** A node's words of one note, read from a replica opened and closed for the read. */
  const wordsOn = async (node: Pick<typeof mesh, "docs">, id: string) => {
    const docs = node.docs ?? panic("this node runs no document runtime");
    const opened = await docs.open<D>(address(id));
    if (opened.isErr()) return undefined;
    const words = kit.read(opened.value.value);
    await opened.value.close();
    return words;
  };
  /** Writes one word into a note's document on `node`, as one doc change. */
  const writeOn = async (node: Pick<typeof mesh, "docs">, id: string, word: string) => {
    const docs = node.docs ?? panic("this node runs no document runtime");
    const opened = (await docs.open<D>(address(id))).unwrap();
    kit.write(opened.value, word);
    const flushed = await opened.flush();
    await opened.close();
    return flushed;
  };

  /** A device of the room, holding `wires`; with `adapter` false it runs no document runtime. */
  const join = async (n: number, wires?: readonly Uint8Array[], adapter = true) => {
    const identity = createIdentity(seed(n)).unwrap();
    const device = (
      await createMesh({
        schema,
        identity,
        trust,
        storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
        ...(adapter && { documents }),
      })
    ).unwrap();
    for (const wire of wires ?? [own, access(identity)]) device.grants.register(wire).unwrap();
    let dials = 0;
    let link: ReturnType<typeof relayTransport> | undefined;
    const online = async () => {
      dials += 1;
      link = relayTransport({
        dial: hostDial(host, room),
        reconnectMs: 20,
        name: `server:${String(dials)}`,
      });
      (await device.transports.add(link)).unwrap();
    };
    await online();
    return {
      mesh: device,
      identity,
      /** Takes the device out of reach of the server: what it writes meanwhile stays with it. */
      offline: async () => {
        await link?.stop();
        link = undefined;
      },
      online,
      /** Whether the note itself has arrived: a document opens, empty, over a row that has not. */
      holds: (id: string) => device.engine.row(table, rowKey(id)) !== undefined,
      words: (id: string) => wordsOn(device, id),
      write: (id: string, word: string) => writeOn(device, id, word),
      create: (id: string) =>
        device.engine.mutate(
          CREATE,
          (tx) => tx.insert(table, rowKey(id), new Map([[columnNames.id, id]])),
          {
            partition: W1,
          },
        ),
      title: async (id: string) =>
        (await device.query?.(`SELECT title FROM notes WHERE id = '${id}'`))?.[0]?.[0],
    };
  };

  const count = async (sql: string) => Number((await driver.all(sql))[0]?.[0]);
  return {
    kit,
    mesh,
    host,
    access,
    own,
    join,
    address,
    holds: (id: string) => mesh.engine.read(() => mesh.engine.row(table, rowKey(id)) !== undefined),
    words: (id: string) => wordsOn(mesh, id),
    write: (id: string, word: string) => writeOn(mesh, id, word),
    /** The events the server's log still holds. */
    stored: () => count("SELECT COUNT(*) FROM syncmesh.events WHERE local = 0"),
    /** The document updates no snapshot holds. */
    uncovered: () => count("SELECT COUNT(*) FROM syncmesh_doc_log WHERE state <> 'covered'"),
    /**
     * Lets every event stored so far pass the history kept, and sweeps the room: one pass marks
     * what the room holds now, and the pass after the wait takes what was under that mark.
     */
    trim: async () => {
      const held = await host.acquire(room);
      await held.room.sweep();
      await Bun.sleep(40);
      await held.room.sweep();
      held.release();
    },
    stop: async () => {
      await mesh.stop();
      await host.close();
      oneCopy.close();
      await driver.close?.();
    },
  };
}

export type Server<D> = Awaited<ReturnType<typeof startServer<D>>>;
export type Device<D> = Awaited<ReturnType<Server<D>["join"]>>;
