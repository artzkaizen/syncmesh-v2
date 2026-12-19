import { mutation } from "@syncmesh/procedures";
import { Result } from "@syncmesh/result";
import { afterEach, describe, expect, test } from "bun:test";
import * as z from "zod";

import { type MeshOrigin, meshOrigin } from "./origin-mesh.js";

/** A procedure only the authority runs, as an app declares one (`issues.claimNumber`, `pages.claimNumber`). */
const procedures = {
  numbers: {
    claim: mutation
      .input(z.object({ id: z.string() }))
      .output(z.object({ number: z.number().int() }))
      .authority(),
  },
};

let origin: MeshOrigin | undefined;
afterEach(async () => {
  await origin?.stop();
  origin = undefined;
});

describe("an authority call made from a tab", () => {
  test("goes through the link the tab was given", async () => {
    origin = await meshOrigin();
    const asked: unknown[] = [];
    const tab = origin.tab("follower", procedures, async (path, input) => {
      asked.push([path, input]);
      return Result.ok({ number: 7 });
    });
    await tab.client.$ready;
    const answered = await tab.client.numbers.claim({ id: "a" });
    expect(answered.isOk() && answered.value).toEqual({ number: 7 });
    expect(asked).toEqual([["numbers.claim", { id: "a" }]]);
    tab.close();
  });

  test("fails as AuthorityUnreachable when the tab has no link", async () => {
    origin = await meshOrigin();
    const tab = origin.tab("follower", procedures);
    await tab.client.$ready;
    const answered = await tab.client.numbers.claim({ id: "a" });
    expect(answered.isErr() && answered.error).toMatchObject({ _tag: "AuthorityUnreachable" });
    tab.close();
  });
});
