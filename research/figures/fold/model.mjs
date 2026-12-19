/**
 * Amara's phone folding the row prod_9metq, from the "real Tuesday" in
 * research/syncmesh-book.md (ch. 2 and ch. 4), checked against the engine's code. Pure: no
 * DOM, no clock. The build checks it and the page runs the same source, so every number the
 * figure and the step text show comes from here.
 */

/** The row every event writes. */
export const ROW = "prod_9metq";

/** The three writers, in the order their counter wheels stand on the register. */
export const AUTHORS = ["dev_amara", "dev_bola", "srv_authority"];

/** The short name each author's wheel and card carry. */
export const SHORT = { dev_amara: "amara", dev_bola: "bola", srv_authority: "server" };

/** Merge semantics per column, as the schema declares them. */
export const SEMANTICS = { name: "lww", price: "lww", stock: "counter" };

/**
 * The five events. `hlc` is the stamp's wall time of day, `cells` what the event carries:
 * an lww cell is a value, a counter cell an increment `{ "+": n }`.
 */
export const EVENTS = [
  { author: "dev_amara", seq: 41, hlc: "09:12:04", cells: { name: "Blue Bic Biro", price: 150, stock: { "+": 24 } }, born: "products.create" },
  { author: "dev_amara", seq: 42, hlc: "10:47:31", cells: { stock: { "+": -2 } }, born: "products.recordSale" },
  { author: "dev_bola", seq: 17, hlc: "10:58:12", cells: { price: 90 }, born: "products.setPrice" },
  { author: "dev_bola", seq: 18, hlc: "11:03:40", cells: { stock: { "+": -1 } }, born: "products.recordSale" },
  { author: "srv_authority", seq: 305, hlc: "11:06:02", cells: { price: 120 }, reason: "below category floor 120", born: "priceFloor watchdog" },
];

/** What Amara's phone holds before the morning: author → highest contiguous seq. */
export const CURSORS_BEFORE = { dev_amara: 40, dev_bola: 15, srv_authority: 290 };

/** A short name for a card: author initial and seq, `A41`. */
export const tag = (event) => `${event.author === "srv_authority" ? "S" : event.author[4].toUpperCase()}${event.seq}`;

/** The event a tag names. */
export const eventOf = (name) => EVENTS.find((event) => tag(event) === name);

/** Seconds since midnight of an hlc wall time. */
export const secondsOf = (hlc) => hlc.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

/** One cell change as a card prints it: `price 150`, `stock +24`. */
export const cellText = (column, value) => (typeof value === "object" ? `${column} ${value["+"] > 0 ? "+" : "−"}${Math.abs(value["+"])}` : `${column} ${value}`);

/**
 * True when stamp `a` beats stamp `b`: later hlc, then the larger author breaks a tie. The engine
 * breaks the tie on the peer id (`compareStamp`, kernel/src/stamp.ts); the author name stands in
 * for it here, and no two of these stamps tie.
 */
export function newer(a, b) {
  if (b === null) return true;
  if (a.hlc !== b.hlc) return a.hlc > b.hlc;
  return a.author > b.author;
}

/** The row before any event: lww cells hold nothing, the counter holds no author. */
export function empty() {
  return { lww: { name: null, price: null }, counter: { stock: {} } };
}

/**
 * Folds one event into a state and says what each column did: `take` or `keep` for an lww
 * cell the event carries, the author whose contribution moved for a counter.
 */
export function fold(state, event) {
  const next = { lww: { ...state.lww }, counter: { stock: { ...state.counter.stock } } };
  const did = {};
  const stamp = { hlc: event.hlc, author: event.author };
  for (const [column, value] of Object.entries(event.cells)) {
    if (SEMANTICS[column] === "lww") {
      const held = state.lww[column];
      const wins = newer(stamp, held === null ? null : held.stamp);
      if (wins) next.lww[column] = { value, stamp, seq: event.seq };
      did[column] = wins ? "take" : "keep";
      continue;
    }
    const held = state.counter[column][event.author];
    if (held !== undefined && held.seq >= event.seq) {
      did[column] = "keep";
      continue;
    }
    next.counter[column][event.author] = { seq: event.seq, value: (held?.value ?? 0) + value["+"] };
    did[column] = event.author;
  }
  return { state: next, did };
}

/** What the row reads: lww values, each author's contribution and the counter's sum. */
export function read(state) {
  const parts = AUTHORS.map((author) => state.counter.stock[author]?.value ?? 0);
  return {
    name: state.lww.name?.value ?? null,
    price: state.lww.price?.value ?? null,
    held: state.lww.price?.stamp ?? null,
    parts,
    stock: parts.reduce((sum, part) => sum + part, 0),
  };
}

/** Folds a whole arrival order from the empty row. */
export const foldAll = (order) => order.reduce((state, event) => fold(state, event).state, empty());

/**
 * Every arrival order a receiver can see: any interleaving of the three feeds, each author's
 * own events in seq order, as the cursor exchange delivers them (30 orders).
 */
export function arrivals() {
  const feeds = AUTHORS.map((author) => EVENTS.filter((event) => event.author === author));
  const out = [];
  const walk = (taken, order) => {
    if (order.length === EVENTS.length) return void out.push(order);
    feeds.forEach((feed, index) => {
      if (taken[index] < feed.length) walk(taken.map((count, at) => count + (at === index ? 1 : 0)), [...order, feed[taken[index]]]);
    });
  };
  walk(feeds.map(() => 0), []);
  return out;
}

/** One arrival order picked by `random` (a function returning [0, 1)), never `avoid` again. */
export function shuffle(random, avoid = null) {
  const all = arrivals().filter((order) => avoid === null || order.map(tag).join() !== avoid.map(tag).join());
  return all[Math.floor(random() * all.length)];
}

/**
 * The parts the step text points at, by pin number. The build places a numbered pin on each;
 * the page lights the ones a step names.
 */
export const PINS = [
  { n: 1, part: "phone", name: "Amara's phone: the row her app reads" },
  { n: 2, part: "antenna", name: "BLE radio: where Bola's events arrive" },
  { n: 3, part: "feeder", name: "Outlet: each event leaves the phone's session as a signed card" },
  { n: 4, part: "gate", name: "Admit gate: signature, cursor, grant" },
  { n: 5, part: "reader", name: "Reader: presses the card and hands each cell to its merge rule" },
  { n: 6, part: "price", name: "Price drum (lww) and the stamp it holds" },
  { n: 7, part: "wheels", name: "Stock wheels (counter): one per author" },
  { n: 8, part: "total", name: "Stock total: the sum the app reads" },
  { n: 9, part: "log", name: "Event log: every admitted card, kept by (author, seq)" },
];

/**
 * The story, one step per card. `card` names the event (null for the overview), `via` how it
 * reaches the register: `own` (Amara's own write, no admit), `ble` (from Bola's phone),
 * `again` (a duplicate the cursor turns away) or `replay` (all five in a shuffled order).
 * `cursor` is what the comparator holds for the card's author when it arrives. Code is quoted
 * from the files named, trimmed to the lines that matter.
 */
export const STEPS = [
  {
    when: "Tue 08:58 · before the day",
    where: "Amara's phone, offline in the stockroom",
    title: "One phone, one fold engine",
    card: null,
    via: null,
    pins: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    what: "Amara's phone (1) is a full replica. Every write, hers or anyone's, reaches its row the same way: as a signed event card. A card leaves the phone's session through the outlet (3), or arrives over BLE (2). Cards from other devices pass the admit gate (4). The reader (5) hands each cell to its merge rule: price is last-writer-wins (6), stock is a counter with one wheel per author (7) summed into the total (8). Every admitted card is kept in the event log (9).",
    code: { file: "kernel/src/strategy.ts", fn: "strategies", lines: ["export const strategies = {", "  lww,                       // newest stamp wins, the cell whole", "  max: byValue(1), min: byValue(-1),", "  counter,                   // per-author totals, read as their sum", "  merge,", "};"] },
    why: "The schema names a merge rule for every column, and every device runs the same rules. So any device that holds the same events builds the same row, whatever order they came in.",
  },
  {
    when: "Tue 09:12:04",
    where: "Amara's phone, no signal",
    title: "Amara writes: the handler runs once, here",
    card: "A41",
    via: "own",
    pins: [1, 3, 6, 7, 9],
    what: "Amara adds the product. Her phone runs the products.create handler once and turns it into event A41: dev_amara, seq 41, hlc 09:12:04, carrying name, price 150 and stock +24. It folds straight away: no admit gate, because this device wrote it (3). The price drum takes 150 (6), Amara's stock wheel goes to +24 (7), and the screen shows the row as local (1).",
    code: { file: "engine/src/writes.ts", fn: "mutate()", lines: ["const hlc = mutateOptions.hlc ?? clock.tick();", "atomically(async (scoped) => {", "  const event = buildEvent(peerId, procedure, hlc, nextSeq(…), changes);", "  await scoped.events.append({ event });", "  const staged = fold([{ event }], \"local\");", "  await persist(staged, scoped.state);", "});", "outbound.emit(built.event);"] },
    why: "The event, the log entry and the folded row commit in one transaction, so the log and the table never disagree. What other devices get is this event, never the handler: they merge the data and never re-run code.",
  },
  {
    when: "Tue 10:47:31",
    where: "Amara's phone, no signal",
    title: "A sale is an increment, not an overwrite",
    card: "A42",
    via: "own",
    pins: [3, 7, 8, 1],
    what: "Amara records a sale of 2. Event A42 carries stock {\"+\": −2}, not \"stock = 22\". Her own wheel turns from +24 to +22 (7), and the total reads 22 (8).",
    code: { file: "kernel/src/strategy.ts", fn: "counter", lines: ["const delta = counterDelta(incoming.value);   // {\"+\": -2} → -2", "const author = String(incoming.stamp.peer);", "const side = delta >= 0 ? \"p\" : \"n\";", "const grown = { ...held[side],", "  [author]: (held[side][author] ?? 0) + Math.abs(delta) };"] },
    why: "Bola can sell from the same box on another phone at the same time. If stock were last-writer-wins, one of the two sales would vanish. With one total per author, both survive the merge.",
  },
  {
    when: "Tue 14:20 · BLE link up",
    where: "Amara's phone, Bola's phone in range",
    title: "Bola's B17 arrives: the gate checks it before anything folds",
    card: "B17",
    via: "ble",
    cursor: 16,
    pins: [2, 4, 6],
    what: "Bola walks in and the phones link over BLE (2). Bola's events stream across. B16 touched another row, so Amara's cursor for Bola is now 16. B17 is Bola's price typo: 90, stamped 10:58:12. At the gate (4) its seal is checked against Bola's public key, it is new (cursor 16 < 17), and Bola's grant covers shop:lagos-01. It folds: 10:58:12 is newer than the 09:12:04 the drum holds, so the drum flips to 90 and the accept pin rises (6).",
    code: { file: "wire/src/envelope.ts · engine/src/admit.ts", fn: "decodeAndVerify() → admit()", lines: ["const { core, sig } = yield* splitEnvelope(wire);", "const event = yield* decodeEventCore(core, crypto);", "if (!verify(core, sig, hexToBytes(event.peerId)))  // peerId is the key", "  return Result.err(new BadSignature(…));", "// admit.ts", "if (covered(deps.coverage(), event)) continue;  // cursor", "const verdict = unfoldable(event) ?? refusal(deps, event, overlay);", "if (verdict !== undefined) { park(deps, entry, verdict); continue; }"] },
    why: "The signature covers the exact bytes Bola wrote, and the peer id is her public key, so any carrier can bring the card and none can alter it. The grant check runs on every device, because a phone may fold this card weeks before any server sees it.",
  },
  {
    when: "Tue 14:20",
    where: "Amara's phone",
    title: "B18: Bola's sale gets its own wheel",
    card: "B18",
    via: "ble",
    cursor: 17,
    pins: [4, 7, 8],
    what: "B18 is Bola's concurrent sale: stock {\"+\": −1}. The gate passes it (cursor 17 < 18). Bola's wheel goes to −1 (7), and the total now reads 22 − 1 = 21 (8). Amara's −2 is still there.",
    code: { file: "kernel/src/strategy.ts", fn: "counterValue()", lines: ["/** What a `counter` cell reads as: every author's ups minus every author's downs. */", "export function counterValue(value: CellValue): number {", "  const { p, n } = cellContributions(value);", "  const sum = (totals) => Object.values(totals).reduce((held, total) => held + total, 0);", "  return sum(p) - sum(n);", "}"] },
    why: "Each author's total only grows, so two copies of the cell join by taking the larger total per author. That join gives the same answer in any order, which is why both phones end on 21.",
  },
  {
    when: "Tue 14:20",
    where: "Amara's phone",
    title: "S305: the server's correction wins by its stamp",
    card: "S305",
    via: "ble",
    cursor: 304,
    pins: [2, 4, 6, 1],
    what: "Bola also carries the server's events. She got them over Wi-Fi this morning, and Amara never touched the internet. S305 is the server's price-floor correction: price 120 at 11:06:02, with the reason \"below category floor 120\". Its seal checks against the server's key, not Bola's (4). 11:06:02 is newer than B17's 10:58:12, so the drum flips to 120 (6).",
    code: { file: "kernel/src/strategy.ts · kernel/src/stamp.ts", fn: "lww · compareStamp()", lines: ["const lww: Strategy = (incoming, current) =>", "  current === undefined || compareStamp(incoming.stamp, current.stamp) > 0", "    ? incoming : current;", "// stamp.ts: by hlc, then by peer id", "const byHlc = compareHlc(a.hlc, b.hlc);", "if (byHlc !== 0) return byHlc;", "return a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0;"] },
    why: "The server did not reject Bola's typo, because other phones may already have folded it. It wrote a newer value instead. Last-writer-wins on (hlc, peer) is a total order, so every device picks 120 without asking anyone.",
  },
  {
    when: "Tue 14:21",
    where: "Amara's phone",
    title: "A duplicate is turned away by the cursor",
    card: "B17",
    via: "again",
    cursor: 18,
    pins: [4, 9],
    what: "B17 arrives a second time, perhaps from another phone that also carried it. The cursor comparator (4) already holds Bola up to 18, and 17 ≤ 18, so the card is skipped before any check runs. Nothing folds and nothing is logged twice (9).",
    code: { file: "engine/src/admit.ts", fn: "covered()", lines: ["const covered = (coverage: Coverage, event: SyncEvent): boolean => {", "  const cursors = event.local === true ? coverage.local : coverage.synced;", "  if (Number(event.seqNum) > Number(cursors.get(event.peerId) ?? 0)) return false;", "  return coverage.scope === undefined || …;", "};"] },
    why: "(author, seq) names an event exactly, so receiving it twice is harmless. That is what lets anyone carry anyone's events without tracking who carried what. A counter delta folded twice would count a sale twice, which is why this check comes first.",
  },
  {
    when: "Tue 14:21",
    where: "Amara's phone, and every holder",
    title: "Any order, the same row",
    card: null,
    via: "replay",
    pins: [1, 6, 8, 9],
    what: "The register clears and the same five cards fold again in a shuffled order: any of the 30 interleavings a receiver can see, each author's own cards in seq order. It always ends on price 120 and stock 21 (6, 8). Bola sent a custody receipt for A41 and A42, so Amara's screen now reads delivered (1).",
    code: { file: "engine/src/writes.ts", fn: "receiveBatch()", lines: ["const { fresh, quarantined } = yield* Result.await(admitEntries(entries));", "for (const { event } of fresh) clock.receive(event.hlc);", "atomically(async (scoped) => {", "  orThrow(await scoped.events.appendBatch(fresh));", "  const folded = fold(fresh, \"remote\");", "  await persist(folded, scoped.state);", "});"] },
    why: "Replication is a fold, not a replay. Merging by declared rules converges from any order. Re-running handlers elsewhere, with other clocks, would not.",
  },
];

/**
 * The register's state before a step's card folds: every card of every earlier step folded in
 * story order. A duplicate folds nothing and the replay starts from the empty row.
 */
export function stateBefore(stepIndex) {
  let state = empty();
  for (const step of STEPS.slice(0, stepIndex)) {
    if (step.card && step.via !== "again") state = fold(state, eventOf(step.card)).state;
  }
  return state;
}

/** Amara's cursors after a step: her own writes and each card the gate took. */
export function cursorsAfter(stepIndex) {
  const cursors = { ...CURSORS_BEFORE };
  for (const step of STEPS.slice(0, stepIndex + 1)) {
    if (!step.card || step.via === "again") continue;
    const event = eventOf(step.card);
    cursors[event.author] = Math.max(cursors[event.author], event.seq);
  }
  return cursors;
}

/** What the phone's screen says about the row's own sync after a step. */
export const syncAfter = (stepIndex) => (stepIndex >= STEPS.length - 1 ? "delivered" : stepIndex >= 1 ? "local" : "—");
