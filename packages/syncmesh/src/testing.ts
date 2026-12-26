/**
 * A server and its devices in one process, in memory, for an app's own tests: no sockets, no
 * keys to make, no sign-in to stand up. Runs on Bun.
 *
 * @module
 */
import type { AuthUser, Router } from "@syncmesh/procedures";
import type { DeviceClient } from "@syncmesh/procedures/device";
import type {
  ColumnsMap,
  Membership,
  PresenceMap,
  StandardSchemaV1,
  UserFields,
} from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";

import { createLogger } from "@syncmesh/engine";
import { createServer, sqlite } from "@syncmesh/procedures";
import {
  createWatches,
  operatedServer,
  operator,
  serverApi,
  serverApiAs,
  serverOperations,
  serverStatus,
  sqlWriteGuard,
} from "@syncmesh/procedures/internal";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { bytesToHex, randomBytes } from "@syncmesh/wire";

import type {
  TestMember,
  TestRestart,
  TestServer,
  TestServerOptions,
  TestWiring,
} from "./test-device.js";

import { openTestDevice } from "./test-device.js";

export type { TestMember, TestServer, TestServerOptions } from "./test-device.js";

/** How long `settled()` waits for every device and the server to agree before it says they did not. */
const SETTLE_WITHIN = Temporal.Duration.from({ seconds: 10 });
/** The turn a frame between a room and a device takes. */
const AT_ONCE = Temporal.Duration.from({ milliseconds: 0 });
const SETTLE_EVERY = Temporal.Duration.from({ milliseconds: 5 });

const pause = (wait: Temporal.Duration): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, durationMs(wait)));

const belongs = (member: TestMember): readonly Membership[] => [
  ...(member.membership === undefined ? [] : [member.membership]),
  ...(member.memberships ?? []),
];

/**
 * A server in memory. Its devices are made with {@link createTestDevice}; each is whoever the
 * test says it is.
 *
 * @example
 * const server = await createTestServer({ schema, procedures });
 * const phone = await createTestDevice(server, {
 *   user: { id: "ada", name: "Ada" },
 *   membership: organization.membership("acme", "member"),
 * });
 * await phone.api.notes.add({ organizationId: "acme", id: "n1", body: "hello" });
 * await server.settled();
 */
export async function createTestServer<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  S extends StandardSchemaV1 | undefined = undefined,
>(
  options: TestServerOptions<R, C, PC, UserFields<S>> & {
    readonly schema: { readonly user?: S };
  },
  wiring: TestWiring = {},
): Promise<TestServer<R, C, PC, UserFields<S>>> {
  const members = new Map<string, TestMember<UserFields<S>>>();
  const devices = new Set<DeviceClient<R, PC>>();
  const token = (request: Request): string =>
    (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  // loaded here, so the entry itself imports on a runtime that has no `bun:sqlite`
  const { bunSqliteDriver } = await import("@syncmesh/sqlite-bun");
  const memory = () => bunSqliteDriver(":memory:");
  // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
  const procedures = options.procedures ?? ({} as R);
  const watches = createWatches();
  const heard = { recheck: (_userId: string): Promise<void> => Promise.resolve() };
  /** One start of the server over a database: a restart is another over the same one. */
  const start = async (database: SqlDriver, secret: NonNullable<TestWiring["secret"]>) => {
    // one object for everything over it, since turns on a connection are taken per driver
    const driver = { ...database, close: () => Promise.resolve() };
    const server = await createServer({
      ...options,
      files: { fileStore: wiring.fileStore },
      // as a server an app runs: its database is its only store, here one in memory
      storage: sqlite({
        driver,
        oneCopy: true,
        strict: sqlWriteGuard(options.schema),
      }),
      secret,
      auth: {
        user: (request) => members.get(token(request))?.user,
        memberships: (user) =>
          [...members.values()].filter((member) => member.user.id === user.id).flatMap(belongs),
        // what an auth adapter is handed, kept for a test that ends a session as an adapter would
        "~auth": {
          listen: (_access, facts) => {
            heard.recheck = facts.recheck;
            return () => undefined;
          },
        },
      },
    });
    const log = createLogger(options.log);
    const operated = operatedServer(server, {
      schema: options.schema,
      driver,
      log,
      now: options.now ?? (() => Temporal.Now.instant()),
    });
    await operated.open();
    const { recovery } = server["~lent"];
    const letGo = await watches.attach({
      mesh: server.$mesh,
      driver,
      log,
      files: server.files,
      recovery,
    });
    const stop = server.close;
    return Object.assign(
      server,
      {
        close: async (): Promise<void> => {
          letGo();
          operated.close();
          await stop();
        },
        api: serverApi(server.$mesh, procedures, server),
        status: serverStatus(server.$mesh, recovery),
      },
      serverOperations<C, UserFields<S>>(options.schema, operator(operated.server)),
    );
  };
  let running = {
    driver: wiring.driver ?? memory(),
    secret: wiring.secret ?? bytesToHex(randomBytes(32)),
  };
  let server = await start(running.driver, running.secret);
  /** The server and its rooms have sent what they had, and each device has taken that in. */
  const settled = async (): Promise<void> => {
    const deadline = Date.now() + durationMs(SETTLE_WITHIN);
    let quiet = false;
    for (;;) {
      await server.$flush();
      await server.custody?.flush();
      await pause(AT_ONCE);
      const waiting = await Promise.all(
        [...devices].map(async (device) => {
          await (await device["~mesh"].opened).flush();
          return (await device.writes.unsent()).unwrapOr([]).length;
        }),
      );
      // once more after the last write was taken: the others are still to be handed it
      const taken = waiting.every((unsent) => unsent === 0);
      if (taken && quiet) return;
      quiet = taken;
      if (Date.now() > deadline)
        throw new Error(
          "the test server and its devices did not settle: some writes were never taken",
        );
      await pause(SETTLE_EVERY);
    }
  };
  const recheck = (userId: string): Promise<void> => heard.recheck(userId);
  const own = {
    watch: watches.watch,
    as: (user: AuthUser) => serverApiAs(server.$mesh, procedures, server, user),
    settled,
    "~testing": {
      members,
      devices,
      options,
      memory,
      recheck,
      restart: async ({ before, ...next }: TestRestart = {}): Promise<void> => {
        await server.close();
        running = { ...running, ...next };
        const secret = await before?.(running.driver);
        if (secret !== undefined) running = { ...running, secret };
        server = await start(running.driver, running.secret);
        // the devices and the test go on holding the one object they were given
        Object.assign(handle, server);
      },
    },
  };
  const handle = Object.assign({ ...server }, own);
  return handle;
}

/**
 * One device of a test server, signed in as `member.user` and enrolled by their memberships. It
 * resolves once the device holds its access and is connected.
 */
export async function createTestDevice<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  F,
>(server: TestServer<R, C, PC, F>, member: TestMember<F>): Promise<DeviceClient<R, PC>> {
  const client = openTestDevice(server, member);
  const mesh = await client["~mesh"].opened;
  await client.auth.refresh();
  await mesh.settled();
  return client;
}
