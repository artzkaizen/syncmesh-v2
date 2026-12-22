import { NotAllowed, StoreFailed } from "@syncmesh/procedures";
import { TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import { decode, encode } from "../../processes/codec.js";

// oxlint-disable-next-line anti-slop/no-unknown-returns -- what arrives is what this file looks at
const there = <T>(value: T): unknown => decode(encode(value));

describe("a value between two processes", () => {
  test("arrives as it was sent, in every form a row or an input can hold", () => {
    const row = {
      text: "a",
      none: null,
      absent: undefined,
      count: 3,
      big: 2n ** 70n,
      endless: Number.POSITIVE_INFINITY,
      at: new Date("2026-12-22T10:00:00Z"),
      bytes: new Uint8Array([0, 1, 255]),
      map: new Map([[{ a: 1 }, new Set(["x"])]]),
      list: [undefined, [1, { deep: 1n }]],
      // an object of the app's own with the key the codec writes its forms under
      odd: { "~": ["date", 0], other: 1n },
    };
    expect(there(row)).toEqual(row);
    const times = [
      Temporal.Instant.from("2026-12-22T10:00:00.123456789Z"),
      Temporal.Duration.from({ hours: 1, seconds: 2 }),
      Temporal.PlainDate.from("2026-12-22"),
      Temporal.ZonedDateTime.from("2026-12-22T10:00[Europe/Berlin]"),
    ];
    for (const time of times) {
      const back = there(time);
      expect(back).toBeInstanceOf(time.constructor);
      expect(String(back)).toBe(time.toString());
    }
  });

  test("a failure arrives under its own class, and one the app declared under its own tag", () => {
    const refused = there(new NotAllowed({ rule: "user.role(admin)", message: "no" }));
    expect(refused).toBeInstanceOf(NotAllowed);
    expect(refused).toMatchObject({ _tag: "NotAllowed", rule: "user.role(admin)", message: "no" });
    expect(there(new StoreFailed({ message: "gone", cause: new Error("disk") }))).toBeInstanceOf(
      StoreFailed,
    );
    class Taken extends TaggedError("Taken")<{ message: string; by: string }> {}
    const declared = there(new Taken({ message: "that name is taken", by: "ada" }));
    expect(declared).toBeInstanceOf(Error);
    expect(declared).toMatchObject({ _tag: "Taken", message: "that name is taken", by: "ada" });
    expect(there(new TypeError("a bug"))).toMatchObject({ name: "TypeError", message: "a bug" });
  });
});
