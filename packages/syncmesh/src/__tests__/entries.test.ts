import type { Result } from "@syncmesh/result";

import { describe, expect, test } from "bun:test";

import manifest from "../../package.json" with { type: "json" };

/**
 * The names each entry point exports, which is the table in plan/api-redesign.md 5.1 less what is
 * not built. A name added to an entry without being added here fails this test, so the surface
 * cannot grow by accident.
 */
const ENTRIES = {
  syncmesh: [
    "GB",
    "MB",
    "columns",
    "createClient",
    "deviceOnly",
    "everyone",
    "fileRef",
    "partition",
    "personal",
    "ranked",
    "sharedKey",
    "syncSchema",
    "unranked",
    "writeStatus",
  ],
  "syncmesh/server": ["connectServer", "createServer", "devAuth", "signer"],
  "syncmesh/react": [
    "SyncProvider",
    "useCan",
    "useDevices",
    "useDocument",
    "useFile",
    "usePresence",
    "useQuery",
    "useStatus",
    "useSuspenseQuery",
    "useWrite",
  ],
  "syncmesh/elysia": ["syncmesh"],
  "syncmesh/bun": ["syncmesh"],
  "syncmesh/hono": ["syncmesh"],
  "syncmesh/next": ["syncmesh"],
  "syncmesh/node": ["syncmesh"],
  "syncmesh/cloudflare": ["syncmesh"],
  "syncmesh/relay": ["createRelay"],
  "syncmesh/transports": ["awdl", "ble", "createTransport", "hotspot", "lan", "relay", "wifiAware"],
  "syncmesh/better-auth": ["betterAuthAdapter", "syncmeshClient"],
  "syncmesh/vite": ["syncmesh"],
  "syncmesh/worker": ["provideWorker", "serveClient"],
  "syncmesh/testing": ["createTestDevice", "createTestServer"],
  "syncmesh/loro": ["loro"],
  "syncmesh/otel": ["otelLog", "otelMetrics"],
  "syncmesh/advanced": ["sqlite", "sqliteReplica", "syncedColumns"],
} as const;

describe("the one package", () => {
  test("its manifest lists an entry point per role, and each resolves", async () => {
    const declared = Object.keys(manifest.exports).map((subpath) =>
      subpath === "." ? "syncmesh" : `syncmesh${subpath.slice(1)}`,
    );
    expect(new Set(declared)).toEqual(
      new Set([...Object.keys(ENTRIES), "syncmesh/devtools", "syncmesh/expo"]),
    );
    for (const entry of declared) expect(await import(entry)).toBeObject();
  });

  test.each(Object.entries(ENTRIES))("%s exports exactly its names", async (entry, names) => {
    expect(new Set(Object.keys(await import(entry)))).toEqual(new Set(names));
  });

  test("a phone's bundler is given the same names, with none of the browser behind them", async () => {
    const phone: object = await import("../index.native.js");
    expect(new Set(Object.keys(phone))).toEqual(new Set(ENTRIES.syncmesh));
    const built = Bun.file(new URL("../../dist/index.native.js", import.meta.url));
    expect(await built.text()).not.toContain("@syncmesh/browser");
  });

  test("the client an app is handed has the members of section 5.5 that are built", async () => {
    const { createClient, syncSchema } = await import("syncmesh");
    const client = createClient({ schema: syncSchema({ tables: {} }) });
    expect(new Set(Object.keys(client))).toEqual(
      new Set([
        "access",
        "active",
        "api",
        "auth",
        "battery",
        "close",
        "devices",
        "documents",
        "erase",
        "erasures",
        "files",
        "keep",
        "moves",
        "presence",
        "recovery",
        "release",
        "restrict",
        "restrictions",
        "status",
        "transports",
        "writes",
        "~inspect",
        "~mesh",
      ]),
    );
    // usable at once: it says it is opening, and then why it could not open here
    expect(client.status.get().state).toBe("opening");
    await new Promise<void>((changed) => client.status.subscribe(changed));
    expect(client.status.get()).toMatchObject({ state: "blocked" });
    expect(client.status.get().message).toContain("outside a browser tab");
    await client.close();
  });

  test("outside a browser tab a client does nothing, says so, and every call settles", async () => {
    const { createClient } = await import("syncmesh");
    const { sqlite } = await import("syncmesh/advanced");
    const { bunSqliteDriver } = await import("@syncmesh/sqlite-bun");
    const { procedures, schema } = await import("./fixtures.js");
    const asked: string[] = [];
    const fetched = globalThis.fetch;
    // a stand-in that only counts: nothing here may ask a server anything
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        asked.push(input instanceof Request ? input.url : input.toString());
        return Promise.reject(new TypeError("no network in this test"));
      },
      { preconnect: fetched.preconnect },
    );
    const settled = (call: PromiseLike<Result<unknown, Error>>) =>
      Promise.race([
        Promise.resolve(call).then(
          (result) => (result.isErr() ? result.error.name : "ok"),
          (cause: Error) => `rejected: ${cause.message}`,
        ),
        new Promise<string>((later) => setTimeout(() => later("still waiting"), 500)),
      ]);
    const about = { organizationId: "acme" };
    for (const storage of [undefined, sqlite({ driver: bunSqliteDriver(":memory:") })]) {
      const given = { schema, procedures, url: "http://server.invalid/sync" };
      const client = createClient(storage === undefined ? given : { ...given, storage });
      expect(await settled(client.api.notes.list(about))).toBe("StoreFailed");
      expect(await settled(client.api.notes.add({ ...about, id: "n", body: "b" }))).toBe(
        "StoreFailed",
      );
      expect(await settled(client.api.notes.remove.can({ ...about, id: "n" }))).toBe("StoreFailed");
      expect(await settled(client.writes.unsent())).toBe("StoreFailed");
      expect(await settled(client.files.put(new Uint8Array([1])))).toBe("FileFailed");
      expect(client.status.get().state).toBe("blocked");
      expect(client.status.get().message).toContain("outside a browser tab");
      expect(client.auth.user).toBeUndefined();
      await client.auth.refresh();
      await client.close();
    }
    await new Promise((turn) => setTimeout(turn, 50));
    globalThis.fetch = fetched;
    // it did not keep asking a server that is not there to keep a copy for
    expect(asked).toEqual([]);
  });
});
