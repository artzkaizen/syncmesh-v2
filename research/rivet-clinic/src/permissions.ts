import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, ownerAc } from "better-auth/plugins/organization/access";

/** Every action a role can be granted, by resource. Better Auth's own org resources come first. */
export const statements = {
  ...defaultStatements,
  chart: ["read", "write", "sign"],
  schedule: ["read", "book", "check_in", "cancel"],
  billing: ["read", "write"],
} as const;

export const ac = createAccessControl(statements);

/** One organization is one practice. A member's `role` column holds one or more of these names. */
export const roles = {
  // owner and admin run the practice; neither reads charts unless also given a clinical role.
  owner: ac.newRole({ ...ownerAc.statements, schedule: ["read"], billing: ["read"] }),
  admin: ac.newRole({ ...adminAc.statements, schedule: ["read", "book", "check_in", "cancel"] }),
  physician: ac.newRole({ chart: ["read", "write", "sign"], schedule: ["read", "book"] }),
  nurse: ac.newRole({ chart: ["read", "write", "sign"], schedule: ["read", "check_in"] }),
  front_desk: ac.newRole({ schedule: ["read", "book", "check_in", "cancel"] }),
  biller: ac.newRole({ schedule: ["read"], billing: ["read", "write"] }),
};

export type RoleName = keyof typeof roles;
export type Permission = { [R in keyof typeof statements]?: (typeof statements)[R][number][] };

/** Better Auth stores several roles as "physician,admin". Any one granting the permission is enough. */
export function allows(memberRole: string, permission: Permission) {
  return memberRole
    .split(",")
    .map((name) => roles[name.trim() as RoleName])
    .some((role) => role?.authorize(permission).success === true);
}
