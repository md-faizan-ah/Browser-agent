import type { CoreActivityStatus } from './types.ts';

export type { CoreActivityStatus };

const DEFAULT_IDLE_THRESHOLD_MS = 5 * 60 * 1000;
const SNAPSHOT_FREEZE_THRESHOLD_MS = 45 * 1000;
const WATCHDOG_INTERVAL_MS = 10 * 1000;

let lastActivityAt = Date.now();
let lastWatchdogTickAt = lastActivityAt;
let activeTasks = 0;

function syncClockJump(now = Date.now()): boolean {
  const jumped = now - lastWatchdogTickAt > SNAPSHOT_FREEZE_THRESHOLD_MS;
  if (jumped) {
    lastActivityAt = now;
  }
  lastWatchdogTickAt = now;
  return jumped;
}

// Keep a background .unref() watchdog so VM snapshot freezes (e.g. E2B pause/resume)
// are detected immediately and never leak stale pre-pause idle time into RAM.
const watchdogTimer = setInterval(() => {
  syncClockJump(Date.now());
}, WATCHDOG_INTERVAL_MS);
watchdogTimer.unref?.();

export function markActivity(now = Date.now()): void {
  syncClockJump(now);
  lastActivityAt = now;
}

export function beginAgentTask(): () => void {
  const now = Date.now();
  syncClockJump(now);
  lastActivityAt = now;
  activeTasks += 1;

  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const finishedAt = Date.now();
    syncClockJump(finishedAt);
    activeTasks = Math.max(0, activeTasks - 1);
    lastActivityAt = finishedAt;
  };
}

export function getActivityStatus(idleThresholdMs = DEFAULT_IDLE_THRESHOLD_MS): CoreActivityStatus {
  const now = Date.now();
  const resumedFromFreeze = syncClockJump(now);
  const busy = activeTasks > 0;
  const idleMs = busy ? 0 : Math.max(0, now - lastActivityAt);
  const threshold = Number.isFinite(idleThresholdMs) && idleThresholdMs > 0
    ? idleThresholdMs
    : DEFAULT_IDLE_THRESHOLD_MS;

  return {
    ok: true,
    active: busy || idleMs < threshold,
    busy,
    activeTasks,
    idleMs,
    lastActivityAt,
    serverTime: now,
    resumedFromFreeze,
  };
}
