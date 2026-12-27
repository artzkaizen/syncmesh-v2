import { describe, expect, test } from "bun:test";

import { parsePartitionKey, partitionId, partitionKind } from "../partition.js";

describe("a partition key is a kind and an id", () => {
  test("the two halves split at the first colon", () => {
    const ward = parsePartitionKey("clinic:ward-3").unwrap();
    expect(partitionKind(ward)).toBe("clinic");
    expect(partitionId(ward)).toBe("ward-3");
  });

  test("an id keeps what a later grammar may put in it", () => {
    const nested = parsePartitionKey("workspace:acme/design").unwrap();
    expect([partitionKind(nested), partitionId(nested)]).toEqual(["workspace", "acme/design"]);
  });

  test("a key with no kind, no id or a second colon is refused", () => {
    for (const input of ["clinic", ":ward", "clinic:", "clinic:ward:3", "clinic:ward 3"])
      expect(parsePartitionKey(input).isErr()).toBe(true);
  });
});
