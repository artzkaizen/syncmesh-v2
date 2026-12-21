import type { Router, Server, ServerOptions } from "@syncmesh/procedures";
import type { DeviceClient, InterimWiring } from "@syncmesh/procedures/device";
import type { ColumnsMap, Membership, PresenceMap } from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";

import { createPlaintextVault } from "@syncmesh/client";
import { sqlite } from "@syncmesh/procedures";
import { openClient } from "@syncmesh/procedures/device";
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
  "schema" | "procedures" | "handlers" | "access" | "now" | "log"
>;

/** A server in memory, and what its devices are made from. */
export type TestServer<
  R extends Router,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  F = unknown,
> = Server<R, PC> & {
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
  } = {},
): DeviceClient<R, PC> {
  const { members, devices, options, memory } = server["~testing"];
  const token = crypto.randomUUID();
  if (member !== undefined) members.set(token, member);
  const { custody } = server;
  if (custody === undefined) throw new Error("the test server has no rooms to connect to");
  const reachable = wiring.reachable ?? (() => true);
  const given = { schema: options.schema, url: SYNC };
  if (options.procedures !== undefined) Object.assign(given, { procedures: options.procedures });
  if (options.now !== undefined) Object.assign(given, { clock: options.now });
  if (options.log !== undefined) Object.assign(given, { log: options.log });
  const interim = { vault: createPlaintextVault() };
  if (wiring.schedule !== undefined) Object.assign(interim, { schedule: wiring.schedule });
  const client = openClient<R, C, PC>(
    { ...given, storage: sqlite({ driver: memory() }) },
    {
      ...interim,
      carrier: {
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
          const dial = relay.hostDial(custody, partition);
          return relay.relayTransport({
            dial: async () => {
              if (!reachable()) throw new Error("the test took this device offline");
              await server.hold?.(partition);
              return dial();
            },
            name: `server:${partition}`,
            reconnectMs: 20,
          });
        },
      },
    },
  );
  devices.add(client);
  return client;
}
