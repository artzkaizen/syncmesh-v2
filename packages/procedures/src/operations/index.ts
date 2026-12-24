import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { PolicyDoc } from "@syncmesh/policy";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PartitionRef } from "@syncmesh/schema";
import type { InferInsertModel } from "drizzle-orm";

import { Result } from "@syncmesh/result";

import type { AdoptionCount } from "../data/adopt.js";
import type { KnownDevice } from "../data/devices.js";
import type { Exported, Subject } from "../data/export.js";
import type { GroupImport, GroupImported } from "../data/import-group.js";
import type { ImportBatch, Imported } from "../data/import.js";
import type { ActAsked, ActReading, ReadRows } from "../duties/act-types.js";
import type { DutyAsks, DutyOperations } from "../duties/surface.js";
import type { FilesMoved } from "../files/server-files.js";
import type { Settlement } from "../recovery/unsettled.js";
import type { ImportOptions, ImportTable } from "./import-run.js";
import type { OperatedServer } from "./node.js";
import type { PublishedRules, RuledSchema } from "./rules.js";

import { countUnadopted } from "../data/adopt.js";
import { forgetDevice, listDevices } from "../data/devices.js";
import { exportRows } from "../data/export.js";
import { importGroup } from "../data/import-group.js";
import { openImportJobs } from "../data/import-jobs.js";
import { importBatch } from "../data/import.js";
import { dutyOperations } from "../duties/surface.js";
import { asError } from "../errors.js";
import { runImport } from "./import-run.js";
import { partitionRefKey } from "./partition-ref.js";
import { publishRules, publishedDoc } from "./rules.js";

/**
 * What an operator, a job or the app's own server code does to the server itself, beside calling
 * its procedures. Each is a name and plain data, so it is asked the same way in the process that
 * runs sync, in another process of the same server, and from a script over HTTP.
 */
export interface Operations {
  readonly "rules.set": {
    readonly given: { readonly partition: PartitionKey; readonly doc: PolicyDoc };
    readonly answer: void;
  };
  readonly "rows.import": { readonly given: ImportBatch; readonly answer: Imported };
  /** Takes in the rows of a group that had no server. */
  readonly "groups.import": { readonly given: GroupImport; readonly answer: GroupImported };
  /** How many rows a named import had come through when it stopped; 0 for one nobody began. */
  readonly "rows.progress": { readonly given: { readonly job: string }; readonly answer: number };
  readonly "rows.export": { readonly given: Subject; readonly answer: Exported };
  readonly "rows.adoption": {
    readonly given: Readonly<Record<string, never>>;
    readonly answer: readonly AdoptionCount[];
  };
  readonly "devices.list": {
    readonly given: { readonly user?: string | undefined; readonly partition?: string | undefined };
    readonly answer: readonly KnownDevice[];
  };
  readonly "devices.forget": { readonly given: { readonly device: PeerId }; readonly answer: void };
  /** Puts rows out of use: erased, or restricted. */
  readonly "acts.make": { readonly given: ActAsked; readonly answer: ActReading };
  readonly "acts.get": {
    readonly given: { readonly id: string };
    readonly answer: ActReading | undefined;
  };
  readonly "acts.list": {
    readonly given: { readonly kind: ActReading["kind"] };
    readonly answer: readonly ActReading[];
  };
  /** Takes an erasure back, or lifts a restriction. */
  readonly "acts.end": { readonly given: { readonly id: string }; readonly answer: ActReading };
  /** Releases an organization after a restore, or has the server only listen to one, by its id or every one. */
  readonly "recovery.steer": {
    readonly given: {
      readonly how: "release" | "pause" | "resume";
      readonly organization?: string | undefined;
    };
    readonly answer: void;
  };
  /** Settles what a restore left about one person, or an organization's conflicts; answers how many. */
  readonly "recovery.resolve": {
    readonly given: {
      readonly organization: string;
      readonly about?: { readonly user: string; readonly as: Settlement } | undefined;
    };
    readonly answer: number;
  };
  /** Moves the files the server keeps into the store it was given, or back into its database. */
  readonly "files.move": {
    readonly given: { readonly to: "database" | "store" };
    readonly answer: FilesMoved;
  };
  readonly "acts.read": {
    readonly given: { readonly id: string; readonly reason: string };
    readonly answer: ReadRows;
  };
}

export type Operation = keyof Operations;

type Answers = {
  readonly [O in Operation]: (
    server: OperatedServer,
    given: Operations[O]["given"],
  ) => Promise<ResultType<Operations[O]["answer"], Error>>;
};

const ANSWERS: Answers = {
  "rules.set": (server, { partition, doc }) => publishRules(server, partition, doc),
  "rows.import": importBatch,
  "rows.export": exportRows,
  "groups.import": importGroup,
  "rows.progress": ({ driver }, { job }) => openImportJobs(driver).at(job),
  "rows.adoption": countUnadopted,
  "devices.list": (server, only) => Promise.resolve(Result.ok(listDevices(server, only))),
  "devices.forget": (server, { device }) => forgetDevice(server, device),
  "acts.make": ({ duties }, asked) => duties().make(asked),
  "acts.get": async ({ duties }, { id }) => Result.ok(await duties().get(id)),
  "acts.list": async ({ duties }, { kind }) => Result.ok(await duties().list(kind)),
  "acts.end": ({ duties }, { id }) => duties().end(id),
  "recovery.steer": async ({ recovery }, { how, organization }) =>
    Result.tryPromise({
      try: async () => recovery?.[how](organization),
      catch: asError,
    }),
  "recovery.resolve": async ({ recovery }, { organization, about }) =>
    Result.tryPromise({
      try: async () => recovery?.unsettled.resolve(organization, about) ?? 0,
      catch: asError,
    }),
  "files.move": ({ files }, { to }) =>
    Result.tryPromise({ try: async () => files.move(to), catch: asError }),
  "acts.read": ({ duties }, { id, reason }) => duties().read(id, reason),
};

/** The operations that, done twice, come to what doing them once came to: asked again after a lost answer. */
export const REPEATABLE: ReadonlySet<Operation> = new Set<Operation>([
  "rules.set",
  "rows.import",
  "rows.export",
  "groups.import",
  "rows.progress",
  "rows.adoption",
  "devices.list",
  "devices.forget",
  "acts.get",
  "acts.list",
  "acts.end",
  "acts.read",
  "recovery.steer",
  "recovery.resolve",
  "files.move",
]);

/** Asks one operation of wherever the server runs. */
export type Operate = <O extends Operation>(
  operation: O,
  given: Operations[O]["given"],
) => Promise<ResultType<Operations[O]["answer"], Error>>;

/** The operations made here, on the server's own node. */
export const operator =
  (server: OperatedServer): Operate =>
  (operation, given) =>
    ANSWERS[operation](server, given);

/** The duties, asked of wherever the server runs. */
export const dutyAsks = (operate: Operate): DutyAsks => ({
  make: (asked) => operate("acts.make", asked),
  get: (id) => operate("acts.get", { id }),
  list: (kind) => operate("acts.list", { kind }),
  end: (id) => operate("acts.end", { id }),
  read: (id, reason) => operate("acts.read", { id, reason }),
});

/** What {@link serverOperations} reads off a schema. */
export type OperatedSchema = RuledSchema;

/** The server's operations as its own members: `server.rules.set(…)`. */
export interface ServerOperations<C extends ColumnsMap, U> extends DutyOperations {
  readonly rules: {
    /**
     * The rules of some tables, for one organization, in place of the app's own. They sync to
     * that organization's devices like any row and bind each one as they arrive, with no release.
     * Every table and operation the call does not name keeps the rule the app ships, and calling
     * again replaces what was published before.
     *
     * @example
     * await server.rules.set(organization.withId(id), {
     *   invoices: { delete: ({ never }) => never },
     * });
     */
    readonly set: (
      partition: PartitionRef,
      rules: PublishedRules<C, U> | PolicyDoc,
    ) => Promise<ResultType<void, Error>>;
  };
  /**
   * Writes many rows as the server's own, in events of up to 1,000 rows each, and sends them to
   * every device that holds their partition. The file wins: a key that exists takes every column
   * a row names and that differs, so running a file again also undoes what was edited since. Rows
   * that are not in the file are left as they are. Each row is held to the table's `check`.
   *
   * With `job`, an import that stopped goes on from the last batch that went in.
   *
   * @param rows An array, or anything read a row at a time.
   *
   * @example
   * const imported = await server.import(products, rows, { job: "catalogue-2026-12" });
   */
  readonly import: <T extends ImportTable>(
    table: T,
    rows: Iterable<InferInsertModel<T>> | AsyncIterable<InferInsertModel<T>>,
    options?: ImportOptions,
  ) => Promise<ResultType<Imported, Error>>;
  /**
   * Takes the rows of a group that had no server into one of this server's partitions, from what
   * an owner's phone wrote with `client.access.export`. They become the server's own rows, so
   * nothing here ever believes a key on a phone. Whoever may do that to a partition is the app's
   * to decide: ask it before calling this.
   *
   * `users` says who each of the group's people is here, by the id the group knew them by, and
   * every value that names one is written with the other. Asked again with a later copy, it takes
   * what changed on the phones since and leaves the rest as it is here.
   *
   * @example
   * const taken = await server.importGroup(bytes, {
   *   into: site.withId(siteId),
   *   users: { [memberId]: user.id },
   * });
   */
  readonly importGroup: (
    bytes: Uint8Array,
    options: { readonly into: PartitionRef; readonly users: Readonly<Record<string, string>> },
  ) => Promise<ResultType<GroupImported, Error>>;
  /**
   * The rows that are one user's, by each table's `userData` and their own `personal` rows, or
   * every row of one partition and of the ones within it.
   *
   * @example
   * const theirs = await server.export({ user: userId });
   */
  readonly export: (
    about: { readonly user: string } | { readonly partition: PartitionRef },
  ) => Promise<ResultType<Exported, Error>>;
  /**
   * What an operator says after the server's database went back to a backup. An organization is
   * listened to first and answered once its devices are back, or a day later.
   */
  readonly recovery: {
    /** Ends it now for one organization, by its id, or for every one. */
    readonly release: (organization?: string) => Promise<ResultType<void, Error>>;
    /** Has the server only listen to one, or to every one, until `resume`. */
    readonly pause: (organization?: string) => Promise<ResultType<void, Error>>;
    readonly resume: (organization?: string) => Promise<ResultType<void, Error>>;
    /**
     * Settles what the restore left, as `status` lists it under `unsettled`; answers how much of it
     * this was. About a person: `as: "removed"` keeps them out until the app's own tables agree,
     * and `as: "member"` takes those tables at their word. With nobody named, an organization's
     * conflicts are seen and leave the list.
     *
     * @example
     * await server.recovery.resolve("acme", { user: "ada", as: "removed" });
     */
    readonly resolve: (
      organization: string,
      about?: { readonly user: string; readonly as: Settlement },
    ) => Promise<ResultType<number, Error>>;
  };
  /** The devices the server has signed access for. */
  readonly devices: {
    readonly list: (only?: {
      readonly user?: string;
      readonly partition?: PartitionRef;
    }) => Promise<ResultType<readonly KnownDevice[], Error>>;
    /** Ends one device's access and takes its record away: a phone that was lost or replaced. */
    readonly forget: (device: PeerId) => Promise<ResultType<void, Error>>;
  };
}

/** The members over any way of asking, so the server and a script's connection to it are one shape. */
export function serverOperations<C extends ColumnsMap, U>(
  schema: OperatedSchema,
  operate: Operate,
): ServerOperations<C, U> {
  return {
    ...dutyOperations(schema, dutyAsks(operate)),
    rules: {
      set: (partition, rules) =>
        operate("rules.set", {
          partition: partitionRefKey(partition),
          doc: publishedDoc(schema, rules),
        }),
    },
    import: (table, rows, options) => runImport(schema, operate, table, rows, options),
    importGroup: (bytes, { into, users }) =>
      operate("groups.import", { bytes, into: partitionRefKey(into), users }),
    export: (about) =>
      operate(
        "rows.export",
        "user" in about ? about : { partition: partitionRefKey(about.partition) },
      ),
    recovery: {
      release: (organization) => operate("recovery.steer", { how: "release", organization }),
      pause: (organization) => operate("recovery.steer", { how: "pause", organization }),
      resolve: (organization, about) => operate("recovery.resolve", { organization, about }),
      resume: (organization) => operate("recovery.steer", { how: "resume", organization }),
    },
    devices: {
      list: ({ user, partition } = {}) =>
        operate("devices.list", {
          user,
          partition: partition === undefined ? undefined : partitionRefKey(partition),
        }),
      forget: (device) => operate("devices.forget", { device }),
    },
  };
}
