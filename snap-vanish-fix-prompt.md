# Fix prompt — Snap Vanish gesture detection (paste into Claude Code in the repo root)

You are fixing gesture detection in the existing Snap Vanish Chrome extension (Manifest V3). The repo has already been audited; the findings below were reproduced by running the real `SnapDetector` and `HandsUpDetector` against synthetic landmark streams. Work in the existing source, make the smallest safe changes, and do not refactor unrelated code.

## Hard constraints
- Reuse the existing `HandTracker`, `SnapDetector`, `HandsUpDetector`, `AudioAnalyzer`/worklet, `gesture-router.js`, `effect-state-controller.js`. Do NOT add a second MediaPipe instance, audio analyzer/worklet, camera stream, render loop or timer owner.
- Do NOT touch the Absolute Cinema renderer or its orientation (`drawAbsoluteCinema` in `content/meeting-adapter.js` pre-mirrors on purpose). The meme/timer/router/controller path is correct: it is the same path the popup button uses, and `node tests/unit.test.mjs` passes 26/26.
- Do NOT "fix" by only lowering thresholds until false positives appear. Keep the existing `FINGER_SNAP` / `BOTH_HANDS_RAISED` event names and the Router → EffectStateController contract.
- `content/content.js` is a build output of `content/content-src.js` (esbuild). After editing anything it imports, run `npm run build` so the bundle is regenerated. `vision/*.js` and `content/pipeline.js` are loaded by the vision iframe directly (not bundled).
- Diagnostics must be dev-only (gate on `settings.showDebugOverlay`), sampled or event-based, never per-frame console spam.

## Confirmed root causes

### B1 (confirmed bug): hands-up detector latches and never rearms — `vision/hands-up-detector.js`
After the first trigger `active` stays `true`. It only clears when `releaseFrames >= 3`, and `releaseFrames` only increments when reason is `both-lowered`, which needs TWO confidently tracked hands with both wrists at `y >= 0.45`. If the hands leave the frame (the normal way to lower them), reason becomes `waiting-for-two-hands`, `releaseFrames` resets to 0, and the detector stays latched, so the next raise is silently ignored (`!this.active` is false). Reproduced: of 4 realistic lowering patterns, only a slow, fully tracked lowering rearms; the other 3 produce exactly 1 trigger across two raises.

### B2 (confirmed): thresholds do not match real framing — same file
`raiseThreshold: 0.35` on wrist Y means wrists must be in the top third of the frame. With wrists at y=0.40 or 0.50 (hands at face level, normal on a laptop webcam) the trigger rate is 0%.

### B3 (confirmed): brittle consecutive-frame qualification — same file
`consecutiveFrames: 8` resets to 0 on any non-qualifying frame (one hand dropped for a frame, or a between-thresholds frame). At wrist y=0.30: 100% trigger with perfect tracking, but 51% at 10% per-hand dropout / 8 fps and 4% at 25% dropout.

### A1 (confirmed fragility): snap audio confirmation is order/latency dependent — `vision/snap-detector.js` + `content/pipeline.js`
`update()` evaluates the visual candidate only on the frames where the flick is visible and calls `findMatchingTransient(now)` at that instant. If the audio transient has not reached `addAudioTransient()` yet (path: worklet → offscreen.js → background service worker → content script → iframe `postMessage`), the result is `awaiting-audio-confirmation` and the candidate is dropped. Nothing re-checks when the audio arrives. Simulation (visual flick fully detectable): audio arriving ≤30 ms before the evaluated frame → 95–100%; arriving ~120 ms late → 0–25%; ~250 ms late → 0%.

### A2 (probable, must be measured): effective vision frame rate is low
The frame path is adapter (MAIN world, 33 ms tick, ONE frame in flight) → content script → iframe → segmentation + hands + WebGL render → `createImageBitmap` → back to content script → back to adapter. Hand detection is additionally throttled to ≥50 ms (≥70 ms while VANISHED). Simulation: visual-only snap detection is ~100% at ≥12 fps but only 65–77% at 8 fps. The real fps has never been measured; add diagnostics first (step 0).

### A3: snap speed feature is single-interval — `snap-detector.js`
`tipSpeed` is computed only from the last two samples, so at low/uneven fps a real flick can fall in a sample pair that averages the speed down, or after the peak.

Ruled out (do not spend time here): `numHands` is already 2; MediaPipe timestamps are strictly increasing; event names match across detector → pipeline → iframe → router → controller; bundle is current; meme timer lives in the page, not the service worker.

## Work plan (do in order; run unit tests after each step)

### Step 0 — diagnostics (dev-only)
In `content/pipeline.js` add counters surfaced through the existing `getStatus()` / `debugSummary()` (content-src.js `debugSummary`):
- `visionFps` (frames processed per second, rolling 2 s) and `handDetectFps`.
- Hands-up: handCount, wristHeights, qualifying dwell ms, `active`, last reason, trigger count.
- Snap: last reason (`snap-detector` already returns it), pinch, tipSpeed, and `pendingCandidate` state.
- Audio: `audioArrivalLagMs = Date.now() - transient.time` measured in `addAudioTransient`, plus count of transients with no visual candidate and candidates with no audio.
- Router: accepted/rejected counters (`gestureRouter.getDebug()` already exists).
Log to console only on events (trigger, reject reason change), max ~2 Hz.

### Step 1 — hands-up detector (`vision/hands-up-detector.js`)
1. Replace the frame-count qualification with time-based dwell: new options `raiseThreshold: 0.50`, `releaseThreshold: 0.62` (always > raise), `dwellMs: 300`, `graceMs: 250`. A frame is "raised" if both distinct, confident hands have wrist `y <= raiseThreshold`.
2. Hold, don't reset, on brief losses: `waiting-for-two-hands`, `between-thresholds` and `low-confidence` frames keep the dwell timer paused for up to `graceMs`; only reset when grace is exceeded or the reason is `both-lowered`.
3. Fix the latch (B1): while `active`, rearm when EITHER (a) both hands are tracked and both wrists `>= releaseThreshold` for `releaseMs: 200`, OR (b) fewer than two raised hands have been seen continuously for `rearmAbsentMs: 600` (hands left frame / dropped / one hand only). Keep the existing cooldown (1500 ms) and the router cooldown (1500 ms).
4. Keep `minWristSeparation`, `minConfidence`, `requiredHands`; keep the return shape of `update()` (add fields, don't remove) so `pipeline.js`, preview and tests keep working. Use the frame `timestamp` argument for all timing (not frame counts).
5. Do not describe this as shoulder-relative; it is frame-relative wrist height. Make thresholds overridable through the existing `options.handsUp` constructor path in `pipeline.js`.

### Step 2 — snap detector confirmation (`vision/snap-detector.js`, `content/pipeline.js`)
1. Make audio/visual confirmation order-independent. When `update()` produces a valid visual candidate (all existing checks pass: preparation, separation, sharpness, speed, no-wave), and audio confirmation is on but no matching transient exists yet, store `this.pendingCandidate = { candidate, visualAt: now, expiresAt: now + 450 }` instead of discarding it. In `addAudioTransient(time, strength)`, if a pending candidate exists and `time` is within the match window of `visualAt`, confirm it (apply the same confidence formula, `confidenceThreshold`, `cooldownMs`, `forceCooldown`/`suppressUntil` bookkeeping) and return the confirmed result. Expire pending candidates after `expiresAt`. A confirmed snap consumes both the candidate and the transient so one physical snap = one event.
2. Make the audio match window asymmetric to reflect the real clocks: audio is stamped at click time, the video frame is stamped at send time but shows the scene ~50–150 ms earlier. Use `audioBeforeVisualMs: 450`, `audioAfterVisualMs: 250` (replace the symmetric `audioWindowMs: 320` check in `findMatchingTransient`).
3. `pipeline.addAudioTransient()` must emit the gesture when the detector confirms from the audio side: if the detector returns `confirmed` and the state is VISIBLE or VANISHED (same `effectStateActive` rule as `processHandFrame`), call `emitGesture({ type: 'FINGER_SNAP', ... })`.
4. A3 fix: compute `tipSpeed` as the max over the last 3 consecutive sample pairs inside the release span, using real timestamps, instead of only the last pair. Keep thresholds from `sensitivityToThresholds()` unchanged at first.
5. Optional, behind a config flag default OFF, then evaluate with the diagnostics before enabling: audio-anchored validation — when a transient arrives with no pending visual candidate, scan the last 600 ms of `this.samples` for a pinch-preparation (`minPinch <= closeThreshold * 1.25`) followed by separation `>= 0.5 * separationDelta`; confirm if found. Must not fire on keyboard/mouse clicks with a resting hand.
6. Audio-unavailable mode: if `audioServiceStatus.running` is false (or `audioConfirmation` is off), the detector must stay visual-only with the existing stricter checks; log the active mode once.

### Step 3 — frame rate (only if step 0 shows `visionFps < 12` while a hand is in frame)
- Lower the hand-detect throttle in `updateVision`/`updateHandTrackingOnly` (`50`/`70` ms) to `~33` ms.
- Keep segmentation at its current cadence (or slower while a hand is in frame) so hand tracking is not starved.
- Do not change the one-frame-in-flight protocol in the adapter unless the measured lag demands it; if you do, report why.

### Step 4 — tests (add to `tests/unit.test.mjs`)
- Hands-up: (a) triggers with wrists at y=0.45 held 400 ms; (b) does NOT trigger with one hand raised; (c) tolerates a 1–2 frame dropout of one hand without resetting; (d) second raise after hands leave the frame triggers again (regression for B1); (e) holding hands up produces one trigger; (f) cooldown respected.
- Snap: (a) visual flick then audio transient 100–250 ms later → exactly one confirmed snap; (b) audio first, then visual → one snap; (c) audio only (no hand motion) → none; (d) visual only with audio confirmation ON → none; (e) fingers held together → none; (f) duplicate within cooldown → one.
- Reuse the synthetic landmark builder pattern (21 landmarks; wrist 0.75, middle MCP 0.60, thumb tip vs middle tip distance = pinch × handScale).

### Step 5 — verify
Run `npm run build`, `npm run validate`, `npm test` (unit; e2e only if Playwright/Chromium is available). Then manually test in a real browser: load the unpacked extension, open the local preview (`preview/preview.html`) with the debug overlay on, and check: visionFps, hands-up trigger at face-level wrists, second raise works after lowering out of frame, snap with audio arriving before/after the visual, meme shown 5 s then previous base state restored. Do NOT claim remote-participant visibility, Meet/Teams/Zoom behavior, or real-camera accuracy unless you actually tested it.

## Required report
1. Measured `visionFps`, `handDetectFps`, and `audioArrivalLagMs` (min/median/max) from the manual run.
2. The exact stage failing for snap and for hands-up, with numbers before/after.
3. Files and functions changed; new options and their defaults with rationale.
4. Which snap path is active (visual-only, audio-confirmed, audio-anchored).
5. Build / validate / unit / e2e results; what was manually tested vs. not.
6. Remaining limitations (e.g. MediaPipe landmark quality during fast flicks, frame-relative wrist height, no real-meeting test) and calibration guidance for `raiseThreshold` and snap `sensitivity`.
