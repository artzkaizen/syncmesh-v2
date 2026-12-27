import type { PartitionKey } from "@syncmesh/kernel";

import { partitionId, partitionKind } from "@syncmesh/kernel";

/** `organization` → `organizationId`: the field of an input that says which one a call is about. */
export const partitionField = (partition: string): string => `${partition}Id`;

/** What says which partition something is about: its kind, and the kinds around it. */
export interface PartitionNamed {
  readonly partition?: string | undefined;
  /** The kinds around it and itself, outermost first; absent for a kind within none. */
  readonly partitionPath?: readonly string[] | undefined;
}

/** The kinds a partition is named by, outermost first: `["organization", "workspace"]`. */
export const partitionKinds = ({ partition, partitionPath }: PartitionNamed): readonly string[] =>
  partitionPath ?? (partition === undefined ? [] : [partition]);

/** What a call passed, before its schema has read it: only the ids in it are looked at here. */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- the unvalidated input of a call, as `scope.ts` says
type Fields = Readonly<Record<string, unknown>>;

/** The key of the partition some fields name, where every id is there: `workspace:acme/design`. */
export const keyFrom = (path: readonly string[], fields: Fields): string | undefined => {
  const kind = path.at(-1);
  const ids = path.map((each) => fields[partitionField(each)]);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a call's input before its schema has run: a field that is no text names nothing
  return kind === undefined || ids.some((id) => typeof id !== "string" || id === "")
    ? undefined
    : `${kind}:${ids.join("/")}`;
};

/** A partition's key as the fields a call names it by: `{ organizationId, workspaceId }`. */
export const partitionFields = (
  path: readonly string[],
  partition: PartitionKey,
): Readonly<Record<string, string>> => {
  const id = partitionId(partition);
  const ids = path.length === 1 ? [id] : id.split("/");
  return Object.fromEntries(path.map((kind, at) => [partitionField(kind), ids[at] ?? ""]));
};

/**
 * The ids of a partition a call named by its own id alone, found among the ones its caller is
 * in: a workspace is in one organization, and the device knows which. Nothing where two have it.
 */
export const idsKnown = (
  path: readonly string[],
  id: string,
  known: readonly string[],
): Readonly<Record<string, string>> | undefined => {
  const kind = path.at(-1);
  const found = known.filter((key) => {
    // SAFETY: what a caller is in is named by partition keys
    const partition = key as PartitionKey;
    return partitionKind(partition) === kind && partitionId(partition).endsWith(`/${id}`);
  });
  const [only, second] = found;
  // SAFETY: as above
  return only === undefined || second !== undefined
    ? undefined
    : partitionFields(path, only as PartitionKey);
};
