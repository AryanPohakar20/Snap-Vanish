export const BASE_STATES = Object.freeze({
  LIVE: 'LIVE',
  VANISHED: 'VANISHED'
});

export const OVERRIDE_STATES = Object.freeze({
  MEME: 'MEME'
});

export function createEffectStateController({
  getBaseState = () => BASE_STATES.LIVE,
  isMemeActive = () => false,
  startMeme = async () => ({ ok: false, reason: 'not-configured' }),
  stopMeme = () => false,
  toggleBase = async () => ({ ok: false, reason: 'not-configured' }),
  onLog = () => {}
} = {}) {
  let queue = Promise.resolve();
  let disposed = false;

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  function log(message, level = 'info') {
    try {
      onLog({ message, level });
    } catch {
      // Logging must not break state transitions.
    }
  }

  function currentState() {
    const memeActive = Boolean(isMemeActive());
    return {
      base: getBaseState(),
      override: memeActive ? OVERRIDE_STATES.MEME : null,
      memeActive
    };
  }

  function cancelMeme(reason = 'manual') {
    if (disposed) return false;
    const wasActive = Boolean(isMemeActive());
    if (wasActive) {
      try {
        stopMeme(reason);
      } catch (error) {
        log(`Meme stop failed (${reason}): ${error.message || error}`, 'warning');
      }
    }
    return wasActive;
  }

  function handleSnap(event = {}) {
    return enqueue(async () => {
      if (disposed) return { gesture: 'FINGER_SNAP', accepted: false, reason: 'disposed' };
      const memeWasActive = cancelMeme('finger-snap');
      if (memeWasActive) {
        log('Finger snap cancelled the Absolute Cinema override.');
      }
      const baseResult = await toggleBase({
        source: event.source || 'gesture-snap',
        timestamp: event.timestamp
      });
      log(
        `Finger snap toggled the base camera state (${baseResult && baseResult.ok ? 'ok' : (baseResult && baseResult.reason) || 'unknown'}).`
      );
      return {
        gesture: 'FINGER_SNAP',
        accepted: true,
        memeCancelled: memeWasActive,
        baseResult,
        state: currentState()
      };
    });
  }

  function handleHandsRaised(event = {}) {
    return enqueue(async () => {
      if (disposed) {
        return { gesture: 'BOTH_HANDS_RAISED', accepted: false, reason: 'disposed' };
      }
      const restarted = Boolean(isMemeActive());
      const memeResult = await startMeme({
        source: event.source || 'gesture-hands-up',
        timestamp: event.timestamp,
        restarted
      });
      log(
        `Both-hands-raised gesture ${restarted ? 'restarted' : 'started'} the Absolute Cinema override.`
      );
      return {
        gesture: 'BOTH_HANDS_RAISED',
        accepted: true,
        restarted,
        memeResult,
        state: currentState()
      };
    });
  }

  function dispose() {
    cancelMeme('dispose');
    disposed = true;
  }

  return {
    handleSnap,
    handleHandsRaised,
    cancelMeme,
    getState: currentState,
    dispose
  };
}
