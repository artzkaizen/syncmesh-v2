import type { Mesh } from "@syncmesh/client";
import type { Log, StoredEvent } from "@syncmesh/engine";
import type { Procedure } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";
import type { Identity } from "@syncmesh/wire";

import { createLogger } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { ActAsked, ActReading } from "../duties/act-types.js";
import type { Duties } from "../duties/acts.js";
import type { DutyServer } from "../duties/duty-server.js";
import type { DutyAsks, DutyOperations } from "../duties/surface.js";

import { ActRefused } from "../duties/act-types.js";
import { openDuties } from "../duties/acts.js";
import { collect, writeKeys } from "../duties/collect.js";
import { dutyOperations } from "../duties/surface.js";
import { asError } from "../errors.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
/** A member's delete of rows an owner is to erase, by how long the owner leaves them hidden first. */
const ERASE = "rows.erase" as Procedure;
const ERASE_NOW = "rows.erase-now" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

const refused = (message: string): ResultType<never, ActRefused> =>
  Result.err(new ActRefused({ message }));

const ELSEWHERE =
  "only a group's owner erases and restricts from a phone. On a client with a server, call `server.erase` in the server's code; in a group that shares one key nobody can, because every device holds that key";

const nowhere = () => Promise.resolve(refused(ELSEWHERE));

/** The duties on a client that has a server, or whose group nobody owns. */
export const NO_DUTIES: DutyOperations = dutyOperations(
  { entries: [] },
  { make: nowhere, get: nowhere, list: nowhere, end: nowhere, read: nowhere },
);

type OpenMesh = Pick<Mesh, "engine" | "grants" | "auth">;

/** The parts of a client's options its duties are made from. */
interface DutyOptions {
  readonly schema: DutyServer["schema"];
  readonly storage?: { readonly driver?: SqlDriver };
  readonly clock?: () => Temporal.Instant;
  readonly log?: Log;
}

/** The group a device is in, as far as its duties ask. */
interface DutyGroup {
  /** This device's own key where it owns its group; `undefined` where another device does. */
  readonly owner: () => Identity | undefined;
  readonly access: { readonly group: { readonly name: string } | undefined };
}

const NONE = { members: NO_DUTIES, asks: undefined, close: (): void => undefined };

/** {@link deviceDuties} for a client that may be in a group, and none for any other. */
export const openDeviceDuties = (
  group: DutyGroup | undefined,
  opened: Promise<OpenMesh>,
  options: DutyOptions,
) => (group === undefined ? NONE : deviceDuties(group, opened, options));

/**
 * `client.erase` and `client.restrict` in a group with no server (plan/api-redesign.md, 15.15).
 * An owner's phone carries them out as a server does. Any other device deletes the rows, held to
 * the table's delete rule like every delete, and an owner's phone that hears of it erases them.
 */
function deviceDuties(group: DutyGroup, opened: Promise<OpenMesh>, options: DutyOptions) {
  const { schema, storage, clock: now = () => Temporal.Now.instant() } = options;
  const driver = storage?.driver;
  const log = createLogger(options.log);
  const groupName = (): string | undefined => group.access.group?.name;
  let duties: Duties | undefined;
  let stop = (): void => undefined;
  let closed = false;

  const served = (mesh: OpenMesh, over: SqlDriver, signer: Identity): DutyServer => ({
    mesh,
    schema,
    driver: over,
    log,
    now,
    signer,
    // an owner's own access names the group, and what it does not name it holds nothing of
    serve: () => Promise.resolve(),
    places: () => mesh.grants.latest(mesh.engine.peerId)?.partitions ?? [],
    // a phone sweeps the files no row names by itself
    files: { release: () => Promise.resolve(false), releaseAll: () => Promise.resolve(0) },
    // a member of a sealed partition reads it, and so does its owner
    sealedKeys: undefined,
    restored: false,
    fileStore: undefined,
  });

  /** Erases what other devices of the group asked for: rows they deleted to have them erased. */
  const heed = async (asked: readonly StoredEvent[], own: Duties): Promise<void> => {
    for (const { event } of asked) {
      if (event.procedure !== ERASE && event.procedure !== ERASE_NOW) continue;
      const keys: Record<string, string[]> = {};
      for (const { kind, table, key } of event.changes)
        if (kind === "delete") (keys[table] ??= []).push(key);
      const after = event.procedure === ERASE ? SEVEN_DAYS : 0;
      const made = await own.make({ kind: "erased", what: { keys }, after });
      if (made.isErr())
        log.warn("storage.notice", "rows a member asked to have erased could not be", {
          cause: made.error,
        });
    }
  };

  const open = async (): Promise<void> => {
    const mesh = await opened;
    const signer = group.owner();
    if (signer === undefined || driver === undefined || closed) return;
    const own = await openDuties(served(mesh, driver, signer));
    if (closed) return own.close();
    duties = own;
    let order = Promise.resolve();
    const work = (asked: readonly StoredEvent[]): void => {
      order = order
        .then(() => heed(asked, own))
        .catch((cause: unknown) =>
          log.warn("storage.notice", "what a member asked to have erased was not read", { cause }),
        );
    };
    const offStored = mesh.engine.onStored(work);
    stop = () => {
      offStored();
      own.close();
    };
    // asked while this phone was off, or as it was closed: a row already erased is not named again
    work((await mesh.engine.eventsSince(new Map())).unwrapOr([]));
  };
  const opening = open();
  opening.catch((cause: unknown) => {
    if (!closed) log.warn("storage.notice", "this group's erasures could not be opened", { cause });
  });

  /** A member's own part: deletes the rows here and everywhere, marked for an owner to erase. */
  const askOwner = async ({
    kind,
    what,
    after,
  }: ActAsked): Promise<ResultType<ActReading, Error>> => {
    const mesh = await opened;
    const name = groupName() ?? "the group";
    if (driver === undefined) return refused(ELSEWHERE);
    if (kind !== "erased" || "partition" in what)
      return refused(`only an owner of ${name} does that, from their phone`);
    if ("user" in what && what.user !== mesh.auth.principal()?.account)
      return refused(`only an owner of ${name} erases what is somebody else's`);
    const { rows, clears } = await collect({ schema, driver }, what);
    const at = now().epochMilliseconds;
    let count = 0;
    for (const { partition, keys } of rows) {
      const written = await mesh.engine.mutate(
        after <= 0 ? ERASE_NOW : ERASE,
        (tx) => {
          for (const [table, set] of writeKeys(Object.entries(keys)))
            for (const key of set) tx.delete(table, key);
        },
        partition === undefined ? {} : { partition },
      );
      if (written.isErr()) return Result.err(asError(written.error));
      count += Object.values(keys).reduce((sum, set) => sum + set.length, 0);
    }
    if (count === 0)
      return refused(
        clears.length > 0
          ? `only an owner of ${name} empties what is yours in rows that stay`
          : "no row is that one",
      );
    return Result.ok({
      id: "",
      kind,
      state: "hidden",
      reason: undefined,
      until: undefined,
      madeAt: at,
      takesEffect: at + after,
      rows: count,
      events: 0,
      files: 0,
      devices: {
        heard: 0,
        notYet: [],
        ended: 0,
      },
    });
  };

  /** The duties open on this phone, or why only another's has any. */
  const mine = async (): Promise<ResultType<Duties, ActRefused>> => {
    await opening.catch(() => undefined);
    const name = groupName();
    if (duties !== undefined) return Result.ok(duties);
    return refused(
      name === undefined ? ELSEWHERE : `only an owner of ${name} does that, from their phone`,
    );
  };
  const asks: DutyAsks = {
    make: async (asked) => {
      const own = await mine();
      if (own.isOk()) return own.value.make(asked);
      return groupName() === undefined ? own : askOwner(asked);
    },
    get: async (id) => (await mine()).andThenAsync(async (own) => Result.ok(await own.get(id))),
    list: async (kind) =>
      (await mine()).andThenAsync(async (own) => Result.ok(await own.list(kind))),
    end: async (id) => (await mine()).andThenAsync((own) => own.end(id)),
    read: async (id, reason) => (await mine()).andThenAsync((own) => own.read(id, reason)),
  };

  return {
    members: dutyOperations(schema, asks),
    /** The same, before the schema's tables are read into them: what crosses a port. */
    asks,
    close: (): void => {
      closed = true;
      stop();
    },
  };
}
