const WRIST = 0;

export const HANDS_UP_DEFAULTS = Object.freeze({
  requiredHands: 2,
  raiseThreshold: 0.5,
  releaseThreshold: 0.62,
  minConfidence: 0.5,
  minWristSeparation: 0.06,
  dwellMs: 300,
  graceMs: 250,
  releaseMs: 200,
  rearmAbsentMs: 600,
  cooldownMs: 1500
});

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function normalizeHand(hand) {
  if (!hand) return null;
  const landmarks = hand.landmarks;
  if (!Array.isArray(landmarks) || landmarks.length < 21) return null;
  const wrist = landmarks[WRIST];
  if (!wrist || !Number.isFinite(wrist.x) || !Number.isFinite(wrist.y)) return null;
  const confidence = Number.isFinite(hand.confidence)
    ? hand.confidence
    : Number.isFinite(hand.handedness && hand.handedness.score)
      ? hand.handedness.score
      : 1;
  return {
    wrist,
    confidence,
    handedness: hand.handedness || null
  };
}

function pickDistinctPair(hands, minSeparation) {
  if (hands.length < 2) return null;
  let fallback = null;
  for (let i = 0; i < hands.length; i += 1) {
    for (let j = i + 1; j < hands.length; j += 1) {
      const separation = distance(hands[i].wrist, hands[j].wrist);
      if (separation < minSeparation) continue;
      const aLabel = hands[i].handedness && hands[i].handedness.categoryName;
      const bLabel = hands[j].handedness && hands[j].handedness.categoryName;
      const pair = {
        hands: [hands[i], hands[j]],
        separation,
        labels: [aLabel || null, bLabel || null]
      };
      if (aLabel && bLabel && aLabel !== bLabel) return pair;
      if (!fallback) fallback = pair;
    }
  }
  return fallback;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

export class HandsUpDetector {
  constructor(options = {}) {
    this.options = { ...HANDS_UP_DEFAULTS, ...options };
    if (this.options.releaseThreshold <= this.options.raiseThreshold) {
      this.options.releaseThreshold = this.options.raiseThreshold + 0.05;
    }
    this.active = false;
    this.dwellElapsedMs = 0;
    this.lastQualifyingAt = 0;
    this.lastWasRaised = false;
    this.loweredSince = 0;
    this.notRaisedSince = 0;
    // Retained for the existing return shape and preview debug consumers.
    this.qualifyingFrames = 0;
    this.releaseFrames = 0;
    this.lastTriggerAt = -Infinity;
    this.triggeredAt = 0;
    this.triggerCount = 0;
    this.lastReason = 'idle';
    this.lastMetrics = null;
    this.lastUpdateAt = 0;
  }

  setOptions(options = {}) {
    this.options = { ...this.options, ...options };
    if (this.options.releaseThreshold <= this.options.raiseThreshold) {
      this.options.releaseThreshold = this.options.raiseThreshold + 0.05;
    }
  }

  reset() {
    this.active = false;
    this.dwellElapsedMs = 0;
    this.lastQualifyingAt = 0;
    this.lastWasRaised = false;
    this.loweredSince = 0;
    this.notRaisedSince = 0;
    this.qualifyingFrames = 0;
    this.releaseFrames = 0;
    this.lastTriggerAt = -Infinity;
    this.triggeredAt = 0;
    this.lastReason = 'idle';
    this.lastMetrics = null;
    this.lastUpdateAt = 0;
  }

  update(hands, timestamp = Date.now()) {
    const now = Number.isFinite(timestamp) ? timestamp : Date.now();
    const options = this.options;
    const normalized = (Array.isArray(hands) ? hands : [])
      .map(normalizeHand)
      .filter(Boolean)
      .slice(0, Math.max(2, options.requiredHands));
    const pair = pickDistinctPair(normalized, options.minWristSeparation);

    let reason = 'waiting-for-two-hands';
    let raised = false;
    let belowRelease = false;
    let confidenceOk = false;
    let separation = 0;
    let wristHeights = [];

    if (normalized.length < Math.max(2, options.requiredHands)) {
      reason = 'waiting-for-two-hands';
    } else if (!pair) {
      reason = 'hands-not-distinct';
    } else {
      const wrists = pair.hands.map((hand) => hand.wrist);
      const confidences = pair.hands.map((hand) => hand.confidence);
      wristHeights = wrists.map((wrist) => Math.round(wrist.y * 1000) / 1000);
      separation = Math.round(pair.separation * 1000) / 1000;
      confidenceOk = confidences.every((confidence) => confidence >= options.minConfidence);
      raised = confidenceOk && wrists.every((wrist) => wrist.y <= options.raiseThreshold);
      belowRelease =
        confidenceOk && wrists.every((wrist) => wrist.y >= options.releaseThreshold);
      if (!confidenceOk) reason = 'low-confidence';
      else if (raised) reason = 'both-raised';
      else if (belowRelease) reason = 'both-lowered';
      else reason = 'between-thresholds';
    }

    let triggered = false;

    if (!this.active) {
      if (reason === 'both-raised') {
        this.qualifyingFrames += 1;
        if (this.lastWasRaised) {
          // Continuous qualification: accumulate the real elapsed time.
          this.dwellElapsedMs += Math.max(0, now - this.lastQualifyingAt);
        } else if (
          this.lastQualifyingAt &&
          now - this.lastQualifyingAt <= options.graceMs
        ) {
          // Resume after a brief loss; the gap is paused, not accumulated.
        } else {
          this.dwellElapsedMs = 0;
        }
        this.lastQualifyingAt = now;
        this.lastWasRaised = true;
      } else if (reason === 'both-lowered') {
        this.qualifyingFrames = 0;
        this.dwellElapsedMs = 0;
        this.lastQualifyingAt = 0;
        this.lastWasRaised = false;
      } else {
        this.qualifyingFrames = 0;
        if (!this.lastQualifyingAt || now - this.lastQualifyingAt > options.graceMs) {
          this.dwellElapsedMs = 0;
          this.lastQualifyingAt = 0;
        }
        this.lastWasRaised = false;
      }

      if (
        this.dwellElapsedMs >= options.dwellMs &&
        now - this.lastTriggerAt >= options.cooldownMs
      ) {
        this.active = true;
        this.triggeredAt = now;
        this.lastTriggerAt = now;
        this.dwellElapsedMs = 0;
        this.lastQualifyingAt = 0;
        this.lastWasRaised = false;
        this.qualifyingFrames = 0;
        this.releaseFrames = 0;
        this.loweredSince = 0;
        this.notRaisedSince = 0;
        this.triggerCount += 1;
        triggered = true;
        reason = 'triggered';
      }
    } else {
      if (reason === 'both-raised') {
        this.notRaisedSince = 0;
      } else if (!this.notRaisedSince) {
        this.notRaisedSince = now;
      }

      if (reason === 'both-lowered') {
        this.releaseFrames += 1;
        if (!this.loweredSince) this.loweredSince = now;
      } else {
        this.releaseFrames = 0;
        this.loweredSince = 0;
      }

      const loweredLongEnough =
        this.loweredSince > 0 && now - this.loweredSince >= options.releaseMs;
      const absentLongEnough =
        this.notRaisedSince > 0 && now - this.notRaisedSince >= options.rearmAbsentMs;

      if (loweredLongEnough || absentLongEnough) {
        this.active = false;
        this.loweredSince = 0;
        this.notRaisedSince = 0;
        this.dwellElapsedMs = 0;
        this.lastQualifyingAt = 0;
        this.lastWasRaised = false;
        this.qualifyingFrames = 0;
        this.releaseFrames = 0;
        reason = 'rearmed';
      }
    }

    this.lastReason = reason;
    this.lastUpdateAt = now;
    this.lastMetrics = {
      handCount: normalized.length,
      wristHeights,
      separation,
      confidenceOk,
      dwellMs: Math.round(this.dwellElapsedMs),
      qualifyingFrames: this.qualifyingFrames,
      releaseFrames: this.releaseFrames
    };

    return {
      triggered,
      active: this.active,
      raised,
      belowRelease,
      reason,
      handCount: normalized.length,
      wristHeights,
      separation,
      confidenceOk,
      dwelling: this.dwellElapsedMs > 0,
      dwellMs: Math.round(this.dwellElapsedMs),
      dwellProgress: clamp01(this.dwellElapsedMs / Math.max(1, options.dwellMs)),
      qualifyingFrames: this.qualifyingFrames,
      releaseFrames: this.releaseFrames,
      timestamp: now
    };
  }

  getDebug() {
    return {
      active: this.active,
      dwellMs: Math.round(this.dwellElapsedMs),
      loweredSince: this.loweredSince,
      notRaisedSince: this.notRaisedSince,
      qualifyingFrames: this.qualifyingFrames,
      releaseFrames: this.releaseFrames,
      triggerCount: this.triggerCount,
      lastTriggerAt: this.lastTriggerAt,
      lastReason: this.lastReason,
      lastMetrics: this.lastMetrics,
      options: this.options
    };
  }
}
