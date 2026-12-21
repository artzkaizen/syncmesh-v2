import { TaggedError, panic } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import type { CallOptions, CallOutcome, ProcedureCall } from "../index.js";

import {
  NeedsAuth,
  createHandler,
  httpLink,
  memoryIdempotency,
  mutation,
  procedure,
  procedureRoutes,
  rememberAnswers,
  sqlIdempotency,
} from "../index.js";

class NameTaken extends TaggedError("NameTaken")<{ readonly room: string; message?: string }> {}
class QuotaHit extends TaggedError("QuotaHit")<{ readonly used: number; message?: string }> {}

/**
 * The seam alone: a real socket between the handler and the link, and a `call` that answers by
 * hand — no mesh, because the mesh is not on trial.
 */
const routes = procedureRoutes({
  rooms: {
    reserve: mutation.handler(() => {
      throw new Error("the handler never runs: the call below answers");
    }),
    // served at a route of its own, with one field in the path
    find: procedure()
      .route({ method: "GET", path: "/buildings/{building}/rooms" })
      .input(z.object({ building: z.string(), floor: z.string().optional() }))
      .output(z.unknown())
      .authority(),
  },
});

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

describe("tagged errors across httpLink", () => {
  test("a declared failure revives as its class; an undeclared one keeps its tag", async () => {
    const { call } = answering((input) => {
      const { name } = named.parse(input);
      return {
        outcome: "refused",
        error:
          name === "over-quota"
            ? new QuotaHit({ used: 9, message: "quota" })
            : new NameTaken({ room: name, message: "already reserved" }),
      };
    });
    const server = Bun.serve({ port: 0, fetch: createHandler({ routes, call }) });
    try {
      const link = httpLink(`http://localhost:${server.port}`, { errors: [NameTaken] });

      const taken = await link("rooms.reserve", { name: "ward-3" });
      expect(taken.isErr()).toBe(true);
      const error = taken.match({ ok: () => undefined, err: (e) => e });
      expect(error instanceof NameTaken).toBe(true);
      expect(error instanceof NameTaken && error.room).toBe("ward-3");

      const foreign = await link("rooms.reserve", { name: "over-quota" });
      const kept = foreign.match({ ok: () => undefined, err: (e) => e });
      expect(kept !== undefined && "_tag" in kept && kept._tag).toBe("ForeignTagged");
    } finally {
      await server.stop(true);
    }
  });

  test("a failure nobody declared crosses as a code and no detail", async () => {
    const { call } = answering(() => ({
      outcome: "failed",
      error: new Error("connection string postgres://user:secret@db refused"),
    }));
    const handler = createHandler({ routes, call });
    const answered = await handler(
      new Request("http://host/rooms/reserve", { method: "POST", body: "{}" }),
    );
    expect(answered.status).toBe(500);
    expect(await answered.json()).toEqual({
      code: "UnhandledException",
      message: "the call failed",
    });
  });
});

describe("the routes, as createHandler serves them and httpLink calls them", () => {
  test("a GET carries its input in the query string and a {name} in the path; the path wins", async () => {
    const { asked, call } = answering((input) => ({ outcome: "answered", data: input }));
    const handler = createHandler({ routes, call });
    const server = Bun.serve({ port: 0, fetch: handler });
    try {
      const link = httpLink(`http://localhost:${server.port}`);
      const find = routes[1] ?? panic("the router has two procedures");
      const found = await link(
        "rooms.find",
        { building: "east wing", floor: "3" },
        { route: find },
      );
      expect(found.unwrap()).toEqual({ building: "east wing", floor: "3" });
      expect(asked.at(-1)?.name).toBe("rooms.find");

      // a browser, or the API docs, with no link in between
      const plain = await fetch(`http://localhost:${server.port}/buildings/annex/rooms?floor=1`);
      expect(await plain.json()).toEqual({ building: "annex", floor: "1" });
      // a field the path carries cannot be overridden from the query string
      const forged = await fetch(
        `http://localhost:${server.port}/buildings/annex/rooms?building=vault`,
      );
      expect(await forged.json()).toEqual({ building: "annex" });

      // a structured input cannot ride a query string, and the link says so before sending
      const nested = await link("rooms.find", { building: "b", floor: { n: 3 } }, { route: find });
      expect(nested).toMatchObject({ error: { _tag: "InputInvalid" } });
    } finally {
      await server.stop(true);
    }
  });

  test("a path no route has is a 404, and a body that is not JSON a 400", async () => {
    const { call } = answering(() => ({ outcome: "answered", data: 1 }));
    const handler = createHandler({ routes, call });
    const lost = await handler(new Request("http://host/nowhere", { method: "POST" }));
    expect(lost.status).toBe(404);
    expect(await lost.json()).toMatchObject({ code: "NoSuchProcedure" });
    // the right path under the wrong method is no route either
    expect((await handler(new Request("http://host/rooms/reserve"))).status).toBe(404);
    const garbled = await handler(
      new Request("http://host/rooms/reserve", { method: "POST", body: "{nope" }),
    );
    expect(garbled.status).toBe(400);
    expect(await garbled.json()).toMatchObject({ code: "InputInvalid" });
  });
});

describe("the caller, as the one-fetch handler learns it", () => {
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
    const server = Bun.serve({ port: 0, fetch: handler });
    try {
      const url = `http://localhost:${server.port}`;
      let token = "good";
      const link = httpLink(url, { headers: () => ({ authorization: `Bearer ${token}` }) });
      expect((await link("rooms.reserve", {})).unwrap()).toBe("ok");
      expect(asked.at(-1)?.options.caller).toEqual({
        account: "acct_1",
        role: "member",
        partitions: ["org:acme"],
      });

      // an expired session is a named failure, read per call from the same link
      token = "expired";
      const refused = await link("rooms.reserve", {});
      const error = refused.match({ ok: () => undefined, err: (e) => e });
      expect(error instanceof NeedsAuth && error.status).toBe(401);
      expect(asked).toHaveLength(1);

      expect((await httpLink(url)("rooms.reserve", {})).unwrap()).toBe("ok");
      expect(asked.at(-1)?.options.caller).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("a server nobody is listening on is AuthorityUnreachable, never NeedsAuth", async () => {
    const link = httpLink("http://127.0.0.1:1");
    const answered = await link("rooms.reserve", {});
    expect(answered).toMatchObject({ error: { _tag: "AuthorityUnreachable" } });
  });
});

describe("request ids and traces across httpLink", () => {
  test("the same id asked twice runs the body once and is answered from what was kept", async () => {
    let ran = 0;
    const counting = answering((input) => {
      ran += 1;
      return { outcome: "answered", data: { room: named.parse(input).name, nth: ran } };
    });
    const call = rememberAnswers(counting.call, memoryIdempotency());
    const server = Bun.serve({ port: 0, fetch: createHandler({ routes, call }) });
    try {
      const link = httpLink(`http://localhost:${server.port}`);
      const first = await link("rooms.reserve", { name: "ward-3" }, { requestId: "req-1" });
      const again = await link("rooms.reserve", { name: "ward-3" }, { requestId: "req-1" });
      expect(first.unwrap()).toEqual({ room: "ward-3", nth: 1 });
      expect(again.unwrap()).toEqual({ room: "ward-3", nth: 1 });
      expect(ran).toBe(1);

      // two in flight at once under one id: one body, both answered the same
      const [a, b] = await Promise.all([
        link("rooms.reserve", { name: "annex" }, { requestId: "req-2" }),
        link("rooms.reserve", { name: "annex" }, { requestId: "req-2" }),
      ]);
      expect(a.unwrap()).toEqual(b.unwrap());
      expect(ran).toBe(2);

      // no id, no memory: a fresh call runs
      expect((await link("rooms.reserve", { name: "annex" })).unwrap()).toEqual({
        room: "annex",
        nth: 3,
      });

      // the same store answers a host that calls by name, with no HTTP in between
      expect(await call("rooms.reserve", { name: "x" }, { requestId: "req-1" })).toEqual({
        outcome: "answered",
        data: { room: "ward-3", nth: 1 },
      });
    } finally {
      await server.stop(true);
    }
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

  test("the caller's trace rides the traceparent header to the call", async () => {
    const { asked, call } = answering(() => ({ outcome: "answered", data: null }));
    const server = Bun.serve({ port: 0, fetch: createHandler({ routes, call }) });
    try {
      const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
      const link = httpLink(`http://localhost:${server.port}`, { traceparent: () => traceparent });
      await link("rooms.reserve", {});
      expect(asked.at(-1)?.options.traceparent).toBe(traceparent);
      // a hook that answers something else sends nothing
      await httpLink(`http://localhost:${server.port}`, { traceparent: () => "junk" })(
        "rooms.reserve",
        {},
      );
      expect(asked.at(-1)?.options.traceparent).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });
});
