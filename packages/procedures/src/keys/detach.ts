import type { ClearedMesh, SqlDriver } from "@syncmesh/storage";
import type { Identity } from "@syncmesh/wire";

import { panic } from "@syncmesh/result";
import { clearMesh } from "@syncmesh/storage";

import type { DeviceMemory } from "../install-memory.js";

import { makeSecret, readSecret } from "./secret.js";

/** What `syncmesh detach` leaves: the one key a server may start on this copy with. */
const EXPECTS = "server.expects";

/**
 * Makes a copy of a server's database another server's (plan/api-redesign.md, 15.17, O17): what it
 * holds of the mesh it was copied from is forgotten, and only the secret made here starts it.
 */
export const detachDatabase = async (
  driver: SqlDriver,
): Promise<ReturnType<typeof makeSecret> & ClearedMesh> => {
  const made = makeSecret();
  const { signing } = readSecret(made.secret) ?? panic("a secret made here could not be read");
  return { ...made, ...(await clearMesh(driver, { [EXPECTS]: signing.peerId })) };
};

/**
 * Refuses the secret of the mesh a copy was made from, which its environment may still hold. Once
 * the server has started with its own, that one may be replaced like any other.
 */
export const expectKey = async (
  memory: DeviceMemory,
  { peerId }: Pick<Identity, "peerId">,
): Promise<void> => {
  const expected = (await memory.read(EXPECTS)).unwrap();
  if (expected === undefined || expected === "") return;
  if (expected !== peerId)
    panic(
      "this database was made its own with `syncmesh detach`, and SYNCMESH_SECRET is not the secret that printed: under the old one it would pass for the server it was copied from",
    );
  (await memory.keep(EXPECTS, "")).unwrap();
};
