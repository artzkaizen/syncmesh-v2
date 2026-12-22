import type { StoredEvent } from "@syncmesh/engine";
import type {
  CellValue,
  ColumnName,
  PartitionKey,
  Procedure,
  Row,
  RowKey,
  TableName,
} from "@syncmesh/kernel";
import type { DocumentAdapter } from "@syncmesh/schema";
import type { Identity } from "@syncmesh/wire";

import { postgres } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { OPLOG_ID, append, oplog, type OpLog } from "@syncmesh/docs/testing";
import { createEngine, createMemoryEventStore } from "@syncmesh/engine";
import { createHlcClock, parsePartitionKey } from "@syncmesh/kernel";
import { bunSqlDriver, holdBunSqlConnection, openOwnerSession } from "@syncmesh/postgres";
import { drizzleTable, partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant, signEvent } from "@syncmesh/wire";
import { SQL } from "bun";
import { bytea, pgTable, text } from "drizzle-orm/pg-core";

/**
 * What the one-copy benches share (plan/api-redesign.md, 15.1, trials T4 and T5): a schema with
 * one table in an organization, a server whose only store is a Postgres database made for the
 * run, and devices that write signed events as a phone would.
 *
 * @module
 */

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- bench fixtures: the table, a key and a procedure label under their branded names */
export const NOTES = "notes" as TableName;
export const PAGES = "pages" as TableName;
const CONTENT = "content" as ColumnName;
const WRITE = "notes.write" as Procedure;
const key = (id: string) => id as RowKey;
const row = (values: Readonly<Record<string, CellValue>>): Row =>
  new Map(Object.entries(values).map(([name, value]) => [name as ColumnName, value]));
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const org = partition("org", { roles: ranked("member") });

/** The table with a document column, as the app's own database declares it. */
const pages = pgTable("pages", {
  id: text().primaryKey(),
  ownerId: text(),
  content: bytea(),
});

/**
 * Two synced tables, each with a rule that reads the row it lands on: only its owner may change
 * it. `pages` has a document column, so a row of it has a document log beside it.
 */
export const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), title: t.text(), ownerId: t.text(), n: t.integer() },
      partition: org,
      allow: ({ owner, role }) => ({ insert: role("member"), $default: owner("ownerId") }),
    },
    pages: drizzleTable(pages, {
      partition: org,
      merge: { content: { id: "oplog@1" } satisfies DocumentAdapter<OpLog> },
      allow: ({ owner, role }) => ({ insert: role("member"), $default: owner("ownerId") }),
    }),
  },
});

/** Two consecutive flushes of one document. Each edit has its own operation number. */
function pageUpdates() {
  const adapter = oplog();
  const doc = adapter.create(1n);
  const write = (word: string) => {
    const before = adapter.version(doc);
    append(doc, word);
    return adapter.since(doc, before).unwrap();
  };
  return { first: write("first"), edit: write("again") };
}
const { first: FIRST, edit: EDIT } = pageUpdates();

export const organization = (n: number): PartitionKey =>
  parsePartitionKey(`org:o${String(n)}`).unwrap();

/** A key per number: the number itself in the seed's first four bytes, so no two share one. */
const identity = (n: number): Identity => {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 1) % 256);
  new DataView(seed.buffer).setUint32(0, n);
  return createIdentity(seed).unwrap();
};

export const ISSUER = identity(9_999);
export const SERVER = identity(9_998);

/** The Postgres server the benches run on, or a stop: these numbers are about a real server. */
export const serverUrl = (): string => {
  const url = Bun.env["SYNCMESH_PG_URL"] ?? "";
  if (url === "") throw new Error("the one-copy benches need a Postgres server at SYNCMESH_PG_URL");
  return url;
};

const urlOf = (database: string): string => {
  const at = new URL(serverUrl());
  at.pathname = `/${database}`;
  return at.toString();
};

export const createDatabase = async (database: string): Promise<void> => {
  const admin = new SQL(serverUrl());
  await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE "${database}"`);
  await admin.close();
};

export const dropDatabase = async (database: string): Promise<void> => {
  const admin = new SQL(serverUrl());
  await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.close();
};

/**
 * One run of the process that owns a database, as `createServer` takes the lock for one: every
 * write of its driver is checked against it.
 */
const ownRun = async (sql: SQL) => {
  const held = await holdBunSqlConnection(sql);
  const session = await openOwnerSession(held);
  const run = { run: crypto.randomUUID(), key: "00".repeat(32) };
  if (!(await session.take(run))) throw new Error("another process owns this bench's database");
  // the devices are in this process too, and hand it twenty thousand signatures to check in one
  // go: that is ten seconds in which nothing is said on the lock's connection
  await held.ask("SET idle_session_timeout = 0");
  const onEnded = (why: Error): void => {
    throw why;
  };
  return { owned: { id: run.run, onEnded }, release: session.release };
};

/**
 * A server over one database: the node that judges and stores, opened exactly as `createServer`
 * opens one whose database is its only store: the log by room, rows read as a batch needs them,
 * and every write checked against its run. `BENCH_UNCHECKED=1` leaves the check out, to measure
 * what it costs.
 */
export async function openServer(database: string) {
  const sql = new SQL(urlOf(database));
  const own = Bun.env["BENCH_UNCHECKED"] === "1" ? undefined : await ownRun(sql);
  const driver = bunSqlDriver(sql, own?.owned);
  const mesh = (
    await createMesh({
      schema,
      identity: SERVER,
      storage: postgres({ driver, oneCopy: true }),
      trust: { issuer: ISSUER.peerId, issuerKey: ISSUER },
      // the document runtime a server runs: it opens, materialises and checkpoints by key
      documents: { adapters: [oplog()] },
      log: () => undefined,
    })
  ).unwrap();
  return {
    mesh,
    driver,
    sql,
    close: async () => {
      await mesh.stop();
      await own?.release();
      await sql.close();
    },
  };
}

/** A device of one organization: its key, its grant from the issuer, and the events it writes. */
export function createDevice(n: number, org: PartitionKey) {
  const self = identity(n);
  const account = `acct_${String(n)}`;
  const grant = issueGrant(ISSUER, {
    account,
    device: self.peerId,
    role: "member",
    partitions: [org],
    validFor: Temporal.Duration.from({ days: 30 }),
    now: Temporal.Now.instant(),
  });
  let ms = Temporal.Now.instant().epochMilliseconds;
  const engine = createEngine({
    peerId: self.peerId,
    clock: createHlcClock({ now: () => Temporal.Instant.fromEpochMilliseconds(ms++) }),
    store: createMemoryEventStore(),
    merge: schema.merge,
    docs: new Map([[PAGES, new Map([[CONTENT, OPLOG_ID]])]]),
  });
  const signed = (event: Parameters<typeof signEvent>[0]) => {
    const { core, sig, wire } = signEvent(event, self);
    return { entry: { event, core, sig } satisfies StoredEvent, wire };
  };
  const id = (at: number): string => `${String(org)}-${String(n)}-${String(at)}`;
  /** One signed event that inserts `rows` rows, each its own: what a device hands a room. */
  const write = async (first: number, rows = 1) => {
    const event = (
      await engine.mutate(
        WRITE,
        (tx) => {
          for (let at = first; at < first + rows; at += 1)
            tx.insert(
              NOTES,
              key(id(at)),
              row({ id: id(at), title: `note ${String(at)}`, ownerId: account, n: at }),
            );
        },
        { partition: org },
      )
    ).unwrap();
    return signed(event);
  };
  /** One signed event that changes one row this device wrote: a rule reads the row it lands on. */
  const retitle = async (at: number) => {
    const event = (
      await engine.mutate(
        WRITE,
        (tx) => tx.update(NOTES, key(id(at)), row({ title: `note ${String(at)}, again` })),
        { partition: org },
      )
    ).unwrap();
    return signed(event);
  };
  const page = (at: number): string => `${String(org)}-${String(n)}-p${String(at)}`;
  const edit = (bytes: Uint8Array) => ({ column: CONTENT, adapter: OPLOG_ID, update: { bytes } });
  /** One signed event that inserts `rows` pages and writes the first update of each one's document. */
  const writePages = async (first: number, rows = 1) => {
    const event = (
      await engine.mutate(
        WRITE,
        (tx) => {
          for (let at = first; at < first + rows; at += 1) {
            tx.insert(PAGES, key(page(at)), row({ id: page(at), ownerId: account }));
            tx.doc(PAGES, key(page(at)), edit(FIRST));
          }
        },
        { partition: org },
      )
    ).unwrap();
    return signed(event);
  };
  /** One signed event that edits the document of a page this device wrote. */
  const editPage = async (at: number) => {
    const event = (
      await engine.mutate(WRITE, (tx) => tx.doc(PAGES, key(page(at)), edit(EDIT)), {
        partition: org,
      })
    ).unwrap();
    return signed(event);
  };
  return { peerId: self.peerId, grant, write, retitle, writePages, editPage, page };
}
