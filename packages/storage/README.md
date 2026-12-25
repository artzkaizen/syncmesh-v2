# @syncmesh/storage

The `SqlDriver` port, the one SQLite event store every driver runs, the state store beside it,
and `driverTests` — the suite that decides whether something is a driver.

## Bindings that ship with a runtime have an adapter

`@syncmesh/sqlite-node` (`node:sqlite`), `@syncmesh/sqlite-bun` (`bun:sqlite`) and
`@syncmesh/cloudflare-do` (a Durable Object's `ctx.storage.sql`) are the three, and there will
not be a fourth. Each is versioned by the runtime that carries it, so there is no version matrix
underneath it and nothing to release when the binding moves. `adapters/` names _bindings that
come free with a runtime_, not _platforms syncmesh supports_.

## A binding you install is eight lines of your own

`expo-sqlite`, `@op-engineering/op-sqlite` and `better-sqlite3` get no package — a wrapper would
owe you a dependency, a version matrix and a release per release of theirs, and save you this.
`sqliteDriver` already owns everything that is the same in every SQLite driver: booleans and
`Date` bound down to the integers SQLite stores, `BEGIN IMMEDIATE` around `transaction`, the
dialect tag, the promises the port returns. What is left is the four calls your binding spells
its own way.

```ts
import { openStores, sqliteDriver } from "@syncmesh/storage";
import { openDatabaseSync } from "expo-sqlite";

export function expoDriver(file: string) {
  const db = openDatabaseSync(file);
  db.execSync("PRAGMA journal_mode = WAL");
  db.execSync("PRAGMA synchronous = NORMAL");

  return sqliteDriver({
    exec: (sql) => db.execSync(sql),
    run: (sql, params) => void db.runSync(sql, [...params]),
    all: (sql, params) => db.getAllSync(sql, [...params]).map(Object.values),
    close: () => db.closeSync(),
  });
}

const stores = (await openStores(expoDriver("app.db"), { tables })).unwrap();
```

`stores` is what the client takes as its `stores` option; the log, the state and the app's
tables then live in that one file exactly as they do on Node and Bun.

A binding whose calls return promises — a browser's OPFS worker, a remote database — cannot be a
`SqliteBinding` at all. Write the `SqlDriver` yourself and call `bindSqlite(params)` for the
conversion; the rest of the port is four methods.

## Certify it

```ts
import { driverTests } from "@syncmesh/storage/driver-tests";
import { test } from "bun:test";

for (const c of driverTests((name) => Promise.resolve(expoDriver(`${name}.db`))))
  test(c.name, c.run);
```

The suite the three adapters run, shipped for yours: the event log, the state store, compaction,
change capture, the app's tables and the compiled read filter. Reopening the same `name` must
reach the same database, because half the cases close and reopen it. It passes, or the driver
is not one.

## A raw write to a synced table is refused (U5)

Strict capture is on by default. A write to a synced table made outside a captured write would
change the row with no event to carry it, so the device would diverge from every peer without a
word. A guard trigger refuses it instead: `syncmesh: INSERT on synced table notes outside a captured
write would diverge from the log`. Only the mesh's captured writes and the fold's own pass. On
Postgres a `TRUNCATE` is refused too, and `session_replication_role = replica` does not skip the
guard.

This breaks code that wrote synced tables directly: a seed script, a migration that backfills rows,
a `pg_restore --data-only` or a `COPY` (pass `--disable-triggers`). Opt out where that is meant:

```ts
openStores(driver, { tables, strict: false }); // no guard on any table
openStores(driver, { tables, strict: { except: ["imports"] } }); // every table but `imports`
```

`sqlite({ strict })` and `postgres({ strict })` take the same setting. Changing it is no shape
change, so it never renames the state file. A table taken out of `tables` loses its guard at the
next open. The guard catches mistakes, not a hostile writer: a role that sets the capture setting
itself gets past it. A write `except` lets through reaches no peer: use it for a table the mesh
does not sync from this database, never for one it does.

## A table something else writes too (RFC-0025)

A table devices write offline and another service also writes on the authority's database is
**staged**: the guard files an outside write in the staged-changes queue instead of refusing it,
and `stagedChangeSource` hands each sweep of the queue to the CDC bridge, which signs it as the
authority's event. Only the columns the outside writer changed travel, so a device's concurrent
edit to another column survives, and so does a mesh write that landed between two outside writes
to the row. The sweep's stamp is the authority's clock at the sweep, so on a column the outside
writer did change it beats a device's edit that was folded in after the outside write but before
the sweep: real-time order is inverted on that one field, and every peer converges on the outside
value. If another outside write to the row follows that fold in the same sweep, the column
carries the device's value instead, signed again under the authority's stamp. A tenant column
the outside writer changes does not move the row: a staged row's instance is its `_partition`,
and moving a row between tenants is a delete and an insert.

```ts
const stores = (await openStores(driver, { tables, strict: { stage: ["tasks"] } })).unwrap();
const source = stagedChangeSource({ name: "staged", driver: stores.driver, tables });
await startCapture({
  engine,
  source,
  mappings: {
    tasks: {
      collection: schema.tables.tasks,
      // the row's own partition, or one for a row the outside writer inserted
      partition: (row) => {
        const org = scalarText(row.orgId);
        return scalarText(row._partition) ?? (org === undefined ? undefined : `org:${org}`);
      },
    },
  },
});
```

The fold's own writes are not filed, so a sweep never echoes. An outside update that changes a
row's key is filed as a delete of the old key and an insert of the new one. A `TRUNCATE` of a
staged table is still refused on Postgres. On Postgres the filing function runs as the role that
opened the stores (`SECURITY DEFINER`, `search_path` pinned, `EXECUTE` revoked from `PUBLIC`), so
a service whose role may write only the table needs no grant on the `syncmesh` schema or its
queue. One sweeper per database; `source.pending()` is the backlog.
`research/rfcs/0025-external-writers.md` has the three table classes and why the numbering is
safe.

## A damaged log is refused (D39)

The log is the half nothing can recompute, so a page the disk lost is refused as a value rather
than read around:

- `allSince` and `all` answer `StoreFailure("log has a hole: …")` when an author's run is missing
  events below a later one. Holes the log was written with — a scoped catch-up, a withheld run, a
  snapshot join, a parked or late event — are recorded in the log's `gaps` table as each append
  makes them, and read fine. A read that finds a hole looks again with the entries and the gaps
  from one snapshot before it refuses, so an append landing mid-read does not make a sound log
  look torn.
- `verifyLog(driver)` checks the log's pages: `PRAGMA quick_check` on a device's SQLite and on
  each log table of an inline log (a Durable Object, whose workerd allows that one `PRAGMA`),
  `amcheck` on Postgres where the extension is installed and the role may execute the overloads it
  calls, `NoIntegrityCheck` where there is no check to run (a runtime that refuses it).
  `mesh.inspect.verify()` is the same call from a mesh.
- `openStores` runs that check once when the last session over the log did not end in
  `Stores.close()` or `Stores.markClean()`. Call `markClean()` when you keep the connection open
  past the stores, or every launch after looks like one after a crash. `Stores.markOpen()` marks
  it open again without the check: a mesh marks the session clean when the app goes to the
  background and open when it comes back (D39), so an app killed in the background or a closed
  tab is not taken for a crash. A clean mark holds only until the next write through the stores
  (`atomic`, or any writing method of `events`, `state` or `docs`, compaction and eviction
  included), which marks the session open first. `Stores.beforeWrite()` is that step on its own:
  `operationStore(stores.driver, { beforeWrite: stores.beforeWrite })` runs it before each ledger
  write, since the ledger lives in the log's file, and a statement you run on `Stores.driver`
  yourself, outside `atomic`, is covered when you await it first. `rowSync.acknowledge` does not
  run it: it writes the `acked` watermark in the state file, not the log the check reads.
- The refusal's cause is `LogTorn { runs }` (`tornRuns` in `@syncmesh/engine`): the runs a peer
  would have to send again. A mesh raises them as `$recovery.torn()` and rejoins from a linked peer
  that holds them by itself.

## Document and derived columns in the app's tables (RFC-0023)

A document column (`merge: { content: loro }`) and a column derived from one
(`derive: { title: from("content", …) }`) are real columns of the app's table, but neither is a
value the fold carries:

- The projection never writes them. A derived column is set by `StateStore.derive(rows)`, an
  `UPDATE` of the row the fold already wrote, which the document runtime calls after each flush
  and with each materialisation. A row that is not there yet is left alone.
- Capture never carries them, and a transaction that sets one is refused with `DocColumnWrite`
  and rolled back. Every replica computes its own derived values from its own document, so a
  value the app wrote would never reach anyone else. An `INSERT` that leaves them out is no
  write to them, even where the app's own migration gave one a SQL `DEFAULT`: capture compares
  an inserted row's guarded columns with their defaults, not with null. A row inserted and
  then updated, or deleted and inserted again, in one transaction is judged the same way, as an
  insert.
- Neither is a kernel cell, so neither is in a digest, a snapshot page or an event.

Changing a derive function changes no table shape, so `schemaName` keeps the state file and
the next flush or materialisation writes the new values.

## Serving `sync: "window"` reads from Postgres (D43)

A `sync: "window"` table stays on the server, and `servedReads` (in `@syncmesh/procedures`) runs a
device's `query` procedure against it, a page at a time. Postgres bounds those reads, not only
the procedure: each one runs as a **read role** that may `SELECT` the served tables and nothing
else, with each table's read rule as its row-level policy. Two pieces put that in place:
`servedReadDdl` in a migration, and a login of its own for the reads.

**Why a login of its own.** A transaction can always go back to the role it logged in as
(`set_config('role', 'none', true)`, inside any statement). If served reads ran on the app's own
connection, a `sql` fragment could switch back to the app and read what the app reads. So the
reads connect as a login that holds the read role and nothing else; going back to it gains
nothing. The DDL refuses a login that owns a table, is granted one, or holds another role, and
`enter` checks again on every read: a login with the privileges of any role besides itself and
the read role (`pg_read_all_data`, or an app role granted to the read role), one that owns or
was granted anything in the database, or a read role granted a table the DDL does not serve, is
refused before a statement of the handler's runs.

**Who the reader is.** The policies do not read a setting, since a fragment can set any setting
too. Each served read calls `syncmesh_served.enter(…)` first, which writes the principal into an
unlogged table, then turns the transaction read-only. The row is never committed, only that
transaction sees it, and once the transaction is read-only nothing can write another.

### Once, as a role that may create roles

```sql
CREATE ROLE syncmesh_reads LOGIN PASSWORD '…';
-- only when the migrator below may not create roles (then pass createRole: false):
CREATE ROLE syncmesh_reader NOLOGIN;
GRANT syncmesh_reader TO syncmesh_reads;
```

### In a migration, as the tables' owner

Run it after every change to the served tables or their rules. It is idempotent: a table that
lost its rule or its `sync: "window"` loses the role's grant and policies.

```ts
import { servedReadDdl } from "@syncmesh/storage";
import { schema } from "./schema";

export async function up(sql: postgres.Sql) {
  for (const statement of servedReadDdl(schema, {
    role: "syncmesh_reader",
    grantTo: "syncmesh_reads",
  }))
    await sql.unsafe(statement);
}
```

The migrator needs `CREATE` on the database (for the `syncmesh_served` schema) and must own the
served tables (for their policies). A migrator without `CREATEROLE` is told which statement to
have someone else run.

The rule's policy is restrictive, so a policy of yours that is open to `PUBLIC` does not widen
what the read role sees. A table that had no row-level security gets an open policy for every
other role, so turning it on changes nothing for the app. `rlsDdl` (`createServer({ storage: postgres({ driver, rls: true }) })`)
drops that open policy when it installs the app's own, so the two run in either order.

A served table with a column rule (`fields`) is read through a view the DDL makes in
`syncmesh_served` (`"syncmesh_served"."read:mail"` for `mail`), with `security_barrier`: its rows
are the ones the read rule admits, and each ruled column reads `NULL` where its rule refuses.
The read role may `SELECT` the view, and of the table only the columns no rule hides, so a `sql`
fragment that names a hidden column of the table is `permission denied`. The DDL rebuilds the
view from the table's columns each time it runs, so run it after a column changes, and drops it
when the table loses its last ruled column.

### In the server

```ts
import { servedReads } from "@syncmesh/procedures";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

// the app's own Drizzle stays as it is; the reads get a pool of their own
const reads = drizzle({ client: postgres(process.env.SYNCMESH_READS_URL) });

const source = servedReads({
  router,
  schema,
  db: reads,
  principal, // from your auth, for this socket
  self,
  onCommit: feed.onCommit,
  onFeed: feed.onFeed,
  readRole: "syncmesh_reader",
});
```

Each read is a transaction that is rolled back. A statement runs at most `timeout` (5 seconds by
default), and a pass of N reads that is still running after `timeout × (N + 1)` is cancelled with
postgres.js's `query.cancel()`, over a socket of its own, so a pool of one or a full pool still
cancels it. `db` must be a postgres.js Drizzle (`drizzle-orm/postgres-js`). Each read ends with a
rollback to before the reads, so what one read set or broke the next does not inherit. A table the role
may not read, or that does not exist, is retried for `grace` (1 minute by default, for a deploy
whose migration has not run yet), then refused. A handler's `db` is for its read: one it keeps
is refused once the read's rows are in.

**What a read costs the database.** Writing the principal's row assigns a transaction id: one per
pass of reads (a socket's re-reads share one pass), and one dead row in the unlogged
`syncmesh_served.principal` for autovacuum. So served reads need a primary, not a hot standby,
and their login must not have `default_transaction_read_only = on`.

### What the read role can still do

- **Run a `SECURITY DEFINER` function.** It runs as its owner, past every policy. Postgres grants
  `EXECUTE` to `PUBLIC` by default, and the DDL cannot take that back from one role, so it raises
  a `WARNING` naming each such function the role can run. Revoke `EXECUTE` from `PUBLIC` and grant
  it to the roles that call it.
- **Read a table granted to `PUBLIC`.** Every role holds what `PUBLIC` holds, and no role can give
  it back, so the DDL raises a `WARNING` naming each table or view the role can read that the
  manifest does not serve. Revoke `SELECT` from `PUBLIC` and grant it to the roles that read it.
  The DDL looks when it runs; a read does not look again.
- **Change a setting** such as `statement_timeout` for the statements after its own. The pass's
  own deadline (above) still cancels it, and the change ends with the read. A session advisory
  lock it takes is let go before the rollback, and session settings, transaction-scoped locks
  and `pg_notify` end with it.
- **See how big a served table is.** `pg_class.reltuples` and the `pg_stat_*` views are
  readable by every role, so a read can see roughly how many rows a table holds, everyone's
  together. It sees no row it may not read.
- **See and end the other served reads.** They all log in as one login, so a read can see their
  SQL in `pg_stat_activity` (never their values, which Drizzle binds) and `pg_terminate_backend`
  them. Revoke `EXECUTE` on `pg_terminate_backend` and `pg_cancel_backend` from `PUBLIC` if that
  matters to you; the deadline needs neither, as it sends a cancel request of its own. A read whose backend is ended mid-transaction is worse
  than failed: postgres.js 3.4.9 writes its `ROLLBACK` to the closed socket inside a
  `setImmediate`, which throws outside every promise, an uncaught exception the process dies
  of unless the host handles `uncaughtException`.
