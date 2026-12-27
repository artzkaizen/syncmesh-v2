// Fig 1: how Amara's phone folds replicated events into a row. The phone stands in a dock on the
// bench; its fold engine is the register beside it. Event cards leave the dock's outlet (her own
// writes) or arrive over BLE (Bola's and the server's), pass the admit gate, are read, and turn
// the price drum (lww) and the per-author stock wheels (counter). A step strip under the card
// says when, where, what the code does and why. `node build.mjs` writes fold.html, `--light`
// fold-light.html, `--audit` proves the cable.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as M from "./model.mjs";

const ANATOMY = process.env.ANATOMY_HOME ?? join(homedir(), ".claude/skills/anatomy");
const k = await import(join(ANATOMY, "kit/iso-kit.mjs"));
const G = await import(join(ANATOMY, "kit/lathe.mjs"));
const { tubePieces, tubeSvg } = await import(join(ANATOMY, "kit/tube.mjs"));
const A = await import(join(ANATOMY, "kit/audit.mjs"));
const { kitScript } = await import(join(ANATOMY, "scripts/inline-kit.mjs"));

const HERE = dirname(fileURLToPath(import.meta.url));
const theme = process.argv.includes("--light") ? "light" : "dark";

// The model has to land on the book's row in every order, and the story on the same row.
const ORDERS = M.arrivals();
const FINAL = M.read(M.foldAll(M.EVENTS));
for (const order of ORDERS) {
  const row = M.read(M.foldAll(order));
  if (row.price !== FINAL.price || row.stock !== FINAL.stock) throw new Error(`order ${order.map(M.tag).join(" ")} folds to ${row.price}/${row.stock}`);
}
if (FINAL.price !== 120 || FINAL.stock !== 21) throw new Error(`model folds to ${FINAL.price}/${FINAL.stock}, the book says 120/21`);
const STORY = M.read(M.stateBefore(M.STEPS.length - 1));
if (STORY.price !== 120 || STORY.stock !== 21) throw new Error(`the story folds to ${STORY.price}/${STORY.stock}`);
for (const step of M.STEPS) {
  if (step.via === "ble" || step.via === "again") {
    const event = M.eventOf(step.card);
    const before = M.cursorsAfter(M.STEPS.indexOf(step) - 1)[event.author];
    const held = step.via === "again" ? before : event.seq - 1;
    if (step.cursor !== held) throw new Error(`${step.card}: the gate says cursor ${step.cursor}, the story holds ${held}`);
  }
}

const WIDTH = 940;
const HEIGHT = 500;

// World: x along the bench, y toward the viewer, z up; about 1 unit per px.
const PLATE = { x: -304, y: -74, w: 484, d: 152, r: 10 };
const PLATE_H = 12;
const FOOT_H = 5;
const FACE = -16; // front face of both register housings
const PRICE = { x: -132, y: -58, w: 74, d: 42, r: 3 };
const PRICE_TOP = 46;
const STOCK = { x: -46, y: -58, w: 178, d: 42, r: 3 };
const STOCK_TOP = 34;
const PLINTH = 4;
const DIAL = [-106, -37];
const DIAL_R = 15;
const DIAL_Z = PRICE_TOP;
const DIAL_TOP = DIAL_Z + 3;
const PIN = [-70, -27];
const GEAR_Y = -35;
const GEAR_Z = STOCK_TOP + 2;
const GEAR_H = 3;
const MODULE = 1;
const AUTHOR_X = [-16, 16, 48];
const AUTHOR_R = 10;
const TOTAL = { x: 88, r: 18 };
const CRANK = [122, -26];
const TRACK_Z = 12;
const CARD = { x: -17, y: 12, w: 34, d: 30 };
const CARD_Y = CARD.y + CARD.d / 2;
const CARD_H = 1.2;
const STACKER = 150;
const READER = -20;
const TRAY_Z = 3;
const PITCH = 1.8;
const RAIL_Y = [12, 34];
const ARM = { x: READER - 5, y: FACE, w: 10, d: 70, r: 1.5 };
const ARM_Z = 28;
const HEAD_R = 6;
const NOSE_R = 3;
const NOSE_Z = TRACK_Z + CARD_H + 1.2;
const PRESS = 1.2;
const PER_UNIT = (6 * Math.PI) / 180; // a stock wheel turns 6 degrees per unit
const DOCK = { x: -296, y: -64, w: 74, d: 114, r: 6 };
const DOCK_H = 16;
const DOCK_X1 = DOCK.x + DOCK.w;
const PHONE = { x0: -287, x1: -241, y0: -57, y1: -50, z0: DOCK_H, z1: DOCK_H + 96, r: 7 };
const SCREEN = { x0: PHONE.x0 + 2.4, x1: PHONE.x1 - 2.4, z0: PHONE.z0 + 5, z1: PHONE.z1 - 3, r: 5 };
const MAST = [-232, -55];
const MAST_TOP = DOCK_H + 52;
const GATE = { x: -200, y: 0, w: 50, d: 62, r: 3 };
const GATE_H = 42;
const GATE_X1 = GATE.x + GATE.w;
const GATE_C = GATE.x + GATE.w / 2;
const EXIT = DOCK_X1 - CARD.x; // a card's centre when its back edge leaves the dock face
const CABLE_R = 1.2;

const P = k.fitProjection(
  [...k.boxCorners(PLATE, -PLATE_H - FOOT_H, 0), [PHONE.x0, PHONE.y0, PHONE.z1], [PHONE.x1, PHONE.y0, PHONE.z1], [MAST[0], MAST[1], MAST_TOP + 6], ...k.boxCorners(PRICE, 0, DIAL_TOP + 8)],
  WIDTH,
  HEIGHT,
  { pad: 20, azimuth: 58 },
);
const V = G.viewOf(P);
const KS = G.scaleOf(P);

const at = (point) => k.iso(point, P);
const S = (paths, style) => k.solidSvg(paths, style);
const L = (d, style) => k.lineSvg(d, style);
const D = (points, style) => k.dotsSvg(points, style);
const byDepth = (points) => [...points].sort((a, b) => k.depthOf([a[0], a[1], 0], P) - k.depthOf([b[0], b[1], 0], P));
const f4 = (v) => v.toFixed(4);
const post = (x, y, w, d, z, h, tone = "mid") => S(k.slabOf({ x, y, w, d, r: 0.6 }, z, h, P, 2, 0.3), { tone });
let parts = 0;
const count = (svg, n = 1) => ((parts += n), svg);

// A matrix that lays local (u, v) onto the plane through `o` spanned by world vectors `ex`, `ey`.
function planeMatrix(o, ex, ey) {
  const p0 = at(o);
  const px = at(G.add3(o, ex));
  const py = at(G.add3(o, ey));
  return `matrix(${f4(px[0] - p0[0])} ${f4(px[1] - p0[1])} ${f4(py[0] - p0[0])} ${f4(py[1] - p0[1])} ${p0[0].toFixed(2)} ${p0[1].toFixed(2)})`;
}
// A vertical face facing +y at `y` (local u = x, v = −z), or facing +x at `x` (local u = y).
const faceY = (y) => ({ m: planeMatrix([0, y, 0], [1, 0, 0], [0, 0, -1]), pt: (u, z, d) => [u, y - d, z], n: (nu, nz) => [nu, 0, nz] });
const faceX = (x) => ({ m: planeMatrix([x, 0, 0], [0, 1, 0], [0, 0, -1]), pt: (u, z, d) => [x - d, u, z], n: (nu, nz) => [0, nu, nz] });
const flat = (u0, z0, u1, z1, r, steps = 5) => k.pathOf(k.roundedPlan({ x: u0, y: z0, w: u1 - u0, d: z1 - z0, r }, steps).map(([u, z]) => [u, -z]), true);

// A window recessed into a vertical face, its content clipped to the opening, its far walls shaded.
let clips = 0;
function recess(face, { u0, u1, z0, z1, r, depth }, inside = "", well = "fold-well") {
  const id = `fold-clip-${clips++}`;
  const ring = k.roundedPlan({ x: u0, y: z0, w: u1 - u0, d: z1 - z0, r }, 5);
  const cu = (u0 + u1) / 2;
  const cz = (z0 + z1) / 2;
  const tops = [];
  const sides = [[], [], [], []];
  ring.forEach(([au, az], index) => {
    const [bu, bz] = ring[(index + 1) % ring.length];
    const length = Math.hypot(bu - au, bz - az) || 1;
    let [nu, nz] = [(bz - az) / length, -(bu - au) / length];
    if (nu * (cu - (au + bu) / 2) + nz * (cz - (az + bz) / 2) < 0) [nu, nz] = [-nu, -nz];
    if (nu <= 0 && nz <= 0) return;
    const quad = k.pathOf([at(face.pt(au, az, 0)), at(face.pt(bu, bz, 0)), at(face.pt(bu, bz, depth)), at(face.pt(au, az, depth))], true);
    const tone = G.toneOf(face.n(nu, nz), P);
    if (tone >= 4 || nz >= Math.abs(nu)) tops.push(quad);
    else sides[Math.min(3, tone)].push(quad);
  });
  const shape = flat(u0, z0, u1, z1, r);
  const back = face === null ? "" : face.m;
  const deep = planeMatrix(face.pt(0, 0, depth), G.sub3(face.pt(1, 0, depth), face.pt(0, 0, depth)), [0, 0, -1]);
  return [
    `<clipPath id="${id}"><path transform="${back}" d="${shape}"/></clipPath>`,
    `<g clip-path="url(#${id})">`,
    `<path class="iso-top" d="${tops.join("")}"/>`,
    ...sides.map((d, shade) => (d.length ? `<path class="iso-shade" data-shade="${shade}" d="${d.join("")}"/>` : "")),
    `<g transform="${deep}"><path class="${well}" d="${shape}"/>${inside}<path class="iso-line" data-tone="faint" d="${shape}"/></g>`,
    `</g>`,
    `<g transform="${back}"><path class="iso-line" data-tone="lo" d="${shape}"/></g>`,
  ].join("");
}

// A digit cell on the register's front: a split-flap window whose number the page flips.
function cell(name, u0, u1, z0, z1, size, text) {
  const mid = (z0 + z1) / 2;
  const inside = [
    `<g data-flip="${name}" data-mid="${-mid}"><text class="fold-digit" x="${(u0 + u1) / 2}" y="${-(mid - size * 0.36)}" font-size="${size}" text-anchor="middle">${text}</text></g>`,
    `<path class="iso-line" data-tone="lo" d="M${u0} ${-mid}H${u1}"/>`,
  ].join("");
  return count(recess(faceY(FACE), { u0, u1, z0, z1, r: 1.2, depth: 1.6 }, inside));
}

// Text printed or engraved on a vertical face: `face` is faceY/faceX, (u, z) its baseline start.
const faceText = (face, u, z, text, { size = 3, cls = "fold-print", anchor = "start", attrs = "" } = {}) =>
  `<g transform="${face.m}"><text class="${cls}" x="${u}" y="${-z}" font-size="${size}" text-anchor="${anchor}"${attrs}>${text}</text></g>`;

// ── recorder: the cable and the solids it runs between are proved by the audit ────────────
const R = A.recorder(P);
const record = R.solid;
record(A.slab(PLATE, -PLATE_H, PLATE_H, { name: "stand.plate", ground: true }, 8));

// ── base ──────────────────────────────────────────────────────────────────────────────────
function base() {
  const out = [`<path class="iso-halo" d="${k.haloOf(PLATE, -PLATE_H - FOOT_H, PLATE_H, P)}"/>`];
  for (const [x, y] of byDepth(k.corners(PLATE, 22))) {
    out.push(count(S(k.cylinder(x, y, 7, -PLATE_H - FOOT_H, 1.6, P, 28), { tone: "lo" })));
    out.push(count(S(k.cylinder(x, y, 5.4, -PLATE_H - FOOT_H + 1.6, FOOT_H - 1.6, P, 28), { tone: "mid" })));
  }
  out.push(count(S(k.slabOf(PLATE, -PLATE_H, PLATE_H, P, 8, 1.6), { tone: "mid", inner: L(k.sideSeam(PLATE, -4, P, 8), { tone: "faint" }) })));
  out.push(L(k.planOutline(k.insetPlan(PLATE, 5), 0, P), { tone: "lo" }));
  const screws = k.corners(PLATE, 10);
  out.push(count(L(screws.map(([x, y]) => k.ring(x, y, 2.2, 0, P, 16)).join(""), { tone: "lo" }), 4));
  out.push(D(screws.map(([x, y]) => at([x, y, 0])), { size: 0.5 }));
  // travel ruler along the track
  const strip = { x: -120, y: 62, w: 236, d: 6, r: 1 };
  out.push(count(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" })));
  const ticks = k.topTicks(strip.x + 4, strip.x + strip.w - 4, 4, 5, strip.y, 0.6, [1.8, 3.4], P);
  out.push(L(ticks.minor, { tone: "lo" }), L(ticks.major, { tone: "mid" }));
  out.push(D([at([strip.x + 2, strip.y + 3, 0.6]), at([strip.x + strip.w - 2, strip.y + 3, 0.6])], { size: 0.45 }));
  // label plate: the row the engine folds
  const label = { x: 126, y: 60, w: 46, d: 9, r: 1.2 };
  out.push(count(S(k.slabOf(label, 0, 0.8, P, 3), { tone: "lo", crease: "none" })));
  out.push(L(k.planOutline(k.insetPlan(label, 1.2), 0.8, P, 3), { tone: "faint" }));
  out.push(k.faceTextSvg(k.topMatrix([label.x + label.w / 2, label.y + 5.8], 0.8, P, "x"), M.ROW, { size: 3.8, tone: "mid", anchor: "middle" }));
  out.push(D([at([label.x + 2.6, label.y + 4.5, 0.8]), at([label.x + label.w - 2.6, label.y + 4.5, 0.8])], { size: 0.45 }));
  return out.join("");
}

// ── the dock, the phone and its antenna ───────────────────────────────────────────────────
function dock() {
  const out = [`<path class="iso-halo" d="${k.haloOf(DOCK, 0, 6, P)}" style="filter:blur(5px)"/>`];
  out.push(count(S(k.slabOf(k.insetPlan(DOCK, -1.6), 0, 3, P, 8, 0.5), { tone: "lo" })));
  out.push(count(S(k.slabOf(DOCK, 3, DOCK_H - 3, P, 8, 1.2), { tone: "mid", inner: L(k.sideSeam(DOCK, 9, P, 8), { tone: "faint" }) })));
  record(A.slab(k.insetPlan(DOCK, -1.6), 0, 3, { name: "dock.plinth" }, 8));
  record(A.slab(DOCK, 3, DOCK_H - 3, { name: "dock" }, 8));
  out.push(L(k.planOutline(k.insetPlan(DOCK, 4), DOCK_H, P, 6), { tone: "faint" }));
  out.push(D([DOCK.x + 6, DOCK_X1 - 6].flatMap((x) => [at([x, DOCK.y + 6, DOCK_H]), at([x, DOCK.y + DOCK.d - 6, DOCK_H])]), { size: 0.5 }));
  // outlet: the slot on the dock's track face where a card leaves the phone's session
  out.push(count(recess(faceX(DOCK_X1), { u0: RAIL_Y[0] - 2, u1: RAIL_Y[1] + 8, z0: TRACK_Z - 3.4, z1: TRACK_Z + 2.8, r: 1.2, depth: 3 }, `<path data-part="outlet" class="fold-glow" d="${flat(RAIL_Y[0] - 2, TRACK_Z - 3.4, RAIL_Y[1] + 8, TRACK_Z + 2.8, 1.2)}"/>`)));
  // link lamp beside the outlet, and the dock's front grille
  out.push(`<g data-part="link-lamp">${D([at([DOCK_X1, RAIL_Y[1] + 14, TRACK_Z - 0.6])], { size: 1.1, tone: "lo" })}</g>`);
  const grille = faceY(DOCK.y + DOCK.d);
  out.push(`<g transform="${grille.m}">${[0, 1, 2, 3, 4, 5].map((i) => `<path class="iso-line" data-tone="lo" d="${flat(DOCK.x + 14 + i * 8, 5.5, DOCK.x + 18 + i * 8, 11.5, 2)}"/>`).join("")}</g>`);
  // cradle back plate behind the phone
  out.push(count(S(k.slabOf({ x: PHONE.x0 - 4, y: PHONE.y0 - 4, w: PHONE.x1 - PHONE.x0 + 8, d: 4, r: 0.8 }, DOCK_H, 30, P, 3, 0.4), { tone: "mid" })));
  return out.join("");
}

function phone() {
  const F = G.frameOf([0, PHONE.y0, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1]);
  const ring = k.roundedPlan({ x: PHONE.x0, y: PHONE.z0, w: PHONE.x1 - PHONE.x0, d: PHONE.z1 - PHONE.z0, r: PHONE.r }, 8);
  const out = [count(S(G.prismOf(F, ring, 0, PHONE.y1 - PHONE.y0, P), { tone: "hi", crease: "lo" }))];
  const front = faceY(PHONE.y1);
  // glass, the row the app reads, and the camera pill
  const glass = flat(SCREEN.x0, SCREEN.z0, SCREEN.x1, SCREEN.z1, SCREEN.r);
  const sx0 = SCREEN.x0 + 3;
  const sx1 = SCREEN.x1 - 3;
  const mid = (SCREEN.x0 + SCREEN.x1) / 2;
  const rule = (z) => `<path class="iso-line" data-tone="faint" d="M${SCREEN.x0} ${-z}H${SCREEN.x1}"/>`;
  const t = (x, z, size, cls, text, attrs = "", anchor = "start") => `<text class="${cls}" x="${x}" y="${-z}" font-size="${size}" text-anchor="${anchor}"${attrs}>${text}</text>`;
  const id = `fold-clip-${clips++}`;
  out.push(
    `<clipPath id="${id}"><path transform="${front.m}" d="${glass}"/></clipPath>`,
    `<g clip-path="url(#${id})"><g transform="${front.m}">`,
    `<path class="fold-glass" d="${glass}"/>`,
    t(sx0, SCREEN.z1 - 6.5, 3.2, "fold-screen-dim", "09:12", ` data-screen="time"`),
    `<g data-part="ble-mark" opacity="0.25">${t(sx1, SCREEN.z1 - 6.5, 3.2, "fold-screen-dim", "BLE", "", "end")}</g>`,
    t(sx0, SCREEN.z1 - 15, 3.2, "fold-screen-dim", M.ROW),
    t(sx0, SCREEN.z1 - 22, 4.2, "fold-screen", "\u2014", ` data-screen="name"`),
    rule(SCREEN.z1 - 26),
    t(sx0, SCREEN.z1 - 32, 3.2, "fold-screen-dim", "price \u00b7 lww"),
    t(sx1, SCREEN.z1 - 44, 11, "fold-screen-big", "\u2014", ` data-screen="price"`, "end"),
    rule(SCREEN.z1 - 49),
    t(sx0, SCREEN.z1 - 55, 3.2, "fold-screen-dim", "stock \u00b7 counter"),
    t(sx1, SCREEN.z1 - 67, 11, "fold-screen-big", "\u2014", ` data-screen="stock"`, "end"),
    rule(SCREEN.z1 - 72),
    t(sx0, SCREEN.z0 + 7, 3.4, "fold-screen", "sync \u2014", ` data-screen="sync"`),
    `<path class="fold-pill" d="${flat(mid - 5, SCREEN.z1 - 3.6, mid + 5, SCREEN.z1 - 1.4, 1.1)}"/>`,
    `</g></g>`,
    `<g transform="${front.m}"><path class="iso-line" data-tone="lo" d="${glass}"/></g>`,
  );
  // side buttons on the visible edge
  for (const [z0, z1] of [[PHONE.z0 + 62, PHONE.z0 + 74], [PHONE.z0 + 50, PHONE.z0 + 57]]) {
    out.push(count(S(G.prismOf(G.frameOf([PHONE.x1, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]), k.roundedPlan({ x: PHONE.y0 + 2, y: z0, w: PHONE.y1 - PHONE.y0 - 4, d: z1 - z0, r: 1.2 }, 3), 0, 0.9, P), { tone: "mid" })));
  }
  // cradle lip in front of the phone's lower edge
  out.push(count(S(k.slabOf({ x: PHONE.x0 - 4, y: PHONE.y1, w: PHONE.x1 - PHONE.x0 + 8, d: 4, r: 1 }, DOCK_H, 7, P, 3, 0.5), { tone: "mid" })));
  out.push(D([at([PHONE.x0 - 1.5, PHONE.y1 + 2, DOCK_H + 7]), at([PHONE.x1 + 1.5, PHONE.y1 + 2, DOCK_H + 7])], { size: 0.45 }));
  return out.join("");
}

function antenna() {
  const [x, y] = MAST;
  const F = G.frameOf([x, y, DOCK_H], [0, 0, 1], [1, 0, 0], [0, 1, 0]);
  const out = [];
  out.push(count(S(G.disc(0, 2.5, 4.6, F, P, { bevel: 0.3 }), { tone: "mid" })));
  out.push(count(S(G.disc(2.5, 6, 2.8, F, P), { tone: "mid", inner: L(G.arcOf(F, 4.2, 2.8, P), { tone: "faint" }) })));
  out.push(count(S(G.disc(6, MAST_TOP - DOCK_H, 1.3, F, P), { tone: "mid" })));
  // loading coil part way up
  const coilAt = 30;
  out.push(count(S(G.disc(coilAt - 4, coilAt + 4, 2.2, F, P), { tone: "mid" })));
  const rings = Array.from({ length: 7 }, (_, i) => G.arcOf(F, coilAt - 3 + i, 2.2, P)).join("");
  out.push(L(rings, { tone: "lo" }));
  out.push(`<g data-part="mast-tip">${count(S(G.sphereOf([x, y, MAST_TOP + 2.4], 2.6, P, { steps: 32 }), { tone: "hi", crease: "lo" }))}</g>`);
  return out.join("");
}

// ── the cable from the dock to the register: this register is the phone's fold engine ─────
function cable() {
  const route = G.fillet([[DOCK_X1, -6, 6.6], [-127, -6, 6.6], [-127, FACE, 6.6]], Math.max(3, CABLE_R * 2.6), 10, { P, tube: CABLE_R });
  const total = G.pathLength(route);
  const SHELL = Math.max(1.6, CABLE_R * 2.4);
  const gaps = [[0, SHELL], [total - SHELL, total]];
  R.route("cable", route, CABLE_R, { gaps, limp: true, rims: [CABLE_R * 1.9, CABLE_R * 1.9], piece: "bench" });
  tubePieces(route, CABLE_R, P, { maxLength: 18, spacing: 1, gaps, rings: { pitch: 2.4, fade: [0.1, 0.55] } }).forEach((piece, index) =>
    R.put({ name: `cable:${index}`, at: piece.mid, bias: 0.05, svg: tubeSvg(piece, { tone: "mid" }), shapes: [A.tube(piece.points, piece.radii)], piece: "bench", route: "cable", chunk: index }),
  );
  [0, 1].forEach((index) => {
    const end = index ? route[route.length - 1] : route[0];
    const tangent = G.tangentAlong(route, index ? total : 0);
    const F = G.frameAlong(end, tangent);
    const [s0, s1] = index ? [-SHELL, 0] : [0, SHELL];
    const shape = A.disc(F, s0, s1, CABLE_R * 1.9, { name: `cable.shell${index}`, owner: "cable" });
    R.put({ name: `cable.shell${index}`, at: G.add3(end, G.mul3(tangent, (s0 + s1) / 2)), bias: 0.15, svg: count(S(G.disc(s0, s1, CABLE_R * 1.9, F, P, { steps: 20, bevel: 0.2 }), { tone: "mid" })), shapes: [shape], piece: "bench" });
  });
}

// ── the register: housings, price drum, stamp clock, accept pin ───────────────────────────
function housing(plan, top, name) {
  const out = [`<path class="iso-halo" d="${k.haloOf(plan, 0, 6, P)}" style="filter:blur(5px)"/>`];
  out.push(count(S(k.slabOf(k.insetPlan(plan, -1.6), 0, PLINTH, P, 6, 0.5), { tone: "lo" })));
  const seam = k.sideSeam(plan, top - 6, P, 6);
  out.push(count(S(k.slabOf(plan, PLINTH, top - PLINTH, P, 6, 1), { tone: "mid", inner: L(seam, { tone: "faint" }) })));
  record(A.slab(k.insetPlan(plan, -1.6), 0, PLINTH, { name: `${name}.plinth` }, 6));
  record(A.slab(plan, PLINTH, top - PLINTH, { name }, 6));
  const screws = [plan.x + 4, plan.x + plan.w - 4].flatMap((x) => [at([x, FACE, PLINTH + 3]), at([x, FACE, top - 9])]);
  out.push(D(screws, { size: 0.45 }));
  out.push(L(k.planOutline(k.insetPlan(plan, 3), top, P, 6), { tone: "faint" }));
  return out.join("");
}

// Hour and minute hands of the stamp clock for a time of day in seconds.
function handsAt(seconds) {
  const [x, y] = DIAL;
  const hour = ((seconds / 3600) % 12) / 12 * Math.PI * 2;
  const minute = ((seconds / 60) % 60) / 60 * Math.PI * 2;
  const hand = (angle, reach) => k.lineOnTop([x + Math.sin(angle) * 1.6, y - Math.cos(angle) * 1.6], [x + Math.sin(angle) * reach, y - Math.cos(angle) * reach], DIAL_TOP + 0.1, P);
  return { hour: hand(hour, DIAL_R - 7), minute: hand(minute, DIAL_R - 3.4) };
}

function priceUnit() {
  const out = [housing(PRICE, PRICE_TOP, "price.housing")];
  // three split-flap digit cells
  [-123, -108, -93].forEach((x, index) => out.push(cell(`price${index}`, x, x + 13, 20, 39, 15, "-")));
  // the stamp the drum holds, in a window under the drum
  out.push(count(recess(faceY(FACE), { u0: -125, u1: -76, z0: 8, z1: 15.5, r: 1, depth: 1.2 }, `<text class="fold-digit" data-held x="-122.5" y="-10" font-size="3.7">held \u2014</text>`)));
  // engraved nameplate
  out.push(faceText(faceY(FACE), -125, 41.5, "PRICE \u00b7 LWW", { size: 2.8, cls: "fold-engrave" }));
  // stamp clock on top: hour and minute hands show the hlc of the stamp the drum holds
  const [x, y] = DIAL;
  out.push(count(S(k.cylinder(x, y, DIAL_R + 1.6, DIAL_Z, 1.2, P, 64), { tone: "mid" })));
  out.push(count(S(k.cylinder(x, y, DIAL_R, DIAL_Z + 1.2, 1.8, P, 64, 0.5), { tone: "hi", crease: "lo" })));
  out.push(L(k.ring(x, y, DIAL_R - 2.2, DIAL_TOP, P, 64), { tone: "lo" }));
  const ticks = k.radialTicks(x, y, DIAL_R - 2.2, 60, 5, DIAL_TOP, [1, 2.6], P);
  out.push(L(ticks.minor, { tone: "faint" }), L(ticks.major, { tone: "mid" }));
  out.push(L(k.ring(x, y, 1.6, DIAL_TOP, P, 16), { tone: "mid" }));
  const hands = handsAt(0);
  out.push(`<path data-part="hour" class="iso-line" data-tone="hi" data-free="end" d="${hands.hour}" style="stroke-width:1.6"/>`);
  out.push(`<path data-part="minute" class="iso-line" data-tone="hi" data-free="end" d="${hands.minute}" style="stroke-width:1"/>`);
  // accept pin: a flag that rises when a card's stamp beats the held one
  out.push(count(S(k.cylinder(PIN[0], PIN[1], 4, PRICE_TOP, 2, P, 24, 0.3), { tone: "mid" })));
  out.push(L(k.ring(PIN[0], PIN[1], 2.8, PRICE_TOP + 2, P, 20), { tone: "lo" }));
  const rim = Array.from({ length: 17 }, (_, i) => {
    const a = Math.PI * (i / 16) + Math.PI * 0.75;
    return at([PIN[0] + Math.cos(a) * 2.8, PIN[1] + Math.sin(a) * 2.8, PRICE_TOP + 2]);
  });
  const clip = k.pathOf([[rim[0][0], rim[0][1] - 60], ...rim, [rim[16][0], rim[16][1] - 60]], true);
  const flag = G.prismOf(G.frameOf([PIN[0], PIN[1], 0], [0, 1, 0], [1, 0, 0], [0, 0, 1]), [[1.2, PRICE_TOP + 5], [8, PRICE_TOP + 5], [8, PRICE_TOP + 10], [1.2, PRICE_TOP + 10]], -0.5, 0.5, P);
  out.push(`<clipPath id="fold-pin"><path data-hold d="${clip}"/></clipPath>`);
  out.push(`<g data-part="pin"><g clip-path="url(#fold-pin)">${count(S(k.cylinder(PIN[0], PIN[1], 1.8, PRICE_TOP - 9, 20, P, 18), { tone: "hi", crease: "lo" }))}${count(S(flag, { tone: "hi", crease: "lo" }))}</g></g>`);
  return out.join("");
}

// ── stock: one toothed wheel per author, each driven by its own pinion, and a total wheel ───
const PINION_N = 8;
const teeth = (r) => Math.round((2 * r) / MODULE);
function gearRing(cx, cy, r, n, angle) {
  const p = (Math.PI * 2) / n;
  const tip = r + MODULE;
  const root = r - 1.25 * MODULE;
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = angle + i * p;
    for (const [da, rr] of [[-0.3 * p, root], [-0.16 * p, tip], [0.16 * p, tip], [0.3 * p, root]]) out.push([cx + Math.sin(c + da) * rr, cy - Math.cos(c + da) * rr]);
  }
  return out;
}
// Where a pinion sits and how it turns for a wheel at `angle`: the pinion's gaps stay on the
// wheel's teeth along the line of centres, so the two roll on each other.
function meshOf(wheel, angle) {
  const nG = teeth(wheel.r);
  const pp = (Math.PI * 2) / PINION_N;
  const psi = Math.atan2(wheel.px - wheel.x, -(wheel.py - GEAR_Y));
  return psi + Math.PI - pp / 2 - (nG / PINION_N) * (angle - psi);
}
const WHEELS = [
  ...AUTHOR_X.map((x, index) => ({ name: `w${index}`, x, r: AUTHOR_R, px: x, py: GEAR_Y - AUTHOR_R - 4 * MODULE, tone: "mid" })),
  { name: "total", x: TOTAL.x, r: TOTAL.r, px: TOTAL.x + TOTAL.r + 4 * MODULE, py: GEAR_Y, tone: "mid" },
];
const gearPaths = (x, y, r, n, angle, z) => k.extrude(gearRing(x, y, r, n, angle), z, GEAR_H, P, { convex: false });
const pointerAt = (x, r, z, angle) => k.lineOnTop([x + Math.sin(angle) * 2, GEAR_Y - Math.cos(angle) * 2], [x + Math.sin(angle) * (r - 3.6), GEAR_Y - Math.cos(angle) * (r - 3.6)], z + 0.05, P);

function wheelArt(w) {
  const z = GEAR_Z;
  const out = [];
  const pin = () => {
    const pa = meshOf(w, 0);
    return [
      count(S(k.cylinder(w.px, w.py, 2, STOCK_TOP, z - STOCK_TOP, P, 16), { tone: "lo" })),
      `<g data-gear="${w.name}-p">${count(S(gearPaths(w.px, w.py, (PINION_N * MODULE) / 2, PINION_N, pa, z), { tone: "mid", crease: "faint" }))}</g>`,
      L(k.ring(w.px, w.py, 1, z + GEAR_H, P, 12), { tone: "mid" }),
    ].join("");
  };
  const wheel = () => [
    count(S(k.cylinder(w.x, GEAR_Y, 3, STOCK_TOP, z - STOCK_TOP, P, 18), { tone: "lo" })),
    `<g data-gear="${w.name}">${count(S(gearPaths(w.x, GEAR_Y, w.r, teeth(w.r), 0, z), { tone: w.tone, crease: "faint" }))}</g>`,
    L(k.ring(w.x, GEAR_Y, w.r - 3.4, z + GEAR_H, P, 48), { tone: "lo" }),
    L(k.ring(w.x, GEAR_Y, 1.8, z + GEAR_H, P, 16), { tone: "mid" }),
    `<path data-hand="${w.name}" class="iso-line" data-tone="hi" data-free="end" d="${pointerAt(w.x, w.r, z + GEAR_H, 0)}" style="stroke-width:1"/>`,
  ].join("");
  const pinionFirst = k.depthOf([w.px, w.py, 0], P) < k.depthOf([w.x, GEAR_Y, 0], P);
  out.push(pinionFirst ? pin() + wheel() : wheel() + pin());
  return out.join("");
}

function stockUnit() {
  const out = [housing(STOCK, STOCK_TOP, "stock.housing")];
  AUTHOR_X.forEach((x, index) => {
    out.push(cell(`part${index}`, x - 10, x + 10, 12, 25, 10, "0"));
    const author = M.AUTHORS[index];
    out.push(`<g transform="${faceY(FACE).m}"><circle class="fold-hue" data-author="${author}" cx="${x - 7}" cy="${-8.4}" r="1.3"/></g>`);
    out.push(faceText(faceY(FACE), x - 4.6, 7.2, M.SHORT[author], { size: 3.2 }));
  });
  out.push(cell("total", TOTAL.x - 16, TOTAL.x + 16, 11, 30, 15, "0"));
  out.push(faceText(faceY(FACE), TOTAL.x, 6.6, "total", { size: 3.2, anchor: "middle" }));
  out.push(faceText(faceY(FACE), STOCK.x + 5, 29.8, "STOCK \u00b7 COUNTER", { size: 2.8, cls: "fold-engrave" }));
  for (const w of [...WHEELS].sort((a, b) => k.depthOf([a.x, GEAR_Y, 0], P) - k.depthOf([b.x, GEAR_Y, 0], P))) out.push(wheelArt(w));
  // reset crank: boss, arm and knurled grip
  const [cx, cy] = CRANK;
  out.push(count(S(k.cylinder(cx, cy, 5, STOCK_TOP, 2, P, 28, 0.3), { tone: "mid" })));
  out.push(count(S(k.slabOf({ x: cx - 1.6, y: cy - 1.6, w: 9, d: 3.2, r: 1.4 }, STOCK_TOP + 2, 1.6, P, 3), { tone: "mid" })));
  out.push(D([at([cx, cy, STOCK_TOP + 3.6])], { size: 0.5 }));
  out.push(count(S(k.cylinder(cx + 6.5, cy, 1.9, STOCK_TOP + 3.6, 6, P, 18), { tone: "mid" })));
  out.push(L(k.knurl(cx + 6.5, cy, 1.9, STOCK_TOP + 3.6, STOCK_TOP + 9.6, 12, P, 0.3), { tone: "lo" }));
  return out.join("");
}

const tie = () => count(S(k.slabOf({ x: PRICE.x + PRICE.w, y: -44, w: STOCK.x - PRICE.x - PRICE.w, d: 8, r: 0.8 }, 24, 8, P, 2, 0.4), { tone: "mid" }));

// ── track, stacker (the event log) ─────────────────────────────────────────────────────────
function rails() {
  const out = [];
  const x0 = DOCK_X1;
  const x1 = STACKER - 22;
  for (const y of RAIL_Y) {
    for (const x of [-136, -96, -48, 48, 96]) out.push(count(post(x - 3, y - 1, 6, 6, 0, TRACK_Z - 3, "lo")));
    out.push(count(S(k.slabOf({ x: x0, y, w: x1 - x0, d: 4, r: 1 }, TRACK_Z - 3, 3, P, 3, 0.4), { tone: "mid" })));
    out.push(D([-136, -96, -48, 48, 96].map((x) => at([x, y + 2, TRACK_Z])), { size: 0.4 }));
  }
  return out.join("");
}

function tray(cx, front) {
  const plan = { x: cx - 21, y: 6, w: 42, d: 42, r: 2 };
  const corners = [[cx - 19.4, 7.6], [cx + 16.4, 7.6], [cx - 19.4, 44.4], [cx + 16.4, 44.4]];
  if (front) return corners.slice(2).map(([x, y]) => count(post(x, y, 3, 3, TRAY_Z, 18 - TRAY_Z))).join("");
  const out = [count(S(k.slabOf(plan, 0, TRAY_Z, P, 4, 0.5), { tone: "lo" }))];
  out.push(L(k.planOutline(k.insetPlan(plan, 6), TRAY_Z, P, 4), { tone: "faint" }));
  out.push(...corners.slice(0, 2).map(([x, y]) => count(post(x, y, 3, 3, TRAY_Z, 18 - TRAY_Z))));
  return out.join("");
}

// ── the admit gate: seal reader, cursor comparator, grant-key lock, and its display ────────
function gate(part) {
  const out = [];
  if (part === "body") {
    out.push(`<path class="iso-halo" d="${k.haloOf(GATE, 0, 6, P)}" style="filter:blur(5px)"/>`);
    out.push(count(S(k.slabOf(k.insetPlan(GATE, -1.4), 0, PLINTH, P, 6, 0.5), { tone: "lo" })));
    out.push(count(S(k.slabOf(GATE, PLINTH, GATE_H - PLINTH, P, 6, 1), { tone: "mid", inner: L(k.sideSeam(GATE, GATE_H - 7, P, 6), { tone: "faint" }) })));
    record(A.slab(k.insetPlan(GATE, -1.4), 0, PLINTH, { name: "gate.plinth" }, 6));
    record(A.slab(GATE, PLINTH, GATE_H - PLINTH, { name: "gate" }, 6));
    out.push(L(k.planOutline(k.insetPlan(GATE, 3), GATE_H, P, 6), { tone: "faint" }));
    out.push(D([GATE.x + 4, GATE_X1 - 4].map((x) => at([x, GATE.y + GATE.d, PLINTH + 3])), { size: 0.45 }));
    // exit tunnel on the track side
    out.push(count(recess(faceX(GATE_X1), { u0: RAIL_Y[0] - 3, u1: RAIL_Y[1] + 7, z0: TRACK_Z - 3, z1: TRACK_Z + 6, r: 1.4, depth: 8 }, "")));
    // display: the card the gate is judging, and its three checks
    const face = faceY(GATE.y + GATE.d);
    const u0 = GATE.x + 3;
    const u1 = GATE_X1 - 3;
    const row = (z, name, text) =>
      `<circle class="fold-lamp" data-lamp="${name}" cx="${u0 + 4}" cy="${-(z + 1.1)}" r="1.25"/><text class="fold-display" data-line="${name}" x="${u0 + 6.6}" y="${-z}" font-size="3">${text}</text>`;
    const inside = [
      `<text class="fold-display-hi" data-line="card" x="${u0 + 2.4}" y="${-31.6}" font-size="3.4">\u2014</text>`,
      `<path class="iso-line" data-tone="faint" d="M${u0} ${-29.6}H${u1}"/>`,
      row(25.2, "seal", "seal"),
      row(20.6, "cursor", "cursor"),
      row(16, "grant", "grant"),
      `<path class="iso-line" data-tone="faint" d="M${u0} ${-13.8}H${u1}"/>`,
      `<text class="fold-display-hi" data-line="verdict" x="${u0 + 2.4}" y="${-9.2}" font-size="3.1">\u2014</text>`,
    ].join("");
    out.push(count(recess(face, { u0, u1, z0: PLINTH + 0.5, z1: GATE_H - 6.5, r: 1.6, depth: 1.4 }, inside, "fold-glass")));
    // seal reader: a lens head on the roof over the card's seal
    const lensF = G.frameOf([GATE_C - 8, CARD_Y + 6, GATE_H], [0, 0, 1], [1, 0, 0], [0, 1, 0]);
    out.push(count(S(G.disc(0, 2, 6.5, lensF, P, { bevel: 0.3 }), { tone: "mid" })));
    out.push(D(G.dotsOf(lensF, 2, 5.4, 6, P, { all: true }), { size: 0.4 }));
    out.push(`<g data-part="lens">${count(S(G.solidOf([[2, 4.2], [3.6, 4.2, 1], [5.4, 2.6, 1], [6.2, 0]], lensF, P), { tone: "hi", crease: "lo" }))}</g>`);
    // grant-key lock: a cylinder on the roof with the key standing in it
    const lockF = G.frameOf([GATE_X1 - 12, GATE.y + 14, GATE_H], [0, 0, 1], [1, 0, 0], [0, 1, 0]);
    out.push(count(S(G.disc(0, 4, 4.4, lockF, P, { bevel: 0.3 }), { tone: "mid", inner: L(G.arcOf(lockF, 2, 4.4, P), { tone: "faint" }) })));
    out.push(L(k.lineOnTop([GATE_X1 - 14, GATE.y + 14], [GATE_X1 - 10, GATE.y + 14], GATE_H + 4, P), { tone: "lo" }));
    out.push(`<g data-part="key">${count(S(G.prismOf(G.frameOf([GATE_X1 - 12, GATE.y + 14, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1]), [[-1.6, GATE_H + 4], [1.6, GATE_H + 4], [1.6, GATE_H + 9], [-1.6, GATE_H + 9]], -0.5, 0.5, P), { tone: "hi", crease: "lo" }))}${count(S(G.prismOf(G.frameOf([GATE_X1 - 12, GATE.y + 14, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1]), k.roundedPlan({ x: -4.5, y: GATE_H + 9, w: 9, d: 7, r: 3 }, 5), -0.6, 0.6, P), { tone: "hi", crease: "lo" }))}</g>`);
    // cursor comparator: a counter window on the roof's track side
    out.push(count(S(k.slabOf({ x: GATE.x + 6, y: GATE.y + 34, w: 20, d: 14, r: 1.4 }, GATE_H, 4, P, 4, 0.5), { tone: "mid" })));
    out.push(L(k.planOutline({ x: GATE.x + 8, y: GATE.y + 36, w: 16, d: 10, r: 1 }, GATE_H + 4, P, 4), { tone: "lo" }));
    out.push(k.faceTextSvg(k.topMatrix([GATE.x + 16, GATE.y + 43.6], GATE_H + 4, P, "x"), "\u2014", { size: 5.2, tone: "hi", anchor: "middle" }).replace("<text ", `<text data-line="counter" `));
  }
  return out.join("");
}

// ── reader ────────────────────────────────────────────────────────────────────────────────
function readerBack() {
  const out = [count(S(k.slabOf({ x: READER - 8, y: FACE, w: 16, d: 2, r: 0.5 }, ARM_Z - 2, STOCK_TOP - ARM_Z + 2, P, 2, 0.3), { tone: "mid" }))];
  out.push(D([at([READER - 5.8, FACE + 2, ARM_Z - 0.8]), at([READER + 5.8, FACE + 2, ARM_Z - 0.8])], { size: 0.45 }));
  return out.join("");
}
function readerFront() {
  const out = [];
  out.push(`<g data-part="nose">${count(S(k.cylinder(READER, CARD_Y, NOSE_R, NOSE_Z, 19 - NOSE_Z, P, 20), { tone: "hi", crease: "lo" }))}${L(k.ring(READER, CARD_Y, 1.2, NOSE_Z, P, 12), { tone: "lo" })}</g>`);
  out.push(count(S(k.cylinder(READER, CARD_Y, HEAD_R, 19, ARM_Z - 19, P, 32, 0.4), { tone: "mid", inner: L(k.sideArc(READER, CARD_Y, HEAD_R, 22, P, 24), { tone: "faint" }) })));
  out.push(L(k.knurl(READER, CARD_Y, HEAD_R, 23, ARM_Z, 26, P, 0.3), { tone: "lo" }));
  out.push(count(S(k.slabOf(ARM, ARM_Z, 5, P, 3, 0.5), { tone: "mid" })));
  out.push(D([at([READER, FACE + 6, ARM_Z + 5]), at([READER, ARM.y + ARM.d - 4, ARM_Z + 5])], { size: 0.45 }));
  out.push(L(k.ring(READER, CARD_Y, 2.4, ARM_Z + 5, P, 16), { tone: "lo" }));
  out.push(count(S(k.slabOf({ x: READER - 5, y: 47, w: 10, d: 8, r: 1 }, 0, 2, P, 2, 0.3), { tone: "lo" })));
  out.push(count(S(k.slabOf({ x: READER - 3.5, y: 48, w: 7, d: 6, r: 1 }, 2, ARM_Z - 2, P, 2, 0.4), { tone: "mid" })));
  out.push(D([at([READER - 3.6, 53.5, 2]), at([READER + 3.6, 53.5, 2])], { size: 0.4 }));
  return out.join("");
}

// ── cards: one per event plus a second B17, printed with their real fields ─────────────────
const CARDS = [...M.EVENTS.map((event) => ({ event, copy: false })), { event: M.eventOf("B17"), copy: true }];
function card(entry, index) {
  const { event } = entry;
  const ring = [[CARD.x + 5, CARD.y], [CARD.x + CARD.w, CARD.y], [CARD.x + CARD.w, CARD.y + CARD.d], [CARD.x, CARD.y + CARD.d], [CARD.x, CARD.y + 5]];
  const top = CARD_H;
  const marks = [];
  marks.push(L(k.onTop([[CARD.x + 2.2, CARD.y + 7], [CARD.x + 7, CARD.y + 2.2], [CARD.x + CARD.w - 2.2, CARD.y + 2.2], [CARD.x + CARD.w - 2.2, CARD.y + CARD.d - 2.2], [CARD.x + 2.2, CARD.y + CARD.d - 2.2]], top, P, true), { tone: "faint" }));
  // author band along the back edge
  marks.push(`<path class="fold-band" data-author="${event.author}" d="${k.pathOf([[CARD.x + 7.4, CARD.y + 2.6], [CARD.x + CARD.w - 2.6, CARD.y + 2.6], [CARD.x + CARD.w - 2.6, CARD.y + 5.4], [CARD.x + 7.4, CARD.y + 5.4]].map(([x, y]) => at([x, y, top])), true)}"/>`);
  const print = (x, y, text, size, tone = "mid") => k.faceTextSvg(k.topMatrix([x, y], top, P, "x"), text, { size, tone });
  marks.push(print(CARD.x + 3, CARD.y + 12.6, M.tag(event), 6.4, "hi"));
  marks.push(print(CARD.x + 3, CARD.y + 17.4, `${M.SHORT[event.author]} \u00b7 seq ${event.seq}`, 2.9));
  marks.push(print(CARD.x + 3, CARD.y + 21.6, `hlc ${event.hlc}`, 2.9));
  marks.push(print(CARD.x + 3, CARD.y + 26.4, Object.entries(event.cells).filter(([column]) => column !== "name").map(([column, value]) => M.cellText(column, value)).join(" \u00b7 "), 2.9));
  // the seal: the author's Ed25519 signature over the card's bytes
  const seal = k.cylinder(CARD.x + CARD.w - 7, CARD.y + 11, 3.6, top, 0.8, P, 24, 0.2);
  marks.push(`<g class="fold-seal" data-author="${event.author}">${S(seal, { tone: "mid", crease: "lo" })}</g>`);
  marks.push(L(k.ring(CARD.x + CARD.w - 7, CARD.y + 11, 2.2, top + 0.8, P, 16), { tone: "lo" }));
  const solid = k.extrude(ring, 0, CARD_H, P);
  return `<g id="fold-card-${index}" data-card="${index}" class="fold-card" opacity="0">${count(S(solid, { tone: "hi", crease: "lo" }))}${marks.join("")}</g>`;
}

// The cards past the gate's exit are drawn again over it, clipped to the track beyond the exit.
function exitClip() {
  const corners = [[GATE_X1, -40], [GATE_X1, 90], [400, 90], [400, -40]].flatMap(([x, y]) => [at([x, y, TRACK_Z - 1]), at([x, y, TRACK_Z + 3])]);
  return `<clipPath id="fold-exit"><path d="${k.pathOf(G.hullOf(corners), true)}"/></clipPath>`;
}

// ── pins: numbered markers on the parts the step text names ───────────────────────────────
const PIN_AT = {
  phone: [PHONE.x0 - 7, PHONE.y1, PHONE.z1 - 8],
  antenna: [MAST[0] + 4, MAST[1], MAST_TOP + 14],
  feeder: [DOCK_X1, RAIL_Y[1] + 14, TRACK_Z + 8],
  gate: [GATE.x + 10, GATE.y + GATE.d, GATE_H + 1],
  reader: [READER, CARD_Y + 14, ARM_Z + 8],
  price: [-135, FACE, 30],
  wheels: [AUTHOR_X[1], GEAR_Y - 6, GEAR_Z + 12],
  total: [TOTAL.x + 4, GEAR_Y, GEAR_Z + 12],
  log: [STACKER + 30, 30, 20],
};
function pins() {
  return M.PINS.map(({ n, part }) => {
    const [x, y] = at(PIN_AT[part]);
    return `<g class="fold-pin" data-pin="${n}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)})"><circle r="6.4"/><text y="0.4" font-size="7.4" text-anchor="middle" dominant-baseline="central">${n}</text></g>`;
  }).join("");
}

// ── assemble ──────────────────────────────────────────────────────────────────────────────
const back = [base(), dock(), phone(), antenna(), priceUnit(), tie(), stockUnit()];
const gateSvg = gate("body");
cable();
A.settle(R, P);
R.items.sort((a, b) => a.key - b.key);
A.auditOrExit(R, P, { crowd: [] });
const cableSvg = R.items.map((item) => item.svg).join("");

const svg = k.figureSvg({
  width: WIDTH,
  height: HEIGHT,
  label: `Amara's phone in a dock beside its fold engine, a register for the row ${M.ROW}. Event cards leave the dock or arrive over BLE, pass an admit gate that checks the seal, the cursor and the grant, and are read into a price drum that keeps the newest stamp and a stock counter with one wheel per author. It ends on price ${FINAL.price} and stock ${FINAL.stock} in any order.`,
  body: [
    ...back,
    cableSvg,
    readerBack(),
    rails(),
    tray(STACKER, false),
    `<g data-part="cards">${CARDS.map(card).join("")}</g>`,
    gateSvg,
    exitClip(),
    `<g data-part="cards-front" clip-path="url(#fold-exit)">${CARDS.map((_, index) => `<use href="#fold-card-${index}"/>`).join("")}</g>`,
    readerFront(),
    tray(STACKER, true),
    `<g data-part="pins">${pins()}</g>`,
  ],
});

const MODEL = readFileSync(join(HERE, "model.mjs"), "utf8").replace(/^export /gm, "");

const live = `
${MODEL}
const P = ${JSON.stringify(P)};
const C = ${JSON.stringify({ EXIT, GATE_C, GATE_X1, STACKER, READER, TRAY_Z, PITCH, TRACK_Z, CARD_H, PRESS, PER_UNIT, DIAL, DIAL_R, DIAL_TOP, GEAR_Y, GEAR_Z, GEAR_H, MODULE, PINION_N, PRICE_TOP })};
const WHEELS = ${JSON.stringify(WHEELS)};
const CARDS = ${JSON.stringify(CARDS.map(({ event, copy }) => ({ tag: M.tag(event), copy })))};
const teeth = (r) => Math.round((2 * r) / C.MODULE);
const MODULE = C.MODULE, PINION_N = C.PINION_N, GEAR_Y = C.GEAR_Y, GEAR_H = C.GEAR_H, DIAL = C.DIAL, DIAL_R = C.DIAL_R, DIAL_TOP = C.DIAL_TOP;
const gearRing = ${gearRing.toString()};
const meshOf = ${meshOf.toString()};
const gearPaths = (x, y, r, n, angle, z) => extrude(gearRing(x, y, r, n, angle), z, GEAR_H, P, { convex: false });
const pointerAt = ${pointerAt.toString().replace(/k\./g, "")};
const handsAt = ${handsAt.toString().replace(/k\./g, "")};
(${pageLive.toString()})();
`;

const stepsHtml = `
<section class="fold-steps" aria-label="Steps">
  <ol class="fold-strip">${M.STEPS.map((step, index) => `<li><button type="button" data-step="${index}"><span class="fold-step-n">${index}</span><span class="fold-step-when">${step.when.split(" \u00b7 ")[0]}</span><span class="fold-step-title">${step.title}</span></button></li>`).join("")}</ol>
  <div class="fold-detail" aria-live="polite">
    <div class="fold-when"><span data-detail="when"></span><span data-detail="where"></span></div>
    <h2 data-detail="title"></h2>
    <div class="fold-cols">
      <div><h3>What happens</h3><p data-detail="what"></p><h3>Why</h3><p data-detail="why"></p></div>
      <div><h3>What the code does <span data-detail="fn"></span></h3><pre><code data-detail="code"></code></pre><p class="fold-file" data-detail="file"></p></div>
    </div>
    <h3>Parts</h3>
    <ol class="fold-parts">${M.PINS.map((pin) => `<li data-part-pin="${pin.n}"><span class="fold-dot">${pin.n}</span>${pin.name}</li>`).join("")}</ol>
  </div>
</section>`;

const body = k.plateHtml({
  fig: "Fig 1",
  title: "How a phone folds events",
  hint: "\u2190 \u2192 or click a step",
  readout: `price ${FINAL.price} \u00b7 stock ${FINAL.stock}`,
  keys: [
    { mark: "lit", label: "The card being judged or read, and the parts the current step names" },
    { mark: "raised", label: "Numbered pins match the step text and the parts list" },
  ],
  caption: `The real Tuesday from the syncmesh book (ch. 2 and 4), for one row, ${M.ROW}, on Amara's phone. Paths are packages/… in the syncmesh repo; the snippets are the lines that matter, trimmed. Last-writer-wins breaks a tie on the peer id; these stamps never tie.`,
  body: `<div class="iso-stage fold-stage" tabindex="0" aria-label="Amara's phone and its fold engine. Use the arrow keys to step.">${svg}</div>${stepsHtml}`,
});

const css = `<style>
.iso{--fold-amara:#a86d26;--fold-bola:#2e7f8f;--fold-srv:#6b58b5;--fold-glass:#ecebe5;--fold-glass-ink:#1b1b19;--fold-glass-dim:#6d6d68}
.iso[data-theme="dark"]{--fold-amara:#cf9a55;--fold-bola:#62b4c4;--fold-srv:#a291e3;--fold-glass:#0b0b0a;--fold-glass-ink:#ecebe5;--fold-glass-dim:#85857f}
.fold-stage{touch-action:pan-y;overflow:hidden;outline:none}
@media (max-width:560px){.fold-stage{overflow-x:auto;overscroll-behavior-x:contain}.fold-stage svg{width:760px;max-width:none}}
.fold-well{fill:var(--anatomy-shade-0)}
.fold-glass{fill:var(--fold-glass)}
.fold-glow{fill:var(--anatomy-shade-0);transition:fill .4s}
.fold-glow[data-on]{fill:var(--anatomy-hi);opacity:.55}
.fold-digit{fill:var(--anatomy-hi);font-family:var(--anatomy-mono);font-weight:500}
.fold-print{fill:var(--anatomy-mid);font-family:var(--anatomy-mono)}
.fold-engrave{fill:var(--anatomy-lo);font-family:var(--anatomy-mono);letter-spacing:.06em}
.fold-screen{fill:var(--fold-glass-ink);font-family:var(--anatomy-mono)}
.fold-screen-big{fill:var(--fold-glass-ink);font-family:var(--anatomy-mono);font-weight:500}
.fold-screen-dim{fill:var(--fold-glass-dim);font-family:var(--anatomy-mono)}
.fold-pill{fill:var(--fold-glass-ink);opacity:.85}
.fold-display{fill:var(--fold-glass-dim);font-family:var(--anatomy-mono)}
.fold-display[data-on]{fill:var(--fold-glass-ink)}
.fold-display-hi{fill:var(--fold-glass-ink);font-family:var(--anatomy-mono);font-weight:500}
.fold-lamp{fill:var(--fold-glass-dim);opacity:.35;transition:opacity .25s,fill .25s}
.fold-lamp[data-state="ok"]{fill:var(--fold-glass-ink);opacity:1}
.fold-lamp[data-state="no"]{fill:var(--fold-glass-ink);opacity:1;fill-opacity:0;stroke:var(--fold-glass-ink);stroke-width:.6}
.fold-band[data-author="dev_amara"],.fold-hue[data-author="dev_amara"],.fold-seal[data-author="dev_amara"] .iso-top{fill:var(--fold-amara)}
.fold-band[data-author="dev_bola"],.fold-hue[data-author="dev_bola"],.fold-seal[data-author="dev_bola"] .iso-top{fill:var(--fold-bola)}
.fold-band[data-author="srv_authority"],.fold-hue[data-author="srv_authority"],.fold-seal[data-author="srv_authority"] .iso-top{fill:var(--fold-srv)}
.fold-seal .iso-shade{fill:var(--anatomy-shade-1)}
.fold-pin circle{fill:var(--anatomy-paper);stroke:var(--anatomy-lo);stroke-width:.8;transition:fill .3s,stroke .3s}
.fold-pin text{fill:var(--anatomy-lo);font-family:var(--anatomy-mono);font-weight:600;transition:fill .3s}
.fold-pin[data-on] circle{fill:var(--anatomy-hi);stroke:var(--anatomy-hi)}
.fold-pin[data-on] text{fill:var(--anatomy-paper)}
.fold-steps{margin-top:18px;font-family:var(--anatomy-sans,system-ui);color:var(--anatomy-hi)}
.fold-strip{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(${M.STEPS.length},minmax(0,1fr));gap:6px}
.fold-strip button{all:unset;box-sizing:border-box;display:block;width:100%;height:100%;padding:8px 9px;border:1px solid var(--anatomy-faint);border-radius:8px;cursor:pointer;color:var(--anatomy-lo);transition:border-color .2s,color .2s,background .2s}
.fold-strip button:hover{color:var(--anatomy-mid);border-color:var(--anatomy-lo)}
.fold-strip button[aria-current="true"]{color:var(--anatomy-hi);border-color:var(--anatomy-hi);background:var(--anatomy-shade-0)}
.fold-strip button:focus-visible{outline:1px solid var(--anatomy-hi);outline-offset:2px}
.fold-step-n{display:inline-block;font:600 10px var(--anatomy-mono);margin-right:6px}
.fold-step-when{font:10px var(--anatomy-mono);letter-spacing:.04em}
.fold-step-title{display:block;margin-top:4px;font-size:11.5px;line-height:1.3}
.fold-detail{margin-top:14px;padding:16px 18px;border:1px solid var(--anatomy-faint);border-radius:10px}
.fold-when{display:flex;gap:14px;flex-wrap:wrap;font:11px var(--anatomy-mono);color:var(--anatomy-lo);letter-spacing:.04em}
.fold-when span:first-child{color:var(--anatomy-hi);font-weight:600}
.fold-detail h2{font-size:17px;margin:6px 0 4px;font-weight:600;color:var(--anatomy-hi)}
.fold-detail h3{font:600 10.5px var(--anatomy-mono);letter-spacing:.08em;text-transform:uppercase;color:var(--anatomy-lo);margin:14px 0 6px}
.fold-detail h3 span{text-transform:none;letter-spacing:0;color:var(--anatomy-mid)}
.fold-detail p{margin:0;font-size:13.5px;line-height:1.55;color:var(--anatomy-mid)}
.fold-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:22px}.fold-cols>div{min-width:0}
.fold-detail pre{margin:0;padding:10px 12px;border-radius:8px;background:var(--anatomy-shade-0);border:1px solid var(--anatomy-faint);overflow-x:auto;font:11.5px/1.55 var(--anatomy-mono);color:var(--anatomy-hi)}
.fold-file{margin-top:6px!important;font:11px var(--anatomy-mono)!important;color:var(--anatomy-lo)!important}
.fold-dot{display:inline-grid;place-items:center;width:17px;height:17px;border-radius:50%;border:1px solid var(--anatomy-lo);font:600 10px var(--anatomy-mono);margin:0 4px 0 1px;vertical-align:1px;color:var(--anatomy-lo)}
.fold-detail p .fold-dot[data-on],.fold-parts li[data-on] .fold-dot{background:var(--anatomy-hi);border-color:var(--anatomy-hi);color:var(--anatomy-paper)}
.fold-parts{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px 16px;font-size:12px;color:var(--anatomy-lo)}
.fold-parts li[data-on]{color:var(--anatomy-hi)}
@media (max-width:760px){.fold-strip{grid-template-columns:repeat(4,minmax(0,1fr))}.fold-cols{grid-template-columns:1fr}.fold-parts{grid-template-columns:1fr}}
</style>`;

const file = theme === "light" ? "fold-light.html" : "fold.html";
writeFileSync(join(HERE, file), k.pageHtml({ title: "How a phone folds the events it receives", theme, body: css + body, script: kitScript() + live, width: 1000 }));
console.log("wrote", file, "parts", parts, "items", R.items.length);

// The page's motion. Never called here: its source is inlined into the page after the model
// and the geometry helpers, where it runs.
function pageLive() {
  const stage = document.querySelector(".iso-stage");
  const svgEl = stage.querySelector("svg");
  const readout = document.querySelector("[data-readout]");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const $ = (selector) => svgEl.querySelector(selector);
  const cardEls = [...svgEl.querySelectorAll("[data-card]")];
  const backLayer = $('[data-part="cards"]');
  const frontLayer = $('[data-part="cards-front"]');
  const useEls = [...frontLayer.querySelectorAll("use")];
  const nose = $('[data-part="nose"]');
  const pinEl = $('[data-part="pin"]');
  const hourEl = $('[data-part="hour"]');
  const minuteEl = $('[data-part="minute"]');
  const heldEl = $("[data-held]");
  const outlet = $('[data-part="outlet"]');
  const mastTip = $('[data-part="mast-tip"] .iso-solid');
  const linkLamp = $('[data-part="link-lamp"] .iso-dots');
  const bleMark = $('[data-part="ble-mark"]');
  const lens = $('[data-part="lens"] .iso-solid');
  const keyEl = $('[data-part="key"]');
  const lines = Object.fromEntries([...svgEl.querySelectorAll("[data-line]")].map((el) => [el.dataset.line, el]));
  const lamps = Object.fromEntries([...svgEl.querySelectorAll("[data-lamp]")].map((el) => [el.dataset.lamp, el]));
  const screen = Object.fromEntries([...svgEl.querySelectorAll("[data-screen]")].map((el) => [el.dataset.screen, el]));
  const pinEls = [...svgEl.querySelectorAll("[data-pin]")];
  const flips = Object.fromEntries([...svgEl.querySelectorAll("[data-flip]")].map((el) => [el.dataset.flip, { el, text: el.querySelector("text"), shown: el.querySelector("text").textContent, want: null, at: 1 }]));
  const gearEls = WHEELS.map((w) => ({ ...w, el: $('[data-gear="' + w.name + '"]'), pinion: $('[data-gear="' + w.name + '-p"]'), hand: $('[data-hand="' + w.name + '"]'), angle: 0, drawn: null }));
  const stepButtons = [...document.querySelectorAll("[data-step]")];
  const detail = Object.fromEntries([...document.querySelectorAll("[data-detail]")].map((el) => [el.dataset.detail, el]));
  const partItems = [...document.querySelectorAll("[data-part-pin]")];

  const ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
  const span = (u, a, b) => ease((u - a) / (b - a));
  const minus = (v) => String(v).replace("-", "\u2212");
  const signed = (v) => (v > 0 ? "+" : v < 0 ? "\u2212" : "") + Math.abs(v);
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

  // The timeline of one card: when it shows, travels, is judged, read and stacked (seconds).
  const PLAN = {
    own: { show: 0, gateIn: 0.5, gateAt: 1.5, judge: [], verdict: 1.9, gateOut: 2.6, readAt: 3.6, fold: 4.0, leave: 4.6, stacked: 5.6, end: 5.8 },
    ble: { pulse: 0, show: 0.7, gateIn: 1.1, gateAt: 2.1, judge: [2.5, 3.1, 3.7], verdict: 4.2, gateOut: 4.8, readAt: 5.8, fold: 6.2, leave: 6.8, stacked: 7.8, end: 8.0 },
    again: { pulse: 0, show: 0.7, gateIn: 1.1, gateAt: 2.1, judge: [2.5, 3.1], verdict: 3.6, drop: 4.2, end: 5.0 },
    fast: { show: 0, gateIn: 0.2, gateAt: 0.8, judge: [0.95, 1.1, 1.25], verdict: 1.35, gateOut: 1.6, readAt: 2.3, fold: 2.5, leave: 2.8, stacked: 3.5, end: 3.6 },
  };
  const HOLD = 4.5;

  let step = 0;
  let clock = 0;
  let last = 0;
  let frame = 0;
  let visible = false;
  let touring = true;
  let state = empty();
  let logged = [];
  let active = [];
  let shownCounter = "\u2014";
  let pinLift = 0;
  let pinUntil = -1;
  let handSeconds = 0;
  let replayOrder = null;

  function gateText(entry, plan, t) {
    const event = eventOf(entry.tag);
    const via = entry.via;
    const lit = (at) => at !== undefined && t >= at;
    const out = { card: entry.tag + "  " + SHORT[event.author] + " #" + event.seq, seal: "seal", cursor: "cursor", grant: "grant", verdict: "\u2014", lamps: { seal: "", cursor: "", grant: "" } };
    if (via === "own") {
      out.seal = "own write";
      out.cursor = "no admit";
      out.grant = "this device";
      if (lit(plan.verdict)) out.verdict = "\u2192 mutate() folds";
      return out;
    }
    const key = SHORT[event.author];
    if (lit(plan.judge[0])) { out.seal = "seal ok \u00b7 " + key; out.lamps.seal = "ok"; }
    if (lit(plan.judge[1])) {
      if (via === "again") { out.cursor = "cursor " + entry.cursor + "\u2265" + event.seq; out.lamps.cursor = "no"; }
      else { out.cursor = "cursor " + entry.cursor + "<" + event.seq; out.lamps.cursor = "ok"; }
    }
    if (via !== "again" && lit(plan.judge[2])) { out.grant = "grant lagos-01"; out.lamps.grant = "ok"; }
    if (lit(plan.verdict)) out.verdict = via === "again" ? "\u2192 skip, held" : "\u2192 admit, fold";
    return out;
  }

  function clearGate() {
    for (const name of ["card", "verdict"]) setLine(name, "\u2014");
    for (const name of ["seal", "cursor", "grant"]) { setLine(name, name); lamps[name].removeAttribute("data-state"); lines[name].removeAttribute("data-on"); }
    setLine("counter", "\u2014");
    shownCounter = "\u2014";
  }

  function setLine(name, text) {
    if (lines[name] && lines[name].textContent !== text) lines[name].textContent = text;
  }

  function pose(entry, plan, t, stackIndex) {
    const level = C.TRAY_Z + stackIndex * C.PITCH;
    if (t < plan.show) return { x: C.EXIT, z: C.TRACK_Z, o: 0 };
    let x = C.EXIT;
    let z = C.TRACK_Z;
    let o = span(t, plan.show, plan.show + 0.35);
    if (t < plan.gateAt) x = C.EXIT + (C.GATE_C - C.EXIT) * span(t, plan.gateIn, plan.gateAt);
    else if (plan.drop !== undefined) { x = C.GATE_C; o *= 1 - span(t, plan.drop, plan.drop + 0.7); }
    else if (t < plan.readAt) x = C.GATE_C + (C.READER - C.GATE_C) * span(t, plan.gateOut, plan.readAt);
    else if (t < plan.leave + 0.0001) x = C.READER;
    else if (t < plan.stacked) { x = C.READER + (C.STACKER - C.READER) * span(t, plan.leave, plan.stacked - 0.25); z = C.TRACK_Z + (level - C.TRACK_Z) * span(t, plan.stacked - 0.3, plan.stacked); }
    else { x = C.STACKER; z = level; }
    return { x, z, o };
  }

  function enter(index, { tour = touring } = {}) {
    step = (index + STEPS.length) % STEPS.length;
    touring = tour;
    clock = 0;
    const s = STEPS[step];
    state = s.via === "replay" ? empty() : stateBefore(step);
    logged = [];
    if (s.via !== "replay") for (const prior of STEPS.slice(0, step)) if (prior.card && prior.via !== "again") logged.push(prior.card);
    active = [];
    replayOrder = null;
    if (s.via === "replay") {
      replayOrder = shuffle(Math.random);
      replayOrder.forEach((event, i) => active.push({ tag: tag(event), via: "fast", plan: PLAN.fast, start: 0.9 + i * 3.1, folded: false, cursor: event.seq - 1 }));
    } else if (s.card) {
      active.push({ tag: s.card, via: s.via, plan: PLAN[s.via], start: 0, folded: false, cursor: s.cursor, copy: s.via === "again" });
    }
    pinUntil = -1;
    clearGate();
    snapRegister();
    if (still.matches) finish();
    describe();
    run();
  }

  // Under reduced motion (or a jump) the step shows as it ends.
  function finish() {
    for (const a of active) {
      if (a.via !== "again" && !a.folded) { state = fold(state, eventOf(a.tag)).state; a.folded = true; }
    }
    clock = 1e6;
    snapRegister();
  }

  function snapRegister() {
    syncFlips(true);
    const row = read(state);
    for (const w of gearEls) w.angle = targetAngle(w, row);
    handSeconds = row.held ? secondsOf(row.held.hlc) : 0;
  }

  function targetAngle(w, row) {
    return (w.name === "total" ? row.stock : row.parts[Number(w.name[1])]) * C.PER_UNIT;
  }

  function syncFlips(instant) {
    const row = read(state);
    const digits = row.price === null ? ["\u2013", "\u2013", "\u2013"] : String(row.price).padStart(3, " ").split("");
    digits.forEach((digit, index) => (flips["price" + index].want = digit === " " ? "" : digit));
    row.parts.forEach((value, index) => (flips["part" + index].want = signed(value)));
    flips.total.want = minus(row.stock);
    if (instant) for (const flip of Object.values(flips)) { flip.text.textContent = flip.want; flip.shown = flip.want; flip.at = 1; flip.el.setAttribute("transform", ""); }
  }

  function describe() {
    const s = STEPS[step];
    stepButtons.forEach((b, i) => b.setAttribute("aria-current", String(i === step)));
    detail.when.textContent = s.when;
    detail.where.textContent = s.where;
    detail.title.textContent = s.title;
    const pinned = (text) => esc(text).replace(/\((\d)\)/g, (_, n) => '<span class="fold-dot" data-on>' + n + "</span>");
    detail.what.innerHTML = pinned(s.what);
    detail.why.textContent = s.why;
    detail.fn.textContent = "\u00b7 " + s.code.fn;
    detail.code.textContent = s.code.lines.join("\n");
    detail.file.textContent = "packages/" + s.code.file.split(" \u00b7 ").join(" \u00b7 packages/");
    const on = new Set(s.pins);
    pinEls.forEach((el) => (on.has(Number(el.dataset.pin)) ? el.setAttribute("data-on", "") : el.removeAttribute("data-on")));
    partItems.forEach((el) => (on.has(Number(el.dataset.partPin)) ? el.setAttribute("data-on", "") : el.removeAttribute("data-on")));
  }

  function stepFlips(dt, calm) {
    for (const flip of Object.values(flips)) {
      if (flip.want === null) continue;
      if (flip.shown !== flip.want && flip.at >= 1) flip.at = 0;
      if (flip.at < 1) {
        flip.at = calm ? 1 : Math.min(1, flip.at + dt / 0.32);
        if (flip.at >= 0.5 && flip.text.textContent !== flip.want) flip.text.textContent = flip.want;
        if (flip.at >= 1) flip.shown = flip.want;
        const sc = Math.max(0.02, Math.abs(Math.cos(flip.at * Math.PI)));
        const mid = Number(flip.el.dataset.mid);
        flip.el.setAttribute("transform", flip.at >= 1 ? "" : "translate(0 " + mid + ") scale(1 " + sc.toFixed(3) + ") translate(0 " + -mid + ")");
      }
    }
  }

  function drawGear(w) {
    const key = w.angle.toFixed(4);
    if (w.drawn === key) return;
    w.drawn = key;
    w.el.innerHTML = solidSvg(gearPaths(w.x, GEAR_Y, w.r, teeth(w.r), w.angle, C.GEAR_Z), { tone: w.tone, crease: "faint" });
    w.pinion.innerHTML = solidSvg(gearPaths(w.px, w.py, (PINION_N * MODULE) / 2, PINION_N, meshOf(w, w.angle), C.GEAR_Z), { tone: "mid", crease: "faint" });
    w.hand.setAttribute("d", pointerAt(w.x, w.r, C.GEAR_Z + GEAR_H, w.angle));
  }

  function stepRegister(dt, calm) {
    const row = read(state);
    const follow = (a, b, s = 0.45) => (calm ? b : a + (b - a) * (1 - Math.exp(-dt / s)));
    for (const w of gearEls) { w.angle = follow(w.angle, targetAngle(w, row)); drawGear(w); }
    handSeconds = follow(handSeconds, row.held ? secondsOf(row.held.hlc) : 0, 0.6);
    const hands = handsAt(handSeconds);
    hourEl.setAttribute("d", hands.hour);
    minuteEl.setAttribute("d", hands.minute);
    const heldText = row.held ? "held " + row.held.hlc + " " + SHORT[row.held.author] : "held \u2014";
    if (heldEl.textContent !== heldText) heldEl.textContent = heldText;
    pinLift = follow(pinLift, clock < pinUntil ? 1 : 0, 0.18);
    const lifted = axisVector(P, [0, 0, pinLift * 6]);
    pinEl.setAttribute("transform", "translate(" + lifted[0] + " " + lifted[1] + ")");
    holdStill(pinEl, lifted);
    if (pinLift > 0.5) pinEl.querySelectorAll(".iso-solid").forEach((el) => el.setAttribute("data-lit", "")); else pinEl.querySelectorAll(".iso-solid").forEach((el) => el.removeAttribute("data-lit"));
  }

  function stepScreen() {
    const row = read(state);
    const s = STEPS[step];
    const set = (name, text) => { if (screen[name].textContent !== text) screen[name].textContent = text; };
    set("name", row.name ?? "\u2014");
    set("price", row.price === null ? "\u2014" : String(row.price));
    set("stock", row.price === null && row.stock === 0 ? "\u2014" : minus(row.stock));
    const done = active.length === 0 || active.every((a) => a.folded || a.via === "again");
    set("sync", "sync " + (step === STEPS.length - 1 && done ? "delivered" : step === 0 ? "\u2014" : "local"));
    set("time", s.when.match(/\d\d:\d\d/)?.[0] ?? "08:58");
    bleMark.setAttribute("opacity", s.via === "ble" || s.via === "again" || s.via === "replay" ? "1" : "0.25");
  }

  function stepCards(dt) {
    const s = STEPS[step];
    const poses = [];
    logged.forEach((name, i) => poses.push({ index: CARDS.findIndex((c) => c.tag === name && !c.copy), x: C.STACKER, z: C.TRAY_Z + i * C.PITCH, o: s.via === "replay" ? 1 - span(clock, 0, 0.6) : 1, lit: false }));
    let gateShown = null;
    let pressing = 0;
    let pulse = 0;
    let outletOn = false;
    for (const a of active) {
      const t = clock - a.start;
      const stackIndex = logged.length + active.filter((b) => b !== a && b.stackedAt !== undefined && b.stackedAt < a.start).length;
      if (a.stackIndex === undefined && t >= 0) a.stackIndex = s.via === "replay" ? active.indexOf(a) : logged.length;
      const p = pose(a, a.plan, t, a.stackIndex ?? stackIndex);
      if (a.plan.fold !== undefined && t >= a.plan.fold && !a.folded) {
        const result = fold(state, eventOf(a.tag));
        state = result.state;
        a.folded = true;
        if (result.did.price === "take") pinUntil = clock + 1.1;
        syncFlips(false);
      }
      if (a.plan.readAt !== undefined && t > a.plan.readAt && t < a.plan.leave) pressing = Math.max(pressing, Math.min(span(t, a.plan.readAt, a.plan.readAt + 0.25), 1 - span(t, a.plan.leave - 0.25, a.plan.leave)));
      if (t >= a.plan.gateIn - 0.2 && t <= (a.plan.gateOut ?? a.plan.end) + 0.4) gateShown = { a, t };
      if (a.plan.pulse !== undefined && t >= 0 && t < a.plan.show + 0.4) pulse = Math.max(pulse, 1 - Math.abs(t - 0.4) / 0.6);
      if (t >= a.plan.show - 0.1 && t < a.plan.gateIn + 0.2) outletOn = true;
      const index = CARDS.findIndex((c) => c.tag === a.tag && c.copy === !!a.copy);
      poses.push({ index, x: p.x, z: p.z, o: p.o, lit: t >= a.plan.show && t < (a.plan.stacked ?? a.plan.end) });
    }
    const shown = new Set();
    const order = poses.slice().sort((a, b) => a.z - b.z || a.lit - b.lit);
    for (const p of order) {
      const el = cardEls[p.index];
      shown.add(p.index);
      el.setAttribute("transform", translateAlong(P, [p.x, 0, p.z]));
      el.setAttribute("opacity", p.o.toFixed(3));
      const solid = el.querySelector(".iso-solid");
      if (p.lit) solid.setAttribute("data-lit", ""); else solid.removeAttribute("data-lit");
      backLayer.appendChild(el);
      frontLayer.appendChild(useEls[p.index]);
    }
    cardEls.forEach((el, i) => { if (!shown.has(i)) el.setAttribute("opacity", "0"); });
    nose.setAttribute("transform", translateAlong(P, [0, 0, -C.PRESS * pressing]));
    // gate display and its parts
    if (gateShown) {
      const g = gateText(gateShown.a, gateShown.a.plan, gateShown.t);
      for (const name of ["card", "seal", "cursor", "grant", "verdict"]) setLine(name, g[name]);
      for (const name of ["seal", "cursor", "grant"]) { if (g.lamps[name]) lamps[name].setAttribute("data-state", g.lamps[name]); else lamps[name].removeAttribute("data-state"); }
      for (const name of ["seal", "cursor", "grant"]) { if (g.lamps[name] || gateShown.a.via === "own") lines[name].setAttribute("data-on", ""); else lines[name].removeAttribute("data-on"); }
      const ev = eventOf(gateShown.a.tag);
      const judging = gateShown.a.plan.judge;
      const counter = gateShown.a.via === "own" ? "own" : gateShown.t >= (judging[1] ?? 1e9) - 0.3 ? String(gateShown.a.cursor) : shownCounter;
      shownCounter = counter;
      setLine("counter", counter);
      const lensOn = judging.length && gateShown.t >= judging[0] - 0.3 && gateShown.t < judging[0] + 0.5;
      if (lensOn) lens.setAttribute("data-lit", ""); else lens.removeAttribute("data-lit");
      const keyOn = judging.length > 2 && gateShown.t >= judging[2] - 0.3 && gateShown.t < judging[2] + 0.5;
      keyEl.querySelectorAll(".iso-solid").forEach((el) => (keyOn ? el.setAttribute("data-lit", "") : el.removeAttribute("data-lit")));
    } else if (!active.length) clearGate();
    if (pulse > 0.05) mastTip.setAttribute("data-lit", ""); else mastTip.removeAttribute("data-lit");
    if (outletOn) outlet.setAttribute("data-on", ""); else outlet.removeAttribute("data-on");
    const linkUp = s.via === "ble" || s.via === "again" || s.via === "replay";
    linkLamp.setAttribute("data-tone", linkUp ? "hi" : "lo");
  }

  function say() {
    const row = read(state);
    const s = STEPS[step];
    const current = active.find((a) => clock - a.start >= a.plan.show && clock - a.start < a.plan.end);
    const text = (current ? current.tag + " \u00b7 " : s.card ? s.card + " \u00b7 " : "") + "price " + (row.price ?? "\u2013") + " \u00b7 stock " + minus(row.stock);
    if (readout.textContent !== text) readout.textContent = text;
  }

  function length() {
    const s = STEPS[step];
    if (!active.length) return 6;
    return Math.max(...active.map((a) => a.start + a.plan.end)) + (s.via === "replay" ? 1 : 0);
  }

  function tick(now) {
    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
    last = now;
    const calm = still.matches;
    if (!calm) clock += dt;
    if (!calm && touring && clock > length() + HOLD) { enter(step + 1, { tour: true }); }
    stepCards(dt);
    stepFlips(dt, calm);
    stepRegister(dt, calm);
    stepScreen();
    say();
    const settled = calm && Object.values(flips).every((f) => f.at >= 1);
    frame = visible && !settled ? requestAnimationFrame(tick) : 0;
  }
  function run() {
    if (!frame && visible) { last = 0; frame = requestAnimationFrame(tick); }
  }
  new IntersectionObserver((entries) => { visible = entries[entries.length - 1].isIntersecting; if (visible) run(); }, { rootMargin: "120px 0px" }).observe(stage);
  stepButtons.forEach((b) => b.addEventListener("click", () => enter(Number(b.dataset.step), { tour: false })));
  document.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "ArrowRight") { event.preventDefault(); enter(step + 1, { tour: false }); }
    else if (event.key === "ArrowLeft") { event.preventDefault(); enter(step - 1, { tour: false }); }
  });
  still.addEventListener("change", () => { if (still.matches) finish(); run(); });
  window.foldStep = (index) => enter(index, { tour: false });
  enter(Number(new URLSearchParams(location.hash.slice(1)).get("step") ?? 0) || 0, { tour: true });
}
