import type { RowWrite, StoredEvent } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";

import { createEngine, createMemoryEventStore } from "@syncmesh/engine";
import { createHlcClock, partitionKind } from "@syncmesh/kernel";
import { panic } from "@syncmesh/result";
import { rowsWithin } from "@syncmesh/storage";
import { createIdentity, decodeEventCore, randomBytes, sealFile } from "@syncmesh/wire";

import type { What } from "./collect.js";
import type { DutyServer } from "./duty-server.js";

/** The parts of a server that opening a sealed partition takes. */
type Opening = Pick<DutyServer, "mesh" | "schema" | "driver" | "sealedKeys" | "places" | "now">;

/** One write of a sealed partition: as the log holds it, and as its members read it. */
export interface OpenedWrite {
  readonly held: StoredEvent;
  readonly event: StoredEvent["event"];
}

/** A sealed partition, opened for as long as one act takes and kept nowhere. */
export interface OpenedPartition {
  readonly partition: PartitionKey;
  readonly writes: readonly OpenedWrite[];
  /** Its rows as they stand, deleted ones included, by table and key. */
  readonly rows: ReadonlyMap<string, ReadonlyMap<string, RowWrite>>;
}

/** Whether the server keeps a partition's writes without reading them. */
export const isSealed = (
  { schema, sealedKeys }: Pick<DutyServer, "schema" | "sealedKeys">,
  partition: PartitionKey | undefined,
): partition is PartitionKey =>
  sealedKeys !== undefined &&
  partition !== undefined &&
  schema.sealedKinds.has(partitionKind(partition));

/**
 * Opens one sealed partition in memory: its writes read with the keys the server makes for its
 * members, and folded by an engine that writes to nothing.
 *
 * @throws Where a write was sealed under a key this server can no longer make: what it holds
 *   could then neither be found nor erased, and saying it was would be untrue.
 */
export async function openPartition(
  { mesh, sealedKeys, now }: Opening,
  partition: PartitionKey,
): Promise<OpenedPartition> {
  const crypto = sealedKeys?.opener();
  const held = (await mesh.engine.eventsSince(new Map(), { partitions: [partition] })).unwrap();
  const writes = held.flatMap((entry): OpenedWrite[] => {
    if (entry.event.partition !== partition || entry.event.blank !== undefined) return [];
    const event =
      entry.core === undefined
        ? entry.event
        : decodeEventCore(entry.core, crypto).unwrapOr(entry.event);
    if (event.sealed === true)
      return panic(
        `a write in ${partition} was sealed under a key this server can no longer make, so what it holds cannot be read or erased by itself: erase the whole partition`,
      );
    return [{ held: entry, event }];
  });
  const engine = createEngine({
    peerId: createIdentity(randomBytes(32)).unwrap().peerId,
    clock: createHlcClock({ now }),
    store: createMemoryEventStore(),
  });
  (await engine.receiveBatch(writes.map(({ event }) => ({ event })))).unwrap();
  const rows = new Map(
    [...engine.state()].map(([table, records]) => [
      String(table),
      new Map([...records].map(([key, record]) => [String(key), { table, key, record }] as const)),
    ]),
  );
  return { partition, writes, rows };
}

/** The keys of one opened partition's rows an erasure is about, by table. */
async function keysWithin(
  { schema, driver }: Opening,
  opened: OpenedPartition,
  what: What,
): Promise<Readonly<Record<string, readonly string[]>>> {
  const kind = partitionKind(opened.partition);
  const found: Record<string, readonly string[]> = {};
  for (const entry of schema.entries) {
    const name = String(entry.table.name);
    const held = [...(opened.rows.get(name)?.values() ?? [])];
    if (entry.partition !== kind || held.length === 0) continue;
    if ("rows" in what && what.rows.table === name)
      // a condition over the app's columns is asked of a table that shadows the app's own meanwhile
      found[name] = await rowsWithin(driver, entry.table, held, what.rows);
    if ("user" in what && entry.userData !== undefined) {
      const theirs = await rowsWithin(driver, entry.table, held, {
        where: entry.userData.where,
        user: what.user,
      });
      if (theirs.length > 0 && entry.userData.clear !== undefined)
        panic(
          `${name} keeps its rows and empties some of their columns, which a server cannot do in ${opened.partition}: it is sealed. Erase those rows by a condition, or the whole partition`,
        );
      found[name] = theirs;
    }
  }
  return found;
}

/** Every sealed partition with rows an erasure is about, and which. */
export async function collectSealed(
  server: Opening,
  what: What,
): Promise<
  readonly {
    readonly partition: PartitionKey;
    readonly keys: Readonly<Record<string, readonly string[]>>;
  }[]
> {
  const found = [];
  for (const partition of server.places().filter((each) => isSealed(server, each))) {
    const keys = await keysWithin(server, await openPartition(server, partition), what);
    if (Object.values(keys).some((some) => some.length > 0)) found.push({ partition, keys });
  }
  return found;
}

/** The names the files of some opened rows are kept under: one for every key the partition has had. */
export const sealedNames = (
  { sealedKeys }: Pick<DutyServer, "sealedKeys">,
  partition: PartitionKey,
  hash: string,
): readonly string[] =>
  (sealedKeys?.made(partition) ?? []).map((key) => sealFile(key, partition, hash).name);

/** Runs a write of the server's own in a partition, sealed as a member's is where it has to be. */
export const writeIn = <T>(
  server: Pick<DutyServer, "schema" | "sealedKeys">,
  partition: PartitionKey | undefined,
  run: () => Promise<T>,
): Promise<T> =>
  isSealed(server, partition) && server.sealedKeys !== undefined
    ? server.sealedKeys.lend(partition, run)
    : run();

/** Says that an erasure of somebody's rows did not look where the server does not read. */
export const sayUnopened = (
  { mesh, schema, log, sealedKeys }: Pick<DutyServer, "mesh" | "schema" | "log" | "sealedKeys">,
  what: What,
): void => {
  if (!("user" in what)) return;
  const theirs = mesh.grants.all().filter(({ account }) => account === what.user);
  const unread = new Set(
    theirs.flatMap(({ entries }) =>
      [...entries.keys()].filter((each) => isSealed({ schema, sealedKeys }, each)),
    ),
  );
  if (unread.size > 0)
    log.warn(
      "storage.notice",
      `somebody whose rows were erased was in ${String(unread.size)} sealed partition(s), which the server did not open: pass \`openSealed: true\` to erase what is theirs there too`,
    );
};
