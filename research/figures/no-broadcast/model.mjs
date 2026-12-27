// The relay station's truth, from research/syncmesh-book.md ch. 4 ("There is no broadcast")
// and ch. 21 ("The wake ladder"). Pure: no DOM, no clock. The build reads it for the
// geometry's counts and the first readout, and the page inlines this file to drive the
// motion, so every number on screen comes from here.

/** The four links of this node, A to D in screen order from left to right. */
export const PEERS = ["A", "B", "C", "D"];

/** Slots in the custody rack. */
export const RACK = 8;

/** Seconds a canister takes down a tube, and between canisters of one claim. */
export const TRAVEL = 1.5;
export const SPACING = 0.42;

/** Seconds a new event takes to drop through the hopper before the links are checked. */
export const DROP = 0.6;

/** Seconds from a valve opening to its cursor exchange. */
export const EXCHANGE = 0.7;

/** A node that has written `head` events and whose peers all hold them, links open. */
export function station(head = 4) {
  return { head, peers: PEERS.map((id) => ({ id, open: true, cursor: head, sent: head })) };
}

/** Seqs this peer lacks that this session has not pushed yet: its gap. */
export function gapOf(state, index) {
  const peer = state.peers[index];
  if (!peer.open) return [];
  const out = [];
  for (let seq = peer.sent + 1; seq <= state.head; seq++) out.push(seq);
  return out;
}

/**
 * Answer every open link's gap. Returns the pushes `{ peer, seq }` and marks them sent.
 * There is no "send to everyone": a closed link is skipped and its events stay in custody.
 */
export function wake(state) {
  const pushes = [];
  state.peers.forEach((peer, index) => {
    for (const seq of gapOf(state, index)) pushes.push({ peer: index, seq });
    if (peer.open) peer.sent = state.head;
  });
  return pushes;
}

/** A new event (author here, seq head + 1) is admitted; the commit wakes every open session. */
export function append(state) {
  state.head += 1;
  return state.head;
}

/** A canister lands: the peer's cursor is its highest contiguous seq. */
export function deliver(state, index, seq) {
  const peer = state.peers[index];
  if (seq === peer.cursor + 1) peer.cursor = seq;
}

/**
 * Bring a link up or down. Up is a cursor exchange: the session starts from the peer's
 * cursor, so the next `wake` pushes exactly what it lacks. Down drops what was in flight.
 */
export function setOpen(state, index, open) {
  const peer = state.peers[index];
  peer.open = open;
  peer.sent = peer.cursor;
}

/**
 * Seqs some peer lacks that no session has pushed to it yet: what waits in the custody rack
 * until that peer's next cursor exchange claims it.
 */
export function custody(state) {
  const held = [];
  for (let seq = 1; seq <= state.head; seq++) if (state.peers.some((peer) => peer.sent < seq)) held.push(seq);
  return held;
}

/** Peers this seq is held for. */
export function heldFor(state, seq) {
  return state.peers.filter((peer) => peer.sent < seq).map((peer) => peer.id);
}

/** The rack slot a seq sits in. */
export const slotOf = (seq) => (seq - 1) % RACK;

/** The card's readout: every cursor, and what custody holds. */
export function readout(state) {
  const cursors = state.peers.map((peer) => `${peer.id} ${peer.cursor}`).join(" · ");
  const held = custody(state);
  const tail = held.length ? `custody ${held.length} (${held[0]}${held.length > 1 ? `–${held[held.length - 1]}` : ""})` : "custody 0";
  return `${cursors} · ${tail}`;
}

/**
 * The idle tour: C drops at night, D after it, events keep arriving, then each comes
 * back and claims only its gap. Times in seconds; it repeats every `TOUR_PERIOD`.
 */
export const TOUR = [
  { at: 1.2, act: "close", peer: 2 },
  { at: 2.6, act: "event" },
  { at: 5.0, act: "event" },
  { at: 7.6, act: "close", peer: 3 },
  { at: 9.0, act: "event" },
  { at: 11.6, act: "open", peer: 2 },
  { at: 15.4, act: "open", peer: 3 },
];
export const TOUR_PERIOD = 19;
