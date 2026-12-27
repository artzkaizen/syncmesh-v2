import type { Mesh } from "@syncmesh/client";
import type { Logger, StoredEvent } from "@syncmesh/engine";
import type { TableName } from "@syncmesh/kernel";

import { readWithheld } from "@syncmesh/engine";
import { recordRow } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";
import { decodeAndVerify, decodeCbor } from "@syncmesh/wire";

/** syncmesh's own tables, which hold what is known of the app's. */
const OWN: ReadonlySet<TableName> = new Set(Object.values(RESERVED));

/** The signed blanks an act carries, each as the log takes it in. */
const readBlanks = (packed: Uint8Array | undefined): readonly StoredEvent[] => {
  if (packed === undefined) return [];
  const wires = decodeCbor(packed).unwrapOr(undefined);
  return (Array.isArray(wires) ? wires : []).flatMap((wire) => {
    if (!(wire instanceof Uint8Array)) return [];
    const read = decodeAndVerify(wire).unwrapOr(undefined);
    return read === undefined ? [] : [{ event: read.event, core: read.core, sig: read.sig }];
  });
};

/**
 * Forgets what this device's own writes held, once blanks took their place: a displaced write is
 * otherwise kept for the list of refused ones. A write made after the rows were hidden is a
 * refused one like any other, and stays its author's to see until they dismiss it.
 */
const forgetWrites = async (
  { engine, operations }: Pick<Mesh, "engine" | "operations">,
  blanks: readonly StoredEvent[],
): Promise<void> => {
  for (const { event } of blanks)
    if (event.peerId === engine.peerId)
      (await operations?.forget?.(event.peerId, event.seqNum))?.unwrap();
};

/**
 * Has a device do what the key holder's acts say once their rows are destroyed
 * (plan/api-redesign.md, 15.5): the writes it holds that touched them leave its log for the signed
 * blanks the act carries, and what it keeps of the rows goes. Hiding them is not done here: no
 * table the app reads has had them since the act arrived.
 */
export function heedActs(mesh: Pick<Mesh, "engine" | "operations">, log: Logger): () => void {
  const { engine } = mesh;
  let order: Promise<void> = Promise.resolve();
  const heed = async (): Promise<void> => {
    const held = engine.state().get(RESERVED.withheld);
    for (const record of held?.values() ?? []) {
      const act = readWithheld(recordRow(record));
      if (act === undefined || !act.destroyed || act.ended) continue;
      const blanks = readBlanks(act.blanks);
      if (blanks.length > 0) (await engine.receiveJudged(blanks)).unwrap();
      await forgetWrites(mesh, blanks);
      const { partition } = record;
      const state = engine.state();
      const here = act.whole
        ? [...state].some(
            ([table, rows]) =>
              !OWN.has(table) && [...rows.values()].some((row) => row.partition === partition),
          )
        : [...act.rows].some(([table, keys]) =>
            [...keys].some((key) => state.get(table)?.has(key) === true),
          );
      if (here)
        (
          await engine.purge({
            events: () => false,
            // of a partition that is gone the acts themselves stay, which say that it is
            rows: (row, table, key) =>
              act.whole
                ? row.partition === partition && !OWN.has(table)
                : act.rows.get(table)?.has(key) === true,
          })
        ).unwrap();
    }
  };
  const work = (): void => {
    order = order.then(heed).catch((cause: unknown) => {
      log.warn("storage.notice", "rows the server destroyed could not be dropped here", { cause });
    });
  };
  const off = engine.onFoldBatch((batch) => {
    if (batch.writeTables.has(RESERVED.withheld)) work();
  });
  work();
  return off;
}
