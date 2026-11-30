// OK-sign scrolling: hold 👌 and move your hand up or down to drag the card.
// MediaPipe has no OK-sign class, so the pose is judged from the landmarks.

export const OK_ACTIVATE_MS = 120; // hold the pose this long before scrolling starts
export const OK_GRACE_MS = 200; // tolerate the pose dropping out for a few frames
const DEADZONE = 0.002; // ignore hand jitter smaller than this (share of frame height)
const MAX_STEP = 0.5; // never scroll more than half a screen in one frame
const SMOOTHING = 0.5; // share of the previous hand position kept each frame

function dist(a, b, w) {
  return Math.hypot((a.x - b.x) * w, (a.y - b.y) * w, ((a.z || 0) - (b.z || 0)) * w);
}

/** Thumb and index tips touching, the other three fingers extended. */
export function isOkSign(hand, w) {
  if (!hand || hand.length < 21) return false;
  const wrist = hand[0];
  const scale = dist(wrist, hand[9], w); // wrist to middle knuckle
  if (scale <= 0) return false;
  if (dist(hand[4], hand[8], w) > 0.45 * scale) return false;
  let extended = 0;
  for (const [tip, pip] of [[12, 10], [16, 14], [20, 18]]) {
    if (dist(hand[tip], wrist, w) > dist(hand[pip], wrist, w) * 1.15) extended++;
  }
  return extended >= 2;
}

export class OkScroll {
  constructor({ speed = 3 } = {}) {
    this.speed = speed;
    this.reset();
  }

  reset() {
    this.since = null; // when the pose was first seen
    this.lastSeen = -Infinity;
    this.y = null; // smoothed pinch height
    this.active = false;
  }

  /**
   * Feed one recognizer result. Returns { active, delta }, where delta is the
   * scroll amount in screen heights (positive = scroll down / content up).
   */
  update(result, now, w) {
    let pinchY = null;
    for (const hand of (result && result.landmarks) || []) {
      if (isOkSign(hand, w)) { pinchY = (hand[4].y + hand[8].y) / 2; break; }
    }

    if (pinchY === null) {
      if (now - this.lastSeen > OK_GRACE_MS) this.reset();
      // Within the grace period: stay active but hold still.
      if (this.active) this.y = null;
      return { active: this.active, delta: 0 };
    }

    this.lastSeen = now;
    if (this.since === null) this.since = now;
    if (!this.active && now - this.since < OK_ACTIVATE_MS) return { active: false, delta: 0, arming: true };
    this.active = true;

    if (this.y === null) { this.y = pinchY; return { active: true, delta: 0 }; }
    const smoothed = this.y * SMOOTHING + pinchY * (1 - SMOOTHING);
    const moved = this.y - smoothed; // hand up (y falls) -> positive -> content moves up
    this.y = smoothed;
    if (Math.abs(moved) < DEADZONE) return { active: true, delta: 0 };
    const delta = Math.max(-MAX_STEP, Math.min(MAX_STEP, moved * this.speed));
    return { active: true, delta };
  }
}
