import type { LogEntry } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Transport } from "@syncmesh/transport";

import { createMemoryEventStore, scopeFrom } from "@syncmesh/engine";
import { authorityTables } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { eventFrame } from "@syncmesh/transport";
import {
  AUTHORITY,
  CATALOG,
  CONSULTS,
  onlyClinics,
  gatedPeer,
  gatedSchema,
  holds,
  idsIn,
  writeCatalog,
  writeConsult,
  type GatedPeer,
} from "@syncmesh/transport/test-fixtures";
import { encodeCbor, signEvent } from "@syncmesh/wire";
import { afterEach, describe, expect, test } from "bun:test";

import type { Entitlement, RelayAdmission } from "../admission.js";
import type { RelayRoom } from "../room.js";

import { createGate } from "../admission.js";
import { memoryFanout } from "../fanout.js";
import { joinFrame } from "../frames.js";
import { refusalsOver } from "../refused.js";
import { hostTuning } from "../serve.js";
import { relayTransport } from "../transport.js";
import {
  dialTo,
  fakeSocket,
  openRoom,
  peer,
  scriptedRoom,
  tick,
  until,
  write,
} from "./fixtures.js";

/**
 * The authority's own database, as far as these tests need one: which clinics each device belongs
 * to. Mutable, because what D24 guards against is an entitlement that changes under a cursor.
 */
const clinics = new Map<PeerId, readonly string[]>();

const entitlementOf = (peer: PeerId): Entitlement => {
  if (peer === AUTHORITY.peerId) return { scope: "authority", admits: () => true };
  const mine = clinics.get(peer) ?? [];
  return {
    scope: `clinics:${[...mine].sort().join(",")}`,
    admits: (event) => onlyClinics(event, mine),
  };
};

const admission = {
  tables: authorityTables(gatedSchema),
  entitle: ({ peer }) => entitlementOf(peer),
} satisfies RelayAdmission;

const running: { stop: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const t of running.splice(0)) await t.stop();
  clinics.clear();
});

/** A peer joined to a room through a real `relayTransport`, kept for teardown. */
const attach = async (p: GatedPeer, dial: () => ReturnType<ReturnType<typeof dialTo>["dial"]>) => {
  const transport = relayTransport({ dial, reconnectMs: 10, maxReconnectMs: 20 });
  running.push(transport);
  await transport.start(p.context);
  await transport.caughtUp?.();
  return transport;
};

const gatedRoom = (overrides: Parameters<typeof openRoom>[0] = {}) =>
  openRoom({ admission, pageSize: 2, maxBacklog: 64, ...overrides });

/** The authority, connected, having written the run every test starts from. */
const seeded = async (room: RelayRoom) => {
  const authority = gatedPeer(7);
  await attach(authority, dialTo(room).dial);
  await writeCatalog(authority, "c1", "aspirin");
  (await writeConsult(authority, "x", "a")).unwrap();
  (await writeConsult(authority, "y", "b")).unwrap();
  await writeCatalog(authority, "c2", "ibuprofen");
  await until(() => room.offset() === 4);
  return authority;
};

describe("visibility: authority — admission at the relay (D24-A)", () => {
  test("devices with the same entitlement are admitted the same set; others see only their own", async () => {
    const room = await gatedRoom();
    const authority = await seeded(room);
    const [a1, a2, b] = [gatedPeer(41), gatedPeer(42), gatedPeer(43)];
    clinics.set(a1.identity.peerId, ["a"]);
    clinics.set(a2.identity.peerId, ["a"]);
    clinics.set(b.identity.peerId, ["b"]);
    await attach(a1, dialTo(room).dial);
    await attach(b, dialTo(room).dial);

    expect(idsIn(a1, CONSULTS)).toEqual(["x"]);
    expect(idsIn(b, CONSULTS)).toEqual(["y"]);
    // the global catalog reaches everyone, gate or no gate
    expect(idsIn(a1, CATALOG)).toEqual(["c1", "c2"]);
    expect(idsIn(b, CATALOG)).toEqual(["c1", "c2"]);

    // live, as well as in catch-up
    (await writeConsult(authority, "z", "a")).unwrap();
    await writeCatalog(authority, "c3", "paracetamol");
    expect(await until(() => holds(a1, CATALOG, "c3") && holds(b, CATALOG, "c3"))).toBe(true);
    expect(idsIn(a1, CONSULTS)).toEqual(["x", "z"]);
    expect(idsIn(b, CONSULTS)).toEqual(["y"]);

    // a second device under the same entitlement, joining later, lands on the same set
    await attach(a2, dialTo(room).dial);
    expect(idsIn(a2, CONSULTS)).toEqual(idsIn(a1, CONSULTS));
    expect(idsIn(a2, CATALOG)).toEqual(idsIn(a1, CATALOG));
    // and both claim the authority's whole run: the gaps are accounted for, not open
    const run = authority.engine.coverage().synced.get(AUTHORITY.peerId);
    expect(a1.engine.coverage().synced.get(AUTHORITY.peerId)).toBe(run);
    expect(a2.engine.coverage().synced.get(AUTHORITY.peerId)).toBe(run);
    expect(b.engine.coverage().synced.get(AUTHORITY.peerId)).toBe(run);
    room.close();
  });

  test("a withheld live event does not stall the author's stream: what follows it folds", async () => {
    const room = await gatedRoom();
    const authority = await seeded(room);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["b"]);
    const { dial, dials } = dialTo(room);
    await attach(b, dial);

    // a gated row b may not read, then a global one it must: the second sits behind the first
    // in the authority's run, and nothing will ever send b the first
    (await writeConsult(authority, "secret", "a")).unwrap();
    await writeCatalog(authority, "c3", "after the hole");
    expect(await until(() => holds(b, CATALOG, "c3"), 2000)).toBe(true);
    expect(holds(b, CONSULTS, "secret")).toBe(false);
    // folded on the live path — a re-join would have recovered it too, and hidden the stall
    expect(dials()).toBe(1);
    expect(b.engine.coverage().synced.get(AUTHORITY.peerId)).toBe(
      authority.engine.coverage().synced.get(AUTHORITY.peerId),
    );
    room.close();
  });

  test("a wait on a write behind a withheld one settles on a row that can be read", async () => {
    const room = await gatedRoom();
    const authority = gatedPeer(7);
    const writer = await attach(authority, dialTo(room).dial);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["b"]);
    const reader = await attach(b, dialTo(room).dial);
    const visibility = (t: Transport) => {
      if (t.visibility === undefined) throw new Error("a relay transport declares visibility");
      return t.visibility;
    };

    (await writeConsult(authority, "secret", "a")).unwrap();
    await writeCatalog(authority, "c3", "after the hole");
    expect(await until(() => (visibility(writer).token()?.offset ?? 0) >= 2)).toBe(true);
    const token = visibility(writer).token();
    if (token === undefined) throw new Error("no token after an ack");
    // c3 must be folded the moment the wait ends, not parked behind `secret` until a pass-over
    expect((await visibility(reader).visibleAt(token)).isOk()).toBe(true);
    expect(holds(b, CATALOG, "c3")).toBe(true);
    expect(holds(b, CONSULTS, "secret")).toBe(false);
    room.close();
  });

  test("a wait on a write burst behind a withheld one settles only once the row is folded", async () => {
    // a store slow enough to append that the second write's ingest queues ahead of the first
    // one's pass-over, so b is sent c3 before it is told the relay passed over `secret`
    const memory = createMemoryEventStore();
    const store = {
      ...memory,
      append: async (...args: Parameters<typeof memory.append>) => {
        await tick(100);
        return memory.append(...args);
      },
    } satisfies typeof memory;
    const room = await gatedRoom({ store });
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["b"]);
    // and a device that folds as slowly as a real driver, so the pass-over lands mid-fold
    const slow = {
      ...b.engine,
      receiveBatch: async (...args: Parameters<typeof b.engine.receiveBatch>) => {
        await tick(30);
        return b.engine.receiveBatch(...args);
      },
    } satisfies typeof b.engine;
    const reader = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    running.push(reader);
    await reader.start({ ...b.context, engine: slow });
    await reader.caughtUp?.();
    const authority = gatedPeer(7);
    await attach(authority, dialTo(room).dial);

    (await writeConsult(authority, "secret", "a")).unwrap();
    await writeCatalog(authority, "c3", "after the hole");
    expect(await until(() => room.offset() >= 2)).toBe(true);
    const visibility = reader.visibility;
    if (visibility === undefined) throw new Error("a relay transport declares visibility");
    expect((await visibility.visibleAt({ epoch: room.epoch, offset: 2 })).isOk()).toBe(true);
    expect(holds(b, CATALOG, "c3")).toBe(true);
    expect(holds(b, CONSULTS, "secret")).toBe(false);
    room.close();
  });

  test("an admits that throws refuses that device alone, once per join, and the room carries on", async () => {
    const b = gatedPeer(43);
    const throwing = {
      tables: admission.tables,
      entitle: ({ peer: asking }) =>
        asking === b.identity.peerId
          ? {
              scope: "broken",
              admits: () => {
                throw new Error("app bug: a row without a clinic");
              },
            }
          : entitlementOf(asking),
    } satisfies RelayAdmission;
    const warned: LogEntry[] = [];
    const room = await gatedRoom({ admission: throwing, log: (entry) => warned.push(entry) });
    const authority = await seeded(room);
    const c = gatedPeer(44);
    clinics.set(c.identity.peerId, ["a"]);
    await attach(c, dialTo(room).dial);
    const { dial, dials } = dialTo(room);
    const broken = relayTransport({ dial, reconnectMs: 10, maxReconnectMs: 20 });
    running.push(broken);
    // not awaited to its catch-up: a join whose scan threw is refused before it is paged
    await broken.start(b.context);

    // the gated write is ingested, acked and fanned out to the device that can read it, and the
    // ungated one behind it as well
    (await writeConsult(authority, "z", "a")).unwrap();
    await writeCatalog(authority, "c3", "after the throw");
    expect(await until(() => holds(c, CATALOG, "c3") && holds(c, CONSULTS, "z"), 2000)).toBe(true);
    expect(room.offset()).toBe(6);
    // the broken device was paged nothing: no page claims an event nobody answered for
    expect(await until(() => dials() >= 2, 2000)).toBe(true);
    expect(idsIn(b, CONSULTS)).toEqual([]);
    expect(idsIn(b, CATALOG)).toEqual([]);
    // one warning per refused join, not one per event per socket
    const said = warned.filter((entry) => entry.event === "relay.notice");
    expect(said.length).toBeGreaterThanOrEqual(1);
    expect(said.length).toBeLessThanOrEqual(dials());
    // the room was not asked for names, so the warning names neither the device nor the event
    expect(said.map((entry) => entry.fields)).toEqual(said.map(() => ({})));
    room.close();
  });

  test("a device refused by a throwing admits recovers every row it is entitled to once it stops", async () => {
    let broken = false;
    const flaky = {
      tables: admission.tables,
      entitle: ({ peer: asking }) => {
        const entitlement = entitlementOf(asking);
        return {
          scope: entitlement.scope,
          admits: (event) => {
            if (broken && asking !== AUTHORITY.peerId) throw new Error("the clinic lookup is down");
            return entitlement.admits(event);
          },
        };
      },
    } satisfies RelayAdmission;
    const warned: LogEntry[] = [];
    const room = await gatedRoom({ admission: flaky, log: (entry) => warned.push(entry) });
    const authority = await seeded(room);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["a"]);
    await attach(b, dialTo(room).dial);
    expect(idsIn(b, CONSULTS)).toEqual(["x"]);

    // live: the throw lands on z's fan-out; the rejoins that follow throw in their scans
    broken = true;
    (await writeConsult(authority, "z", "a")).unwrap();
    await writeCatalog(authority, "c3", "during the fault");
    const notices = () => warned.filter((entry) => entry.event === "relay.notice").length;
    expect(await until(() => notices() >= 2, 2000)).toBe(true);
    expect(holds(b, CONSULTS, "z")).toBe(false);

    // the same scope as before, so only the cursor decides what it is paged: it must stand below z
    broken = false;
    expect(await until(() => holds(b, CONSULTS, "z") && holds(b, CATALOG, "c3"), 3000)).toBe(true);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "z"]);
    room.close();
  });

  test("an entitlement that changes re-pages the device, so nothing refused before stays skipped", async () => {
    const room = await gatedRoom();
    await seeded(room);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["b"]);
    const { dial, dials } = dialTo(room);
    await attach(b, dial);
    expect(idsIn(b, CONSULTS)).toEqual(["y"]);

    // the authority's database changed: b now also works at clinic a. Its cursor already stands
    // past x, which the relay withheld from it — keeping that cursor would skip x forever
    clinics.set(b.identity.peerId, ["a", "b"]);
    room.reentitle([b.identity.peerId]);
    expect(await until(() => holds(b, CONSULTS, "x"), 3000)).toBe(true);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);
    // one redial for the re-entitlement, one for the re-page from nothing
    expect(dials()).toBeGreaterThanOrEqual(2);
    room.close();
  });

  test("an entitlement that narrows purges what the device may no longer read, log and all (D45)", async () => {
    const room = await gatedRoom();
    await seeded(room);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["a", "b"]);
    await attach(b, dialTo(room).dial);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);

    // b leaves clinic a: no partition changes — the gate is the authority's, row by row
    clinics.set(b.identity.peerId, ["b"]);
    room.reentitle([b.identity.peerId]);
    expect(await until(() => !holds(b, CONSULTS, "x"), 3000)).toBe(true);
    expect(idsIn(b, CONSULTS)).toEqual(["y"]);
    expect(idsIn(b, CATALOG).length).toBeGreaterThan(0);
    // gone from the log too, so nothing a restart refolds can bring it back
    const log = (await b.engine.eventsSince(new Map())).unwrap();
    const consultsHeld = log.filter(({ event }) =>
      event.changes.some((change) => change.table === CONSULTS),
    );
    expect(consultsHeld.length).toBe(1);

    // and a widening brings it back: the re-page from nothing sends it again, and it folds
    clinics.set(b.identity.peerId, ["a", "b"]);
    room.reentitle([b.identity.peerId]);
    expect(await until(() => holds(b, CONSULTS, "x"), 3000)).toBe(true);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);
    room.close();
  });

  test("a refused row that arrives again after the purge is purged on arrival (D45)", async () => {
    const room = await gatedRoom();
    const authority = await seeded(room);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["a", "b"]);
    await attach(b, dialTo(room).dial);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);

    clinics.set(b.identity.peerId, ["b"]);
    room.reentitle([b.identity.peerId]);
    expect(await until(() => !holds(b, CONSULTS, "x"), 3000)).toBe(true);

    // a source still on the old answer hands the row over as state: purged as it lands
    (await b.engine.installSnapshot(authority.engine.snapshot())).unwrap();
    expect(await until(() => !holds(b, CONSULTS, "x"), 3000)).toBe(true);
    expect(holds(b, CONSULTS, "y")).toBe(true);
    // and as the event, in flight from before the narrowing
    const x = (await authority.engine.eventsSince(new Map()))
      .unwrap()
      .filter(({ event }) => event.changes.some((c) => c.table === CONSULTS))
      .map(({ event }) => signEvent(event, authority.identity))
      .slice(0, 1);
    (await b.engine.receiveBatch(x)).unwrap();
    expect(await until(() => !holds(b, CONSULTS, "x"), 3000)).toBe(true);
    expect(idsIn(b, CONSULTS)).toEqual(["y"]);

    // a widening admits it again, and the memory of the refusal does not purge what it re-pages
    clinics.set(b.identity.peerId, ["a", "b"]);
    room.reentitle([b.identity.peerId]);
    expect(await until(() => holds(b, CONSULTS, "x"), 3000)).toBe(true);
    await tick(100);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);
    room.close();
  });

  test("an event the room holds and cannot send is not taken as refused (D45)", async () => {
    // the authority's own log holds its writes unsigned: what a room holding one cannot relay
    const authority = gatedPeer(7);
    await writeCatalog(authority, "c1", "aspirin");
    (await writeConsult(authority, "x", "a")).unwrap();
    (await writeConsult(authority, "y", "b")).unwrap();
    const own = (await authority.engine.eventsSince(new Map())).unwrap();
    const signed = own.map(({ event }) => signEvent(event, authority.identity));
    // written second: catalog, x, y
    const store = createMemoryEventStore();
    for (const [i, entry] of own.entries())
      (await store.append(i === 1 ? { event: entry.event } : (signed[i] ?? entry))).unwrap();
    const room = await gatedRoom({ store });

    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["a", "b"]);
    await attach(b, dialTo(room).dial);
    // b comes by x from a peer: the room admits b to it, and can never send it
    (await b.engine.receiveBatch(signed)).unwrap();
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);
    const purges: number[] = [];
    b.engine.onFoldBatch((batch) => {
      if (batch.source === "purge") purges.push(batch.eventCount);
    });
    // a new entitlement re-pages b from nothing, and the room's scan cannot stand above x
    clinics.set(b.identity.peerId, ["a", "b", "c"]);
    room.reentitle([b.identity.peerId]);
    expect(
      await until(() => scopeFrom(b.engine.coverage().scope).entitlement === "clinics:a,b,c", 3000),
    ).toBe(true);
    await tick(100);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);
    expect(purges).toEqual([]);
    room.close();
  });

  test("a re-page over a room whose copy of an event does not verify keeps the event (D45)", async () => {
    const authority = gatedPeer(7);
    await writeCatalog(authority, "c1", "aspirin");
    (await writeConsult(authority, "x", "a")).unwrap();
    (await writeConsult(authority, "y", "b")).unwrap();
    const own = (await authority.engine.eventsSince(new Map())).unwrap();
    const signed = own.map(({ event }) => signEvent(event, authority.identity));
    // the room holds x under a signature that does not verify: it sends it, and b cannot take it
    const store = createMemoryEventStore();
    for (const [i, entry] of signed.entries())
      (await store.append(i === 1 ? { ...entry, sig: new Uint8Array(64) } : entry)).unwrap();
    const room = await gatedRoom({ store });

    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["a", "b"]);
    await attach(b, dialTo(room).dial);
    (await b.engine.receiveBatch(signed)).unwrap();
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);
    const purges: number[] = [];
    b.engine.onFoldBatch((batch) => {
      if (batch.source === "purge") purges.push(batch.eventCount);
    });
    clinics.set(b.identity.peerId, ["a", "b", "c"]);
    room.reentitle([b.identity.peerId]);
    expect(
      await until(() => scopeFrom(b.engine.coverage().scope).entitlement === "clinics:a,b,c", 3000),
    ).toBe(true);
    await tick(100);
    expect(idsIn(b, CONSULTS)).toEqual(["x", "y"]);
    expect(purges).toEqual([]);
    room.close();
  });

  test("an event the re-page sent that fails to verify here is kept and said, not purged as refused (D45)", async () => {
    const authority = gatedPeer(7);
    (await writeConsult(authority, "x", "a")).unwrap();
    const [entry] = (await authority.engine.eventsSince(new Map())).unwrap();
    if (entry === undefined) throw new Error("the authority wrote x");
    const signed = signEvent(entry.event, authority.identity);
    const b = gatedPeer(43);
    (await b.engine.receiveBatch([signed])).unwrap();
    const drops: string[] = [];
    const memory = refusalsOver(b.context, (why) => void drops.push(why));
    const session = memory.session();
    // the room sent x again, and the bytes that arrived do not verify
    const forged = encodeCbor([signed.core, new Uint8Array(64)]);
    session.unverified(forged);
    const scoped = { ...b.engine.coverage(), scope: "clinics:a" };
    await session.repaged(scoped, { sent: undefined, entitled: undefined });
    expect(holds(b, CONSULTS, "x")).toBe(true);
    expect(drops.some((why) => why.includes("failed to verify"))).toBe(true);
    await memory.stop();
  });

  test("a purge through the mesh that rejects is said, and the purges after it still run (D45)", async () => {
    const authority = gatedPeer(7);
    (await writeConsult(authority, "x", "a")).unwrap();
    const [entry] = (await authority.engine.eventsSince(new Map())).unwrap();
    if (entry === undefined) throw new Error("the authority wrote x");
    const b = gatedPeer(43);
    (await b.engine.receiveBatch([signEvent(entry.event, authority.identity)])).unwrap();
    const drops: string[] = [];
    let asked = 0;
    const context = {
      ...b.context,
      purge: () => {
        asked += 1;
        return Promise.reject(new Error("the disk is full"));
      },
    };
    const memory = refusalsOver(context, (why) => void drops.push(why));
    const scoped = { ...b.engine.coverage(), scope: "clinics:a" };
    // a re-page that did not send x again: x is refused, and the purge of it rejects
    await memory.session().repaged(scoped, { sent: undefined, entitled: undefined });
    expect(asked).toBe(1);
    expect(drops.some((why) => why.includes("could not be purged"))).toBe(true);
    // and the next re-page still purges
    await memory.session().repaged(scoped, { sent: undefined, entitled: undefined });
    expect(asked).toBe(2);
    await memory.stop();
  });

  test("a re-entitlement that only widens purges nothing", async () => {
    const room = await gatedRoom();
    await seeded(room);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["b"]);
    await attach(b, dialTo(room).dial);
    const purges: number[] = [];
    b.engine.onFoldBatch((batch) => {
      if (batch.source === "purge") purges.push(batch.eventCount);
    });
    clinics.set(b.identity.peerId, ["a", "b"]);
    room.reentitle([b.identity.peerId]);
    expect(await until(() => holds(b, CONSULTS, "x"), 3000)).toBe(true);
    expect(purges).toEqual([]);
    room.close();
  });

  test("the fan-out from another instance passes through the same gate", async () => {
    const fanout = memoryFanout();
    const store = () => createMemoryEventStore();
    const one = await gatedRoom({ fanout, store: store() });
    const two = await gatedRoom({ fanout, store: store() });
    const authority = gatedPeer(7);
    await attach(authority, dialTo(one).dial);
    const b = gatedPeer(43);
    clinics.set(b.identity.peerId, ["b"]);
    await attach(b, dialTo(two).dial);

    (await writeConsult(authority, "x", "a")).unwrap();
    (await writeConsult(authority, "y", "b")).unwrap();
    await writeCatalog(authority, "c1", "aspirin");
    expect(await until(() => holds(b, CATALOG, "c1"))).toBe(true);
    expect(idsIn(b, CONSULTS)).toEqual(["y"]);
    one.close();
    two.close();
  });

  test("a forged write to a gated table is refused by every peer it reaches", async () => {
    const room = await gatedRoom();
    const authority = await seeded(room);
    const a = gatedPeer(41);
    clinics.set(a.identity.peerId, ["a"]);
    await attach(a, dialTo(room).dial);

    // a device that believes itself the authority signs a consult for clinic a: the relay holds
    // no keys and no schema, so it stores and forwards it — the verdict is every receiver's
    const self = gatedPeer(66).identity.peerId;
    const forger = gatedPeer(66, self);
    const forged = (await writeConsult(forger, "forged", "a")).unwrap();
    const forgerLink = relayTransport({ dial: dialTo(room).dial });
    running.push(forgerLink);
    await forgerLink.start(forger.context);
    await forgerLink.caughtUp?.();
    await tick(100);

    expect(signEvent(forged, forger.identity).wire.byteLength).toBeGreaterThan(0);
    expect(holds(a, CONSULTS, "forged")).toBe(false);
    expect(holds(authority, CONSULTS, "forged")).toBe(false);
    // and the device itself was never able to write one through its own validator
    const own = await writeConsult(a, "mine", "a");
    expect(own.isErr() && own.error._tag).toBe("ReadOnlyPartition");
    room.close();
  });

  test("startRelay hands the gate to every room it opens", () => {
    const tuned = hostTuning({ admission }, () => Promise.reject(new Error("unused")));
    expect(tuned.admission).toBe(admission);
  });
});

describe("an authority that is slow to answer (D24-A)", () => {
  const everything = { scope: "everything", admits: () => true } satisfies Entitlement;

  test("one device left waiting for its answer does not stop the room for the others", async () => {
    const [stuck, a, b] = [peer(40, "acct_s"), peer(80, "acct_a"), peer(120, "acct_b")];
    const room = await scriptedRoom({
      pageSize: 100,
      admission: {
        tables: [],
        // an answer that never comes, for one device only
        entitle: ({ peer: asking }) =>
          asking === stuck.identity.peerId ? new Promise<Entitlement>(() => {}) : everything,
      },
    });
    const join = (p: typeof a) => joinFrame([1], p.identity.peerId, new Map());
    const waiting = fakeSocket();
    room.connect(waiting.socket).receive(join(stuck));
    const author = fakeSocket();
    const ca = room.connect(author.socket);
    ca.receive(join(a));
    const reader = fakeSocket();
    room.connect(reader.socket).receive(join(b));
    await tick();

    ca.receive(eventFrame(await write(a, "n1", "one")));
    await tick(50);
    expect(room.offset()).toBe(1);
    expect(author.ofKind("ack")).toHaveLength(1);
    expect(reader.events()).toBe(1);
    // and the device still waiting has been paged nothing: no catch-up without an answer
    expect(waiting.ofKind("page")).toHaveLength(0);
    room.close();
  });

  test("an answer that does not come in time refuses the join instead of leaving it waiting", async () => {
    const gate = createGate(
      { tables: [], entitle: () => new Promise<Entitlement>(() => {}) },
      "main",
      Temporal.Duration.from({ milliseconds: 20 }),
    );
    const answer = await gate.entitle(peer(40, "acct_s").identity.peerId);
    expect(answer.isErr() ? answer.error._tag : "answered").toBe("EntitlementFailed");
  });
});
