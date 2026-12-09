import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionTiming,
  sanitizeSessionDetail,
  MAX_TASK_LENGTH,
  SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN,
  SESSION_EXPIRY_GRACE_MS,
} from '../src/electron/sessionTiming.js';

const WORK_SECONDS = 1500;
const BREAK_SECONDS = 300;
const MS_PER_SECOND = 1000;

// A clock and timer the test advances by hand, so expiry can be checked without waiting.
function createFakeClock() {
  let currentMs = 0;
  let pendingTimer = null;
  return {
    now: () => currentMs,
    setTimer: (callback, delayMs) => {
      pendingTimer = { callback, firesAt: currentMs + delayMs };
      return pendingTimer;
    },
    clearTimer: (timer) => {
      if (pendingTimer === timer) pendingTimer = null;
    },
    advanceSeconds(seconds) {
      currentMs += seconds * MS_PER_SECOND;
      if (pendingTimer && pendingTimer.firesAt <= currentMs) {
        const { callback } = pendingTimer;
        pendingTimer = null;
        callback();
      }
    },
    hasPendingTimer: () => pendingTimer !== null,
  };
}

function createTimingUnderTest() {
  const clock = createFakeClock();
  let expiryCount = 0;
  const timing = createSessionTiming({
    onExpire: () => { expiryCount++; },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { clock, timing, getExpiryCount: () => expiryCount };
}

const SESSION_WITH_BREAK = { durationSeconds: WORK_SECONDS, breakSeconds: BREAK_SECONDS, task: 'write report' };
const SESSION_WITHOUT_BREAK = { durationSeconds: WORK_SECONDS, breakSeconds: 0, task: '' };
const GRACE_SECONDS = SESSION_EXPIRY_GRACE_MS / MS_PER_SECOND;

test('a started session reports the time left for a reconnecting browser', () => {
  const { clock, timing } = createTimingUnderTest();
  timing.begin(SESSION_WITH_BREAK);
  clock.advanceSeconds(100);

  assert.deepEqual(timing.snapshot(), {
    remainingSeconds: WORK_SECONDS - 100,
    totalSeconds: WORK_SECONDS,
    breakSeconds: BREAK_SECONDS,
    onBreak: false,
    task: 'write report',
    isPaused: false,
  });
});

test('pausing freezes the time left and resuming continues from it', () => {
  const { clock, timing } = createTimingUnderTest();
  timing.begin(SESSION_WITH_BREAK);
  clock.advanceSeconds(100);
  timing.pause();
  clock.advanceSeconds(10000);

  assert.equal(timing.isPaused(), true);
  assert.equal(timing.hasElapsed(), false);
  assert.equal(timing.snapshot().remainingSeconds, WORK_SECONDS - 100);
  assert.equal(timing.snapshot().isPaused, true);

  timing.resume();
  clock.advanceSeconds(50);
  assert.equal(timing.isPaused(), false);
  assert.equal(timing.snapshot().remainingSeconds, WORK_SECONDS - 150);
});

test('a paused session never expires on its own', () => {
  const { clock, timing, getExpiryCount } = createTimingUnderTest();
  timing.begin(SESSION_WITHOUT_BREAK);
  timing.pause();

  assert.equal(clock.hasPendingTimer(), false);
  clock.advanceSeconds(SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN);
  assert.equal(getExpiryCount(), 0);
});

test('the session moves into its break when the work time is up', () => {
  const { clock, timing, getExpiryCount } = createTimingUnderTest();
  timing.begin(SESSION_WITH_BREAK);
  clock.advanceSeconds(WORK_SECONDS + 60);

  assert.equal(timing.hasElapsed(), false);
  assert.equal(getExpiryCount(), 0);
  const snapshot = timing.snapshot();
  assert.equal(snapshot.onBreak, true);
  assert.equal(snapshot.remainingSeconds, BREAK_SECONDS - 60);
});

test('the session expires once work, break and the grace period have passed', () => {
  const { clock, timing, getExpiryCount } = createTimingUnderTest();
  timing.begin(SESSION_WITH_BREAK);

  clock.advanceSeconds(WORK_SECONDS + BREAK_SECONDS);
  assert.equal(timing.hasElapsed(), true);
  assert.equal(timing.snapshot(), null);
  assert.equal(getExpiryCount(), 0, 'a connected extension gets the grace period to end the session itself');

  clock.advanceSeconds(GRACE_SECONDS);
  assert.equal(getExpiryCount(), 1);
});

test('a session without a break expires after its work time', () => {
  const { clock, timing, getExpiryCount } = createTimingUnderTest();
  timing.begin(SESSION_WITHOUT_BREAK);

  clock.advanceSeconds(WORK_SECONDS - 1);
  assert.equal(timing.hasElapsed(), false);
  clock.advanceSeconds(1 + GRACE_SECONDS);
  assert.equal(getExpiryCount(), 1);
});

test('resuming reschedules expiry from the remaining time', () => {
  const { clock, timing, getExpiryCount } = createTimingUnderTest();
  timing.begin(SESSION_WITHOUT_BREAK);
  clock.advanceSeconds(500);
  timing.pause();
  clock.advanceSeconds(5000);
  timing.resume();

  clock.advanceSeconds(WORK_SECONDS - 500 + GRACE_SECONDS - 1);
  assert.equal(getExpiryCount(), 0);
  clock.advanceSeconds(1);
  assert.equal(getExpiryCount(), 1);
});

test('clearing the session cancels the expiry timer and leaves nothing to catch up on', () => {
  const { clock, timing, getExpiryCount } = createTimingUnderTest();
  timing.begin(SESSION_WITH_BREAK);
  timing.clear();

  assert.equal(clock.hasPendingTimer(), false);
  assert.equal(timing.snapshot(), null);
  assert.equal(timing.hasElapsed(), false);
  clock.advanceSeconds(SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN);
  assert.equal(getExpiryCount(), 0);
});

test('session requests fall back to safe values for missing or invalid input', () => {
  const fallback = { durationSeconds: SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN, breakSeconds: 0, task: '' };

  assert.deepEqual(sanitizeSessionDetail(undefined), fallback);
  assert.deepEqual(sanitizeSessionDetail({}), fallback);
  assert.deepEqual(sanitizeSessionDetail({ durationSeconds: -5, breakSeconds: -1, task: 42 }), fallback);
  assert.deepEqual(sanitizeSessionDetail({ durationSeconds: '1500', breakSeconds: NaN, task: null }), fallback);
  assert.deepEqual(sanitizeSessionDetail({ durationSeconds: Infinity, breakSeconds: Infinity }), fallback);
});

test('session requests are clamped to the longest session and task length', () => {
  const detail = sanitizeSessionDetail({
    durationSeconds: SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN * 2,
    breakSeconds: 300.9,
    task: 'x'.repeat(MAX_TASK_LENGTH + 1),
  });

  assert.equal(detail.durationSeconds, SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN);
  assert.equal(detail.breakSeconds, 300);
  assert.equal(detail.task.length, MAX_TASK_LENGTH);
});
