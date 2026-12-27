import type { Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import { panic } from "@syncmesh/result";

import type { ServerAccess } from "../auth.js";
import type { OperatedLends } from "./lends.js";
import type { OperatedServer } from "./node.js";

import { openDuties, type Duties } from "../duties/acts.js";
import { followParents } from "../duties/orphans.js";
import { dropForged } from "../keys/forged.js";
import { openMover } from "../moves/mover.js";

/** What a built server lends its operations. */
interface Lends {
  readonly $mesh: Pick<Mesh, "engine" | "grants" | "operations" | "docs">;
  readonly access: ServerAccess;
  readonly "~serve": (partition: PartitionKey) => Promise<void>;
  readonly "~signer": Identity | undefined;
  readonly "~lent": OperatedLends;
}

/** What an operator's calls are made on, over a server that is built, and what is opened over it. */
export function operatedServer(
  built: Lends,
  given: {
    readonly schema: OperatedServer["schema"];
    readonly driver: SqlDriver;
    readonly log: Logger;
    readonly now: () => Temporal.Instant;
  },
) {
  let duties: Duties | undefined;
  let stop = (): void => undefined;
  const server: OperatedServer = {
    ...given,
    mesh: built.$mesh,
    access: built.access,
    serve: built["~serve"],
    signer:
      built["~signer"] ?? panic("a server signs with a key of its own, and this one has none"),
    places: () => built.$mesh.grants.latest(built.$mesh.engine.peerId)?.partitions ?? [],
    ...built["~lent"],
    duties: () => duties ?? panic("the server's erasures were asked for before it was open"),
  };
  return {
    server,
    /** Opens its erasures and restrictions, and carries out what came due while it was away. */
    open: async (): Promise<void> => {
      if (server.stolenSince !== undefined) await dropForged(server, server.stolenSince);
      duties = await openDuties(server);
      const offParents = followParents(server);
      const offMoves = await openMover(server);
      stop = () => {
        offParents();
        offMoves();
      };
    },
    close: (): void => {
      stop();
      duties?.close();
    },
  };
}
