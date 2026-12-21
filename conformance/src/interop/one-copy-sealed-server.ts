/**
 * The TypeScript half of the Rust client's test of a one-copy server writing into a sealed
 * partition (`crates/syncmesh-client/tests/one_copy_sealed_interop.rs`; plan/api-redesign.md,
 * 15.1 part 1).
 *
 * Starts a real server node whose database is its only store, with the content keys of its
 * sealed partitions, its rooms as slices of its one log, and a relay host over Bun's WebSocket
 * server. Prints one JSON line saying where, with the access of two Rust devices: one in the
 * sealed partition, one outside it. Then takes JSON commands on stdin: `{"write":{key, body}}`
 * has the server write a note in the sealed partition and answers `{"wrote": id}`, or
 * `{"error": message}`; `{"quit":true}` stops everything.
 */
import type { PartitionKey, PeerId, Procedure, RowKey } from "@syncmesh/kernel";
import type { SocketData } from "@syncmesh/relay";

import { sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { openOneCopy } from "@syncmesh/procedures/internal";
import {
  asksUpgrade,
  bunWebSocket,
  createRelayHost,
  describeRoom,
  hostDial,
  relayTransport,
  upgradeRoom,
} from "@syncmesh/relay";
import { Result } from "@syncmesh/result";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, createIdentity, createPartitionKeys } from "@syncmesh/wire";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- an interop script's fixed names */
const CREATE = "notes.create" as Procedure;
const INSIDE = "workspace:w1" as PartitionKey;
const ELSEWHERE = "workspace:w2" as PartitionKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** Every line this process prints on stdout. */
type Said =
  | {
      readonly ready: true;
      readonly url: string;
      readonly peerId: PeerId;
      readonly server: PeerId;
      readonly grant: string;
      readonly outside: string;
    }
  | { readonly wrote: string }
  | { readonly error: string };

const stdout = Bun.stdout.writer();
const print = (line: Said): void => {
  void stdout.write(`${JSON.stringify(line)}\n`);
  void stdout.flush();
};

const now = () => Temporal.Now.instant();
const SERVER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();
/** The Rust fixtures' seeds: a device in the sealed partition, and one outside it. */
const RUST = createIdentity(new Uint8Array(32).fill(42)).unwrap();
const OUTSIDER = createIdentity(new Uint8Array(32).fill(43)).unwrap();

const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: partition("workspace", { sealed: true }),
      allow: ({ allow }) => ({ $default: allow }),
    },
  },
});
const { name: table, columnNames } = schema.tables.notes;

const driver = bunSqliteDriver(":memory:");
const mesh = (
  await createMesh({
    schema,
    identity: SERVER,
    storage: sqlite({ driver, oneCopy: true }),
    trust: {
      issuer: SERVER.peerId,
      authority: SERVER.peerId,
      issuerKey: SERVER,
      partitionKeys: createPartitionKeys({ sealed: () => true }),
    },
  })
).unwrap();
const access = (device: PeerId, partitions: readonly PartitionKey[]) =>
  mesh.grants
    .issue({
      device,
      account: `acct_${device.slice(0, 6)}`,
      partitions,
      validFor: Temporal.Duration.from({ minutes: 10 }),
    })
    .unwrap();
// the server's own access carries the key it seals its writes with
access(SERVER.peerId, [INSIDE]);
const oneCopy = await openOneCopy({
  driver,
  engine: mesh.engine,
  log: mesh.engine.log,
  identity: SERVER,
  grants: mesh.grants,
  now,
  // as a server made with this schema is opened: a sealed room serves no rows as they stand
  sealedKinds: schema.sealedKinds,
});
const host = createRelayHost({
  openRoomStore: () => oneCopy.openRoomStore(INSIDE),
  posture: { trust: { issuers: [SERVER.peerId] } },
  // sealed events travel on the relay version that carries them
  versions: [6],
  keepaliveMs: 1000,
});
const server = Bun.serve<SocketData>({
  port: 0,
  fetch: (request, self) =>
    asksUpgrade(request)
      ? upgradeRoom(host, request, (r, o) => self.upgrade(r, o))
      : describeRoom(host, request),
  websocket: bunWebSocket(host),
});
(
  await mesh.transports.add(
    relayTransport({
      dial: hostDial(host, "sealed"),
      name: "custody:sealed",
      holds: { cursors: () => oneCopy.runs(INSIDE) },
    }),
  )
).unwrap();
print({
  ready: true,
  url: `ws://localhost:${String(server.port)}`,
  peerId: host.peerId,
  server: SERVER.peerId,
  grant: bytesToHex(access(RUST.peerId, [INSIDE])),
  outside: bytesToHex(access(OUTSIDER.peerId, [ELSEWHERE])),
});

interface Command {
  readonly write?: { readonly key: string; readonly body: string };
  readonly quit?: boolean;
}

for await (const line of console) {
  if (line.trim() === "") continue;
  const parsed = Result.try(
    // SAFETY: stdin is written only by crates/syncmesh-client/tests/one_copy_sealed_interop.rs,
    // which sends the `Command` shapes and nothing else
    () => JSON.parse(line) as Command,
  );
  if (parsed.isErr()) {
    print({ error: `not json: ${line}` });
    continue;
  }
  const { write, quit } = parsed.value;
  if (write !== undefined) {
    const made = await mesh.engine.mutate(
      CREATE,
      (tx) =>
        tx.insert(
          table,
          // SAFETY: a row key is any string the writer names, and this one is the Rust test's
          write.key as RowKey,
          new Map([
            [columnNames.id, write.key],
            [columnNames.body, write.body],
          ]),
        ),
      { partition: INSIDE },
    );
    made.match({
      ok: (event) => print({ wrote: event.id }),
      err: (failure) => print({ error: failure.message }),
    });
  }
  if (quit === true) {
    await mesh.stop();
    await host.close();
    await server.stop(true);
    oneCopy.close();
    process.exit(0);
  }
}
