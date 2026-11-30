// Video effects for the camera preview: background replacement and face blur.
//
// Everything is drawn into the preview canvas, so a screen recording of the
// camera window only ever contains the processed picture. When face blur is
// on but cannot run, the frame is hidden instead of shown unblurred.
import { FaceDetector, ImageSegmenter } from "./mediapipe/vision_bundle.mjs";

const FACE_HOLD_MS = 700; // keep blurring a face this long after the detector loses it
const FACE_GROW_W = 1.7; // detected boxes are tight around eyes and mouth: widen...
const FACE_GROW_H = 2.0; // ...and heighten them to cover hair, ears and chin
const MASK_SMOOTHING = 0.45; // share of the previous person mask kept each frame
const BACKGROUNDS = new Set(["none", "blur", "studio", "image"]);

export class Effects {
  constructor(opts = {}) {
    this.background = BACKGROUNDS.has(opts.background) ? opts.background : "none";
    this.backgroundImage = opts.backgroundImage || null;
    this.blurFace = !!opts.blurFace;

    this.segmenter = null;
    this.detector = null;
    this.faceBlurBroken = false;
    this.faceBoxes = [];
    this.mask = null;
    this.hasMask = false;

    this.maskCanvas = document.createElement("canvas");
    this.maskCtx = this.maskCanvas.getContext("2d");
    this.personCanvas = document.createElement("canvas");
    this.personCtx = this.personCanvas.getContext("2d");
    this.blurCanvas = document.createElement("canvas");
    this.blurCtx = this.blurCanvas.getContext("2d");
    this.bgCanvas = null;
    this.bgKey = "";
    this.image = null;
  }

  get active() {
    return this.background !== "none" || this.blurFace;
  }

  /** Load the models this configuration needs. `log` receives warnings. */
  async load(fileset, base, delegate, log = () => {}) {
    const jobs = [];
    if (this.background !== "none") {
      jobs.push(
        createTask(ImageSegmenter, fileset, delegate, base + "selfie_segmenter.tflite", {
          outputConfidenceMasks: true,
          outputCategoryMask: false,
        }, (t, probe) => t.segmentForVideo(probe, performance.now(), () => {})).then(
          (s) => { this.segmenter = s; },
          (e) => {
            log("background model failed, showing the plain camera: " + errText(e));
            this.background = "none";
          },
        ),
      );
    }
    if (this.blurFace) {
      jobs.push(
        createTask(FaceDetector, fileset, delegate, base + "blaze_face_short_range.tflite", {
          minDetectionConfidence: 0.4,
        }, (t, probe) => t.detectForVideo(probe, performance.now())).then(
          (d) => { this.detector = d; },
          (e) => {
            log("face model failed, the camera view will stay hidden: " + errText(e));
            this.faceBlurBroken = true;
          },
        ),
      );
    }
    if (this.background === "image" && this.backgroundImage) {
      jobs.push(
        loadImage(this.backgroundImage).then(
          (img) => { this.image = img; },
          () => {
            log("background image could not be loaded, using studio: " + this.backgroundImage);
            this.background = "studio";
          },
        ),
      );
    } else if (this.background === "image") {
      log("no background image found, using studio");
      this.background = "studio";
    }
    await Promise.all(jobs);
  }

  close() {
    for (const task of [this.segmenter, this.detector]) {
      try { task && task.close(); } catch (e) { /* ignore */ }
    }
    this.segmenter = this.detector = null;
  }

  /**
   * Draw one processed frame. `overlay(ctx)` runs in the same (optionally
   * mirrored) coordinate space as the source, for the hand skeleton.
   * `hands` are the hand tracker's landmarks (normalized), used to reject
   * palms the face detector mistakes for faces.
   * Returns "ok", or "hidden" when the frame had to be withheld.
   */
  render(ctx, source, w, h, now, mirror, overlay, hands = null) {
    // 1. Faces first: if face blur is on and the detector fails, show nothing.
    if (this.blurFace) {
      if (this.faceBlurBroken || !this.detector) return this.hide(ctx, w, h);
      try {
        this.updateFaces(this.detector.detectForVideo(source, now).detections || [], now,
          handBoxes(hands, w, h));
      } catch (e) {
        return this.hide(ctx, w, h);
      }
    }

    // 2. Person mask for the background.
    if (this.segmenter) {
      try {
        this.segmenter.segmentForVideo(source, now, (result) => {
          const m = result.confidenceMasks && result.confidenceMasks[0];
          if (m) this.updateMask(m.getAsFloat32Array(), m.width, m.height);
        });
      } catch (e) {
        this.hasMask = false;
      }
    }

    ctx.save();
    ctx.clearRect(0, 0, w, h);
    if (this.background === "none") {
      this.mirrored(ctx, w, mirror, () => ctx.drawImage(source, 0, 0, w, h));
    } else {
      this.drawBackground(ctx, source, w, h, mirror);
      if (this.hasMask) {
        this.cutOutPerson(source, w, h);
        this.mirrored(ctx, w, mirror, () => ctx.drawImage(this.personCanvas, 0, 0, w, h));
      }
    }
    if (this.blurFace) this.blurFaces(ctx, w, h, mirror);
    if (overlay) this.mirrored(ctx, w, mirror, () => overlay(ctx));
    ctx.restore();
    return "ok";
  }

  // ------------------------------------------------------------- helpers
  mirrored(ctx, w, mirror, fn) {
    ctx.save();
    if (mirror) { ctx.translate(w, 0); ctx.scale(-1, 1); }
    fn();
    ctx.restore();
  }

  hide(ctx, w, h) {
    ctx.save();
    ctx.drawImage(this.studio(w, h), 0, 0);
    ctx.restore();
    return "hidden";
  }

  updateFaces(detections, now, hands = []) {
    const fresh = [];
    for (const d of detections) {
      const b = d.boundingBox;
      if (b && b.width > 0 && b.height > 0) {
        fresh.push({ x: b.originX, y: b.originY, w: b.width, h: b.height, seen: now });
      }
    }
    // Keep recently lost faces (a head turn can drop a detection for a few frames).
    const kept = this.faceBoxes.filter(
      (o) => now - o.seen < FACE_HOLD_MS && !fresh.some((f) => overlaps(f, o)),
    );
    this.faceBoxes = dropPalms(fresh.concat(kept), hands);
  }

  updateMask(values, mw, mh) {
    const n = mw * mh;
    if (!this.mask || this.mask.length !== n) {
      this.mask = Float32Array.from(values);
      this.maskCanvas.width = mw;
      this.maskCanvas.height = mh;
      this.maskData = this.maskCtx.createImageData(mw, mh);
    } else {
      const k = MASK_SMOOTHING;
      for (let i = 0; i < n; i++) this.mask[i] = this.mask[i] * k + values[i] * (1 - k);
    }
    const px = this.maskData.data;
    for (let i = 0; i < n; i++) {
      // soft threshold: transparent below 0.25, opaque above 0.75
      let a = (this.mask[i] - 0.25) * 2;
      a = a < 0 ? 0 : a > 1 ? 1 : a * a * (3 - 2 * a);
      px[i * 4 + 3] = a * 255;
    }
    this.maskCtx.putImageData(this.maskData, 0, 0);
    this.hasMask = true;
  }

  cutOutPerson(source, w, h) {
    const c = this.personCanvas;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const p = this.personCtx;
    p.save();
    p.globalCompositeOperation = "copy";
    p.drawImage(source, 0, 0, w, h);
    p.globalCompositeOperation = "destination-in";
    p.filter = `blur(${Math.max(1, Math.round(w / 320))}px)`; // feather the edge
    p.drawImage(this.maskCanvas, 0, 0, w, h);
    p.restore();
  }

  drawBackground(ctx, source, w, h, mirror) {
    if (this.background === "blur") {
      const r = Math.max(8, Math.round(w / 32));
      ctx.save();
      ctx.filter = `blur(${r}px)`;
      // overscan so the blur does not pull in dark edges
      this.mirrored(ctx, w, mirror, () => ctx.drawImage(source, -r * 2, -r * 2, w + r * 4, h + r * 4));
      ctx.restore();
    } else if (this.background === "image" && this.image) {
      drawCover(ctx, this.image, w, h);
    } else {
      ctx.drawImage(this.studio(w, h), 0, 0);
    }
  }

  /** Dark backdrop matching the Gesture Video Theme cards. Cached per size. */
  studio(w, h) {
    const key = w + "x" + h;
    if (this.bgCanvas && this.bgKey === key) return this.bgCanvas;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    g.fillStyle = "#0d1117";
    g.fillRect(0, 0, w, h);
    const glow = (x, y, r, color) => {
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, color);
      grad.addColorStop(1, "rgba(13,17,23,0)");
      g.fillStyle = grad;
      g.fillRect(0, 0, w, h);
    };
    glow(w * 0.1, -h * 0.05, w * 0.75, "rgba(88,166,255,0.24)");
    glow(w * 1.05, h * 1.05, w * 0.7, "rgba(188,140,255,0.20)");
    const step = Math.max(12, Math.round(w / 30));
    const dot = Math.max(1, w / 640);
    g.fillStyle = "rgba(255,255,255,0.06)";
    for (let y = step / 2; y < h; y += step) {
      for (let x = step / 2; x < w; x += step) g.fillRect(x, y, dot, dot);
    }
    this.bgCanvas = c;
    this.bgKey = key;
    return c;
  }

  blurFaces(ctx, w, h, mirror) {
    for (const f of this.faceBoxes) {
      const cx = f.x + f.w / 2;
      const cy = f.y + f.h / 2 - f.h * 0.15; // shift up toward the forehead and hair
      const rw = f.w * FACE_GROW_W;
      const rh = f.h * FACE_GROW_H;
      const sx = mirror ? w - cx : cx; // the canvas is already drawn mirrored
      const x0 = Math.max(0, Math.floor(sx - rw / 2));
      const y0 = Math.max(0, Math.floor(cy - rh / 2));
      const x1 = Math.min(w, Math.ceil(sx + rw / 2));
      const y1 = Math.min(h, Math.ceil(cy + rh / 2));
      if (x1 <= x0 || y1 <= y0) continue;

      // Shrink the region to a few pixels and scale it back up: only colour remains.
      const tiny = 10;
      const b = this.blurCanvas;
      b.width = tiny;
      b.height = Math.max(4, Math.round(tiny * (y1 - y0) / (x1 - x0)));
      this.blurCtx.imageSmoothingEnabled = true;
      this.blurCtx.drawImage(ctx.canvas, x0, y0, x1 - x0, y1 - y0, 0, 0, b.width, b.height);

      ctx.save();
      ctx.beginPath();
      ctx.ellipse(sx, cy, rw / 2, rh / 2, 0, 0, Math.PI * 2);
      ctx.clip();
      ctx.imageSmoothingEnabled = true;
      ctx.filter = `blur(${Math.max(4, Math.round(rw / 14))}px)`;
      ctx.drawImage(b, x0 - rw * 0.1, y0 - rh * 0.1, x1 - x0 + rw * 0.2, y1 - y0 + rh * 0.2);
      ctx.restore();
    }
  }
}

/** Create a VIDEO-mode task, falling back to CPU if GPU inference fails. */
async function createTask(Cls, fileset, delegate, modelPath, options, probeFn) {
  const make = (d) => Cls.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: modelPath, delegate: d },
    runningMode: "VIDEO",
    ...options,
  });
  if (delegate === "GPU") {
    let task = null;
    try {
      task = await make("GPU");
      const probe = document.createElement("canvas");
      probe.width = probe.height = 64;
      probe.getContext("2d").fillRect(0, 0, 64, 64);
      probeFn(task, probe);
      return task;
    } catch (e) {
      try { task && task.close(); } catch (e2) { /* ignore */ }
    }
  }
  return make("CPU");
}

/** Pixel bounding boxes of tracked hands, padded a little. */
export function handBoxes(hands, w, h) {
  const boxes = [];
  for (const hand of hands || []) {
    if (!hand || !hand.length) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of hand) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    const padX = (x1 - x0) * 0.15, padY = (y1 - y0) * 0.15;
    boxes.push({ x: (x0 - padX) * w, y: (y0 - padY) * h, w: (x1 - x0 + 2 * padX) * w, h: (y1 - y0 + 2 * padY) * h });
  }
  return boxes;
}

/**
 * The face detector sometimes reports an open palm as a face. Drop face boxes
 * centred on a tracked hand, but only while another face box remains: if every
 * box is on a hand, the hand may be in front of the real face, so keep them all.
 */
export function dropPalms(faces, hands) {
  if (!hands || !hands.length || faces.length < 2) return faces;
  const onHand = (f) => {
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    return hands.some((h) => cx >= h.x && cx <= h.x + h.w && cy >= h.y && cy <= h.y + h.h);
  };
  const off = faces.filter((f) => !onHand(f));
  return off.length ? off : faces;
}

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function drawCover(ctx, img, w, h) {
  const s = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const iw = img.naturalWidth * s;
  const ih = img.naturalHeight * s;
  ctx.drawImage(img, (w - iw) / 2, (h - ih) / 2, iw, ih);
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function errText(e) {
  return e && e.message ? e.message : String(e);
}
