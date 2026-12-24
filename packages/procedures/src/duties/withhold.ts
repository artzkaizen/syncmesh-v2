import type { CellValue, PartitionKey, Procedure, RowKey } from "@syncmesh/kernel";
import type { Act } from "@syncmesh/storage";

import { RESERVED } from "@syncmesh/schema";
import { encodeCbor } from "@syncmesh/wire";

import type { DutyServer } from "./duty-server.js";

import { asError } from "../errors.js";
import { writeIn } from "./sealed.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label, and the reserved table's own columns and keys are fixed by this module */
const WITHHOLD = "_withheld.write" as Procedure;
const column = (name: string) => name as never;
const rowKey = (key: string) => key as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** The most rows, and the most blanks, one signed act names. */
const MOST = 500;

/** An act's rows in one partition, some hundreds at a time. */
const batches = (keys: Act["rows"][number]["keys"]) => {
  const pairs = Object.entries(keys).flatMap(([table, set]) =>
    set.map((key) => [table, key] as const),
  );
  const out: Record<string, string[]>[] = [];
  for (let at = 0; at < pairs.length; at += MOST) {
    const batch: Record<string, string[]> = {};
    for (const [table, key] of pairs.slice(at, at + MOST)) (batch[table] ??= []).push(key);
    out.push(batch);
  }
  return out;
};

/** What stands in the log for the writes an act destroyed, by partition: each one signed. */
export type Blanks = ReadonlyMap<PartitionKey | undefined, readonly Uint8Array[]>;

const parts = <T>(all: readonly T[]): readonly (readonly T[])[] =>
  Array.from({ length: Math.ceil(all.length / MOST) }, (_, at) =>
    all.slice(at * MOST, (at + 1) * MOST),
  );

/** What is said of an act beside its rows: that it was taken back, or that its rows are gone. */
interface Said {
  readonly ended?: boolean;
  readonly blanks?: Blanks;
}

/** One signed row of an act: some of its rows in one partition, and some of the blanks. */
const cellsOf = (
  act: Act,
  id: string,
  rows: Record<string, string[]>,
  said: Said,
  blanks: readonly Uint8Array[] | undefined,
): ReadonlyMap<never, CellValue> =>
  new Map<never, CellValue>([
    [column("id"), id],
    [column("act"), act.id],
    [column("kind"), act.kind],
    [column("at"), act.madeAt],
    [column("rows"), rows],
    // the whole of the partition named, and of each one within it, takes no write from now on
    [column("whole"), "partition" in act.about ? 1 : null],
    [column("ended"), said.ended === true ? 1 : null],
    [column("destroyed"), said.blanks === undefined ? null : 1],
    [column("blanks"), blanks === undefined ? null : encodeCbor([...blanks])],
  ]);

/** Every partition an act is said in, with its rows there. */
const placesIn = (act: Act, blanks: Blanks = new Map()) => {
  const places = new Map(act.rows.map(({ partition, keys }) => [partition, keys]));
  const more = "partition" in act.about ? [act.about.partition] : [];
  for (const partition of [...more, ...blanks.keys()])
    if (!places.has(partition)) places.set(partition, {});
  return places;
};

/**
 * Says an act to every device that holds its rows, as one signed write per partition and batch:
 * each takes the rows out of use as it arrives, brings them back once it says `ended`, and drops
 * what it holds of them once it says `destroyed`.
 */
export async function announce(server: DutyServer, act: Act, said: Said = {}): Promise<void> {
  const { mesh, serve } = server;
  for (const [partition, keys] of placesIn(act, said.blanks)) {
    const rows = batches(keys);
    const blanks = parts(said.blanks?.get(partition) ?? []);
    if (partition !== undefined) await serve(partition);
    for (let at = 0; at < Math.max(rows.length, blanks.length, 1); at += 1) {
      const id = `${act.id}/${partition ?? ""}/${at}`;
      const cells = cellsOf(act, id, rows[at] ?? {}, said, blanks[at]);
      const written = await writeIn(server, partition, () =>
        mesh.engine.mutate(WITHHOLD, (tx) => tx.insert(RESERVED.withheld, rowKey(id), cells), {
          server: true,
          ...(partition !== undefined && { partition }),
        }),
      );
      if (written.isErr()) throw asError(written.error);
    }
  }
}
