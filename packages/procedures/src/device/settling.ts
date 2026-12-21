import type { Mesh } from "@syncmesh/client";

import type { Answered } from "./call-types.js";

import { SERVER_LINK } from "./carrier.js";

/** What says how far the server has answered for each partition. */
export interface SettlingDeps {
  /**
   * Resolves once the server has sent this device what it had of one partition, under the access
   * the device holds now. It never does for a partition that access does not name. `undefined`
   * asks about what belongs to no partition.
   */
  readonly caughtUp: (scope: string | undefined) => Promise<void>;
  /** Calls back when what this device may sync has changed: what had caught up may no longer be held. */
  readonly onChanged: (listener: () => void) => () => void;
  /** Whether this device holds something it cannot apply: nothing it reads is then known whole. */
  readonly blocked: () => boolean;
}

/** How far a read of each partition has been answered, as a call says it and as a hook waits on it. */
export function createSettling(deps: SettlingDeps) {
  const held = new Map<string, { done: boolean; readonly reached: Promise<void> }>();
  deps.onChanged(() => held.clear());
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
    /** `settled` only for a partition this device's access names and has caught up on. */
    answered: (scope: string | undefined): Answered =>
      about(scope).done && !deps.blocked() ? "settled" : "local",
  };
}

export type Settling = ReturnType<typeof createSettling>;

type Link = ReturnType<Mesh["transports"]["list"]>[number];

/**
 * Which of a device's partitions its server has finished sending, by the connection each has:
 * one caught up while its connection stands, and has to catch up again on the next.
 */
export function watchCaughtUp(mesh: Pick<Mesh, "transports">) {
  const waiting = new Map<string, { readonly reached: Promise<void>; readonly tell: () => void }>();
  const done = new Map<string, Link>();
  const asked = new WeakSet<Link>();

  const look = (): void => {
    const links = mesh.transports.list();
    for (const [scope, link] of done) if (!links.includes(link)) done.delete(scope);
    for (const [scope, wait] of waiting) {
      const link = links.find((each) => each.name === `${SERVER_LINK}${scope}`);
      if (link === undefined || asked.has(link)) continue;
      asked.add(link);
      void link
        .whenReady()
        .then(() => link.caughtUp?.())
        .then(
          () => {
            if (!mesh.transports.list().includes(link)) return;
            done.set(scope, link);
            waiting.delete(scope);
            wait.tell();
          },
          // a connection that failed to come up has sent nothing: the next one is asked
          () => undefined,
        );
    }
  };
  mesh.transports.onLinkEvent(look);

  return {
    /** Resolves once the server has sent what it had of `scope` over a connection that still stands. */
    until: (scope: string): Promise<void> => {
      look();
      if (done.has(scope)) return Promise.resolve();
      const known = waiting.get(scope);
      if (known !== undefined) return known.reached;
      let tell = (): void => undefined;
      const reached = new Promise<void>((resolve) => (tell = resolve));
      waiting.set(scope, { reached, tell });
      look();
      return reached;
    },
  };
}
