import { createDevice, openServer, organization } from "./world.js";

/**
 * Fills a server's database with `--rows` rows through the path a server takes them by: signed
 * events of ten rows each, judged, stored and folded in batches. Its own process, so the start
 * that is measured next opens a database it did not fill.
 *
 * With `--documents` the rows are pages, each with a document of one update: a row of a table
 * with a document column, and a document log entry and a head beside it.
 *
 * `bun src/one-copy/seed.ts --database <name> --rows <n> [--organizations <n>] [--documents]`
 */
const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
};

const ROWS_PER_EVENT = 10;
const EVENTS_PER_BATCH = 200;

const database = arg("database", "");
const rows = Number(arg("rows", "10000"));
const organizations = Number(arg("organizations", "100"));
const documents = process.argv.includes("--documents");
const server = await openServer(database);
const devices = Array.from({ length: organizations }, (_, at) => {
  const device = createDevice(at + 1, organization(at));
  server.mesh.grants.register(device.grant).unwrap();
  return device;
});
const started = performance.now();
let written = 0;
let turn = 0;
while (written < rows) {
  const batch = [];
  for (let at = 0; at < EVENTS_PER_BATCH && written < rows; at += 1) {
    const device = devices[turn % devices.length];
    turn += 1;
    if (device === undefined) break;
    const count = Math.min(ROWS_PER_EVENT, rows - written);
    const event = await (documents
      ? device.writePages(written, count)
      : device.write(written, count));
    batch.push(event.entry);
    written += ROWS_PER_EVENT;
  }
  const taken = (await server.mesh.engine.receiveJudged(batch)).unwrap();
  if (taken.refused.length > 0)
    throw new Error(`the seed was refused: ${taken.refused[0]?.reason.message ?? ""}`);
}
const seconds = (performance.now() - started) / 1000;
console.log(
  JSON.stringify({
    phase: "seed",
    rows,
    documents,
    organizations,
    seconds: Number(seconds.toFixed(1)),
  }),
);
await server.close();
