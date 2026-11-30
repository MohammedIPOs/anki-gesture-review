// Gesture Review camera page: webcam -> MediaPipe Gesture Recognizer -> pycmd.
import { FilesetResolver, GestureRecognizer } from "./mediapipe/vision_bundle.mjs";
import { Effects } from "./effects.js";
import { PunchDetector } from "./punch.js";
import { OkScroll } from "./okscroll.js";

const $ = (id) => document.getElementById(id);
const video = $("video");
const canvas = $("canvas");
const ctx = canvas.getContext("2d");
const statusEl = $("status");
const gestureEl = $("gesture");
const fillEl = $("fill");
const toastEl = $("toast");

// 21-point hand skeleton (MediaPipe hand landmark topology)
const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];
const FINGERTIPS = new Set([4, 8, 12, 16, 20]);

// One color per action, shared by the skeleton, HUD and flash.
const ACTION_COLORS = {
  show_answer: "#e6edf3",
  again: "#f85149",
  hard: "#d29922",
  good: "#3fb950",
  easy: "#58a6ff",
  undo: "#bc8cff",
};
const NEUTRAL = "#c9d1d9";
const SCROLL_COLOR = "#39c5cf";
const actionColor = (action) => ACTION_COLORS[action] || "#8b949e";

let cfg = null;
let recognizer = null;
let fileset = null;
let effects = null;
let punches = null;
let okScroll = null;
let hiddenReported = false;
let stream = null;
let stopped = false;
let paused = false;
let lastVideoTime = -1;
let gpuFailures = 0;
let usingDelegate = "CPU";

// trigger state machine
let holdName = null;
let holdStart = 0;
let latched = null;
let lastSeenLatched = 0;
let lastFire = 0;
let firing = false;

// ---------------------------------------------------------------- bridge
function waitForBridge() {
  return new Promise((resolve) => {
    const check = () => (typeof pycmd === "function" ? resolve() : setTimeout(check, 30));
    check();
  });
}
const send = (cmd) => new Promise((resolve) => pycmd(cmd, resolve));
const log = (msg) => { console.log("[gesture-review]", msg); try { pycmd("gr:log:" + msg); } catch (e) { /* bridge not ready */ } };
const reportError = (msg) => { console.error("[gesture-review]", msg); try { pycmd("gr:error:" + msg); } catch (e) { /* ignore */ } };

// ---------------------------------------------------------------- UI helpers
function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = "pill " + kind;
}

let toastTimer = 0;
function toast(text, ok = true, action = "") {
  if (!text) return;
  toastEl.textContent = text;
  toastEl.style.setProperty("--c", ok ? actionColor(action) : "#8b949e");
  toastEl.className = "";
  void toastEl.offsetWidth; // restart the animation
  toastEl.className = "show" + (ok ? "" : " muted");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.className = ""), 900);
}

const gestureName = (g) => (cfg.gestureNames && cfg.gestureNames[g]) || g.replace(/_/g, " ");
const isMapped = (g) => g && cfg.gestures[g] && cfg.gestures[g] !== "none";

function renderLegend() {
  const items = Object.keys(cfg.gestures)
    .filter(isMapped)
    .map((g) => `<span><i style="--c:${actionColor(cfg.gestures[g])}"></i>${gestureName(g)}` +
      ` <b>${cfg.labels[g] || cfg.gestures[g]}</b></span>`);
  if (cfg.okScroll) items.push(`<span><i style="--c:${SCROLL_COLOR}"></i>OK sign <b>scroll</b></span>`);
  $("legend").innerHTML = items.join("");
}

function renderScrollHud(delta) {
  $("hud").style.setProperty("--c", SCROLL_COLOR);
  gestureEl.innerHTML = `OK sign <span class="arrow">→</span> <span class="action">Scroll</span>`;
  $("score").textContent = delta > 0 ? "▼" : delta < 0 ? "▲" : "";
  fillEl.style.width = "100%";
}

function renderHud(cand, score, progress) {
  const color = isMapped(cand) ? actionColor(cfg.gestures[cand]) : NEUTRAL;
  $("hud").style.setProperty("--c", color);
  if (!cand) {
    gestureEl.innerHTML = paused ? `<span class="dim">paused, click to resume</span>` : `<span class="dim">no gesture</span>`;
    $("score").textContent = "";
  } else if (isMapped(cand)) {
    gestureEl.innerHTML = `${gestureName(cand)} <span class="arrow">→</span> <span class="action">${cfg.labels[cand]}</span>`;
    $("score").textContent = score.toFixed(2);
  } else {
    gestureEl.innerHTML = `${gestureName(cand)} <span class="dim">not mapped</span>`;
    $("score").textContent = score.toFixed(2);
  }
  fillEl.style.width = `${Math.round(Math.min(1, progress) * 100)}%`;
}

// ---------------------------------------------------------------- model
const BASE = new URL("./", location.href).href;

async function getFileset() {
  if (!fileset) fileset = await FilesetResolver.forVisionTasks(BASE + "mediapipe/wasm");
  return fileset;
}

async function createRecognizer(delegate) {
  const base = BASE;
  const fileset = await getFileset();
  const r = await GestureRecognizer.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: base + "gesture_recognizer.task", delegate },
    runningMode: "VIDEO",
    numHands: cfg.numHands,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  usingDelegate = delegate;
  return r;
}

async function loadModel() {
  const wanted = String(cfg.delegate || "auto").toUpperCase();
  if (wanted === "GPU" || wanted === "AUTO") {
    try {
      const r = await createRecognizer("GPU");
      // smoke-test GPU inference; some Qt WebEngine setups lack WebGL2
      const probe = document.createElement("canvas");
      probe.width = probe.height = 64;
      probe.getContext("2d").fillRect(0, 0, 64, 64);
      r.recognizeForVideo(probe, performance.now());
      return r;
    } catch (e) {
      if (wanted === "GPU") throw e;
      log("GPU delegate unavailable, using CPU: " + (e && e.message ? e.message : e));
    }
  }
  return createRecognizer("CPU");
}

// ---------------------------------------------------------------- camera
async function startCamera() {
  const [w, h] = cfg.camera || [640, 480];
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { width: { ideal: w }, height: { ideal: h }, facingMode: "user" },
  });
  video.srcObject = stream;
  await video.play();
  canvas.width = video.videoWidth || w;
  canvas.height = video.videoHeight || h;
}

function cameraErrorText(e) {
  switch (e && e.name) {
    case "NotAllowedError": return "Camera permission was denied.";
    case "NotFoundError": return "No camera found.";
    case "NotReadableError": return "Camera is in use by another app.";
    default: return "Camera error: " + (e && e.message ? e.message : e);
  }
}

window.grStop = () => {
  stopped = true;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  if (effects) effects.close();
};

// ---------------------------------------------------------------- drawing
function drawSkeleton(result, color, w, h) {
  if (!result || !result.landmarks) return;
  const unit = Math.max(1, w / 640);
  for (const hand of result.landmarks) {
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = 2 * unit;
    ctx.lineCap = "round";
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      ctx.moveTo(hand[a].x * w, hand[a].y * h);
      ctx.lineTo(hand[b].x * w, hand[b].y * h);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
    hand.forEach((p, i) => {
      const tip = FINGERTIPS.has(i);
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h, (tip ? 3.5 : 2.5) * unit, 0, Math.PI * 2);
      ctx.fillStyle = tip ? color : "#0d1117";
      ctx.fill();
      if (!tip) { ctx.lineWidth = 1.5 * unit; ctx.stroke(); }
    });
  }
}

function draw(result, color) {
  const w = canvas.width;
  const h = canvas.height;
  const outcome = effects.render(ctx, video, w, h, performance.now(), cfg.mirror,
    () => drawSkeleton(result, color, w, h), result && result.landmarks);
  if (outcome === "hidden" && !hiddenReported) {
    hiddenReported = true;
    setStatus("Face blur unavailable, camera hidden", "error");
    reportError("face blur unavailable; preview hidden");
  }
}

// ---------------------------------------------------------------- gesture logic
function bestGesture(result) {
  let best = null;
  let bestScore = 0;
  for (const hand of result.gestures || []) {
    const top = hand[0];
    if (!top || top.categoryName === "None" || !top.categoryName) continue;
    if (top.score >= cfg.minScore && top.score > bestScore) {
      best = top.categoryName;
      bestScore = top.score;
    }
  }
  return [best, bestScore];
}

function step(cand, score, now) {
  // a fired gesture must disappear for releaseMs before it can fire again
  if (latched) {
    if (cand === latched) lastSeenLatched = now;
    else if (now - lastSeenLatched > cfg.releaseMs) latched = null;
  }
  if (cand !== holdName) { holdName = cand; holdStart = now; }
  const held = cand ? now - holdStart : 0;
  const armed = isMapped(cand) && !latched && !firing;
  const progress = armed ? held / cfg.holdMs : (cand && cand === latched ? 1 : 0);
  renderHud(cand, score, progress);

  if (armed && held >= cfg.holdMs && now - lastFire >= cfg.cooldownMs) {
    latched = cand;
    lastSeenLatched = now;
    fire(cand, `score ${score.toFixed(2)}`, now);
  }
}

function fire(name, detail, now) {
  lastFire = now;
  firing = true;
  log(`fire ${name} (${detail})`);
  send("gr:gesture:" + name).then((res) => {
    firing = false;
    if (res && res.label) toast(res.label, !!res.ok, res.action);
  });
}

function checkPunches(result, now) {
  for (const p of punches.update(result, now, canvas.width, canvas.height)) {
    if (isMapped(p.name) && !firing && now - lastFire >= cfg.cooldownMs) {
      fire(p.name, `growth ${p.growth.toFixed(2)}`, now);
    }
  }
}

let frames = 0;
let lastFpsLog = performance.now();
function tick() {
  if (stopped) return;
  const now = performance.now();
  if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    let result = null;
    if (!paused) {
      try {
        result = recognizer.recognizeForVideo(video, now);
        gpuFailures = 0;
      } catch (e) {
        reportError("recognize failed: " + (e && e.message ? e.message : e));
        if (usingDelegate === "GPU" && ++gpuFailures > 3 && recognizer) {
          recognizer.close();
          recognizer = null;
          setStatus("Switching to CPU…", "loading");
          createRecognizer("CPU").then((r) => { recognizer = r; setStatus("Live", "live"); schedule(); });
          return;
        }
      }
    }
    const [cand, score] = !paused && result ? bestGesture(result) : [null, 0];
    const scroll = okScroll && !paused && result ? okScroll.update(result, now, canvas.width) : null;
    const scrolling = !!(scroll && (scroll.active || scroll.arming));
    draw(result, scrolling ? SCROLL_COLOR : isMapped(cand) ? actionColor(cfg.gestures[cand]) : NEUTRAL);
    if (scrolling) {
      // The OK sign owns the hand: no ratings or punches while it is up.
      holdName = null;
      renderScrollHud(scroll.delta);
      if (scroll.delta) send("gr:scroll:" + scroll.delta.toFixed(4));
    } else if (!paused && result) {
      step(cand, score, now);
      checkPunches(result, now);
    } else if (paused) {
      renderHud(null, 0, 0);
    }
    frames++;
    if (now - lastFpsLog > 5000) {
      log(`fps ${(frames * 1000 / (now - lastFpsLog)).toFixed(1)} delegate=${usingDelegate}`);
      frames = 0;
      lastFpsLog = now;
    }
  }
  schedule();
}

function schedule() {
  if (stopped || !recognizer) return;
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(tick);
  else requestAnimationFrame(tick);
}

$("stage").addEventListener("click", () => {
  if (!recognizer) return;
  paused = !paused;
  holdName = null;
  setStatus(paused ? "Paused" : "Live", paused ? "paused" : "live");
  log(paused ? "paused" : "resumed");
});

// ---------------------------------------------------------------- main
async function main() {
  await waitForBridge();
  cfg = await send("gr:config");
  punches = new PunchDetector({ swapHands: cfg.swapHands, minScore: cfg.minScore, log });
  if (cfg.okScroll) okScroll = new OkScroll({ speed: cfg.scrollSpeed });
  renderLegend();
  log("page ready");

  try {
    setStatus("Starting camera…", "loading");
    await startCamera();
    log(`camera ${canvas.width}x${canvas.height}`);
  } catch (e) {
    setStatus(cameraErrorText(e), "error");
    reportError(cameraErrorText(e));
    return;
  }

  try {
    setStatus("Loading hand model…", "loading");
    const t0 = performance.now();
    recognizer = await loadModel();
    log(`model loaded in ${Math.round(performance.now() - t0)} ms (delegate=${usingDelegate})`);
  } catch (e) {
    setStatus("Could not load the hand model.", "error");
    reportError("model load failed: " + (e && e.message ? e.message : e));
    return;
  }

  effects = new Effects(cfg.effects || {});
  if (effects.active) {
    try {
      setStatus("Loading video effects…", "loading");
      const t0 = performance.now();
      await effects.load(await getFileset(), BASE, usingDelegate, log);
      log(`effects loaded in ${Math.round(performance.now() - t0)} ms ` +
        `(background=${effects.background}, blurFace=${effects.blurFace})`);
    } catch (e) {
      // render() hides the frame if face blur was requested but is not ready
      reportError("effects load failed: " + (e && e.message ? e.message : e));
    }
  }

  setStatus("Live", "live");
  send("gr:status:live");
  schedule();
}

main().catch((e) => {
  setStatus("Error: " + (e && e.message ? e.message : e), "error");
  reportError(String(e && e.stack ? e.stack : e));
});
