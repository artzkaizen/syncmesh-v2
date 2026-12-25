import type { JsonValue } from "@syncmesh/kernel";

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createDatabase, dropDatabase } from "./world.js";

/**
 * The one-copy trials that are measurements (plan/api-redesign.md, 15.1): T4, what a server
 * holds in memory after it starts on a database of 10 thousand, 100 thousand and a million rows,
 * and how long the start takes, once for a plain table and once for a table with a document
 * column, where every row has a document beside it; and T5, the events a second one process accepts with 1 and with
 * 100 organizations writing. On the Postgres server at `SYNCMESH_PG_URL`, in databases made for
 * the run and dropped after it. Every phase is its own process.
 *
 * `bun run --cwd bench one-copy [-- --rows 10000,100000,1000000 --events 20000]`
 */
const ROOT = join(import.meta.dir, "..", "..");

const listed = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
};

const phase = async (script: string, args: readonly string[]) => {
  const ran = Bun.spawn(["bun", join("src/one-copy", script), ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "inherit",
  });
  const [code, out] = await Promise.all([ran.exited, new Response(ran.stdout).text()]);
  if (code !== 0) throw new Error(`${script} ${args.join(" ")} exited ${String(code)}:\n${out}`);
  // SAFETY: each phase prints one JSON document, and nothing else, on its standard output
  return JSON.parse(out.slice(out.indexOf("{"))) as Readonly<Record<string, JsonValue>>;
};

const sizes = listed("rows", "10000,100000,1000000").split(",").map(Number);
const events = listed("events", "20000");
const starts = [];
for (const documents of [[], ["--documents"]])
  for (const rows of sizes) {
    const database = `syncmesh_bench_t4_${String(rows)}`;
    await createDatabase(database);
    const seeded = await phase("seed.ts", [
      "--database",
      database,
      "--rows",
      String(rows),
      ...documents,
    ]);
    const started = await phase("start.ts", ["--database", database, ...documents]);
    await dropDatabase(database);
    starts.push({ ...started, seedSeconds: seeded["seconds"] });
    console.log(JSON.stringify(starts.at(-1)));
  }
const throughput = [];
for (const organizations of [1, 100]) {
  throughput.push(
    await phase("throughput.ts", ["--organizations", String(organizations), "--events", events]),
  );
  console.log(JSON.stringify(throughput.at(-1)));
}
mkdirSync(join(ROOT, ".bench"), { recursive: true });
writeFileSync(
  join(ROOT, ".bench/one-copy.json"),
  `${JSON.stringify({ at: new Date().toISOString(), starts, throughput }, null, 2)}\n`,
);
console.log("written to .bench/one-copy.json");
