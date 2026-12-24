import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import type { LogEntry } from "../index.js";

import { RoutesRefused, createServer, sqlite } from "../index.js";
import { resolveRoutes } from "../routes.js";
import {
  ACME,
  organization,
  procedures,
  request,
  rooms,
  schema,
  serverKey,
  startServer,
} from "./fixtures.js";

const { query, mutation } = schema;

/** A response's JSON, as whatever the server sent. */
// oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body, read by the assertion that follows
const json = async (response: Response): Promise<unknown> => response.json();

const PATH = "/organizations/{organizationId}/rooms";
const addBody = z.object({ id: z.string(), name: z.string() });

/** Version 2 added nothing a caller sends; what differs is which procedure answers the route. */
const versioned = {
  rooms: {
    list: query
      .partition(organization)
      .http({ method: "GET", path: PATH })
      .handler(({ db }) => db.select().from(rooms)),
    add: mutation
      .partition(organization)
      .input(addBody)
      .output(z.object({ id: z.string(), version: z.literal(2) }))
      .http({ method: "POST", path: PATH, since: 2 })
      .handler(() => ({ id: "r", version: 2 as const })),
    addAsBefore: mutation
      .partition(organization)
      .input(addBody)
      .http({ method: "POST", path: PATH, until: 1 })
      .handler(() => undefined),
    retired: query
      .http({ method: "GET", path: "/retired", until: 1 })
      .handler(({ db }) => db.select().from(rooms)),
  },
};

describe("http.base: the base path is said once", () => {
  test("every `.http` route is under the base, and a procedure without the line has no route", async () => {
    const server = await startServer({ http: { base: "/api" } });
    expect(server.routes.map((route) => [route.name, route.method, route.path])).toEqual([
      ["rooms.list", "GET", "/api/organizations/{organizationId}/rooms"],
      ["rooms.add", "POST", "/api/organizations/{organizationId}/rooms"],
    ]);
    expect(server.routes[1]).toMatchObject({
      kind: "mutation",
      params: ["organizationId"],
      tags: ["rooms"],
    });

    const added = await server.handler(
      request("POST", `/api/organizations/${ACME}/rooms`, {
        as: "Ada",
        body: { id: "r1", name: "Annex" },
      }),
    );
    // a caller without the client is answered what `.output` declared
    expect([added.status, await json(added)]).toEqual([200, { id: "r1" }]);
    const listed = await server.handler(
      request("GET", `/api/organizations/${ACME}/rooms`, { as: "Ada" }),
    );
    expect(await json(listed)).toMatchObject([{ id: "r1", bookedBy: "ada", bookedByName: "Ada" }]);

    // not under the base, and not a route at all: `rooms.remove` declared no `.http`
    const unbased = await server.handler(
      request("GET", `/organizations/${ACME}/rooms`, { as: "Ada" }),
    );
    expect(unbased.status).toBe(404);
    const noRoute = await server.handler(
      request("POST", "/api/rooms/remove", { as: "Ada", body: { organizationId: ACME, id: "r1" } }),
    );
    expect(noRoute.status).toBe(404);
    expect(server.routes.some((route) => route.name === "rooms.remove")).toBe(false);
    await server.close();
  });

  test("with `info`, the document is served at <base>/openapi.json, from the routes", async () => {
    const server = await startServer({ http: { base: "/api", info: { title: "Rooms" } } });
    const served = await server.handler(request("GET", "/api/openapi.json"));
    const document = server.openapi();
    expect(await json(served)).toEqual(structuredClone(document));
    expect(document.info).toEqual({ title: "Rooms", version: "1" });
    expect(Object.keys(document.paths)).toEqual(["/api/organizations/{organizationId}/rooms"]);
    const add = document.paths["/api/organizations/{organizationId}/rooms"]?.post;
    expect(add).toMatchObject({
      operationId: "rooms.add",
      tags: ["rooms"],
      parameters: [
        { name: "organizationId", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          content: {
            "application/json": {
              schema: { type: "object", properties: { id: { type: "string" } } },
            },
          },
        },
      },
    });
    // the input is the app's schema with the partition's id beside it
    expect(add?.requestBody?.content["application/json"].schema).toMatchObject({
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        organizationId: { type: "string" },
      },
      required: ["id", "name", "organizationId"],
    });
    // without `info` nothing is served there, and the document is still data
    const untitled = await startServer({ http: { base: "/api" } });
    expect((await untitled.handler(request("GET", "/api/openapi.json"))).status).toBe(404);
    expect(untitled.openapi().info.title).toBe("API");
    await untitled.close();
    await server.close();
  });
});

describe("http.versions: only the HTTP face has versions", () => {
  const face = { base: "/api", versions: [1, 2], info: { title: "Rooms" } };

  test("a route is in every version unless it says since or until", () => {
    const served = resolveRoutes(versioned, face).unwrap();
    expect(
      served.routes.map((route) => [route.version, route.name, route.method, route.path]),
    ).toEqual([
      [1, "rooms.list", "GET", "/api/v1/organizations/{organizationId}/rooms"],
      [2, "rooms.list", "GET", "/api/v2/organizations/{organizationId}/rooms"],
      [2, "rooms.add", "POST", "/api/v2/organizations/{organizationId}/rooms"],
      [1, "rooms.addAsBefore", "POST", "/api/v1/organizations/{organizationId}/rooms"],
      [1, "rooms.retired", "GET", "/api/v1/retired"],
    ]);
    expect(served.unserved).toEqual([]);
  });

  test("one document per version, each with the routes that version has", async () => {
    const server = await startServer({ http: face });
    // this server's own procedures say neither since nor until: both versions have both routes
    for (const version of [1, 2]) {
      const document = server.openapi({ version });
      expect(document.info).toEqual({ title: "Rooms", version: String(version) });
      expect(Object.keys(document.paths)).toEqual([
        `/api/v${version}/organizations/{organizationId}/rooms`,
      ]);
      const served = await server.handler(request("GET", `/api/v${version}/openapi.json`));
      expect(await json(served)).toEqual(structuredClone(document));
    }
    // asked for none, the latest
    expect(server.openapi().info.version).toBe("2");
    expect(() => server.openapi({ version: 3 })).toThrow("this server serves 1, 2");
    expect((await server.handler(request("GET", "/api/openapi.json"))).status).toBe(404);
    // each version answers its own address
    for (const version of [1, 2]) {
      const listed = await server.handler(
        request("GET", `/api/v${version}/organizations/${ACME}/rooms`, { as: "Ada" }),
      );
      expect(listed.status).toBe(200);
    }
    await server.close();
  });

  test("switching a version off: the procedures marked `until` it are named, not served", async () => {
    const served = resolveRoutes(versioned, { base: "/api", versions: [2] }).unwrap();
    expect(served.unserved).toEqual(["rooms.addAsBefore", "rooms.retired"]);
    expect(served.routes.map((route) => route.name)).toEqual(["rooms.list", "rooms.add"]);
    // a server says so once, at start
    const entries: LogEntry[] = [];
    const server = await createServer({
      schema,
      procedures: versioned,
      identity: serverKey,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      http: { base: "/api", versions: [2] },
      log: (entry) => entries.push(entry),
    });
    expect(
      entries
        .filter((entry) => entry.event === "procedure.unserved")
        .map((entry) => [entry.level, entry.message]),
    ).toEqual([
      ["warn", "rooms.addAsBefore is in no version this server serves, and can be deleted"],
      ["warn", "rooms.retired is in no version this server serves, and can be deleted"],
    ]);
    await server.close();
  });
});

describe("what the server refuses to start with", () => {
  const refusal = (
    router: Parameters<typeof resolveRoutes>[0],
    face?: Parameters<typeof resolveRoutes>[1],
  ) => {
    const served = resolveRoutes(router, face);
    expect(served.isErr() && served.error).toBeInstanceOf(RoutesRefused);
    return served.isErr() ? served.error.message : "";
  };

  test("two routes with one method and path in the same version, naming both", async () => {
    const twice = {
      rooms: {
        list: query
          .partition(organization)
          .http({ method: "GET", path: PATH })
          .handler(({ db }) => db.select().from(rooms)),
        // the same shape under another parameter name is the same route
        all: query
          .http({ method: "GET", path: "/organizations/{id}/rooms" })
          .handler(({ db }) => db.select().from(rooms)),
      },
    };
    expect(refusal(twice, { base: "/api" })).toBe(
      "rooms.list and rooms.all are both served at GET /api/organizations/{id}/rooms: one route answers one procedure",
    );
    // in different versions the same method and path is how a route changes
    expect(resolveRoutes(versioned, { versions: [1, 2] }).isOk()).toBe(true);
    // both in version 2
    const overlap = {
      ...versioned.rooms,
      addAsBefore: mutation.http({ method: "POST", path: PATH, until: 2 }).handler(() => undefined),
    };
    expect(refusal({ rooms: overlap }, { versions: [1, 2] })).toContain(
      "rooms.add and rooms.addAsBefore are both served at POST /v2/organizations/{organizationId}/rooms",
    );
  });

  test("since or until on a server with no versions", async () => {
    expect(refusal(versioned, { base: "/api" })).toBe(
      "rooms.add says since, and this server serves no versions: list them in http.versions",
    );
    await expect(startServer({ http: { base: "/api", versions: [1, 1] } })).rejects.toThrow(
      "versions are whole numbers from 1, each listed once",
    );
  });

  test("versions that are not whole numbers, a since after its until, a base or path with no slash", () => {
    expect(refusal(procedures, { versions: [1.5] })).toContain("versions are whole numbers");
    expect(refusal(procedures, { versions: [] })).toContain("versions are whole numbers");
    const backwards = {
      list: query
        .http({ method: "GET", path: "/rooms", since: 3, until: 1 })
        .handler(({ db }) => db.select().from(rooms)),
    };
    expect(refusal(backwards, { versions: [1, 2, 3] })).toBe(
      "list is since 3 and until 1: it would be in no version",
    );
    expect(refusal(procedures, { base: "api" })).toContain(
      'a base starts with a slash, as in "/api"',
    );
    const slashless = {
      list: query
        .http({ method: "GET", path: "rooms" })
        .handler(({ db }) => db.select().from(rooms)),
    };
    expect(refusal(slashless)).toBe('list is served at "rooms": a path starts with a slash');
  });

  test("a write served over GET, which the types refuse and a cast or plain JavaScript does not", async () => {
    // SAFETY: the mistake under test: a method the `.http` line of a mutation does not take
    const get = { method: "GET", path: "/rooms/add" } as never;
    // SAFETY: the same mistake, over the method that reads with a body
    const queries = { method: "QUERY", path: "/rooms/add" } as never;
    const written = {
      rooms: {
        add: mutation
          .partition(organization)
          .input(addBody)
          .http(get)
          .handler(() => undefined),
      },
    };
    expect(refusal(written)).toBe(
      "rooms.add is a write served over GET: a write is served over POST, PUT, PATCH or DELETE, because any page can make a browser send the rest with the person's cookie",
    );
    // a body that lives on the server is a write all the same, and so is one served over QUERY
    const served = {
      reserve: mutation
        .input(addBody)
        .output(z.object({ id: z.string() }))
        .http(get)
        .server(),
    };
    expect(refusal(served)).toContain("reserve is a write served over GET");
    const queried = { add: mutation.http(queries).handler(() => undefined) };
    expect(refusal(queried)).toContain("add is a write served over QUERY");
    // a read over GET, and a write over each method a write has, are served as before
    expect(resolveRoutes(versioned, { versions: [1, 2] }).isOk()).toBe(true);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const)
      expect(
        resolveRoutes({
          add: mutation.http({ method, path: "/rooms" }).handler(() => undefined),
        }).isOk(),
      ).toBe(true);
    const started = await createServer({
      schema,
      procedures: written,
      identity: serverKey,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    }).then(
      () => "started",
      (cause: Error) => cause.message,
    );
    expect(started).toContain("rooms.add is a write served over GET");
  });

  test("createServer rejects before it opens anything", async () => {
    await expect(startServer({ http: { base: "api" } })).rejects.toBeInstanceOf(RoutesRefused);
  });
});
