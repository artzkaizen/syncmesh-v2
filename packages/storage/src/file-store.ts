import type { SqlDriver } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { turnTakingDriver } from "./sql.js";

/** How much of a file is moved at once: read, sent or written. */
export const FILE_PART = 256 * 1024;

/**
 * Where a file's bytes are kept, by name, and written in order from the start: what lets a transfer
 * go on where it stopped. A name with nothing written under it holds no bytes.
 */
export interface FileStore {
  /** How many bytes are written under a name. */
  readonly held: (name: string) => Promise<number>;
  /** Up to `length` bytes from `at`; fewer where the file ends, none past its end. */
  readonly read: (name: string, at: number, length: number) => Promise<Uint8Array>;
  /** Adds bytes at the end, which is at `at`. */
  readonly append: (name: string, at: number, bytes: Uint8Array) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  /** The whole file as the platform's own handle on it, where that costs no copy in memory. */
  readonly blob?: (name: string, type: string) => Promise<Blob>;
  /** An address the platform shows the file from without reading it, where it has one. */
  readonly url?: (name: string) => Promise<string>;
}

/** A store for the life of this process: a test, and a private window that has nowhere else. */
export function memoryFileStore(): FileStore {
  const files = new Map<string, Uint8Array>();
  const none = new Uint8Array();
  return {
    held: (name) => Promise.resolve(files.get(name)?.byteLength ?? 0),
    read: (name, at, length) => Promise.resolve((files.get(name) ?? none).slice(at, at + length)),
    append: (name, at, bytes) => {
      const before = (files.get(name) ?? none).subarray(0, at);
      const after = new Uint8Array(at + bytes.byteLength);
      after.set(before);
      after.set(bytes, at);
      files.set(name, after);
      return Promise.resolve();
    },
    remove: (name) => {
      files.delete(name);
      return Promise.resolve();
    },
  };
}

/**
 * Files in the database the rest of the store is in, a row to a part. Each part is where its bytes
 * begin, so a file written in parts of any length is read back whole.
 */
export async function sqlFileStore(driver: SqlDriver): Promise<FileStore> {
  const { placeholder: p, name: dialect } = driverDialect(driver);
  const TABLE = logTable("file_parts", logPlacement(driver));
  const postgres = driver.dialect === "postgres";
  for (const sql of [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${TABLE} (name TEXT NOT NULL, at ${postgres ? "BIGINT" : "INTEGER"} NOT NULL, bytes ${postgres ? "BYTEA" : "BLOB"} NOT NULL, PRIMARY KEY (name, at))`,
  ])
    await driver.run(sql);
  const own = turnTakingDriver(driver);
  const held = async (name: string): Promise<number> => {
    const [row] = await own.all(
      `SELECT at + length(bytes) FROM ${TABLE} WHERE name = ${p(1)} ORDER BY at DESC LIMIT 1`,
      [name],
    );
    return Number(row?.[0] ?? 0);
  };
  return {
    held,
    read: async (name, at, length) => {
      const rows = await own.all(
        `SELECT at, bytes FROM ${TABLE} WHERE name = ${p(1)} AND at < ${p(2)} AND at + length(bytes) > ${p(3)} ORDER BY at`,
        [name, at + length, at],
      );
      const parts = rows.flatMap(([from, bytes]) => {
        if (!(bytes instanceof Uint8Array)) return [];
        const begin = Number(from);
        return [bytes.subarray(Math.max(0, at - begin), at + length - begin)];
      });
      const [only] = parts;
      if (parts.length === 1 && only !== undefined) return Uint8Array.from(only);
      const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
      let end = 0;
      for (const part of parts) {
        whole.set(part, end);
        end += part.byteLength;
      }
      return whole;
    },
    append: async (name, at, bytes) => {
      if (bytes.byteLength === 0) return;
      await own.run(`INSERT INTO ${TABLE} (name, at, bytes) VALUES (${p(1)}, ${p(2)}, ${p(3)})`, [
        name,
        at,
        bytes,
      ]);
    },
    remove: async (name) => {
      await own.run(`DELETE FROM ${TABLE} WHERE name = ${p(1)}`, [name]);
    },
  };
}
