import type { SqlDriver } from "@syncmesh/storage";

import { environment } from "@syncmesh/procedures/internal";
import { parseArgs } from "node:util";

/** A command was asked for in a way it does not take: said to whoever typed it, with no stack. */
export class Misused extends Error {}

/** The flags any command may be given. */
const FLAGS = {
  database: { type: "string" },
  schema: { type: "string" },
  url: { type: "string" },
  token: { type: "string" },
  name: { type: "string" },
  allow: { type: "string", multiple: true },
  out: { type: "string" },
  to: { type: "string" },
  json: { type: "boolean" },
  "dry-run": { type: "boolean" },
  stolen: { type: "boolean" },
  since: { type: "string" },
  "backup-time": { type: "string" },
  release: { type: "boolean" },
  yes: { type: "boolean" },
  removed: { type: "boolean" },
  member: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export const parseCommand = (args: readonly string[]) => {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: FLAGS,
    allowPositionals: true,
    strict: true,
  });
  return { flags: values, words: positionals };
};

export type Flags = ReturnType<typeof parseCommand>["flags"];

/** The database a command works on: `--database`, or `DATABASE_URL`. */
export async function openDatabase(
  flags: Flags,
): Promise<{ readonly driver: SqlDriver; readonly close: () => Promise<void> }> {
  const url = flags.database ?? environment()["DATABASE_URL"];
  if (url === undefined || url === "")
    throw new Misused("which database? Pass --database <url or file>, or set DATABASE_URL");
  if (/^postgres(ql)?:\/\//.test(url)) {
    const { SQL } = await import("bun");
    const { bunSqlDriver } = await import("@syncmesh/postgres");
    const client = new SQL(url);
    return { driver: bunSqlDriver(client), close: () => client.close() };
  }
  const { bunSqliteDriver } = await import("@syncmesh/sqlite-bun");
  const driver = { ...bunSqliteDriver(url.replace(/^(sqlite|file):(\/\/)?/, "")), log: "inline" };
  // SAFETY: `inline` is how a server's own file keeps its log, beside the app's tables
  return { driver: driver as SqlDriver, close: async () => driver.close?.() };
}
