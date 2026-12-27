import type { CellValue, ColumnName, PartitionKey, Procedure, RowKey } from "@syncmesh/kernel";

import { sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { relayTransport, webSocketDial } from "@syncmesh/relay";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WORKSPACE, chaosSchema } from "../schema.js";
import { ONE_COPY_SERVER } from "../server.js";

/**
 * Trial T6 (plan/api-redesign.md, 15.1): a real server process on a real Postgres server is
 * killed with SIGKILL while a batch of writes is arriving. No write that read `accepted` is
 * missing from the database afterwards, and once a server is running again on the same database
 * the devices send what it did not take, and every write reads `accepted`.
 */
const PG = Bun.env["SYNCMESH_PG_URL"] ?? "";
const ROOT = join(import.meta.dir, "..", "..");
const DEVICES = 3;
const WRITES = 120;
const ISSUER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 9 + i)).unwrap();
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- the harness's own fixed names */
const { name: TABLE, columnNames: COLUMNS } = chaosSchema().tables.note;
const PARTITION = WORKSPACE as PartitionKey;
const WRITE = "note.write" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const until = async (check: () => boolean | Promise<boolean>, ms: number) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await Bun.sleep(20);
  return check();
};

/** Starts the server process and resolves once it listens. */
const serve = async (database: string, port: number, dir: string) => {
  const running = Bun.spawn(["bun", "src/crash-server.ts"], {
    cwd: ROOT,
    env: {
      ...Bun.env,
      CRASH_DATABASE: database,
      CRASH_PORT: String(port),
      CRASH_ISSUER: ISSUER.peerId,
      CRASH_DIR: dir,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = running.stdout.getReader();
  const first = await reader.read();
  if (!new TextDecoder().decode(first.value).includes("ready"))
    throw new Error("the server process did not start");
  reader.releaseLock();
  return running;
};

const device = async (n: number, url: string) => {
  const identity = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 100 + n + i)).unwrap();
  const driver = bunSqliteDriver(":memory:");
  const mesh = (
    await createMesh({
      schema: chaosSchema(),
      identity,
      storage: sqlite({ driver }),
      trust: { issuer: ISSUER.peerId, authority: ONE_COPY_SERVER },
      transports: [
        relayTransport({
          dial: webSocketDial(`${url}/chaos`),
          reconnectMs: 50,
          maxReconnectMs: 200,
        }),
      ],
    })
  ).unwrap();
  const grant = issueGrant(ISSUER, {
    account: `acct_${String(n)}`,
    device: identity.peerId,
    role: "member",
    partitions: [PARTITION],
    validFor: Temporal.Duration.from({ hours: 1 }),
    now: Temporal.Now.instant(),
  });
  mesh.grants.register(grant).unwrap();
  let written = 0;
  /** One insert of this device's own, local the moment it returns. */
  const write = async () => {
    written += 1;
    const id = `d${String(n)}-${String(written)}`;
    (
      await mesh.engine.mutate(
        WRITE,
        (tx) =>
          tx.insert(
            TABLE,
            // SAFETY: a key of the harness's own making
            id as RowKey,
            new Map<ColumnName, CellValue>([
              [COLUMNS.id, id],
              [COLUMNS.title, `note ${id}`],
              [COLUMNS.ownerId, `acct_${String(n)}`],
              [COLUMNS.at, written],
            ]),
          ),
        { partition: PARTITION },
      )
    ).unwrap();
  };
  /**
   * The sequence numbers of this device's writes that read `accepted`: the key holder's signed
   * answers as the device keeps them in its own database, each covering a run of its writes.
   */
  const accepted = async (): Promise<number[]> => {
    const runs = await driver.all(
      "SELECT seq, through FROM syncmesh.write_answers WHERE peer = ?1 AND verdict = 'accepted'",
      [identity.peerId],
    );
    const found = new Set<number>();
    for (const [from, through] of runs)
      for (let seq = Number(from); seq <= Number(through); seq += 1) found.add(seq);
    return [...found];
  };
  return { peer: identity.peerId, mesh, write, accepted };
};

describe("a server killed mid-batch (15.1 T6)", () => {
  test.if(PG !== "")(
    "no accepted write is missing after the kill, and the devices send the rest again",
    async () => {
      const name = `crash_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const admin = new SQL(PG);
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const at = new URL(PG);
      at.pathname = `/${name}`;
      const database = at.toString();
      const dir = mkdtempSync(join(tmpdir(), "syncmesh-crash-"));
      const port = 20_000 + Math.floor(Math.random() * 20_000);
      const url = `ws://localhost:${String(port)}`;
      const stored = async (): Promise<Set<string>> => {
        const sql = new SQL(database);
        const rows: { peer: string; seq: string }[] =
          await sql`SELECT peer, seq FROM syncmesh.events WHERE local = 0`;
        await sql.close();
        return new Set(rows.map((row) => `${row.peer}:${String(row.seq)}`));
      };
      let server = await serve(database, port, dir);
      const devices = await Promise.all(Array.from({ length: DEVICES }, (_, n) => device(n, url)));
      try {
        // every device keeps writing; the server is killed once some writes have been answered
        // and most have not been written yet, so a batch is in flight when it dies
        let writing = true;
        const writers = devices.map(async (each) => {
          for (let i = 0; i < WRITES; i += 1) {
            await each.write();
            if (writing) await Bun.sleep(2);
          }
        });
        const answeredSome = async () =>
          (await Promise.all(devices.map((each) => each.accepted()))).flat().length >= 30;
        expect(await until(answeredSome, 20_000)).toBe(true);
        server.kill(9);
        await server.exited;
        writing = false;
        await Promise.all(writers);

        // what each device had been told before the server died, read after it is gone
        const told = await Promise.all(devices.map((each) => each.accepted()));
        const acceptedBefore = told.flatMap((seqs, i) =>
          seqs.map((seq) => `${String(devices[i]?.peer)}:${String(seq)}`),
        );
        const total = DEVICES * WRITES;
        expect(acceptedBefore.length).toBeGreaterThanOrEqual(30);
        expect(acceptedBefore.length).toBeLessThan(total);
        const kept = await stored();
        const missing = acceptedBefore.filter((id) => !kept.has(id));
        expect(missing).toEqual([]);
        expect(kept.size).toBeLessThan(total);

        // a server again, on the same database and the same address
        server = await serve(database, port, dir);
        const allAccepted = async () =>
          (await Promise.all(devices.map((each) => each.accepted()))).every(
            (seqs) => seqs.length === WRITES,
          );
        expect(await until(allAccepted, 60_000)).toBe(true);
        const after = await stored();
        for (const each of devices)
          for (let seq = 1; seq <= WRITES; seq += 1)
            expect(after.has(`${String(each.peer)}:${String(seq)}`)).toBe(true);
        const sql = new SQL(database);
        const [rows] =
          await sql`SELECT COUNT(*)::int AS n FROM syncmesh.state_rows WHERE tbl = ${String(TABLE)}`;
        await sql.close();
        // SAFETY: the one column this query selects, cast to an integer by the query itself
        expect((rows as { n: number }).n).toBe(total);
        process.stderr.write(
          `T6: ${String(acceptedBefore.length)} of ${String(total)} writes read accepted before the kill; ${String(kept.size)} were in the database; 0 accepted writes missing; ${String(after.size)} stored after the restart\n`,
        );
      } finally {
        server.kill(9);
        await server.exited;
        for (const each of devices) await each.mesh.stop();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        await admin.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
