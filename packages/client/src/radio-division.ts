import type { Transport } from "@syncmesh/transport";

/** Waiting with it for a day takes no more than some 3% of a phone's battery: 20 mW for 24 hours. */
const CHEAP_MW = 20;
/** What is known without measuring: Bluetooth was made to wait, and a network that is up is up. */
const CHEAP_KINDS = new Set(["ble", "lan"]);
/** Conditions under which a radio finds nobody, whatever it is told. */
const OUT = new Set([
  "radio-off",
  "no-permission-central",
  "no-permission-peripheral",
  "no-hardware",
]);

const waitsCheaply = ({ costs, kind }: Transport): boolean =>
  costs === undefined ? CHEAP_KINDS.has(kind ?? "unknown") : costs.wait <= CHEAP_MW;

/** Which radios wait, and which are switched on for something. */
export const divide = (all: readonly Transport[]) => {
  const radios = all.filter(({ search }) => search !== undefined);
  const isAble = (each: Transport): boolean => !OUT.has(each.condition?.() ?? "ok");
  // one that is switched off keeps its job, and has it when it is on again
  const cheap = radios.filter(waitsCheaply);
  // somebody has to wait: where no radio does it cheaply, the least dear of them does
  const [least] = radios
    .filter((each) => isAble(each) && !cheap.includes(each))
    .sort((a, b) => (a.costs?.wait ?? Infinity) - (b.costs?.wait ?? Infinity));
  const waiting = cheap.some(isAble) || least === undefined ? cheap : [...cheap, least];
  return { waiting, dear: radios.filter((each) => !waiting.includes(each)) };
};
