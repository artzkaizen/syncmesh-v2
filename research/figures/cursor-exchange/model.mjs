// The cursor exchange's truth, from research/syncmesh-book.md ch. 1 ("The event log") and
// ch. 4 ("Convergence: how everybody catches up"). Pure: no DOM, no clock. The build reads it
// for the geometry and the first readout, and the page inlines this file to drive the motion,
// so every number on screen comes from here.

/** The three authors whose logs both phones hold, back lane to front lane. */
export const AUTHORS = ["dev_amara", "dev_bola", "srv_authority"];

/** Events per slip in each author's lane: the server's long run is filed in bundles of five. */
export const BUNDLE = { dev_amara: 1, dev_bola: 1, srv_authority: 5 };

/** Slots shown per lane: the newest six slips of each author. */
export const WINDOW = 6;

/** The two cursors sent when Amara and Bola link over BLE (ch. 4, "A real Tuesday"). */
export const CURSORS = {
  amara: { dev_amara: 42, dev_bola: 15, srv_authority: 290 },
  bola: { dev_amara: 40, dev_bola: 18, srv_authority: 305 },
};

/** The two phones, left cabinet first. */
export const NODES = ["amara", "bola"];

/** A copy of both cursor maps, so a run can advance them without touching `CURSORS`. */
export function initial() {
  return { amara: { ...CURSORS.amara }, bola: { ...CURSORS.bola } };
}

/** The newest seq either side holds for `author`: the top of that lane's window. */
export function topOf(author) {
  return Math.max(CURSORS.amara[author], CURSORS.bola[author]);
}

/** The slots of one lane, oldest first: `{ from, to }` seq ranges, one slip each. */
export function slotsOf(author) {
  const per = BUNDLE[author];
  const top = topOf(author);
  return Array.from({ length: WINDOW }, (_, index) => {
    const to = top - (WINDOW - 1 - index) * per;
    return { from: to - per + 1, to };
  });
}

/** How many slots of a lane a cursor fills: every slot whose last seq it covers. */
export function filled(author, cursor) {
  return slotsOf(author).filter((slot) => slot.to <= cursor).length;
}

/**
 * What `to` lacks of what `from` holds: per author, the seqs after `to`'s cursor up to
 * `from`'s, as slots of that lane. An author where `to` is level or ahead sends nothing.
 */
export function gapOf(from, to) {
  return AUTHORS.flatMap((author) =>
    slotsOf(author)
      .map((slot, index) => ({ author, index, ...slot }))
      .filter((slot) => slot.from > to[author] && slot.to <= from[author]),
  );
}

/** Events in a list of slots. */
export function eventsIn(slots) {
  return slots.reduce((sum, slot) => sum + slot.to - slot.from + 1, 0);
}

/**
 * Both directions at once: each side streams exactly what the other lacks.
 * `toBola` and `toAmara` are slot lists; `sent` counts events each way.
 */
export function exchange(cursors) {
  const toBola = gapOf(cursors.amara, cursors.bola);
  const toAmara = gapOf(cursors.bola, cursors.amara);
  return { toBola, toAmara, sent: { amara: eventsIn(toBola), bola: eventsIn(toAmara) } };
}

/**
 * A slip arrives at `node`. The next contiguous seqs are admitted and the cursor advances;
 * a slip whose seqs the node already holds is a duplicate and is skipped. Who carried it
 * does not matter. A slip past a hole is not admitted either: a log has no gaps.
 */
export function admit(cursors, node, slip) {
  const cursor = cursors[node][slip.author];
  if (slip.to <= cursor) return { admitted: false, duplicate: true, cursor };
  if (slip.from !== cursor + 1) return { admitted: false, duplicate: false, cursor };
  cursors[node][slip.author] = slip.to;
  return { admitted: true, duplicate: false, cursor: slip.to };
}

/** The slip a re-send carries: the newest of Amara's own events that Bola already holds. */
export function duplicateOf(cursors) {
  const author = "dev_amara";
  const seq = cursors.bola[author];
  return { author, index: slotsOf(author).findIndex((slot) => slot.to === seq), from: seq, to: seq };
}

/** One cursor map as its three numbers, back lane first. */
export function cursorText(cursor) {
  return AUTHORS.map((author) => cursor[author]).join("·");
}

/** The card's readout: both cursors and the events each side has sent so far. */
export function readoutOf(cursors, sent, skipped = 0) {
  const tail = skipped ? ` · ${skipped} skipped` : "";
  return `Amara ${cursorText(cursors.amara)} sent ${sent.amara} · Bola ${cursorText(cursors.bola)} sent ${sent.bola}${tail}`;
}
