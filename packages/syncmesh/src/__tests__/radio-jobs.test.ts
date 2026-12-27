import type { Battery, Phone, PhoneState } from "@syncmesh/client";
import type { RadioCosts } from "@syncmesh/transport";

import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { airTransport, createAir } from "@syncmesh/transport/test-fixtures";
import { hotspot } from "@syncmesh/transports";
import { virtualHotspot } from "@syncmesh/transports/testing";
import { describe, expect, test } from "bun:test";

import { phone } from "./two-phones.js";

const crew = { organizationId: "crew" };
/** As the bench would have measured a radio that was made to wait. */
const CHEAP: RadioCosts = { wait: 5, look: 60, linked: 3, send: 80, raiseMs: 500 };

type Client = ReturnType<typeof phone>;
const until = async (holds: () => boolean | Promise<boolean>): Promise<number> => {
  const began = performance.now();
  while (!(await holds())) await Bun.sleep(10);
  return performance.now() - began;
};
const has = (client: Client, id: string) => async () =>
  (await client.api.list(crew)).unwrap().data.some((note) => note.id === id);

/** Two phones, each with a radio that waits cheaply and is slow, and one that is dear and fast. */
const meet = (
  options: { readonly phone?: Phone; readonly battery?: Battery } = {},
  had = bunSqliteDriver(":memory:"),
) => {
  const [slow, fast] = [createAir(0, 400_000), createAir(0, 200_000_000)];
  const sides = [1, 2].map((me) => ({
    waits: airTransport(slow, me, { capacity: 400_000 }, { name: "waits", costs: CHEAP }),
    carries: airTransport(fast, me, {}, { name: "carries", onlyOnOrOff: true }),
  }));
  const [one, two] = sides.map(({ waits, carries }, at) =>
    phone([waits.transport, carries.transport], at === 0 ? had : bunSqliteDriver(":memory:"), {
      battery: "save",
      ...options,
    }),
  );
  if (one === undefined || two === undefined) throw new Error("two phones");
  const file = async (bytes: number) => {
    const data = new Uint8Array(bytes);
    for (let at = 0; at < bytes; at += 65_536)
      crypto.getRandomValues(data.subarray(at, at + 65_536));
    const photo = (await one.files.put(new Blob([data]))).unwrap();
    (await one.api.add({ ...crew, id: `file ${bytes}`, photo })).unwrap();
    return () => two.files["~standing"](photo).status === "here";
  };
  return {
    slow,
    fast,
    sides,
    one,
    two,
    file,
    close: () => Promise.all([one.close(), two.close()]),
  };
};

describe("each radio has its own job", () => {
  test.concurrent("a note goes over the one that waits, and the dear one is never switched on", async () => {
    const { one, two, sides, close } = meet();
    (await one.api.add({ ...crew, id: "n1" })).unwrap();
    await until(has(two, "n1"));
    await Bun.sleep(500);
    expect(sides.map(({ carries }) => carries.opened())).toEqual([0, 0]);
    // a search that has a reason ends, and it waits
    await until(() => sides.every(({ waits }) => waits.searched.at(-1) === "wait"));
    await close();
  }, 20_000);

  test.concurrent("a big file has both switched on, and off again once it is here", async () => {
    const { fast, sides, file, close } = meet();
    const here = await file(4_000_000);
    // over the slow one alone it is eighty seconds
    expect(await until(here)).toBeLessThan(10_000);
    expect(sides.map(({ carries }) => carries.opened())).toEqual([1, 1]);
    await until(() => fast.radios.size === 0);
    await close();
  }, 30_000);

  test.concurrent("many notes have them switched on as well", async () => {
    const had = { ...bunSqliteDriver(":memory:"), close: () => Promise.resolve() };
    const before = phone([], had);
    for (let at = 0; at < 5000; at += 1)
      (await before.api.add({ ...crew, id: `n${String(at)}` })).unwrap();
    await before.close();
    const { two, sides, close } = meet({ battery: "balanced" }, had);
    const count = async () => (await two.api.list(crew)).unwrap().data.length;
    // over the slow one alone it is some twenty seconds
    expect(await until(async () => (await count()) === 5000)).toBeLessThan(10_000);
    expect(sides.map(({ carries }) => carries.opened())).toEqual([1, 1]);
    await close();
  }, 40_000);

  test.concurrent("in the background it keeps until the app is opened", async () => {
    let state: PhoneState = { charging: false, saver: false, inFront: false };
    const listeners = new Set<() => void>();
    const own: Phone = {
      get: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const { sides, file, close } = meet({ phone: own });
    const here = await file(3_000_000);
    await Bun.sleep(3000);
    expect(sides.map(({ carries }) => carries.opened())).toEqual([0, 0]);
    state = { ...state, inFront: true };
    for (const listener of listeners) listener();
    await until(here);
    await close();
  }, 30_000);
});

/** An Android phone and an iPhone with slow Bluetooth between them, and a hotspot for what is big. */
const pair = (options: { readonly refuses?: boolean; readonly behind?: Phone } = {}) => {
  const slow = createAir(0, 400_000);
  const networks = virtualHotspot();
  const [android, iPhone] = [true, false].map((canHost, at) => {
    const port = networks.createPhone(canHost);
    const refusing = { ...port, join: () => Promise.reject(new Error("the owner said no")) };
    return phone(
      [
        airTransport(slow, at, { capacity: 400_000 }, { name: "waits", costs: CHEAP }).transport,
        hotspot(options.refuses === true ? refusing : port),
      ],
      bunSqliteDriver(":memory:"),
      { battery: "save", ...(!canHost && options.behind && { phone: options.behind }) },
    );
  });
  if (android === undefined || iPhone === undefined) throw new Error("two phones");
  const send = async (from: Client, to: Client) => {
    const photo = (await from.files.put(new Blob([new Uint8Array(4_000_000).fill(7)]))).unwrap();
    (await from.api.add({ ...crew, id: "file", photo })).unwrap();
    await until(has(to, "file"));
    return {
      /** Its owner taps the file, and looks at it until it is there. */
      wanted: () => to.files["~follow"](photo, () => undefined),
      here: () => to.files["~standing"](photo).status === "here",
      standing: () => to.files["~standing"](photo),
    };
  };
  return {
    networks,
    android,
    iPhone,
    send,
    close: () => Promise.all([android.close(), iPhone.close()]),
  };
};

describe("a hotspot, which a phone asks its owner about", () => {
  test.concurrent("an iPhone joins the network the Android phone opens for it", async () => {
    const { networks, android, iPhone, send, close } = pair();
    const file = await send(android, iPhone);
    file.wanted();
    // over the slow one alone it is eighty seconds
    expect(await until(file.here)).toBeLessThan(12_000);
    expect(networks.joined()).toBe(1);
    await until(() => networks.open() === 0);
    await close();
  }, 30_000);

  test.concurrent("an Android phone opens it by itself where the iPhone cannot", async () => {
    const { networks, android, iPhone, send, close } = pair();
    const file = await send(iPhone, android);
    file.wanted();
    expect(await until(file.here)).toBeLessThan(12_000);
    expect(networks.joined()).toBe(1);
    await until(() => networks.open() === 0);
    await close();
  }, 30_000);

  test.concurrent("nobody is asked for a file they do not wait for", async () => {
    const { networks, android, iPhone, send, close } = pair();
    await send(android, iPhone);
    await Bun.sleep(3000);
    expect(networks.opened()).toBe(0);
    await close();
  }, 30_000);

  test.concurrent("nor where the app is not open to see it", async () => {
    const away: PhoneState = { charging: true, saver: false, inFront: false };
    const behind: Phone = { get: () => away, subscribe: () => () => undefined };
    const { networks, android, iPhone, send, close } = pair({ behind });
    const file = await send(iPhone, android);
    file.wanted();
    await until(() => networks.opened() === 1);
    // the iPhone says so, and what was opened for it is not left open
    expect(await until(() => networks.open() === 0)).toBeLessThan(2000);
    expect(networks.joined()).toBe(0);
    await close();
  }, 30_000);

  test.concurrent("a network whose invitation is refused is closed at once", async () => {
    const { networks, android, iPhone, send, close } = pair({ refuses: true });
    const file = await send(android, iPhone);
    file.wanted();
    await until(() => networks.opened() === 1);
    expect(await until(() => networks.open() === 0)).toBeLessThan(2000);
    await Bun.sleep(1000);
    expect(networks.opened()).toBe(1);
    await close();
  }, 30_000);

  test.concurrent("a file a person waits for comes over the slow radio, and stops when they leave", async () => {
    const { networks, android, iPhone, send, close } = pair({ refuses: true });
    const file = await send(android, iPhone);
    const share = () => file.standing().progress;
    await Bun.sleep(500);
    expect(share()).toBe(0);
    const leave = file.wanted();
    await until(() => share() > 0.03);
    leave();
    await until(() => file.standing().status === "slow-link");
    const left = share();
    await Bun.sleep(1500);
    expect(share()).toBeCloseTo(left, 1);
    expect(networks.joined()).toBe(0);
    await close();
  }, 30_000);
});
