import type { Logger } from "@syncmesh/engine";
import type { OwnedRun, OwnerRow } from "@syncmesh/postgres";
import type { Temporal } from "@syncmesh/temporal";

import { Result } from "@syncmesh/result";

import type { Signal } from "./signal.js";

import { createSignal, ms, rest, within } from "./signal.js";

/** The lock that says which process runs sync, on whatever the server's database is. */
export interface OwnerLock {
  readonly take: (me: OwnerRow) => Promise<boolean>;
  readonly read: () => Promise<OwnerRow | undefined>;
  readonly holds: () => Promise<boolean>;
  readonly release: () => Promise<void>;
}

/** Where sync runs: in this process, or in the one whose row this is. */
export type Place<B> =
  | { readonly built: B; readonly run: OwnerRow }
  | { readonly built?: undefined; readonly run: OwnerRow };

export interface TurnTiming {
  /** How often the owner asks whether it still holds the lock. */
  readonly beat: Temporal.Duration;
  /** How often a waiting process tries the lock: what a hand-over costs at most. */
  readonly look: Temporal.Duration;
  /** How long after its last answer the owner may still take itself for the owner. */
  readonly trusted: Temporal.Duration;
  /** How long a process that has nowhere to pass a request waits for one that runs sync. */
  readonly patience: Temporal.Duration;
}

export interface TurnDeps<B> {
  readonly lock: () => Promise<OwnerLock>;
  readonly address: string | undefined;
  /** Opens the server from the database, as the run it is given. */
  readonly open: (run: OwnedRun) => Promise<B>;
  /** Stops it: cleanly, or `lost` when another process may own the database already. */
  readonly shut: (built: B, how: "clean" | "lost") => Promise<void>;
  readonly timing: TurnTiming;
  readonly log: Logger;
}

/** One run of this process as the owner, from the lock it took to the moment it lets it go. */
export interface Tenure {
  /** Whether its place can still be taken for granted, without asking the database. */
  readonly trusted: () => boolean;
  /** Asks the database whether this process still holds the lock; loses the place when it does not. */
  readonly beat: () => Promise<boolean>;
  /** Settles once the server has stopped; rejects when it did not open. */
  readonly over: Promise<void>;
}

export interface TenureOn<B> {
  readonly lock: OwnerLock;
  readonly run: OwnerRow;
  /** Raised when the process is stopping. */
  readonly closing: Signal;
  readonly move: (next: Place<B> | undefined) => void;
  /** Called once the server is open. */
  readonly opened: () => void;
}

/** Opens the server under a fresh run, and keeps it until the lock is lost or the process stops. */
export function createTenure<B>(deps: TurnDeps<B>, on: TenureOn<B>): Tenure {
  const { log, timing } = deps;
  const { lock, run, closing, move } = on;
  const lost = createSignal();
  const fields = { run: run.run };
  let why = "";
  let trustedUntil = performance.now() + ms(timing.trusted);
  const lose = (reason: string): void => {
    if (lost.raised()) return;
    why = reason;
    lost.raise();
    // nobody is answered from this copy from here on, and whoever waits looks elsewhere
    move(undefined);
  };
  const beat = async (): Promise<boolean> => {
    const asked = performance.now();
    const held = await Result.tryPromise(() =>
      within(lock.holds(), timing.trusted, "asking after the lock"),
    );
    if (held.isErr()) lose("the connection that holds the lock is gone");
    else if (!held.value) lose("the lock is no longer this process's");
    // counted from before it was asked: Postgres counts its own silence from after
    if (!lost.raised()) trustedUntil = asked + ms(timing.trusted);
    return !lost.raised();
  };
  const beats = async (): Promise<void> => {
    while (!lost.raised() && !closing.raised()) {
      await rest(timing.beat, lost, closing);
      if (!lost.raised() && !closing.raised()) await beat();
    }
  };
  const keep = async (): Promise<void> => {
    // the lock is asked after while the server opens too, which may take longer than its silence may
    const beating = beats();
    const built = await Result.tryPromise({
      try: () => deps.open({ id: run.run, onEnded: (reason) => lose(reason.message) }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (built.isErr()) {
      lose("the server did not open");
      await beating;
      throw built.error;
    }
    if (!lost.raised()) {
      log.info("server.owner", "this process runs sync", { fields });
      move({ built: built.value, run });
      on.opened();
    }
    await beating;
    move(undefined);
    if (lost.raised())
      log.warn("server.owner", `this process stops running sync: ${why}`, { fields });
    await deps.shut(built.value, lost.raised() ? "lost" : "clean");
  };
  return { beat, trusted: () => !lost.raised() && performance.now() <= trustedUntil, over: keep() };
}
