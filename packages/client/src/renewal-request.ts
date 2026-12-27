import type { Temporal } from "@syncmesh/temporal";
import type { Grant } from "@syncmesh/wire";

import { ABILITIES, heldAbilities, outerRoles } from "@syncmesh/kernel";

import type { IssueRequest } from "./grants.js";

/** What re-issues a grant as it stands: the same account, vouched fields and role per partition. */
export const renewal = (held: Grant, validFor: Temporal.Duration): IssueRequest => {
  const { account, device, named, roles, abilities, outer, claims, role } = held;
  const within = held.within
    .filter((each) => each.endedAt === undefined)
    .map(({ partition, of, role: inside, claims: vouched }) => ({
      partition,
      of,
      ...(inside !== undefined && { role: inside }),
      ...(Object.hasOwn(vouched, ABILITIES) && {
        abilities: heldAbilities(vouched).map(String),
      }),
      outer: outerRoles(vouched),
    }));
  const request = {
    account,
    device,
    partitions: named,
    within,
    roles,
    abilities,
    outer,
    claims,
    validFor,
  };
  return role === undefined ? request : { ...request, role };
};
