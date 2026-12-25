import { createMemoryEventStore } from "@syncmesh/engine";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { bytesToHex } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { accessPath } from "../access/http.js";
import { serverCallPath } from "../http.js";
import { createServer, sqlite } from "../index.js";
import { handlers, organization, procedures, schema, serverKey, startServer } from "./fixtures.js";

const HOST = "notes.example";
const HERE = `https://${HOST}`;
const ELSEWHERE = "https://evil.example";
const SECRET = bytesToHex(Uint8Array.from({ length: 32 }, (_, i) => 11 + i));

const openRoomStore = () =>
  Promise.resolve({
    store: createMemoryEventStore(),
    epoch: crypto.randomUUID(),
    release: () => undefined,
  });

/** A server whose sign-in is a cookie, as a browser's is: `session=ada` is Ada, an admin of acme. */
const start = (allowedOrigins?: readonly string[]) =>
  createServer({
    schema,
    procedures,
    handlers,
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    secret: SECRET,
    custody:
      allowedOrigins === undefined
        ? { openRoomStore }
        : { openRoomStore, posture: { allowedOrigins } },
    auth: {
      user: (request) => {
        const bearer = request.headers.get("authorization") === "Bearer ada-token";
        const cookie = (request.headers.get("cookie") ?? "").includes("session=ada");
        return bearer || cookie ? { id: "ada", name: "Ada" } : undefined;
      },
      memberships: () => [organization.membership("acme", "admin")],
      active: () => ({ organizationId: "acme" }),
    },
  });

interface Sent {
  readonly origin?: string;
  readonly type?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** A request as a browser sends it with the person's cookie: to this host, from a page at `origin`. */
const post = (path: string, body: Readonly<Record<string, string>>, sent: Sent = {}) => {
  const headers = new Headers({ host: HOST, cookie: "session=ada", ...sent.headers });
  headers.set("content-type", sent.type ?? "application/json");
  if (sent.origin !== undefined) headers.set("origin", sent.origin);
  return new Request(`${HERE}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
};

const ROUTE = "/organizations/acme/rooms";
const CALL = serverCallPath("/sync", "rooms.reserve");
const ACCESS = accessPath("/sync");

describe("a request another site's page makes with the person's cookie", () => {
  test("is refused at enrolment, at a `.server()` call and at an `.http` route, and runs nothing", async () => {
    const server = await start();
    const from = { origin: ELSEWHERE };
    for (const path of [ACCESS, CALL, ROUTE]) {
      const refused = await server.handler(post(path, { id: "r1", name: "Loft" }, from));
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: "OriginNotAllowed" });
      // a form needs no permission to post text: the content type changes nothing
      const asText = await server.handler(
        post(path, { id: "r1", name: "Loft" }, { ...from, type: "text/plain" }),
      );
      expect(asText.status).toBe(403);
    }
    // a page that cannot say where it is from (a sandboxed frame) says `null`
    expect(
      (await server.handler(post(ROUTE, { id: "r1", name: "Loft" }, { origin: "null" }))).status,
    ).toBe(403);
    const held = await server.$mesh.query?.('select count(*) from "rooms"');
    expect(held).toEqual([[0]]);
    await server.close();
  });

  test("the app's own page is answered, and so is a caller that is no page at all", async () => {
    const server = await start();
    const own = await server.handler(post(ROUTE, { id: "r1", name: "Loft" }, { origin: HERE }));
    expect(own.status).toBe(200);
    expect((await server.handler(post(ACCESS, {}, { origin: HERE }))).status).toBe(200);
    // a script holding a token sends no origin and no cookie
    const script = new Request(`${HERE}${ROUTE}`, {
      method: "POST",
      headers: { authorization: "Bearer ada-token", "content-type": "application/json" },
      body: JSON.stringify({ id: "r2", name: "Attic" }),
    });
    expect((await server.handler(script)).status).toBe(200);
    // a read is not refused by where its page is: another site cannot read the answer
    const read = new Request(`${HERE}${ROUTE}`, {
      headers: { host: HOST, cookie: "session=ada", origin: ELSEWHERE },
    });
    expect((await server.handler(read)).status).toBe(200);
    await server.close();
  });

  test("the origins the sync connection's door allows are the origins the routes allow", async () => {
    const PAGES = "https://app.notes.example";
    const server = await start([PAGES]);
    const knock = (origin: string) =>
      server.custody?.gate(
        new Request(`${HERE}/sync/organization:acme`, {
          headers: { host: HOST, cookie: "session=ada", origin },
        }),
        "organization:acme",
      );
    for (const [origin, admitted] of [
      [PAGES, true],
      [ELSEWHERE, false],
      // with a list, the host's own name is admitted only when it is on it: the door's rule
      [HERE, false],
    ] as const) {
      expect((await knock(origin)) === undefined).toBe(admitted);
      const routed = await server.handler(
        post(ROUTE, { id: `r-${origin}`, name: origin }, { origin }),
      );
      expect(routed.status === 200).toBe(admitted);
    }
    await server.close();
  });

  test("an origin is a scheme, a host and a port: the same host over plain HTTP is another site", async () => {
    const server = await start();
    const sent = (origin: string, headers: Readonly<Record<string, string>> = {}) =>
      server.handler(post(ROUTE, { id: crypto.randomUUID(), name: origin }, { origin, headers }));
    // a page somebody on the network served in this host's name, without TLS
    expect((await sent(`http://${HOST}`)).status).toBe(403);
    // the same host on another port is another origin too
    expect((await sent(`https://${HOST}:8443`)).status).toBe(403);
    expect((await sent(`https://sub.${HOST}`)).status).toBe(403);
    // the app's own page, with its default port said or left out
    expect((await sent(HERE)).status).toBe(200);
    expect((await sent(`https://${HOST}:443`)).status).toBe(200);
    // a forwarder in front says which scheme the request came in over, and it is believed
    expect((await sent(HERE, { "x-forwarded-proto": "https" })).status).toBe(200);
    expect((await sent(`http://${HOST}`, { "x-forwarded-proto": "https" })).status).toBe(403);
    expect((await sent(`http://${HOST}`, { forwarded: "for=10.0.0.1;proto=https" })).status).toBe(
      403,
    );
    await server.close();
  });

  test("a server that TLS ends in front of answers its own page, and not a plain-HTTP one of another port", async () => {
    const server = await start();
    // the request reaches the server as plain HTTP: whatever ended TLS said nothing of it
    const sent = (origin: string, host = HOST) =>
      server.handler(
        new Request(`http://${host}${ROUTE}`, {
          method: "POST",
          headers: { host, cookie: "session=ada", origin, "content-type": "application/json" },
          body: JSON.stringify({ id: crypto.randomUUID(), name: origin }),
        }),
      );
    expect((await sent(HERE)).status).toBe(200);
    expect((await sent(`http://${HOST}`)).status).toBe(200);
    expect((await sent(`http://${HOST}:8080`)).status).toBe(403);
    expect((await sent(`https://${HOST}`, `${HOST}:8080`)).status).toBe(403);
    await server.close();
  });

  test("the sync connection's door holds a socket to the same rule", async () => {
    const server = await start();
    const knock = (origin: string) =>
      server.custody?.gate(
        new Request(`${HERE}/sync/organization:acme`, {
          headers: { host: HOST, cookie: "session=ada", origin },
        }),
        "organization:acme",
      );
    expect(await knock(HERE)).toBeUndefined();
    expect((await knock(`http://${HOST}`))?.status).toBe(403);
    expect((await knock(`https://${HOST}:8443`))?.status).toBe(403);
    await server.close();
  });

  test("a body that does not say it is JSON is not read as JSON", async () => {
    const server = await start();
    const untyped = await server.handler(
      post(ROUTE, { id: "r9", name: "Shed" }, { type: "text/plain" }),
    );
    expect(untyped.status).toBe(415);
    expect(await untyped.json()).toMatchObject({ code: "InputInvalid" });
    // JSON under its own name, and under a name that ends in it
    const typed = await server.handler(
      post(ROUTE, { id: "r9", name: "Shed" }, { type: "application/json; charset=utf-8" }),
    );
    expect(typed.status).toBe(200);
    await server.close();
  });
});

describe("a server that reads no sign-in of its own", () => {
  /** A request as another site's page makes it: to this host, with whatever the browser holds. */
  const crossSite = (path: string, headers: Readonly<Record<string, string>> = {}) =>
    new Request(`${HERE}${path}`, {
      method: "POST",
      headers: { host: HOST, origin: ELSEWHERE, "content-type": "text/plain", ...headers },
      body: JSON.stringify({ id: crypto.randomUUID(), name: "Loft" }),
    });

  test("built the earlier way, with nothing that says who a request is from: it answers as it did", async () => {
    const server = await createServer({
      schema,
      procedures,
      handlers,
      identity: serverKey,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    });
    const answered = await server.handler(crossSite(ROUTE));
    // nobody is signed in on it, which is the procedure's answer and not the door's
    expect(answered.status).toBe(401);
    expect(await answered.json()).toMatchObject({ code: "SignedOut" });
    await server.close();
  });

  test("with the host's own `authenticate`: the door is the host's, as it was", async () => {
    const server = await startServer();
    const answered = await server.handler(crossSite(ROUTE, { "x-user": "Ada" }));
    expect(answered.status).toBe(200);
    await server.close();
  });
});
