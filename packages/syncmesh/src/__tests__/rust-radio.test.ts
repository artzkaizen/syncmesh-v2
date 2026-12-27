import { createTransport } from "@syncmesh/transport";
import { dlopen } from "bun:ffi";
import { describe, expect, test } from "bun:test";

import { twoPhones } from "./two-phones.js";

/**
 * A radio driver in Rust under a whole client. It is built by hand, so this runs only when told
 * where it is: `cargo build --release` in `plan/tool/demo-radio`, then
 * `RADIO=…/libdemo_radio.dylib bun test rust-radio`.
 */
const path = process.env["RADIO"];

const openDriver = (library: string, port: number) => {
  const native = dlopen(library, {
    radio_open: { args: ["u16"], returns: "ptr" },
    radio_send: { args: ["ptr", "u16", "ptr", "usize"], returns: "bool" },
    radio_take: { args: ["ptr", "ptr", "usize"], returns: "usize" },
    radio_noise: { args: ["ptr", "u32"], returns: "void" },
    radio_close: { args: ["ptr"], returns: "void" },
  }).symbols;
  const radio = native.radio_open(port);
  const room = new Uint8Array(1 << 20);
  const view = new DataView(room.buffer);
  return {
    send: (to: number, bytes: Uint8Array): void => {
      if (!native.radio_send(radio, to, bytes, bytes.length)) throw new Error("the radio is full");
    },
    /** Everything that came in, taken in one crossing: a crossing per packet is what is slow. */
    onPacket: (told: (from: number, bytes: Uint8Array) => void): (() => void) => {
      const poll = setInterval(() => {
        const end = Number(native.radio_take(radio, room, room.length));
        for (let at = 0; at < end; at += 4 + view.getUint16(at + 2, true))
          told(view.getUint16(at, true), room.slice(at + 4, at + 4 + view.getUint16(at + 2, true)));
      }, 1);
      return () => clearInterval(poll);
    },
    noise: (perThousand: number): void => native.radio_noise(radio, perThousand),
    close: (): void => native.radio_close(radio),
  };
};

const [BEACON, BYTES] = [0, 1] as const;
const packet = (kind: number, bytes: Uint8Array): Uint8Array => new Uint8Array([kind, ...bytes]);

/** All a developer writes for it. */
const demoRadio = (radio: ReturnType<typeof openDriver>, others: readonly number[]) =>
  createTransport({
    name: "demo-radio",
    open: (medium) => {
      const links = new Map<number, ReturnType<typeof medium.link>>();
      const connect = (to: number) => {
        const link = medium.link({ send: (bytes) => radio.send(to, packet(BYTES, bytes)) });
        links.set(to, link);
        return link;
      };
      const off = radio.onPacket((from, bytes) => {
        const body = bytes.subarray(1);
        if (bytes[0] === BEACON) medium.found(body, () => connect(from));
        else (links.get(from) ?? connect(from)).received(body);
      });
      const beacon = setInterval(() => {
        for (const to of others) radio.send(to, packet(BEACON, medium.announcement));
      }, 200);
      return () => {
        clearInterval(beacon);
        off();
        radio.close();
      };
    },
  });

describe.skipIf(path === undefined)("a radio written in Rust", () => {
  test("a file and a note cross it with one packet in five lost", async () => {
    const [here, there] = [41_000, 41_001].map((port) => openDriver(path ?? "", port));
    if (here === undefined || there === undefined) throw new Error("no radio");
    for (const radio of [here, there]) radio.noise(200);
    const phones = await twoPhones(10_000_000);
    await phones.add([demoRadio(here, [41_001]), demoRadio(there, [41_000])]);
    await phones.reached(0.1);
    expect(await phones.note("n2")).toBeLessThan(2000);
    expect(await phones.here()).toBeLessThan(15_000);
    await phones.close();
  }, 30_000);
});
