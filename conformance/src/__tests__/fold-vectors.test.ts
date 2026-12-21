import { describe, expect, test } from "bun:test";

import raw from "../../fold-vectors.json" with { type: "json" };
import { foldVectors } from "../generate-fold-vectors.js";

describe("fold vectors — frozen (gaps O1; plan/api-redesign.md, 15.0 part 3)", () => {
  test("the generator still produces the frozen file byte-for-byte (change the fold, change the vectors — deliberately)", async () => {
    expect(JSON.parse(JSON.stringify(await foldVectors()))).toEqual(raw);
  });

  test("a key written again after its delete holds no cell the delete passed, and no row a blank ruled out is left", () => {
    const [again, , , blanked] = raw.cases;
    expect(again?.rows).toHaveLength(1);
    expect(blanked?.rows.map((row) => row.key)).toEqual(["n1"]);
    // a hidden row digests as none: the third case's table has no visible row at all
    expect(raw.cases[2]?.digests).toEqual({});
  });
});
