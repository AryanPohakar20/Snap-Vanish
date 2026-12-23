const THUMB_TIP = 4;
const INDEX_MCP = 5;
const MIDDLE_PIP = 10;
const MIDDLE_TIP = 12;
const WRIST = 0;
const MIDDLE_MCP = 9;

const MAX_SAMPLES = 48;

function distance(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function sensitivityToThresholds(sensitivity = 55) {
  const s = Math.min(1, Math.max(0, Number(sensitivity) / 100));
  return {
    closeThreshold: 0.36 + (1 - s) * 0.12,
    separationDelta: 0.24 + (1 - s) * 0.10,
    speedThreshold: 4.5 - s * 2.5,
    confidenceThreshold: 0.70 - s * 0.26,
    cooldownMs: 1700 - s * 800,
    audioBeforeVisualMs: 450,
    audioAfterVisualMs: 250,
    pendingCandidateMs: 450,
    audioAnchoredWindowMs: 600,
    minAudioStrength: 0.12,
    minHandScale: 0.035
  };
}

export class SnapDetector {
  constructor(options = {}) {
    this.sensitivity = options.sensitivity ?? 55;
    this.audioConfirmation = options.audioConfirmation !== false;
    this.audioAnchoredValidation = options.audioAnchoredValidation === true;
    this.thresholds = sensitivityToThresholds(this.sensitivity);
    this.samples = [];
    this.audioTransients = [];
    this.lastTriggerAt = -Infinity;
    this.suppressUntil = 0;
    this.handLostAt = 0;
    this.expectingPreparation = true;
    this.lastResult = null;
    this.lastConfirmed = null;
    this.lastLandmarkAt = 0;
    this.pendingCandidate = null;
    this.audioOnlyCount = 0;
    this.unconfirmedCandidates = 0;
    this.anchoredConfirmCount = 0;
  }

  setSensitivity(sensitivity) {
    this.sensitivity = sensitivity;
    this.thresholds = sensitivityToThresholds(sensitivity);
  }

  setAudioConfirmation(enabled) {
    this.audioConfirmation = Boolean(enabled);
  }

  addAudioTransient(time, strength = 1, meta = {}) {
    if (!Number.isFinite(time)) return null;
    const transient = {
      time,
      strength: clamp01(strength),
      source: meta.source || 'microphone'
    };
    this.audioTransients.push(transient);
    const cutoff = time - 3000;
    this.audioTransients = this.audioTransients.filter((item) => item.time >= cutoff);

    const confirmed = this.confirmPendingCandidate(transient);
    if (confirmed) return confirmed;

    if (this.audioAnchoredValidation) {
      const candidate = this.findAnchoredVisualCandidate(time);
      if (candidate) {
        const anchored = this.finalizeConfirmation(candidate, transient, time, {
          anchored: true
        });
        if (anchored) {
          this.anchoredConfirmCount += 1;
          return anchored;
        }
      }
    }

    this.audioOnlyCount += 1;
    return null;
  }

  isAudioMatch(audioTime, visualTime) {
    const delta = audioTime - visualTime;
    return (
      delta >= -this.thresholds.audioBeforeVisualMs &&
      delta <= this.thresholds.audioAfterVisualMs
    );
  }

  findMatchingTransient(gestureTime) {
    let best = null;
    let bestDelta = Infinity;
    for (const transient of this.audioTransients) {
      if (!this.isAudioMatch(transient.time, gestureTime)) continue;
      const delta = Math.abs(transient.time - gestureTime);
      if (delta < bestDelta) {
        best = transient;
        bestDelta = delta;
      }
    }
    if (best && best.strength < this.thresholds.minAudioStrength) return null;
    return best ? { ...best, delta: bestDelta, transient: best } : null;
  }

  expirePendingCandidate(now) {
    if (this.pendingCandidate && now > this.pendingCandidate.expiresAt) {
      this.pendingCandidate = null;
    }
  }

  consumeTransient(transient) {
    this.audioTransients = this.audioTransients.filter((item) => item !== transient);
  }

  finalizeConfirmation(candidate, transient, confirmAt, extraDebug = {}) {
    const thresholds = this.thresholds;
    if (!candidate || !transient) return null;
    if (transient.strength < thresholds.minAudioStrength) return null;
    if (confirmAt - this.lastTriggerAt < thresholds.cooldownMs) return null;

    const confidence = Math.min(
      1,
      candidate.confidence * (0.78 + 0.22 * transient.strength) + 0.08
    );
    if (confidence < thresholds.confidenceThreshold) return null;

    this.lastTriggerAt = confirmAt;
    this.suppressUntil = confirmAt + 750;
    this.expectingPreparation = false;
    this.consumeTransient(transient);

    const confirmed = {
      ...candidate,
      detected: true,
      confirmed: true,
      confidence,
      audioConfirmed: true,
      audio: {
        strength: transient.strength,
        delta: transient.time - (candidate.timestamp || confirmAt)
      },
      timestamp: confirmAt,
      reason: 'confirmed-snap',
      debug: {
        ...(candidate.debug || {}),
        confidenceThreshold: thresholds.confidenceThreshold,
        ...extraDebug
      }
    };
    this.lastConfirmed = confirmed;
    this.lastResult = confirmed;
    return confirmed;
  }

  confirmPendingCandidate(transient) {
    const pending = this.pendingCandidate;
    if (!pending) return null;
    if (transient.time > pending.expiresAt) {
      this.pendingCandidate = null;
      return null;
    }
    if (!this.isAudioMatch(transient.time, pending.visualAt)) return null;

    const confirmed = this.finalizeConfirmation(pending.candidate, transient, transient.time, {
      pendingWaitMs: transient.time - pending.visualAt
    });
    this.pendingCandidate = null;
    return confirmed;
  }

  findAnchoredVisualCandidate(audioTime) {
    const options = this.thresholds;
    const cutoff = audioTime - options.audioAnchoredWindowMs;
    const span = this.samples.filter(
      (sample) => sample.t >= cutoff && sample.t <= audioTime + options.audioAfterVisualMs
    );
    if (span.length < 3) return null;

    let minSample = span[0];
    for (const item of span) {
      if (item.pinch <= minSample.pinch) minSample = item;
    }
    if (minSample.pinch > options.closeThreshold * 1.25) return null;

    const afterMin = span.filter((item) => item.t >= minSample.t);
    const maxPinch = afterMin.reduce((best, item) => Math.max(best, item.pinch), minSample.pinch);
    const separation = maxPinch - minSample.pinch;
    if (separation < options.separationDelta * 0.5) return null;

    const preparationDepth = clamp01(
      (options.closeThreshold - minSample.pinch) / Math.max(0.001, options.closeThreshold)
    );
    const sepNorm = clamp01(separation / 0.5);

    return {
      detected: true,
      confirmed: false,
      confidence: 0.5 * sepNorm + 0.5 * preparationDepth,
      audioConfirmed: false,
      audio: null,
      timestamp: audioTime,
      reason: 'awaiting-audio-confirmation',
      debug: {
        pinch: span[span.length - 1].pinch,
        handScale: span[span.length - 1].handScale,
        tipSpeed: Math.max(...afterMin.map((item) => item.tipSpeed), 0),
        separation,
        preparationDepth,
        minPinch: minSample.pinch,
        confidenceThreshold: options.confidenceThreshold,
        anchored: true
      }
    };
  }

  resetSequence() {
    this.samples = [];
    this.expectingPreparation = true;
    this.pendingCandidate = null;
  }

  update(landmarks, timestamp = Date.now()) {
    if (!Array.isArray(landmarks) || landmarks.length < 21) {
      this.onHandMissing(timestamp);
      return { detected: false, reason: 'no-hand', confidence: 0, confirmed: false };
    }

    const now = Number.isFinite(timestamp) ? timestamp : Date.now();
    this.expirePendingCandidate(now);
    this.lastLandmarkAt = now;
    this.handLostAt = 0;
    const wrist = landmarks[WRIST];
    const middleMcp = landmarks[MIDDLE_MCP];
    const indexMcp = landmarks[INDEX_MCP];

    const handScale = Math.max(
      0.0001,
      (distance(wrist, middleMcp) + distance(wrist, indexMcp)) * 0.5
    );

    const thumbTip = landmarks[THUMB_TIP];
    const middleTip = landmarks[MIDDLE_TIP];
    const middlePip = landmarks[MIDDLE_PIP];

    const pinchDistance = distance(thumbTip, middleTip);
    const pinch = pinchDistance / handScale;
    const middleExtension =
      distance(middleTip, wrist) / Math.max(0.0001, distance(middlePip, wrist));
    const palm = {
      x: (wrist.x + middleMcp.x + indexMcp.x) / 3,
      y: (wrist.y + middleMcp.y + indexMcp.y) / 3
    };

    const previous = this.samples[this.samples.length - 1];
    const dt = previous ? Math.max(0.001, (now - previous.t) / 1000) : 0.033;
    const instantTipSpeed = previous
      ? Math.hypot(middleTip.x - previous.middleTip.x, middleTip.y - previous.middleTip.y) /
        (handScale * dt)
      : 0;
    let tipSpeed = instantTipSpeed;
    const palmSpeed = previous
      ? Math.hypot(palm.x - previous.palm.x, palm.y - previous.palm.y) / (handScale * dt)
      : 0;

    const sample = {
      t: now,
      pinch,
      pinchDistance,
      handScale,
      tipSpeed,
      palmSpeed,
      middleExtension,
      thumbTip: { x: thumbTip.x, y: thumbTip.y },
      middleTip: { x: middleTip.x, y: middleTip.y },
      palm
    };

    this.samples.push(sample);
    const cutoff = now - 1200;
    this.samples = this.samples.filter((item) => item.t >= cutoff);
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();

    const thresholds = this.thresholds;

    if (!this.expectingPreparation && pinch <= thresholds.closeThreshold) {
      this.expectingPreparation = true;
    }

    if (now < this.suppressUntil) {
      return {
        detected: false,
        reason: 'cooldown',
        confidence: 0,
        confirmed: false,
        debug: { pinch, handScale, tipSpeed, middleExtension }
      };
    }

    if (handScale < thresholds.minHandScale) {
      return {
        detected: false,
        reason: 'hand-too-small',
        confidence: 0,
        confirmed: false,
        debug: { pinch, handScale, tipSpeed, middleExtension }
      };
    }

    const recent = this.samples.filter((item) => item.t >= now - 480 && item.t <= now - 40);
    if (recent.length < 3) {
      return {
        detected: false,
        reason: 'building-sequence',
        confidence: 0,
        confirmed: false,
        debug: { pinch, handScale, tipSpeed, middleExtension }
      };
    }

    let minSample = recent[0];
    for (const item of recent) {
      if (item.pinch <= minSample.pinch) minSample = item;
    }
    const releaseDuration = now - minSample.t;
    const separation = pinch - minSample.pinch;
    const releaseSpeeds = this.samples
      .filter((item) => item.t >= minSample.t)
      .slice(1)
      .map((item) => item.tipSpeed)
      .filter((value) => Number.isFinite(value));
    if (releaseSpeeds.length) {
      tipSpeed = Math.max(tipSpeed, ...releaseSpeeds.slice(-3));
    }
    const closeEnough = minSample.pinch <= thresholds.closeThreshold;
    const sharpEnough = releaseDuration <= 240;
    const separatedEnough = separation >= thresholds.separationDelta;
    const fastEnough = tipSpeed >= thresholds.speedThreshold;
    const preparationDepth = clamp01(
      (thresholds.closeThreshold - minSample.pinch) / Math.max(0.001, thresholds.closeThreshold)
    );
    const palmMotionDuringRelease = median(
      this.samples
        .filter((item) => item.t >= minSample.t)
        .map((item) => item.palmSpeed)
    );

    if (!closeEnough) {
      this.expectingPreparation = true;
      return {
        detected: false,
        reason: 'no-pinch-preparation',
        confidence: 0,
        confirmed: false,
        debug: { pinch, handScale, tipSpeed, middleExtension, minPinch: minSample.pinch }
      };
    }

    const waving = palmMotionDuringRelease > Math.max(11, tipSpeed * 1.9);
    if (waving) {
      return {
        detected: false,
        reason: 'rejected-wave',
        confidence: 0,
        confirmed: false,
        debug: { pinch, handScale, tipSpeed, palmMotionDuringRelease }
      };
    }

    if (!sharpEnough || !separatedEnough || !fastEnough) {
      return {
        detected: false,
        reason: !sharpEnough
          ? 'release-too-slow'
          : !separatedEnough
            ? 'separation-too-small'
            : 'finger-speed-too-low',
        confidence: 0,
        confirmed: false,
        debug: {
          pinch,
          handScale,
          tipSpeed,
          separation,
          releaseDuration,
          minPinch: minSample.pinch
        }
      };
    }

    if (!this.expectingPreparation) {
      return {
        detected: false,
        reason: 'awaiting-new-preparation',
        confidence: 0,
        confirmed: false,
        debug: { pinch, handScale, tipSpeed }
      };
    }

    const sepNorm = clamp01(separation / 0.5);
    const speedNorm = clamp01(tipSpeed / 14);
    const sharpness = 1 - clamp01(releaseDuration / 260);
    const extensionFactor = 0.78 + 0.22 * clamp01((middleExtension - 0.9) / 0.8);
    let confidence =
      (0.30 * sepNorm + 0.32 * speedNorm + 0.18 * preparationDepth + 0.20 * sharpness) *
      extensionFactor;

    const audio = this.findMatchingTransient(now);
    const audioConfirmed = !this.audioConfirmation || Boolean(audio);

    const candidate = {
      detected: true,
      confirmed: false,
      confidence,
      audioConfirmed,
      audio: audio ? { strength: audio.strength, delta: audio.delta } : null,
      timestamp: now,
      reason: audioConfirmed ? 'gesture-and-audio' : 'awaiting-audio-confirmation',
      debug: {
        pinch,
        handScale,
        tipSpeed,
        instantTipSpeed,
        separation,
        releaseDuration,
        preparationDepth,
        middleExtension,
        minPinch: minSample.pinch,
        confidenceThreshold: thresholds.confidenceThreshold
      }
    };

    if (this.audioConfirmation && audio) {
      const confirmed = this.finalizeConfirmation(candidate, audio.transient, now);
      if (confirmed) return confirmed;
      candidate.reason =
        now - this.lastTriggerAt < thresholds.cooldownMs ? 'cooldown' : 'low-confidence';
      this.lastResult = candidate;
      return candidate;
    }

    if (!this.audioConfirmation) {
      this.lastResult = candidate;
      if (
        confidence >= thresholds.confidenceThreshold &&
        now - this.lastTriggerAt >= thresholds.cooldownMs
      ) {
        this.lastTriggerAt = now;
        this.suppressUntil = now + 750;
        this.expectingPreparation = false;
        this.lastConfirmed = { ...candidate, confirmed: true, reason: 'confirmed-snap' };
        return this.lastConfirmed;
      }
      if (confidence < thresholds.confidenceThreshold) candidate.reason = 'low-confidence';
      return candidate;
    }

    // Audio confirmation is on but the transient has not arrived yet. Keep the
    // visual candidate alive so addAudioTransient() can confirm it out of order.
    const hadPending = this.pendingCandidate != null;
    this.pendingCandidate = {
      candidate,
      visualAt: now,
      expiresAt: now + thresholds.pendingCandidateMs
    };
    if (!hadPending) this.unconfirmedCandidates += 1;
    this.lastResult = candidate;
    return candidate;
  }

  onHandMissing(timestamp = Date.now()) {
    if (!this.handLostAt) this.handLostAt = timestamp;
    if (timestamp - this.handLostAt > 350) this.resetSequence();
  }

  finishFrame(landmarks, timestamp = Date.now()) {
    if (Array.isArray(landmarks) && landmarks.length >= 21) {
      this.handLostAt = 0;
    }
  }

  forceCooldown(timestamp = Date.now()) {
    this.lastTriggerAt = timestamp;
    this.suppressUntil = timestamp + 750;
    this.expectingPreparation = false;
    this.pendingCandidate = null;
  }

  getDebug() {
    return {
      sensitivity: this.sensitivity,
      thresholds: this.thresholds,
      audioConfirmation: this.audioConfirmation,
      audioAnchoredValidation: this.audioAnchoredValidation,
      audioTransients: this.audioTransients.slice(-4),
      lastResult: this.lastResult,
      lastConfirmed: this.lastConfirmed,
      samples: this.samples.length,
      pendingCandidate: this.pendingCandidate
        ? {
            visualAt: this.pendingCandidate.visualAt,
            expiresAt: this.pendingCandidate.expiresAt,
            confidence: this.pendingCandidate.candidate.confidence
          }
        : null,
      audioOnlyCount: this.audioOnlyCount,
      unconfirmedCandidates: this.unconfirmedCandidates,
      anchoredConfirmCount: this.anchoredConfirmCount
    };
  }
}
