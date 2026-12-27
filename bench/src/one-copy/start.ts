import { oplog, values } from "@syncmesh/docs/testing";

import { NOTES, PAGES, SERVER, createDevice, openServer, organization } from "./world.js";

/**
 * Starts a server on a database that already holds rows, and says what the start cost: how long
 * it took, and what the process holds once it is up (plan/api-redesign.md, 15.1, trial T4). Its
 * own process, so the resident memory read here is this start's and nothing else's.
 *
 * With `--documents` the database holds pages, each with a document: the batch that follows the
 * start edits one of them, and the server then opens that document, gives it its snapshot and
 * signs a checkpoint of it, all by key.
 *
 * `bun src/one-copy/start.ts --database <name> [--documents]`
 */
const at = process.argv.indexOf("--database");
const database = at === -1 ? "" : (process.argv[at + 1] ?? "");
const documents = process.argv.includes("--documents");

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
  `SELECT COUNT(*) FROM syncmesh.state_rows WHERE tbl = '${documents ? "pages" : "notes"}'`,
);
const [heads] = await server.driver.all("SELECT COUNT(*) FROM syncmesh.doc_heads");
const [events] = await server.driver.all("SELECT COUNT(*) FROM syncmesh.events");
// and the server works at that size: one more batch, judged against the rows it reads for it
const device = createDevice(1_000_000, organization(0));
server.mesh.grants.register(device.grant).unwrap();
const batchStarted = performance.now();
const event = await (documents ? device.writePages(0, 10) : device.write(0, 10));
const taken = (await server.mesh.engine.receiveJudged([event.entry])).unwrap();
const batchMs = performance.now() - batchStarted;
// a document among them all, by its key: an edit folded, then opened, covered and checkpointed
const documentStarted = performance.now();
let checkpointBytes = 0;
if (documents) {
  const edit = await device.editPage(0);
  (await server.mesh.engine.receiveJudged([edit.entry])).unwrap();
  const address = { table: PAGES, key: device.page(0), column: "content" };
  // SAFETY: the page's key and its document column, under the names the schema gives them
  const made = await server.mesh.docs
    ?.pages(SERVER)
    .stand([{ table: PAGES, key: address.key as never, record: { cells: new Map() } }]);
  const snapshot = made?.checkpoints[0]?.snapshot;
  if (snapshot === undefined) throw new Error("the edited page produced no checkpoint");
  checkpointBytes = snapshot.length;
  const adapter = oplog();
  const copy = adapter.create(2n);
  adapter.apply(copy, [snapshot]).unwrap();
  const words = values(copy);
  if (words.length !== 2 || words[0] !== "first" || words[1] !== "again")
    throw new Error(`the checkpoint lost an edit: ${JSON.stringify(words)}`);
}
const documentMs = performance.now() - documentStarted;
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
    table: String(documents ? PAGES : NOTES),
    documents: Number(heads?.[0] ?? 0),
    ...(documents && { documentMs: Math.round(documentMs), checkpointBytes }),
  }),
);
await server.close();
