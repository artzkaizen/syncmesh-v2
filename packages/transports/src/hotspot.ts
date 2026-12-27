import type { ByteStream, Transport, Unsubscribe } from "@syncmesh/transport";

import { createTransport } from "@syncmesh/transport";
import { decodeCbor, encodeCbor, isSafeNonNegative, isString } from "@syncmesh/wire";

/** What it takes to join a network another phone opened. */
export interface Place {
  readonly ssid: string;
  readonly passphrase: string;
  /** Where the phone that opened it may be reached on it. */
  readonly hosts: readonly string[];
  readonly port: number;
}

/** The hotspot of a phone, as this transport needs it. */
export interface HotspotPort {
  /** An iPhone joins one, and lets no app open one. */
  readonly supports: () => { readonly host: boolean; readonly join: boolean };
  readonly host: () => Promise<Place>;
  /** Joins, which the owner of the phone is asked about, and connects to the one that opened it. */
  readonly join: (place: Place) => Promise<ByteStream>;
  /** Somebody joined what this phone opened, and connected. */
  readonly onConnection: (listener: (stream: ByteStream) => void) => Unsubscribe;
  readonly stop: () => Promise<void>;
}

const writePlace = ({ ssid, passphrase, hosts, port }: Place): Uint8Array =>
  encodeCbor([ssid, passphrase, [...hosts], port]);

/** The place an invitation names; nothing for one that names none. */
const readPlace = (invitation: Uint8Array): Place | undefined => {
  const parts = decodeCbor(invitation).unwrapOr(undefined);
  if (!Array.isArray(parts)) return undefined;
  const [ssid, passphrase, hosts, port] = parts;
  if (!isString(ssid) || !isString(passphrase) || !isSafeNonNegative(port)) return undefined;
  if (!Array.isArray(hosts) || !hosts.every(isString)) return undefined;
  return { ssid, passphrase, hosts, port };
};

/**
 * A network one phone opens and the other joins, for something big between two phones that share no
 * faster radio: an iPhone and an Android phone. It is never up by itself. Its name and password
 * travel over a link the two have already, which is encrypted, and are new each time.
 */
export const hotspot = (port: HotspotPort, name = "hotspot"): Transport => {
  /** Sockets that came before the mesh had this radio open: joining and opening go on at once. */
  let early: ByteStream[] = [];
  let use: ((stream: ByteStream) => void) | undefined;
  const take = (stream: ByteStream): void => {
    if (use === undefined) early.push(stream);
    else use(stream);
  };
  const can = port.supports();
  return createTransport({
    name,
    asksOwner: true,
    open: (medium) => {
      // there is nobody to look for: it is opened, or joined, or nothing
      medium.onSearch(() => undefined);
      use = (stream) => {
        const link = medium.link({ stream: true, send: stream.write, close: stream.close });
        stream.onData(link.received);
        stream.onClose(link.closed);
      };
      const off = port.onConnection(take);
      for (const stream of early.splice(0)) use(stream);
      return () => {
        off();
        use = undefined;
        early = [];
        void port.stop();
      };
    },
    ...(can.host && {
      host: async () => {
        const place = await port.host();
        return { invitation: writePlace(place), close: () => void port.stop() };
      },
    }),
    ...(can.join && {
      join: async (invitation: Uint8Array) => {
        const place = readPlace(invitation);
        if (place === undefined) return undefined;
        const stream = await port.join(place);
        take(stream);
        return () => void port.stop();
      },
    }),
  });
};
