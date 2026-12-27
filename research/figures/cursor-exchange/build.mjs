// Fig: the cursor exchange (research/syncmesh-book.md ch. 1 and ch. 4). Two card-file sorting
// cabinets face each other across a bridge, one per phone, one lane per author. A guide card in
// each lane stands after the highest contiguous slip: the cursor. Sleds on the bridge carry
// exactly the gap both ways at once, and a re-sent slip bounces off the slip already filed.
//
//   node build.mjs           writes cursor-exchange.html
//   node build.mjs --light   writes cursor-exchange-light.html
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as M from "./model.mjs";

const ANATOMY = process.env.ANATOMY_HOME ?? join(homedir(), ".claude/skills/anatomy");
const k = await import(join(ANATOMY, "kit/iso-kit.mjs"));
const G = await import(join(ANATOMY, "kit/lathe.mjs"));
const { kitScript } = await import(join(ANATOMY, "scripts/inline-kit.mjs"));

const HERE = dirname(fileURLToPath(import.meta.url));
const theme = process.argv.includes("--light") ? "light" : "dark";

const WIDTH = 600;
const HEIGHT = 380;

// World, in units of about 1 px. x runs from Amara's cabinet (left) to Bola's (right), y from
// the back lane to the front lane, z up. Side s is -1 for Amara and +1 for Bola.
const SIDES = { amara: -1, bola: 1 };
const LANES = [-19, 0, 19];
const WALLS = [-28.5, -9.5, 9.5, 28.5];
const PITCH = 11.5;
const CELL_FROM = 40;
const CELL_TO = CELL_FROM + PITCH * M.WINDOW;
const PED = { from: 34, to: 117, h: 24 };
const FLOOR = 26;
const WALL_H = 6;
const SLIP_H = 14;
const ROD_Z = 28.6;
const GUIDE_H = 22;
const PANEL_TOP = 52;
const DECK_Z = 21;
const RAIL_TOP = 22.5;
const SLED_TOP = 25;
const SLED_STOP = 19;
const LIFT = 54;
const BIN = { x: 25, y: 33, w: 13, d: 10, z: 11, h: 10 };
const BASE = { x: -133, y: -42, w: 266, d: 88, r: 8 };
const BASE_H = 9;
const FOOT_H = 5;

const cellX = (side, index) => SIDES[side] * (CELL_TO - PITCH * index - PITCH / 2);
const guideX = (side, count) => SIDES[side] * (CELL_TO - PITCH * count);
const thick = (author) => (M.BUNDLE[author] > 1 ? 4.6 : 1.2);

const P = k.fitProjection(
  [
    ...k.boxCorners(BASE, -BASE_H - FOOT_H, 0),
    [-PED.to, -32, PANEL_TOP + 2],
    [PED.to, -32, PANEL_TOP + 2],
    [0, -19, LIFT + SLIP_H],
  ],
  WIDTH,
  HEIGHT,
  { pad: 16, azimuth: 60, elevation: 52 },
);

const at = (point) => k.iso(point, P);
const S = (paths, style) => k.solidSvg(paths, style);
const L = (d, style) => k.lineSvg(d, style);
const D = (points, style) => k.dotsSvg(points, style);
const closed = (points) => k.pathOf(points.map(at), true);
const rod = (x0, x1, y, z, r) => G.disc(0, x1 - x0, r, G.frameAlong([x0, y, z], [1, 0, 0]), P);

// ---- base plate, feet, ruler strips --------------------------------------------------------

function base() {
  const out = [`<path class="iso-halo" d="${k.haloOf(BASE, -BASE_H - FOOT_H, BASE_H, P)}"/>`];
  const feet = k.corners(BASE, 20).sort((a, b) => k.depthOf([...a, 0], P) - k.depthOf([...b, 0], P));
  for (const [x, y] of feet) {
    out.push(S(k.cylinder(x, y, 7, -BASE_H - FOOT_H, 1.6, P, 28), { tone: "lo" }));
    out.push(S(k.cylinder(x, y, 5.4, -BASE_H - FOOT_H + 1.6, FOOT_H - 1.6, P, 28), { tone: "mid" }));
  }
  const seam = L(k.sideSeam(BASE, -BASE_H + 3, P, 8), { tone: "faint" });
  out.push(S(k.slabOf(BASE, -BASE_H, BASE_H, P, 8, 1.4), { tone: "lo", inner: seam }));
  out.push(L(k.planOutline(k.insetPlan(BASE, 5), 0, P), { tone: "faint" }));
  const screws = k.corners(BASE, 10);
  out.push(L(screws.map(([x, y]) => k.ring(x, y, 2.2, 0, P, 16)).join(""), { tone: "lo" }));
  out.push(D(screws.map(([x, y]) => at([x, y, 0])), { size: 0.5 }));
  // A ruler under each cabinet's front, one major tick per slot boundary.
  for (const side of M.NODES) {
    const s = SIDES[side];
    const x0 = s < 0 ? -CELL_TO : CELL_FROM;
    const strip = { x: x0 - 3, y: 36, w: PITCH * M.WINDOW + 6, d: 6, r: 1 };
    out.push(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" }));
    const ticks = k.topTicks(x0, x0 + PITCH * M.WINDOW, PITCH / 5, 5, strip.y + 0.6, 0.6, [1.6, 3.2], P);
    out.push(L(ticks.minor, { tone: "lo" }), L(ticks.major, { tone: "mid" }));
    out.push(D([at([strip.x + 1.4, strip.y + 4.4, 0.6]), at([strip.x + strip.w - 1.4, strip.y + 4.4, 0.6])], { size: 0.4 }));
  }
  return out.join("");
}

// ---- cabinets -------------------------------------------------------------------------------

function pedestal(side) {
  const s = SIDES[side];
  const plan = { x: s < 0 ? -PED.to : PED.from, y: -32, w: PED.to - PED.from, d: 64, r: 2.5 };
  const out = [];
  const seam = L(k.sideSeam(plan, 3.4, P, 4) + k.sideSeam(plan, PED.h - 3, P, 4), { tone: "faint" });
  out.push(S(k.slabOf(plan, 0, PED.h, P, 4, 0.8), { tone: "mid", inner: seam }));
  // Three closed drawers on the +x face (Amara's faces the bridge, Bola's faces out).
  const face = s < 0 ? -PED.from : PED.to;
  for (const y of LANES) {
    const front = { x: face, y: y - 9.4, w: 1, d: 18.8, r: 0.6 };
    out.push(S(k.slabOf(front, 5.4, 12.6, P, 2, 0.3), { tone: "mid" }));
    out.push(L(closed([[face + 1, y - 4.2, 9.2], [face + 1, y + 4.2, 9.2], [face + 1, y + 4.2, 13.4], [face + 1, y - 4.2, 13.4]]), { tone: "lo" }));
    out.push(S(k.slabOf({ x: face + 1, y: y - 3.2, w: 1.6, d: 6.4, r: 0.7 }, 15, 1.6, P, 2), { tone: "hi", crease: "lo" }));
    out.push(D([at([face + 1, y - 6.6, 11.3]), at([face + 1, y + 6.6, 11.3])], { size: 0.4 }));
  }
  // A label plate on the long front face with three rule lines that stand for its text.
  const lx = s < 0 ? -94 : 56;
  out.push(S(k.slabOf({ x: lx, y: 32, w: 38, d: 0.8, r: 0.3 }, 7.4, 9.6, P, 2, 0.3), { tone: "mid" }));
  const rules = [
    [4, 30, 14.2],
    [4, 22, 11.8],
    [4, 26, 9.4],
  ];
  out.push(L(rules.map(([a, b, z]) => k.segment([lx + a, 32.8, z], [lx + b, 32.8, z], P)).join(""), { tone: "lo", free: true }));
  out.push(D([at([lx + 34.4, 32.8, 12.2]), at([lx + 34.4, 32.8, 9.6])], { size: 0.45 }));
  return out.join("");
}

function trayFloor(side) {
  const s = SIDES[side];
  const plan = { x: s < 0 ? -(PED.to - 2) : PED.from + 2, y: -30, w: PED.to - PED.from - 4, d: 60, r: 1.6 };
  return S(k.slabOf(plan, PED.h, FLOOR - PED.h, P, 3, 0.4), { tone: "mid" });
}

function panel(side) {
  const s = SIDES[side];
  const x0 = s < 0 ? -CELL_TO - 4.4 : CELL_TO;
  const out = [];
  out.push(S(k.slabOf({ x: x0, y: -30, w: 4.4, d: 60, r: 0.8 }, FLOOR, PANEL_TOP - FLOOR, P, 3, 0.4), { tone: "mid" }));
  out.push(S(k.slabOf({ x: x0 - 1, y: -31, w: 6.4, d: 62, r: 1.2 }, PANEL_TOP, 2.2, P, 3, 0.5), { tone: "mid" }));
  out.push(D([at([x0 + 2.2, -27, PANEL_TOP + 2.2]), at([x0 + 2.2, 27, PANEL_TOP + 2.2])], { size: 0.45 }));
  return out.join("");
}

function wall(side, y) {
  const s = SIDES[side];
  const x0 = s < 0 ? -CELL_TO : CELL_FROM - 2;
  const plan = { x: x0, y: y - 0.6, w: CELL_TO - CELL_FROM + 2, d: 1.2, r: 0.4 };
  return S(k.slabOf(plan, FLOOR, WALL_H, P, 2), { tone: "mid" });
}

function endPlate(side, y) {
  const s = SIDES[side];
  const x0 = s < 0 ? -CELL_FROM : CELL_FROM - 2;
  return S(k.slabOf({ x: x0, y: y - 9.5, w: 2, d: 19, r: 0.4 }, FLOOR, 3.2, P, 2), { tone: "mid" });
}

function laneRod(side, y) {
  const s = SIDES[side];
  const [x0, x1] = s < 0 ? [-CELL_TO, -CELL_FROM] : [CELL_FROM, CELL_TO];
  return S(rod(x0, x1, y, ROD_Z, 0.9), { tone: "lo", crease: "none" });
}

/** A slip (or a bundle of five) standing in a slot, centred on x = cx. */
function slip(author, cx, y, z, lit) {
  const w = thick(author);
  const plan = { x: cx - w / 2, y: y - 6.5, w, d: 13, r: 0.3 };
  const top = z + SLIP_H;
  if (M.BUNDLE[author] > 1) {
    const band = L(k.sideSeam(plan, z + 7, P, 2), { tone: lit ? "mid" : "lo" });
    const leaves = Array.from({ length: M.BUNDLE[author] - 1 }, (_, i) => cx - w / 2 + ((i + 1) * w) / M.BUNDLE[author]);
    const lines = L(leaves.map((x) => k.lineOnTop([x, y - 6.5], [x, y + 6.5], top, P)).join(""), { tone: "faint" });
    return S(k.slabOf(plan, z, SLIP_H, P, 2), { tone: lit ? "hi" : "mid", crease: lit ? "lo" : "faint", lit, inner: band + lines });
  }
  const face = cx + w / 2;
  const rules = k.segment([face, y - 4.6, top - 2.6], [face, y + 2.4, top - 2.6], P) + k.segment([face, y - 4.6, top - 4.6], [face, y - 0.4, top - 4.6], P);
  return S(k.slabOf(plan, z, SLIP_H, P, 2), { tone: lit ? "hi" : "mid", crease: lit ? "lo" : "faint", lit }) + L(rules, { tone: lit ? "mid" : "faint", free: true });
}

/** The guide card that marks a lane's cursor, built at x = 0. */
function guide(lane) {
  const y = LANES[lane];
  const tab = [0.4, 5, 9.6][lane];
  const out = [];
  const plate = { x: -1.1, y: y - 7.8, w: 2.2, d: 15.6, r: 0.3 };
  const hole = k.sideRing([1.1, y - 2, FLOOR + GUIDE_H - 6], 1.8, "x", P, 24);
  out.push(S(k.slabOf(plate, FLOOR, GUIDE_H, P, 2, 0.3), { tone: "hi", crease: "lo", inner: L(hole, { tone: "mid" }) }));
  out.push(S(k.slabOf({ x: -1.1, y: y - 7.8 + tab, w: 2.2, d: 6.2, r: 1 }, FLOOR + GUIDE_H, 4.6, P, 3, 0.3), { tone: "hi", crease: "lo" }));
  out.push(D([at([1.1, y - 4.7 + tab, FLOOR + GUIDE_H + 2.3])], { size: 0.55, tone: "hi" }));
  // The rider block that clamps the guide to the lane rod.
  out.push(S(k.slabOf({ x: -2.6, y: y - 2.2, w: 5.2, d: 4.4, r: 0.8 }, FLOOR, 4.6, P, 3, 0.3), { tone: "mid" }));
  out.push(D([at([0, y, FLOOR + 4.6])], { size: 0.45 }));
  return out.join("");
}

// ---- the bridge -----------------------------------------------------------------------------

function bridgeBody() {
  const out = [];
  for (const x of [-16, 16]) {
    out.push(S(k.slabOf({ x: x - 7, y: -28, w: 14, d: 56, r: 1.2 }, 0, 2.4, P, 3, 0.4), { tone: "lo" }));
    out.push(S(k.slabOf({ x: x - 3, y: -24, w: 6, d: 48, r: 0.8 }, 2.4, DECK_Z - 3 - 2.4, P, 3), { tone: "mid" }));
    out.push(D([at([x - 5, -26, 2.4]), at([x + 5, -26, 2.4]), at([x - 5, 26, 2.4]), at([x + 5, 26, 2.4])], { size: 0.4 }));
  }
  const deck = { x: -PED.from, y: -30, w: PED.from * 2, d: 60, r: 0.8 };
  const seam = L(k.sideSeam(deck, DECK_Z - 1.4, P, 2), { tone: "faint" });
  out.push(S(k.slabOf(deck, DECK_Z - 3, 3, P, 2, 0.4), { tone: "mid", inner: seam }));
  // The bins that catch a skipped slip, one under each cabinet's lip, on brackets.
  for (const s of [-1, 1]) {
    const x0 = s * BIN.x - BIN.w / 2;
    out.push(S(k.slabOf({ x: x0 + 3, y: 30, w: 2, d: BIN.y - 30, r: 0.3 }, BIN.z + 2, DECK_Z - BIN.z - 3, P, 2), { tone: "lo" }));
    out.push(S(k.slabOf({ x: x0 + BIN.w - 5, y: 30, w: 2, d: BIN.y - 30, r: 0.3 }, BIN.z + 2, DECK_Z - BIN.z - 3, P, 2), { tone: "lo" }));
  }
  return out.join("");
}

function laneRails(lane) {
  const y = LANES[lane];
  const out = [];
  for (const dy of [-4.5, 4.5]) {
    out.push(S(k.slabOf({ x: -PED.from, y: y + dy - 0.7, w: PED.from * 2, d: 1.4, r: 0.3 }, DECK_Z, RAIL_TOP - DECK_Z, P, 2), { tone: "mid", crease: "none" }));
  }
  const screws = [-26, -13, 0, 13, 26].flatMap((x) => [-4.5, 4.5].map((dy) => at([x, y + dy, RAIL_TOP])));
  out.push(D(screws, { size: 0.35, tone: "lo" }));
  for (const x of [-31.5, 31.5]) {
    out.push(S(k.slabOf({ x: x - 1.2, y: y - 6.6, w: 2.4, d: 13.2, r: 0.5 }, DECK_Z, 3.4, P, 2, 0.3), { tone: "mid" }));
    out.push(D([at([x, y - 4.5, DECK_Z + 3.4]), at([x, y + 4.5, DECK_Z + 3.4])], { size: 0.4 }));
  }
  return out.join("");
}

/** The sled that shuttles one lane's gap across the bridge, built at x = 0. */
function sled(lane) {
  const y = LANES[lane];
  const out = [];
  for (const dx of [-5.5, 5.5]) {
    out.push(S(k.slabOf({ x: dx - 2, y: y - 6, w: 4, d: 12, r: 0.6 }, RAIL_TOP, 1, P, 2), { tone: "lo" }));
  }
  out.push(S(k.slabOf({ x: -9, y: y - 7.6, w: 18, d: 15.2, r: 1.4 }, RAIL_TOP + 1, SLED_TOP - RAIL_TOP - 1, P, 3, 0.4), { tone: "mid" }));
  out.push(D([[-7, -5.6], [7, -5.6], [-7, 5.6], [7, 5.6]].map(([x, dy]) => at([x, y + dy, SLED_TOP])), { size: 0.4 }));
  out.push(L(k.lineOnTop([-9, y], [9, y], SLED_TOP, P), { tone: "faint" }));
  return out.join("");
}

function sledCheek(lane) {
  const y = LANES[lane];
  return S(k.slabOf({ x: -9, y: y + 6.6, w: 18, d: 1, r: 0.3 }, SLED_TOP, 3.4, P, 2), { tone: "mid" });
}

function sledBack(lane) {
  const y = LANES[lane];
  return S(k.slabOf({ x: -9, y: y - 7.6, w: 18, d: 1, r: 0.3 }, SLED_TOP, 3.4, P, 2), { tone: "mid" });
}

function bin(s, part) {
  const x0 = s * BIN.x - BIN.w / 2;
  const plan = { x: x0, y: BIN.y, w: BIN.w, d: BIN.d, r: 0.8 };
  if (part === "back") {
    const out = [S(k.slabOf(plan, BIN.z, 1.2, P, 3), { tone: "lo" })];
    out.push(S(k.slabOf({ x: x0, y: BIN.y, w: BIN.w, d: 1, r: 0.3 }, BIN.z + 1.2, BIN.h - 1.2, P, 2), { tone: "mid" }));
    out.push(S(k.slabOf({ x: x0, y: BIN.y, w: 1, d: BIN.d, r: 0.3 }, BIN.z + 1.2, BIN.h - 1.2, P, 2), { tone: "mid" }));
    return out.join("");
  }
  const out = [S(k.slabOf({ x: x0 + BIN.w - 1, y: BIN.y, w: 1, d: BIN.d, r: 0.3 }, BIN.z + 1.2, BIN.h - 1.2, P, 2), { tone: "mid" })];
  out.push(S(k.slabOf({ x: x0, y: BIN.y + BIN.d - 1, w: BIN.w, d: 1, r: 0.3 }, BIN.z + 1.2, BIN.h - 1.2, P, 2, 0.3), { tone: "mid" }));
  out.push(D([at([x0 + 2, BIN.y + BIN.d, BIN.z + BIN.h - 2]), at([x0 + BIN.w - 2, BIN.y + BIN.d, BIN.z + BIN.h - 2])], { size: 0.4 }));
  return out.join("");
}

// ---- what moves -----------------------------------------------------------------------------

const START = M.initial();
const RUN = M.exchange(START);
const travel = [
  ...RUN.toBola.map((slot) => ({ ...slot, from: "amara", to: "bola", events: slot.to - slot.from + 1, seqs: [slot.from, slot.to] })),
  ...RUN.toAmara.map((slot) => ({ ...slot, from: "bola", to: "amara", events: slot.to - slot.from + 1, seqs: [slot.from, slot.to] })),
];
const gapKey = (node, author, index) => travel.some((t) => t.from === node && t.author === author && t.index === index);
const sledHome = M.AUTHORS.map((author) => {
  const first = travel.find((t) => t.author === author);
  return first ? SIDES[first.from] * SLED_STOP : 0;
});

/** One lane of one cabinet, x ascending: slips, guide slots and the end plate. */
function lane(side, laneIndex) {
  const author = M.AUTHORS[laneIndex];
  const y = LANES[laneIndex];
  const items = [];
  const held = M.filled(author, START[side][author]);
  M.slotsOf(author).forEach((_, index) => {
    const x = cellX(side, index);
    const svg = index < held ? slip(author, x, y, FLOOR, gapKey(side, author, index)) : "";
    items.push({ x, svg: `${svg}<g data-cell="${side}-${laneIndex}-${index}" data-x="${x}"></g>` });
  });
  items.sort((a, b) => a.x - b.x);
  const out = [];
  const plate = endPlate(side, y);
  if (SIDES[side] > 0) out.push(plate);
  out.push(`<g data-gslot="${side}-${laneIndex}-0"></g>`);
  items.forEach((item, at) => out.push(item.svg, `<g data-gslot="${side}-${laneIndex}-${at + 1}"></g>`));
  if (SIDES[side] < 0) out.push(plate);
  return out.join("");
}

const guides = [];
for (const side of M.NODES) {
  M.AUTHORS.forEach((author, laneIndex) => {
    const x = guideX(side, M.filled(author, START[side][author]));
    guides.push({ side, lane: laneIndex, x, svg: `<g data-guide="${side}-${laneIndex}" transform="${k.translateAlong(P, [x, 0, 0])}">${guide(laneIndex)}</g>` });
  });
}
/** A guide starts in the slot after every slip whose centre is left of it. */
const placeGuide = (body, g) => {
  const count = M.slotsOf(M.AUTHORS[g.lane]).filter((_, index) => cellX(g.side, index) < g.x).length;
  const mark = `<g data-gslot="${g.side}-${g.lane}-${count}"></g>`;
  return body.replace(mark, `<g data-gslot="${g.side}-${g.lane}-${count}">${g.svg}</g>`);
};

/** The copies that will travel, one per gap slip, plus the re-sent duplicate; built at x = 0, z = 0. */
const copies = travel.map((t, index) => ({ ...t, id: index, svg: slip(t.author, 0, LANES[M.AUTHORS.indexOf(t.author)], 0, true) }));
const DUP_LANE = M.AUTHORS.indexOf("dev_amara");
const dupSvg = slip("dev_amara", 0, LANES[DUP_LANE], 0, true);

// ---- assemble, back to front ----------------------------------------------------------------

const body = [base(), pedestal("amara"), bridgeBody(), pedestal("bola"), trayFloor("amara"), trayFloor("bola"), panel("amara")];
body.push(wall("amara", WALLS[0]), wall("bola", WALLS[0]));
for (const index of [0, 1, 2]) {
  let row = laneRod("amara", LANES[index]) + lane("amara", index);
  row += laneRails(index);
  row += `<g data-sled="${index}" transform="${k.translateAlong(P, [sledHome[index], 0, 0])}">${sled(index)}${sledBack(index)}<g data-ride="${index}"></g>${sledCheek(index)}</g>`;
  row += `<g data-carry="${index}"></g>`;
  row += laneRod("bola", LANES[index]) + lane("bola", index);
  for (const g of guides.filter((g) => g.lane === index)) row = placeGuide(row, g);
  body.push(row, wall("amara", WALLS[index + 1]), wall("bola", WALLS[index + 1]));
}
body.push(panel("bola"));
for (const s of [-1, 1]) body.push(bin(s, "back"), `<g data-bin="${s < 0 ? "amara" : "bola"}"></g>`, bin(s, "front"));
body.push(`<g data-flying></g>`);
body.push(`<g display="none" data-stock>${copies.map((c) => `<g data-copy="${c.id}">${c.svg}</g>`).join("")}<g data-copy="dup">${dupSvg}</g></g>`);

const svg = k.figureSvg({
  width: WIDTH,
  height: HEIGHT,
  label:
    "Two card-file sorting cabinets facing each other across a bridge: Amara's phone on the left, Bola's on the right. Each has three lanes of slips, one per author: dev_amara at the back, dev_bola in the middle, srv_authority at the front in bundles of five. A tall guide card in each lane stands after the highest contiguous slip, which is that author's cursor. Sleds on the bridge carry exactly the slips the other side lacks, both ways at once; a re-sent slip bounces off the slip already filed and drops into a bin.",
  body,
});

const sent0 = { amara: 0, bola: 0 };
const firstReadout = M.readoutOf(START, sent0);

// ---- live -----------------------------------------------------------------------------------

const modelSource = readFileSync(join(HERE, "model.mjs"), "utf8").replace(/^export /gm, "");
const live = `
${modelSource}
const P = ${JSON.stringify(P)};
const SIDES = ${JSON.stringify(SIDES)};
const LANES = ${JSON.stringify(LANES)};
const PITCH = ${PITCH}, CELL_TO = ${CELL_TO}, FLOOR = ${FLOOR}, SLED_TOP = ${SLED_TOP}, SLED_STOP = ${SLED_STOP}, LIFT = ${LIFT}, SLIP_H = ${SLIP_H}, TRAY = ${PED.from};
const BIN = ${JSON.stringify(BIN)};
const SLED_HOME = ${JSON.stringify(sledHome)};
const TRAVEL = ${JSON.stringify(copies.map(({ svg: _, ...rest }) => rest))};
const DUP_LANE = ${DUP_LANE};
${live_()}
`;

function live_() {
  return `
const cellX = (side, index) => SIDES[side] * (CELL_TO - PITCH * index - PITCH / 2);
const guideX = (side, count) => SIDES[side] * (CELL_TO - PITCH * count);
const stage = document.querySelector(".iso-stage");
const svg = stage.querySelector("svg");
const readout = document.querySelector("[data-readout]");
const still = matchMedia("(prefers-reduced-motion: reduce)");
const q = (sel) => svg.querySelector(sel);
const stock = q("[data-stock]");
const flying = q("[data-flying]");
const sleds = LANES.map((_, j) => ({ el: q('[data-sled="' + j + '"]'), ride: q('[data-ride="' + j + '"]'), x: SLED_HOME[j] }));
const carry = LANES.map((_, j) => q('[data-carry="' + j + '"]'));
const guides = {};
for (const side of NODES) AUTHORS.forEach((author, j) => {
  const x = guideX(side, filled(author, CURSORS[side][author]));
  guides[side + "-" + j] = { el: q('[data-guide="' + side + "-" + j + '"]'), side, lane: j, x, target: x, slot: null };
});
const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

// Every copy follows a list of keys [t, x, y, z]; the sled carries it between them.
const copies = TRAVEL.map((t) => ({ ...t, el: stock.querySelector('[data-copy="' + t.id + '"]'), lane: AUTHORS.indexOf(t.author) }));
const dup = { id: "dup", author: "dev_amara", lane: DUP_LANE, el: stock.querySelector('[data-copy="dup"]') };
let cursors = initial();
let sent = { amara: 0, bola: 0 };
let skipped = 0;
let phase = "before";
let action = null;
let clock = 0;

function trackAt(keys, t) {
  if (t <= keys[0][0]) return keys[0].slice(1);
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i][0]) {
      const a = keys[i - 1], b = keys[i];
      const u = ease((t - a[0]) / (b[0] - a[0] || 1));
      return a.slice(1).map((v, n) => v + (b[n + 1] - v) * u);
    }
  }
  return keys[keys.length - 1].slice(1);
}

/** Keys for a copy that lifts out of a slot, rides a sled across and lowers into the other side. */
function journey(c, t0, sledKeys, loadAt, offset, unloadAt) {
  const y = LANES[c.lane];
  const sx = cellX(c.from, c.index), dx = cellX(c.to, c.index);
  const pickX = sledKeys[0][1] + offset, dropX = sledKeys[sledKeys.length - 1][1] + offset;
  const keys = [
    [t0, sx, y, FLOOR], [t0 + 0.45, sx, y, LIFT], [loadAt - 0.4, pickX, y, LIFT], [loadAt, pickX, y, SLED_TOP],
  ];
  for (const [t, x] of sledKeys.slice(1)) keys.push([t, x + offset, y, SLED_TOP]);
  keys.push([unloadAt + 0.4, dropX, y, LIFT], [unloadAt + 0.95, dx, y, LIFT], [unloadAt + 1.4, dx, y, FLOOR]);
  return keys;
}

function exchangeAction() {
  const plan = exchange(cursors);
  const lanes = LANES.map(() => []);
  for (const c of copies) if (plan.toBola.concat(plan.toAmara).some((s) => s.author === c.author && s.index === c.index)) lanes[c.lane].push(c);
  const tracks = [], events = [], sledTracks = [];
  let loaded = 0;
  lanes.forEach((list, j) => list.forEach((c, n) => { loaded = Math.max(loaded, 0.3 + n * 0.35 + 1.5); }));
  const cross = [loaded + 0.2, loaded + 1.9];
  lanes.forEach((list, j) => {
    if (!list.length) return;
    const from = SIDES[list[0].from] * SLED_STOP, to = -from;
    const keys = [[0, sleds[j].x], [0.6, from], [cross[0], from], [cross[1], to]];
    sledTracks.push({ lane: j, keys });
    const step = list[0].author === "srv_authority" ? 5.2 : 3.2;
    list.forEach((c, n) => {
      const offset = (n - (list.length - 1) / 2) * step * (from < 0 ? 1 : -1);
      const t0 = 0.3 + n * 0.35;
      const unload = cross[1] + 0.15 + n * 0.35;
      tracks.push({ c, keys: journey(c, t0, [[cross[0], from], [cross[1], to]], t0 + 1.5, offset, unload) });
      events.push({ t: unload + 1.4, fire: () => land(c) });
    });
  });
  const end = Math.max(...tracks.map((t) => t.keys[t.keys.length - 1][0])) + 0.5;
  return { name: "exchange", tracks, sledTracks, events, end, done: () => (phase = "after") };
}

function dupAction() {
  const slip = duplicateOf(cursors);
  const c = { ...dup, index: slip.index, from: "amara", to: "bola", seqs: [slip.from, slip.to] };
  const from = SIDES.amara * SLED_STOP, to = -from;
  const j = c.lane;
  const sledKeys = [[0, sleds[j].x], [0.9, from], [2.2, from], [3.6, to]];
  const sx = cellX("amara", c.index), dx = cellX("bola", c.index), y = LANES[j];
  const top = FLOOR + SLIP_H;
  const keys = [
    [0.6, sx, y, FLOOR], [1.1, sx, y, LIFT], [1.8, from, y, LIFT], [2.2, from, y, SLED_TOP], [3.6, to, y, SLED_TOP],
    [4.0, to, y, LIFT], [4.5, dx, y, LIFT], [4.85, dx, y, top], [5.05, dx, y, top + 7], [5.25, dx, y, top], [5.38, dx, y, top + 2.5], [5.5, dx, y, top],
    [5.9, dx, y, LIFT], [6.5, BIN.x, BIN.y + BIN.d / 2, LIFT], [7.1, BIN.x, BIN.y + BIN.d / 2, BIN.z + 1.2],
  ];
  const events = [
    { t: 4.85, fire: () => { const r = admit(cursors, "bola", { author: c.author, from: slip.from, to: slip.to }); if (r.duplicate) skipped += 1; say(); } },
  ];
  return { name: "dup", tracks: [{ c, keys, fade: [6.7, 7.1] }], sledTracks: [{ lane: j, keys: sledKeys }], events, end: 7.4, done: () => { hide(c); } };
}

function resetAction() {
  return { name: "reset", tracks: [], sledTracks: SLED_HOME.map((x, j) => ({ lane: j, keys: [[0, sleds[j].x], [1.2, x]] })), events: [], end: 1.3, fadeAll: true,
    start: () => { cursors = initial(); sent = { amara: 0, bola: 0 }; skipped = 0; for (const g of Object.values(guides)) g.target = guideX(g.side, filled(AUTHORS[g.lane], cursors[g.side][AUTHORS[g.lane]])); say(); },
    done: () => { for (const c of copies) hide(c); phase = "before"; } };
}

function land(c) {
  const r = admit(cursors, c.to, { author: c.author, from: c.seqs[0], to: c.seqs[1] });
  if (r.admitted) sent[c.from] += c.seqs[1] - c.seqs[0] + 1;
  if (r.duplicate) skipped += 1;
  const g = guides[c.to + "-" + c.lane];
  g.target = guideX(c.to, filled(c.author, cursors[c.to][c.author]));
  say();
}

function hide(c) { c.el.style.opacity = ""; stock.appendChild(c.el); c.parent = stock; }

function say() {
  const text = readoutOf(cursors, sent, skipped);
  if (readout.textContent !== text) readout.textContent = text;
}

function placeCopy(c, x, y, z, alpha) {
  c.el.setAttribute("transform", translateAlong(P, [x, y - LANES[c.lane], z]));
  if (alpha !== undefined) c.el.style.opacity = String(alpha);
  let parent;
  if (y > LANES[2] + 9) parent = q('[data-bin="' + (x < 0 ? "amara" : "bola") + '"]');
  else if (Math.abs(x) > TRAY && z < LIFT - 3) {
    const side = x < 0 ? "amara" : "bola";
    let best = 0, gap = Infinity;
    for (let i = 0; i < WINDOW; i++) { const d = Math.abs(cellX(side, i) - x); if (d < gap) { gap = d; best = i; } }
    parent = q('[data-cell="' + side + "-" + c.lane + "-" + best + '"]');
  } else if (Math.abs(x - sleds[c.lane].x) < 12 && z < SLED_TOP + 2) parent = sleds[c.lane].ride;
  else parent = carry[c.lane];
  if (parent === sleds[c.lane].ride) c.el.setAttribute("transform", translateAlong(P, [x - sleds[c.lane].x, 0, z]));
  if (c.parent !== parent) { parent.appendChild(c.el); c.parent = parent; }
}

function placeGuide(g) {
  g.el.setAttribute("transform", translateAlong(P, [g.x, 0, 0]));
  let count = 0;
  for (let i = 0; i < WINDOW; i++) if (cellX(g.side, i) < g.x) count++;
  if (g.slot !== count) { q('[data-gslot="' + g.side + "-" + g.lane + "-" + count + '"]').appendChild(g.el); g.slot = count; }
}

function begin(next) {
  action = next;
  clock = 0;
  action.start?.();
  run();
}

function step(dt) {
  if (!action) return false;
  clock += dt;
  const a = action;
  for (const s of a.sledTracks) { sleds[s.lane].x = trackAt(s.keys, clock)[0]; }
  for (const s of sleds) s.el.setAttribute("transform", translateAlong(P, [s.x, 0, 0]));
  for (const t of a.tracks) {
    if (clock < t.keys[0][0]) continue;
    const [x, y, z] = trackAt(t.keys, clock);
    const alpha = t.fade ? 1 - ease((clock - t.fade[0]) / (t.fade[1] - t.fade[0])) : undefined;
    placeCopy(t.c, x, y, z, alpha);
  }
  if (a.fadeAll) for (const c of copies) if (c.parent && c.parent !== stock) c.el.style.opacity = String(1 - ease(clock / 1));
  for (const e of a.events) if (!e.fired && clock >= e.t) { e.fired = true; e.fire(); }
  if (clock >= a.end) { action = null; a.done?.(); quietAt = performance.now(); }
  return true;
}

let frame = 0, last = 0, visible = false, touring = !still.matches, quietAt = performance.now(), idleTimer = 0;
const TOUR = { before: 1.4, after: 1.8, dup: 1.8 };
let dupDone = false;

function tour(now) {
  if (!touring || action) return;
  const waited = (now - quietAt) / 1000;
  const wait = phase === "before" ? TOUR.before : dupDone ? TOUR.dup : TOUR.after;
  if (waited > wait) press(true);
}

function tick(now) {
  const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
  last = now;
  tour(now);
  const calm = still.matches;
  let moving = false;
  if (action) {
    if (calm) { step(action.end - clock + 0.001); } else step(dt);
    moving = true;
  }
  for (const g of Object.values(guides)) {
    const nx = calm ? g.target : g.x + (g.target - g.x) * (1 - Math.exp(-dt / 0.16));
    g.x = Math.abs(g.target - nx) < 0.01 ? g.target : nx;
    if (g.x !== g.target) moving = true;
    placeGuide(g);
  }
  frame = visible && (moving || touring) ? requestAnimationFrame(tick) : 0;
}
const run = () => { if (!frame && visible) { last = 0; frame = requestAnimationFrame(tick); } };

function press(fromTour) {
  if (action) return;
  if (!fromTour) hold();
  if (phase === "before") { phase = "running"; dupDone = false; begin(exchangeAction()); }
  else if (!dupDone) resend(fromTour);
  else { dupDone = false; begin(resetAction()); }
}
function resend(fromTour) {
  if (action) return;
  if (!fromTour) hold();
  dupDone = true;
  begin(dupAction());
}
function hold() {
  touring = false;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { touring = !still.matches; quietAt = performance.now(); run(); }, 3600);
}

new IntersectionObserver((entries) => { visible = entries[entries.length - 1].isIntersecting; if (visible) run(); }, { rootMargin: "120px 0px" }).observe(stage);
stage.addEventListener("click", () => press(false));
stage.addEventListener("keydown", (event) => {
  if (event.key === " " || event.key === "Enter") { event.preventDefault(); press(false); }
  else if (event.key === "d" || event.key === "D") { event.preventDefault(); resend(false); }
});
for (const g of Object.values(guides)) placeGuide(g);
say();
`;
}

const page = k.plateHtml({
  fig: "Fig 3",
  title: "Cursor exchange",
  hint: "Click to step · D re-sends",
  readout: firstReadout,
  keys: [
    { mark: "lit", label: `The gap: ${RUN.sent.amara} events from Amara, ${RUN.sent.bola} from Bola` },
    { mark: "raised", label: "Guide cards: each author's highest contiguous seq" },
    { mark: "flat", label: "Lanes, back to front: dev_amara, dev_bola, srv_authority" },
  ],
  caption: `Amara's phone (left) and Bola's (right) link and swap cursors: Amara ${M.cursorText(START.amara)}, Bola ${M.cursorText(START.bola)}. Each side then sends exactly what the other lacks, both ways at once: dev_amara ${RUN.toBola[0].from}–${RUN.toBola[RUN.toBola.length - 1].to} go right, dev_bola ${RUN.toAmara[0].from}–${RUN.toAmara.find((s) => s.author === "dev_bola" && s.to === START.bola.dev_bola).to} and the server's ${START.amara.srv_authority + 1}–${START.bola.srv_authority} come left, ${RUN.sent.amara} events one way and ${RUN.sent.bola} the other. Device lanes file one event per slip; the server's lane files bundles of ${M.BUNDLE.srv_authority}. A slip re-sent for a seq already filed bounces and is skipped, so delivery is idempotent whoever carries it. Catching up is the same exchange with a bigger gap.`,
  body: `<style>.cx-stage{cursor:pointer;touch-action:pan-y;-webkit-tap-highlight-color:transparent;border-radius:10px}.cx-stage:focus-visible{outline:1px solid var(--anatomy-muted);outline-offset:6px}@media (max-width:520px){.cx-stage{overflow:hidden;margin:-3% -5% -1%}.cx-stage .iso-svg{width:114%;margin:0 -7%}}</style><div class="iso-stage cx-stage" tabindex="0" role="button" aria-label="Cursor exchange between two phones. Click, Space or Enter runs the exchange, then re-sends a slip the other side already holds, then resets; D re-sends at any time.">${svg}</div>`,
});

const file = theme === "light" ? "cursor-exchange-light.html" : "cursor-exchange.html";
writeFileSync(join(HERE, file), k.pageHtml({ title: "Cursor exchange", theme, body: page, script: kitScript() + live }));
console.log("wrote", file);
