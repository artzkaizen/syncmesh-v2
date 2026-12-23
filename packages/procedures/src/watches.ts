import type { Mesh, MeshSchema } from "@syncmesh/client";
import type { Logger, StoredEvent } from "@syncmesh/engine";
import type { Change } from "@syncmesh/kernel";
import type { ArrivedEvent, SqlDriver, WatchLog } from "@syncmesh/storage";
import type { InferSelectModel, Table as DrizzleTable } from "drizzle-orm";

import { readWithheld } from "@syncmesh/engine";
import { parsePartitionKey, partitionKind } from "@syncmesh/kernel";
import { Result, panic } from "@syncmesh/result";
import { RESERVED, syncedTables } from "@syncmesh/schema";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { eq, getColumns, getTableUniqueName } from "drizzle-orm";

import type { ServerFiles } from "./files/server-files.js";

import { asError } from "./errors.js";
import { partitionFields } from "./partition-path.js";
import { type Recovery, organizationIn } from "./recovery/recovery.js";

/** One row the server took a change to, as `server.watch` hands it over. */
export interface WatchedChange<Row = object> {
  /**
   * What became of the row. `erased` and `restricted` are said when it goes out of use, by
   * `server.erase` and `server.restrict`; one that is taken back is an `insert`.
   */
  readonly kind: "insert" | "update" | "delete" | "erased" | "restricted";
  /** The row's primary key. */
  readonly key: string;
  /**
   * The row as it stands now, which may already hold a later change; `undefined` for a delete,
   * and for a row deleted since.
   */
  readonly row: Row | undefined;
  /** The columns this write set. Empty for a delete. */
  readonly changed: readonly string[];
  /** The partition the row is in, by its id: `{ organizationId: "acme" }`. Empty for a table in none. */
  readonly partition: Readonly<Record<string, string>>;
  /** Names the write. The same change handed over twice has the same `write` and `key`. */
  readonly write: string;
  /** When its author made it, by their clock. */
  readonly at: Temporal.Instant;
}

/** What `server.watch` runs for each change. */
export type Watcher<T extends DrizzleTable = DrizzleTable> = (
  change: WatchedChange<InferSelectModel<T>>,
  beside: WatchedBeside,
) => Promise<void> | void;

/** What a watcher is handed beside the change. */
export interface WatchedBeside {
  /** The files the server keeps: to scan one a row names, approve it, or add another. */
  readonly files: ServerFiles;
}

/**
 * Runs `fn` for each row change the server takes in, in every partition, one at a time and in the
 * order they were stored. The place it has come to is kept in the server's database, so a restart
 * goes on where it stopped: a change under way when the server stopped is handed over again, and
 * `fn` must bear a repeat. One that throws is logged and tried again, and nothing after it is
 * handed to that table's watchers until it succeeds.
 *
 * A table nobody watched before starts with the next change.
 *
 * @returns The way to stop.
 *
 * @example
 * server.watch(orders, async ({ kind, row }) => {
 *   if (kind === "insert" && row) await sendReceipt(row);
 * });
 */
export type Watch = <T extends DrizzleTable>(table: T, fn: Watcher<T>) => () => void;

const PAGE = 200;
const FIRST_RETRY = Temporal.Duration.from({ seconds: 1 });
const LAST_RETRY = Temporal.Duration.from({ minutes: 5 });

/** What a running server gives its watchers. */
export interface WatchedServer {
  readonly mesh: Pick<Mesh, "engine" | "schema" | "on">;
  readonly driver: SqlDriver;
  readonly log: Logger;
  readonly files: ServerFiles;
  /** Which organizations the server only listens to: their changes are handed over once it is over. */
  readonly recovery?: Pick<Recovery, "listening" | "onMoved"> | undefined;
}

/** A watcher as it is held beside others: handed the changes of the table it was registered with. */
type Held = (change: WatchedChange<never>, beside: WatchedBeside) => Promise<void> | void;

interface Watching {
  readonly table: DrizzleTable;
  readonly watchers: Set<Held>;
}

/** The part of a Drizzle database that reads one row; a mesh's own handle has it on either dialect. */
interface ReadsRows {
  select(): {
    from(table: DrizzleTable): {
      where(rule: ReturnType<typeof eq>): PromiseLike<readonly object[]>;
    };
  };
}

/** The schema's own table for a Drizzle table the app watches. */
const schemaTable = (schema: MeshSchema, table: DrizzleTable) => {
  // `public.notes`, or `billing.invoices` for a table of a Postgres schema of its own
  const unique = getTableUniqueName(table);
  return (
    syncedTables(schema).find((each) => (each.relation ?? `public.${each.name}`) === unique) ??
    panic(`server.watch: the table "${unique}" is not one of the schema's tables`)
  );
};

const inPartition = (
  schema: MeshSchema,
  event: StoredEvent["event"],
): Readonly<Record<string, string>> => {
  if (event.partition === undefined) return {};
  return parsePartitionKey(event.partition)
    .map((key) =>
      partitionFields(schema.kindPath?.(partitionKind(key)) ?? [partitionKind(key)], key),
    )
    .unwrapOr({});
};

/** One table's watchers over a running server: reads the log from where they stopped. */
function followTable(
  { table, watchers }: Watching,
  { mesh, log, files, recovery }: WatchedServer,
  opened: WatchLog,
) {
  const { name, primaryKey } = schemaTable(mesh.schema, table);
  const column = getColumns(table)[primaryKey] ?? panic(`"${name}" has no key column`);
  let stopped = false;
  let running = false;
  let again = false;
  let retry = FIRST_RETRY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The watchers the change under way has been handed to, so a retry repeats only the rest. */
  const done = new Set<Held>();

  const readRow = async (key: string) => {
    // SAFETY: Drizzle's own handle for this dialect, which selects a declared table on either
    const db = mesh.on(undefined).unwrap().whole as ReadsRows;
    return (await db.select().from(table).where(eq(column, key)))[0];
  };

  /** Hands one change over to every watcher, and remembers which had it where one of them throws. */
  const tell = async (said: WatchedChange<never>): Promise<void> => {
    for (const watcher of watchers) {
      if (done.has(watcher)) continue;
      await watcher(said, { files });
      done.add(watcher);
    }
    done.clear();
  };
  /** The rows of this table that an act of the server's put out of use, or put back. */
  const handAct = async (event: StoredEvent["event"], change: Change): Promise<void> => {
    const act = change.kind === "insert" ? readWithheld(change.row) : undefined;
    // that the values are gone from everywhere is not news of the row: it went out of use before
    if (act === undefined || (act.destroyed && !act.ended)) return;
    for (const [table, keys] of act.rows)
      for (const key of table === name ? keys : [])
        await tell({
          kind: act.ended ? "insert" : act.kind,
          key,
          // SAFETY: a row of the very table the watcher was typed against
          row: (act.ended ? await readRow(key) : undefined) as never,
          changed: [],
          partition: inPartition(mesh.schema, event),
          write: event.id,
          at: event.hlc[0],
        });
  };

  const hand = async ({ entry: { event } }: ArrivedEvent, from: number): Promise<void> => {
    for (const [at, change] of event.changes.entries()) {
      if (at >= from && change.table === RESERVED.withheld) await handAct(event, change);
      if (at < from || change.table !== name || change.kind === "unknown") continue;
      if (change.kind !== "insert" && change.kind !== "update" && change.kind !== "delete")
        continue;
      const cells =
        change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : [];
      const said = {
        kind: change.kind,
        key: change.key,
        // SAFETY: a row of the very table the watcher was typed against
        row: (change.kind === "delete" ? undefined : await readRow(change.key)) as never,
        changed: [...cells].flatMap(([each]) => (each.startsWith("_") ? [] : [each])),
        partition: inPartition(mesh.schema, event),
        write: event.id,
        at: event.hlc[0],
      } satisfies WatchedChange<never>;
      await tell(said);
      progress.change = at + 1;
    }
    progress.change = 0;
  };
  /** Which change of the event under way comes next: a retry goes on from the one that failed. */
  const progress = { change: 0 };

  /** Hands over what was held back for each organization the server answers again, from where it was. */
  const catchUp = async (through: number): Promise<void> => {
    for (const { organization, arrival } of (await opened.held(name)).unwrap()) {
      if (recovery?.listening(`organization:${organization}`) === true) continue;
      let at = arrival;
      while (at < through) {
        const page = (await opened.after(at, PAGE)).unwrap();
        for (const arrived of page) {
          if (stopped) return;
          if (arrived.arrival > through) break;
          const { partition } = arrived.entry.event;
          if (partition !== undefined && organizationIn(partition) === organization)
            await hand(arrived, progress.change);
          at = arrived.arrival;
        }
        if (page.length === 0) break;
        (await opened.hold(name, organization, at)).unwrap();
      }
      (await opened.letGo(name, organization)).unwrap();
    }
  };

  const work = async (): Promise<void> => {
    let at = (await opened.place(name)).unwrap();
    await catchUp(at);
    for (;;) {
      const page = (await opened.after(at, PAGE)).unwrap();
      for (const arrived of page) {
        if (stopped) return;
        const { partition } = arrived.entry.event;
        if (partition !== undefined && recovery?.listening(partition) === true)
          (await opened.holdOnce(name, organizationIn(partition), arrived.arrival - 1)).unwrap();
        else await hand(arrived, progress.change);
        retry = FIRST_RETRY;
        // kept for each event that held a change to the table, and once a page for the others
        if (
          arrived.entry.event.changes.some(
            ({ table }) => table === name || table === RESERVED.withheld,
          )
        )
          (await opened.keep(name, arrived.arrival)).unwrap();
        at = arrived.arrival;
      }
      if (page.length > 0) (await opened.keep(name, at)).unwrap();
      if (page.length < PAGE) return;
    }
  };
  const wake = (): void => {
    if (stopped || timer !== undefined) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    again = false;
    void Result.tryPromise({ try: work, catch: asError }).then((worked) => {
      running = false;
      if (stopped) return;
      if (worked.isErr()) {
        log.error("watch.failed", `a watcher of ${name} failed, and is given the change again`, {
          fields: { table: name },
          cause: worked.error,
        });
        timer = setTimeout(() => {
          timer = undefined;
          wake();
        }, durationMs(retry));
        const next = retry.add(retry);
        retry = Temporal.Duration.compare(next, LAST_RETRY) > 0 ? LAST_RETRY : next;
      } else if (again) wake();
    });
  };
  const offStored = mesh.engine.onStored(wake);
  const offMoved = recovery?.onMoved(wake);
  wake();
  return () => {
    stopped = true;
    clearTimeout(timer);
    offStored();
    offMoved?.();
  };
}

/**
 * The watchers an app registers on `createServer`'s value, and the running server they follow.
 * With several processes every one registers them and only the one that runs sync attaches.
 */
export function createWatches() {
  const tables = new Map<string, Watching>();
  let attached: { readonly server: WatchedServer; readonly log: WatchLog } | undefined;
  const following = new Map<string, () => void>();
  const follow = (name: string, watching: Watching): void => {
    if (attached === undefined || following.has(name)) return;
    following.set(name, followTable(watching, attached.server, attached.log));
  };
  const watch: Watch = (table, fn) => {
    const name = getTableUniqueName(table);
    const watching = tables.get(name) ?? { table, watchers: new Set() };
    tables.set(name, watching);
    watching.watchers.add(fn);
    follow(name, watching);
    return () => {
      watching.watchers.delete(fn);
      if (watching.watchers.size > 0) return;
      tables.delete(name);
      following.get(name)?.();
      following.delete(name);
    };
  };
  /** Follows a server that just opened. Returns the way to let go of it. */
  const attach = async (server: WatchedServer): Promise<() => void> => {
    // lazily: the main entry of this package runs on a device too, which has no server log
    const { openWatchLog } = await import("@syncmesh/storage");
    const log = (await openWatchLog(server.driver)).unwrap();
    attached = { server, log };
    for (const [name, watching] of tables) follow(name, watching);
    return () => {
      attached = undefined;
      for (const stop of following.values()) stop();
      following.clear();
    };
  };
  return { watch, attach };
}
