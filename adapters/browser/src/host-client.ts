import type { Mesh } from "@syncmesh/client";
import type { Router } from "@syncmesh/procedures";
import type { ActiveMode, ClientOptions, DeviceClient } from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { SqliteDriver } from "@syncmesh/storage";

import { sqlite } from "@syncmesh/procedures";
import { openClient } from "@syncmesh/procedures/device";
import { syncedTables } from "@syncmesh/schema";
import { laterDriver, schemaName } from "@syncmesh/storage";
import { Temporal, durationMs } from "@syncmesh/temporal";

import type { MeshHost } from "./host.js";
import type { MemberPush } from "./member-protocol.js";
import type { WirePort } from "./protocol.js";
import type { LoadInspector, WorkerSeat } from "./worker-seat.js";

import { createAdapterLookup } from "./adapter-lookup.js";
import { clientScope, copyOwner } from "./client-scope.js";
import { serveMesh } from "./host.js";
import { laterInspector } from "./inspect.js";
import { opfsFileStore } from "./opfs-files.js";
import { createTabPhases } from "./phases.js";

/** How often a tab waiting for the copy to open is told its host is still there. */
const PULSE = Temporal.Duration.from({ seconds: 2 });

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
  let now: Serving<R, PC, M> | undefined;
  /** The tabs that ask while the copy is closed between two openings. */
  const late: WirePort[] = [];
  seat.host(where.directory, (port) => now?.accept(port));
  /** Opens the copy and serves it, and does so again once this device believes other keys. */
  const open = (): DeviceClient<R, PC, M> => {
    const serving = serveCopy<R, C, PC, M>(options, {
      ...where,
      owner,
      inspector: seat.inspector,
    });
    now = serving;
    const { access } = serving.client["~mesh"];
    const off = access?.subscribe(() => {
      if (access.get().reopen !== true) return;
      off?.();
      // the tabs have heard it too, and ask for this copy again: they wait until it is open
      now = { ...serving, accept: (port) => void late.push(port) };
      void serving.client
        .close()
        .catch(() => undefined)
        .then(serving.closeDatabase)
        .then(() => {
          open();
          for (const port of late.splice(0)) now?.accept(port);
        });
    });
    return serving.client;
  };
  return open();
}

/** One opening of an origin's copy: the client over it, and what hands it a tab. */
interface Serving<R extends Router, PC extends PresenceMap, M extends ActiveMode> {
  readonly client: DeviceClient<R, PC, M>;
  readonly accept: (port: WirePort) => void;
  readonly closeDatabase: () => Promise<void>;
}

/** Opens one person's copy in this worker, and serves every tab that asks for it. */
function serveCopy<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  M extends ActiveMode,
>(
  options: ClientOptions<R, C, PC> & { readonly active?: M },
  where: ReturnType<typeof clientScope> & {
    readonly owner: string | undefined;
    readonly inspector: LoadInspector | undefined;
  },
): Serving<R, PC, M> {
  const { owner, inspector } = where;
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
    {
      knocks: [phases.knock],
      copy: { owner: owner ?? null },
      // beside the database's own directory, which no other file may be in
      fileStore: opfsFileStore(`${where.directory}-files`),
    },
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
        // SAFETY: an inspector reads topics by name and no other part of what the app declared
        inspector: inspector && laterInspector(mesh as Mesh, inspector),
        access: client["~mesh"].access,
        members: {
          mesh,
          files: client.files,
          adapterAt: createAdapterLookup(options.schema, options.documents?.adapters),
        },
      });
      for (const port of waiting) host.accept(port);
      waiting.clear();
    },
    (cause: unknown) => refuse(cause instanceof Error ? cause.message : String(cause)),
  );

  return {
    client,
    accept: (port) => {
      if (host !== undefined) return void host.accept(port);
      if (refusal !== undefined) return push(port, "blocked", refusal);
      waiting.add(port);
      push(port, "opening", opening());
    },
    closeDatabase: async () => {
      const driver = await database;
      if (driver.isOk()) await driver.value.close?.();
    },
  };
}
