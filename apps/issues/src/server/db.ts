import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** The app's one database file, with drizzle-kit's migrations applied. */
export const openDb = (file: string) => {
  mkdirSync(dirname(file), { recursive: true });
  const client = new Database(file, { create: true });
  const db = drizzle({ client });
  migrate(db, { migrationsFolder: join(import.meta.dir, "../../drizzle") });
  return { client, db };
};

export type Db = ReturnType<typeof openDb>["db"];
