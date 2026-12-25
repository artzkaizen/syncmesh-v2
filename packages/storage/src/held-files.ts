import type { FileRef } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { turnTakingDriver } from "./sql.js";

/** One file as a device knows it. */
export interface HeldFile {
  readonly ref: FileRef;
  /** Every byte is here and hashed to the name. */
  readonly whole: boolean;
  /** It was put on this device, which may be its only holder. */
  readonly mine: boolean;
  /** It stays, whatever the budget says. */
  readonly kept: boolean;
  /** When this device first heard of it. */
  readonly since: number;
  /** Where these bytes may be handed on, and whether the server has them there. */
  readonly homes: ReadonlyMap<string, boolean>;
}

/** The files a device knows, kept beside its copy and read whole as it opens. */
export interface HeldFiles {
  readonly get: (hash: string) => HeldFile | undefined;
  readonly all: () => readonly HeldFile[];
  readonly learn: (ref: FileRef, at: number) => Promise<void>;
  readonly note: (
    hash: string,
    facts: { readonly whole?: boolean; readonly mine?: boolean; readonly kept?: boolean },
  ) => Promise<void>;
  /** These bytes may be handed on in a partition: they were put there, or came from there. */
  readonly home: (hash: string, partition: string, onServer: boolean) => Promise<void>;
  readonly forget: (hash: string) => Promise<void>;
}

/** {@link HeldFiles} in the device's own database. */
export async function openHeldFiles(connection: SqlDriver): Promise<HeldFiles> {
  const { name: dialect } = driverDialect(connection);
  const driver = turnTakingDriver(connection);
  const FILES = logTable("held_files", logPlacement(connection));
  const HOMES = logTable("file_homes", logPlacement(connection));
  for (const sql of [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${FILES} (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, type TEXT NOT NULL, name TEXT, whole INTEGER NOT NULL, mine INTEGER NOT NULL, kept INTEGER NOT NULL, since INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${HOMES} (hash TEXT NOT NULL, home TEXT NOT NULL, on_server INTEGER NOT NULL, PRIMARY KEY (hash, home))`,
  ])
    await driver.run(sql);
  const held = new Map<string, HeldFile>();
  for (const [hash, size, type, name, whole, mine, kept, since] of await driver.all(
    `SELECT hash, size, type, name, whole, mine, kept, since FROM ${FILES}`,
  )) {
    const ref = { hash: String(hash), size: Number(size), type: String(type) };
    held.set(ref.hash, {
      ref: name === null || name === undefined ? ref : { ...ref, name: String(name) },
      whole: Number(whole) === 1,
      mine: Number(mine) === 1,
      kept: Number(kept) === 1,
      since: Number(since),
      homes: new Map(),
    });
  }
  const homed = (file: HeldFile, partition: string, onServer: boolean): HeldFile => ({
    ...file,
    homes: new Map([...file.homes, [partition, onServer]]),
  });
  for (const [hash, home, onServer] of await driver.all(
    `SELECT hash, home, on_server FROM ${HOMES}`,
  )) {
    const file = held.get(String(hash));
    if (file !== undefined)
      held.set(file.ref.hash, homed(file, String(home), Number(onServer) === 1));
  }
  return {
    get: (hash) => held.get(hash),
    all: () => [...held.values()],
    learn: async (ref, at) => {
      if (held.has(ref.hash)) return;
      held.set(ref.hash, {
        ref,
        whole: false,
        mine: false,
        kept: false,
        since: at,
        homes: new Map(),
      });
      await driver.run(
        `INSERT OR IGNORE INTO ${FILES} (hash, size, type, name, whole, mine, kept, since) VALUES (?, ?, ?, ?, 0, 0, 0, ?)`,
        [ref.hash, ref.size, ref.type, ref.name ?? null, at],
      );
    },
    note: async (hash, facts) => {
      const file = held.get(hash);
      if (file === undefined) return;
      const next = { ...file, ...facts };
      held.set(hash, next);
      await driver.run(`UPDATE ${FILES} SET whole = ?, mine = ?, kept = ? WHERE hash = ?`, [
        next.whole ? 1 : 0,
        next.mine ? 1 : 0,
        next.kept ? 1 : 0,
        hash,
      ]);
    },
    home: async (hash, partition, onServer) => {
      const file = held.get(hash);
      if (file === undefined || file.homes.get(partition) === onServer) return;
      held.set(hash, homed(file, partition, onServer));
      await driver.run(
        `INSERT INTO ${HOMES} (hash, home, on_server) VALUES (?, ?, ?) ON CONFLICT (hash, home) DO UPDATE SET on_server = excluded.on_server`,
        [hash, partition, onServer ? 1 : 0],
      );
    },
    forget: async (hash) => {
      held.delete(hash);
      await driver.run(`DELETE FROM ${FILES} WHERE hash = ?`, [hash]);
      await driver.run(`DELETE FROM ${HOMES} WHERE hash = ?`, [hash]);
    },
  };
}
