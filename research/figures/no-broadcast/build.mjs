// Fig: there is no broadcast. A pneumatic-tube relay station: one exchange, four tubes,
// a valve and a cursor counter per tube, and a custody rack. Built with the anatomy skill.
//   node build.mjs            writes no-broadcast.html
//   node build.mjs --light    writes no-broadcast-light.html
//   node build.mjs --audit    also proves the geometry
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
const THEME = process.argv.includes("--light") ? "light" : "dark";

const W = 600;
const H = 372;
const AZIMUTH = 40;

// ---- world plan (units ≈ px; z up) ----
const PLATE_R = 128;
const PLATE = { x: -PLATE_R, y: -PLATE_R, w: PLATE_R * 2, d: PLATE_R * 2, r: PLATE_R };
const PLATE_H = 9;
const FOOT_H = 6;

const PLINTH = { x: -27, y: -27, w: 54, d: 54, r: 3 };
const PLINTH_H = 7;
const BODY = { x: -20, y: -20, w: 40, d: 40, r: 1.6 };
const BODY_Z = PLINTH_H;
const BODY_TOP = 46;
const CAP = { x: -23, y: -23, w: 46, d: 46, r: 2.4 };
const CAP_TOP = 50;
const HOPPER = { neck: 4, mouth: 13, lip: 14.6, neckR: 7, mouthR: 11.4, lipR: 13 };

const TZ = 27; // tube axis height
const TR = 3.2; // tube radius
const FACE = 20; // block face, along each arm
const TERM_FACE = 98; // terminal face, along each arm
const TERM_DEPTH = 20;
const TERM_HALF = 11;
const TERM_Z = [15, 39];
const VALVE_AT = 28; // along the route, from the block face
const CLAMP_AT = 56;
const CLAMP_R = 4.8;
const CLAMP_T = 2.4;
const FLANGE_T = 1.8;
const FLANGE_R = TR * 1.6;

const RACK_PLAN = { x: 46, y: 44, w: 46, d: 25, r: 2 };
const RACK_H = 12;
const RACK_HOLE = 3.3;
const CAN_R = 2.6;
const CAN_L = 10;
const SLOTS = Array.from({ length: M.RACK }, (_, index) => [RACK_PLAN.x + 6.5 + (index % 4) * 11, RACK_PLAN.y + 7 + Math.floor(index / 4) * 11]);

const ARMS = [
  [-1, 0],
  [0, 1],
  [1, 0],
  [0, -1],
];

const rim = Array.from({ length: 72 }, (_, index) => [Math.cos((index / 72) * Math.PI * 2) * PLATE_R, Math.sin((index / 72) * Math.PI * 2) * PLATE_R]);
const P = k.fitProjection([...rim.map(([x, y]) => [x, y, -PLATE_H - FOOT_H]), ...rim.map(([x, y]) => [x, y, 0]), [0, 0, 100]], W, H, { pad: 22, azimuth: AZIMUTH });
const V = G.viewOf(P);
const KS = G.scaleOf(P);
const at = (point) => k.iso(point, P);
const S = (paths, style) => k.solidSvg(paths, style);
const Ln = (d, style) => k.lineSvg(d, style);
const Dots = (points, style) => k.dotsSvg(points, style);
const path3 = (points, closed = false) => `M${points.map((point) => at(point).map((v) => v.toFixed(2)).join(" ")).join("L")}${closed ? "Z" : ""}`;
const armPoint = (d, along, z = TZ, across = 0) => [d[0] * along - d[1] * across, d[1] * along + d[0] * across, z];

// A–D left to right on screen.
const ORDER = ARMS.map((d, index) => ({ index, x: at(armPoint(d, 108))[0] })).sort((a, b) => a.x - b.x).map(({ index }) => index);
const ARM_OF_PEER = ORDER; // peer i → arm ORDER[i]

// ---- the recorder ----
const R = A.recorder(P);
const { nameFor } = R;
const record = R.solid;
function put(name, ref, svg, { bias = 0, shapes = [], route, chunk, attrs = "" } = {}) {
  R.put({ piece: "station", at: ref, bias, svg, move: [0, 0, 0], shapes, name, route, chunk, attrs });
}
function slabItem(name, plan, z, h, style = {}, { extra = "", inner = "", steps = 3, bevel = 0.5, bias = 0, owner } = {}) {
  const id = nameFor(name);
  put(id, [plan.x + plan.w / 2, plan.y + plan.d / 2, z + h / 2], S(k.slabOf(plan, z, h, P, steps, bevel), { tone: "hi", ...style, inner }) + extra, { bias, shapes: [record(A.slab(plan, z, h, { name: id, owner }, steps))] });
  return id;
}
function cylItem(name, cx, cy, r, z, h, style = {}, { extra = "", inner = "", bias = 0, steps = 28, bevel = 0 } = {}) {
  const id = nameFor(name);
  put(id, [cx, cy, z + h / 2], S(k.cylinder(cx, cy, r, z, h, P, steps, bevel), { tone: "mid", ...style, inner }) + extra, { bias, shapes: [record(A.cylinder(cx, cy, r, z, h, { name: id }))] });
}
function discItem(name, F, s0, s1, r, style = {}, { extra = "", owner, bias = 0, meta = {} } = {}) {
  const id = nameFor(name);
  put(id, G.add3(F.o, G.mul3(F.a, (s0 + s1) / 2)), S(G.disc(s0, s1, r, F, P), { tone: "hi", ...style }) + extra, { bias, shapes: [record(A.disc(F, s0, s1, r, { name: id, owner, ...meta }))] });
  return id;
}

// ---- base: plate, feet, groove, screws, ruler strip ----
const floor = [];
floor.push(`<path class="iso-halo" d="${k.haloOf(PLATE, -PLATE_H - FOOT_H, PLATE_H, P)}"/>`);
const byDepth = (points) => [...points].sort((a, b) => k.depthOf([a[0], a[1], 0], P) - k.depthOf([b[0], b[1], 0], P));
const diagonal = (r) => [0, 1, 2, 3].map((q) => [r * Math.cos(Math.PI / 4 + (q * Math.PI) / 2), r * Math.sin(Math.PI / 4 + (q * Math.PI) / 2)]);
for (const [x, y] of byDepth(diagonal(96))) {
  floor.push(S(k.cylinder(x, y, 8, -PLATE_H - FOOT_H, 1.8, P, 32), { tone: "lo" }));
  floor.push(S(k.cylinder(x, y, 6, -PLATE_H - FOOT_H + 1.8, FOOT_H - 1.8, P, 32), { tone: "mid" }));
  record(A.cylinder(x, y, 8, -PLATE_H - FOOT_H, 1.8, { name: "stand.foot.flange" }));
  record(A.cylinder(x, y, 6, -PLATE_H - FOOT_H + 1.8, FOOT_H - 1.8, { name: "stand.foot" }));
}
floor.push(S(k.slabOf(PLATE, -PLATE_H, PLATE_H, P, 40, 1.6), { tone: "mid", inner: Ln(k.sideSeam(PLATE, -PLATE_H + 3, P, 40), { tone: "faint" }) }));
record(A.slab(PLATE, -PLATE_H, PLATE_H, { name: "stand.plate" }, 40));
// a scale ring round the rim: ticks hang inward from a groove
const SCALE_R = PLATE_R - 6;
floor.push(Ln(k.ring(0, 0, SCALE_R, 0, P, 160), { tone: "lo" }));
floor.push(Ln(k.ring(0, 0, SCALE_R - 4.2, 0, P, 160), { tone: "faint" }));
const scale = k.radialTicks(0, 0, SCALE_R, 120, 5, 0, [2.2, 4.2], P);
floor.push(Ln(scale.minor, { tone: "lo" }), Ln(scale.major, { tone: "mid" }));
floor.push(Ln(k.ring(0, 0, 40, 0, P, 120), { tone: "faint" }));
const screws = diagonal(PLATE_R - 16).map(([x, y]) => [x * 0.98, y * 0.98]);
floor.push(Ln(screws.map(([x, y]) => k.ring(x, y, 2.4, 0, P, 18)).join(""), { tone: "lo" }));
floor.push(Dots(screws.map(([x, y]) => at([x, y, 0])), { size: 0.55 }));
// label plate in the right quadrant: three rule lines for printed text
const LABEL = { x: 46, y: -86, w: 28, d: 13, r: 1.2 };
floor.push(S(k.slabOf(LABEL, 0, 0.8, P, 4), { tone: "lo", crease: "none" }));
floor.push(Ln(k.planOutline(k.insetPlan(LABEL, 1.6), 0.8, P, 4), { tone: "faint" }));
floor.push(Ln([20, 14, 10].map((len, row) => k.lineOnTop([LABEL.x + 4, LABEL.y + 3.6 + row * 2.9], [LABEL.x + 4 + len, LABEL.y + 3.6 + row * 2.9], 0.8, P)).join(""), { tone: "lo", free: true }));
floor.push(Dots([at([LABEL.x + 1.8, LABEL.y + LABEL.d / 2, 0.8]), at([LABEL.x + LABEL.w - 1.8, LABEL.y + LABEL.d / 2, 0.8])], { size: 0.4 }));

// ---- the exchange block ----
slabItem("stand.plinth", PLINTH, 0, PLINTH_H, { tone: "mid" }, { steps: 4, bevel: 0.8, extra: Dots(k.corners(PLINTH, 3.2).map(([x, y]) => at([x, y, PLINTH_H])), { size: 0.5 }) });
slabItem("block.body", BODY, BODY_Z, BODY_TOP - BODY_Z, { tone: "hi" }, { steps: 3, bevel: 0, inner: Ln(k.sideSeam(BODY, 12, P, 3) + k.sideSeam(BODY, 41, P, 3), { tone: "faint" }) });
slabItem("block.cap", CAP, BODY_TOP, CAP_TOP - BODY_TOP, { tone: "mid" }, { steps: 4, bevel: 0.6, extra: Dots(k.corners(CAP, 3).map(([x, y]) => at([x, y, CAP_TOP])), { size: 0.5 }) + Ln(k.planOutline(k.insetPlan(CAP, 6), CAP_TOP, P, 4), { tone: "faint" }) });
const UP = G.frameOf([0, 0, CAP_TOP], [0, 0, 1], [1, 0, 0], [0, 1, 0]);
{
  const neckId = nameFor("block.hopper.neck");
  put(neckId, [0, 0, CAP_TOP + HOPPER.neck / 2], S(G.disc(0, HOPPER.neck, HOPPER.neckR, UP, P), { tone: "mid" }), { shapes: [record(A.disc(UP, 0, HOPPER.neck, HOPPER.neckR, { name: neckId }))] });
  const bowl = [
    [HOPPER.neck, 0],
    [HOPPER.neck, HOPPER.neckR - 1],
    [HOPPER.mouth, HOPPER.mouthR],
    [HOPPER.mouth, 0],
  ];
  const bowlId = nameFor("block.hopper.bowl");
  put(bowlId, [0, 0, CAP_TOP + 8], S(G.lathe(bowl, UP, P), { tone: "hi" }), { shapes: [record(A.lathe(UP, bowl, { name: bowlId }))] });
  const lipId = nameFor("block.hopper.lip");
  const mouth = `<path class="nb-void" d="${G.circleOf(UP, HOPPER.lip, HOPPER.lipR - 1.8, P, 64)}"/>`;
  put(lipId, [0, 0, CAP_TOP + HOPPER.mouth + 0.8], S(G.ringBand(HOPPER.mouth, HOPPER.lip, HOPPER.lipR - 1.8, HOPPER.lipR, UP, P), { tone: "hi" }) + mouth + Ln(G.arcOf(UP, HOPPER.lip, HOPPER.lipR - 1.8, P, { inward: true, least: -1 }), { tone: "lo" }) + Dots(G.dotsOf(UP, HOPPER.lip, HOPPER.lipR - 0.9, 12, P, { all: true }), { size: 0.4 }), { shapes: [record(A.ring(UP, HOPPER.mouth, HOPPER.lip, HOPPER.lipR - 1.8, HOPPER.lipR, { name: lipId }))] });
}

// ---- tubes, valves, clamps, terminals ----
const LEVER = { len: 9, half: 1.1, h: 1.2 };
const leverRing = (centre, angle) => {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const pts = [
    [-1.6, -LEVER.half],
    [LEVER.len, -LEVER.half],
    [LEVER.len, LEVER.half],
    [-1.6, LEVER.half],
  ];
  return pts.map(([u, v]) => [centre[0] + u * c - v * s, centre[1] + u * s + v * c]);
};
const COUNTER = { w: 12, h: 6.4, z: 28 };
const arms = [];
ARMS.forEach((d, arm) => {
  const id = `tube${arm}`;
  const start = armPoint(d, FACE);
  const end = armPoint(d, TERM_FACE);
  const route = [start, end];
  const total = TERM_FACE - FACE;
  const axis = [d[0], d[1], 0];
  const valveBody = TR * 2.4;
  const gaps = [
    [0, FLANGE_T],
    [VALVE_AT - valveBody, VALVE_AT + valveBody],
    [CLAMP_AT - CLAMP_T / 2, CLAMP_AT + CLAMP_T / 2],
    [total - FLANGE_T, total],
  ];
  R.route(id, route, TR, { owner: id, gaps, piece: "station", move: [0, 0, 0], rims: [FLANGE_R, FLANGE_R] });
  const pieces = tubePieces(route, TR, P, { maxLength: 12, spacing: 1.2, gaps });
  const chunks = [];
  pieces.forEach((part, index) => {
    const name = `${id}:${index}`;
    put(name, part.mid, tubeSvg(part, { tone: "hi" }), { route: id, chunk: index, shapes: [A.tube(part.points, part.radii)] });
    chunks.push({ name, from: part.from, to: part.to });
  });
  // flanges at both ends, back faces on their mounts
  for (const [along, sign] of [[FLANGE_T / 2, 1], [total - FLANGE_T / 2, -1]]) {
    const F = G.frameAlong(armPoint(d, FACE + along), axis);
    const toward = G.dot3(F.a, V) > 0 ? FLANGE_T / 2 : -FLANGE_T / 2;
    const bolts = Math.abs(G.dot3(F.a, V)) > 0.12 && (toward > 0) === (sign > 0) ? Dots(G.dotsOf(F, toward, FLANGE_R * 0.74, 6, P, { all: true }), { size: 0.4 }) : "";
    discItem(`${id}.flange`, F, -FLANGE_T / 2, FLANGE_T / 2, FLANGE_R, { tone: "hi" }, { owner: id, extra: bolts });
  }
  // valve: a bulged body on the straight, a neck, an actuator box, a lever on its lid
  const centre = armPoint(d, FACE + VALVE_AT);
  const F = G.frameAlong(centre, axis);
  const r = TR;
  const crown = r * 1.95;
  const half = r * 1.6;
  const bulge = (x) => r * 1.45 + (crown - r * 1.45) * Math.sqrt(Math.max(0, 1 - (x / half) ** 2));
  const bulgeSlope = (x) => {
    if (Math.abs(x) >= half - 1e-9) return 0;
    const t = Math.max(-0.995, Math.min(0.995, x / half));
    return (-(crown - r * 1.45) * t) / (half * Math.sqrt(1 - t * t));
  };
  const meridian = [
    [-valveBody, 0],
    [-valveBody, r * 1.45],
    ...Array.from({ length: 17 }, (_, index) => {
      const x = half * Math.sin(((index - 8) / 8) * (Math.PI / 2));
      return [x, bulge(x), index && index < 16 ? 1 : 0];
    }),
    [valveBody, r * 1.45],
    [valveBody, 0],
  ];
  const valveId = nameFor(`${id}.valve`);
  put(valveId, centre, S(G.lathe(meridian, F, P, { steps: 40, smooth: { slope: bulgeSlope, rows: 3 } }), { tone: "hi" }) + Dots([...G.dotsOf(F, -valveBody, r * 1.15, 6, P, { all: true }), ...G.dotsOf(F, valveBody, r * 1.15, 6, P, { all: true })].filter((p) => p), { size: 0.38, tone: "mid" }), { shapes: [record(A.body(F, meridian, { name: valveId, owner: id }))] });
  const NF = G.frameOf(centre, [0, 0, 1], [1, 0, 0], [0, 1, 0]);
  const s0 = crown - 0.3;
  const s1 = crown + 2.4;
  const neckId = nameFor(`${id}.valve.neck`);
  put(neckId, G.add3(centre, [0, 0, (s0 + s1) / 2]), S(G.disc(s0, s1, r * 0.55, NF, P), { tone: "mid" }), { bias: 0.1, shapes: [record(A.disc(NF, s0, s1, r * 0.55, { name: neckId, owner: id }))] });
  const box = { x: centre[0] - 4.6, y: centre[1] - 4.6, w: 9.2, d: 9.2, r: 0.8 };
  const boxZ = TZ + s1;
  const lid = boxZ + 6;
  slabItem(`${id}.valve.actuator`, box, boxZ, lid - boxZ, { tone: "mid" }, { steps: 2, bevel: 0.4, owner: id, bias: 0.2, extra: Ln(k.planOutline(k.insetPlan(box, 0.9), lid, P, 2), { tone: "faint" }) + Dots([at([box.x + 1.6, box.y + box.d - 1.6, lid]), at([box.x + box.w - 1.6, box.y + 1.6, lid])], { size: 0.4 }) });
  // lever: hub boss plus a bar; the page rebuilds the bar as it turns
  const hub = [centre[0], centre[1]];
  const openAngle = Math.atan2(d[1], d[0]);
  const lever = (angle) => S(k.extrude(leverRing(hub, angle), lid, LEVER.h, P), { tone: "hi" }) + S(k.cylinder(hub[0] + Math.cos(angle) * LEVER.len, hub[1] + Math.sin(angle) * LEVER.len, 1.5, lid + LEVER.h, 1.4, P, 16), { tone: "hi" });
  const leverId = nameFor(`${id}.lever`);
  put(leverId, [centre[0], centre[1], lid + 1], `<g data-lever="${arm}">${lever(openAngle)}</g>` + S(k.cylinder(hub[0], hub[1], 1.9, lid + LEVER.h, 0.9, P, 18), { tone: "mid" }) + Dots([at([hub[0], hub[1], lid + LEVER.h + 0.9])], { size: 0.5, tone: "hi" }), { bias: 0.4, shapes: [record(A.extruded(leverRing(hub, openAngle), lid, LEVER.h, { name: leverId, owner: id }))] });
  // pipe clamp on a post
  const clampC = armPoint(d, FACE + CLAMP_AT);
  const CF = G.frameAlong(clampC, axis);
  discItem(`${id}.clamp`, CF, -CLAMP_T / 2, CLAMP_T / 2, CLAMP_R, { tone: "mid" }, { owner: id, extra: Dots([at([clampC[0], clampC[1], TZ + CLAMP_R])], { size: 0.45 }) });
  cylItem("stand.post", clampC[0], clampC[1], 1.8, 1.6, TZ - CLAMP_R - 1.6, { tone: "mid" }, { steps: 18, inner: Ln(k.sideArc(clampC[0], clampC[1], 1.8, 12, P, 14), { tone: "faint" }) });
  cylItem("stand.post.foot", clampC[0], clampC[1], 4, 0, 1.6, { tone: "lo" }, { steps: 24, extra: Dots([at([clampC[0] - 2.8 * d[1], clampC[1] + 2.8 * d[0], 1.6]), at([clampC[0] + 2.8 * d[1], clampC[1] - 2.8 * d[0], 1.6])], { size: 0.38 }) });
  // terminal: post, box, lid, lamp, counter window on the face that looks at us
  const tc = armPoint(d, TERM_FACE + TERM_DEPTH / 2, 0);
  const wx = Math.abs(d[0]) * TERM_DEPTH + Math.abs(d[1]) * TERM_HALF * 2;
  const wy = Math.abs(d[1]) * TERM_DEPTH + Math.abs(d[0]) * TERM_HALF * 2;
  const term = { x: tc[0] - wx / 2, y: tc[1] - wy / 2, w: wx, d: wy, r: 1.4 };
  cylItem("stand.terminal.foot", tc[0], tc[1], 7.5, 0, 1.8, { tone: "lo" }, { steps: 32, extra: Dots([0, 1, 2, 3].map((q) => at([tc[0] + 5.6 * Math.cos(q * Math.PI / 2 + Math.PI / 4), tc[1] + 5.6 * Math.sin(q * Math.PI / 2 + Math.PI / 4), 1.8])), { size: 0.4 }) });
  cylItem("stand.terminal.post", tc[0], tc[1], 4.2, 1.8, TERM_Z[0] - 1.8, { tone: "mid" }, { steps: 24, inner: Ln(k.sideArc(tc[0], tc[1], 4.2, 6, P, 16), { tone: "faint" }) });
  // the counter sits on the visible side face across the arm
  const onX = d[0] !== 0;
  const faceAt = onX ? term.y + term.d : term.x + term.w;
  const mid = onX ? tc[0] : tc[1];
  const q = (u, z) => (onX ? [mid + u, faceAt + 0.02, z] : [faceAt + 0.02, mid - u, z]);
  const wz = [COUNTER.z - COUNTER.h / 2, COUNTER.z + COUNTER.h / 2];
  const win = [q(-COUNTER.w / 2, wz[0]), q(COUNTER.w / 2, wz[0]), q(COUNTER.w / 2, wz[1]), q(-COUNTER.w / 2, wz[1])];
  const bez = [q(-COUNTER.w / 2 - 1.2, wz[0] - 1.2), q(COUNTER.w / 2 + 1.2, wz[0] - 1.2), q(COUNTER.w / 2 + 1.2, wz[1] + 1.2), q(-COUNTER.w / 2 - 1.2, wz[1] + 1.2)];
  const matrix = onX ? k.sideMatrix([mid, faceAt + 0.02], COUNTER.z, P, "left") : k.sideMatrix([faceAt + 0.02, mid], COUNTER.z, P, "right");
  const digits = `<text class="nb-digits" data-counter="${arm}" transform="${matrix}" x="0" y="2.05" font-size="5.6" text-anchor="middle">${String(4).padStart(3, "0")}</text>`;
  const counter = `<path class="nb-bezel" d="${path3(bez, true)}"/><path class="nb-window" d="${path3(win, true)}"/>${digits}` + Ln(path3(bez, true), { tone: "lo" }) + Ln(path3(win, true), { tone: "mid" });
  const termTop = TERM_Z[1];
  // a delivery hatch on the end face, where that face looks at us
  const END = TERM_FACE + TERM_DEPTH;
  let hatch = "";
  const hatchShapes = [];
  if (d[0] * V[0] + d[1] * V[1] > 0) {
    const planOf = (a0, a1, u0, u1) => {
      const [p0, p1] = [armPoint(d, a0, 0, u0), armPoint(d, a1, 0, u1)];
      return { x: Math.min(p0[0], p1[0]), y: Math.min(p0[1], p1[1]), w: Math.abs(p1[0] - p0[0]), d: Math.abs(p1[1] - p0[1]), r: 0.3 };
    };
    const door = [];
    const [u0, u1, z0, z1, rr] = [-7, 6.4, 18.5, 35.5, 1.6];
    const corner = (cu, cz, a0) => Array.from({ length: 5 }, (_, i) => [cu + rr * Math.cos(a0 + (i / 4) * (Math.PI / 2)), cz + rr * Math.sin(a0 + (i / 4) * (Math.PI / 2))]);
    door.push(...corner(u1 - rr, z0 + rr, -Math.PI / 2), ...corner(u1 - rr, z1 - rr, 0), ...corner(u0 + rr, z1 - rr, Math.PI / 2), ...corner(u0 + rr, z0 + rr, Math.PI));
    hatch += Ln(path3(door.map(([u, z]) => armPoint(d, END + 0.02, z, u)), true), { tone: "lo" });
    const parts = [planOf(END, END + 0.8, -8.6, -7.2), planOf(END, END + 0.8, -8.6, -7.2), planOf(END, END + 1, 2.6, 4)];
    const spans = [[20.5, 24], [30, 33.5], [24.5, 29.5]];
    parts.forEach((plan, i) => {
      hatch += S(k.slabOf(plan, spans[i][0], spans[i][1] - spans[i][0], P, 1, 0), { tone: "mid", crease: "none" });
      hatchShapes.push(A.slab(plan, spans[i][0], spans[i][1] - spans[i][0], { name: `stand.terminal.hatch${arm}.${i}` }, 1));
    });
    hatch += Dots([armPoint(d, END + 1, 25.4, 3.3), armPoint(d, END + 1, 28.6, 3.3)].map(at), { size: 0.38, tone: "mid" });
  }
  const termId = slabItem("stand.terminal", term, TERM_Z[0], termTop - TERM_Z[0], { tone: "hi" }, { steps: 3, bevel: 0.5, extra: counter + hatch, inner: Ln(k.sideSeam(term, TERM_Z[0] + 4, P, 3), { tone: "faint" }) });
  R.items.find((item) => item.name === termId).shapes.push(...hatchShapes.map(record));
  const lidPlan = k.insetPlan(term, 1.4);
  const lampAt = armPoint(d, TERM_FACE + TERM_DEPTH - 6, 0, onX ? -5 : 5);
  slabItem("stand.terminal.lid", lidPlan, termTop, 1.6, { tone: "mid" }, { steps: 3, bevel: 0.4, extra: Dots(k.corners(lidPlan, 2).map(([x, y]) => at([x, y, termTop + 1.6])), { size: 0.4 }) });
  cylItem("stand.terminal.lamp", lampAt[0], lampAt[1], 2, termTop + 1.6, 2.2, { tone: "mid" }, { steps: 20, extra: `<path class="nb-lamp" data-lamp="${arm}" d="${k.planOutline({ x: lampAt[0] - 1.25, y: lampAt[1] - 1.25, w: 2.5, d: 2.5, r: 1.25 }, termTop + 3.8, P, 6)}"/>` });
  arms.push({ d, total, gaps, chunks, start, lever, openAngle, hub, lid });
});

// ---- custody rack, with the one engraved label ----
slabItem("stand.rack.foot", { x: RACK_PLAN.x + 2, y: RACK_PLAN.y + 2, w: RACK_PLAN.w - 4, d: RACK_PLAN.d - 4, r: 1.4 }, 0, 1.4, { tone: "lo" }, { steps: 3, bevel: 0 });
const rackTop = RACK_H;
const holes = SLOTS.map(([x, y]) => `<path class="nb-void" d="${k.planOutline({ x: x - RACK_HOLE, y: y - RACK_HOLE, w: RACK_HOLE * 2, d: RACK_HOLE * 2, r: RACK_HOLE }, rackTop, P, 10)}"/>` + Ln(k.ring(x, y, RACK_HOLE, rackTop, P, 40), { tone: "mid" })).join("");
const label = k.faceTextSvg(k.sideMatrix([RACK_PLAN.x + RACK_PLAN.w / 2, RACK_PLAN.y + RACK_PLAN.d], 6.2, P, "left"), "CUSTODY", { size: 3.4, tone: "lo", anchor: "middle" });
slabItem("stand.rack", { ...RACK_PLAN }, 1.4, RACK_H - 1.4, { tone: "mid" }, { steps: 4, bevel: 0.6, extra: holes + label + Dots(k.corners(RACK_PLAN, 2.2).map(([x, y]) => at([x, y, rackTop])), { size: 0.45 }) });
const canProfile = [
  [0, 0],
  [0, CAN_R],
  [CAN_L - 0.9, CAN_R],
  [CAN_L, CAN_R - 0.9],
  [CAN_L, 0],
];
SLOTS.forEach(([x, y], slot) => {
  const F = G.frameOf([x, y, rackTop], [0, 0, 1], [1, 0, 0], [0, 1, 0]);
  const id = nameFor(`rack.can${slot}`);
  const band = Ln(G.arcOf(F, 3.2, CAN_R, P), { tone: "faint" }) + Ln(G.arcOf(F, 4.4, CAN_R, P), { tone: "faint" });
  put(id, [x, y, rackTop + CAN_L / 2], `<g class="nb-can" data-rack="${slot}" style="opacity:0">${S(G.solidOf(canProfile, F, P), { tone: "hi", lit: true, inner: band })}</g>`, { shapes: [record(A.solid(F, canProfile, { name: id }))] });
});

// ---- settle the order, slot the live canisters into it ----
A.settle(R, P);
R.items.sort((a, b) => a.key - b.key);
const indexOf = new Map(R.items.map((item, index) => [item.name, index]));
arms.forEach((arm) => arm.chunks.forEach((chunk) => (chunk.order = indexOf.get(chunk.name))));
const slotAfter = new Map();
arms.forEach((arm, a) => arm.chunks.forEach((chunk, c) => slotAfter.set(chunk.order, `<g data-slot="${a}:${c}"></g>`)));
const hopperAt = indexOf.get("block.hopper.lip");
slotAfter.set(hopperAt, `<g class="nb-can" data-drop style="opacity:0">${S(G.solidOf(canProfile, G.frameOf([0, 0, 0], [0, 0, 1], [1, 0, 0], [0, 1, 0]), P), { tone: "hi", lit: true })}</g>`);
const body = R.items.map((item, index) => `<g class="it">${item.svg}</g>${slotAfter.get(index) ?? ""}`);
const hits = arms.map((arm, a) => {
  const c = at([arm.hub[0], arm.hub[1], arm.lid]);
  return `<ellipse class="nb-hit" data-valve="${a}" cx="${c[0].toFixed(1)}" cy="${(c[1] + 3).toFixed(1)}" rx="${(13 * KS).toFixed(1)}" ry="${(11 * KS).toFixed(1)}"/>`;
});

// canister riding a tube, built at the route start, along the arm
const canTemplates = arms.map((arm) => {
  const F = G.frameAlong(G.add3(arm.start, G.mul3([arm.d[0], arm.d[1], 0], -CAN_L / 2)), [arm.d[0], arm.d[1], 0]);
  const prof = [
    [0, 0],
    [0, CAN_R - 1.1],
    [0.9, CAN_R - 0.2],
    [CAN_L - 0.9, CAN_R - 0.2],
    [CAN_L, CAN_R - 1.1],
    [CAN_L, 0],
  ];
  return S(G.solidOf(prof, F, P), { tone: "hi", lit: true, inner: Ln(G.arcOf(F, CAN_L / 2, CAN_R - 0.2, P), { tone: "faint" }) });
});

const LABEL_TEXT =
  "A pneumatic-tube relay station on a base plate: a square exchange block with a hopper on top, four tubes leaving its faces to four receiving terminals, each tube with a ball valve whose lever shows the link open or closed, a pipe clamp on a post, and a three-digit cursor counter on its terminal; a custody rack of eight slots stands in front. A new canister fires only down open tubes whose counter shows the gap; a closed tube's canister waits in the rack until the valve opens and the counter is compared.";

const svg = k.figureSvg({ width: W, height: H, label: LABEL_TEXT, body: [...floor, ...body, ...hits] });

const CSS = `
.nb-stage{position:relative;outline:none;touch-action:pan-y}
.nb-stage:focus-visible{outline:1px solid var(--anatomy-muted);outline-offset:6px}
.nb-void{fill:var(--anatomy-shade-0);stroke:none}
.iso[data-theme="light"] .nb-void{fill:#c9c9c5}
.nb-window{fill:var(--anatomy-shade-0);stroke:none}
.iso[data-theme="light"] .nb-window{fill:#e2e2de}
.nb-bezel{fill:var(--anatomy-shade-2);stroke:none}
.nb-digits{fill:var(--anatomy-hi);font-family:var(--anatomy-mono);letter-spacing:.06em;font-weight:600}
.nb-lamp{fill:var(--anatomy-lit);stroke:var(--anatomy-mid);stroke-width:var(--anatomy-weight);transition:fill .4s var(--anatomy-ease)}
.nb-lamp[data-off]{fill:var(--anatomy-shade-0)}
.nb-can{--c0:color-mix(in srgb,var(--anatomy-lit) 52%,var(--anatomy-paper));--c1:color-mix(in srgb,var(--anatomy-lit) 60%,var(--anatomy-paper));--c2:color-mix(in srgb,var(--anatomy-lit) 67%,var(--anatomy-paper));--c3:color-mix(in srgb,var(--anatomy-lit) 74%,var(--anatomy-paper));--ct:color-mix(in srgb,var(--anatomy-lit) 80%,var(--anatomy-paper))}
.nb-can .iso-fill,.nb-can .iso-solid>.iso-top{fill:var(--ct);stroke:var(--ct)}
.nb-can .iso-solid>.iso-shade[data-shade="0"]{fill:var(--c0);stroke:var(--c0)}
.nb-can .iso-solid>.iso-shade[data-shade="1"]{fill:var(--c1);stroke:var(--c1)}
.nb-can .iso-solid>.iso-shade[data-shade="2"]{fill:var(--c2);stroke:var(--c2)}
.nb-can .iso-solid>.iso-shade[data-shade="3"]{fill:var(--c3);stroke:var(--c3)}
.nb-can .iso-fill{stroke:none}
.nb-can .iso-line[data-tone="faint"]{stroke:var(--c0)}
@media (max-width:520px){.nb-stage{overflow:hidden;margin:0 -12px}.nb-stage svg{width:106%;margin:0 -3%}}
.nb-hit{fill:transparent;stroke:none;cursor:pointer}

`;

const MODEL = readFileSync(join(HERE, "model.mjs"), "utf8").replace(/^export /gm, "");
const DATA = {
  P,
  arms: arms.map(({ d, total, gaps, chunks, openAngle, hub, lid }) => ({ d, total, gaps, chunks: chunks.map(({ from, to, order }) => ({ from, to, order })), openAngle, hub, lid })),
  peerArm: ARM_OF_PEER,
  can: canTemplates,
  canL: CAN_L,
  lever: LEVER,
  hopper: [0, 0, CAP_TOP + HOPPER.lip],
};
const LIVE = readFileSync(join(HERE, "live.js"), "utf8").replace("__DATA__", JSON.stringify(DATA));

const first = M.station();
const page = k.plateHtml({
  fig: "Fig 4",
  title: "There is no broadcast",
  hint: "Click a valve · N sends an event",
  readout: M.readout(first),
  keys: [
    { mark: "lit", label: "Canisters: one event, keyed (author, seq), and every copy of it" },
    { mark: "raised", label: "Four tubes, A to D left to right, each with a valve and a cursor counter" },
  ],
  caption:
    "The node never sends anything to everyone. When an event lands in the exchange it checks each open tube and fires a copy only where that tube's counter shows the gap. A closed tube gets nothing: the event waits in the custody rack until the valve opens, the counters are compared and only the missing canisters go down. The live case and the 2 AM / 9 AM case are the same exchange with a bigger gap.",
  body: `<style>${CSS}</style><div class="iso-stage nb-stage" tabindex="0" role="group" aria-label="Relay station. Click a valve, or press 1 to 4, to bring that peer online or offline; press N to send a new event.">${svg}</div>`,
});

const name = THEME === "light" ? "no-broadcast-light.html" : "no-broadcast.html";
writeFileSync(join(HERE, name), k.pageHtml({ title: "There is no broadcast", theme: THEME, body: page, script: kitScript() + MODEL + LIVE, width: 760 }));
console.log("wrote", name, `${R.items.length} items`, `${R.solids.length} solids`);

A.auditOrExit(R, P);
