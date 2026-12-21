import type { Router } from "@syncmesh/procedures";
import type { ActiveMode, ClientOptions, DeviceClient } from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { SqliteDriver } from "@syncmesh/storage";

import { sqlite } from "@syncmesh/procedures";
import { openClient } from "@syncmesh/procedures/device";
import { syncedTables } from "@syncmesh/schema";
import { schemaName } from "@syncmesh/storage";
import { Temporal, durationMs } from "@syncmesh/temporal";

import type { MeshHost } from "./host.js";
import type { MemberPush } from "./member-protocol.js";
import type { WirePort } from "./protocol.js";
import type { WorkerSeat } from "./worker-seat.js";

import { createAdapterLookup } from "./adapter-lookup.js";
import { clientScope, copyOwner } from "./client-scope.js";
import { serveMesh } from "./host.js";
import { createTabPhases } from "./phases.js";

/** How often a tab waiting for the copy to open is told its host is still there. */
const PULSE = Temporal.Duration.from({ seconds: 2 });

/**
 * A driver that exists now for a database that opens later, so the client over it is made at
 * once. Every statement waits for the database; one that never opens fails each with why.
 */
const laterDriver = (opening: Promise<ResultType<SqliteDriver, Error>>): SqliteDriver => {
  const opened = async (): Promise<SqliteDriver> => {
    const driver = await opening;
    if (driver.isErr()) throw driver.error;
    return driver.value;
  };
  return {
    run: async (sql, params) => (await opened()).run(sql, params),
    all: async (sql, params) => (await opened()).all(sql, params),
    transaction: async (fn) => {
      const driver = await opened();
      return driver.transaction === undefined ? fn() : driver.transaction(fn);
    },
    close: async () => {
      const driver = await opening;
      if (driver.isOk()) await driver.value.close?.();
    },
  };
};

const push = (port: WirePort, member: "opening" | "blocked", payload: string | null): void =>
  port.postMessage({ kind: "member", member, key: "", payload } satisfies MemberPush);

/**
 * `createClient` in the worker that holds an origin's copy: the device itself. It opens SQLite in
 * the origin's private files, and a client over it that asks the server who is signed in, enrols,
 * connects and renews; every tab of the origin is then served from it over a port.
 *
 * A database that cannot open there is said to every tab that asks, as the sentence the browser
 * gave: no tab waits on a copy that will never open.
 */
export function hostClient<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  M extends ActiveMode = "ambient",
>(
  seat: WorkerSeat,
  options: ClientOptions<R, C, PC> & { readonly active?: M },
): DeviceClient<R, PC, M> {
  // one copy per person: the page says whose this worker holds by the copy it asks it for
  const asked = seat.asked();
  const owner = asked === undefined ? undefined : copyOwner(options.name, asked);
  const where = clientScope(options.name, owner);
  const database = import("@syncmesh/sqlite-wasm").then(
    async ({ wasmSqliteDriver }): Promise<ResultType<SqliteDriver, Error>> =>
      wasmSqliteDriver({
        name: where.name,
        directory: where.directory,
        // the folded half is named after the schema: a deploy that changes it refolds from the log
        schema: schemaName(syncedTables(options.schema)),
        // by name: a copy kept in memory would be lost at the next reload, with what was written to it
        storage: "opfs-sahpool",
        whenHeld: "wait",
      }),
  );
  const phases = createTabPhases();
  const client = openClient<R, C, PC, M>(
    { ...options, storage: sqlite({ driver: laterDriver(database) }) },
    { knocks: [phases.knock], copy: { owner: owner ?? null } },
  );

  const waiting = new Set<WirePort>();
  let host: MeshHost | undefined;
  let refusal: string | undefined;
  /** Why the copy is not open yet, in the device's own sentence: a tab draws it as its own. */
  const opening = (): string => client.status.get().message;
  const pulse = setInterval(() => {
    for (const port of waiting) push(port, "opening", opening());
  }, durationMs(PULSE));
  const refuse = (why: string): void => {
    if (refusal !== undefined) return;
    refusal = why;
    clearInterval(pulse);
    for (const port of waiting) push(port, "blocked", why);
    waiting.clear();
  };
  void database.then((driver) => {
    if (driver.isErr()) refuse(driver.error.message);
  });
  const { opened, acting } = client["~mesh"];
  void Promise.all([opened, acting]).then(
    ([mesh]) => {
      if (refusal !== undefined) return;
      clearInterval(pulse);
      host = serveMesh(mesh, {
        phases,
        access: client["~mesh"].access,
        members: {
          mesh,
          adapterAt: createAdapterLookup(options.schema, options.documents?.adapters),
        },
      });
      for (const port of waiting) host.accept(port);
      waiting.clear();
    },
    (cause: unknown) => refuse(cause instanceof Error ? cause.message : String(cause)),
  );

  seat.host(where.directory, (port) => {
    if (host !== undefined) return void host.accept(port);
    if (refusal !== undefined) return push(port, "blocked", refusal);
    waiting.add(port);
    push(port, "opening", opening());
  });
  return client;
}
