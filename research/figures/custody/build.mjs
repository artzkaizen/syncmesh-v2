// Fig: custody as a bank of drawers. `node build.mjs` writes custody.html, `--light` custody-light.html.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as M from "./model.mjs";

const ANATOMY = process.env.ANATOMY_HOME ?? join(homedir(), ".claude/skills/anatomy");
const k = await import(join(ANATOMY, "kit/iso-kit.mjs"));
const { kitScript } = await import(join(ANATOMY, "scripts/inline-kit.mjs"));

const HERE = dirname(fileURLToPath(import.meta.url));
const theme = process.argv.includes("--light") ? "light" : "dark";

const WIDTH = 600;
const HEIGHT = 380;

// World, in units of about 1 px. x runs along the bank, y out of it toward the tray, z up.
const PLATE = { x: -116, y: -84, w: 232, d: 178, r: 8 };
const PLATE_H = 10;
const CAB = { x: -102, y: -74, w: 204, d: 74, r: 2 };
const CAB_TOP = 62;
const W = 35; // drawer width
const L = 64; // drawer length, and its full travel
const Z0 = 20; // drawer floor, and the tray deck
const Z1 = 44; // drawer top
const LANES = M.SCOPES.map((_, i) => -95.5 + 39 * i);
const DECK = { x: -100, y: 3, w: 200, d: 72, r: 2 };
const G = { W, L, Z0, Z1, LANES };
const DIVIDERS = [...LANES.map((x) => x - 3), LANES[4] + W + 1];

const P = k.fitProjection(
  [...k.boxCorners(PLATE, -PLATE_H - 4, 0), ...k.boxCorners(CAB, 0, CAB_TOP + 3)],
  WIDTH,
  HEIGHT,
  { pad: 22, azimuth: 56 },
);

const at = (point) => k.iso(point, P);
const S = (paths, style) => k.solidSvg(paths, style);
const Ln = (d, style) => k.lineSvg(d, style);
const D = (points, style) => k.dotsSvg(points, style);
const poly = (points) => k.pathOf(points.map(at), true);
const byDepth = (points) => [...points].sort((a, b) => k.depthOf([a[0], a[1], 0], P) - k.depthOf([b[0], b[1], 0], P));

/**
 * One drawer and its key, drawn with its front at `e` (0 home, L fully out).
 * Only the part in front of the bank's face is drawn. Runs in Node and in the page.
 */
function drawerArt(K, P, G, i, e, key, lit) {
  const { W, L, Z0, Z1 } = G;
  const x0 = G.LANES[i];
  const cx = x0 + W / 2;
  const at = (p) => K.iso(p, P);
  const quad = (pts) => K.pathOf(pts.map(at), true);
  const out = [];
  const back = Math.max(0, e - L);
  if (e - back > 0.05) {
    out.push(K.solidSvg(K.slabOf({ x: x0, y: back, w: W, d: e - back, r: 0.6 }, Z0, Z1 - Z0, P, 2, 0.4), { tone: "hi", crease: "lo", lit: lit === "drawer" }));
    const inner = { x0: x0 + 1.2, x1: x0 + W - 1.2, y0: Math.max(back, e - L + 1.2), y1: e - 1.2 };
    if (inner.y1 - inner.y0 > 0.3) {
      const rim = [
        [inner.x0, inner.y0, Z1],
        [inner.x1, inner.y0, Z1],
        [inner.x1, inner.y1, Z1],
        [inner.x0, inner.y1, Z1],
      ];
      out.push(`<path class="iso-shade" data-shade="0" d="${quad(rim)}"/>`);
      const cards = [];
      for (let s = e - L + 7; s < e - 3; s += 5.5) if (s > inner.y0 + 0.6) cards.push(K.segment([inner.x0, s, Z1], [inner.x1, s, Z1], P));
      out.push(K.lineSvg(cards.join(""), { tone: "lo" }));
      out.push(K.lineSvg(quad(rim), { tone: "lo" }));
    }
  }
  const face = e + 2.4;
  out.push(K.solidSvg(K.slabOf({ x: x0, y: e, w: W, d: 2.4, r: 0.5 }, Z0, Z1 - Z0, P, 2, 0.5), { tone: "hi", crease: "lo", lit: lit === "drawer" }));
  // label holder with a card: two rule lines stand for the printed scope
  out.push(K.solidSvg(K.slabOf({ x: cx - 8.5, y: face, w: 17, d: 0.5, r: 0.3 }, 36.5, 5, P, 2), { tone: "mid" }));
  const card = face + 0.5;
  out.push(
    K.lineSvg(K.segment([cx - 6, card, 39.9], [cx + 5, card, 39.9], P) + K.segment([cx - 6, card, 38.1], [cx + 1.5, card, 38.1], P), {
      tone: "lo",
      free: true,
    }),
  );
  // the lane's two catches: the detent a drawer drops into when fully out.
  // Drawn here, after the drawer body and before the key and pull that pass above them.
  for (const c of [x0 + 2, x0 + W - 8]) {
    out.push(K.solidSvg(K.slabOf({ x: c, y: 66.8, w: 6, d: 3.2, r: 0.8 }, Z0, 3.6, P, 2, 0.3), { tone: "mid" }));
    out.push(K.dotsSvg([at([c + 3, 68.4, Z0 + 3.6])], { size: 0.55, tone: "hi" }));
  }
  // escutcheon and lock
  out.push(K.solidSvg(K.slabOf({ x: cx - 2.7, y: face, w: 5.4, d: 0.5, r: 1.2 }, 21.6, 6.2, P, 3), { tone: "mid" }));
  out.push(K.lineSvg(K.sideRing([cx, face + 0.5, 24.7], 1.6, "y", P, 20), { tone: "lo" }));
  out.push(K.dotsSvg([at([cx, face + 0.5, 24.7])], { size: 0.5, tone: "lo" }));
  if (key > 0.01) {
    // the key sits turned in its lock: shank out of the keyway, bow lying flat
    const s = (1 - key) * 7;
    const y = face + 0.5 + s;
    out.push(
      `<g opacity="${Math.min(1, key * 1.4).toFixed(2)}">` +
        K.solidSvg(K.slabOf({ x: cx - 0.6, y, w: 1.2, d: 2.4, r: 0.3 }, 24.1, 1.2, P, 2), { tone: "mid", lit: lit === "key" }) +
        K.solidSvg(K.slabOf({ x: cx - 3.2, y: y + 2.4, w: 6.4, d: 5.2, r: 2.4 }, 24, 1.4, P, 4, 0.3), { tone: "mid", lit: lit === "key" }) +
        K.lineSvg(K.ring(cx, y + 5.6, 1, 25.4, P, 14), { tone: "lo" }) +
        `</g>`,
    );
  }
  // pull: two posts and a bar
  for (const px of [cx - 7, cx + 6])
    out.push(K.solidSvg(K.slabOf({ x: px, y: face, w: 1.6, d: 2.6, r: 0.4 }, 31.4, 2.2, P, 2), { tone: "mid" }));
  out.push(K.solidSvg(K.slabOf({ x: cx - 8, y: face + 2.6, w: 16.2, d: 1.5, r: 0.7 }, 31, 3, P, 3, 0.3), { tone: "mid" }));
  return out.join("");
}

function plate() {
  const out = [`<path class="iso-halo" d="${k.haloOf(PLATE, -PLATE_H - 4, PLATE_H, P)}"/>`];
  for (const [x, y] of byDepth(k.corners(PLATE, 20))) {
    out.push(S(k.cylinder(x, y, 7, -PLATE_H - 4, 1.4, P, 28), { tone: "lo" }));
    out.push(S(k.cylinder(x, y, 5.4, -PLATE_H - 2.6, 2.6, P, 28), { tone: "mid" }));
  }
  out.push(S(k.slabOf(PLATE, -PLATE_H, PLATE_H, P, 8, 1.6), { tone: "mid" }));
  out.push(Ln(k.planOutline(k.insetPlan(PLATE, 5), 0, P), { tone: "lo" }));
  const screws = k.corners(PLATE, 10);
  out.push(Ln(screws.map(([x, y]) => k.ring(x, y, 2.2, 0, P, 16)).join(""), { tone: "lo" }));
  out.push(D(screws.map(([x, y]) => at([x, y, 0])), { size: 0.5 }));
  // ruler strip along the front, one major tick per drawer pitch
  const strip = { x: -100, y: 80, w: 200, d: 6, r: 1 };
  out.push(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" }));
  const ticks = k.topTicks(-97.5, 97.5, 3.9, 10, strip.y + 0.2, 0.6, [1.8, 3.4], P);
  out.push(Ln(ticks.minor, { tone: "lo" }), Ln(ticks.major, { tone: "mid" }));
  return out.join("");
}

function cabinet() {
  const out = [`<path class="iso-halo" d="${k.haloOf(k.insetPlan(CAB, -3), 0, 2, P)}" style="filter:blur(5px)"/>`];
  out.push(S(k.slabOf({ x: -99, y: -71, w: 198, d: 68, r: 2 }, 0, 8, P, 3, 0.5), { tone: "lo" }));
  const bands = Ln(k.sideSeam(CAB, 14, P, 3) + k.sideSeam(CAB, 50, P, 3), { tone: "faint" });
  out.push(S(k.slabOf(CAB, 8, CAB_TOP - 8, P, 3, 0.8), { tone: "mid", inner: bands }));
  // openings: one per partition, each the dark mouth of one store
  for (const x0 of LANES) {
    const mouth = [
      [x0, 0, Z0],
      [x0 + W, 0, Z0],
      [x0 + W, 0, Z1],
      [x0, 0, Z1],
    ];
    out.push(`<path class="iso-shade" data-shade="0" d="${poly(mouth)}"/>`, Ln(poly(mouth), { tone: "lo" }));
  }
  // stile rivets between the openings
  out.push(D([...LANES, LANES[4] + W + 4].map((x) => at([x - 2, 0, 47])), { size: 0.45 }));
  out.push(D([...LANES, LANES[4] + W + 4].map((x) => at([x - 2, 0, 17])), { size: 0.45 }));
  // side panel on the +x face, with its four screws
  const side = (y, z) => [CAB.x + CAB.w, y, z];
  out.push(Ln(k.pathOf([side(-66, 18), side(-8, 18), side(-8, 56), side(-66, 56)].map(at), true), { tone: "faint" }));
  out.push(D([side(-62, 21.5), side(-12, 21.5), side(-62, 52.5), side(-12, 52.5)].map(at), { size: 0.45 }));
  // cornice
  const cornice = k.insetPlan(CAB, -2);
  out.push(S(k.slabOf(cornice, CAB_TOP, 3, P, 3, 0.8), { tone: "mid" }));
  out.push(Ln(k.planOutline(k.insetPlan(cornice, 5), CAB_TOP + 3, P, 3), { tone: "faint" }));
  out.push(D(k.corners(cornice, 9).map(([x, y]) => at([x, y, CAB_TOP + 3])), { size: 0.5 }));
  // vent slots on top
  const slots = [];
  for (let i = 0; i < 9; i++) slots.push(k.planOutline({ x: -86 + i * 7, y: -58, w: 3, d: 34, r: 1.5 }, CAB_TOP + 3, P, 3));
  out.push(Ln(slots.join(""), { tone: "lo" }));
  // label plate: one engraved word, three rule lines
  const label = { x: 34, y: -60, w: 52, d: 26, r: 1.5 };
  out.push(S(k.slabOf(label, CAB_TOP + 3, 0.8, P, 3), { tone: "lo", crease: "none" }));
  out.push(Ln(k.planOutline(k.insetPlan(label, 1.6), CAB_TOP + 3.8, P, 3), { tone: "faint" }));
  const top = CAB_TOP + 3.8;
  out.push(k.faceTextSvg(k.topMatrix([label.x + 6, label.y + 9], top, P, "x"), "CUSTODY", { size: 4.2, tone: "mid" }));
  out.push(
    Ln(
      [
        [14, 34],
        [17, 28],
        [20, 22],
      ]
        .map(([y, len]) => k.lineOnTop([label.x + 6, label.y + y], [label.x + 6 + len, label.y + y], top, P))
        .join(""),
      { tone: "lo", free: true },
    ),
  );
  out.push(D([at([label.x + 3.4, label.y + 3.4, top]), at([label.x + label.w - 3.4, label.y + label.d - 3.4, top])], { size: 0.45 }));
  return out.join("");
}

function cart() {
  const out = [`<path class="iso-halo" d="${k.haloOf(k.insetPlan(DECK, 2), 0, 2, P)}" style="filter:blur(4px)"/>`];
  const legs = byDepth(k.corners(DECK, 7));
  for (const [x, y] of legs) {
    out.push(S(k.cylinder(x, y, 4.2, 0, 1.6, P, 24), { tone: "lo" }));
    out.push(S(k.cylinder(x, y, 2.6, 1.6, 9.4, P, 20), { tone: "mid", inner: Ln(k.sideArc(x, y, 2.6, 6, P, 12), { tone: "faint" }) }));
  }
  out.push(S(k.slabOf(k.insetPlan(DECK, 3), 11, 5, P, 3, 0.4), { tone: "lo" }));
  out.push(S(k.slabOf(DECK, 16, Z0 - 16, P, 3, 0.8), { tone: "mid", inner: Ln(k.sideSeam(DECK, 18, P, 3), { tone: "faint" }) }));
  out.push(D(DIVIDERS.map((x) => at([x + 1, DECK.y + DECK.d, 17])), { size: 0.45 }));
  // each lane's seat: where a whole drawer rests, and nowhere in between
  out.push(Ln(LANES.map((x0) => k.planOutline({ x: x0 + 1.5, y: 5, w: W - 3, d: L - 3, r: 1 }, Z0, P, 2)).join(""), { tone: "faint" }));
  out.push(D(LANES.flatMap((x0) => [at([x0 + W / 2, 9, Z0]), at([x0 + W / 2, L - 4, Z0])]), { size: 0.45, tone: "lo" }));
  return out.join("");
}

const divider = (x) => S(k.slabOf({ x, y: 4.5, w: 2, d: 69, r: 0.6 }, Z0, 2.4, P, 2, 0.3), { tone: "mid" });

function rail() {
  const out = [];
  const plan = { x: -100, y: 0, w: 200, d: 3, r: 0.6 };
  out.push(S(k.slabOf(plan, 50, 3, P, 2, 0.3), { tone: "mid" }));
  const ticks = k.topTicks(-97.5, 97.5, 3.9, 10, 0.1, 53, [1.2, 2.2], P);
  out.push(Ln(ticks.minor, { tone: "lo" }), Ln(ticks.major, { tone: "mid" }));
  return out.join("");
}

function carriage() {
  const out = [];
  out.push(S(k.slabOf({ x: -5.5, y: 0.2, w: 11, d: 2.8, r: 0.6 }, 53, 1.4, P, 2), { tone: "mid" }));
  out.push(S(k.slabOf({ x: -5.5, y: 3, w: 11, d: 3, r: 0.8 }, 48.4, 6, P, 2, 0.4), { tone: "hi", crease: "lo" }));
  out.push(S(k.slabOf({ x: -0.8, y: 3.2, w: 1.6, d: 1.4, r: 0.3 }, 46.6, 1.8, P, 2), { tone: "hi" }));
  out.push(S(k.cylinder(0, 4.5, 1.8, 54.4, 2.2, P, 16), { tone: "mid" }));
  out.push(Ln(k.knurl(0, 4.5, 1.8, 54.4, 56.6, 14, P, 0.3), { tone: "lo" }));
  out.push(D([at([-3.6, 6, 51.2]), at([3.6, 6, 51.2])], { size: 0.4 }));
  return out.join("");
}

function handle() {
  const out = [];
  for (const y of [12, 66]) {
    out.push(S(k.slabOf({ x: 99.6, y: y - 2.5, w: 4.4, d: 5, r: 0.8 }, 15, 5, P, 2, 0.3), { tone: "mid" }));
    out.push(D([at([101.8, y, 20])], { size: 0.4 }));
    out.push(S(k.cylinder(102, y, 1.4, 20, 20, P, 14), { tone: "mid" }));
  }
  out.push(S(k.slabOf({ x: 100.4, y: 9.5, w: 3.2, d: 59, r: 1.5 }, 40, 3, P, 3, 0.3), { tone: "mid" }));
  return out.join("");
}

// Painter's order: plate, bank, tray, then lane by lane (divider, then drawer with its catches),
// then the index rail and its carriage above the drawers, then the tray handle at +x.
const INIT = { grant: 0, turn: 0 };
const lanes = [];
LANES.forEach((_, i) => {
  lanes.push(divider(DIVIDERS[i]));
  lanes.push(`<g data-drawer="${i}">${drawerArt(k, P, G, i, 0, 0, "")}</g>`);
});
lanes.push(divider(DIVIDERS[5]));

const CARRIAGE_AT = (i) => LANES[i] + W / 2;
const svg = k.figureSvg({
  width: WIDTH,
  height: HEIGHT,
  label:
    "A bank of five drawers on a plate, with a tray cart in front. Each drawer is one partition. A drawer with a key in its lock slides whole out onto the tray; a drawer named by the index pointer without a key stays shut.",
  body: [
    plate(),
    cabinet(),
    cart(),
    ...lanes,
    rail(),
    `<g data-part="carriage" transform="${k.translateAlong(P, [CARRIAGE_AT(0), 0, 0])}">${carriage()}</g>`,
    handle(),
  ],
});

const model = readFileSync(join(HERE, "model.mjs"), "utf8").replace(/^export /gm, "");

const live = `
${model}
const K = { iso, pathOf, slabOf, solidSvg, lineSvg, dotsSvg, segment, sideRing, ring };
const P = ${JSON.stringify(P)};
const G = ${JSON.stringify(G)};
const drawerArt = ${drawerArt.toString()};
const stage = document.querySelector(".iso-stage");
const svg = stage.querySelector("svg");
const readoutEl = document.querySelector("[data-readout]");
const drawers = [...svg.querySelectorAll("[data-drawer]")];
const carriage = svg.querySelector('[data-part="carriage"]');
const carriageSolids = [...carriage.querySelectorAll(".iso-solid")].slice(1, 3);
const still = matchMedia("(prefers-reduced-motion: reduce)");
const at = (i) => G.LANES[i] + G.W / 2;

let grant = ${INIT.grant}, turn = ${INIT.turn};
let state = empty();
let steps = [], index = 0, stepClock = 0;
let focus = { kind: "", drawer: -1 };
const pose = SCOPES.map(() => ({ e: 0, v: 0, key: 0 }));
let px = at(0), pv = 0, pointerTo = 0;
let frame = 0, last = 0, visible = false, touring = !still.matches, idleTimer = 0;
const drawn = SCOPES.map(() => "");

function start(nextGrant, nextTurn, redraw) {
  grant = nextGrant; turn = nextTurn;
  steps = plan(state, GRANTS[grant], orderOf(GRANTS[grant], turn), redraw);
  index = 0; stepClock = 0;
  enter();
}
function enter() {
  const step = steps[index];
  if (step.drawer >= 0) { pointerTo = step.drawer; focus = { kind: step.kind, drawer: step.drawer }; }
  say();
}
function say() {
  const step = steps[index];
  const text = readout(state, GRANTS[grant], orderOf(GRANTS[grant], turn), step && step.kind === "name" ? step : null);
  if (readoutEl.textContent !== text) readoutEl.textContent = text;
  const c = coverage(state, GRANTS[grant]);
  stage.setAttribute("aria-valuetext", text);
  stage.dataset.held = String(c.held);
  stage.dataset.step = step ? step.kind : "";
}
function advance() {
  state = apply(state, steps[index]);
  index += 1; stepClock = 0;
  if (index >= steps.length) {
    if (!touring) { index = steps.length - 1; say(); return; }
    const g = (grant + 1) % GRANTS.length;
    start(g, g === 0 ? turn + 1 : turn, false);
    return;
  }
  enter();
}
// Targets come only from the model: a drawer is home or fully out, a key is in or out.
const targetE = (i) => {
  const step = steps[index];
  if (step && step.drawer === i && step.kind === "draw" && state.keyed[i]) return G.L;
  if (step && step.drawer === i && step.kind === "release") return 0;
  return state.held[i] ? G.L : 0;
};
const targetKey = (i) => {
  const step = steps[index];
  if (step && step.drawer === i && step.kind === "key") return 1;
  if (step && step.drawer === i && step.kind === "unkey") return 0;
  return state.keyed[i] ? 1 : 0;
};
function draw() {
  pose.forEach((p, i) => {
    const lit = focus.drawer === i ? (focus.kind === "key" || focus.kind === "unkey" ? "key" : focus.kind === "name" ? "" : "drawer") : "";
    const html = drawerArt(K, P, G, i, p.e, p.key, lit);
    if (html !== drawn[i]) { drawers[i].innerHTML = html; drawn[i] = html; }
  });
  carriage.setAttribute("transform", translateAlong(P, [px, 0, 0]));
  const named = focus.kind === "name";
  for (const el of carriageSolids) named ? el.setAttribute("data-lit", "") : el.removeAttribute("data-lit");
}
function tick(now) {
  const speed = window.__driveSpeed ?? 1;
  const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
  last = now;
  const calm = still.matches;
  stepClock += dt;
  const step = steps[index];
  // a transfer step ends only once its drawer has seated, home or fully out
  const seated = !step || step.drawer < 0 || (pose[step.drawer].e === targetE(step.drawer) && pose[step.drawer].key === targetKey(step.drawer));
  if (step && stepClock >= PACE[step.kind] && seated) advance();
  pose.forEach((p, i) => {
    const want = targetE(i);
    if (calm) { p.e = want; p.v = 0; }
    else for (let s = 0; s < 4; s++) { p.v += ((want - p.e) * 30 - p.v * 10.4) * dt / 4; p.e += p.v * dt / 4; }
    p.e = Math.min(G.L, Math.max(0, p.e));
    // the detent: within its last 0.6 a drawer drops into the seat it is heading for
    if (Math.abs(want - p.e) < 0.6) { p.e = want; p.v = 0; }
    const wk = targetKey(i);
    p.key = calm ? wk : p.key + (wk - p.key) * (1 - Math.exp(-dt / 0.16));
    if (Math.abs(wk - p.key) < 0.005) p.key = wk;
  });
  const want = at(pointerTo);
  if (calm) px = want;
  else for (let s = 0; s < 4; s++) { pv += ((want - px) * 40 - pv * 12.6) * dt / 4; px += pv * dt / 4; }
  draw();
  const settled = !touring && index === steps.length - 1 && pose.every((p, i) => p.e === targetE(i) && p.key === targetKey(i));
  frame = visible && !settled ? requestAnimationFrame(tick) : 0;
}
const run = () => { if (!frame && visible) { last = 0; frame = requestAnimationFrame(tick); } };
const hold = () => { touring = false; clearTimeout(idleTimer); idleTimer = setTimeout(() => { touring = !still.matches; if (index >= steps.length - 1) advance(); run(); }, 12000); };
const nextGrant = () => { hold(); start((grant + 1) % GRANTS.length, turn, false); run(); };
const nextOrder = (by) => { hold(); start(grant, turn + by, true); run(); };
new IntersectionObserver((entries) => { visible = entries[entries.length - 1].isIntersecting; if (visible) run(); }, { rootMargin: "120px 0px" }).observe(stage);
stage.addEventListener("click", nextGrant);
stage.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); nextGrant(); }
  else if (event.key === "ArrowRight" || event.key === "ArrowDown") { event.preventDefault(); nextOrder(1); }
  else if (event.key === "ArrowLeft" || event.key === "ArrowUp") { event.preventDefault(); nextOrder(-1); }
});
start(grant, turn, false);
if (still.matches) {
  // Reduced motion: show the settled outcome of the first grant, no tour.
  touring = false;
  while (index < steps.length - 1) { state = apply(state, steps[index]); index += 1; }
  pose.forEach((p, i) => { p.e = state.held[i] ? G.L : 0; p.key = state.keyed[i] ? 1 : 0; });
  focus = { kind: "", drawer: -1 };
  say();
}
draw();
`;

const initialReadout = M.readout(M.empty(), M.GRANTS[0], M.orderOf(M.GRANTS[0], 0), null);

const body = k.plateHtml({
  fig: "Fig 2",
  title: "Partitions and custody",
  hint: "Click: next grant\nArrows: transfer order",
  readout: initialReadout,
  keys: [
    { mark: "lit", label: "The drawer or key moving now, or the pointer naming a drawer" },
    { mark: "raised", label: `Drawers: ${M.SCOPES.length} partitions, ${M.SCOPES.join(", ")}` },
    { mark: "flat", label: "The tray: the device's custody" },
  ],
  caption: `A grant is a set of keys, one per drawer. A keyed drawer slides whole onto the device's tray, one at a time in the transfer order, and only rests home or fully out: no device holds part of a partition. The pointer names a drawer the grant does not cover and nothing moves, because a scope in an input is a claim, not a capability. A drawer outside the next grant slides fully back, as leaving a partition closes and deletes one file. Coverage is drawers held over drawers granted. Scope names are illustrative.`,
  body: `<style>.iso-plate-corner[data-corner="readout"],.iso-plate-corner[data-corner="hint"]{white-space:pre;line-height:1.55}.iso-plate-corner[data-corner="readout"]{text-align:right}@media (max-width:520px){.iso-plate-corner[data-corner="hint"]{top:19px;bottom:auto;max-height:1.55em;overflow:hidden}}</style><div class="iso-stage" tabindex="0" role="button" aria-label="Custody: click or press Enter for the next grant, arrow keys change the transfer order">${svg}</div>`,
});

const file = theme === "light" ? "custody-light.html" : "custody.html";
writeFileSync(join(HERE, file), k.pageHtml({ title: "Partitions and custody", theme, body, script: kitScript() + live }));
console.log("wrote", file);
