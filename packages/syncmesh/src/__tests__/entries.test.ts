import { describe, expect, test } from "bun:test";

import manifest from "../../package.json" with { type: "json" };

/**
 * The names each entry point exports, which is the table in plan/api-redesign.md 5.1 less what is
 * not built. A name added to an entry without being added here fails this test, so the surface
 * cannot grow by accident.
 */
const ENTRIES = {
  syncmesh: [
    "createClient",
    "deviceOnly",
    "everyone",
    "partition",
    "personal",
    "ranked",
    "syncSchema",
    "unranked",
  ],
  "syncmesh/server": ["createServer", "devAuth"],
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
  "syncmesh/better-auth": ["betterAuthAdapter", "syncmeshClient"],
  "syncmesh/vite": ["syncmesh"],
  "syncmesh/worker": ["provideWorker", "serveClient"],
  "syncmesh/testing": ["createTestDevice", "createTestServer"],
  "syncmesh/loro": ["loro"],
  "syncmesh/otel": ["otelLog", "otelMetrics"],
  "syncmesh/advanced": ["postgres", "sqlIdempotency", "sqlite", "sqliteReplica", "syncedColumns"],
} as const;

describe("the one package", () => {
  test("its manifest lists an entry point per role, and each resolves", async () => {
    const declared = Object.keys(manifest.exports).map((subpath) =>
      subpath === "." ? "syncmesh" : `syncmesh${subpath.slice(1)}`,
    );
    expect(new Set(declared)).toEqual(new Set([...Object.keys(ENTRIES), "syncmesh/devtools"]));
    for (const entry of declared) expect(await import(entry)).toBeObject();
  });

  test.each(Object.entries(ENTRIES))("%s exports exactly its names", async (entry, names) => {
    expect(new Set(Object.keys(await import(entry)))).toEqual(new Set(names));
  });

  test("the client an app is handed has the members of section 5.5 that are built", async () => {
    const { createClient, syncSchema } = await import("syncmesh");
    const client = createClient({ schema: syncSchema({ tables: {} }) });
    expect(new Set(Object.keys(client))).toEqual(
      new Set([
        "active",
        "api",
        "auth",
        "close",
        "devices",
        "documents",
        "files",
        "presence",
        "recovery",
        "status",
        "writes",
        "~mesh",
      ]),
    );
    // usable at once: it says it is opening, and then why it could not open here, where nothing
    // says where a copy would be kept
    expect(client.status.get().state).toBe("opening");
    await new Promise<void>((changed) => client.status.subscribe(changed));
    expect(client.status.get()).toMatchObject({ state: "blocked" });
    expect(client.status.get().message).toContain("no identity and nowhere to keep one");
    await client.close();
  });
});
