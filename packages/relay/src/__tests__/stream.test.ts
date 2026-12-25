import { afterAll, describe, expect, test } from "bun:test";

import type { RelayDial } from "../transport.js";

import { createFallbackDial } from "../fallback-dial.js";
import { createStreamDials } from "../stream-dial.js";
import { createStreamDoor } from "../stream-door.js";
import { createEnvelopeReader, encodeEnvelope, joinBytes } from "../stream-wire.js";
import { relayTransport } from "../transport.js";
import { memoryHost, peer, relayNoteBody, until, write } from "./fixtures.js";

/** A connection carried by plain HTTP (plan/api-redesign.md, D-21), over a real server. */
const stops: (() => void)[] = [];
afterAll(() => {
  for (const stop of stops) stop();
});

const serve = (posture = {}) => {
  const host = memoryHost({ posture });
  const door = createStreamDoor(host, { path: "/sync" });
  const seen: string[] = [];
  let lose = 0;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      seen.push(new URL(request.url).pathname);
      const answered = await door.take(request);
      // the request was acted on, and its answer never arrived
      if (lose > 0 && request.headers.has("x-syncmesh-part")) {
        lose -= 1;
        return new Response("lost", { status: 404 });
      }
      return answered ?? new Response("elsewhere", { status: 404 });
    },
  });
  stops.push(() => {
    door.close();
    void server.stop(true);
  });
  const url = `http://localhost:${String(server.port)}/sync/stream`;
  return { url, seen, loseAnswers: (count: number) => (lose = count) };
};

describe("a connection over plain HTTP", () => {
  test("two devices converge over it, and each device's rooms share one connection", async () => {
    const { url, seen } = serve();
    const [a, b] = [peer(40, "acct_a"), peer(80, "acct_b")];
    await write(a, "n1", "one");
    const [dialA, dialB] = [createStreamDials(url), createStreamDials(url)];
    const links = [
      { to: a, link: relayTransport({ dial: () => dialA("acme"), reconnectMs: 10 }) },
      { to: b, link: relayTransport({ dial: () => dialB("acme"), reconnectMs: 10 }) },
      { to: a, link: relayTransport({ dial: () => dialA("globex"), name: "g", reconnectMs: 10 }) },
    ];
    for (const { to, link } of links) await link.start(to.context);
    expect(await until(() => relayNoteBody(b, "n1") === "one")).toBe(true);
    await write(b, "n2", "two");
    expect(await until(() => relayNoteBody(a, "n2") === "two")).toBe(true);
    expect(seen.filter((path) => path === "/sync/stream")).toHaveLength(2);
    for (const { link } of links) await link.stop();
  });

  test("a request whose answer was lost is sent again and taken once", async () => {
    const { url, loseAnswers } = serve();
    const [a, b] = [peer(41, "acct_a"), peer(81, "acct_b")];
    const [dialA, dialB] = [createStreamDials(url), createStreamDials(url)];
    const ta = relayTransport({ dial: () => dialA("acme"), reconnectMs: 10 });
    const tb = relayTransport({ dial: () => dialB("acme"), reconnectMs: 10 });
    await ta.start(a.context);
    await tb.start(b.context);
    await ta.whenReady();
    loseAnswers(3);
    for (let n = 0; n < 5; n += 1) await write(a, `n${String(n)}`, "said once");
    expect(await until(() => relayNoteBody(b, "n4") === "said once")).toBe(true);
    await ta.stop();
    await tb.stop();
  });

  test("a room that would refuse a socket refuses this, with the server's reason", async () => {
    const { url } = serve({ rooms: ["acme"], announce: false });
    const refused = await createStreamDials(url)("globex").then(
      () => "let in",
      (cause: Error) => cause.message,
    );
    expect(refused).not.toBe("let in");
    expect(refused.length).toBeGreaterThan(0);
  });

  test("a page of another site is refused where a sign-in decides who joins", async () => {
    const { url } = serve({ verifyJoin: () => true });
    const from = (origin: string) =>
      createStreamDials(url, { headers: () => ({ origin }) })("acme").then(
        (dial) => (dial.close(), "let in"),
        () => "refused",
      );
    expect(await from("https://evil.example")).toBe("refused");
    expect(await from(new URL(url).origin)).toBe("let in");
  });
});

describe("the envelopes", () => {
  test("are read whole however the bytes are cut", () => {
    const sent = [encodeEnvelope(1, 7, Uint8Array.of(1, 2, 3)), encodeEnvelope(4, 65_535)];
    const whole = joinBytes(sent);
    for (let size = 1; size <= whole.byteLength; size += 1) {
      const read = createEnvelopeReader(100);
      const got = [];
      for (let at = 0; at < whole.byteLength; at += size)
        got.push(...read(whole.subarray(at, at + size)));
      expect(got).toEqual([
        { kind: 1, channel: 7, payload: Uint8Array.of(1, 2, 3) },
        { kind: 4, channel: 65_535, payload: new Uint8Array() },
      ]);
    }
  });

  test("one that says it is larger than may cross is refused by its length", () => {
    const read = createEnvelopeReader(2);
    expect(() => read(encodeEnvelope(1, 1, Uint8Array.of(1, 2, 3)).subarray(0, 7))).toThrow();
  });
});

describe("which of the two a device uses", () => {
  const dial = (): RelayDial => ({
    send: () => undefined,
    onFrame: () => () => undefined,
    onClose: () => () => undefined,
    close: () => undefined,
  });
  test("HTTP where a socket cannot open, and a socket again after a while", async () => {
    let clock = 0;
    let blocked = true;
    const tried: string[] = [];
    const dials = createFallbackDial({
      now: () => clock,
      socket: async () => {
        tried.push("socket");
        if (blocked) throw new Error("stripped");
        return dial();
      },
      stream: async () => (tried.push("stream"), dial()),
    });
    await dials.dial("acme");
    expect(dials.using()).toBe("stream");
    await dials.dial("globex");
    expect(tried).toEqual(["socket", "stream", "stream"]);
    blocked = false;
    clock = 6 * 60_000;
    await dials.dial("acme");
    expect(dials.using()).toBe("websocket");
  });

  test("nothing is concluded from a server nobody can reach", async () => {
    const down = async () => Promise.reject(new Error("down"));
    const dials = createFallbackDial({ socket: down, stream: down });
    expect(await dials.dial("acme").catch(() => "down")).toBe("down");
    expect(dials.using()).toBe("websocket");
  });
});
