import type { AddressInfo } from "node:net";
import type { MountedServer } from "syncmesh/bun";

import { createPlaintextVault } from "@syncmesh/client";
import { sqlite } from "@syncmesh/procedures";
import { httpCarrier, openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Elysia } from "elysia";
import { Hono } from "hono";
import { createServer as createHttpServer } from "node:http";
import { partition, ranked, syncSchema } from "syncmesh";
import { syncmesh as onBun } from "syncmesh/bun";
import { syncmesh as onElysia } from "syncmesh/elysia";
import { syncmesh as onHono } from "syncmesh/hono";
import { syncmesh as onNext } from "syncmesh/next";
import { syncmesh as onNode } from "syncmesh/node";
import { createServer } from "syncmesh/server";
import { z } from "zod";

import { until } from "./fixtures.js";

/** One server on each host the package has a mount for, met by devices over a real port. */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const procedures = {
  notes: {
    list: schema.query
      .partition(organization)
      .http({ method: "GET", path: "/organizations/{organizationId}/notes" })
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
    add: schema.mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(notes).values({ id: input.id, body: input.body });
      }),
  },
};
const signedIn = (request: Request) =>
  request.headers.get("authorization")?.replace("Bearer ", "") ?? undefined;
const start = () =>
  createServer({
    schema,
    procedures,
    database: drizzle({ client: new Database(":memory:") }),
    auth: {
      user: (request) => {
        const id = signedIn(request);
        return id === undefined ? undefined : { id };
      },
      memberships: () => [organization.membership("acme", "member")],
    },
    http: { base: "/api", info: { title: "Notes" } },
    secret: "09".repeat(32),
    log: () => undefined,
  });
type Started = Awaited<ReturnType<typeof start>>;

/** One host: puts the server on a port beside an address of the app's own. */
interface Host {
  readonly serve: (server: Started) => Promise<{ port: number; stop: () => void }>;
  /** Whether a WebSocket can be opened there at all. */
  readonly sockets: boolean;
}
const bunPort = (served: Bun.Server<unknown>) => ({
  port: Number(served.port),
  stop: () => void served.stop(true),
});
const hosts = {
  bun: {
    sockets: true,
    serve: async (server) =>
      bunPort(
        Bun.serve({
          port: 0,
          routes: { "/hello": new Response("app") },
          ...onBun(server),
        }),
      ),
  },
  elysia: {
    sockets: true,
    serve: async (server) => {
      const app = new Elysia()
        .use(onElysia(server))
        .get("/hello", () => "app")
        .listen(0);
      return { port: Number(app.server?.port), stop: () => void app.stop(true) };
    },
  },
  hono: {
    sockets: true,
    serve: async (server) => {
      const app = new Hono().get("/hello", (c) => c.text("app")).route("/", onHono(server));
      return bunPort(Bun.serve({ port: 0, fetch: app.fetch, websocket: server.websocket }));
    },
  },
  next: {
    sockets: false,
    // what Next does with a route file: picks the method's export and hands it the request
    serve: async (server) => {
      const methods = onNext(Promise.resolve(server satisfies MountedServer));
      return bunPort(
        Bun.serve({
          port: 0,
          idleTimeout: 0,
          fetch: (request) =>
            new URL(request.url).pathname === "/hello"
              ? new Response("app")
              : (request.method === "GET" ? methods.GET : methods.POST)(request),
        }),
      );
    },
  },
  node: {
    sockets: true,
    serve: async (server) => {
      const http = createHttpServer((_request, response) => response.end("app"));
      const off = onNode(server, http);
      await new Promise<void>((resolve) => http.listen(0, resolve));
      // SAFETY: a server listening on a port has an address, which is what a TCP server answers
      const { port } = http.address() as AddressInfo;
      return {
        port,
        stop: () => {
          off();
          http.closeAllConnections();
          http.close();
        },
      };
    },
  },
} satisfies Readonly<Record<string, Host>>;

const open: { close: () => Promise<void> | void }[] = [];
afterEach(async () => {
  for (const each of open.splice(0).toReversed()) await each.close();
});

/** A device over the port; `blocked` stands for a network that lets no WebSocket through. */
const join = async (user: string, port: number, blocked = false) => {
  const url = `http://localhost:${String(port)}/sync`;
  const headers = () => ({ authorization: `Bearer ${user}` });
  const carrier = httpCarrier(url, { headers, reconnectMs: 20 });
  const Real = globalThis.WebSocket;
  if (blocked)
    // SAFETY: only ever constructed, and the test is of what happens when that fails
    globalThis.WebSocket = class {
      constructor() {
        throw new Error("no WebSocket gets through here");
      }
    } as never;
  const client = openClient(
    {
      schema,
      procedures,
      url,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      auth: { token: () => user },
      log: () => undefined,
    },
    { vault: createPlaintextVault(), carrier },
  );
  open.push(client);
  await client["~mesh"].opened;
  await client.auth.refresh();
  const joined = await until(() => client.status.get().state === "up-to-date", 5000);
  globalThis.WebSocket = Real;
  expect(joined).toBe(true);
  return client;
};

const acme = { organizationId: "acme" };
type Device = Awaited<ReturnType<typeof join>>;
const reads = async (device: Device, ids: readonly string[]) =>
  until(async () => {
    const held = (await device.api.notes.list(acme)).unwrap().data.map((note) => note.id);
    return held.join() === ids.join();
  }, 5000);

describe.each(Object.entries<Host>(hosts))("the server on %s", (_name, host) => {
  const serve = async () => {
    const server = await start();
    const { port, stop } = await host.serve(server);
    open.push(server, { close: stop });
    return { server, port, at: `http://localhost:${String(port)}` };
  };

  test("devices converge, routes and the document answer, and the app keeps its own address", async () => {
    const { at, port } = await serve();
    const [ada, ben] = [await join("ada", port), await join("ben", port)];
    const written = (await ada.api.notes.add({ ...acme, id: "n1", body: "one" })).unwrap();
    expect((await written.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    (await ben.api.notes.add({ ...acme, id: "n2", body: "two" })).unwrap();
    expect(await reads(ada, ["n1", "n2"])).toBe(true);
    expect(await reads(ben, ["n1", "n2"])).toBe(true);
    // said only where it is so
    expect(ada.status.get().message.includes("HTTP stream")).toBe(!host.sockets);

    const listed = `${at}/api/organizations/acme/notes`;
    const answered = await fetch(listed, { headers: { authorization: "Bearer ada" } });
    expect(await answered.json()).toHaveLength(2);
    expect((await fetch(listed)).status).toBe(401);
    expect(await (await fetch(`${at}/api/openapi.json`)).json()).toMatchObject({
      info: { title: "Notes" },
    });
    expect(await (await fetch(`${at}/hello`)).text()).toBe("app");
  });

  test("a device whose network blocks WebSockets syncs over an HTTP stream, and says so", async () => {
    const { port } = await serve();
    const [ada, ben] = [await join("ada", port, true), await join("ben", port)];
    (await ada.api.notes.add({ ...acme, id: "n1", body: "one" })).unwrap();
    expect(await reads(ben, ["n1"])).toBe(true);
    (await ben.api.notes.add({ ...acme, id: "n2", body: "two" })).unwrap();
    expect(await reads(ada, ["n1", "n2"])).toBe(true);
    expect(ada.status.get().message).toContain("HTTP stream");
  });
});
