/**
 * The TypeScript half of the Rust client's acceptance test against a server that keeps one copy
 * (`crates/syncmesh-client/tests/one_copy_interop.rs`; plan/api-redesign.md, 15.1).
 *
 * Starts a real server engine over one-copy stores in memory, its rooms as slices of its one
 * log, a relay host over Bun's WebSocket server, and one TypeScript device joined to the `acme`
 * room. Prints one JSON line saying where, then takes JSON commands on stdin: `{"write":{…}}`
 * and `{"edit":{…}}` make a write on the TypeScript device and answer `{"wrote": id}`;
 * `{"forbid": body}` has a rule of the server refuse that body from then on; `{"quit":true}`
 * stops everything. It prints `{"folded":[…]}` for every remote fold of the TypeScript device,
 * `{"answered":{seq, verdict, tag}}` for every answer the server gives one of its writes, and
 * `{"row":[key, body]}` when asked `{"read": key}`.
 *
 * The server's rule stands in for a schema's: a change carrying a forbidden body is refused for
 * good, and an edit of a row the server does not hold is refused as a rule that reads the row
 * would refuse it. Both devices believe the server's key as their key holder.
 */
import type { FoldBatch, ValidationError, Validator } from "@syncmesh/engine";
import type {
  CellValue,
  ColumnName,
  EventId,
  PartitionKey,
  PeerId,
  Procedure,
  RowKey,
  TableName,
} from "@syncmesh/kernel";
import type { SocketData } from "@syncmesh/relay";
import type { TransportContext } from "@syncmesh/transport";

import { PolicyDenied, createEngine, createMemoryEventStore, openEngine } from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import {
  asksUpgrade,
  bunWebSocket,
  createRelayHost,
  describeRoom,
  hostDial,
  relayTransport,
  upgradeRoom,
  webSocketDial,
} from "@syncmesh/relay";
import { Result } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openServerRooms, openStores, readLogEpoch } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createAnswerCarrier } from "@syncmesh/transport";
import { bytesToHex, createGrantRegistry, createIdentity, issueGrant } from "@syncmesh/wire";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- an interop script's fixed names */
const NOTES = "notes" as TableName;
const BODY = "body" as ColumnName;
const CREATE = "notes.create" as Procedure;
const ACME = "org:acme" as PartitionKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

type FoldedRow = readonly [TableName, RowKey, Readonly<Record<string, CellValue>> | null];

/** Every line this process prints on stdout. */
type Said =
  | {
      readonly ready: true;
      readonly url: string;
      readonly peerId: PeerId;
      readonly server: PeerId;
      readonly tsPeer: PeerId;
      readonly grant: string;
      readonly late: string;
    }
  | { readonly folded: readonly FoldedRow[] }
  | { readonly wrote: EventId }
  | { readonly answered: { readonly seq: number; readonly verdict: string; readonly tag?: string } }
  | { readonly row: readonly [string, CellValue | null] }
  | { readonly error: string };

const stdout = Bun.stdout.writer();
const print = (line: Said): void => {
  void stdout.write(`${JSON.stringify(line)}\n`);
  void stdout.flush();
};

const now = () => Temporal.Now.instant();
const HOLDER = createIdentity(seed(90)).unwrap();
const DEVICE = createIdentity(seed(7)).unwrap();
/** The Rust fixtures' seeds: the device under test, and one that joins late with nothing. */
const RUST = createIdentity(new Uint8Array(32).fill(42)).unwrap();
const LATE = createIdentity(new Uint8Array(32).fill(43)).unwrap();

const grant = (device: PeerId) =>
  issueGrant(HOLDER, {
    device,
    account: `acct_${device.slice(0, 6)}`,
    partitions: [ACME],
    now: now(),
    validFor: Temporal.Duration.from({ minutes: 10 }),
  });

// --- the server: an engine that judges, over one-copy stores, and its rooms -----------------
const stores = (await openStores(bunSqliteDriver(":memory:"), { oneCopy: true })).unwrap();
const forbidden = new Set<string>();
const denied = (key: string, op: string, message: string) =>
  Result.err<void, ValidationError>(new PolicyDenied({ table: "notes", key, op, message }));
const validate: Validator = {
  validate: (event, before) => {
    for (const change of event.changes) {
      if (change.kind === "unknown" || change.kind === "doc") continue;
      if (change.kind !== "insert" && before.row(change.table, change.key) === undefined)
        return denied(change.key, change.kind, "the rule reads a row this server does not hold");
      const cells =
        change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : undefined;
      for (const value of cells?.values() ?? [])
        if ([...forbidden].some((body) => value === body))
          return denied(change.key, change.kind, "a rule of the schema refuses this body");
    }
    return Result.ok(undefined);
  },
};
const serverEngine = (
  await openEngine({
    peerId: HOLDER.peerId,
    clock: createHlcClock({ now }),
    store: stores.events,
    stateStore: stores.state,
    atomic: stores.atomic,
    rows: "on-demand",
    parks: "caller",
    keyHolder: HOLDER.peerId,
    validate,
  })
).unwrap();
const rooms = (
  await openServerRooms({
    driver: stores.driver,
    events: stores.events,
    engine: serverEngine,
    holder: HOLDER,
    now,
  })
).unwrap();
const epoch = (await readLogEpoch(stores.driver)).unwrap();
const host = createRelayHost({
  openRoomStore: () => {
    const store = rooms.open(ACME);
    return Promise.resolve({ store, epoch, durable: true, release: store.release });
  },
  posture: { trust: { issuers: [HOLDER.peerId] } },
  keepaliveMs: 1000,
  pageSize: 2,
});
const server = Bun.serve<SocketData>({
  port: 0,
  fetch: (request, self) =>
    asksUpgrade(request)
      ? upgradeRoom(host, request, (r, o) => self.upgrade(r, o))
      : describeRoom(host, request),
  websocket: bunWebSocket(host),
});
const serverGrants = createGrantRegistry({ issuer: HOLDER.peerId, now });
serverGrants.register(grant(HOLDER.peerId)).unwrap();
const seat = relayTransport({
  dial: hostDial(host, "acme"),
  name: "custody:acme",
  holds: { cursors: () => rooms.runs(ACME) },
});
await seat.start({ engine: serverEngine, identity: HOLDER, grants: serverGrants, now });
await seat.whenReady();

// --- the TypeScript device ------------------------------------------------------------------
const engine = createEngine({
  peerId: DEVICE.peerId,
  clock: createHlcClock({ now }),
  store: createMemoryEventStore(),
  keyHolder: HOLDER.peerId,
});
const grants = createGrantRegistry({ issuer: HOLDER.peerId, now });
grants.register(grant(DEVICE.peerId)).unwrap();
const answers = createAnswerCarrier({
  self: DEVICE.peerId,
  keyHolder: HOLDER.peerId,
  onAnswer: (answer) =>
    print({
      answered: {
        seq: answer.seq,
        verdict: answer.verdict,
        ...(answer.tag !== undefined && { tag: answer.tag }),
      },
    }),
});
const url = `ws://localhost:${String(server.port)}`;
const transport = relayTransport({
  dial: webSocketDial(`${url}/acme`),
  relayKey: host.peerId,
  reconnectMs: 50,
});
const context: TransportContext = { engine, identity: DEVICE, grants, now, answers };
engine.onFoldBatch((batch: FoldBatch) => {
  if (batch.source === "local") return;
  const rows: FoldedRow[] = [];
  for (const [table, keys] of batch.writeKeys)
    for (const key of keys) {
      const row = engine.row(table, key);
      rows.push([table, key, row === undefined ? null : Object.fromEntries(row)]);
    }
  print({ folded: rows });
});
await transport.start(context);
await transport.whenReady();
print({
  ready: true,
  url,
  peerId: host.peerId,
  server: HOLDER.peerId,
  tsPeer: DEVICE.peerId,
  grant: bytesToHex(grant(RUST.peerId)),
  late: bytesToHex(grant(LATE.peerId)),
});

interface Command {
  readonly write?: { readonly key: string; readonly body: string };
  readonly edit?: { readonly key: string; readonly body: string };
  readonly forbid?: string;
  readonly read?: string;
  readonly quit?: boolean;
}

/** One write of the TypeScript device, answered with the id of the event it became. */
const written = async (kind: "insert" | "update", key: string, body: string): Promise<void> => {
  const cells = new Map([[BODY, body]]);
  const made = await engine.mutate(
    CREATE,
    // SAFETY: a row key is any string the writer names, and this one is the Rust test's
    (tx) =>
      kind === "insert"
        ? tx.insert(NOTES, key as RowKey, cells)
        : tx.update(NOTES, key as RowKey, cells),
    { partition: ACME },
  );
  made.match({
    ok: (event) => print({ wrote: event.id }),
    err: (failure) => print({ error: failure.message }),
  });
};

for await (const line of console) {
  if (line.trim() === "") continue;
  const parsed = Result.try(
    // SAFETY: stdin is written only by crates/syncmesh-client/tests/one_copy_interop.rs, which
    // sends the `Command` shapes and nothing else
    () => JSON.parse(line) as Command,
  );
  if (parsed.isErr()) {
    print({ error: `not json: ${line}` });
    continue;
  }
  const command = parsed.value;
  if (command.forbid !== undefined) forbidden.add(command.forbid);
  if (command.write !== undefined) await written("insert", command.write.key, command.write.body);
  if (command.edit !== undefined) await written("update", command.edit.key, command.edit.body);
  if (command.read !== undefined)
    // SAFETY: a row key is any string, and this one is the Rust test's
    print({ row: [command.read, engine.row(NOTES, command.read as RowKey)?.get(BODY) ?? null] });
  if (command.quit === true) {
    await transport.stop();
    await seat.stop();
    await host.close();
    await server.stop(true);
    rooms.close();
    process.exit(0);
  }
}
