// Focus-session timing shared with the browser extension over native messaging.
// Kept free of Electron imports so it can be unit-tested with an injected clock.

// The extension needs a duration, so sessions with no countdown run for 24 hours.
export const SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN = 24 * 60 * 60;
export const MAX_TASK_LENGTH = 500;

// A connected extension ends the session itself (REQUEST_SESSION_CANCEL) when its own alarm
// fires, and browser alarms can run late. The app waits this long before ending the session
// on its own, so it only steps in when no extension did.
export const SESSION_EXPIRY_GRACE_MS = 30 * 1000;

const MS_PER_SECOND = 1000;

const SESSION_PHASE = Object.freeze({ WORK: 'work', BREAK: 'break' });

function clampSeconds(value, fallback) {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN);
}

// Session requests arrive from the extension and the renderer, so nothing in them is trusted.
export function sanitizeSessionDetail(raw) {
  const detail = raw && typeof raw === 'object' ? raw : {};
  return {
    durationSeconds: clampSeconds(detail.durationSeconds, SECONDS_FOR_SESSION_WITHOUT_COUNTDOWN),
    breakSeconds: clampSeconds(detail.breakSeconds, 0),
    task: typeof detail.task === 'string' ? detail.task.slice(0, MAX_TASK_LENGTH) : '',
  };
}

export function createSessionTiming({
  onExpire,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let phaseEndsAt = null;
  let pausedRemainingMs = null;
  let task = '';
  let totalSeconds = null;
  let breakSeconds = 0;
  let phase = SESSION_PHASE.WORK;
  let expiryTimer = null;

  const isActive = () => phaseEndsAt !== null;
  const isPaused = () => pausedRemainingMs !== null;

  function cancelExpiryTimer() {
    if (expiryTimer === null) return;
    clearTimer(expiryTimer);
    expiryTimer = null;
  }

  function scheduleExpiryTimer() {
    cancelExpiryTimer();
    const pendingBreakMs = phase === SESSION_PHASE.WORK ? breakSeconds * MS_PER_SECOND : 0;
    const msUntilSessionEnd = phaseEndsAt + pendingBreakMs - now();
    expiryTimer = setTimer(() => {
      expiryTimer = null;
      onExpire();
    }, Math.max(0, msUntilSessionEnd) + SESSION_EXPIRY_GRACE_MS);
  }

  function advancePhase() {
    if (!isActive() || isPaused()) return;
    if (phase !== SESSION_PHASE.WORK || breakSeconds <= 0 || now() < phaseEndsAt) return;
    phase = SESSION_PHASE.BREAK;
    phaseEndsAt += breakSeconds * MS_PER_SECOND;
  }

  function begin(detail) {
    phaseEndsAt = now() + detail.durationSeconds * MS_PER_SECOND;
    pausedRemainingMs = null;
    task = detail.task;
    totalSeconds = detail.durationSeconds;
    breakSeconds = detail.breakSeconds;
    phase = SESSION_PHASE.WORK;
    scheduleExpiryTimer();
  }

  function pause() {
    if (!isActive() || isPaused()) return;
    advancePhase();
    pausedRemainingMs = Math.max(0, phaseEndsAt - now());
    cancelExpiryTimer();
  }

  function resume() {
    if (!isPaused()) return;
    phaseEndsAt = now() + pausedRemainingMs;
    pausedRemainingMs = null;
    scheduleExpiryTimer();
  }

  function clear() {
    cancelExpiryTimer();
    phaseEndsAt = null;
    pausedRemainingMs = null;
    task = '';
    totalSeconds = null;
    breakSeconds = 0;
    phase = SESSION_PHASE.WORK;
  }

  // True once a running session has used up its work and break time. A paused session never elapses.
  function hasElapsed() {
    if (!isActive() || isPaused()) return false;
    advancePhase();
    return now() >= phaseEndsAt;
  }

  // What a newly connected extension needs to catch up, or null when there is nothing to catch up on.
  function snapshot() {
    if (!isActive()) return null;
    advancePhase();
    const remainingMs = isPaused() ? pausedRemainingMs : phaseEndsAt - now();
    if (remainingMs <= 0) return null;
    return {
      remainingSeconds: Math.ceil(remainingMs / MS_PER_SECOND),
      totalSeconds,
      breakSeconds,
      onBreak: phase === SESSION_PHASE.BREAK,
      task,
      isPaused: isPaused(),
    };
  }

  return { begin, pause, resume, clear, isPaused, hasElapsed, snapshot };
}
