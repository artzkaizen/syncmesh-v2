import { Result } from "@syncmesh/result";

import type { BleRadio, Unsubscribe } from "./radio.js";

/**
 * One restart at a time, and never one fewer than was asked for.
 *
 * Two reasons to restart arrive within a tick of each other — the adapter announcing `poweredOn`
 * and a `wake()` from the app are the same recovery reaching this transport by two routes — and
 * run interleaved they are worse than either alone: the second teardown takes down the links the
 * first had just finished building.
 *
 * A request arriving mid-restart is *owed one more pass* rather than dropped. Dropping it assumes
 * the running restart already saw what the new request knows, and the case that assumption loses
 * is exactly the one that matters: a restart that began while the adapter was still off.
 */
export const createRestart = <Context>() => {
  let running: Promise<void> | undefined;
  let owed = false;
  return (
    target: { readonly stop: () => Promise<void>; readonly start: (ctx: Context) => Promise<void> },
    ctx: Context,
  ): Promise<void> => {
    if (running !== undefined) {
      owed = true;
      return running;
    }
    running = (async () => {
      do {
        owed = false;
        await target.stop();
        await target.start(ctx);
      } while (owed);
    })().finally(() => (running = undefined));
    return running;
  };
};

/**
 * Whose turn it is. Opening a radio takes a few answers of the platform, and one that is closed in
 * between must not go on where it was: it would listen beside the opening that came after it.
 */
export const createTurns = () => {
  let last = 0;
  let opening = false;
  return {
    /** Runs an opening, which asks after each answer whether it is still the one that counts. */
    open: async (body: (current: () => boolean) => Promise<void>): Promise<void> => {
      const mine = (last += 1);
      opening = true;
      try {
        await body(() => mine === last);
      } finally {
        if (mine === last) opening = false;
      }
    },
    close: (): void => {
      last += 1;
      opening = false;
    },
    opening: () => opening,
  };
};

/**
 * Whether this phone's Bluetooth is on, and a word when it is again.
 *
 * `wake()` exists for something outside to knock; this is the medium knocking for itself, and
 * it is the difference between "Bluetooth works again once you relaunch" and "Bluetooth works
 * again". `poweredOn` arriving after anything else means the adapter was off, refused or
 * resetting and now is not — every one of which tore down discovery underneath us.
 *
 * A `poweredOn` after no such thing is skipped: `open` is already doing that work, and restarting
 * the transport from inside its own `open` would be a loop rather than a recovery.
 */
export const createPower = (radio: BleRadio) => {
  let state = "poweredOn";
  return {
    /** Never calls on a radio that cannot report its adapter. */
    watch: (back: () => void): Unsubscribe =>
      radio.onAdapterStateChanged?.((next) => {
        const came = next === "poweredOn" && state !== "poweredOn";
        state = next;
        if (came) back();
      }) ?? (() => undefined),
    /** Asks the platform, once it has made up its mind. */
    ask: async (): Promise<string> => {
      if (radio.state !== undefined) state = await radio.state();
      return state;
    },
    isOff: (): boolean => state === "poweredOff",
  };
};

/** Stops scanning, advertising and the published service, and says so when the radio would not. */
export const stopRadio = async (radio: BleRadio, drop: (reason: string) => void): Promise<void> => {
  const stopped = await Result.tryPromise({
    try: async () => {
      await radio.stopScan();
      await radio.stopAdvertising();
      await radio.unpublishServices();
    },
    catch: (cause) => cause,
  });
  if (stopped.isErr()) drop(`the radio did not shut down cleanly: ${String(stopped.error)}`);
};
