import type { LanStream } from "@syncmesh/transports";

/**
 * Many phones at once, each a whole client over the real Bluetooth transport, in one simulated air.
 *
 *   bun src/__tests__/crowd.ts <phones> <room|street|wifi> [links per phone]
 *
 * In a room everybody hears everybody. In a street a phone hears the ones up to three places away.
 * On one Wi-Fi they all announce themselves on it, and link over sockets.
 */
import { bleTransport } from "@syncmesh/ble";
import { virtualAir } from "@syncmesh/ble/testing";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { unbundled } from "@syncmesh/transport";
import { lan } from "@syncmesh/transports";
import { virtualLan } from "@syncmesh/transports/testing";

import { phone } from "./two-phones.js";

const [count = "20", place = "room", most = "4"] = process.argv.slice(2);
const N = Number(count);
const LINKS = Number(most);
const crew = { organizationId: "crew" };
const ids = Array.from({ length: N }, (_, at) => `phone-${String(at)}`);
const near = (at: number) =>
  place === "room" ? undefined : ids.filter((_, other) => Math.abs(other - at) <= 3);

const kinds = new Map<string, { n: number; bytes: number }>();
const NAMES = [
  "grant",
  "ask",
  "cursors",
  "event",
  "presence",
  "digest",
  "snapshot",
  "receipt",
  "routes",
  "refusal",
  "withheld",
  "answer",
  "version",
  "file",
  "alive",
  "bundle",
  "moved",
];
if (process.env["KINDS"] !== undefined)
  Object.assign(globalThis, {
    __seal: (_key: Uint8Array, frame: Uint8Array) => {
      const parts = unbundled(frame);
      for (const part of parts) {
        const name = NAMES[part[1] ?? 0] ?? "?";
        const held = kinds.get(name) ?? { n: 0, bytes: 0 };
        kinds.set(name, { n: held.n + 1, bytes: held.bytes + part.length });
      }
    },
  });
const air = virtualAir(517);
const sent = { packets: 0, bytes: 0, dials: 0 };
const weigh = (value: string): void => {
  sent.packets += 1;
  sent.bytes += (value.length * 3) / 4;
};
const why = new Map<string, number>();
const network = virtualLan();
/** One end of a socket, with what goes over it counted. */
const weighed = (stream: LanStream): LanStream => ({
  ...stream,
  write: (bytes) => {
    sent.packets += 1;
    sent.bytes += bytes.length;
    return stream.write(bytes);
  },
});
const overWifi = (id: string) => {
  const own = network.createNetwork(id);
  return lan({
    id: "crew",
    maxLinks: LINKS,
    network: {
      ...own,
      dial: async (to) => {
        sent.dials += 1;
        return weighed(await own.dial(to));
      },
      onConnection: (listener) => own.onConnection((stream) => listener(weighed(stream))),
    },
  });
};
const phones = ids.map((id, at) => {
  if (place === "wifi") return phone([overWifi(id)], bunSqliteDriver(":memory:"));
  const radio = air.createRadio(id, near(at));
  const transport = bleTransport({
    characteristicUuid: "c",
    group: "crew",
    maxLinks: LINKS,
    radio: {
      ...radio,
      connect: (to) => {
        sent.dials += 1;
        return radio.connect(to);
      },
      setCharacteristicValue: (service, characteristic, value, notify, to) => {
        weigh(value);
        return radio.setCharacteristicValue(service, characteristic, value, notify, to);
      },
      write: (connection, service, characteristic, value, type) => {
        weigh(value);
        return radio.write(connection, service, characteristic, value, type);
      },
    },
    serviceUuid: "s",
  });
  transport.onLinkEvent?.((event) => {
    const key = `${event.kind} ${(event.why ?? "").replace(/phone-\d+|[0-9a-f]{8,}/g, "…")}`;
    why.set(key, (why.get(key) ?? 0) + 1);
  });
  return phone([transport], bunSqliteDriver(":memory:"));
});
const beat = setInterval(() => air.readvertise(), 250);

const names = () => phones.map((each) => each.devices.get().map(({ device }) => device));
const spread = (values: readonly number[]): string => {
  const sorted = [...values].sort((a, b) => a - b);
  return `${String(sorted[0])}..${String(sorted[Math.floor(sorted.length / 2)])}..${String(sorted.at(-1))}`;
};
const until = async (holds: () => boolean | Promise<boolean>, longest: number): Promise<number> => {
  const began = performance.now();
  while (!(await holds()) && performance.now() - began < longest) await Bun.sleep(50);
  return Math.round(performance.now() - began);
};
const holding = async (id: string): Promise<number> => {
  let have = 0;
  for (const each of phones)
    if ((await each.api.list(crew)).unwrap().data.some((note) => note.id === id)) have += 1;
  return have;
};
const say = (line: string): void => console.log(line);
const mark = () => ({ ...sent });
const since = (from: typeof sent): string => {
  const list = [...kinds].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 7);
  const text = list
    .map(([k, v]) => `${k} ${String(v.n)}/${String(Math.round(v.bytes / 1024))}K`)
    .join(", ");
  kinds.clear();
  return `${totals(from)}${text === "" ? "" : `\n    ${text}`}`;
};
const totals = (from: typeof sent): string =>
  `${String(sent.packets - from.packets)} packets, ${String(Math.round((sent.bytes - from.bytes) / 1024))} KB, ${String(sent.dials - from.dials)} dials`;

say(`${count} phones, ${place}, at most ${most} links each`);
let from = mark();
const linked = await until(() => names().every((list) => list.length > 0), 40_000);
say(
  `everybody has somebody after ${String(linked)} ms; links each ${spread(names().map((l) => l.length))}; ${since(from)}`,
);
await Bun.sleep(3000);
say(`3 s later: links each ${spread(names().map((l) => l.length))}`);
from = mark();
(await phones[0]!.api.add({ ...crew, id: "one" })).unwrap();
const one = await until(async () => (await holding("one")) === N, 30_000);
say(
  `one note: ${String(await holding("one"))} of ${count} have it after ${String(one)} ms; ${since(from)}`,
);
from = mark();
await Bun.sleep(5000);
say(`5 s with nothing to do: links ${spread(names().map((l) => l.length))}; ${since(from)}`);
from = mark();
for (const [at, each] of phones.entries())
  (await each.api.add({ ...crew, id: `all-${String(at)}` })).unwrap();
const total = async () =>
  await Promise.all(phones.map(async (each) => (await each.api.list(crew)).unwrap().data.length));
const all = await until(async () => (await total()).every((n) => n === N + 1), 40_000);
say(
  `a note from everybody: each holds ${spread(await total())} of ${String(N + 1)} after ${String(all)} ms; ${since(from)}`,
);
say(
  [...why]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, n]) => `  ${String(n)} × ${k}`)
    .join("\n"),
);
clearInterval(beat);
process.exit(0);
