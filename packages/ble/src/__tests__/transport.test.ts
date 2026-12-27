import type { Peer } from "@syncmesh/transport/test-fixtures";

import { HELLO, SEALED } from "@syncmesh/transport";
import { peer } from "@syncmesh/transport/test-fixtures";
import { describe, expect, test } from "bun:test";

import type {
  BleAdvertisement,
  BleRadio,
  BleSubscribers,
  BleValueChanged,
  BleWriteRequested,
} from "../radio.js";

import { advertisement, peerHint } from "../advert.js";
import { base64ToBytes } from "../base64.js";
import { HEADER_BYTES } from "../fragment.js";
import { LINK_TAG_BYTES } from "../link.js";
import { virtualAir } from "../testing/index.js";
import { bleTransport } from "../transport.js";

const SERVICE = "19d74c40-95d0-4b3c-a4a3-d4a8c8bdfe01";
const CHAR = "19d74c41-95d0-4b3c-a4a3-d4a8c8bdfe01";

/**
 * A radio that records what a device did, and lets a test deliver events to it. Two of these
 * wired together are two phones: one advertises, the other scans and sees it.
 */
const fake = () => {
  const advertised: string[] = [];
  const scans: string[] = [];
  const writes: { connectionId: string; value: string }[] = [];
  const notifies: string[] = [];
  const connected: string[] = [];
  let published = 0;
  const on = {
    adapter: new Set<(state: string) => void>(),
    scan: new Set<(e: BleAdvertisement) => void>(),
    value: new Set<(e: BleValueChanged) => void>(),
    write: new Set<(e: BleWriteRequested) => void>(),
    subscribers: new Set<(e: BleSubscribers) => void>(),
    connection: new Set<(e: { connectionId: string; state: string }) => void>(),
  };
  const sub = <T>(set: Set<T>, cb: T) => {
    set.add(cb);
    return () => void set.delete(cb);
  };
  const radio: BleRadio = {
    startAdvertising: (o) => {
      advertised.push(o.localName ?? "");
      return Promise.resolve();
    },
    stopAdvertising: () => Promise.resolve(),
    publishServices: () => {
      published += 1;
      return Promise.resolve();
    },
    unpublishServices: () => Promise.resolve(),
    startScan: (o) => {
      scans.push(o?.serviceUuids?.[0] ?? "");
      return Promise.resolve();
    },
    stopScan: () => Promise.resolve(),
    connect: (peripheralId) => {
      connected.push(peripheralId);
      return Promise.resolve({ connectionId: `conn-${peripheralId}`, mtu: 185 });
    },
    disconnect: () => Promise.resolve(),
    discoverServices: () => Promise.resolve(),
    subscribe: () => Promise.resolve(),
    write: (connectionId, _s, _c, value) => {
      writes.push({ connectionId, value });
      return Promise.resolve();
    },
    setCharacteristicValue: (_s, _c, value) => {
      notifies.push(value);
      return Promise.resolve();
    },
    requestMtu: (_c, mtu) => Promise.resolve(mtu),
    onScanResult: (cb) => sub(on.scan, cb),
    onConnectionStateChanged: (cb) => sub(on.connection, cb),
    onCharacteristicValueChanged: (cb) => sub(on.value, cb),
    onCharacteristicWriteRequested: (cb) => sub(on.write, cb),
    onSubscribersChanged: (cb) => sub(on.subscribers, cb),
    onAdapterStateChanged: (cb) => sub(on.adapter, cb),
  };
  return {
    radio,
    advertised,
    scans,
    writes,
    notifies,
    connected,
    published: () => published,
    saw: (e: BleAdvertisement) => on.scan.forEach((cb) => cb(e)),
    wrote: (e: BleWriteRequested) => on.write.forEach((cb) => cb(e)),
    notified: (e: BleValueChanged) => on.value.forEach((cb) => cb(e)),
    dropped: (connectionId: string) =>
      on.connection.forEach((cb) => cb({ connectionId, state: "disconnected" })),
    /** The adapter itself moving — Bluetooth toggled in Control Centre, or permission answered. */
    adapterBecomes: (state: string) => on.adapter.forEach((cb) => cb(state)),
  };
};

/** Two granted devices with real engines — `attach` builds a real bridge, so a stub will not do. */
const LOWER = peer(40, "acct_a");
const HIGHER = peer(41, "acct_b");
const lowerFirst = peerHint(LOWER.identity.peerId) < peerHint(HIGHER.identity.peerId);
const [small, large] = lowerFirst ? [LOWER, HIGHER] : [HIGHER, LOWER];

const salt = () => new Uint8Array(2);
/** What a device is called in the air, under the salt of these tests. */
const airName = (who: Peer): string =>
  advertisement(who.identity.peerId, SERVICE, { salt: salt() }).localName;

const start = async (radio: BleRadio, who: Peer) => {
  const transport = bleTransport({
    spreadMs: 0,
    radio,
    serviceUuid: SERVICE,
    characteristicUuid: CHAR,
    salt,
  });
  await transport.start(who.context);
  return transport;
};

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the BLE transport", () => {
  test("opens both roles: publishes, advertises its hint, and scans for the service", async () => {
    const radio = fake();
    await start(radio.radio, small);
    expect(radio.published()).toBe(1);
    expect(radio.advertised).toEqual([airName(small)]);
    expect(radio.scans).toEqual([SERVICE]);
  });

  test("exactly one end dials, and it is the smaller hint", async () => {
    const lower = fake();
    await start(lower.radio, small);
    lower.saw({ peripheralId: "phone-b", localName: airName(large) });
    await settle();
    expect(lower.connected).toEqual(["phone-b"]);

    const higher = fake();
    await start(higher.radio, large);
    higher.saw({ peripheralId: "phone-a", localName: airName(small) });
    await settle();
    // it waits to be written to instead; dialling as well is the deadlock the rule prevents
    expect(higher.connected).toEqual([]);
  });

  test("alone for long, it dials though it is the other's turn: that one may not be able to", async () => {
    const higher = fake();
    const transport = bleTransport({
      spreadMs: 0,
      tickMs: 20,
      radio: higher.radio,
      serviceUuid: SERVICE,
      characteristicUuid: CHAR,
      salt,
    });
    await transport.start(large.context);
    const saw = () => higher.saw({ peripheralId: "phone-a", localName: airName(small) });
    saw();
    await settle();
    expect(higher.connected).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    saw();
    await settle();
    expect(higher.connected).toEqual(["phone-a"]);
    await transport.stop();
  });

  test("listens once, though it is woken or restarted while it still opens", async () => {
    const radio = fake();
    const publishing = Promise.withResolvers<void>();
    const slow = { ...radio.radio, publishServices: () => publishing.promise };
    const names = { serviceUuid: SERVICE, characteristicUuid: CHAR, salt };
    const transport = bleTransport({ spreadMs: 0, radio: slow, ...names });
    const opened = transport.start(small.context);
    transport.wake?.();
    radio.adapterBecomes("poweredOff");
    radio.adapterBecomes("poweredOn");
    await settle();
    publishing.resolve();
    await opened;
    await settle();
    radio.saw({ peripheralId: "phone-b", localName: airName(large) });
    await settle();
    expect(radio.connected).toEqual(["phone-b"]);
  });

  test("opened with Bluetooth off, it says so, and opens once it is on", async () => {
    const radio = fake();
    let state = "poweredOff";
    const transport = bleTransport({
      spreadMs: 0,
      radio: { ...radio.radio, state: async () => state },
      serviceUuid: SERVICE,
      characteristicUuid: CHAR,
    });
    await transport.start(small.context);
    expect(transport.condition?.()).toBe("radio-off");
    expect(radio.published()).toBe(0);
    state = "poweredOn";
    radio.adapterBecomes("poweredOn");
    await settle();
    expect(transport.condition?.()).toBe("ok");
    expect(radio.published()).toBe(1);
    expect(radio.scans).toEqual([SERVICE]);
  });

  test("its own advertisement coming back is not a peer", async () => {
    const radio = fake();
    await start(radio.radio, small);
    radio.saw({ peripheralId: "myself", localName: airName(small) });
    await settle();
    expect(radio.connected).toEqual([]);
  });

  test("a device seen repeatedly is dialled once, not once per advertisement", async () => {
    const radio = fake();
    await start(radio.radio, small);
    for (let i = 0; i < 5; i += 1)
      radio.saw({ peripheralId: "phone-b", localName: airName(large) });
    await settle();
    expect(radio.connected).toEqual(["phone-b"]);
  });

  test("a dialled link writes; a dialled-into link notifies", async () => {
    const dialler = fake();
    await start(dialler.radio, small);
    dialler.saw({ peripheralId: "phone-b", localName: airName(large) });
    await settle();
    // the bridge sends its grants and cursors the moment a link attaches
    expect(dialler.writes.length).toBeGreaterThan(0);
    expect(dialler.notifies).toEqual([]);

    const dialled = fake();
    await start(dialled.radio, large);
    dialled.wrote({
      characteristicUuid: CHAR,
      valueBase64: "AAAAAQAAAAE=",
      centralId: peerHint(small.identity.peerId),
    });
    await settle();
    expect(dialled.notifies.length).toBeGreaterThan(0);
    expect(dialled.writes).toEqual([]);
  });

  test("a dropped connection closes the link rather than leaving it half-open", async () => {
    const radio = fake();
    await start(radio.radio, small);
    radio.saw({ peripheralId: "phone-b", localName: airName(large) });
    await settle();
    const before = radio.writes.length;

    radio.dropped("conn-phone-b");
    await settle();
    // and the same peer advertising again is dialled afresh rather than written to on a dead link
    radio.saw({ peripheralId: "phone-b", localName: airName(large) });
    await settle();
    expect(radio.connected).toEqual(["phone-b", "phone-b"]);
    expect(radio.writes.length).toBeGreaterThan(before);
  });

  test("what goes on the air is a hello and then ciphertext, never a readable frame", async () => {
    const radio = fake();
    await start(radio.radio, small);
    radio.saw({ peripheralId: "phone-b", localName: airName(large) });
    await settle();

    // the negotiated MTU leaves room for a whole handshake frame, so one packet is one frame
    const kinds = radio.writes.map(
      (w) => base64ToBytes(w.value).unwrap()[LINK_TAG_BYTES + HEADER_BYTES],
    );
    expect(kinds[0]).toBe(HELLO);
    // the bridge's grants and cursors are held until the session opens, so nothing else is bare
    expect(kinds.slice(1).every((kind) => kind === SEALED || kind === undefined)).toBe(true);
  });

  test("someone else's advertisement is ignored entirely", async () => {
    const radio = fake();
    await start(radio.radio, small);
    radio.saw({ peripheralId: "headphones", localName: "AirPods" });
    await settle();
    expect(radio.connected).toEqual([]);
  });
});

/**
 * The radio itself going away and coming back, which is not a link ending.
 *
 * Found on two phones: Bluetooth toggled off and on again, and neither device ever saw the other
 * until the app was relaunched. Nothing in the session layer notices, because from its point of
 * view no peer disconnected — the medium stopped existing, and the OS tore down scanning and
 * advertising underneath it. It is the same shape as a Wi-Fi drop abandoning a socket rather than
 * closing it, and it went unnoticed for the same reason: no test asked the question.
 */
describe("a radio that is switched off and on", () => {
  test("publishes, advertises and scans again once the adapter returns", async () => {
    const radio = fake();
    await start(radio.radio, small);
    expect(radio.published()).toBe(1);
    expect(radio.scans).toEqual([SERVICE]);

    radio.adapterBecomes("poweredOff");
    radio.adapterBecomes("poweredOn");
    await settle();
    await settle();

    // discovery was re-established rather than left torn down: a second publish and a second scan
    expect(radio.published()).toBe(2);
    expect(radio.scans).toEqual([SERVICE, SERVICE]);
    expect(radio.advertised).toEqual([airName(small), airName(small)]);
  });

  test("does nothing on the first poweredOn, which `open` is already handling", async () => {
    const radio = fake();
    await start(radio.radio, small);

    // the adapter settling into `poweredOn` for the first time is `open`'s own work arriving, not
    // a recovery — restarting the transport from inside its own open would be a loop
    radio.adapterBecomes("poweredOn");
    await settle();
    expect(radio.published()).toBe(1);
    expect(radio.scans).toEqual([SERVICE]);
  });

  test("whoever hears of a link opening or ending already reads whom it reaches", async () => {
    const air = virtualAir();
    const [mine, theirs] = [small, large].map((who, at) => ({
      who,
      transport: bleTransport({
        spreadMs: 0,
        characteristicUuid: CHAR,
        radio: air.createRadio(`phone-${String(at)}`),
        serviceUuid: SERVICE,
      }),
    }));
    const read: (readonly [kind: string, reached: readonly string[]])[] = [];
    mine?.transport.onLinkEvent?.(({ kind }) =>
      read.push([kind, [...(mine.transport.reaches?.() ?? [])]]),
    );
    for (const end of [mine, theirs]) await end?.transport.start(end.who.context);
    await air.settle();
    expect(read).toEqual([["proven", [large.identity.peerId]]]);
    mine?.transport.drop?.(large.identity.peerId);
    expect(read.at(-1)).toEqual(["closed", []]);
    for (const end of [mine, theirs]) await end?.transport.stop();
  });

  test("is called something else in the air after a while, and linked to nobody twice", async () => {
    const air = virtualAir();
    const heard = new Set<string | undefined>();
    air.createRadio("a stranger").onScanResult(({ localName }) => heard.add(localName));
    await air.createRadio("a stranger").startScan();
    const ends = [small, large].map((who, at) => ({
      who,
      transport: bleTransport({
        spreadMs: 0,
        characteristicUuid: CHAR,
        radio: air.createRadio(`phone-${String(at)}`),
        renameMs: 20,
        serviceUuid: SERVICE,
      }),
    }));
    for (const { who, transport } of ends) await transport.start(who.context);
    await Bun.sleep(300);
    // a dozen names each, and still the one link
    expect(heard.size).toBeGreaterThan(10);
    expect(air.connections()).toBe(1);
    const [mine] = ends;
    mine?.transport.drop?.(large.identity.peerId);
    await Bun.sleep(100);
    expect([...(mine?.transport.reaches?.() ?? [])]).toEqual([large.identity.peerId]);
    for (const { transport } of ends) await transport.stop();
  });

  test("a phone whose app was killed is linked again as soon as it is opened", async () => {
    const air = virtualAir();
    const open = async (who: Peer, name: string) => {
      const transport = bleTransport({
        spreadMs: 0,
        characteristicUuid: CHAR,
        radio: air.createRadio(name),
        salt,
        serviceUuid: SERVICE,
      });
      await transport.start(who.context);
      return transport;
    };
    // the one that is killed is the one that was dialled, whose phone keeps the connection
    const mine = await open(small, "phone-a");
    await open(large, "phone-b");
    await air.settle();
    expect([...(mine.reaches?.() ?? [])]).toEqual([large.identity.peerId]);
    air.restartApp("phone-b");
    const again = await open(large, "phone-b");
    await air.settle();
    // it writes on, into an app that knows it no more, and is told so by the write itself
    const ended: (string | undefined)[] = [];
    mine.onLinkEvent?.(({ kind, why }) => void (kind === "closed" && ended.push(why)));
    mine.resync?.();
    await air.settle();
    expect(ended[0]).toContain("writing is not permitted");
    air.readvertise();
    await air.settle();
    expect([...(again.reaches?.() ?? [])]).toEqual([small.identity.peerId]);
    expect([...(mine.reaches?.() ?? [])]).toEqual([large.identity.peerId]);
    for (const transport of [mine, again]) await transport.stop();
  });
});
