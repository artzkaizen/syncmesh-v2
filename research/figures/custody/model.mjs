// Custody as a bank of drawers: a pure model of what a device holds.
//
// One drawer is one partition. A grant is the set of drawers a device holds keys for.
// A drawer is either home or fully out on the device's tray: there is no position in
// between that the model can rest at. Naming a drawer without a key moves nothing.

/** Example scopes, illustrative only: one drawer each, left to right. */
export const SCOPES = ["shop:lagos-01", "shop:lagos-02", "shop:abuja-01", "shop:abuja-02", "shop:kano-01"];

/** Grants the figure cycles through. `claim` is a scope named in an input that the grant does not cover. */
export const GRANTS = [
  { name: "Lagos clerk", scopes: [0, 1], claim: 2 },
  { name: "Regional lead", scopes: [0, 2, 4], claim: 1 },
  { name: "Abuja clerk", scopes: [2, 3], claim: 4 },
];

/** Seconds each step of a transfer takes on the page. */
export const PACE = { release: 1.2, unkey: 0.6, key: 0.7, name: 1.9, draw: 1.2, rest: 2.6 };

/** The empty device: no keys cut, no drawers held. */
export const empty = () => ({ keyed: SCOPES.map(() => false), held: SCOPES.map(() => false) });

/** The transfer order for a grant: its scopes rotated `turn` places. */
export function orderOf(grant, turn) {
  const n = grant.scopes.length;
  const k = ((turn % n) + n) % n;
  return [...grant.scopes.slice(k), ...grant.scopes.slice(0, k)];
}

/**
 * The steps that take a device from `state` to holding `grant` in `order`.
 * Drawers outside the grant slide home and lose their key first; keys are cut for the
 * new grant; the claim is named and stays shut; then each missing drawer is drawn whole.
 * With `redraw`, held drawers are released first so the new order plays from empty.
 */
export function plan(state, grant, order, redraw = false) {
  const steps = [];
  const inGrant = (i) => grant.scopes.includes(i);
  SCOPES.forEach((_, i) => {
    if (state.held[i] && (redraw || !inGrant(i))) steps.push({ kind: "release", drawer: i });
  });
  SCOPES.forEach((_, i) => {
    if (state.keyed[i] && !inGrant(i)) steps.push({ kind: "unkey", drawer: i });
  });
  for (const i of grant.scopes) if (!state.keyed[i]) steps.push({ kind: "key", drawer: i });
  steps.push({ kind: "name", drawer: grant.claim });
  const kept = (i) => state.held[i] && !redraw;
  for (const i of order) if (!kept(i)) steps.push({ kind: "draw", drawer: i });
  steps.push({ kind: "rest", drawer: -1 });
  return steps;
}

/** The state after one step. A draw without a key, or a name, changes nothing. */
export function apply(state, step) {
  const next = { keyed: [...state.keyed], held: [...state.held] };
  const i = step.drawer;
  if (step.kind === "key") next.keyed[i] = true;
  if (step.kind === "unkey" && !state.held[i]) next.keyed[i] = false;
  if (step.kind === "release") next.held[i] = false;
  if (step.kind === "draw" && state.keyed[i]) next.held[i] = true;
  return next;
}

/** What the device holds against what its grant names. */
export function coverage(state, grant) {
  const held = grant.scopes.filter((i) => state.held[i]).length;
  return { held, granted: grant.scopes.length, ratio: held / grant.scopes.length };
}

/** The readout, three lines: grant and coverage, partitions held, partitions still to come. */
export function readout(state, grant, order, step) {
  const c = coverage(state, grant);
  const held = SCOPES.filter((_, i) => state.held[i]);
  const toCome = order.filter((i) => !state.held[i]).map((i) => SCOPES[i]);
  const head = `${grant.name} · coverage ${c.held}/${c.granted}`;
  if (step && step.kind === "name") return `${head}\nnames ${SCOPES[step.drawer]}\nno key: stays shut`;
  return `${head}\nheld ${held.length ? held.join(" ") : "none"}\nto come ${toCome.length ? toCome.join(" ") : "none"}`;
}
