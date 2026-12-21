import type { Result as ResultType } from "@syncmesh/result";
import type { OperationRow } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Ledger, SeatFacts } from "./client.js";
import type { DeviceId, WriteStatus } from "./status.js";

import { StoreFailed } from "../errors.js";
import { writeStatus } from "./status.js";
import { watchStatus } from "./write.js";

/** A write as this device's ledger remembers it: which, when, and what has happened to it since. */
export interface RecordedWrite {
  readonly id: string;
  /** The procedure that made it, as `"notes.add"`. */
  readonly procedure: string;
  readonly at: Temporal.Instant;
  readonly status: () => WriteStatus;
  readonly subscribe: (listener: (status: WriteStatus) => void) => () => void;
}

/** The ledger of this device's writes. */
export interface Writes {
  /** Every write no other device has signed for holding, oldest first: what only this device has. */
  readonly unsent: () => Promise<ResultType<readonly RecordedWrite[], StoreFailed>>;
  /** Every write the server has turned away, oldest first. */
  readonly refused: () => Promise<ResultType<readonly RecordedWrite[], StoreFailed>>;
  readonly get: (id: string) => Promise<ResultType<RecordedWrite | undefined, StoreFailed>>;
  /** Calls `listener` for each write the server refused or wrote over. Returns the way to stop. */
  readonly onCorrected: (listener: (write: RecordedWrite) => void) => () => void;
}

/** What the ledger's members read through. */
export interface WritesDeps {
  readonly ledger: () => Ledger | undefined;
  readonly server: () => DeviceId | undefined;
  /** This device's copy is open. */
  readonly ready: Promise<void>;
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
    };
  };
  const failed = (cause: Error) =>
    new StoreFailed({
      message: `this device's write ledger could not be read: ${cause.message}`,
      cause,
    });
  /** The writes nobody else holds, each with what the server's own node has said of it. */
  const unsettled = async () => {
    await deps.ready;
    const rows = (await ledger()?.unsettled()) ?? Result.ok([]);
    return rows.mapError(failed);
  };
  const answered = (row: OperationRow) => writeStatus({ row, vouches: [] }, deps.server()).server;
  return {
    unsent: async () => {
      await deps.ready;
      const rows = (await ledger()?.soleCustody()) ?? Result.ok([]);
      return rows.mapError(failed).map((unsigned) => unsigned.map(recorded));
    },
    refused: async () =>
      (await unsettled()).map((rows) =>
        rows.filter((row) => answered(row) === "refused").map(recorded),
      ),
    get: async (id) => {
      await deps.ready;
      const row = (await ledger()?.get(id)) ?? Result.ok(undefined);
      return row
        .mapError(failed)
        .map((found) => (found === undefined ? undefined : recorded(found)));
    },
    onCorrected: (listener) => {
      const told = new Set<string>();
      const look = async (): Promise<void> => {
        const rows = await unsettled();
        for (const row of rows.unwrapOr([])) {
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
