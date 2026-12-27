import type { AllowBlock } from "@syncmesh/policy";

import { resolveAllow, storedColumns } from "@syncmesh/policy";
import { panic } from "@syncmesh/result";

import type { AnyDeclaredTable } from "./declared.js";

import { RESERVED, everyone, isPartition } from "./partition.js";

/**
 * Whether the server decides which rows of a table reach which device, once what the table says
 * beside it is found to allow that.
 */
export const isGated = (
  name: string,
  { partition, visibility, writes }: Pick<AnyDeclaredTable, "partition" | "visibility" | "writes">,
): boolean => {
  if (visibility !== "server") return false;
  if (partition === everyone) return true;
  if (!isPartition(partition) || RESERVED.has(partition.name))
    panic(`${name}: visibility "server" is for a declared partition, or for \`everyone\``);
  if (writes !== "server")
    panic(
      `${name}: with visibility "server" only the server writes the table: say \`writes: "server"\` and write it in a \`.server()\` procedure`,
    );
  return true;
};

/**
 * A table's rules, once its `read` rule is no wall that is none: one that reads the row hides rows
 * a device holds, and the table has to say it knows. One the server serves, in pages or row by
 * row, puts no such row on a device and says nothing.
 */
export const checkHiding = (
  name: string,
  rules: AllowBlock,
  { hides, visibility, window }: Pick<AnyDeclaredTable, "hides" | "visibility" | "window">,
): AllowBlock => {
  const [column] = storedColumns(resolveAllow(rules, "read"), undefined);
  const said = hides === "queries" || visibility === "server" || window === true;
  if (column === undefined || said) return rules;
  return panic(
    `${name}: its \`read\` rule reads the row (${column}), which hides rows from queries and still puts them on every device of the partition. Say \`hides: "queries"\` where that is what you mean, or \`writes: "server", visibility: "server"\` to have the server send each device only what its user may read`,
  );
};
