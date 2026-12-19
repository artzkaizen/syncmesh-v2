import type { RowWrite } from "@syncmesh/engine";
import type { Cell, ColumnName, RowKey, RowRecord, Stamp, TableName } from "@syncmesh/kernel";

import { parsePeerId } from "@syncmesh/kernel";
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import { installCapture } from "../capture.js";
import { tablesProjection } from "../projection.js";
import { openPair } from "./pair.js";

const org = partition("org", { roles: ladder("member") });
const schema = syncSchema({
  tables: {
    page: {
      columns: { id: t.text().primaryKey(), title: t.text(), number: t.integer() },
      partition: org,
      allow: ({ role }) => ({ $default: role("member") }),
    },
  },
});
const tables = schema.entries.map((e) => e.table);

const peer = parsePeerId("a".repeat(64)).unwrap();
// SAFETY: a logical counter of 0 is the first stamp of its instant
const stamp = (ms: number): Stamp => ({
  hlc: [Temporal.Instant.fromEpochMilliseconds(ms), 0 as never],
  peer,
});
// SAFETY: the keys are the fixture table's own column names
const cells = (values: Record<string, string | number>, at: Stamp) =>
  new Map<ColumnName, Cell>(
    Object.entries(values).map(([k, v]) => [k as ColumnName, { value: v, stamp: at }]),
  );
// SAFETY: the fixture table and row key, and the write shape the fold hands a projection
const write = (record: RowRecord): RowWrite =>
  ({ table: "page" as TableName, key: "p1" as RowKey, record }) as RowWrite;

describe("projecting a row into the app's table", () => {
  test("a patch that arrives before its insert keys the row by its key, so the insert fills the same row", async () => {
    const driver = await openPair();
    (await installCapture(driver, tables)).unwrap();
    const projection = tablesProjection(driver, tables);

    // another author's update (the authority numbering the page) folds first: it carries `number` only
    const patched = stamp(2000);
    await projection.apply([write({ cells: cells({ number: 1 }, patched), writeStamp: patched })]);
    // then the insert from the author who made the page
    const inserted = stamp(1000);
    await projection.apply([
      write({
        cells: cells({ id: "p1", title: "Welcome", number: 1 }, inserted),
        writeStamp: patched,
      }),
    ]);

    const rows = await driver.all(`SELECT "id", "title", "number" FROM "page"`);
    expect(rows).toEqual([["p1", "Welcome", 1]]);
  });
});
