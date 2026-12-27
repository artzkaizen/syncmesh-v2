import type { Logger } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";

import { parsePartitionKey } from "@syncmesh/kernel";

import type { ActivePartitions } from "../acting.js";
import type { DeviceMemory } from "../install-memory.js";

import { parseKept } from "./active.js";

/** Kept `"1"` from the moment this device acts as nobody until the server signs for it again. */
const ENDED = "access.ended";
/** Whoever this device last asked as and was signed for. */
const USER = "access.user";
/** Where somebody on this device was last working: what its next question asks for. */
const WORKING = "access.working";
/** The partitions this device holds by a role held around them: opened once, and not let go. */
const HELD = "access.held";

/** Kept one to a line: a partition's key has no white space in it. */
const parseHeld = (text: string | undefined): readonly PartitionKey[] =>
  (text ?? "").split("\n").flatMap((line) => parsePartitionKey(line).unwrapOr([]));

/**
 * What a device keeps, across restarts, of whose access it follows: nobody once it was signed
 * out, and otherwise the one account it asked as. A reopen with no server in reach reads this
 * before it acts as anybody.
 *
 * What cannot be read is taken as signed out, until the server says who is here; what could not
 * be kept is said in the log, since a restart would not know of it.
 */
export function rememberAccess(memory: DeviceMemory, log: Pick<Logger, "warn" | "error">) {
  /** Whether what is kept says this device acts as nobody. */
  let ended = false;
  let user: string | undefined;
  let held: ReadonlySet<PartitionKey> = new Set();
  /** One value kept; a write that failed is said, with what a restart will read in its place. */
  const keep = async (key: string, value: string, lost: string): Promise<void> => {
    const kept = await memory.keep(key, value);
    if (kept.isErr())
      log.error("access.failed", `this device could not keep ${key}: ${lost}`, {
        cause: kept.error,
      });
  };
  /** One value read; `undefined` for what was never kept, and the error for what cannot be read. */
  const read = async (key: string): Promise<ResultType<string | undefined, Error>> => {
    const kept = await memory.read(key);
    if (kept.isErr())
      log.warn(
        "access.failed",
        `this device could not read ${key}, so it acts as nobody until its server says who is signed in`,
        { cause: kept.error },
      );
    return kept;
  };
  return {
    /** The account this device asked as and was signed for: the only one whose access it follows. */
    user: (): string | undefined => user,
    /** Reads what the last run kept: whether it ended signed out, and where somebody was working. */
    restore: async () => {
      const [wasEnded, asked, working] = [await read(ENDED), await read(USER), await read(WORKING)];
      // unread is not "still signed in": nobody acts here until the server has answered
      ended = wasEnded.isErr() || asked.isErr() || wasEnded.value === "1";
      const account = asked.unwrapOr(undefined);
      user = ended || account === "" ? undefined : account;
      held = new Set(parseHeld((await read(HELD)).unwrapOr(undefined)));
      return { ended, working: parseKept(working.unwrapOr(undefined))?.active, held };
    },
    /** Nobody acts here from now on, and no access that arrives is followed: forgotten at once, then kept so. */
    end: async (): Promise<void> => {
      user = undefined;
      if (ended) return;
      ended = true;
      const lost = "restarted with no server in reach, it would act as whoever was signed in";
      await keep(ENDED, "1", lost);
      await keep(USER, "", lost);
    },
    /** The server signed this device for `account`: who it acts as from here, across restarts too. */
    follow: async (account: string): Promise<void> => {
      const lost = "restarted, it acts as nobody until its server has answered";
      if (user !== account) await keep(USER, account, lost);
      user = account;
      if (!ended) return;
      ended = false;
      await keep(ENDED, "0", lost);
    },
    /** Holds one more partition across restarts, or one fewer. */
    hold: async (partition: PartitionKey, holds: boolean): Promise<void> => {
      if (held.has(partition) === holds) return;
      const next = new Set(held);
      if (holds) next.add(partition);
      else next.delete(partition);
      held = next;
      await keep(HELD, [...held].join("\n"), "restarted, it holds what it held before");
    },
    work: (active: ActivePartitions): Promise<void> =>
      keep(
        WORKING,
        JSON.stringify({ active }),
        "restarted, it asks for no partition in particular",
      ),
  };
}
