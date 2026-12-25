import { Alert } from "react-native";

import type { api } from "./sync";

/** What every write of this app answers with: made, or not made and why. */
type Answer = Awaited<ReturnType<typeof api.issues.remove>>;

/**
 * Waits for a write somebody asked for, and says why where this phone refused it. One that changed
 * nothing, as a label put on twice, was not refused.
 */
export const attempt = async (
  what: string,
  write: Promise<Answer>,
  done?: () => void,
): Promise<void> => {
  const landed = await write;
  if (landed.isErr() && landed.error._tag !== "NothingWritten")
    return Alert.alert(`${what} was refused`, landed.error.message);
  done?.();
};
