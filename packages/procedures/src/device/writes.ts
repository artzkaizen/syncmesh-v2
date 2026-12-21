import type { Result as ResultType } from "@syncmesh/result";
import type { OperationRow } from "@syncmesh/storage";

import { eventId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Ledger, SeatFacts } from "./client.js";
import type { WriteError } from "./errors.js";
import type { DeviceId, WriteStatus } from "./status.js";
import type { Change } from "./write.js";

import { NothingWritten, StoreFailed, asError } from "../errors.js";
import { named } from "./errors.js";
import { writeStatus } from "./status.js";
import { refusedChanges, watchStatus } from "./write.js";

/**
 * A write as this device's ledger remembers it: which, when, and what has happened to it since.
 *
 * The ledger keeps no more of a write than this. The rows it wrote are in the device's log, and
 * its input is kept nowhere, so an entry cannot be submitted again from here; nothing records
 * that an entry was dismissed either. Those belong with the server's own record of what it
 * refused (plan/api-redesign.md section 13, step 5).
 */
export interface RecordedWrite {
  readonly id: string;
  /** The procedure that made it, as `"notes.add"`. */
  readonly procedure: string;
  readonly at: Temporal.Instant;
  readonly status: () => WriteStatus;
  readonly subscribe: (listener: (status: WriteStatus) => void) => () => void;
  /**
   * The rows a refused write wrote, as this device wrote them: kept when the server's blank took
   * the write out of this device's log. Empty for every other entry, whose rows are in the log.
   */
  readonly changes: readonly Change[];
  /**
   * Takes a refused write out of {@link Writes.refused}: the app has shown it, or written it
   * again. A write the server did not refuse is left as it is.
   */
  readonly dismiss: () => Promise<ResultType<void, StoreFailed>>;
}

/** The ledger of this device's writes. */
export interface Writes {
  /** Every write no other device has signed for holding, oldest first: what only this device has. */
  readonly unsent: () => Promise<ResultType<readonly RecordedWrite[], StoreFailed>>;
  /** Every write the server has turned away, oldest first. */
  readonly refused: () => Promise<ResultType<readonly RecordedWrite[], StoreFailed>>;
  readonly get: (id: string) => Promise<ResultType<RecordedWrite | undefined, StoreFailed>>;
  /**
   * Takes one of this device's last writes back: a new write that puts each row it changed as it
   * was before, made here and synced like any other. `NothingWritten` when the ledger holds no
   * such write, or it is too far back to take back.
   *
   * @param write The value a call returned, or an entry of this ledger.
   */
  readonly undo: (write: { readonly id: string }) => Promise<ResultType<void, WriteError>>;
  /** Calls `listener` for each write the server refused or wrote over. Returns the way to stop. */
  readonly onCorrected: (listener: (write: RecordedWrite) => void) => () => void;
}

/** What the ledger's members read through. */
export interface WritesDeps {
  readonly ledger: () => Ledger | undefined;
  readonly server: () => DeviceId | undefined;
  /** Resolves once this device's copy can be read; at once with why, where it will not open. */
  readonly usable: () => Promise<ResultType<void, StoreFailed>>;
  /** What the open copy has, where it is open. */
  readonly facts: () => SeatFacts | undefined;
  /** A subscription to the open copy, attached now or once it is open. */
  readonly whenOpen: (
    attach: (facts: SeatFacts, listener: () => void) => () => void,
  ) => (listener: () => void) => () => void;
}

/** `client.writes` over one device's ledger. */
export function createWrites(deps: WritesDeps): Writes {
  const { ledger } = deps;
  const recorded = (row: OperationRow): RecordedWrite => {
    const watched = watchStatus(deps, row.id);
    return {
      id: row.id,
      procedure: row.label,
      at: Temporal.Instant.fromEpochMilliseconds(row.hlcMs ?? row.atMs),
      status: watched.status,
      subscribe: watched.subscribe,
      changes: refusedChanges(row),
      dismiss: async () => {
        const dismissed = (await ledger()?.dismiss?.(row.peer, row.seq)) ?? Result.ok(undefined);
        return dismissed.mapError(failed);
      },
    };
  };
  const failed = (cause: Error) =>
    new StoreFailed({
      message: `this device's write ledger could not be read: ${cause.message}`,
      cause,
    });
  /** The writes nobody else holds, each with what the server's own node has said of it. */
  const unsettled = async (): Promise<ResultType<readonly OperationRow[], StoreFailed>> => {
    const open = await deps.usable();
    if (open.isErr()) return Result.err(open.error);
    const rows = (await ledger()?.unsettled()) ?? Result.ok([]);
    return rows.mapError(failed);
  };
  /** One row of the ledger by its id, once the copy can be read. */
  const row = async (id: string): Promise<ResultType<OperationRow | undefined, StoreFailed>> => {
    const open = await deps.usable();
    if (open.isErr()) return Result.err(open.error);
    const found = (await ledger()?.get(id)) ?? Result.ok(undefined);
    return found.mapError(failed);
  };
  /**
   * The writes the server turned away: the ones the ledger keeps with its answer, where it keeps
   * answers, and otherwise the ones nobody holds that its receipts refuse.
   */
  const refusedRows = async (): Promise<ResultType<readonly OperationRow[], StoreFailed>> => {
    const open = await deps.usable();
    if (open.isErr()) return Result.err(open.error);
    const kept = await ledger()?.refused?.();
    if (kept !== undefined) return kept.mapError(failed);
    return (await unsettled()).map((rows) => rows.filter((row) => answered(row) === "refused"));
  };
  const UNDO = "writes.undo";
  const answered = (row: OperationRow) => writeStatus({ row, vouches: [] }, deps.server()).server;
  return {
    unsent: async () => {
      const open = await deps.usable();
      if (open.isErr()) return Result.err(open.error);
      const rows = (await ledger()?.soleCustody()) ?? Result.ok([]);
      return rows.mapError(failed).map((unsigned) => unsigned.map(recorded));
    },
    refused: async () => (await refusedRows()).map((rows) => rows.map(recorded)),
    get: async (id) =>
      (await row(id)).map((found) => (found === undefined ? undefined : recorded(found))),
    undo: async (write) => {
      const found = await row(write.id);
      if (found.isErr()) return Result.err(found.error);
      const revert = deps.facts()?.revert;
      if (found.value === undefined || revert === undefined)
        return Result.err(
          new NothingWritten({
            path: UNDO,
            message: `this device's ledger holds no write ${write.id} to take back`,
          }),
        );
      const { peer, seq } = found.value;
      const taken = await Result.tryPromise({
        try: () => revert(eventId(peer, seq)),
        catch: asError,
      });
      const reverted = taken.andThen((inner) => inner.mapError(asError));
      if (reverted.isOk()) return Result.ok(undefined);
      // too far back, or made by another device: there is nothing here to take back
      if ("_tag" in reverted.error && reverted.error._tag === "CannotRevert")
        return Result.err(new NothingWritten({ path: UNDO, message: reverted.error.message }));
      // no body of the app's ran here: what failed is this device taking its own write back
      return named(
        {},
        reverted.error,
        (thrown) =>
          new StoreFailed({
            message: `this device could not take the write back: ${thrown.message}`,
            cause: thrown,
          }),
      );
    },
    onCorrected: (listener) => {
      const told = new Set<string>();
      const look = async (): Promise<void> => {
        const rows = [...(await unsettled()).unwrapOr([]), ...(await refusedRows()).unwrapOr([])];
        for (const row of rows) {
          const state = answered(row);
          if ((state !== "refused" && state !== "corrected") || told.has(row.id)) continue;
          told.add(row.id);
          listener(recorded(row));
        }
      };
      const changed = (): void => void look().catch(() => undefined);
      // what was refused before this was asked is told too, a reload included
      changed();
      return deps.whenOpen((facts, tell) => facts.operations?.onChange(tell) ?? (() => undefined))(
        changed,
      );
    },
  };
}
