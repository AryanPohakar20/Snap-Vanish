export const GESTURE_TYPES = Object.freeze({
  FINGER_SNAP: 'FINGER_SNAP',
  BOTH_HANDS_RAISED: 'BOTH_HANDS_RAISED'
});

const KNOWN_GESTURES = new Set(Object.values(GESTURE_TYPES));

export function createGestureRouter({
  onSnap = () => {},
  onHandsRaised = () => {},
  snapCooldownMs = 300,
  handsCooldownMs = 1500,
  now = () => Date.now(),
  onLog = () => {}
} = {}) {
  const lastAcceptedAt = new Map();
  const counters = {
    [GESTURE_TYPES.FINGER_SNAP]: 0,
    [GESTURE_TYPES.BOTH_HANDS_RAISED]: 0
  };
  const rejected = {
    [GESTURE_TYPES.FINGER_SNAP]: 0,
    [GESTURE_TYPES.BOTH_HANDS_RAISED]: 0
  };

  function reportHandlerFailure(gesture, error) {
    try {
      onLog({
        message: `Gesture handler failed for ${gesture}: ${error.message || error}`,
        level: 'warning'
      });
    } catch {
      // Logging must not break routing.
    }
  }

  function route(event = {}) {
    const gesture = event.type;
    if (!KNOWN_GESTURES.has(gesture)) {
      return { accepted: false, reason: 'unknown-gesture', gesture: gesture || null };
    }
    const timestamp = Number.isFinite(event.timestamp) ? event.timestamp : now();
    const cooldown = gesture === GESTURE_TYPES.FINGER_SNAP ? snapCooldownMs : handsCooldownMs;
    const last = lastAcceptedAt.has(gesture) ? lastAcceptedAt.get(gesture) : -Infinity;
    if (timestamp - last < cooldown) {
      rejected[gesture] += 1;
      return { accepted: false, reason: 'cooldown', gesture, timestamp };
    }

    lastAcceptedAt.set(gesture, timestamp);
    counters[gesture] += 1;
    const normalized = { ...event, type: gesture, timestamp };
    try {
      const result =
        gesture === GESTURE_TYPES.FINGER_SNAP ? onSnap(normalized) : onHandsRaised(normalized);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => reportHandlerFailure(gesture, error));
      }
      return { accepted: true, gesture, timestamp, result };
    } catch (error) {
      reportHandlerFailure(gesture, error);
      return { accepted: false, reason: 'handler-error', gesture, timestamp, error };
    }
  }

  function reset() {
    lastAcceptedAt.clear();
  }

  function getDebug() {
    return {
      counters: { ...counters },
      rejected: { ...rejected },
      lastAcceptedAt: Object.fromEntries(lastAcceptedAt)
    };
  }

  return { route, reset, getDebug };
}
