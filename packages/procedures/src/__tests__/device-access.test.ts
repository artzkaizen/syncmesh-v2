import type { Session } from "@syncmesh/client";
import type { LinkEvent } from "@syncmesh/transport";
import type { Identity } from "@syncmesh/wire";

import { createLogger } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { createGrantRegistry, createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { AccessQuestion } from "../access/http.js";
import type { KeeperDeps } from "../device/access.js";
import type { Carrier } from "../device/carrier.js";

import { keepAccess } from "../device/access.js";
import { SERVER_LINK } from "../device/carrier.js";
import { ask, startSigning } from "./access-fixtures.js";

const PHONE = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 70 + i)).unwrap();
const T0 = Temporal.Instant.from("2026-12-19T09:00:00Z");

type Server = Awaited<ReturnType<typeof startSigning>>["server"];

/** A clock a test moves, and the timers that run by it. */
const createTime = () => {
  let now = T0;
  const pending = new Set<{ readonly at: Temporal.Instant; readonly run: () => void }>();
  return {
    now: () => now,
    schedule: (run: () => void, after: Temporal.Duration) => {
      const timer = { at: now.add(after), run };
      pending.add(timer);
      return () => void pending.delete(timer);
    },
    advance: (by: Temporal.DurationLike): void => {
      now = now.add(by);
      const due = Array.from(pending).filter(
        (timer) => Temporal.Instant.compare(timer.at, now) <= 0,
      );
      for (const timer of due) {
        pending.delete(timer);
        timer.run();
      }
    },
  };
};

/** What one install keeps: its memory beside the key, and the access it was signed. */
const createInstall = () => {
  const wires: Uint8Array[] = [];
  return { memory: new Map<string, string>(), wires };
};

interface World {
  readonly server: Server;
  readonly time: ReturnType<typeof createTime>;
  /** Who the device's cookie signs in; nobody when `undefined`. */
  who: string | undefined;
  reachable: boolean;
  /** Something on the way answers in the server's place: a hotel's sign-in page, a proxy. */
  portal?: boolean;
  /** How far this device's clock runs ahead of its server's. */
  ahead?: Temporal.DurationLike;
  /** What the device keeps beside its key cannot be read. */
  unreadable?: boolean;
  /** Something on the way says a challenge is for this user, whoever the server sealed it for. */
  claimed?: string;
  readonly questions: AccessQuestion[];
}

/**
 * One run of a device over what its install keeps: the keeper, on a mesh that is only the four
 * members a keeper uses. A second run over the same install is a reopen.
 */
const open = (
  world: World,
  install: ReturnType<typeof createInstall>,
  as: { readonly key?: Identity; readonly owner?: string | null } = {},
) => {
  const { server, time } = world;
  const key = as.key ?? PHONE;
  const clock = (): Temporal.Instant => time.now().add(world.ahead ?? { seconds: 0 });
  const grants = createGrantRegistry({ issuer: server.$mesh.engine.peerId, now: clock });
  // what was kept is read back as a device's own store reads it: one that no longer verifies is not held
  const restored = install.wires.map((wire) => grants.register(wire));
  expect(restored.every((kept) => kept.isOk())).toBe(true);
  grants.onRegistered((_grant, wire) => void install.wires.push(wire));
  const sessions: Session[] = [];
  const heard = new Set<(event: LinkEvent) => void>();
  const carrier: Carrier = {
    ask: async (question) => {
      world.questions.push(question);
      if (!world.reachable) return Result.err(new Error("no network"));
      if (world.portal === true) return Result.ok({ status: 401, body: "sign in to this network" });
      const headers = world.who === undefined ? {} : { authorization: `Bearer ${world.who}` };
      const answered = await server.handler(ask(question, headers));
      // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- the server's answer, read field by field by the keeper
      const body: unknown = await answered.json();
      if (world.claimed !== undefined && body instanceof Object && "challenge" in body)
        Object.assign(body, { user: { id: world.claimed } });
      return Result.ok({ status: answered.status, body });
    },
    connect: (partition) =>
      // SAFETY: a connection the keeper only hands to `transports.add`, which this mesh does not open
      Promise.resolve({ name: `${SERVER_LINK}${partition}` } as never),
  };
  const mesh = {
    engine: {
      peerId: key.peerId,
      log: createLogger(() => undefined),
      // this device has folded nothing: no end of anybody's access is in what it holds
      state: () => new Map(),
      onFoldBatch: () => () => undefined,
    },
    grants,
    auth: { update: (session: Session) => void sessions.push(session) },
    transports: {
      add: () => Promise.resolve(Result.ok(undefined)),
      remove: () => Promise.resolve(),
      onLinkEvent: (listener: (event: LinkEvent) => void) => {
        heard.add(listener);
        return () => void heard.delete(listener);
      },
    },
  };
  // SAFETY: the four members a keeper reads, each with the shape it uses of them; no test here
  // reads another, and a whole mesh would be a device this file does not need
  const partial: KeeperDeps["mesh"] = mesh as never;
  const keeper = keepAccess({
    mesh: partial,
    carrier,
    key,
    server: server.$mesh.engine.peerId,
    kinds: { kinds: ["organization"] },
    clock,
    schedule: time.schedule,
    owner: as.owner,
    memory: {
      read: (name) =>
        Promise.resolve(
          world.unreadable === true
            ? Result.err(new Error("the disk did not answer"))
            : Result.ok(install.memory.get(name)),
        ),
      keep: (name, value) => Promise.resolve(Result.ok(void install.memory.set(name, value))),
    },
  });
  return {
    keeper,
    grants,
    /** Whoever the device acts as now: the account of the last session it was given. */
    actingAs: () => sessions.at(-1)?.principal?.account,
    /** A connection to the server said this about itself. */
    link: (kind: LinkEvent["kind"]) => {
      // SAFETY: a link event as the keeper reads it: which connection, and what it said
      const event = { transport: `${SERVER_LINK}organization:acme`, kind } as LinkEvent;
      for (const listener of heard) listener(event);
    },
  };
};

/** Lets a question already asked be answered: turns of the event loop, never a stretch of time. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 2));

const start = async (who: string | undefined = "ada"): Promise<World> => {
  const time = createTime();
  const { server } = await startSigning({ now: time.now });
  return { server, time, who, reachable: true, questions: [] };
};

describe("a device's access, as the device keeps it", () => {
  test("it follows access for the account it asked as, and for no other", async () => {
    const world = await start();
    const install = createInstall();
    const phone = open(world, install);
    await phone.keeper.refresh();
    expect(phone.keeper.get()).toMatchObject({ state: "signed-in", user: "ada" });
    expect(phone.actingAs()).toBe("ada");

    // access for this device under another account reaches it over a connection: the server
    // signed it for somebody who named this device, which a server that remembers it does not
    world.time.advance({ seconds: 5 });
    world.server.$mesh.grants.revoke(PHONE.peerId);
    const forged = world.server.$mesh.grants
      .issue({
        account: "mal",
        device: PHONE.peerId,
        // SAFETY: a partition key in the documented kind:id form
        partitions: ["organization:acme"] as never,
        role: "member",
        claims: { name: "mal" },
        validFor: Temporal.Duration.from({ days: 7 }),
      })
      .unwrap();
    expect(phone.grants.register(forged).isOk()).toBe(true);
    expect(phone.actingAs()).toBe("ada");
    expect(phone.keeper.get()).toMatchObject({ user: "ada" });
    phone.keeper.stop();

    // reopened with no server in reach, it does not act as whoever that access names either
    world.reachable = false;
    const reopened = open(world, install);
    await reopened.keeper.restored;
    expect(reopened.actingAs()).not.toBe("mal");
    reopened.keeper.stop();
    await world.server.close();
  });

  test("once the server says nobody is signed in, a reopen with no server in reach is signed out", async () => {
    const world = await start();
    const install = createInstall();
    const phone = open(world, install);
    await phone.keeper.refresh();
    expect(phone.actingAs()).toBe("ada");

    // Ada signs out with the auth library, which tells the client to ask again
    world.who = undefined;
    await phone.keeper.refresh();
    expect(phone.keeper.get().state).toBe("signed-out");
    phone.keeper.stop();

    // the tab is reopened on a train: the access it was signed is still in its database
    world.reachable = false;
    const reopened = open(world, install);
    await reopened.keeper.restored;
    expect(reopened.keeper.get().state).toBe("signed-out");
    expect(reopened.actingAs() ?? "").toBe("");
    // asking again without reaching the server changes nothing, now or at the next reopen
    await reopened.keeper.refresh();
    expect(reopened.actingAs() ?? "").toBe("");
    reopened.keeper.stop();
    const again = open(world, install);
    await again.keeper.restored;
    expect(again.keeper.get().state).toBe("signed-out");
    expect(again.actingAs() ?? "").toBe("");

    // she signs in again and the server signs for this device: that, and only that, ends it
    world.reachable = true;
    world.who = "ada";
    world.time.advance({ minutes: 1 });
    await again.keeper.refresh();
    expect(again.actingAs()).toBe("ada");
    again.keeper.stop();
    world.reachable = false;
    const later = open(world, install);
    await later.keeper.restored;
    expect(later.actingAs()).toBe("ada");
    later.keeper.stop();
    await world.server.close();
  });

  test("signed out, then signed in by a page that went elsewhere and came back: the reopened device asks by itself", async () => {
    const world = await start();
    const install = createInstall();
    const phone = open(world, install);
    await phone.keeper.refresh();
    await phone.keeper.signOut();
    phone.keeper.stop();

    // a sign-in by redirect: the page left, the session was made where sign-in lives, and the
    // page is opened again with nothing to tell the client what happened
    world.time.advance({ minutes: 1 });
    const reopened = open(world, install);
    await reopened.keeper.restored;
    // until the server has signed for it, it acts as nobody
    expect(reopened.actingAs() ?? "").toBe("");
    for (let turn = 0; turn < 50 && reopened.actingAs() !== "ada"; turn += 1) await settle();
    expect(reopened.actingAs()).toBe("ada");
    expect(reopened.keeper.get()).toMatchObject({ state: "signed-in", user: "ada" });
    reopened.keeper.stop();
    await world.server.close();
  });

  test("a 401 that is not the server's own word signs nobody out", async () => {
    const world = await start();
    const install = createInstall();
    const phone = open(world, install);
    await phone.keeper.refresh();
    world.portal = true;
    await phone.keeper.refresh();
    expect(phone.keeper.get().state).toBe("signed-in");
    expect(phone.actingAs()).toBe("ada");
    phone.keeper.stop();
    world.reachable = false;
    const reopened = open(world, install);
    await reopened.keeper.restored;
    expect(reopened.actingAs()).toBe("ada");
    reopened.keeper.stop();
    await world.server.close();
  });

  test("a reopened device asks for the organization it was working in", async () => {
    const world = await start();
    const install = createInstall();
    const phone = open(world, install);
    await phone.keeper.refresh();
    await phone.keeper.work({ organizationId: "globex" });
    phone.keeper.stop();

    world.questions.length = 0;
    const reopened = open(world, install);
    await reopened.keeper.restored;
    await settle();
    expect(world.questions.length).toBeGreaterThan(0);
    expect(world.questions[0]?.working).toEqual({ organizationId: "globex" });
    reopened.keeper.stop();
    await world.server.close();
  });

  test("one copy is one person's: somebody else signing in on it is signed nothing, and its key stays hers", async () => {
    const world = await start();
    const install = createInstall();
    const phone = open(world, install);
    await phone.keeper.refresh();
    expect(phone.actingAs()).toBe("ada");
    const held = () => world.server.$mesh.grants.latest(PHONE.peerId)?.account;

    // Ben signs in over her, with no sign-out between
    world.who = "ben";
    world.questions.length = 0;
    await phone.keeper.refresh();
    expect(phone.keeper.get()).toMatchObject({ state: "signed-out", user: "ben" });
    expect(phone.actingAs() ?? "").toBe("");
    expect(held()).toBe("ada");
    // no question carried a proof made for his session
    expect(world.questions.filter((question) => question.proof !== undefined)).toHaveLength(1);

    // after a sign-out too, and after a reopen: the copy is still hers
    world.who = undefined;
    await phone.keeper.refresh();
    world.who = "ben";
    await phone.keeper.refresh();
    expect(phone.keeper.get()).toMatchObject({ state: "signed-out", user: "ben" });
    phone.keeper.stop();
    const reopened = open(world, install);
    await reopened.keeper.refresh();
    expect(reopened.keeper.get()).toMatchObject({ state: "signed-out", user: "ben" });
    expect(held()).toBe("ada");

    // and she is signed in on it again as before
    world.who = "ada";
    await reopened.keeper.refresh();
    expect(reopened.keeper.get()).toMatchObject({ state: "signed-in", user: "ada" });
    expect(reopened.actingAs()).toBe("ada");
    reopened.keeper.stop();
    await world.server.close();
  });

  test("a challenge sealed for somebody else is not signed, whatever the answer says it is for", async () => {
    const world = await start();
    const phone = open(world, createInstall(), { owner: "ada" });
    await phone.keeper.refresh();
    expect(phone.actingAs()).toBe("ada");

    // Mal's session, and something on the way that says the challenge is Ada's
    world.who = "mal";
    world.claimed = "ada";
    world.questions.length = 0;
    await phone.keeper.refresh();
    // the seal is the server's word on whose it is: nothing was signed over it
    const proofs = world.questions.flatMap((question) => question.proof?.challenge.seal ?? []);
    expect(proofs).toHaveLength(1);
    expect(world.server.$mesh.grants.latest(PHONE.peerId)?.account).toBe("ada");
    expect(phone.actingAs()).toBe("ada");
    phone.keeper.stop();
    await world.server.close();
  });

  test("the copy nobody is signed in on names no device, and says who is signed in", async () => {
    const world = await start("ben");
    const tablet = open(world, createInstall(), { owner: null });
    await tablet.keeper.refresh();
    expect(tablet.keeper.get()).toMatchObject({ state: "signed-out", user: "ben" });
    expect(world.questions.length).toBeGreaterThan(0);
    expect(world.questions.every((question) => question.device === undefined)).toBe(true);
    expect(world.server.$mesh.grants.latest(PHONE.peerId)).toBeUndefined();
    world.who = undefined;
    await tablet.keeper.refresh();
    expect(tablet.keeper.get()).toEqual({
      state: "signed-out",
      server: world.server.$mesh.engine.peerId,
    });
    tablet.keeper.stop();
    await world.server.close();
  });

  test("a clock far ahead of the server's asks less and less often, not once a second for ever", async () => {
    const world = await start();
    // four days ahead: past half of seven by its own clock, and fresh by the server's
    world.ahead = { hours: 96 };
    const phone = open(world, createInstall());
    await phone.keeper.refresh();
    expect(phone.keeper.get().state).toBe("signed-in");
    world.questions.length = 0;
    for (let second = 0; second < 600; second += 1) {
      world.time.advance({ seconds: 1 });
      await settle();
    }
    const asked = world.questions.length;
    // it goes on asking, and backs off: a second, two, four, up to five minutes
    expect(asked).toBeGreaterThan(3);
    expect(asked).toBeLessThan(30);
    expect(phone.actingAs()).toBe("ada");

    // an answer that changes something starts the count again
    world.time.advance({ hours: 60 });
    for (let turn = 0; turn < 20; turn += 1) await settle();
    world.questions.length = 0;
    for (let second = 0; second < 3; second += 1) {
      world.time.advance({ seconds: 1 });
      await settle();
    }
    expect(world.questions.length).toBeGreaterThan(0);
    phone.keeper.stop();
    await world.server.close();
  });

  test("a clock that agrees with the server's asks once when half the lifetime has passed", async () => {
    const world = await start();
    const phone = open(world, createInstall());
    await phone.keeper.refresh();
    world.questions.length = 0;
    world.time.advance({ hours: 83 });
    await settle();
    expect(world.questions).toHaveLength(0);
    world.time.advance({ hours: 2 });
    for (let turn = 0; turn < 20; turn += 1) await settle();
    // asked once, with a second question for the proof its old challenge no longer makes:
    // renewed, and nothing more is due
    expect(world.questions).toHaveLength(2);
    expect(phone.grants.latest(PHONE.peerId)?.issuedAt.equals(world.time.now())).toBe(true);
    world.time.advance({ hours: 1 });
    for (let turn = 0; turn < 20; turn += 1) await settle();
    expect(world.questions).toHaveLength(2);
    phone.keeper.stop();
    await world.server.close();
  });

  test("what it kept and cannot read is not taken for signed in: it acts as nobody until the server answers", async () => {
    const world = await start();
    const install = createInstall();
    const phone = open(world, install);
    await phone.keeper.refresh();
    expect(phone.actingAs()).toBe("ada");
    phone.keeper.stop();

    // reopened with no server in reach, and a database that will not say what was kept
    world.reachable = false;
    world.unreadable = true;
    const reopened = open(world, install);
    await reopened.keeper.restored;
    expect(reopened.actingAs() ?? "").toBe("");
    expect(reopened.keeper.get().state).toBe("signed-out");
    // the server in reach again: it says who is signed in, and the device is hers as before
    world.reachable = true;
    world.unreadable = false;
    await reopened.keeper.refresh();
    expect(reopened.actingAs()).toBe("ada");
    reopened.keeper.stop();
    await world.server.close();
  });

  test("a connection the server keeps refusing is asked about less and less often", async () => {
    const world = await start();
    const phone = open(world, createInstall());
    await phone.keeper.refresh();
    world.questions.length = 0;

    // ten minutes of a join refused every second: the link dials again by itself each time
    for (let second = 0; second < 600; second += 1) {
      world.time.advance({ seconds: 1 });
      phone.link("refused");
      await settle();
    }
    const asked = world.questions.length;
    expect(asked).toBeGreaterThan(3);
    // a second, then two, then four, up to five minutes: about ten questions, not six hundred
    expect(asked).toBeLessThan(30);

    // a connection that proves itself starts the count again: the next refusal is asked about at once
    phone.link("proven");
    world.questions.length = 0;
    world.time.advance({ seconds: 1 });
    phone.link("refused");
    await settle();
    expect(world.questions.length).toBeGreaterThan(0);
    phone.keeper.stop();
    await world.server.close();
  });
});
