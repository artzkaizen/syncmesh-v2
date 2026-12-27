import type { JsonValue } from "./record.js";

import { isJsonArray } from "./record.js";

/**
 * The vouched field that carries the abilities somebody holds in one partition. No field of an
 * app's own can take its name.
 */
export const ABILITIES = "~abilities";

type Vouched = Readonly<Record<string, JsonValue>>;

/** The abilities somebody holds in the partition these vouched fields are about. */
export const heldAbilities = (vouched: Vouched): readonly JsonValue[] => {
  const held = vouched[ABILITIES];
  return held !== undefined && isJsonArray(held) ? held : [];
};

/**
 * The vouched field that carries the role somebody holds in each partition the one these fields
 * are about is within, by its kind: `{ "organization": "admin" }`.
 */
export const OUTER_ROLES = "~outer";

/** The role somebody holds in each partition around the one these fields are about, by its kind. */
export const outerRoles = (vouched: Vouched): Readonly<Record<string, string>> => {
  const roles = vouched[OUTER_ROLES];
  if (!(roles instanceof Object) || isJsonArray(roles)) return {};
  return Object.fromEntries(Object.entries(roles).map(([kind, role]) => [kind, String(role)]));
};

/** What the server vouches for about somebody everywhere: the fields less what one partition adds. */
export const withoutAbilities = (vouched: Vouched): Vouched => {
  if (!Object.hasOwn(vouched, ABILITIES) && !Object.hasOwn(vouched, OUTER_ROLES)) return vouched;
  const { [ABILITIES]: _held, [OUTER_ROLES]: _outer, ...fields } = vouched;
  return fields;
};

/** What somebody holds in one partition beside a role there. */
export interface PartitionRights {
  readonly abilities?: readonly string[] | undefined;
  /** The role held in each partition around it, by its kind. */
  readonly outer?: Readonly<Record<string, string>> | undefined;
}

/** The fields as they stand in one partition, with what is held there. */
export function withAbilities(vouched: Vouched, { abilities, outer = {} }: PartitionRights) {
  const held = abilities === undefined ? {} : { [ABILITIES]: abilities };
  const around = Object.keys(outer).length === 0 ? {} : { [OUTER_ROLES]: outer };
  return { ...withoutAbilities(vouched), ...held, ...around };
}
