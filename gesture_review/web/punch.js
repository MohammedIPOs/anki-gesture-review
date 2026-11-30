// Punch detection: a fist that quickly grows in the frame, i.e. moves toward
// the camera. Reports "Punch_Left" / "Punch_Right" by the user's real hand.

export const PUNCH_WINDOW_MS = 450; // the growth must happen within this time
export const PUNCH_GROWTH = 1.25; // the fist must look 25% bigger than at its smallest
export const PUNCH_FIST_MS = 600; // the hand must have been seen as a fist this recently
export const PUNCH_REARM_MS = 700; // pause per hand after a punch
const NEAR_MISS = 1.1; // growth worth logging when debugging
const PUNCH_SUSTAIN = 1.15; // the frame before must already show most of the growth

/** Hand size in the frame: mean wrist-to-knuckle distance, as a share of frame width. */
export function handSize(hand, w, h) {
  const wrist = hand[0];
  let sum = 0;
  for (const i of [5, 9, 13, 17]) {
    sum += Math.hypot((hand[i].x - wrist.x) * w, (hand[i].y - wrist.y) * h);
  }
  return sum / 4 / w;
}

/**
 * Fingers folded into the palm, judged from the landmarks (works from angles
 * where the gesture classifier misses the fist). Uses 3D distances.
 */
export function isCurled(hand, w) {
  const d = (a, b) => Math.hypot((a.x - b.x) * w, (a.y - b.y) * w, ((a.z || 0) - (b.z || 0)) * w);
  const wrist = hand[0];
  let folded = 0;
  for (const [tip, mcp] of [[8, 5], [12, 9], [16, 13], [20, 17]]) {
    if (d(hand[tip], wrist) < d(hand[mcp], wrist) * 1.15) folded++;
  }
  return folded >= 3;
}

export class PunchDetector {
  constructor({ swapHands = false, minScore = 0.6, log = null } = {}) {
    this.swapHands = !!swapHands;
    this.minScore = minScore;
    this.log = log;
    this.hands = {
      Left: { history: [], lastFist: -Infinity, lastPunch: -Infinity, lastLog: -Infinity },
      Right: { history: [], lastFist: -Infinity, lastPunch: -Infinity, lastLog: -Infinity },
    };
  }

  /** The user's real hand for a MediaPipe handedness label. */
  side(label) {
    // MediaPipe assumes a mirrored (selfie) image. Camera frames are not
    // mirrored, so its "Left" is the user's right hand.
    let side = label === "Left" ? "Right" : "Left";
    if (this.swapHands) side = side === "Left" ? "Right" : "Left";
    return side;
  }

  /**
   * Feed one recognizer result. Returns the punches that landed this frame,
   * as [{ name: "Punch_Right", growth: 1.42 }].
   */
  update(result, now, w, h) {
    const punches = [];
    if (!result || !result.landmarks || !result.landmarks.length) return punches;

    const labels = result.landmarks.map((_, i) => {
      const top = result.handedness && result.handedness[i] && result.handedness[i][0];
      return top ? top.categoryName : null;
    });
    // Two hands with the same label would mix their histories: skip the frame.
    if (labels.length > 1 && labels[0] === labels[1]) return punches;

    result.landmarks.forEach((hand, i) => {
      const label = labels[i];
      if ((label !== "Left" && label !== "Right") || !hand || hand.length < 21) return;
      const side = this.side(label);
      const st = this.hands[side];

      const g = result.gestures && result.gestures[i] && result.gestures[i][0];
      const classified = g && g.categoryName === "Closed_Fist" && g.score >= this.minScore;
      if (classified || isCurled(hand, w)) st.lastFist = now;

      const size = handSize(hand, w, h);
      st.history.push({ t: now, size });
      while (st.history.length && now - st.history[0].t > PUNCH_WINDOW_MS) st.history.shift();

      if (st.history.length < 2) return;
      if (now - st.lastPunch < PUNCH_REARM_MS) return;

      let min = Infinity;
      for (const e of st.history) min = Math.min(min, e.size);
      const growth = size / min;
      const fistAgo = now - st.lastFist;
      if (growth >= NEAR_MISS && this.log && now - st.lastLog > 250) {
        st.lastLog = now;
        this.log(`punch? ${side} growth=${growth.toFixed(2)} frames=${st.history.length} ` +
          `fist=${fistAgo === Infinity ? "never" : Math.round(fistAgo) + "ms ago"}`);
      }
      if (fistAgo > PUNCH_FIST_MS) return;
      // The fist must stay big for two frames: a one-frame tracking glitch can't fake a punch.
      const prev = st.history.length >= 2 ? st.history[st.history.length - 2].size / min : 0;
      if (growth >= PUNCH_GROWTH && prev >= PUNCH_SUSTAIN) {
        st.lastPunch = now;
        st.history = [];
        punches.push({ name: "Punch_" + side, growth });
      }
    });
    return punches;
  }
}
