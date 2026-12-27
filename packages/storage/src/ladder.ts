import type { SqlDriver } from "./driver.js";

import { inTransaction } from "./sql.js";

/**
 * Walking a schema forward, and refusing to walk one backward.
 *
 * A leaf, like {@link ./namespace.js}: both dialects climb their ladders the same way and only
 * disagree about where the position is written, so the walk lives here once and each dialect
 * brings its own {@link Rung}.
 */

/** Where a ladder remembers how far up it got. */
export interface Rung {
  readonly read: (driver: SqlDriver) => Promise<number>;
  readonly write: (driver: SqlDriver, step: number) => Promise<void>;
}

/** One step: its statements, or what reads the database and answers with them. */
export type Step = readonly string[] | ((driver: SqlDriver) => Promise<readonly string[]>);

const isWritten = (step: Step): step is readonly string[] => Array.isArray(step);

/**
 * Applies one ladder against the database it belongs to.
 *
 * Writes nothing when the database is already current, and **refuses when it is past the top**.
 * A ladder can only ever write a number it has a rung for, so a larger one was written by a
 * ladder this build does not have: a newer version of this one, or — the case anybody upgrading
 * across RFC-0022 meets — the single-file store that predates the log/state split, whose tables
 * are all in `main` under other names. Both of those read as "current" under a plain `>=`, and
 * the migration is then skipped in silence; the first query for a table that was never created
 * fails a long way from the cause, with `no such table: syncmesh.scope` at a commit.
 *
 * Each step runs in one transaction with the write of its own position, so an open killed
 * mid-climb resumes from the last step that committed rather than re-running one that landed.
 */
export const ladder = async (
  driver: SqlDriver,
  at: Rung,
  steps: readonly Step[],
): Promise<void> => {
  const applied = await at.read(driver);
  if (applied > steps.length) {
    throw new Error(
      `this database is at step ${applied} of a schema that has ${steps.length}, so it was written by a build this one does not have and nothing here can read it safely. Open it with the build that wrote it, or move it aside and let this one rebuild.`,
    );
  }
  // nothing to apply is nothing to write: a launch that migrated nothing should touch no page
  if (applied === steps.length) return;
  // each step commits with its own position, so a climb killed part-way stands on the last step
  // it finished: re-running a step that had landed is an error the moment one is not idempotent
  for (const [index, step] of steps.slice(applied).entries()) {
    await inTransaction(driver, async () => {
      for (const sql of isWritten(step) ? step : await step(driver)) await driver.run(sql);
      await at.write(driver, applied + index + 1);
    });
  }
};
