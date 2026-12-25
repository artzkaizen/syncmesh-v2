import type { Mesh } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { MAX_TIMER_MS, Temporal, backoff } from "@syncmesh/temporal";

import type { workingKeys } from "../access/choice.js";
import type { ActivePartitions } from "../acting.js";
import type { DeviceMemory } from "../install-memory.js";
import type { SignedAnswer } from "./access-answer.js";
import type { WrittenBelieved } from "./believed.js";
import type { Carrier } from "./carrier.js";
import type { DeviceKey } from "./proving.js";
import type { ClientStatus } from "./status-reading.js";
import type { DeviceId } from "./status.js";

import { readAnswer } from "./access-answer.js";
import { rememberAccess } from "./access-kept.js";
import { followServerKeys, type KeptKeys } from "./access-keys.js";
import { createLiveAccess } from "./access-live.js";
import { createOpened } from "./access-opened.js";
import { RETRY, SPACING, createReading, watchOwnAccess } from "./access-watch.js";
import { createProver } from "./proving.js";
import { createServerLinks } from "./server-links.js";

/** What the server last said about this device, as plain data that crosses a port. */
export interface AccessReading {
  /** What the client's status says in place of what follows from the rest. */
  readonly said?: Pick<ClientStatus, "state" | "message"> | undefined;
  /**
   * `unasked` before the server has been asked; `unreached` when it could not be; `signed-out`
   * when nobody is signed in; `withdrawn` when the server ended this device's access;
   * `keys-changed` when the server signs with another key than the one this device recorded;
   * `absent` on a device that keeps no access itself.
   */
  readonly state:
    | "absent"
    | "unasked"
    | "unreached"
    | "signed-out"
    | "signed-in"
    | "withdrawn"
    | "keys-changed";
  /** The server's own device: whose receipt reads `accepted`. */
  readonly server?: DeviceId;
  /** What this device believes of its server's keys, for another copy of it to start from. */
  readonly keys?: WrittenBelieved | undefined;
  /** This device believes other keys than its copy was opened with: the copy is opened again. */
  readonly reopen?: true;
  /** Whoever is signed in. */
  readonly user?: string;
  /** Which partition of each kind the sign-in session has active: where a new tab starts. */
  readonly active?: ActivePartitions;
  /** How many partitions this device's access names. */
  readonly partitions?: number;
  /** Set while its connections run over an HTTP stream, because a WebSocket cannot open. */
  readonly over?: "stream";
}

/** What was heard, and that the connections run over HTTP where they do. */
const overStream = (reading: AccessReading, { using }: Carrier): AccessReading =>
  using?.() === "stream" ? { ...reading, over: "stream" } : reading;

/** A device's access, as its client and every tab of it read and steer it. */
export interface AccessDesk {
  readonly get: () => AccessReading;
  readonly subscribe: (listener: () => void) => () => void;
  /** Asks the server again who this device is: after a sign-in or a sign-out. */
  readonly refresh: () => Promise<void>;
  /** Says where somebody on this device is working, so its access covers it when it can. */
  readonly work: (active: ActivePartitions) => Promise<void>;
  /**
   * Holds one partition on this device from now on, across restarts, or no longer. For a
   * partition its person is in by a role held around it, which is held once it is opened; one
   * they are named in is held as long as they are.
   */
  readonly hold: (partition: string, held: boolean) => Promise<void>;
  /**
   * Stops acting as anybody on this device, and keeps it so across restarts, until the server
   * signs access for whoever is signed in then. It is asked at the next `refresh`, and once each
   * time the device is opened.
   */
  readonly signOut: () => Promise<void>;
  /**
   * Believes the keys the server now signs with, on a device that heard no signed word of the
   * change: it trusts the server's address and its own sign-in again, as the first time.
   */
  readonly acceptKeys: () => Promise<void>;
}

export interface KeeperDeps {
  readonly mesh: Pick<Mesh, "grants" | "auth" | "transports" | "engine">;
  readonly carrier: Carrier;
  /** This device's own key: what proves to the server that a question is this device's. */
  readonly key: DeviceKey;
  /** The key this device recorded as its server's. */
  readonly server: PeerId;
  /** What it does about the keys the server has; absent, it follows none but the one it recorded. */
  readonly keys?: KeptKeys | undefined;
  /** The schema's kinds of partition, and what each is within. */
  readonly kinds: Parameters<typeof workingKeys>[1];
  readonly clock: () => Temporal.Instant;
  /** Runs something later; answers what cancels it. */
  readonly schedule: (run: () => void, after: Temporal.Duration) => () => void;
  readonly memory: DeviceMemory;
  /**
   * Whose copy this is, on a device that keeps one copy per person: that person's id, or `null`
   * for the copy nobody is signed in on. Access for anybody else is not taken here; the reading
   * says who is signed in, and the device opens that person's own copy. Absent, on a device with
   * one copy: it follows whoever is signed in.
   */
  readonly owner?: string | null | undefined;
  /**
   * Nobody is signed in on this copy as it opens, whatever it kept: it was opened because
   * somebody signed out. It says so at once, and then asks the server who is here.
   */
  readonly signedOut?: boolean | undefined;
}

/** A device's access as the thing that keeps it: the desk, and what its host waits on and stops. */
export interface AccessKeeper extends AccessDesk {
  readonly stop: () => void;
  /** Resolves once this device acts as whoever it already held access for, before the server is asked. */
  readonly restored: Promise<void>;
}

/** Nobody: what a device acts as once it is signed out. An empty account is no account. */
const NOBODY = { account: "", claims: {} };
/** A wait as a timer can hold it: no longer than the longest one a host's timer takes. */
const timerWait = (after: Temporal.Duration): Temporal.Duration =>
  Temporal.Duration.from({ milliseconds: Math.min(MAX_TIMER_MS, after.total("milliseconds")) });

/**
 * When to ask again with nobody asking: once half the access's lifetime has passed. A device
 * whose access gives it nothing has no connection to hear over, so it asks every few minutes.
 *
 * @param live How many partitions the access still gives the device.
 * @param unchanged How many answers in a row handed back the access this device already held.
 */
const renewalDue = (
  grant: Grant,
  live: number,
  now: Temporal.Instant,
  unchanged: number,
): Temporal.Duration => {
  if (live === 0) return RETRY.most;
  const half = grant.issuedAt.until(grant.expiresAt).total("milliseconds") / 2;
  const due = grant.issuedAt.add({ milliseconds: Math.floor(half) });
  // never at once, and less and less often while asking changes nothing: a device whose clock
  // runs far ahead of its server's is due by its own clock and fresh by the server's, for ever
  const least = unchanged === 0 ? SPACING : backoff(RETRY, unchanged);
  const wait = Math.max(least.total("milliseconds"), due.epochMilliseconds - now.epochMilliseconds);
  return Temporal.Duration.from({ milliseconds: wait });
};

/**
 * Keeps one device's access without being asked: enrols, renews when half its lifetime has
 * passed, follows a narrower or wider access the moment it arrives, and leaves when the server
 * says nobody is signed in. Nothing here ever stops a write: access that has lapsed with no
 * server in reach is still what this device writes under.
 */
export function keepAccess(deps: KeeperDeps): AccessKeeper {
  const { mesh, carrier, clock, schedule, memory } = deps;
  const self = mesh.engine.peerId;
  const heard = createReading({ state: "unasked", server: deps.server });
  const { say } = heard;
  let working: ActivePartitions = {};
  /** Acting as nobody, and asking nothing by itself, until `refresh`. */
  let ended = false;
  const kept = rememberAccess(memory, mesh.engine.log);
  let stopped = false;
  let failures = 0;
  /** Answers in a row that handed back the access this device already held. */
  let unchanged = 0;
  let cancel = (): void => undefined;
  const links = createServerLinks(mesh, carrier);
  /** Whose copy this is: its owner's, or on a device with one copy, whoever it was last signed for. */
  const person = (): string | null | undefined =>
    deps.owner === undefined ? (kept.user() ?? mesh.grants.latest(self)?.account) : deps.owner;
  const prove = createProver({ carrier, key: deps.key, server: deps.server, person });
  const live = createLiveAccess(mesh, deps.server);
  const opened = createOpened({ mesh, live, self, kept, kinds: deps.kinds });
  const later = (after: Temporal.Duration): void => {
    cancel();
    // after whatever question is out, never joined to it: that one planned this very timer, and
    // joining it would leave nothing planned
    cancel = schedule(() => void (asking ?? Promise.resolve()).then(ask), timerWait(after));
  };

  /** Acts as whoever this access names, connects where it reaches, and plans its renewal. */
  const adopt = (grant: Grant): void => {
    // the session does not end with the access: a device goes on writing after it lapses
    mesh.auth.update({ principal: live.principal(grant), expiresAt: null });
    const partitions = live.partitions(grant);
    void links.reach(partitions);
    later(renewalDue(grant, partitions.length, clock(), unchanged));
  };

  /**
   * Acts as nobody, and keeps it so: reopened with no server in reach, this device must not act
   * as whoever was here, nor follow access that arrives for them.
   */
  const leave = async (elsewhere?: string): Promise<void> => {
    cancel();
    ended = true;
    const forgotten = kept.end();
    mesh.auth.update({ principal: NOBODY, expiresAt: null });
    await forgotten;
    await links.reach([]);
    say(
      elsewhere === undefined
        ? { state: "signed-out", server: deps.server }
        : { state: "signed-out", server: deps.server, user: elsewhere },
    );
  };

  /** The server was not reached, or what it said could not be used: said, and tried again later. */
  const unreached = (why: string, cause?: Error): void => {
    mesh.engine.log.warn("access.failed", `this device could not renew its access: ${why}`, {
      cause,
    });
    failures += 1;
    if (heard.get().state === "unasked") say({ ...heard.get(), state: "unreached" });
    later(backoff(RETRY, failures));
  };

  let asking: Promise<void> | undefined;
  /** Takes access the server signed for this copy's own person, and acts under it. */
  const take = async (answer: SignedAnswer): Promise<void> => {
    // kept before the access is: a reopen never finds access with nobody recorded as asking for it
    await kept.follow(answer.user);
    await live.take(answer.ended);
    const before = { held: mesh.grants.latest(self), unchanged };
    const registered = mesh.grants.register(answer.access);
    if (registered.isErr())
      return unreached("the access it was sent does not verify", registered.error);
    const grant = mesh.grants.latest(self) ?? registered.value;
    if (grant.device !== self || grant.account !== answer.user)
      return unreached("the access it was sent is not this device's, for whoever is signed in");
    // counted from before it was registered: registering tells whoever follows access, too
    unchanged = before.held?.issuedAt.equals(grant.issuedAt) === true ? before.unchanged + 1 : 0;
    adopt(grant);
    const given = live.partitions(grant).length;
    const state = answer.withdrawn && given === 0 ? "withdrawn" : "signed-in";
    const { user, active } = answer;
    say({ server: deps.server, user, active, state, partitions: given });
  };
  const following = followServerKeys(deps.keys, (keys) => {
    cancel();
    say({ ...heard.get(), state: "keys-changed", keys, reopen: true });
  });
  const question = async (): Promise<void> => {
    const answered = await prove(working);
    if (stopped || ended) return;
    if (answered.isErr()) return unreached("the server was not reached", answered.error);
    // a signed word of new keys is followed, and says so itself
    if (await following.hear(answered.value)) return;
    const answer = readAnswer(answered.value, { server: deps.server, person: person() });
    if (answer.kind === "signed-out") return leave();
    if (answer.kind === "unusable") return unreached(answer.why);
    failures = 0;
    if (answer.kind === "keys-changed") {
      following.offer(answer.server, answered.value);
      return say({ server: deps.server, user: answer.user, state: "keys-changed" });
    }
    // somebody else is signed in than this copy belongs to: nothing of theirs is taken here, and
    // this copy's key was signed nothing under their name
    if (answer.kind === "elsewhere") return leave(answer.user);
    return take(answer.answer);
  };
  /** One question at a time: whoever asks while one is out waits for that answer. */
  const ask = (): Promise<void> => {
    asking ??= question().finally(() => (asking = undefined));
    return asking;
  };

  // access that arrives over a connection is followed the same as access asked for, when it is
  // for the account this device asked as: nobody else's was asked for from here
  const follow = (grant: Grant): void => {
    if (grant.device !== self || grant.account !== kept.user() || ended || stopped) return;
    const held = heard.get().partitions ?? 0;
    adopt(grant);
    if (heard.get().state === "unasked" || heard.get().state === "unreached") return;
    const given = live.partitions(grant).length;
    const withdrawn = given === 0 && held > 0;
    say({ ...heard.get(), state: withdrawn ? "withdrawn" : heard.get().state, partitions: given });
  };
  const unwatch = watchOwnAccess(mesh, live, clock, {
    follow,
    refused: () => {
      if (!ended) void ask();
    },
  });

  const restored = (async (): Promise<void> => {
    const last = await kept.restore();
    mesh.grants.open(last.held);
    // where somebody chose to work since this run began stands over what the last run kept
    if (last.working !== undefined && Object.keys(working).length === 0) working = last.working;
    // somebody has just signed out here: nobody acts, and nothing is asked until `refresh`
    if (deps.signedOut === true) return leave();
    if (last.ended) {
      // one person's own copy is opened because that person is here again: it acts as nobody
      // until the server has said so, without saying it was signed out
      if (deps.owner === undefined || deps.owner === null) await leave();
      else mesh.auth.update({ principal: NOBODY, expiresAt: null });
      // signed out is where this run starts, not where it must stay: whoever signed in since,
      // on a page that went elsewhere to do it, is found by asking
      ended = false;
      return;
    }
    // what this device already held is what it acts under until the server says otherwise
    const own = mesh.grants.latest(self);
    if (own !== undefined && own.account === kept.user()) adopt(own);
  })();
  const started = restored.then(() => (ended ? undefined : ask()));

  return {
    restored,
    get: () => overStream(heard.get(), carrier),
    subscribe: heard.subscribe,
    refresh: async () => {
      await started;
      // asked again as whoever is signed in now; what is kept says signed out until the server
      // has signed for this device
      ended = false;
      await asking;
      await ask();
    },
    work: async (active) => {
      working = active;
      await kept.work(active);
      await started;
      if (!(await opened.work(active)) && !ended) await ask();
    },
    hold: (partition, held) => restored.then(() => opened.hold(partition, held)),
    signOut: () => started.then(() => leave()),
    acceptKeys: following.accept,
    stop: () => {
      stopped = true;
      links.stop();
      cancel();
      unwatch();
    },
  };
}
