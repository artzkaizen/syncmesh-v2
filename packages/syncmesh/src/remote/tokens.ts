import type { Operation } from "@syncmesh/procedures/internal";
import type { Result as ResultType } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";

import { sha256 } from "@noble/hashes/sha2.js";
import { Result } from "@syncmesh/result";
import { bytesToHex, randomBytes } from "@syncmesh/wire";

/** What a token may be made for: a script says which, and can do nothing else with it. */
export const PURPOSES = [
  "status",
  "rules",
  "rows",
  "devices",
  "data",
  "erase",
  "recovery",
  "files",
] as const;
export type Purpose = (typeof PURPOSES)[number];

/** A token as it is listed: never the token itself, which is shown once and not kept. */
export interface ListedToken {
  readonly id: string;
  readonly name: string;
  readonly allows: readonly Purpose[];
  readonly createdAt: string;
}

const hashed = (token: string): string => bytesToHex(sha256(new TextEncoder().encode(token)));

const isPurpose = (text: string): text is Purpose => PURPOSES.some((each) => each === text);

/** The operations a purpose covers, where they go by another name: an erasure and a restriction are both acts. */
const UNDER = new Map<Purpose, string>([["erase", "acts"]]);

/** Whether a token made for these may ask for an operation: `rows.import` is a `rows` one. */
export const mayAsk = (allows: readonly Purpose[], operation: Operation | "status"): boolean =>
  allows.some(
    (purpose) => operation === purpose || operation.startsWith(`${UNDER.get(purpose) ?? purpose}.`),
  );

/** Text that says it is a syncmesh token, so one pasted where it should not be is found. */
const PREFIX = "smt_";

/**
 * The tokens a server's scripts are let in by, in the server's own database. Each is kept as its
 * hash, so a copy of the database lets nobody in, and names what it may be used for.
 */
export function openTokens(driver: SqlDriver) {
  const postgres = driver.dialect === "postgres";
  const table = postgres ? "syncmesh.tokens" : "syncmesh_tokens";
  const bind = (at: number): string => (postgres ? `$${String(at)}` : `?${String(at)}`);
  let made: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    made ??= (async () => {
      if (postgres) await driver.run("CREATE SCHEMA IF NOT EXISTS syncmesh");
      await driver.run(
        `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL, allows TEXT NOT NULL, created_at TEXT NOT NULL)`,
      );
    })();
    return made;
  };
  return {
    /** Makes one and answers with it. It is shown here and nowhere again. */
    make: async (
      name: string,
      allows: readonly string[],
      now: string,
    ): Promise<{ readonly id: string; readonly token: string }> => {
      await ready();
      const id = bytesToHex(randomBytes(6));
      const token = `${PREFIX}${id}_${bytesToHex(randomBytes(32))}`;
      await driver.run(
        `INSERT INTO ${table} (id, name, hash, allows, created_at) VALUES (${[1, 2, 3, 4, 5].map(bind).join(", ")})`,
        [id, name, hashed(token), allows.join(" "), now],
      );
      return { id, token };
    },
    list: async (): Promise<readonly ListedToken[]> => {
      await ready();
      const rows = await driver.all(
        `SELECT id, name, allows, created_at FROM ${table} ORDER BY created_at`,
      );
      return rows.map(([id, name, allows, createdAt]) => ({
        id: String(id),
        name: String(name),
        allows: String(allows).split(" ").filter(isPurpose),
        createdAt: String(createdAt),
      }));
    },
    /** Takes one back; whoever holds it is refused from their next call. */
    revoke: async (id: string): Promise<boolean> => {
      await ready();
      const known = await driver.all(`SELECT 1 FROM ${table} WHERE id = ${bind(1)}`, [id]);
      await driver.run(`DELETE FROM ${table} WHERE id = ${bind(1)}`, [id]);
      return known.length > 0;
    },
    /** What a presented token may be used for; an error for one this server did not make. */
    check: async (token: string): Promise<ResultType<readonly Purpose[], Error>> => {
      await ready();
      // looked up by its hash alone, so nothing of the token is compared a letter at a time
      const [row] = await driver.all(`SELECT allows FROM ${table} WHERE hash = ${bind(1)}`, [
        hashed(token),
      ]);
      return row === undefined
        ? Result.err(new Error("this server made no such token, or has taken it back"))
        : Result.ok(String(row[0]).split(" ").filter(isPurpose));
    },
  };
}
