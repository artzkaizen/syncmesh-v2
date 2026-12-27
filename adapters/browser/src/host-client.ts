import type { Mesh } from "@syncmesh/client";
import type { Router } from "@syncmesh/procedures";
import type {
  ActiveMode,
  ClientOptions,
  DeviceClient,
  GroupAccess,
} from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { SqliteDriver } from "@syncmesh/storage";
import type { SeedVault } from "@syncmesh/wire";

import { sqlite } from "@syncmesh/procedures";
import { openClientOnce } from "@syncmesh/procedures/device";
import { syncedTables } from "@syncmesh/schema";
import { laterDriver, schemaName } from "@syncmesh/storage";
import { Temporal, durationMs } from "@syncmesh/temporal";

import type { MeshHost } from "./host.js";
import type { MemberPush } from "./member-protocol.js";
import type { ClientMessage, HostMessage, WirePort } from "./protocol.js";
import type { LoadInspector, WorkerSeat } from "./worker-seat.js";

import { createAdapterLookup } from "./adapter-lookup.js";
import { clientScope, copyOwner } from "./client-scope.js";
import { answerGroup } from "./host-group.js";
import { serveMesh } from "./host.js";
import { laterInspector } from "./inspect.js";
import { opfsFileStore } from "./opfs-files.js";
import { createTabPhases } from "./phases.js";

/** Opens the database of one copy, or says why the browser will not. */
type OpenDatabase = (
  copy: ReturnType<typeof clientScope> & { readonly schema: string },
) => Promise<ResultType<SqliteDriver, Error>>;

/** What the worker a copy is held in has to hold it with. */
export interface WorkerPlace {
  readonly openDatabase: OpenDatabase;
  /** What seals the device's key; the browser's own key store when absent. */
  readonly vault?: SeedVault;
}

/** SQLite in the origin's private files, which one context of the origin may hold. */
const originDatabase: OpenDatabase = async ({ name, directory, schema }) => {
  const { wasmSqliteDriver } = await import("@syncmesh/sqlite-wasm");
  return wasmSqliteDriver({
    name,
    directory,
    schema,
    // by name: a copy kept in memory would be lost at the next reload, with what was written to it
    storage: "opfs-sahpool",
    whenHeld: "wait",
  });
};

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
  seat: Pick<WorkerSeat, "asked" | "host" | "inspector">,
  options: ClientOptions<R, C, PC> & { readonly active?: M },
  place: WorkerPlace = { openDatabase: originDatabase },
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
      place,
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

/**
 * Answers what a tab asks of the device's group before its copy is open, and says whether it was
 * that: a device in no group has no key to open its copy under until one of these calls gives it
 * one.
 */
const answersEarly = (access: GroupAccess, port: WirePort, event: MessageEvent): boolean => {
  // SAFETY: the only sender is `openWire`, whose every post is a `ClientMessage`
  const message = event.data as ClientMessage;
  // what the group reads like is worth asking once the copy is open, which is when there is one
  if (message.kind !== "group" || message.verb === "reading") return false;
  const { id } = message;
  void answerGroup(access, message).then(
    (value) => port.postMessage({ id, ok: true, value } satisfies HostMessage),
    (cause: unknown) => {
      const why = cause instanceof Error ? cause.message : String(cause);
      const error = { _tag: "MeshCallFailed", path: "group", message: why };
      port.postMessage({ id, ok: false, error } satisfies HostMessage);
    },
  );
  return true;
};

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
    readonly place: WorkerPlace;
    readonly owner: string | undefined;
    readonly inspector: LoadInspector | undefined;
  },
): Serving<R, PC, M> {
  const { owner, inspector, place } = where;
  // the folded half is named after the schema: a deploy that changes it refolds from the log
  const database = place.openDatabase({
    ...where,
    schema: schemaName(syncedTables(options.schema)),
  });
  const phases = createTabPhases();
  const client = openClientOnce<R, C, PC, M>(
    { ...options, storage: sqlite({ driver: laterDriver(database) }) },
    {
      knocks: [phases.knock],
      copy: { owner: owner ?? null },
      ...(place.vault !== undefined && { vault: place.vault }),
      // beside the database's own directory, which no other file may be in
      fileStore: opfsFileStore(`${where.directory}-files`),
    },
  );

  /** The tabs that asked before the copy was open, each with what it said meanwhile. */
  const waiting = new Map<WirePort, MessageEvent[]>();
  let host: MeshHost | undefined;
  let refusal: string | undefined;
  /** Why the copy is not open yet, in the device's own sentence: a tab draws it as its own. */
  const opening = (): string => client.status.get().message;
  const pulse = setInterval(() => {
    for (const port of waiting.keys()) push(port, "opening", opening());
  }, durationMs(PULSE));
  const refuse = (why: string): void => {
    if (refusal !== undefined) return;
    refusal = why;
    clearInterval(pulse);
    for (const port of waiting.keys()) push(port, "blocked", why);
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
          group: client.access,
          duties: client["~mesh"].duties,
          adapterAt: createAdapterLookup(options.schema, options.documents?.adapters),
        },
      });
      for (const [port, said] of waiting) {
        host.accept(port);
        // answered in the order it was said, as if the copy had been open
        for (const event of said) port.onmessage?.(event);
      }
      waiting.clear();
    },
    (cause: unknown) => refuse(cause instanceof Error ? cause.message : String(cause)),
  );

  return {
    client,
    accept: (port) => {
      if (host !== undefined) return void host.accept(port);
      if (refusal !== undefined) return push(port, "blocked", refusal);
      const said: MessageEvent[] = [];
      waiting.set(port, said);
      port.onmessage = (event) => {
        if (!answersEarly(client.access, port, event)) said.push(event);
      };
      push(port, "opening", opening());
    },
    closeDatabase: async () => {
      const driver = await database;
      if (driver.isOk()) await driver.value.close?.();
    },
  };
}
