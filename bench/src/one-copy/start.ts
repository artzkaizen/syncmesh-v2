import { NOTES, createDevice, openServer, organization } from "./world.js";

/**
 * Starts a server on a database that already holds rows, and says what the start cost: how long
 * it took, and what the process holds once it is up (plan/api-redesign.md, 15.1, trial T4). Its
 * own process, so the resident memory read here is this start's and nothing else's.
 *
 * `bun src/one-copy/start.ts --database <name>`
 */
const at = process.argv.indexOf("--database");
const database = at === -1 ? "" : (process.argv[at + 1] ?? "");

const megabytes = (bytes: number): number => Number((bytes / 1024 / 1024).toFixed(1));
const settle = async (): Promise<number> => {
  Bun.gc(true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  Bun.gc(true);
  return process.memoryUsage().rss;
};

const before = await settle();
const started = performance.now();
const server = await openServer(database);
const startMs = performance.now() - started;
const after = await settle();
const [counted] = await server.driver.all(
  "SELECT COUNT(*) FROM syncmesh.state_rows WHERE tbl = 'notes'",
);
const [events] = await server.driver.all("SELECT COUNT(*) FROM syncmesh.events");
// and the server works at that size: one more batch, judged against the rows it reads for it
const device = createDevice(1_000_000, organization(0));
server.mesh.grants.register(device.grant).unwrap();
const batchStarted = performance.now();
const event = await device.write(0, 10);
const taken = (await server.mesh.engine.receiveJudged([event.entry])).unwrap();
const batchMs = performance.now() - batchStarted;
const working = await settle();
console.log(
  JSON.stringify({
    phase: "start",
    rows: Number(counted?.[0] ?? 0),
    events: Number(events?.[0] ?? 0),
    startMs: Math.round(startMs),
    rssBeforeMb: megabytes(before),
    rssAfterStartMb: megabytes(after),
    rssAfterBatchMb: megabytes(working),
    rowsHeldInMemory: server.mesh.engine["~rows"]?.held() ?? -1,
    batchMs: Math.round(batchMs),
    batchStored: taken.stored.length,
    table: String(NOTES),
  }),
);
await server.close();
