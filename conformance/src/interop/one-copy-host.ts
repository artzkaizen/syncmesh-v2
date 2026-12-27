import type { Engine, Validator } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { SocketData } from "@syncmesh/relay";
import type { GrantRegistry, Identity } from "@syncmesh/wire";

import { openEngine } from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import {
  asksUpgrade,
  bunWebSocket,
  createRelayHost,
  describeRoom,
  hostDial,
  relayTransport,
  upgradeRoom,
} from "@syncmesh/relay";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openServerRooms, openStores, readLogEpoch } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createGrantRegistry } from "@syncmesh/wire";

const now = () => Temporal.Now.instant();

/**
 * A server that keeps one copy, for the interop scripts (plan/api-redesign.md, 15.1): a real
 * engine over one-copy stores in memory, one room that is a slice of its log, and a relay host
 * on Bun's WebSocket server, with the server's own seat in the room.
 */
export async function serveOneCopy(options: {
  /** The key holder: the server's own key, and the issuer of every grant. */
  readonly identity: Identity;
  readonly partition: PartitionKey;
  /** The room's name in the URL. */
  readonly room: string;
  /** The grants the server holds as it starts, its own among them. */
  readonly grants: readonly Uint8Array[];
  readonly validate: (grants: GrantRegistry) => Validator;
}) {
  const { identity, partition, room } = options;
  const grants = createGrantRegistry({ issuer: identity.peerId, now });
  for (const wire of options.grants) grants.register(wire).unwrap();
  const stores = (await openStores(bunSqliteDriver(":memory:"), { oneCopy: true })).unwrap();
  const engine: Engine = (
    await openEngine({
      peerId: identity.peerId,
      clock: createHlcClock({ now }),
      store: stores.events,
      stateStore: stores.state,
      atomic: stores.atomic,
      rows: "on-demand",
      parks: "caller",
      keyHolder: identity.peerId,
      validate: options.validate(grants),
    })
  ).unwrap();
  const rooms = (
    await openServerRooms({
      driver: stores.driver,
      events: stores.events,
      engine,
      holder: identity,
      now,
    })
  ).unwrap();
  const epoch = (await readLogEpoch(stores.driver)).unwrap();
  const host = createRelayHost({
    openRoomStore: () => {
      const store = rooms.open(partition);
      return Promise.resolve({ store, epoch, durable: true, release: store.release });
    },
    posture: { trust: { issuers: [identity.peerId] } },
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
  const seat = relayTransport({
    dial: hostDial(host, room),
    name: `custody:${room}`,
    holds: { cursors: () => rooms.runs(partition) },
  });
  await seat.start({ engine, identity, grants, now });
  await seat.whenReady();
  return {
    engine,
    rooms,
    host,
    url: `ws://localhost:${String(server.port)}`,
    close: async (): Promise<void> => {
      await seat.stop();
      await host.close();
      await server.stop(true);
      rooms.close();
    },
  };
}
