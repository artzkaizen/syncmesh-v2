import type { EmptyRelations } from "drizzle-orm";
import type { PgDialect, PgTable, SubqueryWithSelection } from "drizzle-orm/pg-core";
import type { PgRemoteQueryResultHKT, RemoteCallback } from "drizzle-orm/pg-proxy";

import { databaseName } from "@syncmesh/schema";
import { principalSettings } from "@syncmesh/storage";
import { getTableName } from "drizzle-orm";
import { PgAsyncTransaction } from "drizzle-orm/pg-core";
import { PgRemoteDatabase, PgRemoteSession } from "drizzle-orm/pg-proxy";

import type { FaceDeps, Span } from "./face.js";

import { commitHub, liveSource, statusPlace } from "./face.js";
import { createLive } from "./live.js";
import { placement } from "./placed.js";
import { createProxy } from "./proxy.js";
import { readColumns, readPredicate, readScope } from "./read.js";
import { readSource, selectiveFolds } from "./selective.js";
import { tableIdentity } from "./tree.js";

export type PostgresMeshDb = PgRemoteDatabase<EmptyRelations>;

/** `read(table)`: the table's columns behind an alias, as pg-core's own `.as()` would type it. */
type Source<T extends PgTable> = SubqueryWithSelection<T["_"]["columns"], string>;

type Tx = PgAsyncTransaction<PgRemoteQueryResultHKT, EmptyRelations>;
type Body<T> = (tx: Tx) => Promise<T>;

/**
 * The transaction handed to `db.transaction()`'s body. Drizzle 1.0 no longer ships pg-proxy's own
 * transaction class, so the face declares it; a nested `tx.transaction()` is refused, as pg-proxy
 * refused it before — a savepoint would reach the capture as a plain statement.
 */
class CapturingTransaction extends PgAsyncTransaction<PgRemoteQueryResultHKT, EmptyRelations> {
  override transaction<T>(_body: Body<T>): Promise<T> {
    return Promise.reject(new Error("Transactions are not supported by the Postgres Proxy driver"));
  }
}

/**
 * Drizzle's `pg-proxy` refuses `db.transaction()`; the mesh needs it as the capture boundary. This
 * session does what `sqlite-proxy`'s does — `begin`, the body, then `commit` or `rollback`, all
 * through the callback — so the proxy on the other side sees the same three control statements
 * on either dialect.
 */
class CapturingSession extends PgRemoteSession<EmptyRelations> {
  constructor(
    private readonly callback: RemoteCallback,
    private readonly pgDialect: PgDialect,
  ) {
    super(callback, pgDialect, {});
  }
  override async transaction<T>(body: Body<T>): Promise<T> {
    await this.callback("begin", [], "execute");
    try {
      const result = await body(new CapturingTransaction(this.pgDialect, this, {}, 0, false));
      await this.callback("commit", [], "execute");
      return result;
    } catch (cause) {
      await this.callback("rollback", [], "execute");
      throw cause;
    }
  }
}

/** The Postgres face: Drizzle's `pg-proxy` over the mesh's driver, so the app's statements run on the capturing connection. */
export function postgresFace(deps: FaceDeps) {
  const { partition, actor, driver, writer, pgDialect } = deps;
  const hub = commitHub();
  const proxyDeps = { check: deps.check, driver, writer, onCommit: hub.emit };
  if (partition !== undefined) Object.assign(proxyDeps, { partition });
  if (actor !== undefined || partition !== undefined) {
    // the caller's principal and pin land as transaction-local settings: what RLS policies read.
    // Without installRls they are inert; with it, a plain db.select() is already the caller's view.
    const settings = principalSettings(actor, partition === undefined ? {} : { partition });
    Object.assign(proxyDeps, {
      prelude: async () => {
        for (const { sql, params } of settings) await driver.run(sql, params);
      },
    });
  }
  const { callback, scope: mintSink, rehearse: rehearseOn, under } = createProxy(proxyDeps);
  const remote: RemoteCallback = (statement, params, method) => callback(statement, params, method);
  const dialect = pgDialect();
  const over = (sink: RemoteCallback): PostgresMeshDb =>
    // EmptyRelations: the mesh does not take defineRelations, so the relational API stays empty
    new PgRemoteDatabase(dialect, new CapturingSession(sink, dialect), {});
  const plain = over(remote);
  // for a schema of the app's own Drizzle tables: an insert is given its partition's id
  const placed = placement({
    schema: deps.schema,
    dialect: "postgres",
    partition,
    status: statusPlace(deps),
  });
  const db = placed?.db(plain) ?? plain;

  const plainSpan = (): Span<PostgresMeshDb> => {
    const sql = mintSink();
    return { sql, db: over((statement, params, method) => sql(statement, params, method)) };
  };
  const newSpan = (): Span<PostgresMeshDb> => {
    const span = plainSpan();
    return placed === undefined ? span : { sql: span.sql, db: placed.db(span.db) };
  };

  /**
   * `db.transaction()` on this handle is a scope, not a bare `BEGIN` on the shared sink: the `tx`
   * the body is handed writes through a sink nobody else has, so a read fired at the handle
   * meanwhile waits for the connection instead of landing inside the transaction and coming back
   * with a row nobody has committed. A body that ignores `tx` and reaches for `db` is the task
   * running beside its own transaction, and will wait for itself.
   */
  const transaction: PostgresMeshDb["transaction"] = (body, config) =>
    plainSpan().db.transaction(body, config);
  Object.assign(plain, { transaction });

  const scope = readScope("postgres", deps);
  /** The table as this principal may read it: a subquery with the `read` rule (and the pin) compiled in. */
  const read = <T extends PgTable>(given: T): Source<T> => {
    // a table that is not the schema's has no rule to read it by: refused, where the schema is the app's own tables
    const table = placed?.table(given) ?? given;
    // the rule is the table's own, an alias of it included; the subquery keeps the name the query calls it by
    const name = tableIdentity(table);
    const rule = readPredicate(name, scope);
    // SAFETY: pg-core's `from` refuses only a returning-less write subquery, a shape a table can never have; its guard is a conditional type that does not reduce on a type parameter, so the table goes in as its base class
    const source = table as PgTable;
    const columns = readColumns(name, source, scope);
    // SAFETY: `columns` is the table's own column map with ruled entries swapped for aliased
    // expressions of the same name and decoder, which is a selection Drizzle accepts as-is
    const selecting = columns === undefined ? plain.select() : plain.select(columns as never);
    const aliased = selecting.from(source).where(rule).as(getTableName(table));
    // SAFETY: the alias wraps exactly the table's columns — what `.as()` would have typed had `from` taken T
    return readSource(aliased) as Source<T>;
  };
  return {
    db,
    /**
     * `db` with raw SQL taken as it is written: the whole database, for a body that is handed
     * one beside its limited `db`. Nothing here confines a read to a partition or to a caller.
     */
    whole: placed?.whole(plain) ?? plain,
    /**
     * A write scope of this handle's own: the {@link Span} a caller opens a transaction on when
     * the body doing the writing is somewhere else — a procedure handler given a mesh to write
     * through. `db.transaction()` mints one of these for itself; this is the same thing, handed
     * over rather than kept.
     */
    span: newSpan,
    read,
    live: createLive(
      liveSource(deps),
      deps.selective ? selectiveFolds(deps) : undefined,
      new Map(deps.schema.entries.map(({ table }) => [table.name, databaseName(table)])),
    ),
    onCommit: hub.onCommit,
    /** Runs a write under what the caller knows about it: its id, and the procedure it is. */
    under,
    /**
     * The write, rehearsed: statements run, the ladder judges, everything rolls back (ch. 15).
     *
     * The body reads and writes through the {@link Span} it is handed, exactly as it does on the
     * real write path, and **not** through the handle's `db`: the rehearsal is the one transaction
     * the handle is holding, and only the span's own sink is inside it. It must not open a
     * transaction of its own either, for the same reason.
     */
    rehearse: (open: (span: Span<PostgresMeshDb>) => Promise<void>) => {
      const scope = newSpan();
      return rehearseOn(scope.sql, () => open(scope));
    },
  };
}
