import { t, table, syncSchema } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { A, entry, seq } from "../driver-tests/fixtures.js";
import { openStores, schemaName, statePath, storeFiles } from "../open-stores.js";
import { openPair } from "./pair.js";

const dir = mkdtempSync(join(tmpdir(), "syncmesh-schema-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ONE_COLUMN = [table("notes", { id: t.text().primaryKey(), body: t.text() })];
const TWO_COLUMNS = [
  table("notes", { id: t.text().primaryKey(), body: t.text(), title: t.text().nullable() }),
];

describe("the state file is named after the app's schema", () => {
  test("a changed column names a different file, and both hang off one log", () => {
    const before = schemaName(ONE_COLUMN);
    const after = schemaName(TWO_COLUMNS);
    expect(before).not.toBe(after);
    expect(before).toMatch(/^[0-9a-f]{12}$/);
    // twice over the same shape is the same name, or reopening would refold every launch
    expect(schemaName(ONE_COLUMN)).toBe(before);
    // the log is the base: it is what the other files are named after, and it never moves
    const log = join(dir, "notes.db");
    expect(storeFiles(log, before)).toEqual([log, statePath(log, before)]);
    expect(statePath(log, before).startsWith(log)).toBe(true);
  });

  test("changing the schema opens an empty file beside the log, and refolds into it", async () => {
    const log = join(dir, "refold.db");
    const first = await openPair(log, schemaName(ONE_COLUMN));
    const opened = (await openStores(first, { tables: ONE_COLUMN })).unwrap();
    (await opened.events.append(entry(A, 1, 100))).unwrap();
    await opened.close();

    const second = await openPair(log, schemaName(TWO_COLUMNS));
    const reopened = (await openStores(second, { tables: TWO_COLUMNS })).unwrap();
    // the log is the same file, so the events are all still there…
    expect((await reopened.events.all()).unwrap()).toHaveLength(1);
    // …and the new shape's rows are in a new file, leaving the old one untouched
    expect(existsSync(statePath(log, schemaName(ONE_COLUMN)))).toBe(true);
    expect(existsSync(statePath(log, schemaName(TWO_COLUMNS)))).toBe(true);
    expect((await reopened.state.isEmpty()).unwrap()).toBe(true);
    await reopened.close();
  });

  test("a state file deleted on its own is installed again over the same shape (gaps U40)", async () => {
    const log = join(dir, "deleted.db");
    const name = schemaName(ONE_COLUMN);
    const first = await openPair(log, name);
    const opened = (await openStores(first, { tables: ONE_COLUMN })).unwrap();
    (await opened.events.append(entry(A, 1, 100))).unwrap();
    await opened.close();
    // the derived half is disposable: an operator may delete it, and the log refolds into a new one
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(`${statePath(log, name)}${suffix}`, { force: true });

    const second = await openPair(log, name);
    const reopened = (await openStores(second, { tables: ONE_COLUMN })).unwrap();
    expect((await reopened.events.all()).unwrap()).toHaveLength(1);
    // the log still records the shape as installed; the new file must hold it all the same
    const tables = await second.all(
      `SELECT name FROM main.sqlite_master WHERE type = 'table' AND name IN ('notes', 'syncmesh_capture') ORDER BY name`,
    );
    expect(tables.map((row) => row[0])).toEqual(["notes", "syncmesh_capture"]);
    await reopened.close();
  });

  test("a compacted log refuses the new shape rather than opening an empty database", async () => {
    const log = join(dir, "compacted.db");
    const first = await openPair(log, schemaName(ONE_COLUMN));
    const opened = (await openStores(first, { tables: ONE_COLUMN })).unwrap();
    (await opened.events.append(entry(A, 1, 100))).unwrap();
    // below the floor the folded state is the only copy — the log can no longer produce it
    (
      await opened.events.compactBelow(
        new Map([[A, seq(2)]]),
        "synced",
        Temporal.Instant.fromEpochMilliseconds(1_000),
      )
    ).unwrap();
    await opened.close();

    const second = await openPair(log, schemaName(TWO_COLUMNS));
    const refused = await openStores(second, { tables: TWO_COLUMNS });
    expect(refused.isErr()).toBe(true);
    expect(refused.match({ ok: () => "", err: (e) => e.message })).toContain("compacted");
    await second.close?.();

    // and the shape it was compacted under still opens, because that file was never replaced
    const again = await openPair(log, schemaName(ONE_COLUMN));
    const reopened = (await openStores(again, { tables: ONE_COLUMN })).unwrap();
    await reopened.close();
  });

  test("a log that took rows from a snapshot install opens the new shape, and keeps its floor (gaps U33)", async () => {
    const log = join(dir, "installed.db");
    const first = await openPair(log, schemaName(ONE_COLUMN));
    const opened = (await openStores(first, { tables: ONE_COLUMN })).unwrap();
    // an install's rows have no events behind them: the new state file folds without them, and the
    // floor left in the log is what the engine names them by (Engine.rebuiltBelow)
    (await opened.events.recordInstalled(new Map([[A, seq(5)]]))).unwrap();
    await opened.close();

    const second = await openPair(log, schemaName(TWO_COLUMNS));
    const widened = (await openStores(second, { tables: TWO_COLUMNS })).unwrap();
    expect((await widened.events.installedBelow()).unwrap()).toEqual(new Map([[A, seq(5)]]));
    await widened.close();
  });
});

test("a legacy flat name and a qualified ID cannot silently trade data on reopen", async () => {
  const messages = { columns: { id: t.text().primaryKey() } };
  const named = syncSchema({ schemas: { support: { messages } } }).support.messages;
  const legacy = table("support__messages", messages.columns);
  for (const [before, after] of [
    [legacy, named],
    [named, legacy],
  ] as const) {
    const log = join(dir, before.relation ? "named.db" : "legacy.db");
    const driver = await openPair(log);
    const opened = (await openStores(driver, { tables: [before] })).unwrap();
    // Reproduce a file written before relation metadata existed.
    if (!before.relation) await driver.run("DELETE FROM syncmesh.meta WHERE key LIKE 'relation:%'");
    await opened.close();
    const next = await openPair(log);
    const result = await openStores(next, { tables: [after] });
    expect(result.isErr() && result.error.message).toContain("already belongs");
    await next.close?.();
  }
});
