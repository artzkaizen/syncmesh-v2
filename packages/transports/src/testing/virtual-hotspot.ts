import type { ByteStream } from "@syncmesh/transport";

import type { HotspotPort, Place } from "../hotspot.js";

/** One end of a socket between two devices of a test, which keeps what comes until it is read. */
const createEnd = (send: (bytes: Uint8Array) => void, end: () => void) => {
  const readers = new Set<(bytes: Uint8Array) => void>();
  const closers = new Set<() => void>();
  let early: Uint8Array[] = [];
  const stream: ByteStream = {
    write: send,
    onData: (reader) => {
      readers.add(reader);
      const waiting = early;
      early = [];
      for (const bytes of waiting) reader(bytes);
      return () => void readers.delete(reader);
    },
    onClose: (closer) => {
      closers.add(closer);
      return () => void closers.delete(closer);
    },
    close: end,
  };
  return {
    stream,
    arrive: (bytes: Uint8Array): void => {
      if (readers.size === 0) early.push(bytes);
      for (const reader of readers) reader(bytes);
    },
    over: (): void => {
      for (const closer of closers) closer();
    },
  };
};

/** Phones that can open a network, or join one by its name and password, as real ones do. */
export function virtualHotspot() {
  const open = new Map<
    string,
    { readonly passphrase: string; readonly welcome: (stream: ByteStream) => void }
  >();
  let [made, joined] = [0, 0];
  const socket = () => {
    let closed = false;
    const later = (deliver: () => void): void => void setTimeout(() => closed || deliver(), 1);
    const close = (): void => {
      if (closed) return;
      closed = true;
      near.over();
      far.over();
    };
    const near: ReturnType<typeof createEnd> = createEnd((bytes) => {
      const copy = Uint8Array.from(bytes);
      later(() => far.arrive(copy));
    }, close);
    const far: ReturnType<typeof createEnd> = createEnd((bytes) => {
      const copy = Uint8Array.from(bytes);
      later(() => near.arrive(copy));
    }, close);
    return [near.stream, far.stream] as const;
  };
  return {
    /** How many networks are open now, how many ever were, and how often one was joined. */
    open: () => open.size,
    opened: () => made,
    joined: () => joined,
    /** @param canHost `false` for an iPhone, which lets no app open one. */
    createPhone: (canHost: boolean): HotspotPort => {
      const listeners = new Set<(stream: ByteStream) => void>();
      const mine = new Set<ByteStream>();
      let ssid: string | undefined;
      const keep = (stream: ByteStream): ByteStream => {
        mine.add(stream);
        return stream;
      };
      return {
        supports: () => ({ host: canHost, join: true }),
        host: () => {
          made += 1;
          ssid = `AndroidShare_${String(made)}`;
          const passphrase = crypto.randomUUID().slice(0, 15);
          open.set(ssid, {
            passphrase,
            welcome: (stream) => {
              keep(stream);
              for (const listener of listeners) listener(stream);
            },
          });
          return Promise.resolve({
            ssid,
            passphrase,
            hosts: ["192.168.43.1"],
            port: 40_000 + made,
          });
        },
        join: (place: Place) => {
          const network = open.get(place.ssid);
          if (network?.passphrase !== place.passphrase)
            return Promise.reject(new Error("the network was not joined"));
          joined += 1;
          const [here, there] = socket();
          network.welcome(there);
          return Promise.resolve(keep(here));
        },
        onConnection: (listener) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
        stop: () => {
          if (ssid !== undefined) open.delete(ssid);
          ssid = undefined;
          for (const stream of mine) stream.close();
          mine.clear();
          return Promise.resolve();
        },
      };
    },
  };
}
