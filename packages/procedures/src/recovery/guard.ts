import type { MeshSchema } from "@syncmesh/client";

import type { ProcedureCall } from "../call.js";
import type { Router } from "../procedures.js";
import type { Recovery } from "./recovery.js";

import { parseCall } from "../acting.js";
import { findProcedure } from "../routes.js";
import { procedureScope, scopeKinds } from "../scope.js";
import { organizationIn } from "./organization.js";
import { Recovering } from "./recovery.js";

/**
 * Answers a call about an organization that is recovering with `Recovering`, to be made again,
 * unless its procedure says `.duringRecovery("serve")`. The server's own code is not held up.
 */
export function guardCalls(
  call: ProcedureCall,
  {
    procedures,
    schema,
    recovery,
  }: {
    readonly procedures: Router;
    readonly schema: MeshSchema;
    readonly recovery: Pick<Recovery, "listening">;
  },
): ProcedureCall {
  const kinds = scopeKinds(schema);
  return async (name, input, given = {}) => {
    const def = findProcedure(procedures, name);
    const { caller } = given;
    if (def === undefined || def.duringRecovery === "serve" || caller?.itself === true)
      return call(name, input, given);
    // an input that cannot be read is refused as itself
    const about = parseCall<never>(name, def, input, caller?.active, caller?.partitions)
      .map(({ sent }) => procedureScope(kinds, def, sent))
      .unwrapOr(undefined);
    if (about === undefined || !recovery.listening(about)) return call(name, input, given);
    const organization = organizationIn(about);
    return {
      outcome: "refused",
      error: new Recovering({
        organization,
        message: `the server went back to a backup and is taking in what the devices of ${organization} hold: ask again shortly`,
      }),
    };
  };
}
