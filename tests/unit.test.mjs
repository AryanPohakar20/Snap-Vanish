import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SETTINGS, sanitizeSettings, loadSettings, saveSettings } from '../lib/settings.js';
import { MSG, detectSiteFromUrl, isSupportedUrl } from '../lib/messages.js';
import { thresholdsForSensitivity, TransientGate } from '../audio/audio-analyzer.js';
import { MuteController } from '../audio/mute-controller.js';
import { StateMachine, STATES, UI_STATES } from '../effects/state-machine.js';
import { SnapDetector, sensitivityToThresholds } from '../vision/snap-detector.js';
import { HandsUpDetector } from '../vision/hands-up-detector.js';
import { createGestureRouter } from '../content/gesture-router.js';
import {
  BASE_STATES,
  OVERRIDE_STATES,
  createEffectStateController
} from '../effects/effect-state-controller.js';
import {
  ABSOLUTE_CINEMA_CYCLE_MS,
  createAbsoluteCinemaController
} from '../content/absolute-cinema/controller.js';

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    async get(key) {
      if (typeof key === 'string') return { [key]: data[key] };
      if (Array.isArray(key)) {
        return Object.fromEntries(key.map((name) => [name, data[name]]));
      }
      return { ...data };
    },
    async set(values) {
      Object.assign(data, values);
    },
    async remove(key) {
      for (const name of Array.isArray(key) ? key : [key]) delete data[name];
    }
  };
}

test('default settings are sanitized and complete', () => {
  const settings = sanitizeSettings({});
  assert.deepEqual(settings, DEFAULT_SETTINGS);
  assert.equal(settings.enabled, true);
  assert.equal(settings.sensitivity, 55);
});

test('settings clamp numbers and reject invalid directions', () => {
  const low = sanitizeSettings({ sensitivity: -20, dustDuration: 10, dustDirection: 'sideways' });
  assert.equal(low.sensitivity, 0);
  assert.equal(low.dustDuration, 600);
  assert.equal(low.dustDirection, DEFAULT_SETTINGS.dustDirection);

  const high = sanitizeSettings({ sensitivity: 900, dustDuration: 99999, dustDirection: 'up' });
  assert.equal(high.sensitivity, 100);
  assert.equal(high.dustDuration, 4000);
  assert.equal(high.dustDirection, 'up');

  const rounded = sanitizeSettings({ sensitivity: 42.7, dustDuration: 1500.6 });
  assert.equal(rounded.sensitivity, 43);
  assert.equal(rounded.dustDuration, 1501);
});

test('settings load and save through a storage shim', async () => {
  const storage = memoryStorage();
  const saved = await saveSettings({ sensitivity: 73, dustDirection: 'left' }, storage);
  assert.equal(saved.sensitivity, 73);
  assert.equal(saved.dustDirection, 'left');

  const loaded = await loadSettings(storage);
  assert.equal(loaded.sensitivity, 73);
  assert.equal(loaded.dustDirection, 'left');
  assert.equal(loaded.audioConfirmation, DEFAULT_SETTINGS.audioConfirmation);
});

test('site detection recognizes supported meeting hosts only', () => {
  assert.equal(detectSiteFromUrl('https://meet.google.com/abc-defg-hij').id, 'meet');
  assert.equal(detectSiteFromUrl('https://teams.microsoft.com/l/meetup-join/x').id, 'teams');
  assert.equal(detectSiteFromUrl('https://teams.live.com/meet/123').id, 'teams');
  assert.equal(detectSiteFromUrl('https://us05web.zoom.us/j/123').id, 'zoom');
  assert.equal(detectSiteFromUrl('https://zoom.us/j/123').webClientLikely, true);
  assert.equal(detectSiteFromUrl('https://zoom.us/pricing').webClientLikely, false);
  assert.equal(detectSiteFromUrl('https://example.com/'), null);
  assert.equal(detectSiteFromUrl('not a url'), null);
  assert.equal(isSupportedUrl('https://meet.google.com/'), true);
  assert.equal(isSupportedUrl('https://example.com/'), false);
  assert.equal(MSG.PREVIEW_READY, 'PREVIEW_READY');
});

test('audio sensitivity lowers thresholds as it rises', () => {
  const low = thresholdsForSensitivity(0);
  const medium = thresholdsForSensitivity(55);
  const high = thresholdsForSensitivity(100);

  assert.ok(low.minPeak > medium.minPeak && medium.minPeak > high.minPeak);
  assert.ok(low.minRms > medium.minRms && medium.minRms > high.minRms);
  assert.ok(low.minHighRatio > medium.minHighRatio && medium.minHighRatio > high.minHighRatio);
  assert.ok(low.refractoryMs > medium.refractoryMs && medium.refractoryMs > high.refractoryMs);
  assert.equal(medium.refractoryMs, 90);
});

test('transient gate detects one onset per refractory window', () => {
  const gate = new TransientGate({ sensitivity: 55 });
  const first = gate.process({ peak: 0.5, rms: 0.1, highRatio: 0.5, timeMs: 1000 });
  assert.ok(first);
  assert.ok(first.strength > 0);
  assert.equal(gate.process({ peak: 0.5, rms: 0.1, highRatio: 0.5, timeMs: 1010 }), null);
  const later = gate.process({ peak: 0.5, rms: 0.1, highRatio: 0.5, timeMs: 1200 });
  assert.ok(later);
});

test('transient gate follows live sensitivity updates', () => {
  const gate = new TransientGate({ sensitivity: 0 });
  const quiet = { peak: 0.04, rms: 0.01, highRatio: 0.4, timeMs: 1000 };
  assert.equal(gate.process(quiet), null);

  gate.setSensitivity(100);
  assert.ok(gate.process({ ...quiet, timeMs: 2000 }));
});

test('mute controller mutes and restores only when it owns the change', () => {
  let muted = false;
  const controller = new MuteController({
    getMuted: () => muted,
    setMuted: (next) => {
      muted = Boolean(next);
      return true;
    }
  });

  const vanish = controller.beginVanish();
  assert.equal(vanish.action, 'muted-for-vanish');
  assert.equal(vanish.weMuted, true);
  assert.equal(muted, true);

  const reappear = controller.beginReappear();
  assert.equal(reappear.restored, true);
  assert.equal(reappear.action, 'restored-user-mic');
  assert.equal(muted, false);
});

test('mute controller respects manual interaction while vanished', () => {
  let muted = false;
  const controller = new MuteController({
    getMuted: () => muted,
    setMuted: (next) => {
      muted = Boolean(next);
      return true;
    }
  });

  controller.beginVanish();
  controller.markUserMicInteraction();
  const reappear = controller.beginReappear();

  assert.equal(reappear.shouldRestore, false);
  assert.equal(reappear.restored, false);
  assert.equal(reappear.action, 'kept-muted-manual-or-override');
  assert.equal(muted, true);
});

test('mute controller detects outside changes and keeps user state', () => {
  let muted = false;
  const controller = new MuteController({
    getMuted: () => muted,
    setMuted: (next) => {
      muted = Boolean(next);
      return true;
    }
  });

  controller.beginVanish();
  muted = false;
  const observed = controller.observe(false);
  assert.equal(observed.override, true);

  const reappear = controller.beginReappear();
  assert.equal(reappear.shouldRestore, false);
  assert.equal(muted, false);
  assert.equal(reappear.action, 'kept-muted-manual-or-override');
});

test('mute controller leaves an already muted user alone', () => {
  let muted = true;
  const controller = new MuteController({
    getMuted: () => muted,
    setMuted: (next) => {
      muted = Boolean(next);
      return true;
    }
  });

  assert.equal(controller.beginVanish().action, 'already-muted');
  assert.equal(muted, true);
  assert.equal(controller.beginReappear().action, 'stayed-user-muted');
  assert.equal(muted, true);
});

test('state machine runs the full vanish and return cycle', () => {
  const machine = new StateMachine({ duration: 1000, cooldown: 500 });
  assert.equal(machine.state, STATES.VISIBLE);
  assert.equal(UI_STATES[machine.state], 'ready');

  const vanish = machine.requestVanish(0);
  assert.equal(vanish.accepted, true);
  assert.equal(machine.state, STATES.DISINTEGRATING);
  assert.equal(machine.update(999).changed, false);
  assert.equal(machine.update(1000).state, STATES.VANISHED);

  const reappear = machine.requestReappear(1000);
  assert.equal(reappear.accepted, true);
  assert.equal(machine.state, STATES.REASSEMBLING);
  assert.equal(machine.update(2000).state, STATES.VISIBLE);

  const blocked = machine.requestVanish(2001);
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reason, 'cooldown');
  assert.equal(machine.requestVanish(2500).accepted, true);
});

test('state machine handles enable, disable and error recovery', () => {
  const machine = new StateMachine({ duration: 500, cooldown: 100 });
  machine.setEnabled(false);
  assert.equal(machine.state, STATES.DISABLED);
  machine.setEnabled(true);
  assert.equal(machine.state, STATES.VISIBLE);

  machine.setError('test');
  assert.equal(machine.state, STATES.ERROR);
  assert.equal(machine.dissolveAmount(), 0);
  machine.forceVisible('recover');
  assert.equal(machine.state, STATES.VISIBLE);
});

test('snap detector sensitivity thresholds are monotonic', () => {
  const low = sensitivityToThresholds(0);
  const high = sensitivityToThresholds(100);

  assert.ok(low.closeThreshold > high.closeThreshold);
  assert.ok(low.separationDelta > high.separationDelta);
  assert.ok(low.speedThreshold > high.speedThreshold);
  assert.ok(low.confidenceThreshold > high.confidenceThreshold);
  assert.ok(low.cooldownMs > high.cooldownMs);
});

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeout(fn, delay) {
      const id = nextId++;
      tasks.set(id, { at: now + Math.max(0, delay), fn });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    advance(ms) {
      now += Math.max(0, ms);
      let ran = true;
      while (ran) {
        ran = false;
        const due = [...tasks.entries()]
          .filter(([, task]) => task.at <= now)
          .sort((a, b) => a[1].at - b[1].at);
        for (const [id, task] of due) {
          if (!tasks.has(id)) continue;
          tasks.delete(id);
          task.fn();
          ran = true;
        }
      }
    }
  };
}

test('absolute cinema controller expires once after the configured cycle', () => {
  const clock = fakeClock();
  const stops = [];
  const controller = createAbsoluteCinemaController({
    duration: ABSOLUTE_CINEMA_CYCLE_MS,
    onStop: (event) => stops.push(event),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout
  });

  const started = controller.start();
  assert.equal(started.restarted, false);
  assert.equal(controller.isActive(), true);
  clock.advance(ABSOLUTE_CINEMA_CYCLE_MS - 1);
  assert.equal(controller.isActive(), true);
  assert.equal(stops.length, 0);
  clock.advance(1);
  assert.equal(controller.isActive(), false);
  assert.deepEqual(stops, [{ reason: 'expired' }]);
});

test('absolute cinema repeated activation restarts the single timer', () => {
  const clock = fakeClock();
  const stops = [];
  const controller = createAbsoluteCinemaController({
    duration: ABSOLUTE_CINEMA_CYCLE_MS,
    onStop: (event) => stops.push(event),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout
  });

  controller.start();
  clock.advance(3000);
  const restarted = controller.start();
  assert.equal(restarted.restarted, true);
  clock.advance(3000);
  assert.equal(controller.isActive(), true);
  assert.equal(stops.length, 0);
  clock.advance(2000);
  assert.equal(controller.isActive(), false);
  assert.equal(stops.length, 1);
  clock.advance(10000);
  assert.equal(stops.length, 1);
});

test('absolute cinema cancel and dispose prevent stale expiry callbacks', () => {
  const clock = fakeClock();
  const stops = [];
  const controller = createAbsoluteCinemaController({
    duration: 1000,
    onStop: (event) => stops.push(event),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout
  });

  controller.start();
  clock.advance(400);
  assert.equal(controller.cancel(), true);
  assert.equal(controller.isActive(), false);
  controller.start();
  clock.advance(400);
  controller.dispose();
  clock.advance(5000);
  assert.equal(controller.isActive(), false);
  assert.equal(stops.length, 0);
});

test('absolute cinema manual stop only fires while active', () => {
  const clock = fakeClock();
  const stops = [];
  const controller = createAbsoluteCinemaController({
    duration: 1000,
    onStop: (event) => stops.push(event),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout
  });

  assert.equal(controller.stop('manual').wasActive, false);
  assert.equal(stops.length, 0);
  controller.start();
  assert.equal(controller.stop('manual').wasActive, true);
  assert.deepEqual(stops, [{ reason: 'manual' }]);
  clock.advance(2000);
  assert.equal(stops.length, 1);
});

function makeHand(x, y, label = 'Left', score = 0.9) {
  const landmarks = Array.from({ length: 21 }, () => ({ x, y, z: 0 }));
  landmarks[0] = { x, y, z: 0 };
  return {
    landmarks,
    handedness: { categoryName: label, score },
    confidence: score
  };
}

function raisedHands(y = 0.45) {
  return [makeHand(0.3, y, 'Left'), makeHand(0.7, y, 'Right')];
}

function loweredHands() {
  return [makeHand(0.3, 0.75, 'Left'), makeHand(0.7, 0.75, 'Right')];
}

function countTriggers(detector, frames) {
  let count = 0;
  for (const frame of frames) {
    if (detector.update(frame.hands, frame.t).triggered) count += 1;
  }
  return count;
}

test('hands-up detector triggers with face-level wrists held 400 ms', () => {
  const detector = new HandsUpDetector({ cooldownMs: 0 });
  const raised = raisedHands(0.45);
  let triggered = 0;
  for (let t = 0; t <= 400; t += 30) {
    if (detector.update(raised, t).triggered) triggered += 1;
  }
  assert.equal(triggered, 1);
  assert.equal(detector.active, true);
});

test('hands-up detector does not trigger with one raised hand', () => {
  const detector = new HandsUpDetector({ cooldownMs: 0 });
  const [left] = raisedHands(0.45);
  let triggered = 0;
  for (let t = 0; t <= 1000; t += 30) {
    if (detector.update([left], t).triggered) triggered += 1;
  }
  assert.equal(triggered, 0);
  assert.equal(detector.active, false);
});

test('hands-up detector tolerates a short one-hand dropout without resetting', () => {
  const detector = new HandsUpDetector({ cooldownMs: 0 });
  const raised = raisedHands(0.45);
  const [left] = raised;
  let t = 0;
  for (; t < 200; t += 30) detector.update(raised, t);
  for (let frame = 0; frame < 2; frame += 1, t += 30) {
    assert.equal(detector.update([left], t).triggered, false);
  }
  let triggered = 0;
  for (; t <= 520; t += 30) {
    if (detector.update(raised, t).triggered) triggered += 1;
  }
  assert.equal(triggered, 1);
  assert.equal(detector.triggerCount, 1);
});

test('hands-up detector re-arms after hands leave the frame (B1 regression)', () => {
  const detector = new HandsUpDetector({ cooldownMs: 0 });
  const raised = raisedHands(0.45);
  assert.equal(countTriggers(detector, Array.from({ length: 14 }, (_, i) => ({
    t: i * 30,
    hands: raised
  }))), 1);
  assert.equal(detector.active, true);

  countTriggers(detector, Array.from({ length: 24 }, (_, i) => ({
    t: 420 + i * 30,
    hands: []
  })));
  assert.equal(detector.active, false);

  assert.equal(countTriggers(detector, Array.from({ length: 14 }, (_, i) => ({
    t: 1150 + i * 30,
    hands: raised
  }))), 1);
  assert.equal(detector.triggerCount, 2);
});

test('hands-up detector holding hands up produces exactly one trigger', () => {
  const detector = new HandsUpDetector({ cooldownMs: 0 });
  const raised = raisedHands(0.45);
  let triggered = 0;
  for (let t = 0; t <= 2500; t += 30) {
    if (detector.update(raised, t).triggered) triggered += 1;
  }
  assert.equal(triggered, 1);
  assert.equal(detector.triggerCount, 1);
});

test('hands-up detector respects the activation cooldown after re-arming', () => {
  const detector = new HandsUpDetector({ cooldownMs: 1500 });
  const raised = raisedHands(0.45);
  const lowered = loweredHands();
  let triggered = 0;
  let t = 0;
  for (; t <= 400; t += 30) {
    if (detector.update(raised, t).triggered) triggered += 1;
  }
  assert.equal(triggered, 1);
  for (; t <= 800; t += 30) detector.update(lowered, t);
  assert.equal(detector.active, false);

  let triggeredDuringCooldown = 0;
  for (; t <= 1200; t += 30) {
    if (detector.update(raised, t).triggered) triggeredDuringCooldown += 1;
  }
  assert.equal(triggeredDuringCooldown, 0);

  for (; t <= 2100; t += 30) {
    if (detector.update(raised, t).triggered) triggered += 1;
  }
  assert.equal(triggered, 2);
  assert.equal(detector.triggerCount, 2);
});

test('hands-up detector requires two distinct hands', () => {
  const detector = new HandsUpDetector({ cooldownMs: 0 });
  const left = makeHand(0.4, 0.2, 'Left');
  const right = makeHand(0.7, 0.2, 'Right');
  const sameSpot = makeHand(0.4, 0.2, 'Right');

  assert.equal(detector.update([left], 0).triggered, false);
  assert.equal(detector.update([left, sameSpot], 30).triggered, false);
  let triggered = 0;
  for (let t = 60; t <= 420; t += 30) {
    if (detector.update([left, right], t).triggered) triggered += 1;
  }
  assert.equal(triggered, 1);
});

const SNAP_HAND_SCALE = 0.15;

function makeSnapLandmarks(tipX = 0.5, pinch = 0.15) {
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.6, z: 0 }));
  landmarks[0] = { x: 0.5, y: 0.75, z: 0 };
  landmarks[5] = { x: 0.5, y: 0.6, z: 0 };
  landmarks[9] = { x: 0.5, y: 0.6, z: 0 };
  landmarks[10] = { x: 0.5, y: 0.55, z: 0 };
  landmarks[12] = { x: tipX, y: 0.5, z: 0 };
  landmarks[4] = { x: tipX - pinch * SNAP_HAND_SCALE, y: 0.5, z: 0 };
  return landmarks;
}

function snapFrames(start = 10000, { prepFrames = 8, releaseFrames = 5, dt = 30 } = {}) {
  const frames = [];
  let t = start;
  for (let i = 0; i < prepFrames; i += 1) {
    frames.push({ t, landmarks: makeSnapLandmarks(0.5, 0.15) });
    t += dt;
  }
  for (let i = 0; i < releaseFrames; i += 1) {
    const k = (i + 1) / releaseFrames;
    frames.push({
      t,
      landmarks: makeSnapLandmarks(0.5 + 0.15 * k, 0.15 + 0.5 * k)
    });
    t += dt;
  }
  return frames;
}

function feedFrames(detector, frames) {
  let last = null;
  let confirmed = 0;
  for (const frame of frames) {
    last = detector.update(frame.landmarks, frame.t);
    if (last.confirmed) confirmed += 1;
  }
  return { last, confirmed };
}

test('snap detector confirms a visual flick when audio arrives 100-250 ms later', () => {
  const detector = new SnapDetector({ sensitivity: 75, audioConfirmation: true });
  const frames = snapFrames();
  feedFrames(detector, frames);
  assert.ok(detector.pendingCandidate, 'visual candidate should be pending');

  const lastVisual = frames[frames.length - 1].t;
  const confirmed = detector.addAudioTransient(lastVisual + 150, 0.8, { source: 'test' });
  assert.ok(confirmed && confirmed.confirmed);
  assert.equal(confirmed.reason, 'confirmed-snap');
  assert.equal(detector.pendingCandidate, null);
  assert.equal(detector.audioTransients.length, 0);
  assert.equal(detector.lastTriggerAt, lastVisual + 150);
});

test('snap detector confirms when audio arrives before the visual candidate', () => {
  const detector = new SnapDetector({ sensitivity: 75, audioConfirmation: true });
  detector.addAudioTransient(10150, 0.8, { source: 'test' });
  const { confirmed } = feedFrames(detector, snapFrames());
  assert.equal(confirmed, 1);
  assert.ok(detector.lastConfirmed);
  assert.equal(detector.lastConfirmed.reason, 'confirmed-snap');
});

test('snap detector ignores audio without visual motion', () => {
  const detector = new SnapDetector({ sensitivity: 75, audioConfirmation: true });
  assert.equal(detector.addAudioTransient(10000, 0.9, { source: 'test' }), null);

  let confirmed = 0;
  for (let t = 10000; t <= 10800; t += 30) {
    if (detector.update(makeSnapLandmarks(0.5, 0.15), t).confirmed) confirmed += 1;
  }
  assert.equal(confirmed, 0);
});

test('snap detector never confirms visual-only flick while audio confirmation is on', () => {
  const detector = new SnapDetector({ sensitivity: 75, audioConfirmation: true });
  const { confirmed } = feedFrames(detector, snapFrames());
  assert.equal(confirmed, 0);
  assert.ok(detector.pendingCandidate);
  assert.equal(detector.lastConfirmed, null);
});

test('snap detector rejects fingers held together', () => {
  const detector = new SnapDetector({ sensitivity: 75, audioConfirmation: false });
  let confirmed = 0;
  for (let t = 10000; t <= 10800; t += 30) {
    if (detector.update(makeSnapLandmarks(0.5, 0.15), t).confirmed) confirmed += 1;
  }
  assert.equal(confirmed, 0);
});

test('snap detector consumes each physical snap once inside the cooldown', () => {
  const detector = new SnapDetector({ sensitivity: 75, audioConfirmation: true });
  const firstFrames = snapFrames();
  feedFrames(detector, firstFrames);
  const firstVisual = firstFrames[firstFrames.length - 1].t;
  const first = detector.addAudioTransient(firstVisual + 150, 0.8, { source: 'test' });
  assert.ok(first && first.confirmed);

  const secondFrames = snapFrames(firstVisual + 500);
  feedFrames(detector, secondFrames);
  const secondVisual = secondFrames[secondFrames.length - 1].t;
  const second = detector.addAudioTransient(secondVisual + 150, 0.8, { source: 'test' });
  assert.equal(second, null);
  assert.equal(detector.lastConfirmed, first);
});

test('gesture router rejects repeated events inside the cooldown window', () => {
  const accepted = [];
  const router = createGestureRouter({
    onSnap: (event) => accepted.push(event.type),
    onHandsRaised: (event) => accepted.push(event.type),
    snapCooldownMs: 300,
    handsCooldownMs: 1500
  });

  assert.equal(router.route({ type: 'FINGER_SNAP', timestamp: 1000 }).accepted, true);
  assert.equal(router.route({ type: 'FINGER_SNAP', timestamp: 1100 }).accepted, false);
  assert.equal(router.route({ type: 'FINGER_SNAP', timestamp: 1301 }).accepted, true);
  assert.equal(router.route({ type: 'BOTH_HANDS_RAISED', timestamp: 2000 }).accepted, true);
  assert.equal(router.route({ type: 'BOTH_HANDS_RAISED', timestamp: 3000 }).accepted, false);
  assert.equal(router.route({ type: 'BOTH_HANDS_RAISED', timestamp: 3500 }).accepted, true);
  assert.equal(router.route({ type: 'UNKNOWN', timestamp: 4000 }).accepted, false);
  assert.deepEqual(accepted, ['FINGER_SNAP', 'FINGER_SNAP', 'BOTH_HANDS_RAISED', 'BOTH_HANDS_RAISED']);
});

function gestureHarness() {
  const clock = fakeClock();
  let base = BASE_STATES.LIVE;
  let startCount = 0;
  const stopReasons = [];
  const meme = createAbsoluteCinemaController({
    duration: ABSOLUTE_CINEMA_CYCLE_MS,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout
  });
  const controller = createEffectStateController({
    getBaseState: () => base,
    isMemeActive: () => meme.isActive(),
    startMeme: async () => {
      startCount += 1;
      return meme.start();
    },
    stopMeme: (reason) => {
      const result = meme.stop(reason);
      if (result.wasActive) stopReasons.push(reason);
      return result.wasActive;
    },
    toggleBase: async () => {
      base = base === BASE_STATES.LIVE ? BASE_STATES.VANISHED : BASE_STATES.LIVE;
      return { ok: true, state: base };
    }
  });
  return {
    clock,
    meme,
    controller,
    stopReasons,
    getBase: () => base,
    getStartCount: () => startCount
  };
}

test('effect controller runs LIVE to MEME and restores LIVE after five seconds', async () => {
  const harness = gestureHarness();
  await harness.controller.handleHandsRaised({ timestamp: 0 });
  assert.equal(harness.getBase(), BASE_STATES.LIVE);
  assert.equal(harness.meme.isActive(), true);
  assert.equal(harness.controller.getState().override, OVERRIDE_STATES.MEME);

  harness.clock.advance(ABSOLUTE_CINEMA_CYCLE_MS - 1);
  assert.equal(harness.meme.isActive(), true);
  harness.clock.advance(1);
  assert.equal(harness.meme.isActive(), false);
  assert.equal(harness.getBase(), BASE_STATES.LIVE);
  assert.equal(harness.controller.getState().override, null);
});

test('effect controller preserves VANISHED underneath MEME and after expiry', async () => {
  const harness = gestureHarness();
  await harness.controller.handleSnap({ timestamp: 0 });
  assert.equal(harness.getBase(), BASE_STATES.VANISHED);

  await harness.controller.handleHandsRaised({ timestamp: 10 });
  assert.equal(harness.meme.isActive(), true);
  assert.equal(harness.getBase(), BASE_STATES.VANISHED);

  harness.clock.advance(ABSOLUTE_CINEMA_CYCLE_MS);
  assert.equal(harness.meme.isActive(), false);
  assert.equal(harness.getBase(), BASE_STATES.VANISHED);
});

test('effect controller restarts the meme timer on repeated hands-up', async () => {
  const harness = gestureHarness();
  await harness.controller.handleHandsRaised({ timestamp: 0 });
  harness.clock.advance(3000);
  const restarted = await harness.controller.handleHandsRaised({ timestamp: 3000 });
  assert.equal(restarted.restarted, true);
  assert.equal(harness.getStartCount(), 2);

  harness.clock.advance(3000);
  assert.equal(harness.meme.isActive(), true);
  harness.clock.advance(2000);
  assert.equal(harness.meme.isActive(), false);
});

test('effect controller cancels MEME on snap and toggles the underlying base state', async () => {
  const harness = gestureHarness();
  await harness.controller.handleHandsRaised({ timestamp: 0 });
  assert.equal(harness.meme.isActive(), true);

  const firstSnap = await harness.controller.handleSnap({ timestamp: 1000 });
  assert.equal(firstSnap.memeCancelled, true);
  assert.equal(harness.meme.isActive(), false);
  assert.equal(harness.getBase(), BASE_STATES.VANISHED);
  assert.ok(harness.stopReasons.includes('finger-snap'));

  await harness.controller.handleHandsRaised({ timestamp: 2000 });
  assert.equal(harness.meme.isActive(), true);
  const secondSnap = await harness.controller.handleSnap({ timestamp: 3000 });
  assert.equal(secondSnap.memeCancelled, true);
  assert.equal(harness.meme.isActive(), false);
  assert.equal(harness.getBase(), BASE_STATES.LIVE);
});
