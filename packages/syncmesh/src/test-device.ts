import type { AuthUser, Router, Server, ServerOptions, Signer } from "@syncmesh/procedures";
import type {
  Carrier,
  DeviceApi,
  DeviceClient,
  InterimWiring,
  Watched,
} from "@syncmesh/procedures/device";
import type {
  OutsideStore,
  ServerOperations,
  ServerStatus,
  Watch,
} from "@syncmesh/procedures/internal";
import type { ColumnsMap, Membership, PresenceMap } from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";

import { createPlaintextVault } from "@syncmesh/client";
import { serverLink, sqlite } from "@syncmesh/procedures";
import { openClient, perUserClient } from "@syncmesh/procedures/device";
import { Result } from "@syncmesh/result";

/** Who a test device is: a user, and what they belong to. */
export interface TestMember<F = unknown> {
  /** Their id, and the fields the schema says are known about a user. */
  readonly user: { readonly id: string } & F;
  readonly membership?: Membership;
  readonly memberships?: readonly Membership[];
}

/** What a test server is made from: the app's schema and procedures, and nothing about storage or keys. */
export type TestServerOptions<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  F,
> = Pick<
  ServerOptions<R, C, PC, F>,
  "schema" | "procedures" | "handlers" | "access" | "now" | "log" | "documents"
>;

/** What a test of the library itself starts a server with: a database, and a secret. */
export interface TestWiring {
  readonly driver?: SqlDriver;
  readonly secret?: string | Signer;
  readonly fileStore?: OutsideStore;
}

/** What changes about a test server between two starts of it. */
export interface TestRestart extends TestWiring {
  /** Runs on its database while it is stopped; answers the secret it starts with next, where that is another. */
  readonly before?: (driver: SqlDriver) => Promise<string | undefined>;
}

/** A server in memory, and what its devices are made from. */
export type TestServer<
  R extends Router,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  F = unknown,
> = Omit<Server<R, PC>, "api"> &
  ServerOperations<C, F> & {
    /** What the server is doing, what is stuck, and what a restore left to settle. */
    readonly status: Watched<ServerStatus>;
    /** The procedures, run as the server itself. */
    readonly api: DeviceApi<R, "explicit">;
    /** Runs a function for each row change the server takes in. */
    readonly watch: Watch;
    /** The procedures, run as that user, whose memberships are the ones a test device gave. */
    readonly as: (user: AuthUser<F>) => DeviceApi<R, "explicit">;
    /** Resolves once no device holds a write the others have not taken, and nothing is in flight. */
    readonly settled: () => Promise<void>;
    /** Adapter surface. Not for application code. */
    readonly "~testing": {
      readonly members: Map<string, TestMember<F>>;
      readonly devices: Set<DeviceClient<R, PC>>;
      readonly options: TestServerOptions<R, C, PC, F>;
      /** A fresh database in memory, for the server's own copy and for each device's. */
      readonly memory: () => SqlDriver;
      /** Says a user's sessions changed, as an auth adapter that heard it would. */
      readonly recheck: (userId: string) => Promise<void>;
      /** Stops the server and starts it again over its database, or over another. */
      readonly restart: (next?: TestRestart) => Promise<void>;
    };
  };

const SYNC = "http://localhost/sync";

/**
 * A device of a test server, not yet waited for: its question goes to the server's own handler
 * and its connection to the server's own rooms, with nothing on a socket.
 *
 * @param wiring What a test of the library itself hands in place of the timer and the clock.
 */
export function openTestDevice<R extends Router, C extends ColumnsMap, PC extends PresenceMap, F>(
  server: TestServer<R, C, PC, F>,
  member: TestMember<F> | undefined,
  wiring: Pick<InterimWiring<R, C, PC>, "schedule"> & {
    /** Whether the server can be reached; a test says no to take the device offline. */
    readonly reachable?: () => boolean;
    /**
     * Whether a connection to the server opens. A test says no for a server that answers over
     * HTTP and whose sync connection never does: an upgrade stripped on the way, rooms that are down.
     */
    readonly connects?: () => boolean;
  } = {},
): DeviceClient<R, PC> {
  const { members, devices, options, memory } = server["~testing"];
  const token = crypto.randomUUID();
  if (member !== undefined) members.set(token, member);
  // read at each connection: a server that was started again has other rooms
  const rooms = () => {
    if (server.custody === undefined) throw new Error("the test server has no rooms to connect to");
    return server.custody;
  };
  const reachable = wiring.reachable ?? (() => true);
  const connects = wiring.connects ?? (() => true);
  const given = { schema: options.schema, url: SYNC };
  if (options.procedures !== undefined) Object.assign(given, { procedures: options.procedures });
  if (options.now !== undefined) Object.assign(given, { clock: options.now });
  if (options.log !== undefined) Object.assign(given, { log: options.log });
  if (options.documents !== undefined) Object.assign(given, { documents: options.documents });
  const interim = {
    vault: createPlaintextVault(),
    // a `.server()` call goes to the server's own handler, in this process, as this device's user
    link: serverLink(SYNC, {
      headers: () => ({ authorization: `Bearer ${token}` }),
      fetch: (url, init) =>
        reachable()
          ? server.handler(new Request(url, init))
          : Promise.reject(new TypeError("the test took this device offline")),
    }),
  };
  if (wiring.schedule !== undefined) Object.assign(interim, { schedule: wiring.schedule });
  const wired = {
    ...interim,
    carrier: {
      send: (under, init) => {
        if (!reachable()) return Promise.reject(new TypeError("the test took this device offline"));
        const asked = new Request(`${SYNC}${under}`, init);
        asked.headers.set("authorization", `Bearer ${token}`);
        return server.handler(asked);
      },
      ask: (question) =>
        Result.tryPromise({
          try: async () => {
            if (!reachable()) throw new Error("the test took this device offline");
            const answered = await server.handler(
              new Request(`${SYNC}/access`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify(question),
              }),
            );
            // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- the server's answer, read field by field by the device
            const body: unknown = await answered.json();
            return { status: answered.status, body };
          },
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      connect: async (partition) => {
        const relay = await import("@syncmesh/relay");
        return relay.relayTransport({
          dial: async () => {
            if (!reachable()) throw new Error("the test took this device offline");
            if (!connects()) throw new Error("the test opens no connection to this server");
            // what the real door does for a socket it lets in: the node takes the partition up first
            await server["~serve"](partition);
            return relay.hostDial(rooms(), partition)();
          },
          name: `server:${partition}`,
          partition,
          reconnectMs: 20,
        });
      },
    } satisfies Carrier,
  };
  // one copy per person, as a device keeps them: each in its own database, which outlives the
  // client over it, so somebody who signs in again finds what they left
  const copies = new Map<string, SqlDriver>();
  const copy = (user: string | undefined): SqlDriver => {
    const held = copies.get(user ?? "") ?? memory();
    copies.set(user ?? "", held);
    return { ...held, close: () => Promise.resolve() };
  };
  let last = member?.user.id;
  const client = perUserClient<R, PC, "ambient", DeviceClient<R, PC>>({
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    open: (user, known) => {
      const opened = openClient<R, C, PC>(
        { ...given, storage: sqlite({ driver: copy(user) }) },
        { ...wired, copy: { ...known, owner: user ?? null } },
      );
      const { access, acting } = opened["~mesh"];
      return { client: opened, access, ready: acting };
    },
    last: { read: () => last, write: (user) => void (last = user) },
  });
  devices.add(client);
  return client;
}
