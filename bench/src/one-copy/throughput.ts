import type { StoredEvent } from "@syncmesh/engine";

import { openOneCopy } from "@syncmesh/procedures/internal";
import { Temporal } from "@syncmesh/temporal";
import { decodeAndVerify } from "@syncmesh/wire";
import { cpus, totalmem } from "node:os";

import {
  SERVER,
  createDatabase,
  createDevice,
  dropDatabase,
  openServer,
  organization,
} from "./world.js";

/**
 * How many events a second one server process accepts on a Postgres server
 * (plan/api-redesign.md, 15.1, trial T5), with `--organizations` organizations writing at once.
 *
 * What is timed is what a room does with an arriving event, from the signed bytes to the commit
 * its acknowledgement follows: the signature is checked, the event is handed to the room's log,
 * and the server's engine judges it against the rows it reads for it, stores it and folds it in
 * one transaction. There is no socket and no reader to send it on to. Each device keeps a window
 * of events in flight, as a socket does.
 *
 * `bun src/one-copy/throughput.ts --organizations 100 --events 20000`
 */
const arg = (name: string, fallback: number): number => {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? Number.NaN : Number(process.argv[at + 1]);
  return Number.isNaN(value) ? fallback : value;
};

const organizations = arg("organizations", 1);
const total = arg("events", 20_000);
const perOrganization = arg("devices", 4);
const WINDOW = arg("window", 64);

const database = `syncmesh_bench_t5_${String(organizations)}_${Date.now().toString(36)}`;
await createDatabase(database);
const server = await openServer(database);
const oneCopy = await openOneCopy({
  driver: server.driver,
  engine: server.mesh.engine,
  files: false,
  log: server.mesh.engine.log,
  identity: SERVER,
  grants: server.mesh.grants,
  now: () => Temporal.Now.instant(),
});

const each = Math.ceil(total / (organizations * perOrganization));
const writers = await Promise.all(
  Array.from({ length: organizations * perOrganization }, async (_, at) => {
    const org = organization(at % organizations);
    const device = createDevice(at + 1, org);
    server.mesh.grants.register(device.grant).unwrap();
    const room = await oneCopy.openRoomStore(String(org));
    const inserts: Uint8Array[] = [];
    const updates: Uint8Array[] = [];
    for (let n = 0; n < each; n += 1) inserts.push((await device.write(n)).wire);
    for (let n = 0; n < each; n += 1) updates.push((await device.retitle(n)).wire);
    return { room, inserts, updates };
  }),
);

/** Sends every device's events, each device in order with `WINDOW` in flight, and times it. */
const run = async (pick: (writer: (typeof writers)[number]) => readonly Uint8Array[]) => {
  const latencies: number[] = [];
  let refused = 0;
  const send = async (room: (typeof writers)[number]["room"], wire: Uint8Array): Promise<void> => {
    const began = performance.now();
    // what a room does first with the bytes off a socket
    const entry: StoredEvent = decodeAndVerify(wire).unwrap();
    const taken = await room.store.append(entry);
    if (taken.isErr() || taken.value !== "stored") refused += 1;
    latencies.push(performance.now() - began);
  };
  const started = performance.now();
  await Promise.all(
    writers.map(async (writer) => {
      const wires = pick(writer);
      const flying = new Set<Promise<void>>();
      for (const wire of wires) {
        const sent = send(writer.room, wire);
        flying.add(sent);
        void sent.finally(() => flying.delete(sent));
        if (flying.size >= WINDOW) await Promise.race(flying);
      }
      await Promise.all(flying);
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  const at = (share: number) =>
    Number((latencies[Math.floor(latencies.length * share)] ?? 0).toFixed(1));
  return {
    events: latencies.length,
    refused,
    seconds: Number(seconds.toFixed(2)),
    eventsPerSecond: Math.round(latencies.length / seconds),
    latencyMs: { p50: at(0.5), p99: at(0.99) },
  };
};

const inserts = await run((writer) => writer.inserts);
const updates = await run((writer) => writer.updates);
const [version] = await server.driver.all("SELECT version()");
const settings = await server.driver.all(
  "SELECT name, setting FROM pg_settings WHERE name IN ('fsync', 'synchronous_commit', 'wal_level', 'shared_buffers')",
);
console.log(
  JSON.stringify(
    {
      phase: "throughput",
      organizations,
      devices: writers.length,
      window: WINDOW,
      inserts,
      updates,
      machine: {
        cpu: cpus()[0]?.model,
        cores: cpus().length,
        memoryGb: Math.round(totalmem() / 1024 ** 3),
        bun: Bun.version,
        postgres: String(version?.[0] ?? "").split(" on ")[0],
        settings: Object.fromEntries(
          settings.map(([name, value]) => [String(name), String(value)]),
        ),
      },
    },
    null,
    2,
  ),
);
oneCopy.close();
await server.close();
await dropDatabase(database);
