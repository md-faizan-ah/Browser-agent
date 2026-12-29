import type { ReasoningMode } from '../../llm/types.ts';

export type AgentGearName = 'fast' | 'thought' | 'reasoning';

export interface GearDecisionInput {
  activeTask?: any;
  currentTree?: string;
  myself?: boolean;
  isFinishCheck?: boolean;
  visionAvailable?: boolean;
}

export interface GearDecision {
  gear: AgentGearName;
  level: 1 | 2 | 3;
  reasoningMode: ReasoningMode;
  nativeReasoning: boolean;
  customThought: boolean;
  forceScreenshot: boolean;
  reason: string;
  holdTurnsRemaining: number;
}

/**
 * Detects an A -> B -> A -> B oscillation over the last 4 semantic action keys
 * (e.g., Google Flights alternating Search -> Done -> Search -> Done).
 */
export function hasActionOscillation(recentKeys?: unknown): boolean {
  if (!Array.isArray(recentKeys) || recentKeys.length < 4) return false;
  const n = recentKeys.length;
  const a = String(recentKeys[n - 1] || '');
  const b = String(recentKeys[n - 2] || '');
  const c = String(recentKeys[n - 3] || '');
  const d = String(recentKeys[n - 4] || '');
  if (!a || !b || !c || !d) return false;
  return a === c && b === d && a !== b;
}

/**
 * Counts how many times the most recent semantic action key repeats consecutively,
 * even if the URL changed/toggled between clicks (e.g. drawer open/close query params).
 */
export function getRecentSameActionStreak(recentKeys?: unknown): number {
  if (!Array.isArray(recentKeys) || recentKeys.length === 0) return 0;
  const last = String(recentKeys[recentKeys.length - 1] || '');
  if (!last) return 0;
  let streak = 0;
  for (let i = recentKeys.length - 1; i >= 0; i--) {
    if (String(recentKeys[i] || '') === last) streak += 1;
    else break;
  }
  return streak;
}

/**
 * Detects URL ping-pong loops where query params or drawers toggle back and forth
 * (e.g., ?search=llama -> ?search=llama&model=X -> ?search=llama -> ?search=llama&model=X).
 */
export function normalizeBounceUrlKey(rawUrl: unknown): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (/\/checkpoint\b|\/errors\/validateCaptcha|\/ap\/cvf\b/i.test(u.pathname)) {
      return `${u.origin}/__checkpoint__`;
    }
    const dpMatch = u.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?#]|$)/i);
    if (dpMatch && /amazon\./i.test(u.hostname)) {
      const th = u.searchParams.get('th');
      return `${u.origin}/dp/${dpMatch[1].toUpperCase()}${th ? `?th=${th}` : ''}`;
    }
    return s;
  } catch {
    return s;
  }
}

export function getUrlBounceLevel(recentUrls?: unknown): 'none' | 'revisit' | 'pingpong' {
  if (!Array.isArray(recentUrls) || recentUrls.length < 3) return 'none';
  const n = recentUrls.length;
  const a = normalizeBounceUrlKey(recentUrls[n - 1]);
  const b = normalizeBounceUrlKey(recentUrls[n - 2]);
  const c = normalizeBounceUrlKey(recentUrls[n - 3]);
  if (n >= 4) {
    const d = normalizeBounceUrlKey(recentUrls[n - 4]);
    if (a && b && c && d && a === c && b === d && a !== b) return 'pingpong';
  }
  if (a && b && c && a === c && a !== b) return 'revisit';
  return 'none';
}

export function appendRecentActionKey(
  prevKeys: unknown,
  nextKey: string | undefined,
  resetHistory: boolean
): string[] {
  if (resetHistory) {
    return nextKey ? [nextKey] : [];
  }
  const base = Array.isArray(prevKeys)
    ? prevKeys.map((k) => String(k || '')).filter(Boolean)
    : [];
  if (!nextKey) return base.slice(-6);
  return [...base, nextKey].slice(-6);
}

export function appendRecentUrl(
  prevUrls: unknown,
  nextUrl: string | undefined
): string[] {
  const base = Array.isArray(prevUrls)
    ? prevUrls.map((u) => String(u || '')).filter(Boolean)
    : [];
  const clean = String(nextUrl || '').trim();
  if (!clean) return base.slice(-6);
  return [...base, clean].slice(-6);
}

/**
 * Deterministic 3-gear failure-only adaptive policy (<1ms overhead, cache-safe).
 * Gear 1 (fast):      Default for ALL routine steps (reasoningMode='off', customThought=false)
 * Gear 2 (thought):   Immediate 1-turn failure/no-op/2x-repeat/popup nudge (reasoningMode='off', customThought=true)
 * Gear 3 (reasoning): Multi-turn stall, oscillation, ping-pong, or >=3x repeat (reasoningMode='low', nativeReasoning=true)
 * Never holds escalated gears across turns once a step succeeds.
 */
export function selectAdaptiveGear(input: GearDecisionInput): GearDecision {
  const {
    activeTask,
    myself = false,
    visionAvailable = false,
  } = input;

  const stagnantCount = myself ? Number(activeTask?.stagnant_count || 0) : 0;
  const consecutiveScrolls = myself ? Number(activeTask?.consecutive_scrolls || 0) : 0;
  const repeatStreak = myself ? Number(activeTask?.consecutive_same_action_count || 0) : 0;
  const recentActionStreak = myself ? getRecentSameActionStreak(activeTask?.recent_action_keys) : 0;
  const effectiveRepeatStreak = Math.max(repeatStreak, recentActionStreak);
  const urlBounce = myself ? getUrlBounceLevel(activeTask?.recent_urls) : 'none';
  const retryCount = myself ? Number(activeTask?.retry_count || 0) : 0;
  const lastActionFailed = myself && Boolean(activeTask?.last_action_failed);
  const receiptTag = myself ? String(activeTask?.last_action_receipt?.tag || '').toUpperCase() : '';
  const needsFinalAnswer = myself && Boolean(activeTask?.needs_final_answer);
  const oscillating = myself && hasActionOscillation(activeTask?.recent_action_keys);

  let targetLevel: 1 | 2 | 3 = 1;
  let reason = 'routine_step';

  // Gear 3: Strict multi-turn failure/loop/stall recovery only (never preemptive)
  if (oscillating) {
    targetLevel = 3;
    reason = 'oscillation_loop';
  } else if (urlBounce === 'pingpong') {
    targetLevel = 3;
    reason = 'url_pingpong_loop';
  } else if (stagnantCount >= 2) {
    targetLevel = 3;
    reason = `stagnant_${stagnantCount}`;
  } else if (effectiveRepeatStreak >= 3) {
    targetLevel = 3;
    reason = `repeat_${effectiveRepeatStreak}x`;
  } else if (consecutiveScrolls >= 4) {
    targetLevel = 3;
    reason = `scroll_loop_${consecutiveScrolls}`;
  } else if (retryCount >= 2) {
    targetLevel = 3;
    reason = `retries_${retryCount}`;
  }
  // Gear 2: Immediate 1-turn recovery nudge when the last action actually failed/no-oped/repeated 2x
  else if (needsFinalAnswer) {
    targetLevel = 2;
    reason = 'missing_final_answer';
  } else if (
    lastActionFailed ||
    receiptTag === 'FAILED' ||
    receiptTag === 'NO_EFFECT' ||
    receiptTag === 'REVERTED_OR_UNCHANGED'
  ) {
    targetLevel = 2;
    reason = lastActionFailed ? 'last_action_failed' : `receipt_${receiptTag.toLowerCase()}`;
  } else if (receiptTag === 'POPUP_OPENED_UNCONFIRMED') {
    targetLevel = 2;
    reason = 'popup_unconfirmed';
  } else if (urlBounce === 'revisit') {
    targetLevel = 2;
    reason = 'url_revisit';
  } else if (effectiveRepeatStreak === 2) {
    targetLevel = 2;
    reason = recentActionStreak === 2 && repeatStreak < 2 ? 'repeat_2x_across_nav' : 'repeat_2x';
  } else if (stagnantCount === 1) {
    targetLevel = 2;
    reason = 'stagnant_1';
  }

  if (targetLevel === 3) {
    return {
      gear: 'reasoning',
      level: 3,
      reasoningMode: 'low',
      nativeReasoning: true,
      customThought: false,
      forceScreenshot: Boolean(visionAvailable),
      reason,
      holdTurnsRemaining: 0,
    };
  }
  if (targetLevel === 2) {
    return {
      gear: 'thought',
      level: 2,
      reasoningMode: 'off',
      nativeReasoning: false,
      customThought: true,
      forceScreenshot: false,
      reason,
      holdTurnsRemaining: 0,
    };
  }
  return {
    gear: 'fast',
    level: 1,
    reasoningMode: 'off',
    nativeReasoning: false,
    customThought: false,
    forceScreenshot: false,
    reason,
    holdTurnsRemaining: 0,
  };
}
