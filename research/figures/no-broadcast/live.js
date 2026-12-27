// The page's live code. The build inlines it after the kit and model.mjs (exports stripped),
// so it calls station(), wake(), deliver() … and extrude(), solidSvg(), translateAlong().
const D = __DATA__;
const P = D.P;
const stage = document.querySelector(".nb-stage");
const svg = stage.querySelector("svg");
const readoutEl = document.querySelector("[data-readout]");
const still = matchMedia("(prefers-reduced-motion: reduce)");
const state = station();
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const ease = (x) => x * x * (3 - 2 * x);

const arms = D.arms.map((arm, index) => ({
  ...arm,
  lever: svg.querySelector(`[data-lever="${index}"]`),
  counter: svg.querySelector(`[data-counter="${index}"]`),
  lamp: svg.querySelector(`[data-lamp="${index}"]`),
  slots: arm.chunks.map((_, c) => svg.querySelector(`[data-slot="${index}:${c}"]`)),
  v: 1,
  drawnAngle: arm.openAngle,
}));
const rack = Array.from({ length: RACK }, (_, slot) => ({ el: svg.querySelector(`[data-rack="${slot}"]`), v: 0 }));
const drop = svg.querySelector("[data-drop]");
const armOf = (peer) => arms[D.peerArm[peer]];

let clock = 0;
let flights = [];
let jobs = [];
let drops = [];

const later = (delay, fn) => jobs.push({ at: clock + delay, fn });
const instant = () => still.matches;

function fire(pushes) {
  const count = {};
  for (const { peer, seq } of pushes) {
    const n = (count[peer] = (count[peer] ?? -1) + 1);
    const el = document.createElementNS("http://www.w3.org/2000/svg", "g");
    el.innerHTML = D.can[D.peerArm[peer]];
    el.setAttribute("class", "nb-can");
    el.style.opacity = "0";
    flights.push({ peer, seq, t0: clock + n * SPACING, el });
  }
}

function sendEvent() {
  drops.push({ t0: clock });
  later(instant() ? 0 : DROP, () => {
    append(state);
    fire(wake(state));
  });
}

function toggle(peer) {
  const open = !state.peers[peer].open;
  setOpen(state, peer, open);
  flights = flights.filter((flight) => {
    if (flight.peer !== peer || open) return true;
    flight.el.remove();
    return false;
  });
  if (open) later(instant() ? 0 : EXCHANGE, () => fire(wake(state)));
}

function leverSvg(arm, angle) {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const ring = [
    [-1.6, -D.lever.half],
    [D.lever.len, -D.lever.half],
    [D.lever.len, D.lever.half],
    [-1.6, D.lever.half],
  ].map(([u, v]) => [arm.hub[0] + u * c - v * s, arm.hub[1] + u * s + v * c]);
  return solidSvg(extrude(ring, arm.lid, D.lever.h, P), { tone: "hi" }) + solidSvg(cylinder(arm.hub[0] + c * D.lever.len, arm.hub[1] + s * D.lever.len, 1.5, arm.lid + D.lever.h, 1.4, P, 16), { tone: "hi" });
}

function placeFlight(flight) {
  const arm = armOf(flight.peer);
  const along = ((clock - flight.t0) / TRAVEL) * arm.total;
  if (along < 0) return;
  const half = D.canL / 2;
  let best = -1;
  let slot = null;
  arm.chunks.forEach((chunk, c) => {
    if (chunk.to > along - half && chunk.from < along + half && chunk.order > best) {
      best = chunk.order;
      slot = arm.slots[c];
    }
  });
  let alpha = 1;
  for (const [a, b] of arm.gaps) alpha *= clamp01((Math.max(a - along, along - b) - half * 0.6) / 2.5);
  if (slot && flight.el.parentNode !== slot) slot.appendChild(flight.el);
  flight.el.setAttribute("transform", translateAlong(P, [arm.d[0] * along, arm.d[1] * along, 0]));
  flight.el.style.opacity = alpha.toFixed(3);
}

let lastText = "";
function draw() {
  arms.forEach((arm, index) => {
    const angle = arm.openAngle + (1 - ease(arm.v)) * (Math.PI / 2);
    if (Math.abs(angle - arm.drawnAngle) > 1e-4) {
      arm.lever.innerHTML = leverSvg(arm, angle);
      arm.drawnAngle = angle;
    }
    const peer = D.peerArm.indexOf(index);
    const text = String(state.peers[peer].cursor).padStart(3, "0");
    if (arm.counter.textContent !== text) arm.counter.textContent = text;
    arm.lamp.toggleAttribute("data-off", !state.peers[peer].open);
  });
  rack.forEach(({ el, v }) => {
    el.style.opacity = ease(v).toFixed(3);
    el.setAttribute("transform", translateAlong(P, [0, 0, (1 - ease(v)) * 9]));
  });
  for (const flight of flights) placeFlight(flight);
  const current = drops[drops.length - 1];
  if (current) {
    const u = clamp01((clock - current.t0) / DROP);
    const z = D.hopper[2] + 24 - 30 * u * u;
    drop.setAttribute("transform", translateAlong(P, [0, 0, z]));
    drop.style.opacity = (ease(clamp01(u / 0.2)) * clamp01((z - (D.hopper[2] - 6)) / 7)).toFixed(3);
  } else drop.style.opacity = "0";
  const text = readout(state);
  if (text !== lastText) {
    readoutEl.textContent = text;
    lastText = text;
  }
}

function step(dt) {
  const calm = instant();
  clock += dt;
  jobs.sort((a, b) => a.at - b.at);
  while (jobs.length && jobs[0].at <= clock) jobs.shift().fn();
  flights = flights.filter((flight) => {
    const arm = armOf(flight.peer);
    if (calm || clock - flight.t0 >= TRAVEL) {
      deliver(state, flight.peer, flight.seq);
      flight.el.remove();
      return false;
    }
    return arm !== null;
  });
  drops = drops.filter((entry) => clock - entry.t0 < DROP);
  arms.forEach((arm, index) => {
    const target = state.peers[D.peerArm.indexOf(index)].open ? 1 : 0;
    arm.v = calm ? target : arm.v + (target - arm.v) * (1 - Math.exp(-dt / 0.16));
    if (Math.abs(arm.v - target) < 1e-3) arm.v = target;
  });
  const held = new Set(custody(state).map(slotOf));
  rack.forEach((entry, slot) => {
    const target = held.has(slot) ? 1 : 0;
    entry.v = calm ? target : entry.v + (target - entry.v) * (1 - Math.exp(-dt / 0.14));
    if (Math.abs(entry.v - target) < 1e-3) entry.v = target;
  });
}

// ---- tour ----
let touring = !still.matches;
let tourClock = 0;
let tourNext = 0;
let idleTimer = 0;
function tour(dt) {
  if (tourClock === 0) {
    state.peers.forEach((peer, index) => {
      if (!peer.open) toggle(index);
    });
  }
  tourClock += dt;
  while (tourNext < TOUR.length && TOUR[tourNext].at <= tourClock) {
    const move = TOUR[tourNext++];
    if (move.act === "event") sendEvent();
    else if ((move.act === "open") !== state.peers[move.peer].open) toggle(move.peer);
  }
  if (tourClock >= TOUR_PERIOD) {
    tourClock = 0;
    tourNext = 0;
  }
}
function interact() {
  touring = false;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    touring = !still.matches;
    tourClock = 0;
    tourNext = 0;
    run();
  }, 6000);
  run();
}

// ---- loop ----
let frame = 0;
let last = 0;
let visible = false;
const settled = () => !touring && !flights.length && !jobs.length && !drops.length && arms.every((arm) => arm.v === 0 || arm.v === 1) && rack.every((entry) => entry.v === 0 || entry.v === 1);
function tick(now) {
  const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
  last = now;
  if (touring) tour(dt);
  step(dt);
  draw();
  frame = visible && !settled() ? requestAnimationFrame(tick) : 0;
}
function run() {
  if (!frame && visible) {
    last = 0;
    frame = requestAnimationFrame(tick);
  }
}
new IntersectionObserver((entries) => {
  visible = entries[entries.length - 1].isIntersecting;
  if (visible) run();
}, { rootMargin: "120px 0px" }).observe(stage);

svg.addEventListener("click", (event) => {
  const hit = event.target.closest("[data-valve]");
  if (!hit) return;
  toggle(D.peerArm.indexOf(Number(hit.dataset.valve)));
  interact();
});
stage.addEventListener("keydown", (event) => {
  if (event.key === "n" || event.key === "N" || event.key === " " || event.key === "Enter") sendEvent();
  else if (/^[1-4]$/.test(event.key)) toggle(Number(event.key) - 1);
  else return;
  event.preventDefault();
  interact();
});
draw();
