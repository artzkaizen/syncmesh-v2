/** A partition's outermost id: `acme` for `organization:acme` and for `workspace:acme/design`. */
export const organizationIn = (partition: string): string =>
  partition.startsWith("user:")
    ? partition
    : (partition.slice(partition.indexOf(":") + 1).split("/")[0] ?? "");
