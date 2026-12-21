import type { Mesh } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { MAX_TIMER_MS, Temporal, backoff, durationMs } from "@syncmesh/temporal";
import { createBackoff } from "@syncmesh/transport";

import type { ActivePartitions } from "../acting.js";
import type { DeviceMemory } from "../install-memory.js";
import type { Carrier } from "./carrier.js";
import type { DeviceKey } from "./proving.js";
import type { DeviceId } from "./status.js";

import { workingKeys } from "../access/choice.js";
import { readAnswer } from "./access-answer.js";
import { rememberAccess } from "./access-kept.js";
import { SERVER_LINK } from "./carrier.js";
import { createProver } from "./proving.js";
import { createServerLinks } from "./server-links.js";

/** What the server last said about this device, as plain data that crosses a port. */
export interface AccessReading {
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
  /** Whoever is signed in. */
  readonly user?: string;
  /** Which partition of each kind the sign-in session has active: where a new tab starts. */
  readonly active?: ActivePartitions;
  /** How many partitions this device's access names. */
  readonly partitions?: number;
}

/** A device's access, as its client and every tab of it read and steer it. */
export interface AccessDesk {
  readonly get: () => AccessReading;
  readonly subscribe: (listener: () => void) => () => void;
  /** Asks the server again who this device is: after a sign-in or a sign-out. */
  readonly refresh: () => Promise<void>;
  /** Says where somebody on this device is working, so its access covers it when it can. */
  readonly work: (active: ActivePartitions) => Promise<void>;
  /**
   * Stops acting as anybody on this device, and keeps it so across restarts, until the server
   * signs access for whoever is signed in then. It is asked at the next `refresh`, and once each
   * time the device is opened.
   */
  readonly signOut: () => Promise<void>;
}

export interface KeeperDeps {
  readonly mesh: Pick<Mesh, "grants" | "auth" | "transports" | "engine">;
  readonly carrier: Carrier;
  /** This device's own key: what proves to the server that a question is this device's. */
  readonly key: DeviceKey;
  /** The key this device recorded as its server's. */
  readonly server: PeerId;
  readonly kinds: readonly string[];
  readonly clock: () => Temporal.Instant;
  /** Runs something later; answers what cancels it. */
  readonly schedule: (run: () => void, after: Temporal.Duration) => () => void;
  readonly memory: DeviceMemory;
}

/** A device's access as the thing that keeps it: the desk, and what its host waits on and stops. */
export interface AccessKeeper extends AccessDesk {
  readonly stop: () => void;
  /** Resolves once this device acts as whoever it already held access for, before the server is asked. */
  readonly restored: Promise<void>;
}

/** Nobody: what a device acts as once it is signed out. An empty account is no account. */
const NOBODY = { account: "", claims: {} };
const RETRY = {
  first: Temporal.Duration.from({ seconds: 1 }),
  most: Temporal.Duration.from({ minutes: 5 }),
};
/** The least time between two questions a dropped connection causes. */
const SPACING = Temporal.Duration.from({ seconds: 1 });

const sameReading = (a: AccessReading, b: AccessReading): boolean =>
  a.state === b.state &&
  a.user === b.user &&
  a.partitions === b.partitions &&
  JSON.stringify(a.active) === JSON.stringify(b.active);

/** A wait as a timer can hold it: no longer than the longest one a host's timer takes. */
const timerWait = (after: Temporal.Duration): Temporal.Duration =>
  Temporal.Duration.from({ milliseconds: Math.min(MAX_TIMER_MS, after.total("milliseconds")) });

/** Whoever an access names, as who a device acts as under it. */
const grantPrincipal = (grant: Grant) => {
  const principal = { account: grant.account, claims: grant.claims };
  return grant.role === undefined ? principal : { ...principal, role: grant.role };
};

/**
 * When to ask again with nobody asking: once half the access's lifetime has passed. A device
 * whose access names nothing has no connection to hear over, so it asks every few minutes.
 */
const renewalDue = (grant: Grant, now: Temporal.Instant): Temporal.Duration => {
  if (grant.partitions.length === 0) return RETRY.most;
  const half = grant.issuedAt.until(grant.expiresAt).total("milliseconds") / 2;
  const due = grant.issuedAt.add({ milliseconds: Math.floor(half) });
  // never at once: a device whose clock runs far ahead would otherwise ask without pause
  const wait = Math.max(
    SPACING.total("milliseconds"),
    due.epochMilliseconds - now.epochMilliseconds,
  );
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
  const listeners = new Set<() => void>();
  let reading: AccessReading = { state: "unasked", server: deps.server };
  let working: ActivePartitions = {};
  /** Acting as nobody, and asking nothing by itself, until `refresh`. */
  let ended = false;
  const kept = rememberAccess(memory);
  let stopped = false;
  let failures = 0;
  let cancel = (): void => undefined;
  const links = createServerLinks(mesh, carrier);
  const prove = createProver(carrier, deps.key);
  // a connection the server keeps refusing is asked about a second later, then two, up to minutes
  const pacing = createBackoff({
    now: () => clock().epochMilliseconds,
    firstMs: durationMs(SPACING),
    maxMs: durationMs(RETRY.most),
  });

  const say = (next: AccessReading): void => {
    if (sameReading(reading, next)) return;
    reading = next;
    for (const listener of listeners) listener();
  };

  const later = (after: Temporal.Duration): void => {
    cancel();
    // after whatever question is out, never joined to it: that one planned this very timer, and
    // joining it would leave nothing planned
    cancel = schedule(() => void (asking ?? Promise.resolve()).then(ask), timerWait(after));
  };

  /** Acts as whoever this access names, connects where it reaches, and plans its renewal. */
  const adopt = (grant: Grant): void => {
    // the session does not end with the access: a device goes on writing after it lapses
    mesh.auth.update({ principal: grantPrincipal(grant), expiresAt: null });
    void links.reach(grant.partitions);
    later(renewalDue(grant, clock()));
  };

  /**
   * Acts as nobody, and keeps it so: reopened with no server in reach, this device must not act
   * as whoever was here, nor follow access that arrives for them.
   */
  const leave = async (): Promise<void> => {
    cancel();
    ended = true;
    const forgotten = kept.end();
    mesh.auth.update({ principal: NOBODY, expiresAt: null });
    await forgotten;
    await links.reach([]);
    say({ state: "signed-out", server: deps.server });
  };

  /** The server was not reached, or what it said could not be used: said, and tried again later. */
  const unreached = (why: string, cause?: Error): void => {
    mesh.engine.log.warn("access.failed", `this device could not renew its access: ${why}`, {
      cause,
    });
    failures += 1;
    if (reading.state === "unasked") say({ ...reading, state: "unreached" });
    later(backoff(RETRY, failures));
  };

  let asking: Promise<void> | undefined;
  const question = async (): Promise<void> => {
    const answered = await prove(working);
    if (stopped || ended) return;
    if (answered.isErr()) return unreached("the server was not reached", answered.error);
    const answer = readAnswer(answered.value);
    if (answer.kind === "signed-out") return leave();
    if (answer.kind === "unreadable")
      return unreached(`the server answered ${answered.value.status}`);
    failures = 0;
    const said = { server: deps.server, user: answer.user, active: answer.active };
    if (answer.server !== deps.server) return say({ ...said, state: "keys-changed" });
    // kept before the access is: a reopen never finds access with nobody recorded as asking for it
    await kept.follow(answer.user);
    const registered = mesh.grants.register(answer.access);
    if (registered.isErr())
      return unreached("the access it was sent does not verify", registered.error);
    const grant = mesh.grants.latest(self) ?? registered.value;
    if (grant.device !== self || grant.account !== answer.user)
      return unreached("the access it was sent is not this device's, for whoever is signed in");
    adopt(grant);
    const nothing = grant.partitions.length === 0;
    say({
      ...said,
      state: answer.withdrawn && nothing ? "withdrawn" : "signed-in",
      partitions: grant.partitions.length,
    });
  };
  /** One question at a time: whoever asks while one is out waits for that answer. */
  const ask = (): Promise<void> => {
    asking ??= question().finally(() => (asking = undefined));
    return asking;
  };

  // access that arrives over a connection is followed the same as access asked for, when it is
  // for the account this device asked as: nobody else's was asked for from here
  const offGrants = mesh.grants.onRegistered((grant) => {
    if (grant.device !== self || grant.account !== kept.user() || ended || stopped) return;
    const held = reading.partitions ?? 0;
    adopt(grant);
    if (reading.state === "unasked" || reading.state === "unreached") return;
    const withdrawn = grant.partitions.length === 0 && held > 0;
    say({
      ...reading,
      state: withdrawn ? "withdrawn" : reading.state,
      partitions: grant.partitions.length,
    });
  });
  // a connection the server closed or refused may mean this device's access changed: ask. One
  // that goes on being refused is asked about less and less often, until it proves itself
  const offLinks = mesh.transports.onLinkEvent((event) => {
    if (!event.transport.startsWith(SERVER_LINK) || ended) return;
    if (event.kind === "proven") return pacing.succeeded(event.transport);
    if (event.kind === "dropped" || !pacing.ready(event.transport)) return;
    pacing.failed(event.transport);
    void ask();
  });

  const covers = (active: ActivePartitions): boolean => {
    const held = mesh.grants.latest(self)?.partitions ?? [];
    return workingKeys(active, deps.kinds).every((key) => held.some((each) => each === key));
  };

  const restored = (async (): Promise<void> => {
    const last = await kept.restore();
    // where somebody chose to work since this run began stands over what the last run kept
    if (last.working !== undefined && Object.keys(working).length === 0) working = last.working;
    if (last.ended) {
      await leave();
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
    get: () => reading,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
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
      if (!ended && !covers(active)) await ask();
    },
    signOut: async () => {
      await started;
      await leave();
    },
    stop: () => {
      stopped = true;
      links.stop();
      cancel();
      offGrants();
      offLinks();
    },
  };
}
