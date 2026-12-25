import type { Principal } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { GrantRegistry } from "@syncmesh/wire";

import { principalWithin } from "@syncmesh/engine";
import { partitionPrincipal } from "@syncmesh/wire";

import type { Auth } from "./auth.js";

export interface PersonDeps {
  readonly auth: Pick<Auth, "status" | "isServer">;
  readonly grants: Pick<GrantRegistry, "latest">;
  readonly self: PeerId;
  /** The account a link binds a device to, where no grant says whose it is. */
  readonly linked: (device: PeerId) => string | undefined;
}

/** Whoever is at this device, as they are in one partition; `undefined` where it acts for itself. */
export type Person = (partition: PartitionKey | undefined) => Principal | undefined;

/**
 * Whoever is at a device that holds the authority's key, so that what they do is written as theirs
 * and judged as theirs: whoever its session names, still when it has run out, since a device that
 * reaches nobody goes on writing as who it was; else whoever its own access is signed for. Only a
 * node whose session is the server's own ({@link Session.server}) has nobody at it.
 */
export function createPerson(deps: PersonDeps): Person {
  const { auth, grants, self, linked } = deps;
  return (partition) => {
    if (auth.isServer?.() === true) return undefined;
    const session = auth.status().principal;
    if (session !== null && session.account !== "") return principalWithin(session, partition);
    const held = grants.latest(self);
    if (held !== undefined) return partitionPrincipal(held, partition);
    const account = linked(self);
    return account === undefined ? undefined : { account, claims: {} };
  };
}

/**
 * Where the engine, which opens first, reads who its writes are made for, once the session that
 * says so is open. Only the device that holds the authority's key has anybody in it: any other
 * writes under its own grant, and may name nobody.
 */
export function createPersonSeat(serves: boolean) {
  let person: Person | undefined;
  return {
    /** Whoever is at this device, as an event names them. */
    user: (partition: PartitionKey | undefined) => {
      const found = person?.(partition);
      if (found === undefined) return undefined;
      const { account: id, role, claims } = found;
      return role === undefined ? { id, claims } : { id, role, claims };
    },
    seat: (deps: PersonDeps): Person | undefined => {
      if (serves) person = createPerson(deps);
      return person;
    },
  };
}
