import { parsePartitionKey, partitionKind } from "@syncmesh/kernel";

/** Whether a room's name is a partition of a kind declared `sealed`. */
export const roomSealed = (room: string, kinds: ReadonlySet<string> | undefined): boolean =>
  kinds !== undefined &&
  kinds.size > 0 &&
  parsePartitionKey(room)
    .map((partition) => kinds.has(partitionKind(partition)))
    .unwrapOr(false);
