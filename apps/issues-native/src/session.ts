import type { Role } from "@syncmesh/issues";

import { useSyncExternalStore } from "react";

import { keepSeat } from "./seat";
import { SERVER, client } from "./sync";

/** Who somebody asks to come in as. */
export interface Entering {
  readonly account: string;
  readonly role: Role;
}

/**
 * Comes in as somebody, and has this phone ask the server again who it is.
 *
 * @returns What to say where the server did not let them in.
 */
export const enterAs = async (wanted: Entering): Promise<string | undefined> => {
  const answered = await fetch(`${SERVER}/enter`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(wanted),
  }).catch(() => undefined);
  if (answered?.ok !== true)
    return `The server at ${SERVER} did not answer, so nobody was changed.`;
  await keepSeat(wanted.account);
  await client.auth.refresh();
  return undefined;
};

/** Leaves on this phone. What was written here stays, for whoever wrote it. */
export const leave = async (): Promise<void> => {
  await keepSeat("");
  await client.auth.signOut();
};

const watching = (listener: () => void): (() => void) => {
  const off = [client.status.subscribe(listener), client.active.subscribe(listener)];
  return () => {
    for (const each of off) each();
  };
};

const account = () => client.auth.user?.id ?? "";
const role = () => client.auth.user?.role;

/** Who this phone is working as, and in what role. */
export const useMe = () => ({
  account: useSyncExternalStore(watching, account),
  role: useSyncExternalStore(watching, role),
});
