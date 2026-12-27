import type { OperatedServer } from "@syncmesh/procedures/internal";

type Entry = OperatedServer["schema"]["entries"][number];

/** The columns a table's rules hold against whoever is acting: `eq(row.authorId, user.id)`. */
const personal = ({ allow }: Entry): readonly string[] => {
  const columns = new Set<string>();
  JSON.stringify(allow ?? null, (_key, node: { kind?: string; column?: string } | null) => {
    if (node?.kind === "owner" && node.column !== undefined) columns.add(node.column);
    return node;
  });
  return [...columns];
};

/**
 * A warning for each table that says in a rule whose its rows are, and nowhere else: exporting or
 * erasing a person would pass it by.
 */
export const warnUnowned = (entries: readonly Entry[]): readonly string[] =>
  entries.flatMap((entry) => {
    const columns = entry.userData === undefined ? personal(entry) : [];
    const [first] = columns;
    return first === undefined
      ? []
      : [
          `warning: ${entry.table.name}: a rule compares ${columns.join(" and ")} with user.id, and the table says nowhere whose its rows are, so exporting or erasing a user passes it by. Add \`userData: ({ row, subject, eq }) => ({ where: eq(row.${first}, subject.id) })\`.`,
        ];
  });
