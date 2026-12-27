import { TaggedError } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import type { CallOptions, CallOutcome, ProcedureCall } from "../index.js";

import { rememberAnswers } from "../call.js";
import { createHandler } from "../http.js";
import { REQUEST_ID_HEADER, memoryIdempotency, sqlIdempotency } from "../idempotency.js";
import { procedureRoutes } from "../routes.js";
import { words } from "./words.js";

const { mutation, query } = words;

class NameTaken extends TaggedError("NameTaken")<{ readonly room: string; message?: string }> {}

/**
 * The seam alone: requests in, responses out, and a `call` that answers by hand. No mesh, because
 * the mesh is not on trial.
 */
const routes = procedureRoutes({
  rooms: {
    reserve: mutation.http({ method: "POST", path: "/rooms" }).handler(() => {
      throw new Error("the handler never runs: the call below answers");
    }),
    // served with one field in the path
    find: query
      .input(z.object({ building: z.string(), floor: z.string().optional() }))
      .output(z.unknown())
      .http({ method: "GET", path: "/buildings/{building}/rooms" })
      .server(),
  },
});

const reserving = (body = "{}", headers: Record<string, string> = {}) =>
  new Request("http://host/rooms", { method: "POST", headers, body });

/* oxlint-disable anti-slop/no-unknown-parameters -- a stand-in for `call`, whose input is whatever a request carried */
/** A `call` whose every procedure answers `answer(input)`, and which records who asked. */
const answering = (answer: (input: unknown, options: CallOptions) => CallOutcome) => {
  const asked: { name: string; input: unknown; options: CallOptions }[] = [];
  const call: ProcedureCall = (name, input, options = {}) => {
    asked.push({ name, input, options });
    return Promise.resolve(answer(input, options));
  };
  return { asked, call };
};

/* oxlint-enable anti-slop/no-unknown-parameters */

const named = z.object({ name: z.string() });

describe("the routes, as a server's handler serves them", () => {
  test("a declared failure crosses under its own code; one nobody declared as a code and no detail", async () => {
    const { call } = answering((input) =>
      named.parse(input).name === "ward-3"
        ? { outcome: "refused", error: new NameTaken({ room: "ward-3", message: "reserved" }) }
        : {
            outcome: "failed",
            error: new Error("connection string postgres://user:secret@db refused"),
          },
    );
    const handler = createHandler({ routes, call });
    const taken = await handler(reserving('{"name":"ward-3"}'));
    expect(taken.status).toBe(422);
    expect(await taken.json()).toEqual({ code: "NameTaken", message: "reserved", room: "ward-3" });
    const failed = await handler(reserving('{"name":"annex"}'));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ code: "UnhandledException", message: "the call failed" });
  });

  test("a GET carries its input in the query string and a {name} in the path; the path wins", async () => {
    const { asked, call } = answering((input) => ({ outcome: "answered", data: input }));
    const handler = createHandler({ routes, call });
    const plain = await handler(new Request("http://host/buildings/east%20wing/rooms?floor=1"));
    expect(await plain.json()).toEqual({ building: "east wing", floor: "1" });
    expect(asked.at(-1)?.name).toBe("rooms.find");
    // a field the path carries cannot be overridden from the query string
    const forged = await handler(new Request("http://host/buildings/annex/rooms?building=vault"));
    expect(await forged.json()).toEqual({ building: "annex" });
  });

  test("a path no route has is a 404, and a body that is not JSON a 400", async () => {
    const { call } = answering(() => ({ outcome: "answered", data: 1 }));
    const handler = createHandler({ routes, call });
    const lost = await handler(new Request("http://host/nowhere", { method: "POST" }));
    expect(lost.status).toBe(404);
    expect(await lost.json()).toMatchObject({ code: "NoSuchProcedure" });
    // the right path under the wrong method is no route either
    expect((await handler(new Request("http://host/rooms"))).status).toBe(404);
    const garbled = await handler(reserving("{nope"));
    expect(garbled.status).toBe(400);
    expect(await garbled.json()).toMatchObject({ code: "InputInvalid" });
  });

  test("authenticate names the caller, refuses with its own response, or leaves nobody", async () => {
    const { asked, call } = answering(() => ({ outcome: "answered", data: "ok" }));
    const handler = createHandler({
      routes,
      call,
      authenticate: (request) => {
        const token = request.headers.get("authorization");
        if (token === null) return undefined;
        if (token !== "Bearer good") return new Response(null, { status: 401 });
        return { account: "acct_1", role: "member", partitions: ["org:acme"] };
      },
    });
    expect((await handler(reserving("{}", { authorization: "Bearer good" }))).status).toBe(200);
    expect(asked.at(-1)?.options.caller).toEqual({
      account: "acct_1",
      role: "member",
      partitions: ["org:acme"],
    });
    expect((await handler(reserving("{}", { authorization: "Bearer old" }))).status).toBe(401);
    expect(asked).toHaveLength(1);
    expect((await handler(reserving())).status).toBe(200);
    expect(asked.at(-1)?.options.caller).toBeUndefined();
  });

  test("the caller's trace rides the traceparent header to the call", async () => {
    const { asked, call } = answering(() => ({ outcome: "answered", data: null }));
    const handler = createHandler({ routes, call });
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    await handler(reserving("{}", { traceparent }));
    expect(asked.at(-1)?.options.traceparent).toBe(traceparent);
  });
});

describe("one request id is answered once", () => {
  test("the same id asked twice runs the body once and is answered from what was kept", async () => {
    let ran = 0;
    const counting = answering((input) => {
      ran += 1;
      return { outcome: "answered", data: { room: named.parse(input).name, nth: ran } };
    });
    const call = rememberAnswers(counting.call, memoryIdempotency());
    const handler = createHandler({ routes, call });
    const reserve = async (name: string, id?: string) => {
      const headers = id === undefined ? {} : { [REQUEST_ID_HEADER]: id };
      const answer = await handler(reserving(JSON.stringify({ name }), headers));
      return z.object({ room: z.string(), nth: z.number() }).parse(await answer.json());
    };
    expect(await reserve("ward-3", "req-1")).toEqual({ room: "ward-3", nth: 1 });
    expect(await reserve("ward-3", "req-1")).toEqual({ room: "ward-3", nth: 1 });
    expect(ran).toBe(1);

    // two in flight at once under one id: one body, both answered the same
    const [a, b] = await Promise.all([reserve("annex", "req-2"), reserve("annex", "req-2")]);
    expect(a).toEqual(b);
    expect(ran).toBe(2);

    // no id, no memory: a fresh call runs
    expect(await reserve("annex")).toEqual({ room: "annex", nth: 3 });

    // the same store answers a host that calls by name, with no HTTP in between
    expect(await call("rooms.reserve", { name: "x" }, { requestId: "req-1" })).toEqual({
      outcome: "answered",
      data: { room: "ward-3", nth: 1 },
    });
  });

  test("a kept answer is its caller's and its procedure's: nobody else is answered with it", async () => {
    const counting = answering((_input, options) => ({
      outcome: "answered",
      data: { secretOf: options.caller?.account ?? "nobody" },
    }));
    const call = rememberAnswers(counting.call, memoryIdempotency());
    const as = (account: string) => ({ caller: { account }, requestId: "req-7" });
    expect(await call("rooms.reserve", {}, as("ada"))).toMatchObject({
      data: { secretOf: "ada" },
    });
    // Mal sends the id Ada's request carried: it is a header, and Mal chose it
    expect(await call("rooms.reserve", {}, as("mal"))).toMatchObject({
      data: { secretOf: "mal" },
    });
    // nobody at all, under the same id
    expect(await call("rooms.reserve", {}, { requestId: "req-7" })).toMatchObject({
      data: { secretOf: "nobody" },
    });
    // and Ada's own retry is still answered from what was kept, for that procedure alone
    expect(await call("rooms.reserve", {}, as("ada"))).toMatchObject({
      data: { secretOf: "ada" },
    });
    expect(counting.asked).toHaveLength(3);
    await call("rooms.find", { building: "b1" }, as("ada"));
    expect(counting.asked.at(-1)?.name).toBe("rooms.find");
    // two callers in flight at once under one id: each has its own answer
    const [hers, his] = await Promise.all([
      call("rooms.reserve", {}, { caller: { account: "ada" }, requestId: "req-8" }),
      call("rooms.reserve", {}, { caller: { account: "mal" }, requestId: "req-8" }),
    ]);
    expect(hers).toMatchObject({ data: { secretOf: "ada" } });
    expect(his).toMatchObject({ data: { secretOf: "mal" } });
  });

  test("answers kept in the node's database survive the process that kept them", async () => {
    const driver = bunSqliteDriver(":memory:");
    let ran = 0;
    const counting = answering(() => {
      ran += 1;
      return { outcome: "refused", error: new NameTaken({ room: "ward-3", message: "taken" }) };
    });
    const before = rememberAnswers(counting.call, sqlIdempotency(driver));
    expect(await before("rooms.reserve", {}, { requestId: "req-9" })).toMatchObject({
      outcome: "refused",
    });
    // a restart: a new wrapper and a new store over the same database
    const after = rememberAnswers(counting.call, sqlIdempotency(driver));
    expect(await after("rooms.reserve", {}, { requestId: "req-9" })).toMatchObject({
      outcome: "refused",
      error: { _tag: "ForeignTagged", tag: "NameTaken", message: "taken" },
    });
    expect(ran).toBe(1);
    await driver.close?.();
  });
});
