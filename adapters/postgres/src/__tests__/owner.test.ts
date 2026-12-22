import { afterAll, describe, expect, test } from "bun:test";

import { SILENT_AFTER, answersFromPooler } from "../index.js";
import { PG, createDatabases } from "./owned.js";

/** Two processes on one database: only the one whose run is in it writes. */
const SILENT_MS = SILENT_AFTER.total("milliseconds");
const databases = createDatabases("owner");
afterAll(() => databases.drop(), 60_000);

const MAKE = "CREATE TABLE IF NOT EXISTS log (author TEXT, seq INT, body TEXT)";
const WRITE = "INSERT INTO log (author, seq, body) VALUES ($1, $2, $3)";
const LOG = "SELECT author, seq, body FROM log ORDER BY body";

describe.if(PG !== "")("one owner per database", () => {
  for (const kind of ["bun", "postgres.js"] as const) {
    test(`on ${kind}: the lock is one process's, and goes when it is let go`, async () => {
      const database = await databases.open(`lock-${kind}`, kind);
      const one = await database.process("one");
      const two = await database.process("two");
      expect(await one.session.read()).toBeUndefined();
      expect([await one.take(), await two.take()]).toEqual([true, false]);
      expect(await two.session.read()).toEqual({
        run: "one",
        key: "00".repeat(32),
        address: "http://one",
      });
      expect([await one.session.holds(), await two.session.holds()]).toEqual([true, false]);
      await one.session.release();
      expect(await two.take()).toBe(true);
      expect((await two.session.read())?.run).toBe("two");
      await two.session.release();
      await database.close();
    });

    test(`on ${kind}: a run that ended writes nothing, in a transaction or outside one`, async () => {
      const database = await databases.open(`stale-${kind}`, kind);
      const one = await database.process("one");
      const two = await database.process("two");
      await one.take();
      await one.driver.run(MAKE);
      await one.driver.run(WRITE, ["server", 1, "a: the first run's"]);
      await one.session.release();
      await two.take();
      // the first run counts its own numbers in memory: its next is the one the second gives out
      await two.driver.run(WRITE, ["server", 2, "b: the second run's"]);
      const bare = one.driver.run(WRITE, ["server", 2, "c: late"]);
      expect(await bare.catch((cause: Error) => cause.name)).toBe("RunEnded");
      const inside = one.driver.transaction?.(async () => {
        await one.driver.run(WRITE, ["server", 2, "c: late"]);
      });
      expect(await inside?.catch((cause: Error) => cause.name)).toBe("RunEnded");
      expect(one.ended).toEqual(["RunEnded", "RunEnded"]);
      // it may still read
      expect(await one.driver.all(LOG)).toEqual([
        ["server", 1, "a: the first run's"],
        ["server", 2, "b: the second run's"],
      ]);
      expect(await database.audited()).toEqual({ refused: 0, unwatched: "" });
      await two.session.release();
      await database.close();
    });
  }

  test("a new owner waits for the last one's write under way, and sees it", async () => {
    const database = await databases.open("in-flight");
    const one = await database.process("one");
    const two = await database.process("two");
    await one.take();
    await one.driver.run(MAKE);
    const wrote = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const writing = one.driver.transaction?.(async () => {
      await one.driver.run(WRITE, ["server", 1, "under way"]);
      wrote.resolve();
      await finish.promise;
    });
    await wrote.promise;
    // its lock is gone while its write is open, as when only that connection is cut
    await one.session.release();
    let taken = false;
    const taking = two.take().then(() => (taken = true));
    await Bun.sleep(200);
    expect(taken).toBe(false);
    finish.resolve();
    await writing;
    await taking;
    // so what the second run numbers from holds everything the first one ever will have written
    expect(await two.driver.all(LOG)).toEqual([["server", 1, "under way"]]);
    await two.session.release();
    await database.close();
  });

  test(
    "a write that goes quiet is ended by Postgres, so it holds nobody off for good",
    async () => {
      const database = await databases.open("quiet");
      const one = await database.process("one");
      const two = await database.process("two");
      await one.take();
      await one.driver.run(MAKE);
      const wrote = Promise.withResolvers<void>();
      const writing = one.driver.transaction?.(async () => {
        await one.driver.run(WRITE, ["server", 1, "never finished"]);
        wrote.resolve();
        await Bun.sleep(SILENT_MS + 3_000);
      });
      const failed = writing?.catch(() => "failed");
      await wrote.promise;
      await one.session.release();
      const asked = performance.now();
      expect(await two.take()).toBe(true);
      const took = performance.now() - asked;
      expect(took).toBeGreaterThan(SILENT_MS - 1_000);
      expect(took).toBeLessThan(SILENT_MS + 2_000);
      expect(await failed).toBe("failed");
      expect(await two.driver.all(LOG)).toEqual([]);
      await two.session.release();
      await database.close();
    },
    SILENT_MS * 3,
  );

  test(
    "a session Postgres hears nothing on loses the lock",
    async () => {
      const database = await databases.open("silent");
      const one = await database.process("one");
      const two = await database.process("two");
      await one.take();
      await Bun.sleep(SILENT_MS - 2_000);
      // asked after in time, it is kept
      expect(await one.session.holds()).toBe(true);
      expect(await two.take()).toBe(false);
      const until = performance.now() + SILENT_MS + 2_000;
      let taken = false;
      while (!taken && performance.now() < until) {
        await Bun.sleep(200);
        taken = await two.take();
      }
      expect(taken).toBe(true);
      expect(await one.session.holds().catch(() => "gone")).toBe("gone");
      await two.session.release();
      await database.close();
    },
    SILENT_MS * 4,
  );

  test("a direct connection is told from a pooler's", async () => {
    const database = await databases.open("direct");
    const held = await database.hold();
    const { transaction, all } = database.driver();
    const within = <T>(fn: (tx: typeof all) => Promise<T>) =>
      transaction?.(() => fn(all)) ?? expect.unreachable();
    expect(await answersFromPooler(held.ask, within)).toBe(false);
    await held.release();
    await database.close();
  });
});
