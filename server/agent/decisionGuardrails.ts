import {
  coerceFiniteNumber,
  isGenericSearchHost,
  normalizeActionPayload,
  normalizeActionType,
  parseAxtSnapshot,
} from '../../actionVerification.ts';
export { coerceFiniteNumber, normalizeActionPayload, normalizeActionType };
import type { ActionReceipt, UiProfile } from '../../src/types/browser.ts';
import {
  extractAgentMemoryDelta,
  extractNormalizedHost,
  isKnownBlockedOrDeadPage,
  mergeAgentMemoryPatch,
  normalizeAndBoundAgentMemory,
  type NormalizedAgentMemoryResult,
} from './memory.ts';
import { normalizePathKey } from './promptBuilder.ts';
import { appendRecentActionKey, appendRecentUrl } from './gearShifter.ts';
import { appendPastObservation } from './pastObservations.ts';

const ACTIVE_BROWSER_ACTIONS = new Set([
  'click',
  'double_click',
  'click_visual',
  'click_at',
  'right_click',
  'hover',
  'hover_at',
  'type',
  'select_option',
  'press_key',
  'drag_and_drop',
  'paste_data',
  'copy_read',
  'zoom_inspect',
  'run_macro',
  'scroll',
  'find_text',
  'scroll_to_text',
  'go_back',
  'open_tab',
  'navigate',
  'switch_tab',
  'close_tab',
  'request_screenshot',
  'request_replan',
]);

// Canonical aliases & payload normalization live in actionVerification.ts so both guardrails and receipts share one source.

export function buildSemanticRepeatKey(action: any, preTree: string = ''): string | undefined {
  const type = normalizeActionType(action?.type);
  if (
    !type ||
    type === 'wait' ||
    type === 'finish' ||
    type === 'scroll' ||
    type === 'scroll_to_text' ||
    type === 'request_screenshot' ||
    type === 'zoom_inspect'
  ) {
    return undefined;
  }
  if (type === 'request_replan') {
    return `request_replan:${String(action?.why_failed || action?.summary || '').trim().toLowerCase().slice(0, 60)}`;
  }
  if (type === 'navigate' || type === 'open_tab') {
    return `${type}:${String(action?.url || action?.target || '').trim().toLowerCase().slice(0, 90)}`;
  }
  if (type === 'find_text') {
    const q = Array.isArray(action?.queries)
      ? action.queries.join('|')
      : String(action?.text || action?.value || action?.target || '');
    return `find_text:${q.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 60)}`;
  }
  if (type === 'click_visual') {
    const labelPart = String(action?.text || action?.target || '').trim().toLowerCase().slice(0, 50);
    const rolePart = action?.role ? `:role=${String(action.role).trim().toLowerCase()}` : '';
    const regPart = action?.region && action.region !== 'any' ? `:reg=${String(action.region).trim().toLowerCase()}` : '';
    return `click_visual:${labelPart}${rolePart}${regPart}`;
  }
  if (type === 'click_at' || type === 'hover_at') {
    const nx = coerceFiniteNumber(action?.x);
    const ny = coerceFiniteNumber(action?.y);
    if (nx !== undefined && ny !== undefined) {
      return `${type}:${Math.round(nx)},${Math.round(ny)}`;
    }
    return `${type}:unknown`;
  }
  if (type === 'press_key') {
    return `press_key:${String(action?.key || action?.value || '').trim().toLowerCase()}:${String(action?.target || 'focused').trim().toLowerCase()}`;
  }
  if (type === 'switch_tab' || type === 'close_tab') {
    return `${type}:${String(action?.tab_id || action?.target || 'missing').trim().toLowerCase()}`;
  }

  const targetId = typeof action?.target === 'string' ? action.target.trim().replace(/^\[+|\]+$/g, '').toLowerCase() : '';
  const preSnapNode = targetId && preTree ? parseAxtSnapshot(preTree).byId.get(targetId) : undefined;
  const fallbackTextIdentity = !targetId && action?.text
    ? `${action?.role ? `${String(action.role).trim().toLowerCase()}:` : ''}"${String(action.text).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 40)}"${action?.region && action.region !== 'any' ? `:${action.region}` : ''}`
    : '';
  const targetIdentity = preSnapNode?.name
    ? `${preSnapNode.role}:"${preSnapNode.name.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 40)}"`
    : fallbackTextIdentity || targetId || 'focused';

  if (type === 'type') {
    return `type:${targetIdentity}:${String(action?.value ?? action?.text ?? '').trim().slice(0, 32)}`;
  }
  if (type === 'select_option') {
    return `select_option:${targetIdentity}:${String(action?.value ?? action?.text ?? '').trim().toLowerCase().slice(0, 32)}`;
  }
  if (type === 'paste_data') {
    return `paste_data:${targetIdentity}:${String(action?.value ?? action?.data ?? action?.text ?? '').trim().slice(0, 32)}`;
  }
  return `${type}:${targetIdentity}`;
}

export function normalizeAgentDecision(input: {
  llmResult: { parsed?: any; rawText?: string };
  active_task: any;
  agent_memory: any;
  incomingMemoryState: NormalizedAgentMemoryResult;
  visionAvailable: boolean;
  hasScreenshot: boolean;
  myself?: boolean;
  preAccessibilityTree?: string;
  currentUrl?: string;
}): {
  decision: any;
  actionTypeFinal: string;
  isRequestScreenshotAction: boolean;
} {
  const {
    llmResult,
    active_task,
    agent_memory,
    incomingMemoryState,
    visionAvailable,
    hasScreenshot,
    myself = true,
    preAccessibilityTree = '',
    currentUrl = '',
  } = input;

  let decision: any;
  try {
    decision = llmResult.parsed && typeof llmResult.parsed === 'object' ? llmResult.parsed : {};

    const explicitShouldCallMyself =
      typeof decision.should_call_myself === 'boolean' ? decision.should_call_myself : null;

    if (!decision.action || typeof decision.action !== 'object' || !normalizeActionType(decision.action.type)) {
      decision.action = { type: 'wait', summary: 'Waiting for browser update' };
    } else {
      if (typeof decision.action.agent_text === 'string') {
        if (typeof decision.agent_text !== 'string' || !decision.agent_text.trim()) {
          decision.agent_text = decision.action.agent_text;
        }
        delete decision.action.agent_text;
      }
      if (typeof decision.action.visual_summary === 'string') {
        if (typeof decision.visual_summary !== 'string' || !decision.visual_summary.trim()) {
          decision.visual_summary = decision.action.visual_summary;
        }
        delete decision.action.visual_summary;
      }
      if (typeof decision.action.task_status === 'string') {
        if (typeof decision.task_status !== 'string' || !decision.task_status.trim()) {
          decision.task_status = decision.action.task_status;
        }
        delete decision.action.task_status;
      }
      if (typeof decision.action.should_call_myself === 'boolean') {
        if (typeof decision.should_call_myself !== 'boolean') {
          decision.should_call_myself = decision.action.should_call_myself;
        }
        delete decision.action.should_call_myself;
      }
      if (decision.action.agent_memory && typeof decision.action.agent_memory === 'object' && !Array.isArray(decision.action.agent_memory)) {
        if (!decision.agent_memory || typeof decision.agent_memory !== 'object' || Array.isArray(decision.agent_memory)) {
          decision.agent_memory = decision.action.agent_memory;
        }
        delete decision.action.agent_memory;
      }
      normalizeActionPayload(decision.action);
    }
    if (!decision.thought) decision.thought = '';
    if (!decision.visual_summary) decision.visual_summary = '';
    if (!decision.agent_text) decision.agent_text = '';
    if (!decision.timestamp) decision.timestamp = new Date().toISOString();
    if ('should_bother_user' in decision) delete decision.should_bother_user;
    if ('outcome' in decision) delete decision.outcome;
    if (decision.action && 'outcome' in decision.action) delete decision.action.outcome;
    if (typeof decision.should_call_myself !== 'boolean') {
      decision.should_call_myself = normalizeActionType(decision.action.type) !== 'finish';
    }

    const textLower = (decision.agent_text || '').toLowerCase().trim();
    const actionTypeLower = normalizeActionType(decision.action?.type);

    const hasQuestionToUser =
      textLower.includes('please specify') ||
      textLower.includes('which website') ||
      textLower.includes('please provide') ||
      textLower.includes('what url') ||
      textLower.includes('would you like me to') ||
      textLower.includes('would you like to') ||
      textLower.includes('which one would you') ||
      textLower.includes('which option') ||
      textLower.includes('let me know which') ||
      textLower.includes('let me know if you') ||
      textLower.includes('can you tell me') ||
      textLower.includes('do you have preferences') ||
      textLower.includes('do you prefer') ||
      textLower.includes('please confirm') ||
      textLower.includes('before i proceed') ||
      (textLower.includes('?') &&
        /\b(you|your|preference|preferences|select|choose|proceed|confirm|option|style|budget|price)\b/.test(textLower));

    const isHumanHandoffNotice =
      /\b(sign in|log in|login|password|2fa|two-factor|otp|verification code|captcha|verify you are human|complete checkout|enter payment|your turn|take over)\b/.test(
        textLower
      );

    const isAskingUser =
      actionTypeLower !== 'finish' &&
      decision.task_status !== 'stop' &&
      hasQuestionToUser &&
      (!ACTIVE_BROWSER_ACTIONS.has(actionTypeLower) ||
        explicitShouldCallMyself === false ||
        decision.task_status === 'pause');

    if (decision.task_status) {
      const s = String(decision.task_status).toLowerCase();
      if (s.includes('process') || s.includes('in-progress') || s.includes('working') || s.includes('run')) {
        decision.task_status = 'processing';
      } else if (s.includes('pause') || s.includes('wait')) {
        decision.task_status = 'pause';
      } else if (s.includes('stop') || s.includes('done') || s.includes('finish') || s.includes('complete')) {
        decision.task_status = 'stop';
      } else {
        decision.task_status = decision.should_call_myself ? 'processing' : 'stop';
      }
    } else {
      decision.task_status = decision.should_call_myself ? 'processing' : 'stop';
    }

    let bouncedEmptyFinish = false;
    if (isAskingUser) {
      decision.should_call_myself = false;
      decision.task_status = 'pause';
      if (actionTypeLower !== 'wait') {
        decision.action = { type: 'wait', summary: 'Waiting for user response' };
      }
    } else if (actionTypeLower === 'finish') {
      const hasFinalText = Boolean(String(decision.agent_text || '').trim());
      const alreadyPromptedFinal = Boolean(active_task?.needs_final_answer);
      if (!hasFinalText && !alreadyPromptedFinal) {
        bouncedEmptyFinish = true;
        decision.action = {
          type: 'wait',
          summary: 'Missing final answer in agent_text — retrying finish with answer',
        };
        decision.task_status = 'processing';
        decision.should_call_myself = true;
        decision.agent_text = 'Final answer was omitted; writing complete response before finishing.';
      } else {
        if (!hasFinalText) {
          decision.agent_text = String(decision.action?.summary || decision.thought || '').trim();
        }
        decision.task_status = 'stop';
        decision.should_call_myself = false;
      }
    } else if (ACTIVE_BROWSER_ACTIONS.has(actionTypeLower)) {
      // An active DOM/navigation step (click, type, scroll, navigate, etc.) must continue
      // autonomously unless explicitly handing off for login/2FA/CAPTCHA/payment.
      if (isHumanHandoffNotice && (explicitShouldCallMyself === false || decision.task_status === 'pause')) {
        decision.task_status = 'pause';
        decision.should_call_myself = false;
      } else {
        decision.task_status = 'processing';
        decision.should_call_myself = true;
      }
    } else {
      // action.type === 'wait' (or unknown): stop/pause when explicitly pausing/stopping
      if (
        explicitShouldCallMyself === false ||
        decision.task_status === 'pause' ||
        decision.task_status === 'stop'
      ) {
        decision.should_call_myself = false;
        decision.task_status = decision.task_status === 'stop' ? 'stop' : 'pause';
      } else {
        decision.task_status = 'processing';
        decision.should_call_myself = true;
      }
    }

    if (!decision.task || typeof decision.task !== 'object') {
      decision.task = active_task
        ? { ...active_task, status: decision.task_status }
        : {
            title: 'Browser Automation',
            summary: decision.action?.summary || 'Executing web interaction',
            approach: 'Inspect DOM and execute next step',
            status: decision.task_status,
          };
    } else {
      if (active_task?.id && !decision.task.id) decision.task.id = active_task.id;
      if (!decision.task.title) decision.task.title = active_task?.title || 'Browser Automation';
      if (!decision.task.summary) {
        decision.task.summary = active_task?.summary || decision.action?.summary || 'Executing web interaction';
      }
      if (!decision.task.approach) {
        decision.task.approach = active_task?.approach || 'Inspect DOM and execute next step';
      }
      if (active_task?.original_prompt && !decision.task.original_prompt) {
        decision.task.original_prompt = active_task.original_prompt;
      }
      if (Array.isArray(active_task?.sub_tasks) && !Array.isArray(decision.task.sub_tasks)) {
        decision.task.sub_tasks = active_task.sub_tasks;
      }
      if (typeof active_task?.plan_revision === 'number' && decision.task.plan_revision === undefined) {
        decision.task.plan_revision = active_task.plan_revision;
      }
      if (active_task?.last_replan_reason && !decision.task.last_replan_reason) {
        decision.task.last_replan_reason = active_task.last_replan_reason;
      }
      decision.task.status = decision.task_status;
    }
    decision.task.needs_final_answer = bouncedEmptyFinish;

    let memoryOverflowCount = 0;
    decision.agent_memory_delta = extractAgentMemoryDelta(decision.agent_memory);
    if (!decision.agent_memory || typeof decision.agent_memory !== 'object') {
      decision.agent_memory = incomingMemoryState.memory;
    } else {
      const mergedMemory = mergeAgentMemoryPatch(incomingMemoryState, decision.agent_memory);
      decision.agent_memory = mergedMemory.memory;
      memoryOverflowCount = mergedMemory.stats.trimmedCount;
    }
    decision.task.memory_overflow_count = memoryOverflowCount > 0 ? memoryOverflowCount : undefined;
  } catch {
    decision = {
      agent_text: llmResult.rawText || '',
      action: { type: 'wait', summary: 'Waiting for browser update' },
      should_call_myself: false,
      task: active_task
        ? {
            ...active_task,
            status: 'pause',
          }
        : {
            title: 'Browser Automation',
            summary: 'Executing web interaction',
            approach: 'Inspect DOM and navigate',
            status: 'pause',
          },
      task_status: 'pause',
      agent_memory: normalizeAndBoundAgentMemory(agent_memory).memory,
      agent_memory_delta: {},
      timestamp: new Date().toISOString(),
    };
  }

  const rawActionTypeFinal = String(decision.action?.type || '').toLowerCase();
  const isRequestScreenshotAction = rawActionTypeFinal === 'request_screenshot' && visionAvailable;
  const isRequestReplanAction = rawActionTypeFinal === 'request_replan';
  const isZoomDisabledAction = rawActionTypeFinal === 'zoom_inspect' && !visionAvailable;

  if (isRequestReplanAction) {
    const whyFailed =
      String(
        decision.action?.why_failed ||
          decision.action?.text ||
          decision.action?.summary ||
          decision.thought ||
          'Current plan stalled or blocked'
      ).trim() || 'Current plan stalled or blocked';
    decision.action = {
      type: 'request_replan',
      why_failed: whyFailed,
      summary: String(decision.action?.summary || 'Requesting planner to revise plan').trim(),
    };
    decision.task_status = 'processing';
    decision.should_call_myself = true;
    decision.agent_text =
      String(decision.agent_text || '').trim() || `Requesting replan: ${whyFailed}`;
    if (decision.task) {
      decision.task.status = 'processing';
      decision.task.include_screenshot_next = false;
      decision.task.pending_zoom_image = undefined;
      decision.task.pending_zoom_label = undefined;
    }
  } else if ((rawActionTypeFinal === 'request_screenshot' || rawActionTypeFinal === 'zoom_inspect') && !visionAvailable) {
    decision.action = {
      type: 'wait',
      summary: 'Vision disabled; continuing with DOM/VTR',
    };
    decision.task_status = 'processing';
    decision.should_call_myself = true;
    decision.agent_text =
      String(decision.agent_text || '').trim() ||
      'Vision is disabled in current settings; continuing with DOM and Viewport Text Renderer (VTR).';
    if (decision.task) {
      decision.task.status = 'processing';
      decision.task.include_screenshot_next = false;
      decision.task.pending_zoom_image = undefined;
      decision.task.pending_zoom_label = undefined;
    }
  } else if (isRequestScreenshotAction) {
    decision.task_status = 'processing';
    decision.should_call_myself = true;
    decision.agent_text =
      String(decision.agent_text || '').trim() ||
      'Requesting visual screenshot to inspect the current view.';
    if (decision.action) {
      decision.action.summary =
        String(decision.action.summary || '').trim() ||
        'Requesting visual screenshot for next step';
    }
    if (decision.task) {
      decision.task.status = 'processing';
      decision.task.include_screenshot_next = !hasScreenshot;
      decision.task.pending_zoom_image = undefined;
      decision.task.pending_zoom_label = undefined;
    }
  } else if (decision.task) {
    decision.task.include_screenshot_next = false;
    decision.task.pending_zoom_image = undefined;
    decision.task.pending_zoom_label = undefined;
  }

  const actionTypeFinal = isZoomDisabledAction ? 'wait' : String(decision.action?.type || '').toLowerCase();

  const semanticRepeatKey = buildSemanticRepeatKey(decision.action, preAccessibilityTree);
  const sameUrlAsLast =
    !active_task?.last_url ||
    !currentUrl ||
    String(active_task.last_url) === String(currentUrl);
  const prevRepeatKey = typeof active_task?.consecutive_same_action_key === 'string'
    ? active_task.consecutive_same_action_key
    : '';
  const prevRepeatCount = Number(active_task?.consecutive_same_action_count || 0);

  if (
    myself !== false &&
    semanticRepeatKey &&
    sameUrlAsLast &&
    prevRepeatKey === semanticRepeatKey &&
    prevRepeatCount >= 2
  ) {
    const repeatedDesc = decision.action?.summary
      ? `${actionTypeFinal} (${String(decision.action.summary).slice(0, 80)})`
      : `${actionTypeFinal}${decision.action?.target ? ` ${decision.action.target}` : ''}`;
    decision.action = {
      type: 'wait',
      summary: `Paused after repeating ${actionTypeFinal} 3 times without progress`,
    };
    decision.task_status = 'pause';
    decision.should_call_myself = false;
    decision.agent_text = `Paused: attempted "${repeatedDesc}" 3 times in a row on this page without advancing. Inspect the live viewport or reply with guidance to continue.`;
    if (decision.task) {
      decision.task.status = 'pause';
      decision.task.repeat_breaker_tripped = true;
      decision.task.consecutive_same_action_key = semanticRepeatKey;
      decision.task.consecutive_same_action_count = prevRepeatCount + 1;
      decision.task.include_screenshot_next = false;
      decision.task.pending_zoom_image = undefined;
      decision.task.pending_zoom_label = undefined;
    }
    return { decision, actionTypeFinal: 'wait', isRequestScreenshotAction: false };
  }

  if (decision.task) {
    decision.task.repeat_breaker_tripped = false;
  }

  return { decision, actionTypeFinal, isRequestScreenshotAction };
}

export function buildBrainActionKey(action: any, preTree: string): string | undefined {
  const type = normalizeActionType(action?.type);
  const targetClean = typeof action?.target === 'string' ? action.target.trim().replace(/^\[+|\]+$/g, '') : '';
  const preTargetSnapBrain = targetClean
    ? parseAxtSnapshot(preTree).byId.get(targetClean.toLowerCase())
    : undefined;
  const semanticTargetSuffix = preTargetSnapBrain?.name
    ? `:"${preTargetSnapBrain.name.slice(0, 32)}"`
    : '';
  const nx = coerceFiniteNumber(action?.x);
  const ny = coerceFiniteNumber(action?.y);
  const nFromX = coerceFiniteNumber(action?.from_x);
  const nFromY = coerceFiniteNumber(action?.from_y);

  if (type === 'click_visual' && (action?.text || targetClean)) {
    const rolePart = action?.role ? `:role=${String(action.role).toLowerCase().trim()}` : '';
    const regPart = action?.region && action.region !== 'any' ? `:reg=${String(action.region).toLowerCase().trim()}` : '';
    return `click_visual:${String(action.text || targetClean).toLowerCase().trim().slice(0, 40)}${rolePart}${regPart}`;
  }
  if (type === 'click_at' && nx !== undefined && ny !== undefined) {
    return `click_at:${Math.round(nx)},${Math.round(ny)}`;
  }
  if (type === 'hover_at' && nx !== undefined && ny !== undefined) {
    return `hover_at:${Math.round(nx)},${Math.round(ny)}`;
  }
  if (type === 'zoom_inspect' && nx !== undefined && ny !== undefined) {
    return `zoom_inspect:${Math.round(nx)},${Math.round(ny)}`;
  }
  if (type === 'paste_data') {
    return `paste_data:${action.format || 'text'}:${String(action.value ?? action.data ?? action.text ?? '').slice(0, 28)}`;
  }
  if (type === 'copy_read') {
    return `copy_read:${action.select_all ? 'all' : 'sel'}:${targetClean || 'focused'}`;
  }
  if (type === 'run_macro') {
    return `run_macro:${Array.isArray(action.steps) ? action.steps.length : 0}:${JSON.stringify((action.steps || []).slice(0, 2)).slice(0, 36)}`;
  }
  if (type === 'double_click') {
    const targetPart =
      targetClean ||
      (nx !== undefined && ny !== undefined
        ? `${Math.round(nx)},${Math.round(ny)}`
        : 'unknown');
    return `double_click:${targetPart}${semanticTargetSuffix}`;
  }
  if (type === 'type' && !targetClean) {
    return `type:focused:${String(action.value ?? action.text ?? '').slice(0, 24)}`;
  }
  if (type === 'drag_and_drop') {
    const fromPart =
      action.source ||
      (nFromX !== undefined && nFromY !== undefined
        ? `${Math.round(nFromX)},${Math.round(nFromY)}`
        : 'path');
    const toPart =
      targetClean ||
      (nx !== undefined && ny !== undefined
        ? `${Math.round(nx)},${Math.round(ny)}`
        : `pts${Array.isArray(action.path) ? action.path.length : 0}`);
    return `drag_and_drop:${fromPart}:${toPart}`;
  }
  if (type === 'scroll') {
    const coordPart =
      nx !== undefined && ny !== undefined
        ? `${Math.round(nx)},${Math.round(ny)}`
        : 'auto';
    const dir = String(action.direction || 'down').trim().toLowerCase() === 'up' ? 'up' : 'down';
    return `scroll:${dir}:${coordPart}`;
  }
  if (type === 'find_text' && (action?.text || action?.value || targetClean || Array.isArray(action?.queries))) {
    const q = Array.isArray(action?.queries)
      ? action.queries.join('|')
      : String(action?.text || action?.value || targetClean);
    return `find_text:${q.toLowerCase().trim().slice(0, 45)}`;
  }
  if (type === 'scroll_to_text' && (action?.text || action?.value || targetClean)) {
    return `scroll_to_text:${String(action.text || action.value || targetClean).toLowerCase().trim().slice(0, 35)}`;
  }
  if (type === 'select_option' && targetClean) {
    return `select_option:${targetClean}:${String(action.value ?? action.text ?? '').toLowerCase().trim().slice(0, 30)}`;
  }
  if (type === 'wait') {
    return 'wait';
  }
  if (type === 'switch_tab' || type === 'close_tab') {
    return `${type}:${String(action.tab_id || targetClean || 'missing_tab_id')}`;
  }
  if (type === 'type' && targetClean) {
    return `type:${targetClean}${semanticTargetSuffix}:${String(action.value ?? action.text ?? '').slice(0, 24)}`;
  }
  if (type === 'click' && !targetClean && action?.text) {
    const rolePart = action?.role ? `:role=${String(action.role).toLowerCase().trim()}` : '';
    const regPart = action?.region && action.region !== 'any' ? `:reg=${String(action.region).toLowerCase().trim()}` : '';
    return `click:text="${String(action.text).toLowerCase().trim().slice(0, 36)}"${rolePart}${regPart}`;
  }
  if (type && targetClean) {
    return `${type}:${targetClean}${semanticTargetSuffix}`;
  }
  if (type === 'click' && !targetClean && !action?.text && nx !== undefined && ny !== undefined) {
    return `click_at:${Math.round(nx)},${Math.round(ny)}`;
  }
  return undefined;
}

export function updateTaskProgressAndCaptureFailedRoutes(input: {
  decision: any;
  active_task: any;
  actionTypeFinal: string;
  execOutcome: { executionResult: any; updatedBrowserState: any; failed: boolean; errorMessage?: string };
  actionReceipt?: ActionReceipt;
  currentLiveState: any;
  currentUrl: string;
  currentTitle: string;
  activeTabId: string;
  currentPathKey: string;
  aboveCount: number;
  belowCount: number;
  uiProfile?: UiProfile;
  visionAvailable: boolean;
  prevSamePathTurns: number;
  prevStagnantCount: number;
  prevConsecutiveScrolls: number;
  prevSingleGridTypes: number;
  prevCopyReads: number;
}): void {
  const {
    decision,
    active_task,
    actionTypeFinal,
    execOutcome,
    actionReceipt,
    currentLiveState,
    currentUrl,
    currentTitle,
    activeTabId,
    currentPathKey,
    aboveCount,
    belowCount,
    uiProfile,
    visionAvailable,
    prevSamePathTurns,
    prevStagnantCount,
    prevConsecutiveScrolls,
    prevSingleGridTypes,
    prevCopyReads,
  } = input;

  if (!decision.task) return;

  const postUrlBrain = execOutcome.updatedBrowserState?.url || currentUrl;
  const postPathKeyBrain = normalizePathKey(postUrlBrain);
  const postTabIdBrain = execOutcome.updatedBrowserState?.activeTabId || activeTabId;
  const urlMovedBrain = postUrlBrain !== currentUrl;
  const tabSwitchedBrain = String(postTabIdBrain) !== String(activeTabId);
  const urlMovedOrTabChanged = urlMovedBrain || tabSwitchedBrain;
  const nextSamePathTurns =
    !tabSwitchedBrain && postPathKeyBrain === currentPathKey ? prevSamePathTurns + 1 : 0;
  const isScrollActionBrain = actionTypeFinal === 'scroll' || actionTypeFinal === 'scroll_to_text';
  const scrollSucceededBrain =
    actionTypeFinal === 'scroll' &&
    !execOutcome.failed &&
    Boolean((execOutcome.updatedBrowserState as any)?.lastScrollResult?.moved);
  const postTreeBrain = execOutcome.updatedBrowserState?.accessibilityTree || '';
  const preTreeBrain = currentLiveState?.accessibilityTree || '';
  const scrollRevealedNewContent = postTreeBrain !== preTreeBrain;
  const scrollToTextMoved =
    actionTypeFinal === 'scroll_to_text' &&
    !execOutcome.failed &&
    Boolean(execOutcome.executionResult?.success) &&
    execOutcome.executionResult?.moved !== false &&
    scrollRevealedNewContent;
  const nextConsecutiveScrolls =
    (actionTypeFinal === 'scroll' || (actionTypeFinal === 'scroll_to_text' && !scrollToTextMoved)) &&
    !urlMovedOrTabChanged
      ? prevConsecutiveScrolls + 1
      : 0;
  const meaningfulScrollProgress =
    scrollSucceededBrain && nextConsecutiveScrolls <= 3 && scrollRevealedNewContent;
  const scrollToTextSucceeded = scrollToTextMoved && nextConsecutiveScrolls <= 3;
  const smartWaitChanged =
    actionTypeFinal === 'wait' &&
    !execOutcome.failed &&
    Boolean(execOutcome.executionResult?.changed);
  const findTextFoundMatches =
    actionTypeFinal === 'find_text' &&
    !execOutcome.failed &&
    (Number(execOutcome.executionResult?.matchCount || 0) > 0 || Boolean(execOutcome.executionResult?.changed));
  const canvasOrActionChanged =
    Boolean(execOutcome.executionResult?.changed || execOutcome.executionResult?.tooltipAppeared) ||
    findTextFoundMatches ||
    (actionTypeFinal === 'zoom_inspect' && Boolean(execOutcome.executionResult?.zoomImageBase64)) ||
    (actionTypeFinal === 'copy_read' && Boolean(execOutcome.executionResult?.success));
  const dragSucceededWithEffect =
    actionTypeFinal === 'drag_and_drop' &&
    !execOutcome.failed &&
    Boolean(execOutcome.executionResult?.changed);
  const domUnchangedBrain =
    !urlMovedOrTabChanged &&
    !meaningfulScrollProgress &&
    !scrollToTextSucceeded &&
    !dragSucceededWithEffect &&
    !canvasOrActionChanged &&
    postTreeBrain === preTreeBrain;
  const prevAttemptedBrain: string[] = Array.isArray(active_task?.attempted_action_keys)
    ? active_task.attempted_action_keys
    : [];
  let nextAttemptedBrain = urlMovedOrTabChanged ? [] : [...prevAttemptedBrain];

  const brainActionKey = buildBrainActionKey(decision.action, preTreeBrain);
  const repeatedSameStagnantAction =
    domUnchangedBrain && Boolean(brainActionKey && active_task?.last_action_key === brainActionKey);
  const repeatedSameNonScrollAction =
    !urlMovedOrTabChanged &&
    !isScrollActionBrain &&
    Boolean(brainActionKey && active_task?.last_action_key === brainActionKey);
  const isNoOpWait = actionTypeFinal === 'wait' && !smartWaitChanged && domUnchangedBrain && !urlMovedOrTabChanged;
  const isWastedScroll =
    (actionTypeFinal === 'scroll' && !meaningfulScrollProgress) ||
    (actionTypeFinal === 'scroll_to_text' && !scrollToTextSucceeded);
  const receiptBlockedProgress =
    actionReceipt?.tag === 'REVERTED_OR_UNCHANGED' ||
    actionReceipt?.tag === 'NO_EFFECT' ||
    actionReceipt?.tag === 'FAILED';
  const actionHadEffectiveFailure = Boolean(execOutcome.failed || actionReceipt?.tag === 'REVERTED_OR_UNCHANGED');

  if (
    !urlMovedOrTabChanged &&
    brainActionKey &&
    (actionHadEffectiveFailure || repeatedSameStagnantAction || repeatedSameNonScrollAction || isNoOpWait || isWastedScroll)
  ) {
    if (!nextAttemptedBrain.includes(brainActionKey)) {
      nextAttemptedBrain.push(brainActionKey);
    }
    nextAttemptedBrain = nextAttemptedBrain.slice(-10);
  }

  // Server-side auto-capture into failed_routes when pivoting away from a blocked/broken/stalled site
  const preHostBrain = extractNormalizedHost(currentUrl);
  const postHostBrain = extractNormalizedHost(postUrlBrain);
  const departedHostBrain =
    Boolean(preHostBrain) &&
    !isGenericSearchHost(preHostBrain) &&
    ((postHostBrain && postHostBrain !== preHostBrain) ||
      (!postHostBrain && urlMovedOrTabChanged) ||
      actionTypeFinal === 'close_tab' ||
      actionTypeFinal === 'go_back');
  if (departedHostBrain) {
    const preWasBlockedOrDead = isKnownBlockedOrDeadPage(
      currentTitle,
      preTreeBrain,
      currentLiveState?.elementCount ?? 0,
      aboveCount,
      belowCount
    );
    const pivotReasoningText = `${decision.thought || ''} ${decision.agent_text || ''} ${decision.task?.approach || ''}`;
    const explicitFailurePivot =
      /\b(blocked|access denied|captcha|403|forbidden|cloudflare|robot check|broken|unresponsive|not working|unavailable|out of stock|dead end|stalled|timed out|failed on|couldn'?t load|pivot away)\b/i.test(
        pivotReasoningText
      );
    const shouldAutoCapture =
      preWasBlockedOrDead ||
      prevStagnantCount >= 2 ||
      prevConsecutiveScrolls >= 3 ||
      Boolean(active_task?.last_action_failed) ||
      (explicitFailurePivot &&
        (actionTypeFinal === 'navigate' ||
          actionTypeFinal === 'open_tab' ||
          actionTypeFinal === 'go_back' ||
          actionTypeFinal === 'close_tab'));

    if (shouldAutoCapture && decision.agent_memory) {
      const existingFailed: Array<{ route: string; reason: string }> = Array.isArray(
        decision.agent_memory.failed_routes
      )
        ? decision.agent_memory.failed_routes
        : [];
      const alreadyRecorded = existingFailed.some((f) => {
        const fh = extractNormalizedHost(f.route);
        return fh
          ? fh === preHostBrain || fh.endsWith(`.${preHostBrain}`) || preHostBrain.endsWith(`.${fh}`)
          : f.route.toLowerCase() === preHostBrain;
      });
      if (!alreadyRecorded) {
        const autoReason = preWasBlockedOrDead
          ? 'Blocked, CAPTCHA, error page, or empty/dead DOM'
          : prevConsecutiveScrolls >= 3
            ? 'Repeated scrolling did not reveal usable items/controls'
            : prevStagnantCount >= 2
              ? 'Page stalled with repeated zero-progress attempts'
              : active_task?.last_action_error
                ? String(active_task.last_action_error).slice(0, 120)
                : 'Site failed, blocked, or could not complete step';
        const updatedMem = normalizeAndBoundAgentMemory({
          ...decision.agent_memory,
          failed_routes: [...existingFailed, { route: preHostBrain, reason: autoReason }],
        });
        decision.agent_memory = updatedMem.memory;
        if (updatedMem.stats.trimmedCount > 0) {
          decision.task.memory_overflow_count =
            (decision.task.memory_overflow_count || 0) + updatedMem.stats.trimmedCount;
        }
      }
    }
  }

  const madeMeaningfulProgress =
    !receiptBlockedProgress &&
    (urlMovedOrTabChanged ||
      meaningfulScrollProgress ||
      scrollToTextSucceeded ||
      findTextFoundMatches ||
      smartWaitChanged ||
      dragSucceededWithEffect ||
      (actionTypeFinal !== 'wait' &&
        actionTypeFinal !== 'scroll' &&
        actionTypeFinal !== 'scroll_to_text' &&
        !execOutcome.failed &&
        !domUnchangedBrain));
  const nextStagnantCount = madeMeaningfulProgress ? 0 : prevStagnantCount + 1;

  const isSingleGridType =
    uiProfile?.mode === 'GRID_SPREADSHEET' &&
    actionTypeFinal === 'type' &&
    !String(decision.action?.value || '').includes('\t') &&
    !String(decision.action?.value || '').includes('\n') &&
    (!uiProfile.anchors.nameBoxEl || decision.action?.target !== uiProfile.anchors.nameBoxEl);
  decision.task.consecutive_grid_single_types = isSingleGridType ? prevSingleGridTypes + 1 : 0;
  decision.task.consecutive_copy_reads = actionTypeFinal === 'copy_read' ? prevCopyReads + 1 : 0;

  if (actionTypeFinal === 'zoom_inspect' && execOutcome.executionResult?.zoomImageBase64 && visionAvailable) {
    decision.task.pending_zoom_image = execOutcome.executionResult.zoomImageBase64;
    decision.task.pending_zoom_label = execOutcome.executionResult.message;
  }
  if (actionTypeFinal === 'hover_at' && execOutcome.executionResult?.tooltipAppeared && visionAvailable) {
    decision.task.include_screenshot_next = true;
  }

  const semanticKeyNow = buildSemanticRepeatKey(decision.action, preTreeBrain);
  if (decision.task.repeat_breaker_tripped) {
    decision.task.status = 'pause';
    decision.task.last_action_failed = false;
    decision.task.stagnant_count = nextStagnantCount;
    decision.task.consecutive_scrolls = nextConsecutiveScrolls;
    decision.task.last_url = postUrlBrain;
    decision.task.last_path_key = postPathKeyBrain;
    decision.task.turns_on_same_path = nextSamePathTurns;
    decision.task.last_action_key = brainActionKey;
    decision.task.attempted_action_keys = nextAttemptedBrain;
    return;
  }

  if (urlMovedOrTabChanged || !semanticKeyNow) {
    decision.task.consecutive_same_action_key = undefined;
    decision.task.consecutive_same_action_count = 0;
  } else if (active_task?.consecutive_same_action_key === semanticKeyNow) {
    decision.task.consecutive_same_action_key = semanticKeyNow;
    decision.task.consecutive_same_action_count =
      Math.max(1, Number(active_task?.consecutive_same_action_count || 1)) + 1;
  } else {
    decision.task.consecutive_same_action_key = semanticKeyNow;
    decision.task.consecutive_same_action_count = 1;
  }

  decision.task.stagnant_count = nextStagnantCount;
  decision.task.consecutive_scrolls = nextConsecutiveScrolls;
  decision.task.last_action_failed = actionHadEffectiveFailure;
  decision.task.last_action_error = actionHadEffectiveFailure
    ? execOutcome.errorMessage || actionReceipt?.summary || 'Action did not stick'
    : undefined;
  decision.task.last_action_receipt = actionReceipt;
  decision.task.retry_count = actionHadEffectiveFailure ? (active_task?.retry_count || 0) + 1 : 0;
  decision.task.last_url = postUrlBrain;
  decision.task.last_path_key = postPathKeyBrain;
  decision.task.turns_on_same_path = nextSamePathTurns;
  decision.task.last_action_key = brainActionKey;
  const pathChangedBrain = postPathKeyBrain !== currentPathKey;
  decision.task.recent_action_keys = appendRecentActionKey(
    active_task?.recent_action_keys,
    semanticKeyNow,
    tabSwitchedBrain || pathChangedBrain
  );
  decision.task.recent_urls = appendRecentUrl(
    active_task?.recent_urls,
    postUrlBrain
  );
  decision.task.recent_observations = appendPastObservation(
    active_task?.recent_observations,
    {
      url: currentUrl,
      title: currentTitle,
      accessibilityTree: preTreeBrain,
    }
  );
  decision.task.attempted_action_keys = nextAttemptedBrain;
}
