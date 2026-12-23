import { createPlaintextVault } from "@syncmesh/client";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";

import { procedures, schema, until } from "./fixtures.js";

/** The server in real workerd, on a Durable Object's own SQLite, with devices over real sockets. */
const dir = mkdtempSync(join(tmpdir(), "syncmesh-do-"));
const persist = join(dir, "objects");
let script = "";

beforeAll(async () => {
  await build({
    root: import.meta.dir,
    logLevel: "warn",
    resolve: { conditions: ["workerd", "worker", "module", "browser"] },
    build: {
      outDir: join(dir, "bundle"),
      minify: false,
      emptyOutDir: true,
      target: "es2022",
      lib: {
        entry: join(import.meta.dir, "workerd/object.ts"),
        formats: ["es"],
        fileName: () => "object.js",
      },
      rolldownOptions: {
        external: [/^cloudflare:/, /^node:/],
        output: { codeSplitting: false },
      },
    },
  });
  script = await readFile(join(dir, "bundle", "object.js"), "utf8");
}, 60_000);

const running = new Set<Miniflare>();
const start = async () => {
  const worker = new Miniflare({
    modules: [{ type: "ESModule", path: "object.js", contents: script }],
    compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"],
    bindings: { SECRET: "5e".repeat(32) },
    durableObjects: { SYNC: { className: "Sync", useSQLite: true } },
    durableObjectsPersist: persist,
  });
  running.add(worker);
  const url = await worker.ready;
  return {
    url: new URL("/sync", url).href,
    stop: async () => {
      running.delete(worker);
      await worker.dispose();
    },
  };
};
afterAll(() => Promise.all([...running].map((worker) => worker.dispose())));

const device = (url: string, person: string) =>
  openClient(
    {
      schema,
      procedures,
      url,
      auth: { token: () => person },
      log: () => undefined,
      storage: { dialect: "sqlite", driver: bunSqliteDriver(":memory:") },
    },
    { vault: createPlaintextVault() },
  );
type Device = ReturnType<typeof device>;
const acme = { organizationId: "acme" };
/** The notes one device reads; none until it knows who it is for. */
const bodies = async (from: Device) =>
  (await from.api.notes.list(acme)).match({
    ok: ({ data }) => data.map((note) => note.body),
    err: () => [],
  });

describe("a server in a Durable Object", () => {
  test("two devices sync through it, and it has their rows after a restart", async () => {
    const first = await start();
    const [ada, bob] = [device(first.url, "ada"), device(first.url, "bob")];
    expect(await until(() => ada.auth.user?.id === "ada")).toBe(true);
    const write = (await ada.api.notes.add({ ...acme, id: "n1", body: "hello" })).unwrap();
    expect((await write.accepted({ within: { seconds: 10 } })).isOk()).toBe(true);
    expect(await until(async () => (await bodies(bob)).includes("hello"))).toBe(true);
    await Promise.all([ada.close(), bob.close()]);
    await first.stop();

    const second = await start();
    const eve = device(second.url, "eve");
    expect(await until(async () => (await bodies(eve)).includes("hello"))).toBe(true);
    await eve.close();
    await second.stop();
  }, 60_000);
});
