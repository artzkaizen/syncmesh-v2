import type { Watched } from "@syncmesh/procedures/device";
import type { ServerStatus } from "@syncmesh/procedures/internal";
import type { Temporal } from "@syncmesh/temporal";

import { Result } from "@syncmesh/result";

import type { Answering } from "./answers.js";
import type { Ask } from "./asking.js";
import type { Turn } from "./turn.js";

const NOBODY = {
  state: "blocked",
  message: "No process runs sync right now: one of them is taking it up.",
  stuck: [],
} satisfies ServerStatus;

const sameStatus = (a: ServerStatus, b: ServerStatus): boolean =>
  a.state === b.state &&
  a.message === b.message &&
  JSON.stringify(a.recovering) === JSON.stringify(b.recovering) &&
  JSON.stringify(a.unsettled) === JSON.stringify(b.unsettled) &&
  a.stuck.length === b.stuck.length &&
  a.stuck.every((each, at) => each.event === b.stuck[at]?.event);

/**
 * `server.status` in any process: the running server's own, or, in a process that passes its
 * requests on, what that server last said, asked for again every `every`.
 */
export function passedStatus(turn: Turn<Answering>, ask: Ask, every: Temporal.Duration) {
  const listeners = new Set<() => void>();
  let heard: ServerStatus = NOBODY;
  let offBuilt: (() => void) | undefined;
  let asking = false;
  const tell = (): void => {
    for (const listener of listeners) listener();
  };
  const hear = (said: ServerStatus): void => {
    if (sameStatus(heard, said)) return;
    heard = said;
    tell();
  };
  const refresh = async (): Promise<void> => {
    if (asking || turn.closed() || turn.now()?.run === undefined || turn.now()?.built !== undefined)
      return;
    asking = true;
    const said = await Result.tryPromise(() => ask("status", undefined, { safe: true }));
    asking = false;
    if (turn.closed()) return;
    hear(said.isOk() ? said.value : { ...NOBODY, message: said.error.message });
  };
  const moved = (): void => {
    offBuilt?.();
    offBuilt = turn.now()?.built?.status.subscribe(tell);
    if (turn.now() === undefined) heard = NOBODY;
    tell();
    void refresh();
  };
  const offMove = turn.onMove(moved);
  const timer = setInterval(() => void refresh(), every.total("milliseconds"));
  const watched = {
    get: () => turn.now()?.built?.status.get() ?? heard,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } satisfies Watched<ServerStatus>;
  return {
    watched,
    stop: () => {
      clearInterval(timer);
      offMove();
      offBuilt?.();
    },
  };
}
