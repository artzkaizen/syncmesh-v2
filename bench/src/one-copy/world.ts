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
import type { Identity } from "@syncmesh/wire";

import { postgres } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { createEngine, createMemoryEventStore } from "@syncmesh/engine";
import { createHlcClock, parsePartitionKey } from "@syncmesh/kernel";
import { bunSqlDriver } from "@syncmesh/postgres";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant, signEvent } from "@syncmesh/wire";
import { SQL } from "bun";

/**
 * What the one-copy benches share (plan/api-redesign.md, 15.1, trials T4 and T5): a schema with
 * one table in an organization, a server whose only store is a Postgres database made for the
 * run, and devices that write signed events as a phone would.
 *
 * @module
 */

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- bench fixtures: the table, a key and a procedure label under their branded names */
export const NOTES = "notes" as TableName;
const WRITE = "notes.write" as Procedure;
const key = (id: string) => id as RowKey;
const row = (values: Readonly<Record<string, CellValue>>): Row =>
  new Map(Object.entries(values).map(([name, value]) => [name as ColumnName, value]));
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const org = partition("org", { roles: ranked("member") });

/** One synced table, with a rule that reads the row it lands on: only its owner may change it. */
export const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), title: t.text(), ownerId: t.text(), n: t.integer() },
      partition: org,
      allow: ({ owner, role }) => ({ insert: role("member"), $default: owner("ownerId") }),
    },
  },
});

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
 * A server over one database: the node that judges and stores, opened exactly as `createServer`
 * opens one whose database is its only store: the log by room, rows read as a batch needs them.
 */
export async function openServer(database: string) {
  const sql = new SQL(urlOf(database));
  const driver = bunSqlDriver(sql);
  const mesh = (
    await createMesh({
      schema,
      identity: SERVER,
      storage: postgres({ driver, oneCopy: true }),
      trust: { issuer: ISSUER.peerId, issuerKey: ISSUER },
      log: () => undefined,
    })
  ).unwrap();
  return {
    mesh,
    driver,
    sql,
    close: async () => {
      await mesh.stop();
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
  return { peerId: self.peerId, grant, write, retitle };
}
