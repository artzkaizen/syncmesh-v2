import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import { packInput, unpackInput } from "../device/packed-input.js";

describe("an input kept beside its write", () => {
  test("comes back as it was passed, dates and bytes included", () => {
    const input = {
      id: "n1",
      due: new Date("2026-12-24T10:00:00Z"),
      at: Temporal.Instant.from("2026-12-24T10:00:00Z"),
      size: 2n ** 60n,
      thumbnail: Uint8Array.of(0, 255),
      tags: ["a", null, { deep: true }],
    };
    expect(unpackInput(packInput(input))).toEqual(input);
    expect(unpackInput(packInput("just text"))).toBe("just text");
  });

  test("a call with no input, and one that holds what no text can, keep nothing", () => {
    expect(packInput(undefined)).toBeUndefined();
    expect(packInput({ file: new File(["x"], "a.txt") })).toBeUndefined();
    expect(unpackInput(undefined)).toBeUndefined();
  });
});
