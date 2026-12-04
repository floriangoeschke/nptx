// Weathering — the page. Ties the hub (via a backend), the show's memory,
// the 12-hour runs and the drawing together.

import { parseLine, formatPose, CHANNELS, CORE_CHANNELS, CHANNEL_INFO, MOTORS, toPulls, CLOSED, lineBoard } from "./protocol.js";
import { runPipeline, labelHours, dueRun, nextRun, soundContext, dataState, ALGORITHMS, ALGORITHM_IDS, FEATURES } from "./pipeline.js";
import { SimSensor, TEST_SHOW } from "./simsensor.js";
import { trainTaught, MIN_EXAMPLES, N_FEATURES } from "./mlp.js";
import { drawTwin } from "./twin.js";
import { LocalBackend, SerialBackend, DemoBackend } from "./backends.js";
import { exportFiles } from "./store.js";
import * as boards from "./boards.js";

const $ = (id) => document.getElementById(id);
const KIND_RGB = [[77, 147, 166], [191, 170, 110], [176, 74, 104]];
const NEUTRAL = [120, 134, 146];
// the cards: the four readings, then the taught mapping
const CARDS = { ...ALGORITHMS, taught: { label: "MLP", about: "Your own mapping, learned from shapes you teach on the twin (Teach…)." },
  test: { label: "Test", about: "Move the four strings by hand, on the twin and (if you tick Move sculpture) on the sculpture." } };
const CARD_IDS = Object.keys(CARDS);

const S = {
  backend: null, local: false,
  meta: {}, readings: [], seen: new Set(), runs: [],
  body: null, sentPose: null, seq: 1, connected: false,
  nodes: {},                    // role → {seen (ms), fw}
  labels: new Map(), labelsRun: -1,
  view: null,                   // history: index into runs, or null = now
  running: false,
  taught: null,                 // {net, err} trained on meta.examples, or null
  teaching: false, pair: -1, tried: false,   // teaching: the selected pair (index into meta.examples)
  testing: false, testPose: new Array(MOTORS).fill(0),
  sim: null, simPrev: null,     // pretend sensor (SimSensor) and the show it replaced
  bodyHomed: true, bodyFound: 15,
  lastLive: 0,                  // when the last live pose was sent (real ms)
};
window.weathering = S;          // for debugging in the console

// ================================================================ start
async function boot() {
  wireUi();
  if (await LocalBackend.available()) {
    S.local = true;
    $("quitBtn").hidden = false;
    await use(new LocalBackend());
  } else {
    await use(new DemoBackend(Number($("speed").value)));
  }
  requestAnimationFrame(frame);
  setInterval(() => { maybeRun(); renderStatus(); renderOverlay(); }, 5000);
}

async function use(backend) {
  if (S.backend) { try { await S.backend.stop(); } catch (_) {} }
  S.backend = backend;
  const show = await backend.loadShow();
  S.meta = show.meta;
  S.readings = show.readings;
  S.seen = new Set(show.readings.map(key));
  // runs from the six-servo version (before the NPTX sculpture) don't fit
  S.runs = show.runs.filter((r) => Array.isArray(r.sent) && r.sent.length === MOTORS);
  if (S.runs.length < show.runs.length) setTimeout(() => toast("Runs from the six-servo version are left out"), 800);
  S.labelsRun = -1;
  S.view = null;
  S.nodes = {};
  S.body = null;
  S.sentPose = S.runs.at(-1)?.sent || CLOSED();   // a new show: closed from the start
  recomputeTaught();
  closeTeach(false);
  closeTest(false);
  S.seq = (S.runs.length + 1) * 10;
  for (const line of show.recent || []) handleLine(line, true);
  renderSimUi();
  await backend.start(onEvent);
  if (backend.kind === "local") {             // the sound engine may have said "ready" before this page opened
    try { S.sound = (await backend.state()).sound; } catch (_) {}
  }
  renderAll();
  maybeRun();
}

const key = (r) => `${r.unix}:${r.seq}`;

// ================================================================ events
function onEvent(ev) {
  if (ev.type === "status") {
    const was = S.connected;
    S.connected = !!ev.connected;
    if (ev.lost) toast("The hub was unplugged");
    // (re)connected: make sure the sculpture holds the current shape
    if (S.connected && !was && S.sentPose) setTimeout(() => sendPose(S.sentPose), 1200);
    if (S.connected && !was && S.backend?.kind !== "demo") setTimeout(() => S.backend.send("NODES"), 600);   // which boards the hub hears now
    renderStatus();
  } else if (ev.type === "line") {
    term.add(lineBoard(ev.line, "in"), "in", ev.line, ev.ignored ? "ign" : ev.sim ? "sim" : "");
    if (!ev.ignored) handleLine(ev.line);
  } else if (ev.type === "sent") term.add(lineBoard(ev.line, "out"), "out", ev.line);
  else if (ev.type === "show" && !S.switching) use(new LocalBackend());
}

function handleLine(line, replay = false) {
  const ev = parseLine(line);
  if (!ev) return;
  switch (ev.type) {
    case "reading": if (!replay) addReading(ev.reading); break;
    case "body": heard("body"); S.body = ev.pose; S.bodyHomed = ev.homed; S.bodyFound = ev.found; renderBody(ev.moving); renderStatus(); break;
    case "node": heard(ev.role, ev.fw); renderStatus(); break;
    case "lost": if (S.nodes[ev.role]) S.nodes[ev.role].alive = false; renderStatus(); break;
    case "boot": heard("hub", ev.fw); renderStatus(); break;
    case "log": if (ev.text.startsWith("(sound) ")) { S.sound = ev.text.slice(8).trim(); renderStatus(); } break;
    // a newer pose NAKs the one still in flight: only the current one matters
    case "nak": if (!replay && ev.seq === S.seq) toast("The sculpture didn't answer (power? range?)"); break;
    case "err": if (!replay) console.warn("hub:", ev.reason); break;
    default: break;
  }
}

function addReading(r) {
  const k = key(r);
  if (S.seen.has(k)) return;
  S.seen.add(k);
  if (S.readings.length && r.unix < S.readings.at(-1).unix) {
    S.readings.push(r);
    S.readings.sort((a, b) => a.unix - b.unix);      // a backlog reading arriving late
  } else S.readings.push(r);
  if (!S.sim) heard("sensor");
  S.backend.addReading(r).catch(() => toast("Couldn't save a reading"));
  renderRoom();
  renderOverlay();
  maybeRun();
  maybeLive();
}

// A board is heard from its NODE line (or a reading / position) until the hub
// says LOST: the hub hears every board's hello every 3 s and only speaks up
// when that changes, so silence means "still there".
function heard(role, fw) {
  S.nodes[role] = { ...(S.nodes[role] || {}), alive: true, seen: Date.now(), ...(fw ? { fw } : {}) };
}

// ================================================================ runs
function now() {
  if (S.backend?.kind === "demo") return S.backend.now;
  if (S.sim) return Math.max(S.sim.now, S.readings.at(-1)?.unix || 0);
  return Math.max(Date.now() / 1000, S.readings.at(-1)?.unix || 0);
}

function maybeRun() {
  if (S.running || !S.readings.length) return;
  const last = S.runs.at(-1)?.unix ?? S.readings[0].unix;
  const due = dueRun(last, now(), S.meta.run_times);
  if (due !== null) doRun(due, false);
}

async function doRun(at, manual) {
  S.running = true;
  try {
    const prev = S.runs.at(-1) || null;
    const run = runPipeline(S.readings, at, prev, { showDays: S.meta.show_days, driving: S.meta.driving });
    run.run = (prev?.run || 0) + 1;
    if (manual) run.manual = true;
    if (S.taught) {
      run.poses.taught = S.taught.predict(dataState(run)).map((x) => +x.toFixed(3));
      if (S.meta.driving === "taught") {
        run.driving = "taught";
        run.sent = toPulls(run.poses.taught, run.openness);
      }
    }
    run.context = soundContext(run, labelHours(S.readings, run));
    S.runs.push(run);
    await S.backend.addRun(run);
    if (!handsOn()) { sendPose(run.sent); S.pastOnBody = false; }   // testing or teaching by hand: the run waits
    if (S.view === null) renderAll();
    else renderHistory();
  } finally {
    S.running = false;
  }
}

// Live (optional): between runs the sculpture also follows each new reading,
// read with everything so far, gliding quickly. Not stored as runs.
const LIVE_EVERY_MS = 20000, LIVE_GLIDE_S = 20;
function maybeLive() {
  if (S.meta.moves !== "live" || S.running || S.view !== null || S.teaching || S.testing) return;
  if (Date.now() - S.lastLive < LIVE_EVERY_MS) return;
  const prev = S.runs.at(-1);
  if (!prev) return;
  S.lastLive = Date.now();
  const run = runPipeline(S.readings, now(), prev, { showDays: S.meta.show_days, driving: S.meta.driving });
  let pulls = run.sent;
  if (S.meta.driving === "taught" && S.taught) pulls = toPulls(S.taught.predict(dataState(run)), run.openness);
  sendPose(pulls, LIVE_GLIDE_S);
}

// pulls: 4 values, 1 = closed
function sendPose(pulls, glideS = S.meta.glide_s ?? 60) {
  S.sentPose = pulls.slice();
  S.seq += 1;
  S.backend.send(formatPose(S.seq, pulls, glideS));
  renderBody();
}

// ============================================================== drawing
const stage = $("stage");
const ctx = stage.getContext("2d");
let ringCache = null, ringKey = "";
const shown = CLOSED();                    // the main twin's pulls, eased
let spin = 0, lastT = 0;

function frame(t) {
  requestAnimationFrame(frame);            // first, so one bad frame can't stop the loop
  const dt = lastT ? Math.min(100, t - lastT) : 16;
  lastT = t;
  spin += dt * 0.00012;
  const W = stage.clientWidth, H = stage.clientHeight, dpr = devicePixelRatio || 1;
  if (!W || !H) return;                    // hidden view or not laid out yet
  if (stage.width !== W * dpr || stage.height !== H * dpr) {
    stage.width = W * dpr; stage.height = H * dpr; ringKey = "";
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  drawRings(W, H);
  const target = mainPose();
  const k = 1 - Math.pow(0.94, dt / 16.7);
  for (let i = 0; i < MOTORS; i++) shown[i] += (target[i] - shown[i]) * k;
  const C = Math.min(W, H) / 2;
  drawTwin(ctx, W / 2, H / 2, C * 0.3, shown, { color: currentColor(), spin, tilt: 0.44 + Math.sin(t * 0.00006) * 0.08 });
}

// the pulls the main twin shows
function mainPose() {
  if (S.testing) return toPulls(S.testPose, 1);
  if (S.teaching) return toPulls(selPair()?.output || CLOSED().map(() => 0), 1);
  if (S.view !== null) return lensPose(S.runs[S.view]) || CLOSED();
  return S.body || S.sentPose || CLOSED();
}

// a run's shape through the lens chosen now (history is read through any lens,
// not the one that was driving then)
function lensPose(run) {
  if (!run) return null;
  const p = run.poses?.[S.meta.driving];
  return p ? toPulls(p, run.openness) : run.sent;
}

function currentColor() {
  const run = S.view !== null ? S.runs[S.view] : S.runs.at(-1);
  const at = S.view !== null ? run?.unix : S.readings.at(-1)?.unix;
  if (!run || !at) return NEUTRAL;
  const labels = labelsFor(run);
  const h = Math.floor(at / 3600) * 3600;
  for (let back = 0; back < 6; back++) {
    const kind = labels.get(h - back * 3600);
    if (kind !== undefined) return KIND_RGB[kind];
  }
  return NEUTRAL;
}

function labelsFor(run) {
  if (S.labelsRun !== run.run) {
    S.labels = labelHours(S.readings, run);
    S.labelsRun = run.run;
  }
  return S.labels;
}

// One ring per day, one arc per hour; colour = the kind of hour, as the
// latest run reads it (so each run re-colours the whole past). Hours after
// the latest run are grey until the next run reads them.
function drawRings(W, H) {
  const run = S.view !== null ? S.runs[S.view] : S.runs.at(-1);
  const keyNow = `${W}x${H}:${S.readings.length}:${run?.run ?? 0}:${S.view}`;
  if (keyNow !== ringKey) {
    ringKey = keyNow;
    ringCache = ringCache || document.createElement("canvas");
    const dpr = devicePixelRatio || 1;
    ringCache.width = W * dpr; ringCache.height = H * dpr;
    const g = ringCache.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintRings(g, W, H, run);
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(ringCache, 0, 0);
  ctx.restore();
}

function paintRings(g, W, H, run) {
  if (!S.readings.length) return;
  const cx = W / 2, cy = H / 2, C = Math.min(W, H) / 2;
  const r0 = C * 0.58, rMax = C * 0.97;
  const tz = -new Date().getTimezoneOffset() * 60;
  const dayOf = (u) => Math.floor((u + tz) / 86400);
  const first = dayOf(S.readings[0].unix);
  const days = dayOf(S.readings.at(-1).unix) - first + 1;
  const rw = Math.max(1.5, Math.min(10, (rMax - r0) / Math.max(7, days)));
  const labels = run ? labelsFor(run) : new Map();
  const upTo = run?.unix ?? -Infinity;
  const hours = new Set(S.readings.map((r) => Math.floor(r.unix / 3600) * 3600));
  g.lineCap = "butt";
  for (const h of hours) {
    const day = dayOf(h) - first;
    const hourOfDay = Math.floor(((h + tz) % 86400) / 3600);
    const a0 = (hourOfDay / 24) * 2 * Math.PI - Math.PI / 2;
    const r = r0 + day * rw;
    const kind = h <= upTo ? labels.get(h) : undefined;
    const col = kind === undefined ? [70, 80, 90] : KIND_RGB[kind];
    g.beginPath();
    g.arc(cx, cy, r, a0, a0 + (2 * Math.PI / 24) * 0.9);
    g.strokeStyle = `rgba(${col[0]},${col[1]},${col[2]},${kind === undefined ? 0.35 : 0.7})`;
    g.lineWidth = rw * 0.72;
    g.stroke();
  }
  // where now is
  const last = S.readings.at(-1).unix;
  const day = dayOf(last) - first;
  const a = ((((last + tz) % 86400) / 86400) * 2 * Math.PI) - Math.PI / 2;
  g.beginPath();
  g.arc(cx + Math.cos(a) * (r0 + day * rw), cy + Math.sin(a) * (r0 + day * rw), 3, 0, 2 * Math.PI);
  g.fillStyle = "#e8eef2";
  g.fill();
}

// ============================================================ rendering
function renderAll() {
  renderStatus(); renderOverlay(); renderRoom(); renderAlgos(); renderHistory(); renderBody();
}

function renderStatus() {
  const b = S.backend;
  const demo = b?.kind === "demo";
  const hubOk = !demo && S.connected;
  const fresh = (role) => !!S.nodes[role]?.alive;
  // ● hub ● sensor/demo ● sculpture: each one is clicked to connect / choose
  const pill = (part, cls, label, title) => `<button class="pill" data-part="${part}" title="${title}"><span class="dot ${cls}"></span>${label}</button>`;
  const hub = pill("hub", hubOk ? "ok" : b?.kind === "local" ? "warn" : "", "hub",
    hubOk ? `hub connected${b.kind === "serial" ? " (USB, this browser)" : ""} · click for options` : "no hub connected · click to connect");
  const speed = (S.sim || b)?.speed;
  const sensor = demo || S.sim
    ? pill("sensor", "ok", `demo ×${speed}`, `demo: readings from a pretend room${S.sim ? "; the sensor box's readings are ignored" : ""} · click to choose`)
    : pill("sensor", hubOk && fresh("sensor") ? "ok" : "", "sensor", "sensor box · click to choose sensor or demo");
  let body;
  if (!hubOk) body = pill("body", "", "sculpture", "reached through the hub: connect the hub first");
  else {
    const ok = fresh("body");
    const lame = ok && (!S.bodyHomed || S.bodyFound !== 15);
    body = pill("body", lame ? "warn" : ok ? "ok" : "", "sculpture", `${lame ? (!S.bodyHomed ? "needs calibrating" : "a motor is silent") : ok ? "sculpture heard" : "sculpture not heard"} · click for options`);
  }
  $("status").innerHTML = `${hub}${sensor}${body}`;
  for (const el of $("status").querySelectorAll(".pill")) el.onclick = (e) => { e.stopPropagation(); MENUS[el.dataset.part](el); };
  if (b?.kind === "local" && S.sound) $("soundState").textContent = { ready: "sound on", starting: "sound starting…", missing: "no SuperCollider: silent", off: "sound off", stopped: "sound stopped",
    rates: "no sound: sound card in and out at different sample rates (Audio MIDI Setup)", failed: "no sound: the sound card didn't start (see sound.log)" }[S.sound] || "";
}

const fmtDate = (u) => new Date(u * 1000).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const fmtShort = (u) => new Date(u * 1000).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function renderOverlay() {
  const run = S.view !== null ? S.runs[S.view] : S.runs.at(-1);
  const t = S.view !== null ? run?.unix : (S.readings.length ? now() : null);
  $("clock").textContent = t ? fmtDate(t) : "—";
  if (S.readings.length) {
    const days = Math.floor((now() - S.readings[0].unix) / 86400) + 1;
    const n = S.runs.length;
    $("lived").textContent = `day ${days} · ${S.readings.length.toLocaleString()} readings · ${n} run${n === 1 ? "" : "s"}`;
  } else $("lived").textContent = "waiting for the first reading";
  const open = run?.openness ?? 0;
  $("openVal").textContent = open.toFixed(2);
  $("openBar").style.width = `${(open * 100).toFixed(1)}%`;
  if (S.readings.length && S.view === null) {
    const next = nextRun(now(), S.meta.run_times);
    const hrs = (next - now()) / 3600;
    $("nextRun").textContent = `next run ${new Date(next * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} · in ${hrs >= 1 ? hrs.toFixed(1) + " h" : Math.max(0, Math.round(hrs * 60)) + " min"}`;
  } else $("nextRun").textContent = run?.note || "";
}

function renderRoom() {
  const last = S.readings.at(-1);
  const since = (last?.unix || 0) - 86400;
  const day = S.readings.filter((r) => r.unix >= since);
  // the show's channels: the SCD30's three, plus any that boards send
  const chans = CHANNELS.filter((c) => CORE_CHANNELS.includes(c) || day.some((r) => r[c] !== null && r[c] !== undefined));
  $("room").innerHTML = chans.map((c) => {
    const info = CHANNEL_INFO[c];
    const v = last?.[c];
    const val = v === null || v === undefined ? `<span class="dim">no sensor</span>` : `${Number(v).toFixed(info.digits)} <span class="dim">${info.unit}</span>`;
    const sim = last?.sim?.includes(c) ? `<span class="sim" title="simulated: no sensor on the board">sim</span>` : "";
    return `<div class="room-row"><span>${info.label}${sim}</span><canvas data-c="${c}"></canvas><span class="val">${val}</span></div>`;
  }).join("");
  for (const cv of $("room").querySelectorAll("canvas")) spark(cv, day.map((r) => r[cv.dataset.c]));
}

function spark(cv, vals) {
  const w = cv.clientWidth, h = cv.clientHeight, dpr = devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext("2d");
  g.scale(dpr, dpr);
  const v = vals.filter((x) => x !== null && x !== undefined);
  if (v.length < 2) return;
  const lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1;
  g.beginPath();
  vals.forEach((x, i) => {
    if (x === null || x === undefined) return;
    const px = (i / (vals.length - 1)) * w, py = h - 2 - ((x - lo) / span) * (h - 4);
    i ? g.lineTo(px, py) : g.moveTo(px, py);
  });
  g.strokeStyle = "#5d6a74"; g.lineWidth = 1; g.stroke();
}

function renderAlgos() {
  const run = S.view !== null ? S.runs[S.view] : S.runs.at(-1);
  const box = $("algos");
  if (!box.children.length) {
    box.innerHTML = CARD_IDS.map((id) => `<button class="algo" data-id="${id}" title="${CARDS[id].about}"><canvas></canvas><span>${CARDS[id].label}</span></button>`).join("");
    for (const el of box.children) el.onclick = () => (el.dataset.id === "test" ? (S.testing ? closeTest(true) : openTest()) : setDriving(el.dataset.id));
  }
  for (const el of box.children) {
    const id = el.dataset.id;
    el.classList.toggle("on", id === "test" ? S.testing : id === (S.view !== null ? S.meta.driving : run?.driving || S.meta.driving));
    el.classList.toggle("off", id === "taught" && !S.taught);
    const cv = el.querySelector("canvas");
    const w = cv.clientWidth, dpr = devicePixelRatio || 1;
    cv.width = w * dpr; cv.height = w * dpr;
    const g = cv.getContext("2d");
    g.scale(dpr, dpr);
    const shape = id === "test" ? S.testPose : run?.poses?.[id];
    drawTwin(g, w / 2, w / 2, w * 0.32, shape ? toPulls(shape, 1) : CLOSED(), { color: [150, 175, 190], glow: false, faint: !run && id !== "test", strings: false });
  }
}

async function setDriving(id) {
  if (id === "taught" && !S.taught) { openTeach(); return toast(`Make at least ${MIN_EXAMPLES} pairs and Learn first`); }
  S.meta.driving = id;
  await S.backend.saveSettings({ driving: id });
  const run = S.runs.at(-1);
  if (run) {
    run.driving = id;
    if (run.poses[id]) { run.sent = toPulls(run.poses[id], run.openness); if (!S.pastOnBody) sendPose(run.sent); }
  }
  if (S.view !== null) { renderHistory(); return toast(`History through ${CARDS[id].label} (it also moves the sculpture now)`); }
  renderAlgos();
  toast(`${CARDS[id].label} moves the sculpture now`);
}

function renderHistory() {
  const n = S.runs.length;
  const hist = $("hist");
  hist.max = String(n);
  hist.value = String(S.view === null ? n : S.view);
  hist.disabled = n === 0;
  if (S.view === null) {
    $("histLabel").textContent = n ? `now · ${n} run${n === 1 ? "" : "s"}` : "now · no runs yet";
  } else {
    const r = S.runs[S.view];
    $("histLabel").textContent = `run ${r.run} · ${fmtShort(r.unix)} · open ${r.openness.toFixed(2)}`;
  }
  $("histToBody").hidden = S.view === null;
  $("histNow").hidden = S.view === null;
  renderOverlay();
  renderAlgos();
  ringKey = "";
}

function renderBody(moving) {
  const p = S.body || S.sentPose;
  $("touchBtn").hidden = S.backend?.kind !== "local";
  $("bodyState").textContent = !S.bodyHomed
    ? "needs calibrating: Boards → Sculpture → Set slack"
    : p ? `pulls ${moving ? "→ " : ""}${p.map((a) => a.toFixed(2)).join(" · ")}` : "closed";
}

// ================================================================== ui
function wireUi() {
  for (const b of document.querySelectorAll("nav button")) b.onclick = () => showView(b.dataset.view);
  addEventListener("click", (e) => { if (!$("pop").hidden && !e.target.closest("#pop")) closePop(); });
  addEventListener("keydown", (e) => { if (e.key === "Escape") closePop(); });
  $("settingsBtn").onclick = openSettings;
  $("settingsClose").onclick = () => $("settingsDlg").close();
  $("saveSettings").onclick = saveSettings;
  $("exportBtn").onclick = () => exportFiles(S.meta.name || S.backend.kind, S.readings, S.runs);
  $("resetDemo").onclick = async () => { await S.backend.reset(); $("settingsDlg").close(); await use(new DemoBackend(Number($("speed").value))); toast("Demo restarted: the sculpture is closed again"); };
  $("newShow").onclick = async () => {
    const name = prompt("Name of the new show (e.g. the place and year). It starts closed; the current show stays on this computer.");
    if (!name || !name.trim()) return;
    await S.backend.openShow(name.trim());
    $("settingsDlg").close();
    await use(new LocalBackend());
    toast(`New show: ${S.meta.name}`);
  };
  $("quitBtn").onclick = async () => { await S.backend.quit(); document.body.innerHTML = '<p style="padding:40px">Weathering stopped. You can close this tab.</p>'; };
  $("speed").onchange = () => { (S.sim || S.backend).setSpeed?.(Number($("speed").value)); renderStatus(); renderSimUi(); };
  $("skipDay").onclick = () => (S.sim || S.backend).skip?.(86400);
  $("touchBtn").onclick = async () => {
    const r = await S.backend.touch?.();
    toast(r?.ok ? "Knock" : "No sound engine running");
  };
  $("runNow").onclick = () => { if (!S.readings.length) return toast("No readings yet"); if (S.view !== null) return toast("Back to now first"); doRun(now(), true); };
  $("hist").oninput = () => {
    const v = Number($("hist").value);
    S.view = v >= S.runs.length ? null : v;
    renderHistory();

  };
  $("histNow").onclick = () => {
    S.view = null;
    S.pastOnBody = false;
    const run = S.runs.at(-1);
    if (run) sendPose(run.sent);
    renderHistory();
  };
  $("histToBody").onclick = () => { const r = S.runs[S.view]; if (r) { S.pastOnBody = true; sendPose(lensPose(r)); toast(`The sculpture takes run ${r.run}'s shape through ${CARDS[S.meta.driving].label}`); } };
  $("algoHelp").onclick = () => {
    $("helpBody").innerHTML = ALGORITHM_IDS.map((id) => `<p><b>${ALGORITHMS[id].label}</b>${id === "som" ? " <span class=\"dim\">(default)</span>" : ""}<br><span class="dim">${ALGORITHMS[id].about}</span></p>`).join("");
    $("helpDlg").showModal();
  };
  $("helpClose").onclick = () => $("helpDlg").close();
  $("teachBtn").onclick = () => (S.teaching ? closeTeach(true) : openTeach());
  $("teachDone").onclick = () => closeTeach(true);
  $("teachMove").onchange = () => teachMoved();
  $("teachLearn").onclick = learn;
  $("teachAsk").onclick = () => {
    const pr = selPair();
    if (!S.taught) return toast(`Make at least ${MIN_EXAMPLES} pairs and Learn first`);
    if (!pr) return;
    pr.output = S.taught.predict(pr.input).map((x) => +x.toFixed(3));
    pairsChanged(); renderTeach(); teachMoved();
  };
  $("pairRandom").onclick = () => addPairs(Array.from({ length: 6 }, () => ({
    random: true, input: Array.from({ length: N_FEATURES }, () => +Math.random().toFixed(3)), output: Array.from({ length: MOTORS }, () => +Math.random().toFixed(3)) })));
  $("pairMoment").onclick = () => {
    const r = teachRun();
    if (!r) return toast("No run yet: the moments come with the runs");
    const out = (r.poses.taught || r.poses[r.driving] || r.poses.som || new Array(MOTORS).fill(0.5)).map((x) => +(+x).toFixed(3));
    addPairs([{ run: r.run, unix: r.unix, input: dataState(r), output: out }]);
  };
  $("pairAdd").onclick = () => {
    const pr = selPair();
    addPairs([pr ? { input: pr.input.slice(), output: pr.output.slice() } : { input: new Array(N_FEATURES).fill(0.5), output: new Array(MOTORS).fill(0.5) }]);
  };
  $("testMove").onchange = () => { if ($("testMove").checked) follow(toPulls(S.testPose, 1)); };
  $("testClosed").onclick = () => { S.testPose.fill(0); renderTest(); testMoved(); };
  $("testOpen").onclick = () => { S.testPose.fill(1); renderTest(); testMoved(); };
  $("testDone").onclick = () => closeTest(true);
  wireTerm();
  addEventListener("resize", () => { renderRoom(); renderAlgos(); });
  wireBoards();
}

function showView(v) {
  for (const b of document.querySelectorAll("nav button")) b.classList.toggle("on", b.dataset.view === v);
  for (const id of ["live", "setup", "boards"]) $(`view-${id}`).hidden = id !== v;
  if (v === "live") { ringKey = ""; renderRoom(); renderAlgos(); }
  if (v === "boards") renderBoardsIntro();
}

// ================================================================ menus
// Each dot in the top bar opens a small menu under it.
function openPop(anchor, items) {
  const pop = $("pop");
  pop.innerHTML = "";
  for (const it of items) {
    if (it.info) { pop.append(Object.assign(document.createElement("p"), { className: "dim", innerHTML: it.info })); continue; }
    const btn = document.createElement("button");
    btn.innerHTML = `${it.on ? "✓ " : ""}${it.label}${it.small ? `<small>${it.small}</small>` : ""}`;
    btn.disabled = !!it.disabled;
    btn.onclick = async (e) => {
      e.stopPropagation();
      closePop();
      try { await it.fn(); } catch (err) { if (err?.name !== "NotFoundError") toast(err.message || String(err)); }
    };
    pop.append(btn);
  }
  const r = anchor.getBoundingClientRect();
  pop.hidden = false;
  pop.style.top = `${r.bottom + 6}px`;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, r.left))}px`;
}
function closePop() { $("pop").hidden = true; }

const MENUS = {
  async hub(anchor) {
    const items = [];
    if (S.local) {
      const st = await S.backend.state();
      const esp = st.ports.filter((p) => p.esp);
      // no hub yet and exactly one ESP32 plugged in: connect straight away
      if (!st.link.port && esp.length === 1) return connectLocal(esp[0].device);
      for (const p of st.ports) {
        const on = st.link.connected && st.link.port === p.device;
        items.push({ on, label: `${p.esp ? "ESP32 · " : ""}${p.device}`, small: on ? "the hub is here" : p.label, fn: () => connectLocal(p.device) });
      }
      if (!st.ports.length) items.push({ info: "No USB ports: plug the hub in and click again." });
      if (st.link.port) items.push({ label: "Disconnect", small: "frees its USB port (to set the hub up in Boards)", fn: () => S.backend.disconnect() });
    } else if (SerialBackend.supported()) {
      if (!(S.backend.kind === "serial" && S.connected)) return connectSerial();
      items.push({ label: "Disconnect", small: "back to the demo, with only the twin moving", fn: disconnectSerial });
    } else items.push({ info: "Connecting a hub needs Chrome or Edge on a computer." });
    openPop(anchor, items);
  },
  sensor(anchor) {
    const demo = S.backend.kind === "demo" || !!S.sim;
    const hubOn = S.backend.kind !== "demo" && S.connected;
    openPop(anchor, [
      { on: !demo, label: "Sensor box", small: hubOn ? "the room's readings, through the hub" : "through the hub: connect the hub first",
        disabled: !hubOn && !S.local, fn: () => (S.sim ? stopSim(true) : null) },
      { on: demo, label: "Demo", small: hubOn ? "readings from a pretend room; the real hub and sculpture follow (in the show test)" : "readings from a pretend room; only the twin moves",
        fn: () => (demo ? null : startSim()) },
      { info: "Speed and +1 day: bottom left." },
    ]);
  },
  body(anchor) {
    const hubOn = S.backend.kind !== "demo" && S.connected;
    const p = S.body || S.sentPose;
    const motors = [0, 1, 2, 3].filter((k) => S.bodyFound & (1 << k)).map((k) => k + 1).join(", ") || "none";
    openPop(anchor, [
      { info: hubOn
        ? `Reached by radio through the hub.<br>${S.bodyHomed ? "calibrated" : "<b>needs calibrating</b> (Set slack)"} · motors answering: ${motors}${p ? `<br>pulls ${p.map((a) => a.toFixed(2)).join(" · ")}` : ""}`
        : "Reached by radio through the hub: connect the hub first. The twin shows what it would do." },
      { label: "Test strings", small: "four sliders, one per string", fn: () => { showView("live"); openTest(); } },
      { label: "Relax", small: "torque off: the structure opens by itself", disabled: !hubOn, fn: () => S.backend.send("RELAX") },
      { label: "Calibrate…", small: "Boards → Sculpture motors (its ESP32 on USB)", fn: () => showView("boards") },
    ]);
  },
};

async function connectLocal(device) {
  await S.backend.connect(device);
  toast(`Connecting the hub on ${device}`);
}

// online: Chrome asks for the port; a demo running stays as the sensor
async function connectSerial() {
  const port = await navigator.serial.requestPort();
  const wasDemo = S.backend.kind === "demo";
  await use(new SerialBackend(port));
  if (wasDemo && S.connected) await startSim();
}

async function disconnectSerial() {
  await stopSim(false);
  await use(new DemoBackend(Number($("speed").value)));
}

function openSettings() {
  $("showName").textContent = `${S.meta.name || S.backend.kind}${S.backend.kind === "local" ? "" : " (in this browser)"}`;
  $("runTimes").value = (S.meta.run_times || []).join(", ");
  $("showDays").value = S.meta.show_days ?? 14;
  $("glide").value = S.meta.glide_s ?? 60;
  $("moves").value = S.meta.moves === "live" ? "live" : "runs";
  $("voices").value = S.meta.voices === "florian" ? "florian" : "none";
  $("voices").disabled = S.backend.kind !== "local";                  // sound runs only in the local app
  $("voicesNote").hidden = S.backend.kind === "local";
  $("resetDemo").hidden = S.backend.kind !== "demo";
  $("newShow").hidden = S.backend.kind !== "local";
  $("settingsDlg").showModal();
}

async function saveSettings() {
  const times = $("runTimes").value.split(/[,\s]+/).filter((s) => /^\d{1,2}:\d{2}$/.test(s));
  if (!times.length) return toast("Run times look like 06:00, 18:00");
  const m = { run_times: times, show_days: Math.max(1, Number($("showDays").value) || 14), glide_s: Math.max(0, Number($("glide").value) || 0),
              moves: $("moves").value === "live" ? "live" : "runs",
              voices: $("voices").value === "florian" ? "florian" : "none" };
  Object.assign(S.meta, m);
  await S.backend.saveSettings(m);
  $("settingsDlg").close();
  renderOverlay();
  toast("Saved");
}

let toastTimer;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), 2600);
}

// ================================================================ teach
// The twin is the teaching surface: pick a moment (the history slider),
// shape the sculpture with four sliders (one per string), teach. The taught mapping (mlp.js)
// learns from those pairs and gives a shape for every moment.
function recomputeTaught() {
  // the pairs the MLP last learned (older shows: their examples, learned as they were taught)
  const learnedWith = S.meta.learned_features || FEATURES.map((f) => f.id);
  S.taught = trainTaught(S.meta.learned || S.meta.examples || [], featureIdx(learnedWith));
  for (const r of S.runs) {
    if (S.taught) r.poses.taught = S.taught.predict(dataState(r)).map((x) => +x.toFixed(3));
    else delete r.poses.taught;
  }
}

function teachRun() { return S.view !== null ? S.runs[S.view] : S.runs.at(-1); }
// the features ticked for the MLP (ids), and their indices in a pair's input
const usedFeatures = () => (S.meta.features?.length ? S.meta.features : FEATURES.map((f) => f.id)).filter((id) => FEATURES.some((f) => f.id === id));
const featureIdx = (ids) => FEATURES.map((f, i) => (ids.includes(f.id) ? i : -1)).filter((i) => i >= 0);

// pairs from older versions (16 inputs, 6 servos) are left out
const pairs = () => (S.meta.examples = (S.meta.examples || []).filter((e) => e?.input?.length === N_FEATURES && e?.output?.length === MOTORS));
const selPair = () => pairs()[S.pair] || null;
const MAX_PAIRS = 64;

function openTeach() {
  closeTest(true);
  S.teaching = true; S.tried = false;
  S.pair = pairs().length ? Math.min(Math.max(0, S.pair), pairs().length - 1) : -1;
  $("teach").hidden = false;
  $("teachMove").checked = false;
  $("teachBtn").textContent = "Teaching…";
  renderTeach();
}

function closeTeach(restore) {
  if (restore && S.tried) restoreRun();
  S.teaching = false; S.tried = false;
  $("teach").hidden = true;
  $("teachBtn").textContent = "Teach…";
}

function addPairs(list) {
  const room = MAX_PAIRS - pairs().length;
  if (room <= 0) return toast(`At most ${MAX_PAIRS} pairs`);
  S.meta.examples = pairs().concat(list.slice(0, room));
  S.pair = S.meta.examples.length - Math.min(list.length, room);   // the first new one
  pairsChanged(); renderTeach(); teachMoved();
}

function pairLabel(e, i) {
  return e.run ? `${i + 1} · run ${e.run}` : `${i + 1}${e.random ? " · random" : ""}`;
}

function renderTeach() {
  const ex = pairs();
  const used = usedFeatures();
  $("featureBoxes").innerHTML = FEATURES.map((f) => `<label title="${f.about}"><input type="checkbox" data-f="${f.id}"${used.includes(f.id) ? " checked" : ""}> ${f.label}</label>`).join("");
  for (const cb of $("featureBoxes").querySelectorAll("input")) cb.onchange = () => {
    const next = FEATURES.map((f) => f.id).filter((id) => (id === cb.dataset.f ? cb.checked : used.includes(id)));
    if (!next.length) { cb.checked = true; return toast("Keep at least one feature"); }
    S.meta.features = next;
    S.backend.saveSettings({ features: next }).catch(() => {});
    renderTeach();
  };
  const box = $("pairs");
  box.innerHTML = ex.map((e, i) => `<div class="pair${i === S.pair ? " on" : ""}" data-i="${i}" title="${e.run ? fmtShort(e.unix) : ""}"><span>${pairLabel(e, i)}</span><button data-x="${i}" title="Remove this pair">×</button></div>`).join("")
    || '<span class="dim">No pairs yet.</span>';
  for (const el of box.querySelectorAll(".pair")) el.onclick = (e) => {
    if (e.target.dataset.x !== undefined) {
      const k = +e.target.dataset.x;
      S.meta.examples = ex.filter((_, i) => i !== k);
      if (S.pair >= S.meta.examples.length) S.pair = S.meta.examples.length - 1;
      pairsChanged(); renderTeach(); teachMoved();
      return;
    }
    S.pair = +el.dataset.i; renderTeach(); teachMoved();
  };
  const pr = selPair();
  $("pairEdit").hidden = !pr;
  if (pr) {
    $("teachWhen").textContent = pr.run ? `· run ${pr.run}, ${fmtShort(pr.unix)}` : "";
    const idx = featureIdx(usedFeatures());
    sliders($("teachData"), [{ labels: idx.map((i) => FEATURES[i].label), titles: idx.map((i) => FEATURES[i].about) }], idx.map((i) => pr.input[i]), false,
      (k, v) => { pr.input[idx[k]] = v; pairsChanged(); });
    sliders($("teachSliders"), [{ labels: Array.from({ length: MOTORS }, (_, k) => `string ${k + 1}`) }], pr.output, false,
      (k, v) => { pr.output[k] = v; pairsChanged(); teachMoved(); });
  }
  $("pairAdd").disabled = !pr;
  $("teachAsk").disabled = !S.taught || !pr;
  $("teachLearn").disabled = ex.length < MIN_EXAMPLES;
  renderTeachStatus();
}

function renderTeachStatus() {
  const n = pairs().length, learned = S.meta.learned || null;
  const same = learned && JSON.stringify(learned) === JSON.stringify(pairs())
    && JSON.stringify(S.meta.learned_features || FEATURES.map((f) => f.id)) === JSON.stringify(usedFeatures());
  $("teachStatus").textContent = n < MIN_EXAMPLES ? `Make at least ${MIN_EXAMPLES} pairs.`
    : !S.taught ? `${n} pairs · not learned yet`
    : `${n} pairs · ${same ? "learned" : "changed since the last Learn"} · off by ${Math.max(0.1, Math.sqrt(S.taught.err) * 100).toFixed(1)}%`;
}

function teachMoved() {
  renderAlgos();
  const pr = selPair();
  if (pr && $("teachMove").checked) { S.tried = true; follow(toPulls(pr.output, 1)); }
}

// Slider rows: groups [{title?, labels}], values flat; onInput(k, v).
function sliders(box, groups, values, disabled, onInput) {
  const n = groups.reduce((a, g) => a + g.labels.length, 0);
  if (box.querySelectorAll("input").length !== n) {
    let k = 0;
    box.innerHTML = groups.map((g) => (g.title ? `<div class="grp">${g.title}</div>` : "")
      + g.labels.map((l, i) => `<label title="${g.titles?.[i] || ""}"><span>${l}</span><input type="range" min="0" max="1" step="0.01" data-k="${k}"><span class="dim" data-v="${k++}"></span></label>`).join("")).join("");
    for (const inp of box.querySelectorAll("input")) {
      inp.oninput = () => { box.querySelector(`[data-v="${inp.dataset.k}"]`).textContent = (+inp.value).toFixed(2); box.onInput(+inp.dataset.k, +inp.value); };
    }
  }
  box.onInput = onInput;
  for (const inp of box.querySelectorAll("input")) {
    inp.value = values[+inp.dataset.k] ?? 0;
    inp.disabled = disabled;
    box.querySelector(`[data-v="${inp.dataset.k}"]`).textContent = (+inp.value).toFixed(2);
  }
}

// the pairs are kept as they are edited (a moment after the last change)
let saveTimer = null;
function pairsChanged() {
  renderTeachStatus();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => S.backend.saveSettings({ examples: pairs() }).catch(() => toast("Couldn't save the pairs")), 600);
}

// Learn: the MLP is trained on the pairs as they are now.
async function learn() {
  const ex = pairs().map((e) => ({ ...e, input: e.input.map((x) => +(+x).toFixed(3)), output: e.output.map((x) => +(+x).toFixed(3)) }));
  if (ex.length < MIN_EXAMPLES) return toast(`Make at least ${MIN_EXAMPLES} pairs`);
  S.meta.examples = ex;
  S.meta.learned = JSON.parse(JSON.stringify(ex));
  S.meta.learned_features = usedFeatures();
  clearTimeout(saveTimer);
  await S.backend.saveSettings({ examples: ex, learned: S.meta.learned, learned_features: S.meta.learned_features });
  recomputeTaught();
  renderTeach(); renderAlgos();
  toast(`MLP learned ${ex.length} pairs, from ${S.meta.learned_features.map((id) => FEATURES.find((f) => f.id === id).label).join(", ")}`);
}

// ================================================================= test
// Four sliders that move the strings by hand: the twin follows, and the
// sculpture too while "Move sculpture" is ticked.
function openTest() {
  closeTeach(true);
  const p = S.body || S.sentPose || CLOSED();
  S.testPose = p.map((a) => +(1 - a).toFixed(2));        // pulls → how far each string is let out
  S.testing = true; S.tried = false;
  $("testMove").checked = false;
  $("test").hidden = false;
  renderTest();
  renderAlgos();
}

function closeTest(restore) {
  if (!S.testing) return;
  if (restore && S.tried) restoreRun();
  S.testing = false; S.tried = false;
  $("test").hidden = true;
  renderAlgos();
}

function renderTest() {
  sliders($("testSliders"), [{ labels: Array.from({ length: MOTORS }, (_, k) => `string ${k + 1}`) }], S.testPose, false,
    (k, v) => { S.testPose[k] = v; testMoved(); });
}

function testMoved() {
  renderAlgos();
  if ($("testMove").checked) { S.tried = true; follow(toPulls(S.testPose, 1)); }
}

// testing or teaching with the sculpture following the sliders
const handsOn = () => S.testing || (S.teaching && $("teachMove").checked);

// back to the show's shape after testing or teaching moved the sculpture
function restoreRun() {
  const r = S.runs.at(-1);
  sendPose(r ? r.sent : CLOSED());
  toast("The sculpture goes back to the show's shape");
}

// Send slider poses to the sculpture as they change: at most one every
// FOLLOW_MS (the radio and the motors need the time), always the last one.
const FOLLOW_MS = 300, FOLLOW_GLIDE_S = 1;
let followT = 0, followTimer = null, followPulls = null;
function follow(pulls) {
  followPulls = pulls.slice();
  if (followTimer) return;
  const wait = Math.max(0, followT + FOLLOW_MS - Date.now());
  followTimer = setTimeout(() => {
    followTimer = null; followT = Date.now();
    sendPose(followPulls, FOLLOW_GLIDE_S);
  }, wait);
}


// ============================================================= terminal
// What each board sends and receives, as the hub tells it: three columns.
const TERM_MAX = 400;
const term = {
  lines: { sensor: [], hub: [], body: [] },
  add(role, dir, line, cls = "") {
    const t = new Date().toLocaleTimeString(undefined, { hour12: false });
    const list = this.lines[role] || this.lines.hub;
    list.push({ t, dir, line, cls });
    if (list.length > TERM_MAX) list.splice(0, list.length - TERM_MAX);
    if (!$("term").hidden) this.render(role in this.lines ? role : "hub");
  },
  render(only) {
    for (const pre of document.querySelectorAll("#term pre")) {
      const role = pre.dataset.role;
      if (only && role !== only) continue;
      const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
      pre.innerHTML = this.lines[role].map((l) => {
        const tag = l.cls === "ign" ? " (ignored: demo sensor on)" : l.cls === "sim" ? " (demo)" : "";
        const cls = [l.dir === "out" ? "out" : "", l.cls].filter(Boolean).join(" ");
        return `<span class="t">${l.t}</span> ${l.dir === "out" ? "→" : "←"} <span class="${cls}">${esc(l.line)}</span>${tag}`;
      }).join("\n");
      if (stick) pre.scrollTop = pre.scrollHeight;
    }
  },
};
const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

function wireTerm() {
  const toggle = (open) => {
    $("term").hidden = !open;
    document.body.classList.toggle("term-open", open);
    $("termBtn").classList.toggle("on", open);
    if (open) { term.render(); $("termInput").focus(); }
    ringKey = "";
  };
  $("termBtn").onclick = () => toggle($("term").hidden);
  $("termClose").onclick = () => toggle(false);
  $("termClear").onclick = () => { for (const k in term.lines) term.lines[k] = []; term.render(); };
  const send = async () => {
    const line = $("termInput").value.trim();
    if (!line) return;
    if (!S.backend || (S.backend.kind !== "demo" && !S.connected)) return toast("No hub connected");
    $("termInput").value = "";
    await S.backend.send(line);
  };
  $("termSend").onclick = send;
  $("termInput").onkeydown = (e) => { if (e.key === "Enter") send(); };
  // drag the bar to resize
  $("term").querySelector(".termbar").onpointerdown = (e) => {
    if (e.target.closest("input,button")) return;
    const y0 = e.clientY, h0 = $("term").offsetHeight;
    const move = (m) => document.body.style.setProperty("--termH", `${Math.min(innerHeight - 120, Math.max(100, h0 + y0 - m.clientY))}px`);
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
}

// ======================================================= pretend sensor
// The real hub and sculpture, with readings from a pretend sensor box (the
// demo's room) at any speed, kept in a separate show ("test").
async function startSim() {
  if (S.sim) return;
  S.simPrev = S.meta.name || null;
  await S.backend.setSim(true);
  if (S.backend.kind === "local") await switchLocal(TEST_SHOW);
  else { S.backend.openShowHere(TEST_SHOW); await reloadShow(); }
  const last = S.readings.at(-1)?.unix;
  S.sim = new SimSensor({ speed: Number($("speed").value), startUnix: last ? last + 300 : Math.floor(Date.now() / 1000),
    onLine: (line) => S.backend.simReading(line) });
  S.sim.start();
  renderSimUi(); renderStatus();
  toast(S.connected ? "Demo: readings from a pretend room; the real hub and sculpture follow them" : "Demo: readings from a pretend room");
}

async function stopSim(reopen) {
  if (!S.sim) return;
  S.sim.stop(); S.sim = null;
  try { await S.backend.setSim?.(false); } catch (_) {}
  if (reopen) {
    if (S.backend.kind === "local") await switchLocal(S.simPrev || "show");
    else { S.backend.openShowHere("online"); await reloadShow(); }
    toast("The sensor box again");
  }
  renderSimUi(); renderStatus();
}

async function switchLocal(name) {
  S.switching = true;
  try { await S.backend.openShow(name); await use(new LocalBackend()); } finally { S.switching = false; }
}

// the backend's show changed under it (serial): load it without reconnecting
async function reloadShow() {
  const b = S.backend;
  b.stop = () => {};                            // keep the port open through use()
  b.start = () => {};
  try { await use(b); } finally { delete b.stop; delete b.start; }
}

function renderSimUi() {
  const demo = S.backend?.kind === "demo";
  $("demoBanner").hidden = !demo && !S.sim;
  $("demoBanner").textContent = demo || !S.connected ? "Demo · no hub: only the twin moves" : "Demo · real hub and sculpture";
  $("demoCtl").hidden = !demo && !S.sim;
}

// =============================================================== boards
const B = { port: null, board: null };
window.weatheringBoards = { B, renderBoard: () => renderBoard() };   // debugging / tests

function renderBoardsIntro() {
  const ok = "serial" in navigator;
  $("noSerial").hidden = ok;
  $("boardConnect").disabled = !ok;
  $("hubBusy").hidden = !(S.backend?.kind === "local" && S.connected);
}

function blog(text) {
  const el = $("boardLog");
  el.textContent = (el.textContent + text + "\n").slice(-6000);
  el.scrollTop = el.scrollHeight;
}

function wireBoards() {
  $("boardConnect").onclick = async () => {
    try {
      B.port = await navigator.serial.requestPort();
    } catch (_) { return; }
    $("boardForget").hidden = false;
    await inspectBoard();
  };
  // done with this board: plug in the next one and Connect a board… again
  $("boardForget").onclick = () => {
    B.port = null; B.board = null;
    $("boardCard").hidden = true; $("boardForget").hidden = true; $("boardWhat").textContent = "";
    toast("Board disconnected: unplug it, plug in the next one");
  };
  $("readNow").onclick = async () => {
    try {
      const { reply } = await boards.readNow(B.port);
      const r = parseLine(reply).reading;
      $("sensorNow").textContent = CHANNELS.filter((c) => r[c] !== null).map((c) => `${CHANNEL_INFO[c].label} ${r[c] ?? "—"}${r.sim.includes(c) ? " (sim)" : ""}`).join(" · ");
    } catch (e) { blog(`! ${e.message}`); }
  };
  $("saveBoard").onclick = saveBoard;
  wireMotorButtons();
}

async function inspectBoard() {
  $("boardCard").hidden = false;
  $("boardWhat").textContent = "asking the board…";
  $("boardLog").textContent = "";
  try {
    const b = await boards.inspect(B.port);
    B.board = b;
    b.lines.forEach(blog);
    renderBoard();
  } catch (e) {
    $("boardWhat").textContent = "";
    blog(`! ${e.message}`);
  }
}

async function renderBoard() {
  const b = B.board;
  const known = b.role && boards.ROLE_INFO[b.role];
  $("boardWhat").textContent = "";
  $("boardInfo").innerHTML = known
    ? `<b>${boards.ROLE_INFO[b.role].label}</b> <span class="dim">· firmware ${b.fw} · ${b.mac}${b.group ? ` · group ${b.group}` : ""}</span>`
      + (b.role === "sensor" ? `<br><span class="dim">sensors found: ${b.settings.sensors || "?"} · simulated: ${b.settings.sim || "?"}</span>` : "")
    : `<b>No Weathering firmware on this board yet.</b> <span class="dim">Install one part below.</span>`;
  const roles = $("roles");
  roles.innerHTML = "";
  for (const [role, info] of Object.entries(boards.ROLE_INFO)) {
    const latest = await boards.latestVersion(role);
    const current = b.role === role;
    const btn = document.createElement("button");
    btn.className = current ? "current" : "";
    btn.innerHTML = `${current ? "Update " : "Install "}${info.label}<small>${info.does}${latest ? ` · v${latest}` : " · not built yet"}</small>`;
    btn.disabled = !latest;
    btn.onclick = () => installRole(role);
    roles.append(btn);
  }
  $("sensorCfg").hidden = b.role !== "sensor";
  $("bodyCfg").hidden = b.role !== "body";
  $("groupRow").hidden = !known;
  $("saveBoard").hidden = !known;
  $("group").value = b.group || 1;
  if (b.role === "sensor") $("interval").value = String(b.settings.interval || 300);
  if (b.role === "sensor") {
    const chans = String(b.settings.channels || "co2,t,rh").split(",");
    for (const cb of $("channelBoxes").querySelectorAll("input")) cb.checked = chans.includes(cb.dataset.ch);
  }
  if (b.role === "body") renderMotors(b.settings);
}

// The sculpture: four Dynamixel motors, calibrated here (docs/PROTOCOL.md, Body board).
function renderMotors(settings) {
  const homed = settings.homed === "1", found = Number(settings.found ?? 0);
  const motors = [1, 2, 3, 4].map((k) => boards.parseMotor(settings[`m${k}`]));
  const answering = [0, 1, 2, 3].filter((k) => found & (1 << k)).map((k) => k + 1);
  $("motorState").innerHTML = `motors answering: <b>${answering.join(", ") || "none"}</b> of 4 · `
    + (homed ? "slack set" : "<b>slack not set</b> (step 2)")
    + ` · closed set for ${motors.filter((m) => m.travel).length} of 4`;
  $("motorSpeed").value = ["10", "30", "60"].includes(String(settings.speed)) ? String(settings.speed) : "30";
  const tb = $("motorRows");
  tb.innerHTML = "";
  motors.forEach((m, i) => {
    const k = i + 1, ok = found & (1 << i);
    const tr = document.createElement("tr");
    tr.dataset.k = k;
    tr.innerHTML = `<td>${k}${ok ? "" : ' <span class="dim">(silent)</span>'}</td>
      <td><input type="number" data-f="id" min="0" max="252" value="${m.id}"></td>
      <td class="jog"><button data-jog="-512" title="1/8 turn">◂◂</button><button data-jog="-64">◂</button><button data-jog="64">▸</button><button data-jog="512" title="1/8 turn">▸▸</button></td>
      <td>${m.travel ? `${(Math.abs(m.travel) / boards.TICKS_PER_TURN).toFixed(2)} turns` : '<span class="dim">not set</span>'}</td>
      <td><button data-closed="${k}">Set closed</button> <button data-test="${k}">Test</button></td>`;
    tb.append(tr);
  });
  for (const b of tb.querySelectorAll("button[data-jog]")) {
    b.onclick = () => bodyAction({ jog: `${b.closest("tr").dataset.k},${b.dataset.jog}` }, null);
  }
  for (const b of tb.querySelectorAll("button[data-closed]")) {
    b.onclick = () => bodyAction({ closed: b.dataset.closed }, `motor ${b.dataset.closed}: closed point set`);
  }
  for (const b of tb.querySelectorAll("button[data-test]")) {
    b.onclick = async () => { try { await boards.testMotor(B.port, Number(b.dataset.test)); blog(`motor ${b.dataset.test}: in a little and back`); } catch (e) { blog(`! ${e.message}`); } };
  }
}

// One calibration step on the board, then show what it says now.
async function bodyAction(settings, done) {
  try {
    await boards.saveSettings(B.port, settings);
    if (done) { blog(done); toast(done); }
    const b = await boards.info(B.port);
    B.board.settings = b.settings;
    renderMotors(b.settings);
  } catch (e) { blog(`! ${e.message}`); toast(e.message); }
}

function wireMotorButtons() {
  $("scanMotors").onclick = async () => {
    blog("looking for motors (≈ 6 s)…");
    try { (await boards.scan(B.port)).forEach(blog); } catch (e) { blog(`! ${e.message}`); }
    await bodyAction({ speed: $("motorSpeed").value }, null);
  };
  $("setId").onclick = () => bodyAction({ setid: `${Number($("oldId").value) | 0},${Number($("newId").value) | 0}` }, "id changed");
  $("setSlack").onclick = () => {
    if (!confirm("Is the structure fully open, with every string just slack?")) return;
    bodyAction({ slack: "all" }, "slack set: this is pull 0 for every motor");
  };
  $("motorSpeed").onchange = () => bodyAction({ speed: $("motorSpeed").value }, null);
}

async function installRole(role) {
  const bar = $("flashBar");
  bar.hidden = false;
  bar.firstElementChild.style.width = "0%";
  blog(`installing ${boards.ROLE_INFO[role].label}…`);
  try {
    const v = await boards.install(B.port, role, {
      onProgress: (f) => { bar.firstElementChild.style.width = `${(f * 100).toFixed(0)}%`; },
      onLog: (t) => blog(t),
    });
    blog(`installed ${role} v${v}`);
    toast(`${boards.ROLE_INFO[role].label} installed`);
    await new Promise((r) => setTimeout(r, 1500));
    await inspectBoard();
  } catch (e) {
    blog(`! ${e.message}`);
    toast(e.message);
  } finally {
    setTimeout(() => { bar.hidden = true; }, 1500);
  }
}

async function saveBoard() {
  const b = B.board;
  const settings = { group: Math.max(1, Math.min(250, Number($("group").value) || 1)) };
  if (b.role === "sensor") {
    settings.interval = Number($("interval").value);
    settings.channels = [...$("channelBoxes").querySelectorAll("input")].filter((cb) => cb.checked).map((cb) => cb.dataset.ch).join(",");
  }
  if (b.role === "body") {
    settings.ids = [...$("motorRows").children].map((tr) => Number(tr.querySelector('[data-f="id"]').value) | 0).join(",");
    settings.speed = $("motorSpeed").value;
  }
  try {
    await boards.saveSettings(B.port, settings);
    $("saveMsg").textContent = "saved on the board";
    setTimeout(() => { $("saveMsg").textContent = ""; }, 2500);
  } catch (e) { blog(`! ${e.message}`); }
}

boot();
