import type { ActivePartitions } from "../acting.js";
import type { DeviceMemory } from "../install-memory.js";

import { parseKept } from "./active.js";

/** Kept `"1"` from the moment this device acts as nobody until the server signs for it again. */
const ENDED = "access.ended";
/** Whoever this device last asked as and was signed for. */
const USER = "access.user";
/** Where somebody on this device was last working: what its next question asks for. */
const WORKING = "access.working";

/**
 * What a device keeps, across restarts, of whose access it follows: nobody once it was signed
 * out, and otherwise the one account it asked as. A reopen with no server in reach reads this
 * before it acts as anybody.
 */
export function rememberAccess(memory: DeviceMemory) {
  /** Whether what is kept says this device acts as nobody. */
  let ended = false;
  let user: string | undefined;
  return {
    /** The account this device asked as and was signed for: the only one whose access it follows. */
    user: (): string | undefined => user,
    /** Reads what the last run kept: whether it ended signed out, and where somebody was working. */
    restore: async () => {
      ended = (await memory.read(ENDED)) === "1";
      const asked = await memory.read(USER);
      user = ended || asked === "" ? undefined : asked;
      return { ended, working: parseKept(await memory.read(WORKING))?.active };
    },
    /** Nobody acts here from now on, and no access that arrives is followed: forgotten at once, then kept so. */
    end: async (): Promise<void> => {
      user = undefined;
      if (ended) return;
      ended = true;
      await memory.keep(ENDED, "1");
      await memory.keep(USER, "");
    },
    /** The server signed this device for `account`: who it acts as from here, across restarts too. */
    follow: async (account: string): Promise<void> => {
      if (user !== account) await memory.keep(USER, account);
      user = account;
      if (!ended) return;
      ended = false;
      await memory.keep(ENDED, "0");
    },
    work: (active: ActivePartitions): Promise<void> =>
      memory.keep(WORKING, JSON.stringify({ active })),
  };
}
