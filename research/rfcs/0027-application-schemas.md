# Application schemas across PostgreSQL and SQLite

Nine Yards stores customer tickets in `support.messages` and internal conversations in
`chat.messages`. Both can have row `1`. The table selects the rules and the row history.
A workspace selects the replicated data a device holds. A SQL schema alone gives no isolation
between devices that hold the same workspace.

Run `bun run --cwd examples nine-yards` from the repository root. The [complete example](../../examples/src/nine-yards.ts)
enrolls Alice, writes both rows offline and prints `Support Track order` and `Chat Call courier`.
The example closes the session, client and in-memory database. Its two temporary keys stand
in for a trusted backend issuer and a device key.

## Start with an existing Drizzle schema

In this self-contained version the first three declarations stand in for imports from
Nine Yards' PostgreSQL model. Each table needs fresh column builders. The application chooses
the tables to include and the minimum role for each one. The role ladder gives admins the
rights of agents too.

```ts
import { sqliteReplica } from "@syncmesh/drizzle";
import { drizzleTable, ladder, partition, syncSchema } from "@syncmesh/schema";
import { pgSchema, text } from "drizzle-orm/pg-core";

const fields = () => ({ id: text().primaryKey(), body: text().notNull() });
const tickets = pgSchema("support").table("messages", fields());
const conversations = pgSchema("chat").table("messages", fields());
const workspace = partition("workspace", { roles: ladder("admin", "agent") });

const schema = syncSchema({
  tables: {
    tickets: drizzleTable(tickets, {
      partition: workspace,
      allow: ({ role }) => ({ $default: role("agent") }),
    }),
    conversations: drizzleTable(conversations, {
      partition: workspace,
      allow: ({ role }) => ({ $default: role("admin") }),
    }),
  },
});

const supportOnDevice = sqliteReplica(schema.support.messages);
const chatOnDevice = sqliteReplica(schema.chat.messages);
```

Pass `schema` to the client and the authority. Use `tickets` and `conversations` in
PostgreSQL queries. Use `supportOnDevice` and `chatOnDevice` in SQLite queries. The
[runnable client](../../examples/src/nine-yards.ts) shows where those queries run.
The two keys under `tables` are TypeScript accessors. Renaming one has no effect on a
qualified table's identity. `schema.tables.tickets` and `schema.support.messages` reference
the same manifest table. Use the original Drizzle definition during registration. When
joining two sources named `messages`, give one a query alias with Drizzle's `alias`.

## Start with native Syncmesh entries

This alternative builds the same two tables with no dependency on a PostgreSQL model.

```ts
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";

const workspace = partition("workspace", { roles: ladder("admin", "agent") });
const columns = { id: t.text().primaryKey(), body: t.text() };
const schema = syncSchema({
  schemas: {
    support: {
      messages: {
        columns,
        partition: workspace,
        allow: ({ role }) => ({ $default: role("agent") }),
      },
    },
    chat: {
      messages: {
        columns,
        partition: workspace,
        allow: ({ role }) => ({ $default: role("admin") }),
      },
    },
  },
});
```

The same `schema.support.messages` and `schema.chat.messages` work here. A group can also
be a module. For example, move the contents of `support` into a module that exports only
`messages`, and import it as `import * as support from "./support.js"`. Share the same
partition object across modules. If a separate identity module exports its explicitly
selected entries, the combined call is `syncSchema({ schemas: { identity, support, chat } })`.
Keep helpers out of those exports. Each export in a group is interpreted as a table entry.
A Drizzle entry in a group must match both group and table exactly.

## Names and compatibility

| Declaration | PostgreSQL relation | SQLite in main | Signed table ID |
| --- | --- | --- | --- |
| Flat messages or public.messages | "public"."messages" | messages | messages |
| support.messages | "support"."messages" | support__messages | support__messages |
| chat.messages | "chat"."messages" | chat__messages | chat__messages |
| Legacy flat support__messages | "public"."support__messages" | support__messages | support__messages |

The last row and the support row are mutually exclusive. Syncmesh derives the names.
Application code never needs to construct the ID. In particular, a legacy double underscore
has no special meaning in a flat declaration. Non-public schema names cannot end in an
underscore or contain a double underscore. The first double underscore in a generated ID
therefore has one possible position. Tables may contain double underscores.

- Names use lowercase ASCII letters, digits and underscores and must start with a letter.
  Dots inside either identifier and SQLite's reserved `sqlite_` table prefix are refused
  for grouped declarations. An explicit public table may use at most 63 bytes. Existing
  flat declarations keep the original parser. Keep existing PostgreSQL identifiers within
  its limits when moving a legacy SQLite-only application to PostgreSQL.
- A non-public ID including the separator may use at most 54 bytes. That leaves nine bytes
  for PostgreSQL's longest capture trigger prefix. Overlong names fail at definition time.
- Schema names starting with `pg_` or `sqlite_` are reserved. Other reserved names are
  `syncmesh`, `syncmesh_served`, `information_schema`, `main`, `temp`, `tables`, `entries`,
  `presence`, `reserved`, `merge`, `docs`, `kinds`, `dropped`, `then`, `constructor` and
  `prototype`. Keep the `syncmesh_` prefix free for internal tables in SQLite main.
- The shipped and portable v1 formats add an optional `relation` only for non-public tables.
  Signed events, row keys, merge rules and portable table maps still use a flat ID.
  Older readers that ignore the extra metadata can validate the same IDs with a matching
  manifest. A [shared fixture](../../conformance/application-tables.json) checks that the
  Rust validator sees the same two IDs with and without the SQL metadata.
  A PostgreSQL materializer must understand the new relation metadata before
  it can host named schemas. An older client missing a table needs a schema update.
- PostgreSQL quotes the two identifiers separately. Device application tables stay in
  SQLite main. The log still lives in PostgreSQL's syncmesh schema, SQLite's attached
  syncmesh database, or prefixed tables for inline SQLite.

## Permissions and changes

Only entries explicitly marked `sync: "window"` with an allow block can be served.
Use `servedReadDdl` to install the read role and policies with the application's actual
PostgreSQL schema. The server matches the original qualified source even through an alias.
A bare source resolves only to the declared public table. A different schema cannot borrow
a rule. The served query explicitly names the relation, even if the login's search path
would resolve a different table. Use a dedicated read login with no extra privileges.

For replication, different read rules in the same partition can hide rows from a protected
view. A device with raw access can still inspect its local log. If agents must never possess
chat data, use a separately authorized partition or a served window. Revocation cuts off
future access under the [workspace lifecycle](../foundations/README.md).

For logical replication, pass the selected collection and each source row's partition
resolver to `changeMappings` from `@syncmesh/cdc`. Use the returned map for capture and
its keys for the publication. The [PostgreSQL contract](../../adapters/postgres/src/__tests__/replication.test.ts)
publishes two real relations, snapshots both, then updates one and deletes the other in
one transaction. For staged writers, select tables with their manifest `.name` values
in the guard's `stage` list. The sweeper converts the internal IDs back to the same
source names that `changeMappings` uses. Choose one writer path per table to avoid
capturing the same write twice.

## Upgrade without changing history

1. Save the last shipped manifest and back up the log and derived state together. Keep
   existing flat tables under `tables` or move ordinary public definitions to `schemas.public`.
   Confirm the shipped output is unchanged before rollout. Do not infer a migration from a
   prefix on a legacy name.
2. Run `checkEvolution` with that saved manifest and the new schema. A reused ID with
   a different relation is a rejected move. Duplicate declarations and reuse of dropped
   IDs also fail. Stores pin potentially ambiguous bindings in existing log metadata
   and check pre-upgrade installed DDL on open. Keep the shipped manifest as the record
   of older removals, including tables absent from the last installed DDL.
3. For an actual move, choose an unused identity, bump the schema version, prepare
   the target schemas and permissions, deploy readers, then backfill through an authorized
   writer. If the desired ID belongs to an existing flat table, keep that binding or
   choose a different target name. Syncmesh performs no automatic rename or data copy.
4. Drain offline writers, verify row counts, access rules, publication coverage and replay,
   then retire and eventually drop the old ID using the normal schema lifecycle. Never
   rewrite signed events. A compacted store may require a verified snapshot or a fresh
   join before replacing its derived file.

## Reproduce

Run these commands from the repository root with Bun and PostgreSQL 17 or 18 tools on PATH.
Each shell invocation starts and removes its own private cluster.

```sh
bun run --cwd examples nine-yards
bun --conditions=@syncmesh/source test packages/schema/src/__tests__/relations.test.ts packages/drizzle/src/__tests__/replica.test.ts packages/storage/src/__tests__/schema-name.test.ts
cargo test -p syncmesh-client --all-features --test validator postgres_relations_preserve_portable_table_ids
sh bench/src/foundations/postgres.sh schemas
sh bench/src/foundations/postgres.sh contracts
sh bench/src/foundations/postgres.sh served
```

The [round trip](../../bench/src/foundations/schemas.ts) connects real PostgreSQL and
file-backed SQLite peers over a virtual LAN. It compares Drizzle and native manifests,
checks a same-key join, rejects raw writes and an unauthorized edit, edits offline,
reconnects, checks live snapshots, deletes rows, reopens and revokes the device. It
also checks that staged writes carry distinct CDC names. It deletes the disposable state file in attached mode to force replay. Inline mode reopens
the single database intact.
