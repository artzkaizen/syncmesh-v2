import { Result, TaggedError } from "@syncmesh/result";

import type { Brand } from "./primitives.js";

/** `kind:id` — the one form a partition instance takes, on events, on rows and in grants alike (D07). */
export type PartitionKey = Brand<string, "PartitionKey">;

export class InvalidPartitionKey extends TaggedError("InvalidPartitionKey")<{
  input: string;
  message: string;
}> {}

export const PARTITION_KEY = /^[a-z][a-z0-9_]{0,63}:[^\s:]{1,255}$/;

export function parsePartitionKey(input: string): Result<PartitionKey, InvalidPartitionKey> {
  if (!PARTITION_KEY.test(input)) {
    return Result.err(new InvalidPartitionKey({ input, message: "expected kind:id" }));
  }
  // SAFETY: matched PARTITION_KEY
  return Result.ok(input as PartitionKey);
}

/**
 * The kind half of a partition key — `clinic` out of `clinic:ward-3`.
 *
 * A kind is what a manifest declares and what rules, roles and sealing are stated against; an
 * instance is one of them. Splitting on the first colon is the whole of it, because the id half
 * is allowed everything but a colon and whitespace.
 */
export const partitionKind = (partition: PartitionKey): string =>
  partition.slice(0, partition.indexOf(":"));

/**
 * The partition at the top of the one this is within: the unit a server serves on one
 * connection and files its log under. Itself today, because a partition's id does not yet carry
 * what it is within.
 */
export const topPartition = (partition: PartitionKey): PartitionKey => partition;

/** The id half of a partition key: `ward-3` out of `clinic:ward-3`. */
export const partitionId = (partition: PartitionKey): string =>
  partition.slice(partition.indexOf(":") + 1);
