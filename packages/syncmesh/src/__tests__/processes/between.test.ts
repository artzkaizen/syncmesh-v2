import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";

import type { Served, World } from "./world.js";

import { sealQuestion } from "../../processes/sealed.js";
import { PG, createWorld, until } from "./world.js";

/**
 * What passes between two processes, asked by somebody who is neither: the address a process
 * answers the others at is on the app's own port, where anybody can reach it.
 */
const PASSED = "/sync/process";
const post = (served: Served, body: Uint8Array | string) =>
  fetch(`${served.base}${PASSED}`, {
    method: "POST",
    // SAFETY: a test's own bytes, over a plain `ArrayBuffer`
    body: body as Uint8Array<ArrayBuffer>,
  });
const revoke = { question: "access", sent: { change: "revoke", user: "ada", device: undefined } };

describe.if(PG !== "")("an outsider at the address the processes use", () => {
  let world: World;
  let owner: Served;
  let other: Served;
  beforeAll(async () => {
    world = await createWorld();
    owner = await world.start();
    other = await world.start();
    await world.member("ada");
  }, 60_000);
  afterAll(() => world.close(), 60_000);

  const reads = async (served: Served) =>
    (
      await fetch(`${served.base}/api/organizations/acme/notes`, {
        headers: { authorization: "Bearer ada" },
      })
    ).status;
  const ownerKey = async () => {
    const [row] = await world.sql`SELECT key FROM syncmesh.owner`;
    return String(row?.key);
  };

  test("with no key, or another's, is told only that it is not for them", async () => {
    const forged = [
      JSON.stringify(revoke),
      new Uint8Array(),
      new Uint8Array(200).fill(7),
      sealQuestion("ab".repeat(32), revoke).bytes,
    ];
    for (const served of [owner, other])
      for (const body of forged) {
        const answered = await post(served, body);
        expect([answered.status, await answered.text()]).toEqual([421, ""]);
      }
    expect([await reads(owner), await reads(other)]).toEqual([200, 200]);
  });

  test("with a message it overheard, cannot send it again or anywhere else", async () => {
    const listing = {
      question: "api",
      sent: {
        path: "notes.list",
        input: { organizationId: "acme" },
        as: undefined,
        rehearse: false,
      },
    };
    const { bytes } = sealQuestion(await ownerKey(), listing);
    // a process that does not run sync answers nobody, even its own
    expect((await post(other, bytes)).status).toBe(421);
    const first = await post(owner, bytes);
    expect(first.status).toBe(200);
    // what came back is sealed too
    expect(new TextDecoder().decode(await first.arrayBuffer())).not.toContain("answered");
    expect((await post(owner, bytes)).status).toBe(421);
    expect(
      await until(() => owner.log.some((e) => e.message?.includes("sent before") === true)),
    ).toBe(true);
    // changed on the way, it does not open
    const changed = sealQuestion(await ownerKey(), listing).bytes;
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    expect((await post(owner, changed)).status).toBe(421);
  });

  test("cannot open a socket as a process would, for a room it was not let into", async () => {
    const dial = (header: Record<string, string>) =>
      new Promise((resolve) => {
        const url = `${owner.base.replace("http", "ws")}/sync/organization:acme`;
        const socket: WebSocket = Reflect.construct(WebSocket, [url, { headers: header }]);
        socket.addEventListener("open", () => {
          socket.close();
          resolve("opened");
        });
        socket.addEventListener("error", () => resolve("refused"));
      });
    const key = await ownerKey();
    const sealed = (under: string, room: string) => ({
      "x-syncmesh-process": Buffer.from(sealQuestion(under, room).bytes).toString("base64"),
    });
    expect(await dial({})).toBe("refused");
    expect(await dial({ "x-syncmesh-process": "AAAA" })).toBe("refused");
    expect(await dial(sealed("ab".repeat(32), "organization:acme"))).toBe("refused");
    expect(await dial(sealed(key, "organization:other"))).toBe("refused");
    const own = sealed(key, "organization:acme");
    expect(await dial(own)).toBe("opened");
    expect(await dial(own)).toBe("refused");
  });
});

/** This machine's own address on a network, which a request to it does not come from as loopback. */
const lan = Object.values(networkInterfaces())
  .flatMap((each) => each ?? [])
  .find((each) => each.family === "IPv4" && !each.internal)?.address;

describe.if(PG !== "")("devAuth() through another process", () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
    await world.start({ env: { DRILL_DEV: "1" } });
    await world.start({ env: { DRILL_DEV: "1" } });
  }, 60_000);
  afterAll(() => world.close(), 60_000);

  test("answers this machine and no other, whichever process is asked", async () => {
    const asked = async (host: string, port: number, headers: Record<string, string> = {}) =>
      (await fetch(`http://${host}:${String(port)}/api/organizations/acme/notes`, { headers }))
        .status;
    const seen = await Promise.all(
      world.processes.map(async ({ port }) => ({
        here: await asked("127.0.0.1", port),
        // another machine's request that came through a proxy on this one
        proxied: await asked("127.0.0.1", port, { "x-forwarded-for": "203.0.113.9" }),
        named: await asked("127.0.0.1", port, { host: "notes.example" }),
        // asked over the network: the far end of the socket is not this machine's loopback. The
        // question between the processes does come from loopback, and that is not who is asking
        network: lan === undefined ? 401 : await asked(lan, port),
      })),
    );
    expect(seen[0]).toEqual({ here: 200, proxied: 401, named: 401, network: 401 });
    expect(seen[1]).toEqual(seen[0]);
  });
});
