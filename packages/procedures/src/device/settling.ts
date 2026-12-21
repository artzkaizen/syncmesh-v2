import type { Mesh } from "@syncmesh/client";

import type { Answered } from "./call-types.js";

import { SERVER_LINK } from "./carrier.js";

/** What says how far the server has answered for each partition. */
export interface SettlingDeps {
  /**
   * Resolves once the server has sent this device what it had of one partition, under the access
   * the device holds now, over a connection that stands. It never does for a partition that
   * access does not name. `undefined` asks about what belongs to no partition.
   */
  readonly caughtUp: (scope: string | undefined) => Promise<void>;
  /** Calls back when what this device may sync has changed: what had caught up may no longer be held. */
  readonly onChanged: (listener: () => void) => () => void;
  /**
   * Calls back when one partition that had caught up no longer has: the connection it came over
   * dropped. Until `caughtUp` resolves for it again, nothing says the server agrees.
   */
  readonly onLost: (listener: (scope: string | undefined) => void) => () => void;
  /** Whether this device holds something it cannot apply: nothing it reads is then known whole. */
  readonly blocked: () => boolean;
}

/** How far a read of each partition has been answered, as a call says it and as a hook waits on it. */
export function createSettling(deps: SettlingDeps) {
  const held = new Map<string, { done: boolean; readonly reached: Promise<void> }>();
  const unsettled = new Set<(scope: string | undefined) => void>();
  const lose = (key: string): void => {
    const was = held.get(key)?.done === true;
    held.delete(key);
    if (was) for (const listener of unsettled) listener(key === "" ? undefined : key);
  };
  // what had caught up is asked about again, under the access held now: until it answers,
  // nothing says the server agrees
  deps.onChanged(() => {
    for (const key of held.keys()) lose(key);
  });
  deps.onLost((scope) => lose(scope ?? ""));
  const about = (scope: string | undefined) => {
    const key = scope ?? "";
    const known = held.get(key);
    if (known !== undefined) return known;
    const entry = {
      done: false,
      reached: deps.caughtUp(scope).then(() => {
        entry.done = true;
      }),
    };
    // a copy that never opens never settles, and says so through `status`
    entry.reached.catch(() => undefined);
    held.set(key, entry);
    return entry;
  };
  return {
    /** Starts asking about one partition, so the answer is there by the time its rows are. */
    ask: (scope: string | undefined): void => void about(scope),
    /** Resolves once the partition has caught up; what a live read waits on to say `settled`. */
    reached: (scope: string | undefined): Promise<void> => about(scope).reached,
    /**
     * `settled` only for a partition this device's access names and has caught up on, while the
     * connection it caught up over stands.
     */
    answered: (scope: string | undefined): Answered =>
      about(scope).done && !deps.blocked() ? "settled" : "local",
    /**
     * Calls back when a partition that read `settled` no longer does. A live read says `local`
     * from then on, and waits on `reached` again.
     */
    onUnsettled: (listener: (scope: string | undefined) => void): (() => void) => {
      unsettled.add(listener);
      return () => void unsettled.delete(listener);
    },
  };
}

export type Settling = ReturnType<typeof createSettling>;

type Link = ReturnType<Mesh["transports"]["list"]>[number];

/** Which partitions a device's server has finished sending, as whoever reads them waits and hears. */
export interface CaughtUp {
  /**
   * Resolves once the server has sent what it had of `scope` over a connection that still
   * stands. `undefined` asks about what belongs to no partition, which every connection to the
   * server carries: once each one this device has holds its last page, and it has one.
   */
  readonly until: (scope: string | undefined) => Promise<void>;
  /** Calls back when what had caught up no longer has: a connection it came over dropped. */
  readonly onLost: (listener: (scope: string | undefined) => void) => () => void;
}

/** What belongs to no partition, as the key it is waited on and held under. */
const NO_PARTITION = "";

/**
 * Which of a device's partitions its server has finished sending, by the connection each has:
 * one caught up once the last page of its catch-up has arrived, while that connection stands,
 * and has to catch up again on the next. A connection that never opens, or that said nothing
 * before its deadline, has sent nothing: no partition has caught up over it.
 */
export function watchCaughtUp(mesh: Pick<Mesh, "transports">): CaughtUp {
  const waiting = new Map<string, { readonly reached: Promise<void>; readonly tell: () => void }>();
  /** What has caught up, with the connections it came over: lost when one of them is. */
  const done = new Map<string, readonly Link[]>();
  /** Connections already asked: one that cannot say whether its last page arrived is asked once. */
  const asked = new WeakSet<Link>();
  /** Connections that cannot say, whose one answer was that they had caught up. */
  const answered = new WeakSet<Link>();
  const lost = new Set<(scope: string | undefined) => void>();

  /** Whether a connection's last page arrived, and it still stands. */
  const holds = (link: Link): boolean =>
    mesh.transports.list().includes(link) && (link.lastPage?.held() ?? answered.has(link));

  /** The connections one question waits on: a partition's own, or every one to the server. */
  const carrying = (scope: string): readonly Link[] =>
    mesh.transports
      .list()
      .filter((link) =>
        scope === NO_PARTITION
          ? link.name.startsWith(SERVER_LINK)
          : link.name === `${SERVER_LINK}${scope}`,
      );

  /** Asks a connection once, and hears it each time its last page arrives or it drops. */
  const ask = (link: Link): void => {
    if (asked.has(link)) return;
    asked.add(link);
    link.lastPage?.subscribe(look);
    if (link.lastPage !== undefined) return;
    void link
      .whenReady()
      .then(() => link.caughtUp?.())
      .then(
        () => {
          answered.add(link);
          look();
        },
        // a connection that failed to come up has sent nothing: the next one is asked
        () => undefined,
      );
  };

  function look(): void {
    for (const [scope, links] of done) {
      if (links.every(holds)) continue;
      done.delete(scope);
      for (const listener of lost) listener(scope === NO_PARTITION ? undefined : scope);
    }
    for (const [scope, wait] of waiting) {
      const links = carrying(scope);
      for (const link of links) ask(link);
      if (links.length === 0 || !links.every(holds)) continue;
      done.set(scope, links);
      waiting.delete(scope);
      wait.tell();
    }
  }
  mesh.transports.onLinkEvent(look);

  return {
    until: (scope) => {
      const key = scope ?? NO_PARTITION;
      look();
      if (done.has(key)) return Promise.resolve();
      const known = waiting.get(key);
      if (known !== undefined) return known.reached;
      let tell = (): void => undefined;
      const reached = new Promise<void>((resolve) => (tell = resolve));
      waiting.set(key, { reached, tell });
      look();
      return reached;
    },
    onLost: (listener) => {
      lost.add(listener);
      return () => void lost.delete(listener);
    },
  };
}

/** {@link watchCaughtUp} over a copy that is still opening: asked now, answered once it is open. */
export function laterCaughtUp(opening: Promise<CaughtUp>): CaughtUp {
  // a copy that never opens says so through `status`: unread here, it is no unhandled rejection
  opening.catch(() => undefined);
  return {
    until: async (scope) => (await opening).until(scope),
    onLost: (listener) => {
      let off = (): void => undefined;
      let gone = false;
      void opening.then(
        (watching) => {
          if (!gone) off = watching.onLost(listener);
        },
        // a copy that never opens never catches up, and has nothing to lose
        () => undefined,
      );
      return () => {
        gone = true;
        off();
      };
    },
  };
}
