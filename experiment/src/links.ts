import type { RelayDial } from "@syncmesh/relay";
import type { Transport } from "@syncmesh/transport";
import type { LanNetwork, LanStream } from "@syncmesh/transports";

import { bleTransport } from "@syncmesh/ble";
import { virtualAir } from "@syncmesh/ble/testing";
import { relayTransport, webSocketDial } from "@syncmesh/relay";
import { lan } from "@syncmesh/transports";
import { virtualLan } from "@syncmesh/transports/testing";

import type { createChangeLog } from "./change-log.js";

import { createCounted } from "./counted.js";

/** What is done to a link: it ends and says so, it ends and nobody is told, or it gets ever slower. */
export type Harm = "cut" | "silent" | "worse";

/** One medium as each device has it, and what can be done to it while they run. */
export interface Medium {
  readonly name: string;
  readonly transport: (device: string, record: ReturnType<typeof createChangeLog>) => Transport;
  readonly harm: (how: Harm) => void;
}

const SLOWEST = 60;
/** What carries bytes one after the other at some speed, and loses them once it is `silent`. */
const createPipe = (bytesPerSecond: number, delayMs: number) => {
  let speed = bytesPerSecond;
  let isSilent = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** One for each direction: what a device sends waits for what it sent before. */
  const lane = () => {
    let free = 0;
    return async (bytes: number): Promise<boolean> => {
      const now = performance.now();
      free = Math.max(free, now) + (bytes * 1000) / speed;
      await Bun.sleep(free - now + delayMs);
      return !isSilent;
    };
  };
  return {
    lane,
    silence: (): void => void (isSilent = true),
    /** Half as fast every second, down to next to nothing. */
    worsen: (): void => {
      timer ??= setInterval(() => {
        speed = Math.max(SLOWEST, speed / 2);
        if (speed === SLOWEST) clearInterval(timer);
      }, 1000);
    },
  };
};

/**
 * Bluetooth as phones have it: some 34 KB a second, in packets of 512 bytes.
 *
 * @param near Whom a device's radio reaches; everybody, where nothing is said.
 */
export const bluetooth = (near?: (device: string) => readonly string[] | undefined): Medium => {
  const air = virtualAir(517);
  const pipe = createPipe(34_000, 0);
  const devices: string[] = [];
  const hangUps: (() => void)[] = [];
  const beat = setInterval(() => air.readvertise(), 250);
  const apart = (): void => {
    clearInterval(beat);
    for (const device of devices) air.setReach(device, []);
  };
  return {
    name: "bluetooth",
    harm: (how) => {
      if (how === "worse") return pipe.worsen();
      if (how === "cut") for (const hangUp of hangUps) hangUp();
      apart();
    },
    transport: (device) => {
      devices.push(device);
      const radio = air.createRadio(device, near?.(device));
      const pass = pipe.lane();
      return bleTransport({
        characteristicUuid: "c",
        name: "bluetooth",
        serviceUuid: "s",
        spreadMs: 0,
        radio: {
          ...radio,
          connect: async (to) => {
            const made = await radio.connect(to);
            hangUps.push(() => void radio.disconnect(made.connectionId));
            return made;
          },
          setCharacteristicValue: async (service, characteristic, value, notify, to) => {
            await pass(value.length * 0.75);
            return radio.setCharacteristicValue(service, characteristic, value, notify, to);
          },
          write: async (connection, service, characteristic, value, type) => {
            await pass(value.length * 0.75);
            return radio.write(connection, service, characteristic, value, type);
          },
        },
      });
    },
  };
};

/** A local network: a megabyte a second. */
export const wifi = (): Medium => {
  const network = virtualLan();
  const pipe = createPipe(1_000_000, 3);
  const streams = new Set<LanStream>();
  let isOver = false;
  const through = (stream: LanStream): LanStream => {
    streams.add(stream);
    const pass = pipe.lane();
    return {
      ...stream,
      write: (bytes) => void pass(bytes.length).then((arrives) => arrives && stream.write(bytes)),
    };
  };
  return {
    name: "wifi",
    harm: (how) => {
      if (how === "worse") return pipe.worsen();
      isOver = true;
      pipe.silence();
      if (how === "cut") for (const stream of streams) stream.close();
    },
    transport: (device) => {
      const own = network.createNetwork(device);
      const slow: LanNetwork = {
        ...own,
        dial: async (to) => {
          if (isOver) throw new Error("there is no such network any more");
          return through(await own.dial(to));
        },
        onConnection: (listener) => own.onConnection((stream) => listener(through(stream))),
      };
      return lan({ id: "experiment", name: "wifi", network: slow });
    },
  };
};

/** The relay on the internet: as fast, and further away. */
export const internet = (url: string): Medium => {
  const pipe = createPipe(1_000_000, 40);
  const open = new Set<RelayDial>();
  let isOver = false;
  return {
    name: "relay",
    harm: (how) => {
      if (how === "worse") return pipe.worsen();
      isOver = true;
      pipe.silence();
      if (how === "cut") for (const dialled of open) dialled.close();
    },
    transport: (_device, record) =>
      relayTransport({
        name: "relay",
        dial: createCounted(async () => {
          if (isOver) throw new Error("the relay is not in reach");
          const dialled = await webSocketDial(url)();
          open.add(dialled);
          const [up, down] = [pipe.lane(), pipe.lane()];
          return {
            ...dialled,
            onFrame: (listener) =>
              dialled.onFrame(
                (frame) => void down(frame.length).then((there) => there && listener(frame)),
              ),
            send: (frame) => void up(frame.length).then((there) => there && dialled.send(frame)),
          };
        }, record.relayed),
      }),
  };
};
