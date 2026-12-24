import type { RowWrite, StoredEvent } from "@syncmesh/engine";
import type {
  CellValue,
  ColumnName,
  PartitionKey,
  Procedure,
  Stamp,
  SyncEvent,
} from "@syncmesh/kernel";
import type { Act } from "@syncmesh/storage";

import { compareStamp, eventStamp } from "@syncmesh/kernel";
import { readFileRef } from "@syncmesh/schema";
import { forgetRows, loadRows } from "@syncmesh/storage";
import { issueBlank } from "@syncmesh/wire";

import type { DutyServer } from "./duty-server.js";
import type { OpenedPartition, OpenedWrite } from "./sealed.js";
import type { Blanks } from "./withhold.js";

import { asError } from "../errors.js";
import { writeKeys } from "./collect.js";
import { isSealed, openPartition, sealedNames, writeIn } from "./sealed.js";
import { announce } from "./withhold.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
const RESTATE = "rows.restate" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const slot = (table: string, key: string): string => `${table}\u0000${key}`;

/** Which writes of one partition an act takes out of the log. */
export interface Doomed {
  readonly events: readonly StoredEvent[];
  /** The rows those writes touched that stay, each with the values they wrote. */
  readonly staying: readonly (readonly [string, string])[];
}

/** The writes of one partition that touched an act's rows, or are its person's own. */
export async function findDoomed(
  { mesh }: DutyServer,
  act: Pick<Act, "rows" | "clears" | "about">,
  partition: PartitionKey | undefined,
  /** A sealed partition the act may read, opened; one it may not is only ever erased whole. */
  opened?: OpenedPartition,
): Promise<Doomed> {
  const user = "user" in act.about ? act.about.user : undefined;
  const devices = new Set(
    user === undefined
      ? []
      : mesh.grants.all().flatMap(({ account, device }) => (account === user ? [device] : [])),
  );
  const gone = new Set(
    act.rows
      .filter((each) => each.partition === partition)
      .flatMap(({ keys }) =>
        Object.entries(keys).flatMap(([table, set]) => set.map((key) => slot(table, key))),
      ),
  );
  const cleared = new Set(
    act.clears
      .filter((each) => each.partition === partition)
      .map(({ table, key }) => slot(table, key)),
  );
  const whole = "partition" in act.about;
  const doomed = (event: SyncEvent): boolean => {
    if (event.blank !== undefined || event.partition !== partition) return false;
    if (event.sealed === true) return whole && event.peerId !== mesh.engine.peerId;
    if (event.changes.every(({ table }) => String(table).startsWith("_"))) return false;
    if (whole || devices.has(event.peerId)) return true;
    if (user !== undefined && event.user?.id === user) return true;
    return event.changes.some(({ table, key }) => {
      const at = slot(table, key);
      return gone.has(at) || cleared.has(at);
    });
  };
  const all = async (): Promise<readonly OpenedWrite[]> =>
    (
      await mesh.engine.eventsSince(
        new Map(),
        partition === undefined ? {} : { partitions: [partition] },
      )
    )
      .unwrap()
      .map((held) => ({ held, event: held.event }));
  const writes = (opened?.writes ?? (await all())).filter(({ event }) => doomed(event));
  const events = writes.map(({ held }) => held);
  const staying = new Map<string, readonly [string, string]>();
  for (const { event } of writes)
    for (const { table, key } of event.changes)
      if (!gone.has(slot(table, key))) staying.set(slot(table, key), [table, key]);
  return { events, staying: [...staying.values()] };
}

/** What stays of rows whose writes go: the cells those writes wrote, by row, as they now stand. */
async function restated(
  { driver, schema }: DutyServer,
  { events, staying }: Doomed,
  opened: OpenedPartition | undefined,
): Promise<readonly (readonly [RowWrite, ReadonlyMap<ColumnName, CellValue>])[]> {
  if (staying.length === 0) return [];
  const byTable = new Map<string, string[]>();
  for (const [table, key] of staying) byTable.set(table, [...(byTable.get(table) ?? []), key]);
  const rows =
    opened === undefined
      ? (await loadRows(driver, writeKeys(byTable))).unwrap()
      : staying.flatMap(([table, key]) => opened.rows.get(table)?.get(key) ?? []);
  const stamps: readonly Stamp[] = events.map(({ event }) => eventStamp(event));
  return rows.flatMap((row) => {
    const entry = schema.entries.find((each) => each.table.name === row.table);
    if (entry === undefined || row.record.writeStamp === undefined) return [];
    const plain = new Set(
      Object.entries(entry.table.columns).flatMap(([name, { def }]) => {
        const stored = entry.table.columnNames[name];
        // a counter and a document are joined from many writes: what one of them said is not a value
        return def.merge === undefined && def.doc === undefined && stored !== undefined
          ? [stored]
          : [];
      }),
    );
    const cells = new Map<ColumnName, CellValue>();
    for (const [column, cell] of row.record.cells)
      if (plain.has(column) && stamps.some((stamp) => compareStamp(stamp, cell.stamp) === 0))
        cells.set(column, cell.value);
    return cells.size === 0 ? [] : [[row, cells] as const];
  });
}

/** Takes a file the erased rows named from a partition, where no row left there names it. */
async function dropFiles(
  server: DutyServer,
  rows: readonly RowWrite[],
  sealed: PartitionKey | undefined,
): Promise<number> {
  const refs = new Map<string, readonly [PartitionKey, string]>();
  for (const { table, record } of rows) {
    const files = server.schema.entries.find((each) => each.table.name === table)?.files;
    for (const [column, cell] of record.cells) {
      const ref = files?.has(column) === true ? readFileRef(cell.value) : undefined;
      if (ref === undefined) continue;
      if (sealed !== undefined)
        for (const name of sealedNames(server, sealed, ref.hash))
          refs.set(`${sealed} ${name}`, [sealed, name]);
      else if (record.partition !== undefined)
        refs.set(`${record.partition} ${ref.hash}`, [record.partition, ref.hash]);
    }
  }
  let dropped = 0;
  for (const [partition, hash] of refs.values())
    if (await server.files.release(partition, hash)) dropped += 1;
  return dropped;
}

/** An act's rows in one opened partition, as they were. */
const erasedRows = (act: Act, { partition, rows }: OpenedPartition): readonly RowWrite[] =>
  act.rows
    .filter((each) => each.partition === partition)
    .flatMap(({ keys }) =>
      Object.entries(keys).flatMap(([table, set]) =>
        set.flatMap((key) => rows.get(table)?.get(key) ?? []),
      ),
    );

/** What was taken out of one partition: how much, and the blanks that stand there now. */
interface Emptied extends Pick<Act, "events" | "files"> {
  readonly wires: readonly Uint8Array[];
}

/** Says again, as the server's own write, what doomed writes said of rows that stay. */
async function restate(
  server: DutyServer,
  doomed: Doomed,
  partition: PartitionKey | undefined,
  opened: OpenedPartition | undefined,
): Promise<void> {
  const again = await restated(server, doomed, opened);
  if (partition !== undefined) await server.serve(partition);
  if (again.length === 0) return;
  const written = await writeIn(server, partition, () =>
    server.mesh.engine.mutate(
      RESTATE,
      (tx) => {
        for (const [{ table, key }, cells] of again) tx.update(table, key, cells);
      },
      { server: true, ...(partition !== undefined && { partition }) },
    ),
  );
  if (written.isErr()) throw asError(written.error);
}

/** Takes an act's writes out of one partition's log, for a signed blank each; nothing where it has none. */
async function empty(
  server: DutyServer,
  act: Act,
  partition: PartitionKey | undefined,
  options: { readonly files: boolean },
): Promise<Emptied | undefined> {
  const { mesh, signer } = server;
  const sealed = isSealed(server, partition) ? partition : undefined;
  // rows of a sealed partition are only ever here because the act was told to open it
  const reads = act.rows.some((each) => each.partition === partition);
  const opened = sealed && reads ? await openPartition(server, sealed) : undefined;
  const doomed = await findDoomed(server, act, partition, opened);
  if (doomed.events.length === 0) return undefined;
  await restate(server, doomed, partition, opened);
  const made = doomed.events.map(({ event, core }) =>
    issueBlank(signer, event, { reason: "erased", tag: "RowWithheld" }, core),
  );
  const taken = await mesh.engine.receiveJudged(
    made.map(({ event, core, sig }) => ({ event, core, sig })),
  );
  if (taken.isErr()) throw asError(taken.error);
  const files = async (): Promise<number> => {
    if (sealed === undefined || !options.files) return 0;
    return opened === undefined
      ? server.files.releaseAll(sealed)
      : dropFiles(server, erasedRows(act, opened), sealed);
  };
  return { events: made.length, files: await files(), wires: made.map(({ wire }) => wire) };
}

/**
 * Takes an act's rows out of everything the server keeps, and has every device do the same: each
 * write that touched them leaves the log for a signed blank, what those writes said of rows that
 * stay is said again by the server, and the kept rows, their documents and their files go.
 */
export async function destroy(
  server: DutyServer,
  act: Act,
  options: { readonly files: boolean },
): Promise<Pick<Act, "events" | "files">> {
  const { driver } = server;
  const blanks = new Map<PartitionKey | undefined, readonly Uint8Array[]>();
  const places = new Set([...act.rows, ...act.clears].map(({ partition }) => partition));
  if ("partition" in act.about) places.add(act.about.partition);
  if ("user" in act.about) for (const place of server.places()) places.add(place);
  let [events, files] = [0, 0];
  for (const partition of places) {
    const emptied = await empty(server, act, partition, options);
    if (emptied === undefined) continue;
    events += emptied.events;
    files += emptied.files;
    blanks.set(partition, emptied.wires);
  }
  await announce(server, act, { blanks: blanks satisfies Blanks });
  const keys = new Map<string, string[]>();
  for (const { keys: named } of act.rows)
    for (const [table, set] of Object.entries(named))
      keys.set(table, [...(keys.get(table) ?? []), ...set]);
  const gone = (await loadRows(driver, writeKeys(keys))).unwrap();
  await forgetRows(driver, writeKeys(keys));
  return { events, files: files + (options.files ? await dropFiles(server, gone, undefined) : 0) };
}
