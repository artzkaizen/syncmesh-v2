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

import type { OperatedServer } from "../operations/node.js";
import type { Blanks } from "./withhold.js";

import { asError } from "../errors.js";
import { writeKeys } from "./collect.js";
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
  { mesh }: OperatedServer,
  act: Pick<Act, "rows" | "clears" | "about">,
  partition: PartitionKey | undefined,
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
    if (event.changes.every(({ table }) => String(table).startsWith("_"))) return false;
    if (whole || devices.has(event.peerId)) return true;
    if (user !== undefined && event.user?.id === user) return true;
    return event.changes.some(({ table, key }) => {
      const at = slot(table, key);
      return gone.has(at) || cleared.has(at);
    });
  };
  const held = (
    await mesh.engine.eventsSince(
      new Map(),
      partition === undefined ? {} : { partitions: [partition] },
    )
  ).unwrap();
  const events = held.filter(({ event }) => doomed(event));
  const staying = new Map<string, readonly [string, string]>();
  for (const { event } of events)
    for (const { table, key } of event.changes)
      if (!gone.has(slot(table, key))) staying.set(slot(table, key), [table, key]);
  return { events, staying: [...staying.values()] };
}

/** What stays of rows whose writes go: the cells those writes wrote, by row, as they now stand. */
async function restated(
  { driver, schema }: OperatedServer,
  { events, staying }: Doomed,
): Promise<readonly (readonly [RowWrite, ReadonlyMap<ColumnName, CellValue>])[]> {
  if (staying.length === 0) return [];
  const byTable = new Map<string, string[]>();
  for (const [table, key] of staying) byTable.set(table, [...(byTable.get(table) ?? []), key]);
  const rows = (await loadRows(driver, writeKeys(byTable))).unwrap();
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
async function dropFiles(server: OperatedServer, rows: readonly RowWrite[]): Promise<number> {
  const refs = new Map<string, readonly [PartitionKey, string]>();
  for (const { table, record } of rows) {
    const files = server.schema.entries.find((each) => each.table.name === table)?.files;
    for (const [column, cell] of record.cells) {
      const ref = files?.has(column) === true ? readFileRef(cell.value) : undefined;
      if (ref !== undefined && record.partition !== undefined)
        refs.set(`${record.partition} ${ref.hash}`, [record.partition, ref.hash]);
    }
  }
  let dropped = 0;
  for (const [partition, hash] of refs.values())
    if (await server.files.release(partition, hash)) dropped += 1;
  return dropped;
}

/**
 * Takes an act's rows out of everything the server keeps, and has every device do the same: each
 * write that touched them leaves the log for a signed blank, what those writes said of rows that
 * stay is said again by the server, and the kept rows, their documents and their files go.
 */
export async function destroy(
  server: OperatedServer,
  act: Act,
  options: { readonly files: boolean },
): Promise<Pick<Act, "events" | "files">> {
  const { mesh, signer, driver, serve } = server;
  const blanks = new Map<PartitionKey | undefined, readonly Uint8Array[]>();
  let events = 0;
  const places = new Set([...act.rows, ...act.clears].map(({ partition }) => partition));
  if ("partition" in act.about) places.add(act.about.partition);
  if ("user" in act.about) for (const place of server.places()) places.add(place);
  for (const partition of places) {
    const doomed = await findDoomed(server, act, partition);
    if (doomed.events.length === 0) continue;
    events += doomed.events.length;
    const again = await restated(server, doomed);
    if (partition !== undefined) await serve(partition);
    if (again.length > 0) {
      const written = await mesh.engine.mutate(
        RESTATE,
        (tx) => {
          for (const [{ table, key }, cells] of again) tx.update(table, key, cells);
        },
        { server: true, ...(partition !== undefined && { partition }) },
      );
      if (written.isErr()) throw asError(written.error);
    }
    const made = doomed.events.map(({ event, core }) =>
      issueBlank(signer, event, { reason: "erased", tag: "RowWithheld" }, core),
    );
    const taken = await mesh.engine.receiveJudged(
      made.map(({ event, core, sig }) => ({ event, core, sig })),
    );
    if (taken.isErr()) throw asError(taken.error);
    blanks.set(
      partition,
      made.map(({ wire }) => wire),
    );
  }
  await announce(server, act, { blanks: blanks satisfies Blanks });
  const keys = new Map<string, string[]>();
  for (const { keys: named } of act.rows)
    for (const [table, set] of Object.entries(named))
      keys.set(table, [...(keys.get(table) ?? []), ...set]);
  const gone = (await loadRows(driver, writeKeys(keys))).unwrap();
  await forgetRows(driver, writeKeys(keys));
  return { events, files: options.files ? await dropFiles(server, gone) : 0 };
}
