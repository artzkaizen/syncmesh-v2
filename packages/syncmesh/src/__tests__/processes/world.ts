import type { JsonValue } from "@syncmesh/kernel";
import type { Subprocess } from "bun";

import { createPlaintextVault } from "@syncmesh/client";
import { httpCarrier, openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { AUDITED, auditRuns } from "@syncmesh/storage/driver-tests";
import { SQL } from "bun";
import { join } from "node:path";
import { sqlite } from "syncmesh/advanced";

import { LAYOUT, procedures, schema } from "./app.js";

/**
 * A server of several real processes on a real Postgres database, and devices on real sockets.
 * Every write to a table of syncmesh's is audited by the database itself: a trigger refuses one
 * made by a transaction that did not check its run first, and counts it.
 */
export const PG = Bun.env.SYNCMESH_PG_URL ?? "";
/** What the tests' own connections call themselves, so that a drill can cut every other. */
export const WATCHER = "drill";
const SERVE = join(import.meta.dir, "serve.ts");

export const until = async (holds: () => boolean | Promise<boolean>, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await Promise.resolve(holds()).catch(() => false)) return true;
    await Bun.sleep(15);
  }
  return false;
};

export interface Entry {
  readonly event: string;
  readonly message?: string;
  readonly level?: string;
  readonly fields?: Readonly<Record<string, string | number>>;
}

/** A call the app's own code makes, as the server or as somebody (`serve.ts`). */
export interface OwnCall {
  readonly as?: string;
  readonly call: "add" | "remove" | "list" | "ranBy" | "can";
  readonly input: Readonly<Record<string, string>>;
}

/** What the app's own code said came of it. */
export type Said = Readonly<Record<string, JsonValue>>;

export interface Served {
  readonly port: number;
  readonly base: string;
  readonly running: Subprocess;
  /** Everything it has said, as it said it. */
  readonly log: readonly Entry[];
  readonly alive: () => boolean;
  /** Whether it runs sync, by its own word. */
  readonly owns: () => boolean;
  /** Asks the app's own code in this process to do something: `POST /own/<path>`, or `GET` with no body. */
  readonly own: (path: string, body?: OwnCall | Record<string, never>) => Promise<Said>;
}

let nextPort = 21_000 + Math.floor(Math.random() * 20_000);
export const freePort = (): number => nextPort++;

const databaseUrl = (name: string): string => {
  const at = new URL(PG);
  at.pathname = `/${name}`;
  return at.toString();
};

export const readLines = async (
  stream: ReadableStream<Uint8Array>,
  take: (line: string) => void,
) => {
  const text = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const lines = (rest + text.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) take(line);
  }
};

const OWNS = "this process runs sync";
const STOPS = "this process stops running sync";

/** One database with the app's tables, and the processes started on it. */
export async function createWorld() {
  const name = `several_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new SQL(PG, { max: 1 });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = databaseUrl(name);
  const sql = new SQL(url, { max: 3, connection: { application_name: WATCHER } });
  for (const statement of [...LAYOUT, ...auditRuns(["notes"])]) await sql.unsafe(statement);
  const processes: Served[] = [];
  const devices: Awaited<ReturnType<typeof openDevice>>[] = [];

  /** Starts a process and resolves once it says `ready`, or has ended without. */
  const start = async (given: { address?: string | null; env?: object; port?: number } = {}) => {
    const port = given.port ?? freePort();
    const base = `http://127.0.0.1:${String(port)}`;
    const log: Entry[] = [];
    const running = Bun.spawn(["bun", SERVE], {
      cwd: join(import.meta.dir, "../../.."),
      env: {
        ...Bun.env,
        DRILL_DATABASE: url,
        DRILL_PORT: String(port),
        ...(given.address !== null && { DRILL_ADDRESS: given.address ?? base }),
        ...given.env,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    void readLines(running.stdout, (line) => {
      if (!line.startsWith("{")) return;
      // SAFETY: the process prints one JSON entry per line
      log.push(JSON.parse(line) as Entry);
    });
    const served: Served = {
      port,
      base,
      running,
      log,
      alive: () => running.exitCode === null && running.signalCode === null,
      owns: () => {
        const turns = log.filter((entry) => entry.event === "server.owner");
        const last = turns.findLast(
          ({ message }) => message === OWNS || message?.startsWith(STOPS) === true,
        );
        return last?.message === OWNS && served.alive();
      },
      own: async (path, body) => {
        const init = { keepalive: false };
        // a kept connection to a process that was paused is closed as it wakes, with the call on it
        if (body !== undefined) Object.assign(init, { method: "POST", body: JSON.stringify(body) });
        const answered = await fetch(`${base}/own/${path}`, init);
        const text = await answered.text();
        if (!answered.ok) throw new Error(`${path} answered ${String(answered.status)}: ${text}`);
        // SAFETY: the drill's own routes answer with objects
        return JSON.parse(text) as Said;
      },
    };
    processes.push(served);
    await until(() => log.some((entry) => entry.event === "ready") || !served.alive(), 40_000);
    return served;
  };

  return {
    url,
    sql,
    admin,
    start,
    processes,
    owner: () => processes.find((each) => each.owns()),
    member: async (user: string, organizationId = "acme", role = "member") => {
      await sql`INSERT INTO members VALUES (${user}, ${organizationId}, ${role})
        ON CONFLICT (user_id, organization_id) DO UPDATE SET role = EXCLUDED.role`;
    },
    device: async (user: string, port: () => number) => {
      const opened = await openDevice(user, port);
      devices.push(opened);
      return opened;
    },
    /** Every event the server holds, by author and number. */
    events: async (): Promise<string[]> => {
      const rows: { peer: string; seq: string }[] =
        await sql`SELECT peer, seq FROM syncmesh.events WHERE local = 0`;
      return rows.map((row) => `${row.peer}:${String(row.seq)}`);
    },
    /** Every table of syncmesh's and the app's that holds a row. */
    written: async (): Promise<string[]> => {
      const tables: { name: string }[] = await sql`
        SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND n.nspname IN ('syncmesh', 'public')`;
      const held: string[] = [];
      for (const { name: table } of tables) {
        const rows = await sql.unsafe(`SELECT 1 FROM ${table} LIMIT 1`);
        if (rows.length > 0) held.push(table);
      }
      return held;
    },
    /** Writes the audit refused, and the tables it does not watch: `members` is the app's own. */
    audited: async () => {
      const [said] = await sql.unsafe(AUDITED);
      return { refused: Number(said?.refused), unwatched: String(said?.unwatched) };
    },
    close: async () => {
      for (const device of devices) await device.close().catch(() => undefined);
      for (const each of processes) {
        each.running.kill("SIGCONT");
        each.running.kill("SIGKILL");
        await each.running.exited;
      }
      await sql.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    },
  };
}
export type World = Awaited<ReturnType<typeof createWorld>>;

/**
 * A device of one person, connecting to whichever port `port` answers when it dials: what a load
 * balancer in front of the processes does.
 */
export async function openDevice(user: string, port: () => number) {
  const driver = bunSqliteDriver(":memory:");
  const headers = () => ({ authorization: `Bearer ${user}` });
  // the port is asked for on every dial and every question
  const base = () => `http://127.0.0.1:${String(port())}/sync`;
  const asking = httpCarrier(base(), {
    headers,
    reconnectMs: 50,
    fetch: (url, init) => fetch(url.replace(/^http:\/\/[^/]+\/sync/, base()), init),
  });
  const client = openClient(
    { schema, procedures, url: base(), storage: sqlite({ driver }), auth: { token: () => user } },
    {
      vault: createPlaintextVault(),
      carrier: {
        ask: asking.ask,
        connect: async (partition) => {
          const relay = await import("@syncmesh/relay");
          return relay.relayTransport({
            dial: () =>
              relay.webSocketDial(`${base().replace("http", "ws")}/${partition}`, { headers })(),
            name: `server:${partition}`,
            reconnectMs: 50,
            maxReconnectMs: 250,
          });
        },
      },
    },
  );
  const mesh = await client["~mesh"].opened;
  await client.auth.refresh();
  return {
    client,
    peer: mesh.engine.peerId,
    api: client.api,
    state: () => client.status.get().state,
    /** The numbers of this device's writes that read `accepted`, off the server's signed answers. */
    accepted: async (): Promise<number[]> => {
      const runs = await driver.all(
        "SELECT seq, through FROM syncmesh.write_answers WHERE peer = ?1 AND verdict = 'accepted'",
        [mesh.engine.peerId],
      );
      const found = new Set<number>();
      for (const [from, through] of runs)
        for (let seq = Number(from); seq <= Number(through); seq += 1) found.add(seq);
      return [...found];
    },
    close: () => client.close(),
  };
}
