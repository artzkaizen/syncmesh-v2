import type { OwnerRow } from "@syncmesh/postgres";

import { Result, TaggedError, omitUndefined } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, randomBytes } from "@syncmesh/wire";

import type { Place, Tenure, TurnDeps } from "./tenure.js";

import { createSignal, ms, rest, within } from "./signal.js";
import { createTenure } from "./tenure.js";

/** This process cannot take part in running this server; the sentence says why. Thrown at start. */
export class StartRefused extends TaggedError("StartRefused")<{ message: string }> {}

/** No process runs sync right now, and none took it up in the time a caller waits. */
export class NoOwner extends TaggedError("NoOwner")<{ message: string }> {}

/**
 * How long taking the lock may last: a new owner waits for the last one's write to end, and
 * Postgres ends that one itself when its process has gone silent.
 */
const TAKES_AT_MOST = Temporal.Duration.from({ seconds: 30 });

const NOWHERE =
  "another process already runs sync on this database, and this one was given no `address`. With more than one process, give every one an `address`: the URL the others can reach it at. If the other is an old copy of this one, stop it first";
const UNREACHABLE =
  "the process that runs sync on this database was started with no `address`, so this one has nowhere to pass its requests. Give every process an `address`: the URL the others can reach it at";
const CLOSED = "this server has been closed";
const NOBODY = "no process runs sync on this server's database right now: ask again shortly";

/**
 * One process's part in running a server: it takes the lock and opens the server when it can,
 * and until then knows which process has it. A process that loses the lock, or that shows it can
 * no longer trust what it holds in memory, stops its copy and starts over from the database.
 */
export function createTurn<B>(deps: TurnDeps<B>) {
  const { log, timing, address } = deps;
  let place: Place<B> | undefined;
  let tenure: Tenure | undefined;
  let refused: Error | undefined;
  const closing = createSignal();
  const moved = new Set<() => void>();
  const move = (next: Place<B> | undefined): void => {
    if (next?.run.run === place?.run.run && next?.built === place?.built) return;
    place = next;
    for (const listener of moved) listener();
  };

  const said = (owner: OwnerRow): void => {
    const fields = { run: owner.run };
    if (owner.address === address)
      log.warn(
        "server.owner",
        `another process runs sync and gives this one's own address, ${owner.address ?? ""}: every process needs one of its own, unless that was this one before a restart`,
        { fields },
      );
    else log.info("server.owner", `sync runs in the process at ${owner.address ?? ""}`, { fields });
  };

  /** One connection's worth of turns: waits for the lock on it, and holds it for one run. */
  const session = async (
    opened: () => void,
    up: () => boolean,
    deadline: number,
  ): Promise<void> => {
    const lock = await deps.lock();
    try {
      while (!closing.raised()) {
        const run = omitUndefined({
          run: crypto.randomUUID(),
          key: bytesToHex(randomBytes(32)),
          address,
        });
        if (await within(lock.take(run), TAKES_AT_MOST, "taking the lock")) {
          const held = createTenure(deps, { lock, run, closing, move, opened });
          tenure = held;
          return await held.over;
        }
        const owner = await within(lock.read(), timing.trusted, "reading who runs sync");
        if (owner?.address !== undefined && (address !== undefined || up())) {
          if (place?.run.run !== owner.run) said(owner);
          move({ run: owner });
          opened();
        } else {
          move(undefined);
          if (!up() && performance.now() > deadline)
            throw new StartRefused({ message: address === undefined ? NOWHERE : UNREACHABLE });
        }
        await rest(timing.look, closing);
      }
    } finally {
      const released = await Result.tryPromise(() =>
        within(lock.release(), timing.trusted, "giving the lock back"),
      );
      if (released.isErr() && !closing.raised())
        log.debug("server.owner", "the lock's connection was gone when it was given back", {});
    }
  };

  /** Takes part until closed. A failure before the first `opened` is the start's to refuse. */
  const campaign = async (started: () => void, failed: (cause: Error) => void): Promise<void> => {
    let up = false;
    const opened = (): void => {
      up = true;
      started();
    };
    // an owner that is paused or gone lets go only once Postgres has heard nothing from it
    const deadline = performance.now() + ms(timing.trusted) + 2 * ms(timing.beat);
    while (!closing.raised()) {
      const over = await Result.tryPromise({
        try: () => session(opened, () => up, deadline),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (over.isErr() && !up) {
        refused = over.error;
        closing.raise();
        return failed(over.error);
      }
      move(undefined);
      if (over.isErr() && !closing.raised()) {
        log.error("server.owner", "this process could not take its turn and will try again", {
          cause: over.error,
        });
        await rest(timing.beat, closing);
      }
    }
  };
  let ended = Promise.resolve();

  /** Where sync runs now, read without waiting: nothing while nobody does, or it is not certain. */
  const now = (): Place<B> | undefined =>
    place?.built !== undefined && tenure?.trusted() !== true ? undefined : place;

  /** Whether this process still holds the lock, asked of the database. */
  const confirm = async (): Promise<boolean> =>
    (await tenure?.beat()) === true && place?.built !== undefined;

  return {
    now,
    confirm,
    /** How long a question is asked before its caller is told nobody answers, in milliseconds. */
    patience: ms(timing.patience),
    /** Resolves once this process runs sync or knows which does; rejects when it may do neither. */
    start: (): Promise<void> =>
      new Promise((resolve, reject) => {
        ended = campaign(resolve, reject);
      }),
    /** Where sync runs, waiting for a hand-over under way; fails with {@link NoOwner}. */
    find: async (deadline = performance.now() + ms(timing.patience)): Promise<Place<B>> => {
      for (;;) {
        // a process that was paused does not know what happened meanwhile until it has asked
        if (place?.built !== undefined && now() === undefined) await confirm();
        const found = now();
        if (found !== undefined) return found;
        if (closing.raised()) throw refused ?? new NoOwner({ message: CLOSED });
        const left = deadline - performance.now();
        if (left <= 0) throw new NoOwner({ message: NOBODY });
        const next = createSignal();
        moved.add(next.raise);
        await rest(Temporal.Duration.from({ milliseconds: Math.ceil(left) }), next, closing);
        moved.delete(next.raise);
      }
    },
    onMove: (listener: () => void): (() => void) => {
      moved.add(listener);
      return () => void moved.delete(listener);
    },
    closed: closing.raised,
    close: async (): Promise<void> => {
      closing.raise();
      await ended;
    },
  };
}

export type Turn<B> = ReturnType<typeof createTurn<B>>;
