import type {
  Engine,
  MutateError,
  Principal,
  StateLookup,
  StoreFailure,
  Validator,
  ValidatorSchema,
} from "@syncmesh/engine";
import type { Change, EventId, PartitionKey, Procedure, SyncEvent } from "@syncmesh/kernel";
import type { Table } from "@syncmesh/schema";

import {
  PolicyDenied,
  belongsTo,
  can,
  createPolicyDenied,
  goesWithParent,
  readKeys,
  why,
} from "@syncmesh/engine";
import { Result, TaggedError, omitUndefined } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";

import type { SqlDriver } from "./driver.js";
import type { OperationStore } from "./operation-store.js";

import { captureChanges, captureWithin } from "./capture.js";
import { indexFollowers } from "./followers.js";
import { inTransaction } from "./sql.js";

/** One committed transaction: the event it appended, for `delivered` and `revert`. */
export interface TxReceipt {
  readonly eventId: EventId;
  /** The durable operation record's id — allocated before commit, absent for local-only writes or a writer with no store. */
  readonly operationId?: string;
  /** The changes the event carries, as this device captured them. Absent on a receipt a rehearsal settles with. */
  readonly changes?: readonly Change[];
  /** The event's own stamp, in epoch milliseconds: a receipt crosses a port, which carries no `Temporal.Instant`. */
  readonly hlcMs?: number;
}

/**
 * D20's write path: the app writes its tables with its own SQL; this turns that transaction into
 * one signed event. The schema and policy verdict runs inside the transaction, before COMMIT, so a
 * refused write never reaches the table — the same ladder every receiving peer runs.
 */

export interface WriteOptions {
  /** The instance the transaction's rows belong to; every change of one event shares it. */
  readonly partition?: PartitionKey;
  /**
   * The operation id to record this write under, allocated by the caller **before** the call
   * (book ch. 10). A `Write` handle hands its id back synchronously, so the id cannot be
   * something the commit returns — a caller that crashed mid-commit has to be able to look up
   * what it started, and an id it never saw is one it cannot ask about.
   */
  readonly operationId?: string;
  /**
   * What the write asks beside its own rows: requests to move a row, each a change to a reserved
   * table no statement can write. Read once the statements have run, so it may grow until then.
   */
  readonly beside?: readonly Change[];
}

export type WriteError = MutateError | StoreFailure;

export interface WriterDeps {
  /** Recheck a protected session while a refused write can still roll back. */
  readonly check?: (() => void) | undefined;
  readonly engine: Engine;
  readonly validate: Validator;
  /**
   * The connection the app's tables live on, with capture installed: the one the engine's
   * `atomic` runs on (`Stores.driver`), or any connection when the engine has no `atomic`. The
   * capture runs inside the engine's write transaction, so on another connection it would commit
   * apart from its event.
   */
  readonly driver: SqlDriver;
  readonly tables: readonly Table[];
  /**
   * Act as this principal: each captured change is also judged by the schema's rules for them,
   * before COMMIT — what a server does on a caller's behalf, refused as `PolicyDenied` when the
   * caller may not. Needs `schema`. The event stays the device's; where this node is the
   * authority it names the principal (E2), and every other device judges the same rules for them.
   */
  readonly actor?: Principal;
  /**
   * `actor` is this node acting as itself, not somebody it acts for. Where it is the authority,
   * a table its kind alone rules (`global`, an authority's own) is then its to write: who may
   * write those is asked of the event's author, which the schema's ladder does next.
   */
  readonly asItself?: boolean;
  /**
   * `actor` is the server itself and no person. Where this node is the authority its write names
   * nobody, and the tables' rules, which are the members', are not asked. An owner's phone is an
   * authority too, and what its person writes is named as theirs and judged by the rules.
   */
  readonly server?: boolean;
  readonly schema?: ValidatorSchema;
  /**
   * Writes each synced commit's durable operation record inside the same transaction (book
   * ch. 10). Local-only writes never travel, so they get no record.
   */
  readonly operations?: OperationStore;
  readonly now?: () => Temporal.Instant;
}

/** The event's procedure label: given, or derived from what the transaction turned out to change. */
export type WriteLabel = string | ((changes: readonly Change[]) => string);

export interface Write {
  (
    label: WriteLabel,
    fn: () => Promise<void>,
    options?: WriteOptions,
  ): Promise<Result<TxReceipt, WriteError>>;
  /**
   * The same write, rehearsed (book ch. 15): the statements run against the replica, the
   * captured changes face the same ladder every receiver runs, and the transaction always rolls
   * back. `Ok` means it would have been allowed; the `Err` is the refusal itself, reason and
   * all — which is why a rehearsal cannot drift from enforcement the way a second copy of the
   * rules in UI code does.
   */
  readonly rehearse: (
    fn: () => Promise<void>,
    options?: WriteOptions,
  ) => Promise<Result<void, WriteError>>;
}

/** Forces the rehearsal's rollback once the verdict is in hand; never leaves this module. */
class Rehearsed extends TaggedError("Rehearsed")<{ message?: string }> {}

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- procedures are `table.op` labels */
const procedure = (label: string): Procedure => label as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/**
 * Why a server's write for `actor` could not say truly whose it is: nobody is signed in to be
 * named, or whoever is does not belong to its partition. Stored all the same, it would be the
 * server's own on every device, or a stranger's that no device can tell from a member's.
 */
function unnameable(actor: Principal, partition: PartitionKey | undefined): string | undefined {
  if (actor.account === "")
    return "nobody is signed in, and a write for nobody would be the server's own";
  if (belongsTo(actor, partition)) return undefined;
  return `${actor.account} does not belong to ${String(partition)}`;
}

/** The tables whose rows never leave the device that wrote them. */
const localNames = (schema: ValidatorSchema | undefined): ReadonlySet<string> =>
  new Set(
    (schema?.entries ?? [])
      .filter((entry) => entry.partition === "local")
      .map((entry) => String(entry.table.name)),
  );

/** Whether a captured change is the delete of a row that goes with one deleted beside it. */
const withParent = (
  schema: ValidatorSchema | undefined,
  change: Change,
  captured: readonly Change[],
  row: StateLookup["row"],
): boolean => {
  const entry = schema?.entries.find((each) => each.table.name === change.table);
  return entry !== undefined && goesWithParent(entry, change, captured, row);
};

export function createWriter(deps: WriterDeps): Write {
  const { engine, validate, driver, tables, actor, schema } = deps;
  /** This node is the server: the one whose events may name a user, or be bound by no rule. */
  const serves = validate.authority !== undefined && validate.authority === engine.peerId;
  const itself = serves && deps.server === true;
  /** Whoever this node writes for: named in the event, so that no device takes it for the server's. */
  const user =
    serves && !itself && actor !== undefined && actor.account !== ""
      ? omitUndefined({ id: actor.account, role: actor.role, claims: actor.claims })
      : undefined;
  const localTables = localNames(schema);
  const followers = indexFollowers(schema?.entries ?? []);
  const isLocal = ({ table }: Change) => localTables.has(String(table));
  const before: StateLookup = { row: engine.row, partition: engine.rowPartition };
  /**
   * The actor's verdict on one change — the same AST the device's own validator runs, for another
   * principal, read from the same place: the instance's synced `_policy` doc when the transaction
   * names an instance, the bundled manifest when it does not.
   */
  const actorDenies = (
    change: Change,
    partition: PartitionKey | undefined,
  ): PolicyDenied | undefined => {
    if (actor === undefined || schema === undefined || itself) return undefined;
    const row = before.row(change.table, change.key);
    const patch =
      change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : undefined;
    const source = partition === undefined ? undefined : { partition, rows: before.row };
    const what = `${change.table}.${change.kind}` as const;
    if (can(schema, actor, what, row, patch, source)) return undefined;
    // the same why the receivers would give, asked only now that the answer is no
    const answer = why(schema, actor, what, row, patch, source);
    // what refuses it is this build: the validator says so in its own word
    if (answer.rung === "update") return undefined;
    // no rule to pass: the kind says who authors these rows, and this node is who it names
    if (answer.rung === "kind" && serves && deps.asItself === true) return undefined;
    return createPolicyDenied(change.table, change.key, change.kind, answer);
  };
  /**
   * Locality is the schema's, decided from what the transaction turned out to touch: wholly on
   * `local` tables, the event never leaves this device. A transaction that mixes local and
   * synced tables gets no flag, so its local change fails validation (`LocalOnly`) and the
   * whole transaction rolls back — one event cannot both travel and stay.
   */
  const mutateSettings = (options: WriteOptions, captured: readonly Change[]) => {
    const mutateOptions = {};
    if (options.partition !== undefined)
      Object.assign(mutateOptions, { partition: options.partition });
    if (captured.length > 0 && captured.every(isLocal))
      Object.assign(mutateOptions, { local: true });
    else if (user !== undefined) Object.assign(mutateOptions, { user });
    return mutateOptions;
  };
  /** The verdict on one transaction's changes: the actor's rules, then the schema's ladder. */
  const verdictOn = (
    options: WriteOptions,
    captured: readonly Change[],
  ): Result<void, WriteError> => {
    const [first] = captured;
    if (first === undefined) return Result.ok(undefined);
    // what never leaves this node is no event anybody else reads a name in
    const named = serves && deps.asItself !== true && !captured.every(isLocal) ? actor : undefined;
    const unnamed = named && unnameable(named, options.partition);
    if (unnamed !== undefined) {
      const { table, key, kind } = first;
      return Result.err(
        new PolicyDenied({ table, key, op: kind, message: `${kind} on ${table}: ${unnamed}` }),
      );
    }
    const denied = captured
      // a request to move a row is judged by the ladder, with where it goes in hand
      .filter(({ table }) => table !== RESERVED.moves)
      .filter((change) => !withParent(schema, change, captured, before.row))
      .map((change) => actorDenies(change, options.partition))
      .find((d) => d !== undefined);
    if (denied !== undefined) return Result.err(denied);
    return validate.validate(
      { peerId: engine.peerId, changes: captured, ...mutateSettings(options, captured) },
      before,
    );
  };
  /**
   * {@link verdictOn}, with the rows it reads in memory first: an engine that loads rows on
   * demand reads the ones the changes touch in one read, inside the write's transaction.
   */
  const judge =
    (options: WriteOptions) =>
    (rows: readonly Change[]): Promise<Result<void, WriteError>> => {
      deps.check?.();
      const captured = rows.concat(options.beside ?? []);
      const event = omitUndefined({
        peerId: engine.peerId,
        changes: captured,
        partition: options.partition,
      });
      return engine.read(() => verdictOn(options, captured), readKeys([event]));
    };

  const rehearse: Write["rehearse"] = async (fn, options = {}) => {
    let verdict: Result<void, WriteError> = Result.ok(undefined);
    const captureOptions = {
      followers,
      check: async (captured: readonly Change[]) => {
        verdict = await judge(options)(captured);
        // the verdict is in hand; refusing here is what rolls the whole rehearsal back
        return Result.err(new Rehearsed({ message: "rehearsal rolls back" }));
      },
    };
    if (options.partition !== undefined)
      Object.assign(captureOptions, { partition: options.partition });
    const ran = await captureChanges(driver, tables, fn, captureOptions);
    // a failure that is not the sentinel is a real one — a broken statement, a dead connection
    if (ran.isErr() && !(ran.error instanceof Rehearsed)) return Result.err(ran.error);
    return verdict;
  };

  /** The operation record's seat (book ch. 10) for a synced write, and the id it records under. */
  const recordSeat = (name: string, options: WriteOptions) => {
    const store = deps.operations;
    if (store === undefined) return undefined;
    const id = options.operationId ?? crypto.randomUUID();
    const record = async (event: SyncEvent) => {
      const row = {
        id,
        peer: event.peerId,
        seq: event.seqNum,
        label: name,
        atMs: (deps.now?.() ?? Temporal.Now.instant()).epochMilliseconds,
        // the write's own stamp, so a row can find this record by what it already carries
        hlcMs: event.hlc[0].epochMilliseconds,
        hlcLogical: Number(event.hlc[1]),
      };
      (await store.record(row)).unwrap();
    };
    return { id, record };
  };

  const write: Write = Object.assign(
    (label: WriteLabel, fn: () => Promise<void>, options: WriteOptions = {}) =>
      Result.gen(async function* () {
        const captureOptions = { check: judge(options), followers };
        if (options.partition !== undefined)
          Object.assign(captureOptions, { partition: options.partition });
        let operationId: string | undefined;
        /*
         * The app's statements, the event, its ledger row and the state commit are one
         * transaction: the engine opens it and runs the capture first inside it. Two — the rows
         * committed, then the event — left a row with no event behind a crash between them, a
         * write that is local forever and that nothing can see (RFC-0022).
         */
        const event = yield* Result.await(
          engine.mutateCaptured(
            async () => {
              const captured = await captureWithin(driver, tables, fn, captureOptions);
              if (captured.isErr()) return Result.err(captured.error);
              const changes = [...captured.value, ...(options.beside ?? [])];
              const name = label instanceof Function ? label(changes) : label;
              const mutateOptions = mutateSettings(options, changes);
              if (deps.check) Object.assign(mutateOptions, { beforeAppend: deps.check });
              // local-only writes never travel, so they get no record
              const seat =
                changes.length > 0 && !("local" in mutateOptions)
                  ? recordSeat(name, options)
                  : undefined;
              if (seat !== undefined) {
                operationId = seat.id;
                Object.assign(mutateOptions, { record: seat.record });
              }
              return Result.ok({ procedure: procedure(name), changes, options: mutateOptions });
            },
            // for an engine with no `atomic`: the statements commit here, the event after them
            { around: (body) => inTransaction(driver, body) },
          ),
        );
        const receipt = {
          eventId: event.id,
          changes: event.changes,
          hlcMs: event.hlc[0].epochMilliseconds,
        };
        if (operationId !== undefined) Object.assign(receipt, { operationId });
        return Result.ok(receipt);
      }),
    { rehearse },
  );
  return write;
}
