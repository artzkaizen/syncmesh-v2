import type { Result as ResultType } from "@syncmesh/result";
import type { PartitionRef } from "@syncmesh/schema";
import type { SQL, Table as DrizzleTable } from "drizzle-orm";

import { panic } from "@syncmesh/result";
import { rowKeySql } from "@syncmesh/storage";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { getColumns, getTableUniqueName, is, sql } from "drizzle-orm";
import { PgTable, QueryBuilder as PgQuery } from "drizzle-orm/pg-core";
import { QueryBuilder as SqliteQuery, SQLiteTable } from "drizzle-orm/sqlite-core";

import type { RuledSchema } from "../operations/rules.js";
import type { ActAsked, ActReading, ReadRows } from "./act-types.js";
import type { What } from "./collect.js";

import { partitionRefKey } from "../operations/partition-ref.js";

/** What is erased or restricted: one person's, one partition and what is within it, or some rows. */
export type Subject =
  | { readonly user: string }
  | { readonly partition: PartitionRef }
  | { readonly rows: { readonly table: DrizzleTable; readonly where: SQL | undefined } };

/** Which devices have heard of an act, and which have not. */
export interface ActDevices {
  readonly heard: number;
  readonly notYet: readonly {
    readonly device: string;
    readonly lastSeen: Temporal.Instant | undefined;
  }[];
  /** Devices whose access has ended, which hear when they next meet another. */
  readonly ended: number;
}

/** What an erasure came to. */
export interface Erasure {
  readonly id: string;
  /** `hidden` until it takes effect, `done` after it, and `ended` where it was taken back. */
  readonly state: "hidden" | "done" | "ended";
  /** Until then the rows are only out of use, and `erasures.rescind` brings them back. */
  readonly takesEffect: Temporal.Instant;
  readonly rows: number;
  /** The writes that touched them, which leave every log. */
  readonly events: number;
  readonly files: number;
  readonly devices: ActDevices;
}

/** What a restriction came to. */
export interface Restriction extends Omit<Erasure, "takesEffect" | "files"> {
  readonly reason: string;
  readonly until: Temporal.Instant | undefined;
}

export interface EraseOptions {
  /** How long the rows are only hidden before they are destroyed. Seven days; zero destroys at once. */
  readonly after?: Temporal.Duration | Temporal.DurationLike;
  /**
   * The server may open the sealed partitions the rows may be in, in memory and for this one
   * erasure. Without it only a whole sealed partition can be erased, and `{ user }` leaves what
   * is theirs in one where it is, which the log says.
   */
  readonly openSealed?: boolean;
}

export interface RestrictOptions {
  /** Why, in a sentence: it is kept with the restriction. */
  readonly reason: string;
  /** When it ends by itself. */
  readonly until?: Temporal.Instant;
  /** How it ends: the rows are in use again, unless this says they are erased. */
  readonly then?: "lift" | "erase";
}

/** `server.erase`, `server.restrict` and what each keeps a record of. */
export interface DutyOperations {
  /**
   * Erases rows everywhere: from the server's tables and log, from every device that comes back,
   * and from every file only they named. The rows are out of use at once, on every device as it
   * hears, and destroyed after seven days. Until then `erasures.rescind` undoes it; after it
   * nothing does.
   *
   * What the rows' keys were is kept for good, so nothing can bring one back.
   *
   * @example
   * const erasure = (await server.erase({ user: userId })).unwrap();
   *
   * @example
   * await server.erase({ rows: { table: patients, where: eq(patients.id, patientId) } });
   */
  readonly erase: (what: Subject, options?: EraseOptions) => Promise<ResultType<Erasure, Error>>;
  readonly erasures: {
    readonly get: (id: string) => Promise<ResultType<Erasure | undefined, Error>>;
    readonly list: () => Promise<ResultType<readonly Erasure[], Error>>;
    /** Takes one back, until it has taken effect. */
    readonly rescind: (id: string) => Promise<ResultType<Erasure, Error>>;
  };
  /**
   * Keeps rows and has nobody use them: they leave the app's tables and every device, and the
   * server holds them aside until `restrictions.lift`, or until the time given.
   *
   * @example
   * await server.restrict(
   *   { rows: { table: patients, where: eq(patients.id, patientId) } },
   *   { reason: "retention: clinical records", until: tenYearsOn, then: "erase" },
   * );
   */
  readonly restrict: (
    what: Subject,
    options: RestrictOptions,
  ) => Promise<ResultType<Restriction, Error>>;
  readonly restrictions: {
    readonly get: (id: string) => Promise<ResultType<Restriction | undefined, Error>>;
    readonly list: () => Promise<ResultType<readonly Restriction[], Error>>;
    /** The rows held aside. The reason is written to the server's log. */
    readonly read: (
      id: string,
      options: { readonly reason: string },
    ) => Promise<ResultType<ReadRows, Error>>;
    /** Puts the rows back in use. */
    readonly lift: (id: string) => Promise<ResultType<Restriction, Error>>;
  };
}

const SEVEN_DAYS = Temporal.Duration.from({ hours: 24 * 7 });

const instant = (at: number): Temporal.Instant => Temporal.Instant.fromEpochMilliseconds(at);

const devices = ({ heard, notYet, ended }: ActReading["devices"]): ActDevices => ({
  heard,
  ended,
  notYet: notYet.map(({ device, lastSeen }) => ({
    device,
    lastSeen: lastSeen === undefined ? undefined : instant(lastSeen),
  })),
});

const erasure = (act: ActReading): Erasure => ({
  id: act.id,
  state: act.state,
  takesEffect: instant(act.takesEffect),
  rows: act.rows,
  events: act.events,
  files: act.files,
  devices: devices(act.devices),
});

const restriction = (act: ActReading): Restriction => ({
  id: act.id,
  state: act.state,
  reason: act.reason ?? "",
  until: act.until === undefined ? undefined : instant(act.until),
  rows: act.rows,
  events: act.events,
  devices: devices(act.devices),
});

/** A query over a table that answers the keys of some of its rows, as text and what it binds. */
function selectKeys(
  schema: Pick<RuledSchema, "entries">,
  { table, where }: { readonly table: DrizzleTable; readonly where: SQL | undefined },
): What {
  const unique = getTableUniqueName(table);
  const entry = schema.entries.find(
    (each) => (each.table.relation ?? `public.${each.table.name}`) === unique,
  );
  if (entry === undefined) return panic(`the table "${unique}" is not one of the schema's tables`);
  // one key column is the app's own; a key of several is written as the text its rows sync under
  const key =
    entry.table.keyColumns === undefined
      ? getColumns(table)[entry.table.primaryKey]
      : sql.raw(rowKeySql(entry.table, is(table, PgTable) ? "postgres" : "sqlite").text());
  // the two dialects' builders have one shape and no type in common
  const query = is(table, PgTable)
    ? // SAFETY: a column of this very table, which the check above says is Postgres's
      new PgQuery()
        .select({ key: key as never })
        .from(table)
        .where(where)
    : is(table, SQLiteTable)
      ? // SAFETY: as above, for SQLite
        new SqliteQuery()
          .select({ key: key as never })
          .from(table)
          .where(where)
      : panic(`"${unique}" is not a Postgres or an SQLite table`);
  const { sql: text, params } = query.toSQL();
  return {
    rows: {
      table: String(entry.table.name),
      sql: text,
      // SAFETY: what a condition over an app's own columns binds: text, numbers, booleans and null
      params: params as (string | number | boolean | null)[],
    },
  };
}

/** What the duties are asked of: wherever the server runs, or the phone that owns a group. */
export interface DutyAsks {
  readonly make: (asked: ActAsked) => Promise<ResultType<ActReading, Error>>;
  readonly get: (id: string) => Promise<ResultType<ActReading | undefined, Error>>;
  readonly list: (kind: ActReading["kind"]) => Promise<ResultType<readonly ActReading[], Error>>;
  readonly end: (id: string) => Promise<ResultType<ActReading, Error>>;
  readonly read: (id: string, reason: string) => Promise<ResultType<ReadRows, Error>>;
}

/** The duties over whoever sees to them, as members of a server or a client. */
export function dutyOperations(
  schema: Pick<RuledSchema, "entries">,
  asks: DutyAsks,
): DutyOperations {
  const what = (subject: Subject): What =>
    "user" in subject
      ? subject
      : "partition" in subject
        ? { partition: partitionRefKey(subject.partition) }
        : selectKeys(schema, subject.rows);
  const read = async <T>(
    asked: Promise<ResultType<ActReading | undefined, Error>>,
    as: (act: ActReading) => T,
  ): Promise<ResultType<T | undefined, Error>> =>
    (await asked).map((act) => (act === undefined ? undefined : as(act)));
  return {
    erase: async (subject, { after = SEVEN_DAYS, openSealed } = {}) =>
      (
        await asks.make({
          kind: "erased",
          what: what(subject),
          after: durationMs(Temporal.Duration.from(after)),
          openSealed,
        })
      ).map(erasure),
    erasures: {
      get: (id) => read(asks.get(id), erasure),
      list: async () => (await asks.list("erased")).map((all) => all.map(erasure)),
      rescind: async (id) => (await asks.end(id)).map(erasure),
    },
    restrict: async (subject, { reason, until, then }) =>
      (
        await asks.make({
          kind: "restricted",
          what: what(subject),
          after: 0,
          reason,
          until: until?.epochMilliseconds,
          then,
        })
      ).map(restriction),
    restrictions: {
      get: (id) => read(asks.get(id), restriction),
      list: async () => (await asks.list("restricted")).map((all) => all.map(restriction)),
      read: (id, { reason }) => asks.read(id, reason),
      lift: async (id) => (await asks.end(id)).map(restriction),
    },
  };
}
