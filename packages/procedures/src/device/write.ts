import type { CellValue, Change as EventChange, EventId, PeerId, SeqNum } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { OperationRow, VouchRow } from "@syncmesh/storage";

import { createLatestRead } from "@syncmesh/client";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { decodeEventCore } from "@syncmesh/wire";

import type { DeviceId, WriteRecord, WriteStatus } from "./status.js";

import { NotYet, Refused } from "./errors.js";
import { NOT_REACHED, sameStatus, writeStatus } from "./status.js";

/** One row a write inserted, updated or deleted, as this device wrote it. */
export interface Change {
  readonly table: string;
  readonly kind: "insert" | "update" | "delete";
  readonly key: string;
  /** The row an insert wrote, or the columns an update set. Absent for a delete. */
  readonly row?: Readonly<Record<string, CellValue>>;
}

/** How long a wait may last: a `Temporal.Duration`, or its fields, as in `{ seconds: 30 }`. */
export interface Wait {
  readonly within: Temporal.Duration | Temporal.DurationLike;
}

/**
 * A write this device has committed: what was written, and what has happened to it since.
 *
 * @example
 * const written = await api.notes.add({ id, body });
 * if (written.isErr()) return setFailure(written.error.message);
 * written.value.status().server; // "not-reached" until the server answers
 */
export interface Write<T> {
  /** What the handler returned. */
  readonly data: T;
  /** Every row this write inserted, updated or deleted, as this device wrote it. */
  readonly changes: readonly Change[];
  /** Names this write, in `client.writes` too. */
  readonly id: string;
  /** The partition it went to, by its id: `{ organizationId: "acme" }`. Empty for a procedure in none. */
  readonly partition: Readonly<Record<string, string>>;
  readonly at: Temporal.Instant;
  /** What has happened to it since, as last read from this device's ledger. */
  readonly status: () => WriteStatus;
  /** Calls `listener` each time the status changes. Returns the way to stop. */
  readonly subscribe: (listener: (status: WriteStatus) => void) => () => void;
  /** Waits, for at most `within`, for the server's answer. */
  readonly accepted: (wait: Wait) => Promise<ResultType<void, Refused | NotYet>>;
  /** Waits, for at most `within`, for one named device to sign for holding it. */
  readonly heldBy: (device: DeviceId, wait: Wait) => Promise<ResultType<void, NotYet>>;
}

/** The reads of a write ledger a status is composed from; the engine's and a tab's both have them. */
export interface StatusLedger {
  readonly get: (id: string) => PromiseLike<ResultType<OperationRow | undefined, Error>>;
  readonly vouches: (peer: PeerId, seq: SeqNum) => Promise<ResultType<readonly VouchRow[], Error>>;
  readonly onChange: (listener: () => void) => () => void;
}

/** Where a status comes from: the ledger, when there is one, and which device is the server's. */
export interface StatusSource {
  readonly ledger: () => StatusLedger | undefined;
  readonly server: () => DeviceId | undefined;
}

/** One record with its vouches; `undefined` when no row carries the id. */
const readRecord = (ledger: StatusLedger, id: string) =>
  Result.gen(async function* () {
    const row = yield* Result.await(Promise.resolve(ledger.get(id)));
    if (row === undefined) return Result.ok(undefined);
    const vouches = yield* Result.await(ledger.vouches(row.peer, row.seq));
    return Result.ok<WriteRecord>({ row, vouches });
  });

/** A status that is read now, watched, or waited on; shared by a write and by the ledger's own list. */
export function watchStatus(source: StatusSource, id: string) {
  const listeners = new Set<(status: WriteStatus) => void>();
  let held = NOT_REACHED;
  let off: (() => void) | undefined;
  const reread = async (): Promise<void> => {
    const ledger = source.ledger();
    if (ledger === undefined) return;
    const record = await readRecord(ledger, id);
    // a read that failed says nothing of the write: what was read last stands
    if (record.isErr()) return;
    const read = writeStatus(record.value, source.server());
    if (sameStatus(held, read)) return;
    held = read;
    for (const listener of listeners) listener(held);
  };
  const refresh = createLatestRead(() => reread().catch(() => undefined));
  const subscribe = (listener: (status: WriteStatus) => void): (() => void) => {
    listeners.add(listener);
    off ??= source.ledger()?.onChange(refresh);
    refresh();
    return () => {
      if (!listeners.delete(listener) || listeners.size > 0) return;
      off?.();
      off = undefined;
    };
  };
  /** Settles with the first status `done` answers for, or with `NotYet` once `within` has passed. */
  const until = <E>(
    wait: Wait,
    what: string,
    done: (status: WriteStatus) => ResultType<void, E> | undefined,
  ): Promise<ResultType<void, E | NotYet>> =>
    new Promise((resolve) => {
      const within = Temporal.Duration.from(wait.within);
      let stop = (): void => undefined;
      const timer = setTimeout(() => {
        stop();
        resolve(
          Result.err(new NotYet({ message: `${what} within ${within.toString()}: not yet` })),
        );
      }, within.total("milliseconds"));
      stop = subscribe((status) => {
        const answer = done(status);
        if (answer === undefined) return;
        clearTimeout(timer);
        stop();
        resolve(answer);
      });
      const now = done(held);
      if (now === undefined) return;
      clearTimeout(timer);
      stop();
      resolve(now);
    });
  return {
    /** The last reading; asking also starts a fresh read, so a caller that only polls still converges. */
    status: (): WriteStatus => {
      if (listeners.size === 0) refresh();
      return held;
    },
    subscribe,
    until,
  };
}

/** A change of the event in an app's words; `undefined` for one that is not a row's. */
const rowChange = (change: EventChange): Change | undefined => {
  if (change.kind !== "insert" && change.kind !== "update" && change.kind !== "delete")
    return undefined;
  const said = { table: change.table, kind: change.kind, key: change.key };
  const cells =
    change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : undefined;
  if (cells === undefined) return said;
  // a column whose name starts with `_` is the library's own, such as the partition a row is in
  const row = Object.fromEntries([...cells].filter(([column]) => !column.startsWith("_")));
  return { ...said, row };
};

/** The rows a refused write wrote, read from the write as the ledger kept it; none for any other. */
export const refusedChanges = (row: Pick<OperationRow, "refused">): readonly Change[] =>
  row.refused === undefined
    ? []
    : decodeEventCore(row.refused)
        .map((event) => event.changes.flatMap((change) => rowChange(change) ?? []))
        .unwrapOr([]);

/** What a commit leaves behind for the write it becomes. */
export interface Committed<T> {
  readonly data: T;
  readonly eventId: EventId;
  readonly operationId?: string;
  readonly changes?: readonly EventChange[];
  readonly hlcMs?: number;
}

/** The write a committed call hands back. */
export function createWrite<T>(
  source: StatusSource,
  committed: Committed<T>,
  partition: Readonly<Record<string, string>>,
): Write<T> {
  const id = committed.operationId ?? committed.eventId;
  const watched = watchStatus(source, id);
  return {
    data: committed.data,
    changes: (committed.changes ?? []).flatMap((change) => rowChange(change) ?? []),
    id,
    partition,
    at:
      committed.hlcMs === undefined
        ? Temporal.Now.instant()
        : Temporal.Instant.fromEpochMilliseconds(committed.hlcMs),
    status: watched.status,
    subscribe: watched.subscribe,
    accepted: (wait) =>
      watched.until(wait, "the server's answer", (status) => {
        if (status.server === "accepted" || status.server === "corrected")
          return Result.ok(undefined);
        if (status.server !== "refused" || status.reason === undefined) return undefined;
        return Result.err(new Refused({ reason: status.reason, message: status.reason.message }));
      }),
    heldBy: (device, wait) =>
      watched.until(wait, `${device} holding this write`, (status) => {
        // the server is told apart from the devices, and has stored what it accepted
        const holds =
          device === source.server()
            ? status.server === "accepted" || status.server === "corrected"
            : status.heldBy.some((holder) => holder.device === device);
        return holds ? Result.ok(undefined) : undefined;
      }),
  };
}
