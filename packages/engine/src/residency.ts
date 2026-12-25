import type { PeerId, TableName } from "@syncmesh/kernel";

import { Result, panic } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";

import type { Ack } from "./compaction.js";
import type { CoverageTracker } from "./coverage.js";
import type { Engine, EngineOptions } from "./engine.js";
import type { FoldPath } from "./fold.js";
import type { StoredEvent } from "./store.js";

import { HoldsNoTable } from "./errors.js";
import { createOnDemandRows, type OnDemandRows } from "./on-demand.js";

/**
 * The rows an engine holds while it loads the rest on demand (`EngineOptions.rows`), or
 * `undefined` on one that holds every row.
 *
 * @throws {Panic} When the engine was not given a state store that can `load`, and `atomic`.
 */
function onDemandRows(
  options: EngineOptions,
  foldPath: Pick<FoldPath, "getState" | "setState">,
): OnDemandRows | undefined {
  if (options.rows !== "on-demand") return undefined;
  const { stateStore, atomic } = options;
  if (stateStore?.load === undefined || atomic === undefined)
    return panic(
      "an engine that loads rows on demand needs `atomic` and a `stateStore` that declares `load`",
    );
  return createOnDemandRows({
    ...foldPath,
    source: stateStore,
    merge: options.merge,
    resident: residentTables(options),
  });
}

/** The tables an engine that loads rows on demand keeps whole (`EngineOptions.resident`). */
export const residentTables = (options: Pick<EngineOptions, "resident">): ReadonlySet<TableName> =>
  new Set(
    options.resident ?? [RESERVED.policy, RESERVED.revocations, RESERVED.links, RESERVED.withheld],
  );

/**
 * How an engine keeps its rows while it runs: the state every reader but the fold sees, which on
 * an engine that loads rows on demand says a row is not held and never reads it as absent, and
 * the members such an engine adds.
 */
export function residency(
  options: EngineOptions,
  foldPath: Pick<FoldPath, "getState" | "setState">,
  acks: ReadonlyMap<PeerId, Ack>,
) {
  const onDemand = onDemandRows(options, foldPath);
  const getState = onDemand?.view ?? foldPath.getState;
  return {
    onDemand,
    getState,
    /** What the write path takes of this: the guarded state, the rows held, the signer, and what a write refers to. */
    writing: {
      getState,
      rows: onDemand,
      sign: options.sign,
      keyHolder: options.keyHolder,
      schemaVersion: options.schemaVersion,
      acks,
    },
    surface: (replay: NonNullable<Engine["~replay"]>) =>
      onDemand === undefined ? {} : { "~replay": replay, "~rows": onDemand },
    refusing: refusals(onDemand !== undefined),
  };
}

const REFUSALS = {
  purge:
    "this engine loads rows on demand, and a purge reads every row and the whole log. A server whose database is its only store keeps every partition, the rows of a member whose access ended among them: nothing was removed",
  compact:
    "this engine loads rows on demand, and its log is trimmed by its rooms after `retention.history`, each room up to the rows it can stand for. `compact` would cut the one log by acknowledgements, under every room at once: nothing was removed",
} as const satisfies Record<HoldsNoTable["work"], string>;

interface Compacting {
  readonly compact: Engine["compact"];
}

/**
 * The work an engine refuses where it holds no table whole ({@link HoldsNoTable}): the refusal
 * is a value, said before anything is read. An engine that holds every row is handed its own
 * functions back.
 */
function refusals(onDemand: boolean) {
  const refused = (work: HoldsNoTable["work"]) =>
    Promise.resolve(Result.err(new HoldsNoTable({ work, message: REFUSALS[work] })));
  return {
    purge: (purge: Engine["purge"]): Engine["purge"] => (onDemand ? () => refused("purge") : purge),
    compact: <C extends Compacting>(compaction: C): C =>
      onDemand ? { ...compaction, compact: () => refused("compact") } : compaction,
  };
}

/** Takes events out of the coverage: their transaction did not commit, so they are not held. */
export function unfold(coverage: CoverageTracker, entries: readonly StoredEvent[]): void {
  for (const { event } of entries)
    coverage.reopen({
      peer: event.peerId,
      local: event.local === true,
      from: event.seqNum,
      to: event.seqNum,
    });
}
