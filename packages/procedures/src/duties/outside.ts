import type { Logger } from "@syncmesh/engine";
import type { Act, SqlDriver } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { readLogEpoch } from "@syncmesh/storage";

import type { OutsideStore } from "../files/served-bytes.js";

import { asError } from "../errors.js";

/** An erasure as it is kept outside the database: the rows' keys and when, and nothing of theirs. */
export type OutsideErasure = Pick<
  Act,
  "id" | "madeAt" | "takesEffect" | "rows" | "clears" | "about"
>;

/** What an erasure was asked about, less whose rows they were: that is not kept past the rows. */
const aboutRows = ({ about, rows }: Act): Act["about"] =>
  "partition" in about ? about : { rows: { table: "", count: rows.length } };

const outsideForm = (act: Act): OutsideErasure => ({
  id: act.id,
  madeAt: act.madeAt,
  takesEffect: act.takesEffect,
  about: aboutRows(act),
  rows: act.rows,
  clears: act.clears,
});

const asPlanned = (erasure: OutsideErasure): Act => ({
  ...erasure,
  kind: "erased",
  state: "hidden",
  reason: undefined,
  until: undefined,
  then: undefined,
  events: 0,
  files: 0,
  said: 0,
});

/** Whether a store says that it has no such object, as against that it could not be asked. */
const isMissing = (error: Error): boolean => {
  // SAFETY: an error, read for two members a store's own may have
  const { code, name } = error as Error & { readonly code?: string };
  return /not.?found|no.?such|no object|enoent|\b404\b/i.test(
    `${name} ${String(code)} ${error.message}`,
  );
};

/**
 * Keeps every erasure in the server's file store too, where it has one, so a database that goes
 * back to a backup from before one is told of it (plan/api-redesign.md, 15.5).
 */
export async function openOutside(
  store: OutsideStore | undefined,
  { driver, log }: { readonly driver: SqlDriver; readonly log: Logger },
) {
  // the log's own name: a detached copy that shares the bucket writes beside this one, not over it
  const name = `syncmesh-erasures-${(await readLogEpoch(driver)).unwrap()}.json`;
  const read = async (from: OutsideStore): Promise<readonly OutsideErasure[]> => {
    const got = await Result.tryPromise({
      try: async () => new Response((await from.download(name)).stream()).text(),
      catch: asError,
    });
    if (got.isErr()) {
      if (isMissing(got.error)) return [];
      throw got.error;
    }
    // SAFETY: only `write` below makes this object, in this form
    return JSON.parse(got.value) as readonly OutsideErasure[];
  };
  const write = async (to: OutsideStore, all: readonly OutsideErasure[]): Promise<void> => {
    const body = new Blob([JSON.stringify(all)], { type: "application/json" });
    await to.upload(name, body.stream(), { contentType: "application/json" });
  };
  let last = "";
  return {
    /**
     * The erasures the store knows of and this database, back at a backup, does not: to be made again.
     *
     * @throws Where the store has them and cannot be read: to go on would show rows that were erased.
     */
    unknown: async (here: readonly Act[]): Promise<readonly Act[]> => {
      if (store === undefined) return [];
      const got = await Result.tryPromise({ try: () => read(store), catch: asError });
      if (got.isErr())
        throw new Error(
          "the file store cannot be read, so erasures made since the backup cannot be applied: start the server once it can be",
          { cause: got.error },
        );
      const known = new Set(here.map(({ id }) => id));
      return got.value.filter(({ id }) => !known.has(id)).map(asPlanned);
    },
    /** Has the store say what this server's erasures are now; tried again at the next look. */
    say: async (acts: readonly Act[]): Promise<void> => {
      if (store === undefined) return;
      const mine = acts.filter((act) => act.kind === "erased");
      const text = JSON.stringify(mine.map(({ id, state }) => [id, state]));
      if (mine.length === 0 || text === last) return;
      const said = await Result.tryPromise({
        try: async () => {
          const ids = new Set(mine.map(({ id }) => id));
          const others = (await read(store)).filter(({ id }) => !ids.has(id));
          const standing = mine.filter(({ state }) => state !== "ended").map(outsideForm);
          await write(store, [...others, ...standing]);
        },
        catch: asError,
      });
      if (said.isOk()) last = text;
      else
        log.warn(
          "storage.notice",
          "an erasure could not be written to the file store, and is tried again: until then only this database knows of it",
          { cause: said.error },
        );
    },
  };
}
