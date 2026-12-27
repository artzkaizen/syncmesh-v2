import { createMemoryEventStore } from "@syncmesh/engine";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { describe, expect, test } from "bun:test";

import { accessPath } from "../access/http.js";
import { createServer, devAuth, noteRemoteAddress, sqlite } from "../index.js";
import { schema } from "./fixtures.js";

const dev = devAuth({ id: "dev" });

/** A request as a mount hands it on: sent to `host`, from the socket address the mount noted. */
const sent = (
  host: string,
  from: string | undefined,
  headers: Readonly<Record<string, string>> = {},
) => {
  const request = new Request(`http://${host}/sync/access`, { method: "POST", headers });
  noteRemoteAddress(request, from);
  return request;
};

const answered = async (request: Request): Promise<boolean> =>
  ((await dev.user(request)) ?? undefined) !== undefined;

describe("devAuth() answers only requests from the same machine", () => {
  test("a loopback socket and a loopback host are answered", async () => {
    expect(await answered(sent("localhost:4320", "127.0.0.1"))).toBe(true);
    expect(await answered(sent("127.0.0.1:4320", "::1"))).toBe(true);
    expect(await answered(sent("[::1]:4320", "::ffff:127.0.0.1"))).toBe(true);
  });

  test("with no address noted by a mount, nobody is answered, whatever the host says", async () => {
    // the host is the request's own claim: another machine sends `Host: localhost` as easily
    expect(await answered(sent("localhost:4320", undefined))).toBe(false);
    expect(await answered(sent("127.0.0.1", undefined))).toBe(false);
  });

  test("another machine's socket is refused, and so is a host that is not this machine", async () => {
    expect(await answered(sent("localhost:4320", "203.0.113.9"))).toBe(false);
    // a page on another machine reaching a dev server that listens on the network, or a name
    // another site pointed at 127.0.0.1
    expect(await answered(sent("192.168.1.20:5173", "127.0.0.1"))).toBe(false);
    expect(await answered(sent("notes.example", "127.0.0.1"))).toBe(false);
  });

  test("behind a forwarder, every machine it names has to be this one", async () => {
    const through = (forwarded: Readonly<Record<string, string>>) =>
      answered(sent("localhost:5173", "127.0.0.1", forwarded));
    expect(await through({ "x-forwarded-for": "127.0.0.1" })).toBe(true);
    expect(await through({ "x-forwarded-for": "::1, 127.0.0.1" })).toBe(true);
    expect(await through({ forwarded: 'for="[::1]:51234";proto=http, for=127.0.0.1' })).toBe(true);
    expect(await through({ "x-forwarded-for": "192.168.1.31" })).toBe(false);
    // what the far end wrote itself is in front of what the forwarder added
    expect(await through({ "x-forwarded-for": "127.0.0.1, 192.168.1.31" })).toBe(false);
    expect(await through({ forwarded: "for=192.168.1.31" })).toBe(false);
    expect(await through({ forwarded: "for=unknown" })).toBe(false);
    expect(await through({ forwarded: "by=127.0.0.1" })).toBe(false);
    expect(await through({ "x-forwarded-for": "" })).toBe(false);
  });
});

describe("devAuth() behind each way a server is served", () => {
  const start = () =>
    createServer({
      schema,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      secret: "5a".repeat(32),
      custody: {
        openRoomStore: () =>
          Promise.resolve({
            store: createMemoryEventStore(),
            epoch: crypto.randomUUID(),
            release: () => undefined,
          }),
      },
      auth: devAuth({ id: "dev", name: "Dev" }),
    });
  const who = () => new Request(accessPath("http://localhost:4320/sync"), { method: "POST" });

  test("`server.handler` handed a bare request answers nobody", async () => {
    const server = await start();
    expect((await server.handler(who())).status).toBe(401);
    await server.close();
  });

  test("`server.fetch` handed Bun's server reads the socket's own address", async () => {
    const server = await start();
    const bun = (address: string) => ({ upgrade: () => false, requestIP: () => ({ address }) });
    expect((await server.fetch(who(), bun("127.0.0.1")))?.status).toBe(200);
    expect((await server.fetch(who(), bun("203.0.113.9")))?.status).toBe(401);
    // with no server handed in there is no address to read
    expect((await server.fetch(who())).status).toBe(401);
    await server.close();
  });
});
