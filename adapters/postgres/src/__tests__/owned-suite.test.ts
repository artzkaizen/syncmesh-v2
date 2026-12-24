import { captureTests, storeTests } from "@syncmesh/storage/driver-tests";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { PG, createDatabases } from "./owned.js";

// each case opens a Postgres of its own and goes through every arrival order: seconds on a shared runner
setDefaultTimeout(30_000);

/**
 * Every write path the stores have, on a database that refuses a write whose transaction did not
 * check its run first: the log, the rows, the answers, the waiting writes, the blanks, the
 * documents, the files, the capture marks and what compacts them, on both clients.
 */
for (const kind of ["bun", "postgres.js"] as const)
  describe.if(PG !== "")(`an owned run writes nothing unchecked, on ${kind}`, () => {
    const databases = createDatabases("owned");
    let opened: Awaited<ReturnType<typeof databases.open>>[] = [];
    /** Who has each database now: a case that opens one again without a close has crashed. */
    const owners = new Map<string, () => Promise<void>>();
    let runs = 0;
    const openDriver = async (name: string) => {
      const database = await databases.open(name, kind);
      opened.push(database);
      const owner = await database.process(`run-${String((runs += 1))}`);
      await owners.get(name)?.();
      expect(await owner.take()).toBe(true);
      const close = async (): Promise<void> => {
        if (owners.get(name) !== close) return;
        owners.delete(name);
        await owner.session.release();
      };
      owners.set(name, close);
      return { ...owner.driver, close };
    };
    afterEach(async () => {
      for (const close of owners.values()) await close();
      for (const database of opened) {
        expect(await database.audited()).toEqual({ refused: 0, unwatched: "" });
        await database.close();
      }
      opened = [];
    });
    afterAll(() => databases.drop(), 120_000);
    for (const c of [...storeTests(openDriver), ...captureTests(openDriver)]) test(c.name, c.run);
  });
