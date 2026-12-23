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

/** What the server vouches for about somebody everywhere: the fields less one partition's abilities. */
export const withoutAbilities = (vouched: Vouched): Vouched => {
  if (!Object.hasOwn(vouched, ABILITIES)) return vouched;
  const { [ABILITIES]: _held, ...fields } = vouched;
  return fields;
};

/** The fields as they stand in one partition, where these abilities are held. */
export const withAbilities = (
  vouched: Vouched,
  abilities: readonly string[] | undefined,
): Vouched =>
  abilities === undefined
    ? withoutAbilities(vouched)
    : { ...withoutAbilities(vouched), [ABILITIES]: abilities };
