import type { Cursors, EngineOptions, Interest, RoomEventLog } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";
import type { Answer } from "@syncmesh/wire";

import {
  createEngine,
  createMemoryEventStore,
  createMemoryStateStore,
  createValidator,
  openEngine,
} from "@syncmesh/engine";
import {
  createHlcClock,
  parsePartitionKey,
  type CellValue,
  type ColumnName,
  type PartitionKey,
  type Procedure,
  type RowKey,
  type SchemaVersion,
  type TableName,
} from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { omitUndefined } from "@syncmesh/result";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openServerRooms, openStores } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createAnswerCarrier } from "@syncmesh/transport";
import {
  createGrantRegistry,
  createIdentity,
  decodeAndVerify,
  issueGrant,
  parseGrant,
  signEvent,
  type Identity,
} from "@syncmesh/wire";

import type { RelayFrame } from "../frames.js";
import type { RelayHostOptions } from "../host.js";
import type { RelayRoom, RelayRoomOptions } from "../room.js";
import type { RelaySocket, SendOutcome } from "../sender.js";
import type { RelayDial } from "../transport.js";

import { decodeRelayFrame } from "../frame-decode.js";
import { joinCore, joinFrame } from "../frames.js";
import { createRelayHost } from "../host.js";
import { proveJoin } from "../proof.js";
import { openRelayRoom } from "../room.js";
import { isHello, secureLink } from "../secure.js";

const org = partition("org", { roles: ranked("member") });
export const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: org,
      allow: ({ role }) => ({ $default: role("member") }),
    },
  },
});

export const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
export const ACME = parsePartitionKey("org:acme").unwrap();
export const GLOBEX = parsePartitionKey("org:globex").unwrap();
export const ISSUER = createIdentity(seed(1)).unwrap();

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const NOTES = "notes" as TableName;
const ID = "id" as ColumnName;
const BODY = "body" as ColumnName;
const CREATE = "notes.create" as Procedure;
const key = (k: string) => k as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** Overrides for a re-mint: a later `now` is what makes one grant supersede another. */
interface MintOptions {
  readonly now?: Temporal.Instant;
  readonly partitions?: readonly PartitionKey[];
  /** The grant this one is issued over: a partition only it names has ended. */
  readonly replaces?: Uint8Array | undefined;
}

export const createRelayGrant = (
  device: Identity,
  account: string,
  { now = T0, partitions = [ACME, GLOBEX], replaces }: MintOptions = {},
) =>
  issueGrant(ISSUER, {
    account,
    device: device.peerId,
    role: "member",
    partitions,
    validFor: Temporal.Duration.from({ days: 1 }),
    now,
    replaces: replaces && parseGrant(replaces, ISSUER.peerId).unwrap(),
  });

/**
 * One granted peer: engine with a real validator, registry seeded with its own grant. `partitions`
 * narrows that grant; `granted: false` leaves the registry empty, a device nobody admitted;
 * `schemaVersion` is the one its build declares (D31).
 */
export const peer = (
  n: number,
  account: string,
  startMs = 100,
  {
    partitions,
    granted = true,
    schemaVersion,
    compacts = false,
    keyHolder,
  }: {
    readonly partitions?: readonly PartitionKey[];
    readonly granted?: boolean;
    readonly schemaVersion?: SchemaVersion;
    /** Gives the engine a state store, which compaction needs: state is then not only the log. */
    readonly compacts?: boolean;
    /** The key holder this device believes: whose blanks it takes, and whose answers it keeps. */
    readonly keyHolder?: PeerId;
  } = {},
) => {
  const identity = createIdentity(seed(n)).unwrap();
  const grants = createGrantRegistry({ issuer: ISSUER.peerId, now: () => T0 });
  if (granted)
    grants.register(createRelayGrant(identity, account, omitUndefined({ partitions }))).unwrap();
  let ms = startMs;
  const clock = createHlcClock({ now: () => Temporal.Instant.fromEpochMilliseconds(ms++) });
  const options: EngineOptions = {
    peerId: identity.peerId,
    clock,
    store: createMemoryEventStore(),
    validate: createValidator({ schema, getGrant: (p) => grants.get(p) }),
    ...omitUndefined({
      schemaVersion,
      keyHolder,
      stateStore: compacts ? createMemoryStateStore() : undefined,
    }),
  };
  const engine = createEngine(options);
  /** The key holder's answers to this device's own writes, in the order they arrived. */
  const told: Answer[] = [];
  const answers = createAnswerCarrier({
    self: identity.peerId,
    keyHolder,
    onAnswer: (answer) => told.push(answer),
  });
  /** This device's writes with no answer for good yet: what a join offers again. */
  const unanswered = async () => {
    const settled = (seq: number) =>
      told.some(
        (a) => a.seq <= seq && seq <= a.through && ["accepted", "refused"].includes(a.verdict),
      );
    const held = (await engine.eventsSince(new Map())).unwrapOr([]);
    return held.filter(({ event }) => event.peerId === identity.peerId && !settled(event.seqNum));
  };
  const context: TransportContext = {
    engine,
    identity,
    grants,
    now: () => T0,
    answers,
    // a device that believes no key holder keeps no answers, and has none to ask for again
    ...(keyHolder !== undefined && { unanswered }),
  };
  return { identity, grants, engine, context, told };
};

export type Peer = Pick<ReturnType<typeof peer>, "identity" | "grants" | "engine" | "context">;

/** One write on a peer, and the signed wire a relay would carry for it. */
export const write = async (
  p: Peer,
  id: string,
  body: string,
  partition = ACME,
): Promise<Uint8Array> => {
  const event = (
    await p.engine.mutate(
      CREATE,
      (tx) =>
        tx.insert(
          NOTES,
          key(id),
          new Map([
            [ID, id],
            [BODY, body],
          ]),
        ),
      { partition },
    )
  ).unwrap();
  return signEvent(event, p.identity).wire;
};

/** One delete on a peer, and the signed wire a relay would carry for it. */
export const remove = async (p: Peer, id: string, partition = ACME): Promise<Uint8Array> => {
  const event = (
    await p.engine.mutate(CREATE, (tx) => tx.delete(NOTES, key(id)), { partition })
  ).unwrap();
  return signEvent(event, p.identity).wire;
};

export const relayNoteBody = (p: Peer, id: string): CellValue | undefined =>
  p.engine.row(NOTES, key(id))?.get(BODY);

/** One edit of a note's body on a peer: the event, for a test that signs or sends it itself. */
export const editNote = async (p: Peer, id: string, body: string, partition = ACME) =>
  (
    await p.engine.mutate(CREATE, (tx) => tx.update(NOTES, key(id), new Map([[BODY, body]])), {
      partition,
    })
  ).unwrap();

/** The relay-side stored entry for a signed wire. */
export const decodeTestEntry = (wire: Uint8Array) => decodeAndVerify(wire).unwrap();

/** `size` bytes all set to `fill`: distinct blobs whose sizes a test can add up by eye. */
export const filled = (fill: number, size: number) => Uint8Array.from({ length: size }, () => fill);

export const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until the condition holds or the deadline passes; answers whether it ever did. */
export const until = async (check: () => boolean, ms = 5000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await tick(15);
  }
  return check();
};

/** A socket the test scripts: outcomes on demand, everything sent kept for inspection. */
export const fakeSocket = () => {
  const sent: Uint8Array[] = [];
  const closedWith: string[] = [];
  let mode: SendOutcome = "sent";
  const socket: RelaySocket = {
    send: (frame) => {
      if (mode === "sent") sent.push(frame);
      return mode;
    },
    close: (reason) => void closedWith.push(reason ?? ""),
  };
  const frames = (): readonly RelayFrame[] => sent.map((f) => decodeRelayFrame(f).unwrap());
  return {
    socket,
    sent,
    closedWith,
    setMode: (next: SendOutcome) => void (mode = next),
    frames,
    ofKind: <K extends RelayFrame["kind"]>(kind: K) =>
      frames().filter((f): f is Extract<RelayFrame, { kind: K }> => f.kind === kind),
    /** How many events reached this socket, however they were packaged. */
    events: () =>
      frames().reduce(
        (n, f) => n + (f.kind === "page" ? f.events.length : f.kind === "relayed" ? 1 : 0),
        0,
      ),
  };
};

/**
 * The log a fixture room is opened over. A memory log of the room's own, as every relay keeps
 * one; or, with `SYNCMESH_ROOM_LOG=one-copy` in the environment, the whole log of a server's
 * engine over one-copy stores in memory (plan/api-redesign.md, 15.1, trial T1): the room's six
 * store calls are then answered from that server's event table, `append` hands each event to an
 * engine that judges nothing, and the room keeps no log of its own.
 */
export const roomLog = async (): Promise<RoomEventLog> => {
  if (process.env["SYNCMESH_ROOM_LOG"] !== "one-copy") return createMemoryEventStore();
  const stores = (await openStores(bunSqliteDriver(":memory:"), { oneCopy: true })).unwrap();
  const holder = createIdentity(seed(250)).unwrap();
  const engine = (
    await openEngine({
      peerId: holder.peerId,
      clock: createHlcClock({ now: () => T0 }),
      store: stores.events,
      stateStore: stores.state,
      atomic: stores.atomic,
      rows: "on-demand",
      parks: "caller",
    })
  ).unwrap();
  const rooms = (
    await openServerRooms({
      driver: stores.driver,
      events: stores.events,
      engine,
      holder,
      now: () => T0,
    })
  ).unwrap();
  return rooms.open(undefined);
};

/**
 * A room on a fresh memory log at this build's own protocol — the sealed link (D36) — for every
 * test that drives it through a real `relayTransport`; every option a test cares about is an
 * override.
 */
export const openRoom = async (overrides: Partial<RelayRoomOptions> = {}) =>
  (
    await openRelayRoom({
      name: "main",
      store: overrides.store ?? (await roomLog()),
      epoch: "epoch-1",
      keepaliveMs: 60_000,
      pageSize: 2,
      maxBacklog: 8,
      ...overrides,
    })
  ).unwrap();

/** A room that seats only devices holding a grant from {@link ISSUER} (D40), on a clock the test owns. */
export const gatedRoom = (overrides: Partial<RelayRoomOptions> = {}) =>
  openRoom({
    pageSize: 100,
    now: () => T0,
    trust: { issuers: [ISSUER.peerId], wait: Temporal.Duration.from({ milliseconds: 60 }) },
    ...overrides,
  });

/**
 * A room left open to v1 and v2 on purpose: most of this suite scripts a bare `joinFrame([1], …)`
 * at a fake socket to get at a room's behaviour *after* the join, and a handshake or a proof
 * there would be noise. What a v2 join has to prove is `join-proof.test.ts`'s business, and what
 * a sealed link has to do is `secure.test.ts`'s.
 */
export const scriptedRoom = (overrides: Partial<RelayRoomOptions> = {}) =>
  openRoom({ versions: [1, 2], ...overrides });

/**
 * A raw client on a sealed link (D36): answers the room's hello, seals what it sends, opens what
 * it hears, and keeps every frame the room said, decoded. What a probe of a real socket looks
 * like now that a room speaks a hello first — `send` and `frames` are in the clear, the wire is not.
 */
export const secureProbe = async (
  dial: () => Promise<RelayDial> | RelayDial,
  identity: Identity,
) => {
  const dialed = await dial();
  const link = secureLink(identity);
  const frames: RelayFrame[] = [];
  const raw: Uint8Array[] = [];
  let secured = (): void => undefined;
  const ready = new Promise<void>((resolve) => (secured = resolve));
  dialed.onFrame((bytes) => {
    raw.push(bytes);
    if (link.session() === undefined) {
      if (!isHello(bytes)) return;
      link.receive(bytes).unwrap();
      if (link.hello !== undefined) dialed.send(link.hello);
      secured();
      return;
    }
    const opened = link.receive(bytes);
    if (opened.isErr() || opened.value === undefined) return;
    const decoded = decodeRelayFrame(opened.value);
    if (decoded.isOk()) frames.push(decoded.value);
  });
  await ready;
  return {
    dialed,
    link,
    frames,
    /** Every byte the room sent, sealed or not — what a sniffer on the socket would hold. */
    raw,
    send: (plain: Uint8Array) => {
      const sealed = link.seal(plain);
      if (sealed === undefined) throw new Error("the probe's link is not secured");
      dialed.send(sealed);
    },
    join: (cursors: Cursors = new Map(), interest?: Interest) =>
      (() => {
        const sealed = link.seal(joinFrame([5], identity.peerId, cursors, interest));
        if (sealed === undefined) throw new Error("the probe's link is not secured");
        dialed.send(sealed);
      })(),
    ofKind: <K extends RelayFrame["kind"]>(kind: K) =>
      frames.filter((f): f is Extract<RelayFrame, { kind: K }> => f.kind === kind),
    close: () => dialed.close(),
  };
};

/** A v2 join: the identity signs the room's challenge over the join's own body (D33). */
export const signedJoin = (
  identity: Identity,
  nonce: Uint8Array,
  cursors: Cursors = new Map(),
  interest?: Interest,
  versions: readonly number[] = [2],
): Uint8Array =>
  joinFrame(
    versions,
    identity.peerId,
    cursors,
    interest,
    proveJoin(identity, nonce, joinCore(versions, identity.peerId, cursors, interest)),
  );

/** The challenge a scripted socket was sent — the room's first frame, or a throw naming its absence. */
export const relayChallenge = (s: ReturnType<typeof fakeSocket>): Uint8Array => {
  const challenge = s.ofKind("challenge")[0];
  if (challenge === undefined) throw new Error("the room sent no challenge");
  return challenge.nonce;
};

/**
 * An in-process dial onto a live room: frames both ways, async delivery, a closable end.
 *
 * Declared here rather than in each test that wants one, because every property a
 * `relayTransport` has is a property of it talking to a real room — three copies of this helper is
 * three chances for one of them to deliver frames synchronously and prove something the wire does
 * not do.
 */
export const dialTo = (room: RelayRoom) => {
  let dials = 0;
  const dial = (): RelayDial => {
    dials += 1;
    const frames = new Set<(frame: Uint8Array) => void>();
    const closes = new Set<() => void>();
    let open = true;
    const hangUp = (): void => {
      if (!open) return;
      open = false;
      conn.closed();
      // the close event lands after any frames already in flight, as on a real socket
      queueMicrotask(() => {
        for (const cb of closes) cb();
      });
    };
    // what the room sent before anyone was listening waits, as bytes on a real socket do: the
    // room speaks first now (D33), and a dial's caller subscribes only after `dial()` returns
    const backlog: Uint8Array[] = [];
    const socket: RelaySocket = {
      send: (frame) => {
        if (!open) return "dropped";
        // a frame accepted before close still delivers: TCP flushes what send() took
        const bytes = Uint8Array.from(frame);
        queueMicrotask(() => {
          if (frames.size === 0) {
            backlog.push(bytes);
            return;
          }
          for (const cb of frames) cb(bytes);
        });
        return "sent";
      },
      close: () => hangUp(),
    };
    const conn = room.connect(socket);
    return {
      send: (frame) => {
        if (!open) throw new Error("relay socket is not open");
        conn.receive(Uint8Array.from(frame));
      },
      onFrame: (cb) => {
        frames.add(cb);
        for (const bytes of backlog.splice(0)) cb(bytes);
        return () => void frames.delete(cb);
      },
      onClose: (cb) => {
        closes.add(cb);
        return () => void closes.delete(cb);
      },
      close: () => hangUp(),
    };
  };
  return { dial, dials: () => dials };
};

export { seed };

/**
 * A host over one fresh memory log per room, driven by `accept` and `gate` with no server under
 * it — for what the host decides before a socket exists. Every option is an override.
 */
export const memoryHost = (overrides: Partial<RelayHostOptions> = {}) =>
  createRelayHost({
    openRoomStore: async () => ({
      store: createMemoryEventStore(),
      epoch: "epoch-1",
      release: () => undefined,
    }),
    keepaliveMs: 60_000,
    ...overrides,
  });

/** An upgrade request for one room, as a client's dial would send it. */
export const dialRequest = (room: string) =>
  new Request(`http://relay.example/${room}`, {
    headers: { upgrade: "websocket", connection: "upgrade" },
  });
