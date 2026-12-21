import type { PeerId } from "@syncmesh/kernel";
import type { RelayRetention, RunningRelay, SocketData } from "@syncmesh/relay";
import type { SqlDriver } from "@syncmesh/storage";

import { postgres, sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { bunSqlDriver } from "@syncmesh/postgres";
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
import { panic } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { SQL } from "bun";
import { existsSync } from "node:fs";

import { WORKSPACE, chaosSchema } from "./schema.js";

/**
 * The run's other topology (plan/api-redesign.md, 15.1, trial T1): in place of a relay that keeps
 * a log file per room, a server whose engine judges every event and whose database is the only
 * copy. The room keeps its sockets and its fan-out, and its six store calls are answered from
 * that database: no file is written under `relay/`.
 *
 * Asked for with `CHAOS_ONE_COPY=sqlite` or `CHAOS_ONE_COPY=postgres` in the environment, so a
 * soak's every run inherits it. Postgres is the server at `SYNCMESH_PG_URL`, in a database made
 * for the run and dropped after it.
 */
export type OneCopyTopology = "sqlite" | "postgres";

/** The topology the environment asks for, or `undefined` for the relay the harness always ran. */
export const oneCopyTopology = (): OneCopyTopology | undefined => {
  const asked = Bun.env["CHAOS_ONE_COPY"];
  if (asked === undefined || asked === "") return undefined;
  if (asked === "sqlite" || asked === "postgres") return asked;
  return panic(`CHAOS_ONE_COPY is "sqlite" or "postgres", not "${asked}"`);
};

/**
 * The one-copy server's own key: the key holder every device of the run believes, so the blank
 * it signs for a write it refuses for good is taken, and the author's run passes it.
 */
const SERVER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 200 - i)).unwrap();

/** The device id of the run's one-copy server, for the devices that believe it. */
export const ONE_COPY_SERVER = SERVER.peerId;

export interface OneCopyServerOptions {
  readonly dir: string;
  readonly topology: OneCopyTopology;
  /** The key whose grants admit a device: what the server's engine judges every write by. */
  readonly issuer: PeerId;
  readonly keepaliveMs?: number;
  readonly retention?: RelayRetention;
  /**
   * A Postgres database that is already there, by URL: opened as it is and left when the server
   * stops, so a second start finds what the first committed. Absent, a database of the run's own
   * is made and dropped.
   */
  readonly database?: string;
  /** The port to listen on. Default: any free one. */
  readonly port?: number;
}

/** The server's database, and how to be rid of it after the run. */
const openDatabase = async (
  options: OneCopyServerOptions,
): Promise<{ readonly driver: SqlDriver; readonly drop: () => Promise<void> }> => {
  if (options.topology === "sqlite")
    return { driver: bunSqliteDriver(`${options.dir}/server.db`), drop: () => Promise.resolve() };
  if (options.database !== undefined) {
    const kept = new SQL(options.database);
    return { driver: bunSqlDriver(kept), drop: () => kept.close() };
  }
  const url = Bun.env["SYNCMESH_PG_URL"] ?? "";
  if (url === "") panic("CHAOS_ONE_COPY=postgres needs the server at SYNCMESH_PG_URL");
  const name = `chaos_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new SQL(url);
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const at = new URL(url);
  at.pathname = `/${name}`;
  const sql = new SQL(at.toString());
  return {
    driver: bunSqlDriver(sql),
    drop: async () => {
      await sql.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    },
  };
};

/**
 * Starts the server and the one room it serves, on a port of its own. What it answers with is
 * what `startRelay` answers with, so the world dials it as it dials a relay.
 */
export async function startOneCopyServer(options: OneCopyServerOptions): Promise<RunningRelay> {
  const { driver, drop } = await openDatabase(options);
  const identity = SERVER;
  const storage =
    driver.dialect === "postgres"
      ? // SAFETY: the dialect was just read off the driver
        postgres({ driver: driver as SqlDriver & { readonly dialect: "postgres" }, oneCopy: true })
      : sqlite({ driver, oneCopy: true });
  // a node that judges and stores and writes nothing of its own: it corrects nobody
  const mesh = (
    await createMesh({
      schema: chaosSchema(),
      identity,
      storage,
      // its own key is the key holder's: what its blanks and its answers are signed with
      trust: { issuer: options.issuer, authority: identity.peerId },
    })
  ).unwrap();
  const oneCopy = await openOneCopy({
    driver,
    engine: mesh.engine,
    log: mesh.engine.log,
    identity,
    grants: mesh.grants,
    now: () => Temporal.Now.instant(),
  });
  const host = createRelayHost({
    // whatever the room is called, its log is the workspace's slice of the server's
    openRoomStore: () => oneCopy.openRoomStore(WORKSPACE),
    ...(options.keepaliveMs !== undefined && { keepaliveMs: options.keepaliveMs }),
    ...(options.retention !== undefined && { retention: options.retention }),
  });
  const server = Bun.serve<SocketData>({
    port: options.port ?? 0,
    fetch: (request, self) =>
      asksUpgrade(request)
        ? upgradeRoom(host, request, (r, o) => self.upgrade(r, o))
        : describeRoom(host, request),
    websocket: bunWebSocket(host),
  });
  // the server's own seat in its room: grants, receipts and refusals cross it, and no event
  const seated = await mesh.transports.add(
    relayTransport({
      dial: hostDial(host, "chaos"),
      name: "custody:chaos",
      holds: { cursors: () => oneCopy.runs(WORKSPACE) },
    }),
  );
  if (seated.isErr()) panic(`the server could not sit in its own room: ${seated.error.message}`);
  const port = server.port ?? panic("Bun.serve did not bind a port");
  return {
    port,
    url: `ws://localhost:${String(port)}`,
    peerId: host.peerId,
    stop: async () => {
      await mesh.stop();
      await host.close();
      await server.stop(true);
      oneCopy.close();
      await driver.close?.();
      await drop();
      // the trial's own condition: the room kept no file of its own
      if (existsSync(`${options.dir}/relay`))
        panic(`a one-copy run wrote a room file under ${options.dir}/relay`);
    },
  };
}
