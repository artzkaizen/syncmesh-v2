import { createPeerSessions } from "@syncmesh/transport";
import { noteBody, suitePeers, write } from "@syncmesh/transport/transport-tests";
import { expect, test } from "bun:test";

import type { BleRadio } from "../radio.js";

import { virtualAir } from "../testing/virtual-air.js";
import { bleTransport } from "../transport.js";

const serviceUuid = "19d74c40-95d0-4b3c-a4a3-d4a8c8bdfe01";
const characteristicUuid = "19d74c41-95d0-4b3c-a4a3-d4a8c8bdfe01";

test("range cuts queued traffic and both directions of an existing connection", async () => {
  const air = virtualAir();
  const a = air.createRadio("a");
  const b = air.createRadio("b");
  const arrivals: string[] = [];
  a.onScanResult(() => arrivals.push("advert"));
  a.onCharacteristicValueChanged(({ valueBase64 }) => arrivals.push(valueBase64));
  b.onCharacteristicWriteRequested(({ valueBase64 }) => arrivals.push(valueBase64));
  await a.startScan();
  const { connectionId } = await a.connect("b");
  await a.subscribe(connectionId, serviceUuid, characteristicUuid);
  const exchange = (label: string) =>
    Promise.all([
      a.write(connectionId, serviceUuid, characteristicUuid, label + " write"),
      b.setCharacteristicValue(serviceUuid, characteristicUuid, label + " notify"),
    ]);
  await exchange("before");
  await air.settle();
  const queued = exchange("queued");
  const advert = b.startAdvertising({ serviceUuids: [serviceUuid] });
  air.setReach("a", []);
  await Promise.all([queued, advert]);
  await exchange("dark");
  await air.settle();
  expect(arrivals).toEqual(["before write", "before notify"]);
  const attempts = await Promise.allSettled([
    a.connect("b"),
    b.connect("a"),
    a.subscribe(connectionId, serviceUuid, characteristicUuid),
  ]);
  expect(attempts.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
  air.setReach("a");
  await exchange("after");
  await air.settle();
  expect(arrivals.slice(2)).toEqual(["after write", "after notify"]);
});

const pair = async (loseFirstWrite: boolean) => {
  const air = virtualAir();
  const [alice, bob] = suitePeers();
  const a = { ...alice, sessions: createPeerSessions() };
  const b = { ...bob, sessions: createPeerSessions() };
  let lost = false;
  const transports = [a, b].map((peer) => {
    const radio = air.createRadio(peer.identity.peerId);
    const dropping: BleRadio = {
      ...radio,
      write: (...args) => {
        if (loseFirstWrite && !lost) {
          lost = true;
          return Promise.resolve();
        }
        return radio.write(...args);
      },
    };
    return bleTransport({
      spreadMs: 0,
      radio: dropping,
      serviceUuid,
      characteristicUuid,
      keepaliveMs: 100,
    });
  });
  await Promise.all(transports.map((transport, i) => transport.start(i === 0 ? a : b)));
  const settle = async () => {
    await air.settle();
    for (const transport of transports) await transport.flush?.();
  };
  await settle();
  const linked = () => transports.every((transport) => transport.reaches?.().size === 1);
  const stop = () => Promise.all(transports.map((transport) => transport.stop()));
  return { a, b, air, linked, settle, stop };
};

test("a dial whose first write vanished can try again on a later advertisement", async () => {
  const { air, linked, settle, stop } = await pair(true);
  try {
    expect(linked()).toBe(false);
    const until = Date.now() + 1500;
    while (!linked() && Date.now() < until) {
      air.readvertise();
      await settle();
    }
    expect(linked()).toBe(true);
    expect(air.connections()).toBe(1);
  } finally {
    await stop();
  }
});

test("a quiet link recovers the last lost edit without another edit or a wake", async () => {
  const { a, b, air, linked, settle, stop } = await pair(false);
  try {
    expect(linked()).toBe(true);
    air.setLoss(1);
    (await write(a, "last", "offline")).unwrap();
    await settle();
    expect(noteBody(b, "last")).toBeUndefined();
    air.setLoss(0);
    const until = Date.now() + 1500;
    while (noteBody(b, "last") === undefined && Date.now() < until) await settle();
    expect(noteBody(b, "last")).toBe("offline");
  } finally {
    await stop();
  }
});

test("two radios out of range leave their sessions and exchange offline writes on return", async () => {
  const { a, b, air, linked, settle, stop } = await pair(false);
  try {
    expect(linked()).toBe(true);
    air.setReach(a.identity.peerId, []);
    (await write(a, "a", "Alice")).unwrap();
    (await write(b, "b", "Bob")).unwrap();
    const until = Date.now() + 1500;
    while ((a.sessions.peers().length || b.sessions.peers().length) && Date.now() < until)
      await settle();
    expect(a.sessions.peers()).toEqual([]);
    expect(b.sessions.peers()).toEqual([]);
    expect(noteBody(a, "b")).toBeUndefined();
    expect(noteBody(b, "a")).toBeUndefined();
    air.setReach(a.identity.peerId);
    air.readvertise();
    await settle();
    expect(linked()).toBe(true);
    expect(noteBody(a, "b")).toBe("Bob");
    expect(noteBody(b, "a")).toBe("Alice");
  } finally {
    await stop();
  }
});
