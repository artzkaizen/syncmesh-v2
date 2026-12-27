import type { Mesh } from "@syncmesh/client";

import { MOVES, listMoves } from "./pending.js";

/** The requests to move a row an open copy holds, and when they change. */
export const watchMoves = ({ engine }: Pick<Mesh, "engine">) => ({
  get: () => listMoves(engine.state().get(MOVES)),
  subscribe: (listener: () => void): (() => void) =>
    engine.onFoldBatch((batch) => {
      if (batch.writeTables.has(MOVES)) listener();
    }),
});
