import { benchRadio } from "@syncmesh/react-native/bench";

import type { Bench } from "./pair";

/** Measures each radio of this phone, one after the other, with the others off. */
export const measure = async (
  client: Bench["client"],
  say: (line: string) => void,
): Promise<void> => {
  const { transports } = await client["~mesh"].opened;
  const radios = transports.list().filter(({ search }) => search !== undefined);
  for (const radio of radios) {
    for (const other of radios) if (other !== radio) other.search?.("off");
    say(`${radio.name}: this takes about ten minutes`);
    try {
      const costs = await benchRadio(
        { search: radio.search, linked: () => (radio.reaches?.().size ?? 0) > 0 },
        { onStep: (step) => say(`${radio.name}: ${step}`) },
      );
      say(`COSTS ${radio.name} ${JSON.stringify(costs)}`);
    } catch (cause) {
      say(`${radio.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
};
