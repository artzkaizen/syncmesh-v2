import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { contractJson, openApi } from "../contract.js";
import { mutation, procedure, query } from "../procedures.js";

const router = {
  products: {
    list: query.route({ method: "GET", path: "/products" }).handler(() => {
      throw new Error("not under test");
    }),
    // a query that declared no route: served at `POST /products/count`
    count: query.handler(() => {
      throw new Error("not under test");
    }),
  },
  rooms: {
    reserveName: procedure()
      .route({ method: "POST", path: "/room-names", tags: ["Rooms"] })
      .input(z.object({ shopId: z.string(), name: z.string().min(1) }))
      .output(z.object({ roomId: z.string() }))
      .errors({ NAME_TAKEN: { message: "That name is already reserved" } })
      .authority(),
    close: mutation.input(z.object({ id: z.string() })).handler(() => undefined),
  },
};

describe("contractJson and openApi — what a build writes down", () => {
  test("the JSON contract lists every leaf with its route and its real schemas", () => {
    const contract = contractJson(router);
    expect(contract.version).toBe(2);
    expect(
      contract.procedures.map((leaf) => [leaf.path, leaf.route.method, leaf.route.path]),
    ).toEqual([
      ["products.list", "GET", "/products"],
      ["products.count", "POST", "/products/count"],
      ["rooms.reserveName", "POST", "/room-names"],
      ["rooms.close", "POST", "/rooms/close"],
    ]);
    const reserve = contract.procedures.find((leaf) => leaf.path === "rooms.reserveName");
    expect(reserve).toMatchObject({
      kind: "authority",
      via: "mutation",
      route: { method: "POST", path: "/room-names", tags: ["Rooms"] },
      errors: { NAME_TAKEN: { message: "That name is already reserved" } },
      // read off the schema's own Standard JSON Schema converter: nothing was passed
      input: {
        type: "object",
        properties: { shopId: { type: "string" }, name: { type: "string", minLength: 1 } },
        required: ["shopId", "name"],
      },
      output: { type: "object", properties: { roomId: { type: "string" } } },
    });
    expect(
      contract.procedures.find((leaf) => leaf.path === "products.count")?.input,
    ).toBeUndefined();

    // a validator that cannot describe itself is noted as present; `jsonSchema` is the override
    const opaque = {
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a Standard Schema validates whatever it is handed
      "~standard": { version: 1, vendor: "hand", validate: (value: unknown) => ({ value }) },
    } as const;
    const handRolled = { things: { make: mutation.input(opaque).handler(() => undefined) } };
    expect(contractJson(handRolled).procedures[0]?.input).toBe(true);
    const overridden = contractJson(handRolled, {
      jsonSchema: (schema) => ({ type: "object", vendor: schema["~standard"].vendor }),
    });
    expect(overridden.procedures[0]?.input).toEqual({ type: "object", vendor: "hand" });
  });

  test("OpenAPI describes every route with the schemas themselves", () => {
    const spec = openApi(contractJson(router), { title: "Shop", version: "1.0.0" });
    expect(Object.keys(spec.paths)).toEqual([
      "/products",
      "/products/count",
      "/room-names",
      "/rooms/close",
    ]);
    expect(spec).toMatchObject({
      openapi: "3.1.0",
      paths: {
        "/products": { get: { operationId: "products.list" } },
        "/room-names": {
          post: {
            operationId: "rooms.reserveName",
            tags: ["Rooms"],
            requestBody: {
              content: {
                "application/json": {
                  schema: { properties: { name: { type: "string", minLength: 1 } } },
                },
              },
            },
            responses: {
              "200": {
                content: {
                  "application/json": { schema: { properties: { roomId: { type: "string" } } } },
                },
              },
              "400": { description: "the input was refused" },
              "422": { description: "NAME_TAKEN: That name is already reserved" },
            },
          },
        },
      },
    });
  });

  test("a GET's input is its query parameters, and a {name} of the path is a path parameter", () => {
    const routed = {
      issues: {
        find: procedure()
          .route({ method: "GET", path: "/teams/{teamId}/issues" })
          .input(z.object({ teamId: z.string(), state: z.string().optional() }))
          .output(z.array(z.string()))
          .authority(),
      },
    };
    const spec = openApi(contractJson(routed), { title: "Issues", version: "1" });
    expect(spec.paths["/teams/{teamId}/issues"]?.get?.parameters).toEqual([
      { name: "teamId", in: "path", required: true, schema: { type: "string" } },
      { name: "state", in: "query", required: false, schema: { type: "string" } },
    ]);
    expect(spec.paths["/teams/{teamId}/issues"]?.get?.requestBody).toBeUndefined();
  });
});
