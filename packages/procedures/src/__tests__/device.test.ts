import type { Result } from "@syncmesh/result";

import { createPlaintextVault } from "@syncmesh/client";
import { Result as R } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { linkTransport, loopbackPair } from "@syncmesh/transport";
import { issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import type {
  CallError,
  DeclaredFailure,
  ReadError,
  Write,
  WriteError,
  WriteStatus,
} from "../device/index.js";
import type { LogEntry } from "../index.js";

import { openClient } from "../device/index.js";
import { sqlite, syncSchema } from "../index.js";
import {
  ACME,
  GLOBEX,
  T0,
  assertType,
  issuer,
  organization,
  procedures,
  rooms,
  schema,
  serverKey,
  startServer,
  type Equal,
} from "./fixtures.js";

/** A device as enrolment leaves it: its access registered, and the session acting as who it names. */
const device = async (wiring: Parameters<typeof openClient>[1] = {}, role = "member") => {
  const client = openClient(
    {
      schema,
      procedures,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      clock: () => T0,
      log: () => undefined,
    },
    { vault: createPlaintextVault(), trust: { issuer: issuer.peerId }, ...wiring },
  );
  const mesh = await client["~mesh"].opened;
  const grant = mesh.grants
    .register(
      issueGrant(issuer, {
        account: "ada",
        device: mesh.engine.peerId,
        role,
        claims: { name: "Ada" },
        // SAFETY: test fixture partitions in the documented kind:id form
        partitions: [`organization:${ACME}`, `organization:${GLOBEX}`] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  mesh.auth.update({ principal: grant, expiresAt: grant.expiresAt });
  return { client, api: client.api, mesh, grant };
};

const SOON = { within: { milliseconds: 40 } };

describe("what a call returns, as types", () => {
  test("a read, a write, its rehearsal and a server call each carry their own union", async () => {
    const { client, api } = await device();
    const read = await api.rooms.list();
    assertType<
      Equal<
        typeof read,
        Result<
          {
            readonly data: readonly {
              id: string;
              organizationId: string;
              name: string;
              bookedBy: string;
              bookedByName: string;
            }[];
            readonly answered: "none" | "local" | "settled";
          },
          ReadError
        >
      >
    >();
    const written = await api.rooms.add({ organizationId: ACME, id: "r0", name: "Hall" });
    assertType<Equal<typeof written, Result<Write<{ id: string }>, WriteError>>>();
    const asked = await api.rooms.add.can({ organizationId: ACME, id: "r0", name: "Hall" });
    assertType<Equal<typeof asked, Result<void, WriteError>>>();
    const reserved = await api.rooms.reserve({ organizationId: ACME, id: "r9", name: "Roof" });
    // the failure the procedure declared is in its caller's union, by its tag
    assertType<
      Equal<
        typeof reserved,
        Result<
          { id: string; visible: number; all: number },
          CallError<DeclaredFailure<"NameTaken">>
        >
      >
    >();
    const write = written.unwrap();
    assertType<Equal<ReturnType<typeof write.status>, WriteStatus>>();
    assertType<Equal<typeof write.at, Temporal.Instant>>();
    /** Never run: what the compiler must refuse. */
    const refusedByTheCompiler = () => [
      // @ts-expect-error a wait is bounded by a duration, never a bare number
      write.accepted({ within: 30 }),
      // @ts-expect-error and it cannot be left unbounded
      write.accepted(),
      // @ts-expect-error a write is awaited: it hands back no handle to read from
      api.rooms.add({ organizationId: ACME, id: "r0", name: "Hall" }).status,
    ];
    expect(refusedByTheCompiler).toBeFunction();
    await client.close();
  });
});

describe("a device's calls", () => {
  test("a read answers from this device's copy and says how far it was answered", async () => {
    const { client, api } = await device();
    client.active.set({ organizationId: ACME });
    const empty = (await api.rooms.list()).unwrap();
    expect(empty.data).toEqual([]);
    expect(["local", "settled"]).toContain(empty.answered);
    await client.close();
  });

  test("a write gives back the write: data, rows, id, partition, time and status", async () => {
    const { client, api } = await device();
    client.active.set({ organizationId: ACME });
    const write = (await api.rooms.add({ id: "r1", name: "Annex" })).unwrap();
    expect(write.data).toEqual({ id: "r1" });
    expect(write.changes).toEqual([
      {
        table: "rooms",
        kind: "insert",
        key: "r1",
        row: { id: "r1", name: "Annex", bookedBy: "ada", bookedByName: "Ada" },
      },
    ]);
    expect(write.partition).toEqual({ organizationId: ACME });
    expect(write.at).toBeInstanceOf(Temporal.Instant);
    // no server is known to this device, so nothing can be said for one
    expect(write.status()).toEqual({ server: "not-reached", heldBy: [], refusedBy: [] });
    expect((await client.writes.get(write.id)).unwrap()).toMatchObject({
      id: write.id,
      procedure: "rooms.add",
    });
    expect((await client.writes.unsent()).unwrap().map((each) => each.id)).toEqual([write.id]);
    expect((await api.rooms.list()).unwrap().data).toHaveLength(1);
    await client.close();
  });

  test("with no id and none active, a read, a write and its rehearsal say NoActivePartition", async () => {
    const { client, api } = await device();
    for (const answer of [
      await api.rooms.list(),
      await api.rooms.add({ id: "r1", name: "Annex" }),
      await api.rooms.add.can({ id: "r1", name: "Annex" }),
    ])
      expect(answer.isErr() && answer.error).toMatchObject({
        _tag: "NoActivePartition",
        partition: "organization",
      });
    // another organization, named by its id and nothing else
    (await api.rooms.add({ organizationId: GLOBEX, id: "g1", name: "Roof" })).unwrap();
    client.active.set({ organizationId: GLOBEX });
    expect((await api.rooms.list()).unwrap().data).toMatchObject([{ id: "g1" }]);
    await client.close();
  });

  test("a refusal is a value with the app's tag and a sentence", async () => {
    const { client, api } = await device();
    client.active.set({ organizationId: ACME });
    const bad = await api.rooms.add({ id: "r1", name: "   " });
    expect(bad.isErr() && bad.error._tag).toBe("InputInvalid");
    (await api.rooms.add({ id: "r1", name: "Annex" })).unwrap();
    // a member may not delete: the rule's refusal, in the schema's words
    const asked = await api.rooms.remove.can({ id: "r1" });
    expect(asked.isErr() && asked.error).toMatchObject({ _tag: "NotAllowed" });
    const removed = await api.rooms.remove({ id: "r1" });
    expect(removed.isErr() && removed.error).toMatchObject({ _tag: "NotAllowed" });
    expect(removed.isErr() && removed.error.message).toContain("delete on rooms is not allowed");
    expect((await api.rooms.add.can({ id: "r2", name: "Loft" })).isOk()).toBe(true);
    // nothing was written by asking
    expect((await api.rooms.list()).unwrap().data).toHaveLength(1);
    await client.close();
  });

  test("a server call with no connection fails at once with ServerUnreachable", async () => {
    const { client, api } = await device();
    const reserved = await api.rooms.reserve({ organizationId: ACME, id: "r9", name: "Roof" });
    expect(reserved.isErr() && reserved.error).toMatchObject({
      _tag: "ServerUnreachable",
      path: "rooms.reserve",
    });
    await client.close();
  });

  test("a server call through a url that cannot be reached says the same", async () => {
    const client = openClient(
      {
        schema,
        procedures,
        url: "http://127.0.0.1:9/sync",
        auth: { token: () => "t" },
        storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
        log: () => undefined,
      },
      { vault: createPlaintextVault(), trust: { issuer: issuer.peerId } },
    );
    const reserved = await client.api.rooms.reserve({ organizationId: ACME, id: "r", name: "R" });
    expect(reserved.isErr() && reserved.error._tag).toBe("ServerUnreachable");
    await client.close();
  });
});

describe("a procedure's own failures, and the members beside the api", () => {
  const { mutation } = schema;
  const guarded = {
    rooms: {
      rename: mutation
        .partition(organization)
        .input(z.object({ id: z.string(), name: z.string() }))
        .errors({ NameTaken: { message: "That name is already reserved" } })
        .handler(({ input, errors }) => {
          if (input.name === "Annex") throw errors.NameTaken();
          throw new Error("a bug in the body");
        }),
      broken: schema.query.handler(() => {
        throw new Error("a bug in the body");
      }),
    },
  };
  const guardedDevice = (log: (entry: LogEntry) => void = () => undefined) =>
    openClient(
      {
        schema,
        procedures: guarded,
        storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
        log,
      },
      { vault: createPlaintextVault(), trust: { issuer: issuer.peerId } },
    );

  test("a declared failure is a value under its own tag, and so is what a body throws without declaring", async () => {
    const said: LogEntry[] = [];
    const client = guardedDevice((entry) => void said.push(entry));
    const { api } = client;
    (await client["~mesh"].opened).auth.update({
      principal: { account: "ada", role: "member", claims: { name: "Ada" } },
      expiresAt: null,
    });
    const taken = await api.rooms.rename({ organizationId: ACME, id: "r1", name: "Annex" });
    assertType<
      Equal<typeof taken, Result<Write<never>, WriteError<DeclaredFailure<"NameTaken">>>>
    >();
    expect(taken.isErr() && taken.error).toMatchObject({
      _tag: "NameTaken",
      message: "That name is already reserved",
    });
    // a refusal the procedure declared is no fault: nothing is said of it at `error`
    expect(said.filter((entry) => entry.level === "error")).toEqual([]);
    // not declared: the call still settles as a value, under the nearest tag the table has,
    // with what was thrown as its cause
    const settled = (call: PromiseLike<Result<unknown, Error>>) =>
      Promise.resolve(call).then(
        (result) => (result.isErr() ? result.error : "ok"),
        () => "rejected",
      );
    const loft = { organizationId: ACME, id: "r1", name: "Loft" };
    for (const bug of [api.rooms.rename(loft), api.rooms.rename.can(loft), api.rooms.broken()]) {
      const failure = await settled(bug);
      expect(failure).toMatchObject({
        _tag: "StoreFailed",
        cause: { message: "a bug in the body" },
      });
      expect(failure).toHaveProperty("message", expect.stringContaining("never declared"));
      // nobody reads it as storage trouble: the sentence says where the fault is
      expect(failure).toHaveProperty(
        "message",
        expect.stringContaining("in its own body, not in this device's database"),
      );
    }
    // and each is in the client's log at `error`, with what was thrown: three bugs, three entries
    const faults = said.filter((entry) => entry.level === "error");
    expect(faults.map((entry) => [entry.event, entry.fields["name"]])).toEqual([
      ["procedure.call", "rooms.rename"],
      ["procedure.call", "rooms.rename"],
      ["procedure.call", "rooms.broken"],
    ]);
    expect(faults.every((entry) => entry.cause instanceof Error)).toBe(true);
    expect(faults[0]?.message).toContain("never declared");
    await client.close();
  });

  test("a TypeError in a body is said the same way, and a database that fails is not said to be the body", async () => {
    const said: LogEntry[] = [];
    const typo = {
      rooms: {
        count: schema.query.handler(({ db }) => {
          const found = new Map<string, () => undefined>();
          // the bug under test: a member that is not there, called
          found.get("rows")!();
          return db.select().from(rooms);
        }),
        list: procedures.rooms.list,
      },
    };
    const driver = bunSqliteDriver(":memory:");
    const client = openClient(
      {
        schema,
        procedures: typo,
        storage: sqlite({ driver }),
        log: (entry) => void said.push(entry),
      },
      { vault: createPlaintextVault(), trust: { issuer: issuer.peerId } },
    );
    (await client["~mesh"].opened).auth.update({
      principal: { account: "ada", role: "member", claims: { name: "Ada" } },
      expiresAt: null,
    });
    const counted = await client.api.rooms.count();
    expect(counted.isErr() && counted.error).toMatchObject({ _tag: "StoreFailed" });
    expect(counted.isErr() && counted.error.message).toContain("the body threw TypeError");
    const faults = () => said.filter((entry) => entry.level === "error");
    expect(faults()).toHaveLength(1);
    expect(faults()[0]?.cause).toBeInstanceOf(TypeError);

    // the table is gone from under a read: that is the database, and is told as it was
    await driver.run('DROP TABLE "rooms"');
    const listed = await client.api.rooms.list({ organizationId: ACME });
    expect(listed.isErr() && listed.error._tag).toBe("StoreFailed");
    expect(listed.isErr() && listed.error.message).not.toContain("in its own body");
    expect(faults()).toHaveLength(1);
    await client.close();
  });

  test("a copy that cannot open: every call settles at once with StoreFailed, and the status says why", async () => {
    const broken = {
      run: () => Promise.reject(new Error("disk full")),
      all: () => Promise.reject(new Error("disk full")),
    };
    const client = openClient(
      { schema, procedures, storage: sqlite({ driver: broken }), log: () => undefined },
      { vault: createPlaintextVault(), trust: { issuer: issuer.peerId } },
    );
    const settled = (call: PromiseLike<Result<unknown, Error>>) =>
      Promise.resolve(call).then(
        (result) => (result.isErr() ? result.error.name : "ok"),
        (cause: Error) => `rejected: ${cause.message}`,
      );
    const about = { organizationId: ACME };
    expect(await settled(client.api.rooms.list(about))).toBe("StoreFailed");
    expect(await settled(client.api.rooms.add({ ...about, id: "r1", name: "Attic" }))).toBe(
      "StoreFailed",
    );
    expect(await settled(client.api.rooms.add.can({ ...about, id: "r1", name: "Attic" }))).toBe(
      "StoreFailed",
    );
    expect(client.status.get().state).toBe("blocked");
    expect(client.status.get().message).toContain("could not open");
    await client.close();
  });

  test("a device that has never reached its server: every call settles at once, and the status says why", async () => {
    const asked: string[] = [];
    const client = openClient(
      {
        schema,
        procedures,
        url: "http://server.invalid/sync",
        storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
        clock: () => T0,
        log: () => undefined,
      },
      {
        vault: createPlaintextVault(),
        // no network: every question fails, and nothing here asks again by itself
        carrier: {
          ask: () => {
            asked.push("access");
            return Promise.resolve(R.err(new Error("no network")));
          },
          connect: () => Promise.reject(new Error("no network")),
        },
        schedule: () => () => undefined,
      },
    );
    client.active.set({ organizationId: ACME });
    // asked before the server has failed to answer, and after: neither call waits on it
    const early = client.api.rooms.list();
    expect(client.status.get()).toEqual({
      state: "opening",
      message: "This device's copy is opening.",
      filesOnlyHere: 0,
    });
    await new Promise<void>((changed) => client.status.subscribe(changed));
    expect(asked).toEqual(["access"]);
    expect(client.status.get().state).toBe("opening");
    expect(client.status.get().message).toContain("has never reached its server");
    const settled = (call: PromiseLike<Result<unknown, Error>>) =>
      Promise.race([
        Promise.resolve(call).then((result) => (result.isErr() ? result.error : "ok")),
        new Promise<string>((later) => setTimeout(() => later("waiting"), 200)),
      ]);
    const why = {
      _tag: "StoreFailed",
      message: expect.stringContaining("never reached its server"),
    };
    expect(await settled(early)).toMatchObject(why);
    expect(await settled(client.api.rooms.list())).toMatchObject(why);
    expect(await settled(client.api.rooms.add({ id: "r1", name: "Attic" }))).toMatchObject(why);
    expect(await settled(client.api.rooms.add.can({ id: "r1", name: "Attic" }))).toMatchObject(why);
    // a call that runs on the server needs no copy, and says what it always says with no connection
    const reserved = await client.api.rooms.reserve({ id: "r9", name: "Roof" });
    expect(reserved.isErr() && reserved.error._tag).toBe("ServerUnreachable");
    await client.close();
  });

  test("presence is there at once: a value set before the copy opens is sent once it has", async () => {
    const typing = z.object({ on: z.boolean() });
    const client = openClient(
      {
        schema: syncSchema({
          tables: {},
          presence: { typing: { partition: organization, value: typing, ttl: { seconds: 5 } } },
        }),
        storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
        clock: () => T0,
        log: () => undefined,
      },
      { vault: createPlaintextVault(), trust: { issuer: issuer.peerId } },
    );
    client.active.set({ organizationId: ACME });
    const topic = client.presence.typing();
    // the same call answers the same topic, and one that names another organization another
    expect(client.presence.typing()).toBe(topic);
    expect(client.presence.typing({ organizationId: "globex" })).not.toBe(topic);
    const heard: number[] = [];
    topic.subscribe(() => heard.push(topic.peers().length));
    // nothing is open yet: the value is kept, the last one only, and nobody is here
    topic.set({ on: false });
    topic.set({ on: true });
    expect(topic.peers()).toEqual([]);
    await client["~mesh"].opened;
    await new Promise((turn) => setTimeout(turn, 0));
    expect(topic.peers().map((peer) => peer.value)).toEqual([{ on: true }]);
    expect(heard.at(-1)).toBe(1);
    // a value its schema refuses is a mistake in the code that set it
    // SAFETY: deliberately the wrong shape, to see it refused
    expect(() => topic.set({ on: "yes" } as never)).toThrow("presence typing");
    topic.clear();
    expect(topic.peers()).toEqual([]);
    await client.close();
  });

  test("files, recovery and documents are there at once, and answer once the copy is open", async () => {
    const { client } = await device();
    expect(client.recovery.list()).toEqual([]);
    expect(client.recovery.belowFloor()).toEqual([]);
    expect((await client.recovery.run()).isOk()).toBe(true);
    // a schema with no document column opens none, and says so as a value
    const opened = await client.documents.open({ table: "notes", key: "n1", column: "body" });
    expect(opened.isErr() && opened.error.message).toContain("opens no document");
    // the same address is the same reference, so a component may ask on every render
    const address = { table: "notes", key: "n1", column: "body" };
    expect(client.documents.ref(address)).toBe(client.documents.ref({ ...address }));
    // no connection here carries bytes, and the engine says so by name
    const put = await client.files.put(new Uint8Array([1, 2, 3]));
    expect(put.isOk() ? put.value.size : put.error.message).toBeDefined();
    expect(client.presence).toEqual({});
    await client.close();
  });
});

describe("what a write's status can say", () => {
  /** A device and a server joined by one link, the device told which device the server is. */
  const joined = async (told = true) => {
    const { a, b, control } = loopbackPair();
    const server = await startServer();
    (await server.mesh.transports.add(linkTransport("loopback:server", () => a))).unwrap();
    const wiring = { transports: [linkTransport("loopback:device", () => b)] };
    if (told) Object.assign(wiring, { server: serverKey.peerId });
    const made = await device(wiring);
    made.client.active.set({ organizationId: ACME });
    const settle = async () => {
      for (let round = 0; round < 12; round += 1) {
        await control.flush();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };
    return { ...made, server, settle };
  };

  test("accepted is the server's own signed receipt, and the waits are bounded", async () => {
    const { client, api, server, settle } = await joined();
    const write = (await api.rooms.add({ id: "r1", name: "Annex" })).unwrap();
    expect(write.status().server).toBe("not-reached");
    const seen: WriteStatus["server"][] = [];
    const off = write.subscribe((status) => seen.push(status.server));
    const waiting = write.accepted({ within: { seconds: 5 } });
    await settle();
    expect((await waiting).isOk()).toBe(true);
    expect(write.status()).toEqual({ server: "accepted", heldBy: [], refusedBy: [] });
    expect(seen).toEqual(["accepted"]);
    off();
    expect((await write.heldBy(serverKey.peerId, SOON)).isOk()).toBe(true);
    // no such device ever signs: the wait ends, and says not yet
    const never = await write.heldBy(issuer.peerId, SOON);
    expect(never.isErr() && never.error._tag).toBe("NotYet");
    expect((await client.writes.unsent()).unwrap()).toEqual([]);
    // the server stored the row it accepted
    const held = server.mesh.on(`organization:${ACME}`).unwrap();
    expect(await held.db.select().from(held.read(rooms))).toHaveLength(1);
    await client.close();
    await server.close();
  });

  test("a device that was not told which device is the server never reads accepted", async () => {
    const { client, api, server, settle } = await joined(false);
    const write = (await api.rooms.add({ id: "r1", name: "Annex" })).unwrap();
    await settle();
    const status = write.status();
    await settle();
    // the same signed receipt, and it is only a device holding the write
    expect(write.status()).toEqual({
      server: "not-reached",
      heldBy: [{ device: serverKey.peerId }],
      refusedBy: [],
    });
    expect(status.server).toBe("not-reached");
    const answer = await write.accepted(SOON);
    expect(answer.isErr() && answer.error._tag).toBe("NotYet");
    await client.close();
    await server.close();
  });

  test("offline, the wait for the server answers NotYet and the write stands", async () => {
    const { client, api } = await device({ server: serverKey.peerId });
    client.active.set({ organizationId: ACME });
    const write = (await api.rooms.add({ id: "r1", name: "Annex" })).unwrap();
    const answer = await write.accepted(SOON);
    expect(answer.isErr() && answer.error).toMatchObject({ _tag: "NotYet" });
    expect(write.status().server).toBe("not-reached");
    expect(client.status.get().state).toBe("offline");
    expect(client.auth.user).toMatchObject({ id: "ada", role: "member", name: "Ada" });
    expect(client.devices.get()).toEqual([]);
    await client.close();
  });
});

describe("whose receipt means accepted", () => {
  test("a server refuses to start with rooms that would sign under its own key", async () => {
    const { createServer } = await import("../index.js");
    const started = createServer({
      schema,
      identity: serverKey,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      trust: { issuer: issuer.peerId },
      custody: { identity: serverKey, custody: {} },
      log: () => undefined,
    });
    const refusal = await started.then(
      () => undefined,
      (cause: Error) => cause,
    );
    expect(refusal?.message).toContain("give the rooms a key of their own");
  });
});
