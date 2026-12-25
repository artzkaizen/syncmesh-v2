import type { FileRef, PresenceMap } from "@syncmesh/schema";

import type { Router } from "../procedures.js";
import type { AccessDesk, AccessReading } from "./access.js";
import type { WrittenBelieved } from "./believed.js";
import type { ActiveMode } from "./call-types.js";
import type { Client } from "./create.js";
import type { Following } from "./following.js";

import {
  followingAccess,
  followingApi,
  followingCalls,
  followingPresence,
  followingSubscription,
} from "./following.js";

/** One person's copy, open: the client over it, and what its keeper of access says. */
export interface OpenCopy<K> {
  readonly client: K;
  /** Absent on a client with no server: nobody signs in there, and its one copy is everybody's. */
  readonly access: AccessDesk | undefined;
  /** Settles once the copy acts as whoever it starts as; absent where that is at once. */
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- only its settling is read
  readonly ready?: Promise<unknown> | undefined;
}

/** What a device already knows as it opens another person's copy. */
export interface KnownOpening {
  /** The key it recorded as its server's, so a copy opened for the first time needs no server in reach. */
  readonly server?: WrittenBelieved | undefined;
  /** The copy is opened because somebody signed out. */
  readonly signedOut: boolean;
}

/** One person's copy as a device that keeps several opens it. */
export interface CopyOpening extends Partial<KnownOpening> {
  /** Whose it is: their id, or `null` for the copy nobody is signed in on. */
  readonly owner: string | null;
}

/**
 * The keeper of access of a device in a group with no server, as whoever keeps its copies hears
 * it: nobody signs in there, so all it says is that the one copy has to open again.
 */
export const reopeningOnly = (access: AccessDesk): AccessDesk => ({
  ...access,
  get: () => ({ state: "absent", ...(access.get().reopen === true && { reopen: true }) }),
});

/** What a device that keeps one copy per person is made from. */
export interface PerUserDeps<R extends Router, K> {
  readonly procedures: R;
  /** Opens the client over one person's copy; `undefined` is the copy nobody is signed in on. */
  readonly open: (user: string | undefined, known: KnownOpening) => OpenCopy<K>;
  /**
   * Who last acted on this device, kept outside any one person's copy: whose copy a restart
   * opens, with no server in reach.
   */
  readonly last: {
    readonly read: () => string | undefined;
    readonly write: (user: string | undefined) => void;
  };
}

/** Whose copy a reading asks for, as `{ user }`; nothing where it says nothing about that. */
const wanted = (
  reading: AccessReading,
  now: string | undefined,
): { readonly user: string | undefined } | undefined => {
  // the server's own word that nobody is signed in, or that somebody else is
  if (reading.state === "signed-out") return { user: reading.user };
  const settled = reading.state === "signed-in" || reading.state === "withdrawn";
  return settled && reading.user !== undefined && reading.user !== now
    ? { user: reading.user }
    : undefined;
};

/**
 * The copies of one device, one at a time: which is open, and the move from one person's to
 * another's when the server says who is signed in.
 */
function openCopies<R extends Router, K extends { readonly close: () => Promise<void> }>(
  deps: PerUserDeps<R, K>,
) {
  const swapped = new Set<() => void>();
  let who = deps.last.read();
  let current = deps.open(who, { signedOut: false });
  let closed = false;
  /** Settles once the copy whose person is signed in is the one that is open. */
  let moving: Promise<void> = Promise.resolve();
  let stopWatching = (): void => undefined;

  /** Opens the open copy again, once it has closed: its device believes other keys now. */
  const reopen = (): void => {
    if (closed) return;
    const old = current;
    stopWatching();
    moving = moving
      .then(() => old.client.close())
      .catch(() => undefined)
      .then(() => {
        if (closed || current !== old) return undefined;
        current = deps.open(who, { signedOut: false });
        watch();
        for (const listener of swapped) listener();
        return current.ready;
      })
      .then(
        () => undefined,
        () => undefined,
      );
  };
  const move = (to: string | undefined): void => {
    if (closed || to === who) return;
    const old = current;
    stopWatching();
    who = to;
    deps.last.write(to);
    // nobody's copy opened because somebody signed out says so at once, and keeps it: a restart
    // with no server in reach reads signed out, where a first start reads that it is asking
    current = deps.open(to, { server: old.access?.get().keys, signedOut: to === undefined });
    watch();
    for (const listener of swapped) listener();
    const opened = current;
    moving = moving
      // closed and kept: what it holds is there when its person comes back
      .then(() => old.client.close())
      .then(() => opened.ready)
      .then(
        () => undefined,
        () => undefined,
      );
  };
  const watch = (): void => {
    const watched = current;
    const { access } = watched;
    if (access === undefined) return;
    const look = (): void => {
      const reading = access.get();
      if (reading.reopen === true) return reopen();
      const next = wanted(reading, who);
      if (next !== undefined) move(next.user);
    };
    const begin = (): void => {
      if (closed || current !== watched) return;
      stopWatching = access.subscribe(look);
      look();
    };
    // what a copy said before it was ready is what it last heard, about whoever was here then
    if (watched.ready === undefined) begin();
    else void watched.ready.then(begin, begin);
  };
  watch();

  return {
    current: () => current.client,
    onSwapped: (listener: () => void): (() => void) => {
      swapped.add(listener);
      return () => void swapped.delete(listener);
    },
    moving: () => moving,
    close: async (): Promise<void> => {
      closed = true;
      stopWatching();
      await moving;
      await current.client.close();
    },
  };
}

/**
 * One client over a device that keeps a copy per person (plan/api-redesign.md, H24). Each person
 * who signs in here works in their own copy, with their own key; signing out, or in as somebody
 * else, closes one copy and opens another, and the one that was closed is kept as it was, unsent
 * writes and all, for when its person returns. With nobody signed in the client is over nobody's
 * copy, which holds no one's rows.
 */
export function perUserClient<
  R extends Router,
  PC extends PresenceMap,
  M extends ActiveMode,
  K extends Client<R, PC, M>,
>(deps: PerUserDeps<R, K>): K {
  const copies = openCopies(deps);
  const seat: Following<K> = copies;
  const now = (): K => copies.current();
  /**
   * Asks something of the open copy, and waits for what the answer changed. An answer that closed
   * the copy it was asked of may never reach the asker: the copy that opened instead is the answer.
   */
  const settled = async (ask: (client: K) => Promise<void>): Promise<void> => {
    const asked = now();
    await ask(asked).catch((cause: unknown) => {
      if (asked === now()) throw cause;
    });
    await copies.moving();
  };
  /** Asks again who is signed in, and waits for that person's copy to be the open one and asked. */
  const refresh = async (): Promise<void> => {
    for (let turn = 0; turn < 3; turn += 1) {
      const asked = now();
      await settled((client) => client.auth.refresh());
      if (asked === now()) return;
    }
  };
  const facade = {
    api: followingApi(deps.procedures, seat),
    active: {
      get: () => now().active.get(),
      set: (next: Parameters<K["active"]["set"]>[0]) => now().active.set(next),
      subscribe: followingSubscription(seat, (client, listener) =>
        client.active.subscribe(listener),
      ),
    },
    status: {
      get: () => now().status.get(),
      subscribe: followingSubscription(seat, (client, listener) =>
        client.status.subscribe(listener),
      ),
    },
    devices: {
      get: () => now().devices.get(),
      subscribe: followingSubscription(seat, (client, listener) =>
        client.devices.subscribe(listener),
      ),
    },
    auth: {
      get user() {
        return now().auth.user;
      },
      refresh,
      signOut: () => settled((client) => client.auth.signOut()),
      acceptKeys: () => settled((client) => client.auth.acceptKeys()),
    },
    battery: now().battery,
    transports: {
      status: {
        get: () => now().transports.status.get(),
        subscribe: followingSubscription(seat, (client, listener) =>
          client.transports.status.subscribe(listener),
        ),
      },
      request: () => now().transports.request(),
    },
    access: followingAccess(seat, copies.moving),
    writes: followingCalls(seat, (client) => client.writes),
    presence: followingPresence(seat, (client) => client.presence),
    files: {
      ...followingCalls(seat, (client) => client.files),
      "~follow": (ref: Pick<FileRef, "hash">, listener: () => void) =>
        followingSubscription(seat, (client: K, heard) => client.files["~follow"](ref, heard))(
          listener,
        ),
      "~onlyHere": {
        get: () => now().files["~onlyHere"].get(),
        subscribe: followingSubscription(seat, (client, listener) =>
          client.files["~onlyHere"].subscribe(listener),
        ),
      },
    },
    documents: followingCalls(seat, (client) => client.documents),
    recovery: followingCalls(seat, (client) => client.recovery),
    close: copies.close,
  };
  // whatever else a copy's client has (a host's own surface) is read off the open one as it stands
  for (const name of Object.keys(now()))
    if (!(name in facade))
      Object.defineProperty(facade, name, {
        enumerable: true,
        // SAFETY: `name` is an own key of a `K`, read from the `K` that is open now
        get: () => now()[name as keyof K],
      });
  // SAFETY: every member `Client` names is above, each handed on to the copy that is open, and
  // every other member of `K` is the open copy's own, by the loop above
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- the facade is assembled member by member, and `K` is the type its members add up to
  return facade as unknown as K;
}
