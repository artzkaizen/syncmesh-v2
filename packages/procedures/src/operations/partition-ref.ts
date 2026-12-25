import type { PartitionRef } from "@syncmesh/schema";

import { parsePartitionKey } from "@syncmesh/kernel";

/** One partition as the engine names it: `organization.withId("acme")` is `organization:acme`. */
export const partitionRefKey = ({ partition, id }: PartitionRef) =>
  parsePartitionKey(`${partition}:${id}`).unwrap();
