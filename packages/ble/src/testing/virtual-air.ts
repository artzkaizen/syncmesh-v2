import { omitUndefined } from "@syncmesh/result";

import type {
  BleAdvertisement,
  BleRadio,
  BleSubscribers,
  BleValueChanged,
  BleWriteRequested,
} from "../radio.js";

import { base64ToBytes } from "../base64.js";
import { ATT_MAX_ATTRIBUTE_LENGTH } from "../radio.js";

/**
 * A virtual air: several radios that can actually hear each other.
 *
 * The fakes elsewhere in this package are one device with a test driving both sides of it. This
 * is the medium itself — advertisements reach every scanner on it, a dial reaches the device that
 * advertised, a write lands on that device as a write request, and a notification comes back to
 * whoever subscribed. That is enough for a real `bleTransport` to run against another real
 * `bleTransport`, which is the only way the dial rule, the fragmenting and the session handshake
 * are exercised together.
 *
 * Not a simulation of radio physics. Delivery is ordered and lossless unless a test says
 * otherwise, because the failures worth testing here are the protocol's, not the air's.
 */

/** What a device is putting in the air, or `undefined` when it is silent. */
interface Advertising {
  readonly localName?: string;
  readonly serviceDataBase64?: Readonly<Record<string, string>>;
}

interface Endpoint {
  readonly id: string;
  advertising: Advertising | undefined;
  scanning: boolean;
  readonly onScan: Set<(e: BleAdvertisement) => void>;
  readonly onValue: Set<(e: BleValueChanged) => void>;
  readonly onWrite: Set<(e: BleWriteRequested) => void>;
  readonly onSubscribers: Set<(e: BleSubscribers) => void>;
  readonly onConnection: Set<(e: { connectionId: string; state: string }) => void>;
  /** Centrals subscribed to this device's characteristic, by the connection they dialled on. */
  readonly subscribers: Set<string>;
}

/** One dialled connection: who dialled, who answered, and the id the dialler knows it by. */
interface Wire {
  readonly connectionId: string;
  readonly central: string;
  readonly peripheral: string;
}

export interface VirtualAir {
  /** A radio for one device; `reachable` limits its neighbours, for a chain rather than a room. */
  readonly createRadio: (id: string, reachable?: readonly string[]) => BleRadio;
  /**
   * The app on a device is killed: it hears nothing any more and has told nobody. The phone keeps
   * who had dialled it connected, as Android does.
   */
  readonly restartApp: (id: string) => void;
  /** Everything queued has been delivered and every fold has settled. */
  readonly settle: () => Promise<void>;
  /** The next `count` packets vanish after a successful send — a radio, not a socket. */
  readonly drop: (count: number) => void;
  /**
   * Which neighbours are in range, or `undefined` for everyone. Both ends must allow the pair.
   *
   * Range is not fixed at power-on. A device carried into the next room stops hearing the one it
   * was talking to, and the interesting question is what its transport does about that mid-session
   * rather than what it does when it starts out of range.
   */
  readonly setReach: (id: string, reachable?: readonly string[]) => void;
  /** The share of packets that vanish, 0 to 1 — interference, rather than a link going down. */
  readonly setLoss: (rate: number) => void;
  readonly connections: () => number;
  /**
   * Every advertiser puts its advertisement in the air again.
   *
   * **A real advertisement repeats and this one did not.** `startAdvertising` broadcast once, so a
   * scanner that was busy at that instant — holding a link it had not yet discovered was dead —
   * never heard the advertiser again, and a pair could not re-link without somebody restarting a
   * scan. On a handset the controller re-emits every fraction of a second, which is why a device
   * that hangs up a stale link finds its peer again moments later. Called by a test that lets time
   * pass, so the default behaviour of every existing test is unchanged.
   */
  readonly readvertise: () => void;
}

export interface AirOptions {
  /** Seeded, so a run that loses a packet at an awkward moment loses it again on replay. */
  readonly random?: () => number;
}

/** Whether one device is in range of another: nobody hears themselves, and no limit means everyone. */
const canHear = (
  reach: ReadonlyMap<string, readonly string[] | undefined>,
  listener: string,
  speaker: string,
): boolean => {
  if (listener === speaker) return false;
  const only = reach.get(listener);
  return only === undefined || only.includes(speaker);
};

const freshEndpoint = (id: string): Endpoint => ({
  id,
  advertising: undefined,
  scanning: false,
  onScan: new Set(),
  onValue: new Set(),
  onWrite: new Set(),
  onSubscribers: new Set(),
  onConnection: new Set(),
  subscribers: new Set(),
});

const sub = <T>(set: Set<T>, cb: T) => {
  set.add(cb);
  return () => void set.delete(cb);
};

/** Whether Android would refuse it, whatever the packets of this air hold. */
const isTooLong = (value: string): boolean =>
  base64ToBytes(value).unwrapOr(new Uint8Array(0)).length > ATT_MAX_ATTRIBUTE_LENGTH;

/** An app that is gone hears nothing, says nothing, and has nobody subscribed to it. */
const killApp = (gone: Endpoint): void => {
  const { onScan, onValue, onWrite, onSubscribers, onConnection, subscribers } = gone;
  for (const each of [onScan, onValue, onWrite, onSubscribers, onConnection, subscribers])
    each.clear();
  Object.assign(gone, { advertising: undefined, scanning: false });
};

/** Who listens to a device now, all of them, as a platform reports it. */
const tellSubscribers = (to: Endpoint, wires: ReadonlyMap<string, Wire>, mtu: number): void => {
  const centralIds = [...to.subscribers].flatMap((each) => wires.get(each)?.central ?? []);
  const event: BleSubscribers = {
    characteristicUuid: "",
    centralIds: [...new Set(centralIds)],
    maximumUpdateValueLength: mtu - 3,
  };
  to.onSubscribers.forEach((cb) => cb(event));
};

export function virtualAir(mtu = 185, options: AirOptions = {}): VirtualAir {
  const endpoints = new Map<string, Endpoint>();
  const reach = new Map<string, readonly string[] | undefined>();
  const wires = new Map<string, Wire>();
  let nextConnection = 0;
  let inFlight: Promise<void> = Promise.resolve();
  let dropping = 0;
  let loss = 0;
  const random = options.random ?? Math.random;

  const endpoint = (id: string): Endpoint => {
    const held = endpoints.get(id);
    if (held !== undefined) return held;
    const fresh = freshEndpoint(id);
    endpoints.set(id, fresh);
    return fresh;
  };

  const hears = (listener: string, speaker: string): boolean => canHear(reach, listener, speaker);

  // A connected exchange needs both directions, including the radio's acknowledgement.
  const inRange = (a: string, b: string) => hears(a, b) && hears(b, a);

  /** Delivery is a turn later, as a radio's is; a packet that "left" has not arrived yet. */
  const later = (deliver: () => void): void => {
    if (dropping > 0) {
      dropping -= 1;
      return;
    }
    if (loss > 0 && random() < loss) return;
    inFlight = inFlight.then(() => deliver());
  };

  /** A packet can be lost before it leaves or while queued. Range returning never replays it. */
  const over = (wire: Wire, deliver: () => void) => {
    if (!inRange(wire.central, wire.peripheral)) return;
    later(() => {
      if (wires.has(wire.connectionId) && inRange(wire.central, wire.peripheral)) deliver();
    });
  };

  const broadcast = (from: Endpoint): void => {
    if (from.advertising === undefined) return;
    for (const to of endpoints.values()) {
      if (!to.scanning || !inRange(to.id, from.id)) continue;
      const advert: BleAdvertisement = { peripheralId: from.id, ...from.advertising };
      later(() => {
        if (to.scanning && inRange(to.id, from.id)) to.onScan.forEach((cb) => cb(advert));
      });
    }
  };

  return {
    connections: () => wires.size,
    readvertise: () => endpoints.forEach(broadcast),
    drop: (count) => void (dropping = count),
    setReach: (id, reachable) => void reach.set(id, reachable),
    setLoss: (rate) => void (loss = rate),
    restartApp: (id) => killApp(endpoint(id)),
    settle: async () => {
      for (let round = 0; round < 12; round += 1) {
        await inFlight;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    createRadio: (id, reachable) => {
      reach.set(id, reachable);
      const self = endpoint(id);
      return {
        startAdvertising: (options) => {
          const { localName, serviceDataBase64 } = options;
          self.advertising = omitUndefined({ localName, serviceDataBase64 });
          broadcast(self);
          return Promise.resolve();
        },
        stopAdvertising: () => {
          self.advertising = undefined;
          return Promise.resolve();
        },
        publishServices: () => Promise.resolve(),
        unpublishServices: () => Promise.resolve(),
        startScan: () => {
          self.scanning = true;
          // whatever is already in the air, not only what is advertised from now on
          for (const other of endpoints.values()) if (inRange(id, other.id)) broadcast(other);
          return Promise.resolve();
        },
        stopScan: () => {
          self.scanning = false;
          return Promise.resolve();
        },
        connect: (peripheralId) => {
          if (!inRange(id, peripheralId)) return Promise.reject(new Error("out of range"));
          const connectionId = `${id}->${peripheralId}#${nextConnection++}`;
          const wire = { connectionId, central: id, peripheral: peripheralId };
          wires.set(connectionId, wire);
          const target = endpoint(peripheralId);
          over(wire, () =>
            target.onConnection.forEach((cb) => cb({ connectionId, state: "connected" })),
          );
          return Promise.resolve({ connectionId, mtu });
        },
        disconnect: (connectionId) => {
          const wire = wires.get(connectionId);
          wires.delete(connectionId);
          if (wire !== undefined) {
            const target = endpoint(wire.peripheral);
            target.subscribers.delete(connectionId);
            // a radio in range hears the hanging up; one that is not finds out by the silence
            if (inRange(id, target.id)) later(() => tellSubscribers(target, wires, mtu));
          }
          return Promise.resolve();
        },
        refuse: async (centralId) =>
          wires.forEach(({ central, connectionId: each }) => {
            if (central === centralId) self.subscribers.delete(each);
          }),
        discoverServices: () => Promise.resolve(),
        subscribe: (connectionId) => {
          const wire = wires.get(connectionId);
          if (wire === undefined) return Promise.reject(new Error("no such connection"));
          if (!inRange(wire.central, wire.peripheral))
            return Promise.reject(new Error("out of range"));
          const target = endpoint(wire.peripheral);
          target.subscribers.add(connectionId);
          over(wire, () => tellSubscribers(target, wires, mtu));
          return Promise.resolve();
        },
        requestMtu: (_connectionId, asked) => Promise.resolve(Math.min(asked, mtu)),
        write: (connectionId, _service, characteristicUuid, valueBase64) => {
          if (isTooLong(valueBase64)) return Promise.reject(new Error("the value is too long"));
          const wire = wires.get(connectionId);
          if (wire === undefined) return Promise.reject(new Error("no such connection"));
          const target = endpoint(wire.peripheral);
          const refused = inRange(id, target.id) && !target.subscribers.has(connectionId);
          if (refused) return Promise.reject(new Error("writing is not permitted"));
          // the dialled end is told which central wrote, which is how it names the peer
          const event = { characteristicUuid, valueBase64, centralId: wire.central };
          over(wire, () => target.onWrite.forEach((cb) => cb(event)));
          return Promise.resolve();
        },
        setCharacteristicValue: (_service, characteristicUuid, valueBase64, _notify, to) => {
          if (isTooLong(valueBase64)) return Promise.reject(new Error("the value is too long"));
          // a notification goes to every central subscribed to *this* device, or those it names
          for (const connectionId of self.subscribers) {
            const wire = wires.get(connectionId);
            if (wire === undefined || to?.includes(wire.central) === false) continue;
            const central = endpoint(wire.central);
            const event: BleValueChanged = { connectionId, characteristicUuid, valueBase64 };
            over(wire, () => central.onValue.forEach((cb) => cb(event)));
          }
          return Promise.resolve();
        },
        onScanResult: (cb) => sub(self.onScan, cb),
        onConnectionStateChanged: (cb) => sub(self.onConnection, cb),
        onCharacteristicValueChanged: (cb) => sub(self.onValue, cb),
        onCharacteristicWriteRequested: (cb) => sub(self.onWrite, cb),
        onSubscribersChanged: (cb) => sub(self.onSubscribers, cb),
      };
    },
  };
}
