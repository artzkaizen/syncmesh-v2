import type { Logger } from "@syncmesh/engine";

import { resolveAllow, storedColumns } from "@syncmesh/policy";

import type { AccessSchema } from "../access/choice.js";

/** What changes a row that is there already, and so is judged by it. */
const CHANGES = ["update", "delete", "move"] as const;

/**
 * Says which rules a group that shares one key cannot hold everywhere: a write judged by the row
 * it changes is judged by that row as each device has it, and nobody there settles a difference.
 */
export const warnRowRules = (schema: AccessSchema, log: Pick<Logger, "warn">): void => {
  const reading = (schema.entries ?? []).flatMap(({ allow, table }) => {
    if (allow === undefined || table === undefined) return [];
    const rules = CHANGES.filter(
      (each) => storedColumns(resolveAllow(allow, each), undefined).length > 0,
    );
    return rules.length === 0 ? [] : [`${table.name} (${rules.join(", ")})`];
  });
  if (reading.length > 0)
    log.warn(
      "mesh.notice",
      `this group shares one key, and these rules read the row a write changes: ${reading.join("; ")}. Two devices that hear writes in another order may judge one differently, and nobody corrects it. A group with an owner, or a server, does`,
    );
};
