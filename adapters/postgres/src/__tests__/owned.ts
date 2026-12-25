import { AUDITED, auditRuns } from "@syncmesh/storage/driver-tests";
import { SQL } from "bun";
import postgres from "postgres";

import type { AskOne, HeldConnection, OwnedRun, PostgresClient } from "../index.js";

import {
  bunSqlDriver,
  holdBunSqlConnection,
  holdPostgresConnection,
  openOwnerSession,
  postgresDriver,
} from "../index.js";

/** Databases made for one test file, and processes that own them in turn. */
export const PG = process.env.SYNCMESH_PG_URL ?? "";

const urlOn = (database: string): string => {
  const at = new URL(PG);
  at.pathname = `/${database}`;
  return at.toString();
};

export type ClientKind = "bun" | "postgres.js";
/** A pool of each client an app may hand a server, as the lock and the driver use it. */
const openPool = (kind: ClientKind, url: string) => {
  if (kind === "bun") {
    const sql = new SQL(url, { max: 3 });
    return {
      driver: (run?: OwnedRun) => bunSqlDriver(sql, run),
      hold: (): Promise<HeldConnection> => holdBunSqlConnection(sql),
      close: () => sql.close(),
    };
  }
  const sql: PostgresClient & { end: () => Promise<void> } = postgres(url, { max: 3 });
  return {
    driver: (run?: OwnedRun) => postgresDriver(sql, run),
    hold: (): Promise<HeldConnection> => holdPostgresConnection(sql),
    close: () => sql.end(),
  };
};

export const createDatabases = (label: string) => {
  const made = new Set<string>();
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const root = new SQL(PG, { max: 2 });
  return {
    /** A database by name, audited, made on the first asking; and a pool of `kind` on it. */
    open: async (name: string, kind: ClientKind = "bun") => {
      const database = `sm_${label}_${tag}_${name.replaceAll(/[^a-z0-9]/g, "_")}`.slice(0, 63);
      const url = urlOn(database);
      const pool = openPool(kind, url);
      if (!made.has(database)) {
        await root.unsafe(`CREATE DATABASE "${database}"`);
        made.add(database);
        for (const statement of auditRuns()) await pool.driver().run(statement);
      }
      const ask: AskOne = (sql, params) => pool.driver().all(sql, params);
      return {
        ...pool,
        url,
        ask,
        audited: async () => {
          const [refused, unwatched] = (await ask(AUDITED))[0] ?? [];
          return { refused: Number(refused), unwatched: String(unwatched) };
        },
        /** One process: it takes the lock when it can, and its writes are checked by its run. */
        process: async (run: string) => {
          const ended: string[] = [];
          const session = await openOwnerSession(await pool.hold());
          return {
            run,
            ended,
            session,
            take: () => session.take({ run, key: "00".repeat(32), address: `http://${run}` }),
            driver: pool.driver({ id: run, onEnded: (why) => void ended.push(why._tag) }),
          };
        },
      };
    },
    drop: async () => {
      for (const database of made)
        await root.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await root.close();
    },
  };
};
