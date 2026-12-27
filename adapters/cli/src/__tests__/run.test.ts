import { afterEach, describe, expect, test } from "bun:test";

import type { CliParts } from "../parts.js";

import { run } from "../index.js";

/** What `bunx syncmesh` does with no database: the commands that need one run in `syncmesh`'s own tests. */
const unused = (): never => {
  throw new Error("this command asked for a server");
};
const typed = (args: readonly string[], ask: CliParts["ask"] = () => Promise.resolve("")) =>
  run(args, { ask, purposes: [], openTokens: unused, connectServer: unused });

const before = process.env["SYNCMESH_SECRET"];
afterEach(() => {
  if (before === undefined) delete process.env["SYNCMESH_SECRET"];
  else process.env["SYNCMESH_SECRET"] = before;
});
const secretIn = (out: string): string => /^SYNCMESH_SECRET=(\S+)$/m.exec(out)?.[1] ?? "";
const wordsIn = (out: string): string =>
  out.split("\n").find((line) => /^[a-z]+( [a-z]+){23}$/.test(line)) ?? "";

describe("a server's secret", () => {
  test("is replaced by the words shown with it, which stay the same, and by no others", async () => {
    const made = (await typed(["secret"])).out;
    const other = (await typed(["secret"])).out;
    process.env["SYNCMESH_SECRET"] = secretIn(made);
    const rotate = (words: string, ...flags: string[]) =>
      typed(["secret", "rotate", ...flags], () => Promise.resolve(words));

    const next = await rotate(wordsIn(made));
    expect(next.code).toBe(0);
    expect(secretIn(next.out)).not.toBe("");
    expect(secretIn(next.out)).not.toBe(secretIn(made));
    process.env["SYNCMESH_SECRET"] = secretIn(next.out);
    const stolen = await rotate(wordsIn(made), "--stolen", "--since", "2026-12-01T09:00Z");
    expect(stolen.code).toBe(0);
    expect(secretIn(stolen.out)).not.toBe(secretIn(next.out));

    const refused = await rotate(wordsIn(other));
    expect(refused.code).not.toBe(0);
    expect(secretIn(refused.out)).toBe("");
  });

  test("is not replaced by halves: no secret, a time with no theft, a time that is none", async () => {
    delete process.env["SYNCMESH_SECRET"];
    expect((await typed(["secret", "rotate"])).out).toContain("SYNCMESH_SECRET");
    process.env["SYNCMESH_SECRET"] = secretIn((await typed(["secret"])).out);
    const since = await typed(["secret", "rotate", "--since", "2026-12-01T09:00Z"]);
    expect([since.code, since.out]).toEqual([2, expect.stringContaining("--stolen")]);
    const never = await typed(["secret", "rotate", "--stolen", "--since", "yesterday"]);
    expect([never.code, never.out]).toEqual([2, expect.stringContaining("yesterday")]);
  });
});

test("what is no command says so, with the ones there are", async () => {
  expect((await typed([])).code).toBe(0);
  const unknown = await typed(["secrets"]);
  expect(unknown.code).toBe(2);
  expect(unknown.out).toContain("syncmesh <command>");
  expect((await typed(["secret", "--loud"])).code).toBe(2);
});
