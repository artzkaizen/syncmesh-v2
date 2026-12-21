import type { Mesh } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { MAX_TIMER_MS, Temporal, backoff } from "@syncmesh/temporal";

import type { ActivePartitions } from "../acting.js";
import type { Carrier } from "./carrier.js";
import type { DeviceId } from "./status.js";

import { workingKeys } from "../access/choice.js";
import { readAnswer } from "./access-answer.js";
import { SERVER_LINK } from "./carrier.js";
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
  /** Stops acting as anybody on this device, until the next `refresh`. */
  readonly signOut: () => Promise<void>;
}

/** What a keeper remembers across restarts, beside the device's key. */
export interface DeviceMemory {
  readonly read: (key: string) => Promise<string | undefined>;
  readonly keep: (key: string, value: string) => Promise<void>;
}

export interface KeeperDeps {
  readonly mesh: Pick<Mesh, "grants" | "auth" | "transports" | "engine">;
  readonly carrier: Carrier;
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
const ENDED = "access.ended";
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
  let ended = false;
  let stopped = false;
  let failures = 0;
  let lastAsked: Temporal.Instant | undefined;
  let cancel = (): void => undefined;
  const links = createServerLinks(mesh, carrier);

  const say = (next: AccessReading): void => {
    if (sameReading(reading, next)) return;
    reading = next;
    for (const listener of listeners) listener();
  };

  const later = (after: Temporal.Duration): void => {
    cancel();
    const capped = Temporal.Duration.from({
      milliseconds: Math.min(MAX_TIMER_MS, after.total("milliseconds")),
    });
    // after whatever question is out, never joined to it: that one planned this very timer, and
    // joining it would leave nothing planned
    cancel = schedule(() => void (asking ?? Promise.resolve()).then(ask), capped);
  };

  /**
   * When to ask again with nobody asking: once half the access's lifetime has passed. A device
   * whose access names nothing has no connection to hear over, so it asks every few minutes.
   */
  const nextAsk = (grant: Grant): Temporal.Duration => {
    if (grant.partitions.length === 0) return RETRY.most;
    const half = grant.issuedAt.until(grant.expiresAt).total("milliseconds") / 2;
    const due = grant.issuedAt.add({ milliseconds: Math.floor(half) });
    // never at once: a device whose clock runs far ahead would otherwise ask without pause
    const wait = Math.max(
      SPACING.total("milliseconds"),
      due.epochMilliseconds - clock().epochMilliseconds,
    );
    return Temporal.Duration.from({ milliseconds: wait });
  };

  /** Acts as whoever this access names, connects where it reaches, and plans its renewal. */
  const adopt = (grant: Grant): void => {
    const principal = { account: grant.account, claims: grant.claims };
    mesh.auth.update({
      principal: grant.role === undefined ? principal : { ...principal, role: grant.role },
      // the session does not end with the access: a device goes on writing after it lapses
      expiresAt: null,
    });
    void links.reach(grant.partitions);
    later(nextAsk(grant));
  };

  const leave = async (): Promise<void> => {
    cancel();
    mesh.auth.update({ principal: NOBODY, expiresAt: null });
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
    lastAsked = clock();
    const answered = await carrier.ask({ device: self, working });
    if (stopped || ended) return;
    if (answered.isErr()) return unreached("the server was not reached", answered.error);
    const answer = readAnswer(answered.value);
    if (answer.kind === "signed-out") return leave();
    if (answer.kind === "unreadable")
      return unreached(`the server answered ${String(answered.value.status)}`);
    failures = 0;
    const said = { server: deps.server, user: answer.user, active: answer.active };
    if (answer.server !== deps.server) return say({ ...said, state: "keys-changed" });
    const registered = mesh.grants.register(answer.access);
    if (registered.isErr())
      return unreached("the access it was sent does not verify", registered.error);
    const grant = mesh.grants.latest(self) ?? registered.value;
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

  // access that arrives over a connection is followed the same as access asked for
  const offGrants = mesh.grants.onRegistered((grant) => {
    if (grant.device !== self || ended || stopped) return;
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
  // a connection the server closed or refused may mean this device's access changed: ask, at
  // once, or when a second has passed since the last question
  const offLinks = mesh.transports.onLinkEvent((event) => {
    if (!event.transport.startsWith(SERVER_LINK) || ended) return;
    if (event.kind === "proven" || event.kind === "dropped") return;
    const since = lastAsked === undefined ? SPACING : lastAsked.until(clock());
    if (Temporal.Duration.compare(since, SPACING) >= 0) void ask();
    else later(SPACING.subtract(since));
  });

  const covers = (active: ActivePartitions): boolean => {
    const held = mesh.grants.latest(self)?.partitions ?? [];
    return workingKeys(active, deps.kinds).every((key) => held.some((each) => each === key));
  };

  const restored = (async (): Promise<void> => {
    ended = (await memory.read(ENDED)) === "1";
    if (ended) return leave();
    // what this device already held is what it acts under until the server says otherwise
    const own = mesh.grants.latest(self);
    if (own !== undefined) adopt(own);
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
      if (ended) await memory.keep(ENDED, "0");
      ended = false;
      await asking;
      await ask();
    },
    work: async (active) => {
      working = active;
      await started;
      if (!ended && !covers(active)) await ask();
    },
    signOut: async () => {
      await started;
      ended = true;
      await memory.keep(ENDED, "1");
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
