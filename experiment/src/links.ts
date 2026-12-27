import type { Transport } from "@syncmesh/transport";
import type { LanNetwork, LanStream } from "@syncmesh/transports";

import { bleTransport } from "@syncmesh/ble";
import { virtualAir } from "@syncmesh/ble/testing";
import { relayTransport, webSocketDial } from "@syncmesh/relay";
import { Result } from "@syncmesh/result";
import { lan } from "@syncmesh/transports";
import { virtualLan } from "@syncmesh/transports/testing";

import type { createChangeLog } from "./change-log.js";
import type { Harm } from "./pipe.js";
import type { OwnRelay } from "./relay.js";

import { createCounted } from "./counted.js";
import { GONE_MS, createPipe, type Lane } from "./pipe.js";

/** One medium as each device has it, and what can be done to it while they run. */
export interface Medium {
  readonly name: string;
  /** Asked for again by a device whose app starts again. */
  readonly transport: (device: string, record: ReturnType<typeof createChangeLog>) => Transport;
  readonly harm: (how: Harm, half: (device: string) => boolean) => void;
  /** This device is out of reach of all others, or is back. Nobody is told. */
  readonly away: (device: string, isAway: boolean) => void;
}

/** What is open on a medium, to be ended with it. */
const createOpen = () => {
  const open = new Set<() => void>();
  return {
    add: (close: () => void): void => void open.add(close),
    end: (): void => {
      for (const close of open) close();
      open.clear();
    },
  };
};

/**
 * One end of a connection. Whoever closes it is told at once; the far side only where that still
 * arrives there, like anything else that is sent.
 */
const createEnd = (
  pass: Lane,
  under: {
    readonly close: () => void;
    readonly onClose: (listener: () => void) => () => void;
  },
) => {
  const told = new Set<() => void>();
  let isClosed = false;
  const closed = (): void => {
    if (isClosed) return;
    isClosed = true;
    for (const listener of told) listener();
  };
  under.onClose(closed);
  return {
    isClosed: (): boolean => isClosed,
    close: (): void => {
      if (isClosed) return;
      closed();
      void pass(1).then((there) => there && under.close());
    },
    onClose: (listener: () => void) => {
      told.add(listener);
      return () => void told.delete(listener);
    },
  };
};

/**
 * Bluetooth as phones have it: some 34 KB a second, in packets of 512 bytes.
 *
 * @param near Whom a device's radio reaches now; everybody, where nothing is said.
 */
export const bluetooth = (
  near: (device: string) => readonly string[] | undefined,
): Medium & {
  /** Asks again whom each device reaches: somebody moved. */
  readonly moved: () => void;
} => {
  const air = virtualAir(517);
  const pipe = createPipe(34_000, 0);
  const devices = new Set<string>();
  const absent = new Set<string>();
  const open = createOpen();
  let isOver = false;
  setInterval(() => air.readvertise(), 250);
  const reach = (device: string): readonly string[] | undefined =>
    isOver || absent.has(device) ? [] : near(device);
  const moved = (): void => {
    for (const device of devices) air.setReach(device, reach(device));
  };
  return {
    name: "bluetooth",
    moved,
    harm: (how, half) => {
      if (how === "cut") open.end();
      isOver = how === "cut" || how === "silent" || how === "returns";
      // the radio itself asks for each packet whether it arrived, so nothing is lost one way only
      if (!isOver && how !== "oneway") pipe.harm(how, half);
      moved();
      if (how !== "returns") return;
      setTimeout(() => {
        isOver = false;
        moved();
      }, GONE_MS);
    },
    away: (device, isAway) => {
      if (isAway) absent.add(device);
      else absent.delete(device);
      moved();
    },
    transport: (device) => {
      if (devices.has(device)) air.restartApp(device);
      devices.add(device);
      const radio = air.createRadio(device, reach(device));
      const pass = pipe.lane(device);
      return bleTransport({
        characteristicUuid: "c",
        name: "bluetooth",
        serviceUuid: "s",
        spreadMs: 0,
        radio: {
          ...radio,
          connect: async (to) => {
            const made = await radio.connect(to);
            open.add(() => void radio.disconnect(made.connectionId));
            return made;
          },
          setCharacteristicValue: async (service, characteristic, value, notify, to) => {
            if (await pass(value.length * 0.75))
              await radio.setCharacteristicValue(service, characteristic, value, notify, to);
          },
          write: async (connection, service, characteristic, value, type) => {
            if (await pass(value.length * 0.75))
              await radio.write(connection, service, characteristic, value, type);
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
  const open = createOpen();
  /** Whose address is whose. */
  const hosts = new Map<string, string>();
  return {
    name: "wifi",
    harm: (how, half) => {
      pipe.harm(how, half);
      if (how === "cut") open.end();
    },
    away: pipe.away,
    transport: (device) => {
      const own = network.createNetwork(device);
      const loud = pipe.lane(device);
      hosts.set(own.address().host, device);
      const through = (stream: LanStream): LanStream => {
        const pass = pipe.lane(device);
        const end = createEnd(pass, stream);
        open.add(stream.close);
        return {
          ...stream,
          ...end,
          onData: (listener) =>
            stream.onData((bytes) => {
              if (!end.isClosed() && !pipe.isAway(device)) listener(bytes);
            }),
          write: (bytes) => {
            if (end.isClosed()) throw new Error("this connection is closed");
            void pass(bytes.length).then((there) => there && Result.try(() => stream.write(bytes)));
          },
        };
      };
      const slow: LanNetwork = {
        ...own,
        announce: (bytes) => void loud(bytes.length).then((there) => there && own.announce(bytes)),
        dial: async (to) => {
          await pipe.dial(device, hosts.get(to.host));
          return through(await own.dial(to));
        },
        onAnnouncement: (listener) =>
          own.onAnnouncement((bytes, from) => {
            if (!pipe.isAway(device)) listener(bytes, from);
          }),
        onConnection: (listener) => own.onConnection((stream) => listener(through(stream))),
      };
      return lan({ id: "experiment", name: "wifi", network: slow });
    },
  };
};
/** The relay on the internet: as fast, and further away. */
export const internet = (relay: OwnRelay): Medium => {
  const { url } = relay;
  const pipe = createPipe(1_000_000, 40);
  const open = createOpen();
  return {
    name: "relay",
    harm: (how, half) => {
      if (how === "restarts" || how === "wiped") return void relay.restart(how === "restarts");
      pipe.harm(how, half);
      if (how === "cut") open.end();
    },
    away: pipe.away,
    transport: (device, record) =>
      relayTransport({
        name: "relay",
        dial: createCounted(async () => {
          await pipe.dial(device);
          const dialled = await webSocketDial(url)();
          open.add(dialled.close);
          const [up, down] = [pipe.lane(device), pipe.lane("the relay", device)];
          const end = createEnd(up, dialled);
          return {
            ...dialled,
            ...end,
            onFrame: (listener) =>
              dialled.onFrame(
                (frame) =>
                  void down(frame.length).then(
                    (there) => there && !end.isClosed() && listener(frame),
                  ),
              ),
            send: (frame) => {
              if (end.isClosed()) throw new Error("the relay socket is not open");
              void up(frame.length).then((there) => there && Result.try(() => dialled.send(frame)));
            },
          };
        }, record.relayed),
      }),
  };
};
