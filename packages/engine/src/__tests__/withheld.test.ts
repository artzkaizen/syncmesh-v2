import type { TableState } from "@syncmesh/kernel";

import { applyChange, emptyState, parsePartitionKey } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";
import { expect, test } from "bun:test";

import { goesWithParent } from "../follows.js";
import { checkWithheld } from "../withheld.js";
import { N1, NOTES, PEER_A, column, hlcAt, key, row, table } from "./fixtures.js";

const SITE = parsePartitionKey("site:12").unwrap();

/** What a device holds once these acts reached it, in this order. */
const holding = (acts: readonly (readonly [kind: string, at: number])[]): TableState | undefined =>
  acts
    .reduce(
      (state, [kind, at]) =>
        applyChange(
          state,
          {
            kind: "insert",
            table: RESERVED.withheld,
            key: key(`${kind}-${at}`),
            row: row({ id: `${kind}-${at}`, kind, at, rows: { notes: ["n1"] } }),
          },
          { hlc: hlcAt(at), peer: PEER_A },
          undefined,
          SITE,
        ),
      emptyState(),
    )
    .get(RESERVED.withheld);

test("two acts on one row say the same in whichever order they were heard", () => {
  const acts = [
    ["restricted", 10],
    ["erased", 30],
  ] as const;
  const write = { kind: "update", table: NOTES, key: N1, patch: row({ title: "x" }) } as const;
  for (const heard of [acts, [...acts].reverse()]) {
    const records = holding(heard);
    const made = (at: number) =>
      checkWithheld(write, SITE, at, { records: () => records }, false)?.kind;
    // before the first of them the write may still be on its way to be ruled out
    expect([made(5), made(20), made(40)]).toEqual([undefined, "erased", "erased"]);
  }
});

test("a row goes with its parent whatever the parent's key is made of", () => {
  const blocks = table("blocks");
  const entry = { follows: { table: NOTES, column: column("noteId") } };
  const gone = { kind: "delete", table: blocks, key: key("b1") } as const;
  const parent = { kind: "delete", table: NOTES, key: key("7") } as const;
  const follows = (noteId: number | string | null) =>
    goesWithParent(entry, gone, [gone, parent], () => row({ noteId }));
  expect([follows(7), follows("7"), follows(8), follows(null)]).toEqual([true, true, false, false]);
});
