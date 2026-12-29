import type { Request, Response } from 'express';
import { chromiumManager } from '../../chromiumManager.ts';
import { extensionManager } from '../../extensionManager.ts';
import { llmGateway, LlmDiagnosticError } from '../../llmProvider.ts';
import type { ActionReceipt, PlannerTrace, TaskDbAgentView } from '../../src/types/browser.ts';
import { buildActionReceipt } from '../../actionVerification.ts';
import { beginAgentTask } from '../../contracts/management/activity.ts';
import { getCoreAuthConfig } from '../../contracts/portal/auth.ts';
import { getActiveBrowserManager } from './browserTarget.ts';
import { executeBrowserAction } from './actionExecutor.ts';
import { runWithExecTiming } from '../../chromium/execTiming.ts';
import {
  buildAgentResponseSchema,
  buildAgentTurnContext,
  buildSystemInstruction,
} from './promptBuilder.ts';
import {
  normalizeAgentDecision,
  updateTaskProgressAndCaptureFailedRoutes,
} from './decisionGuardrails.ts';
import { selectAdaptiveGear, type GearDecision } from './gearShifter.ts';
import { isPlannerBetaEnabled } from './planner.ts';

export interface ExecuteAgentStepInput {
  user_prompt?: string;
  myself?: boolean;
  timestamp?: string;
  history?: any[];
  active_task?: any;
  agent_memory?: any;
  task_db_view?: TaskDbAgentView | null;
  planner_trace?: PlannerTrace | null;
  planner_enabled?: boolean;
  director_mission?: {
    goal: string;
    max_steps: number;
    steps_used: number;
    hints?: string;
  } | null;
  execute_action?: boolean;
  target?: 'cloud' | 'extension' | 'auto';
  stream?: boolean;
  signal?: AbortSignal;
  onRetry?: (event: any) => void;
  onStreamDelta?: (delta: { kind: 'thinking' | 'agent_text'; text: string }) => void;
}

export class AgentTargetNotConnectedError extends Error {
  public readonly statusCode = 400;
  public readonly payload: any;
  constructor(payload: any) {
    super(payload?.error || 'Target browser is not connected');
    this.name = 'AgentTargetNotConnectedError';
    this.payload = payload;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Agent step aborted');
    err.name = 'AbortError';
    throw err;
  }
}

export async function executeAgentStep(input: ExecuteAgentStepInput) {
  const {
    user_prompt = '',
    myself = false,
    timestamp = new Date().toISOString(),
    history = [],
    active_task = null,
    agent_memory = null,
    task_db_view = null,
    planner_trace = null,
    planner_enabled,
    director_mission = null,
    execute_action = true,
    target: requestedTarget,
    stream = false,
    signal,
    onRetry,
    onStreamDelta,
  } = input;

  throwIfAborted(signal);

  if (requestedTarget === 'extension' && !extensionManager.isConnected()) {
    throw new AgentTargetNotConnectedError({
      error: 'Firefox extension is not connected to this server yet. Open Settings in the sidebar to verify the server URL.',
      agent_text: 'Firefox extension is not connected to this server yet. Check the server URL in Settings and try again.',
      task_status: 'stop',
      should_call_myself: false,
    });
  }

  const t0 = Date.now();
  const browserManager =
    requestedTarget === 'extension'
      ? extensionManager
      : requestedTarget === 'cloud'
      ? chromiumManager
      : getActiveBrowserManager();
  const isChromium = browserManager === chromiumManager;
  const isLocalBrowser = browserManager === extensionManager;
  const visionAvailable = llmGateway.hasVisionCapability();
  const eagerScreenshotNeeded =
    visionAvailable &&
    Boolean(active_task?.include_screenshot_next || active_task?.last_action_failed);
  const currentLiveState = isChromium
    ? await chromiumManager.getState({
        allowReuse: Boolean(myself || !eagerScreenshotNeeded),
        maxAgeMs: myself ? 12000 : 2500,
        skipScreenshot: !eagerScreenshotNeeded,
      })
    : await browserManager.getState();

  throwIfAborted(signal);

  const tState = Date.now() - t0;
  const currentUrl = currentLiveState.url;
  const currentTitle = currentLiveState.title;
  const activeTabId = currentLiveState.activeTabId;

  const plannerEnabled = typeof planner_enabled === 'boolean' ? planner_enabled : isPlannerBetaEnabled();
  const effectiveTaskDbView = plannerEnabled ? task_db_view : null;
  const effectivePlannerTrace = plannerEnabled ? planner_trace : null;

  const clientName = isLocalBrowser ? 'Firefox on antiX Linux' : 'Cloud Stealth Engine (Patchright)';
  const thinkingControlMode = llmGateway.getThinkingControlMode();
  const isAutoGear = thinkingControlMode === 'auto';
  const autoGear: GearDecision | null = isAutoGear
    ? selectAdaptiveGear({
        activeTask: active_task,
        currentTree: currentLiveState.accessibilityTree || '',
        myself,
        visionAvailable,
      })
    : null;
  // In Auto mode, keep systemInstruction and responseSchema identical across Gears 1-3 to preserve KV prefix cache.
  const customThoughtConfigured = isAutoGear
    ? false
    : llmGateway.isCustomThoughtActive(eagerScreenshotNeeded);
  const systemInstruction = buildSystemInstruction(visionAvailable, customThoughtConfigured, plannerEnabled);

  const turnCtx = await buildAgentTurnContext({
    history,
    currentLiveState,
    isChromium,
    visionAvailable,
    customThoughtEnabled: customThoughtConfigured,
    plannerEnabled,
    autoGear,
    forceScreenshot: Boolean(autoGear?.forceScreenshot),
    myself,
    timestamp,
    user_prompt,
    active_task,
    agent_memory,
    task_db_view: effectiveTaskDbView,
    director_mission,
  });

  throwIfAborted(signal);

  const nativeReasoningActive = isAutoGear
    ? Boolean(autoGear?.nativeReasoning)
    : llmGateway.isNativeReasoningActive(turnCtx.hasScreenshot);
  const customThoughtActive = isAutoGear
    ? false
    : llmGateway.isCustomThoughtActive(turnCtx.hasScreenshot);
  const requireAgentText = Boolean(myself && active_task?.needs_final_answer);
  const responseSchema = buildAgentResponseSchema(
    nativeReasoningActive,
    customThoughtActive,
    plannerEnabled,
    requireAgentText
  );

  const tBeforeLlm = Date.now();
  let llmResult = await llmGateway.generate({
    systemInstruction,
    messages: turnCtx.llmMessages,
    responseSchema,
    hasScreenshot: turnCtx.hasScreenshot,
    nativeReasoning: nativeReasoningActive,
    reasoningMode: isAutoGear ? autoGear!.reasoningMode : undefined,
    customThought: customThoughtActive,
    stream,
    signal,
    onRetry,
    onStreamDelta,
  });

  throwIfAborted(signal);

  let normalizedOut = normalizeAgentDecision({
    llmResult,
    active_task,
    agent_memory,
    incomingMemoryState: turnCtx.incomingMemoryState,
    visionAvailable,
    hasScreenshot: turnCtx.hasScreenshot,
    myself,
    preAccessibilityTree: currentLiveState.accessibilityTree || '',
    currentUrl,
  });

  const effectiveHasScreenshot = turnCtx.hasScreenshot;
  const effectiveScreenshotReason = turnCtx.screenshotReason;
  const effectiveAttachedImageSource = turnCtx.attachedImageSource;

  if (isAutoGear && normalizedOut.decision.task && autoGear) {
    normalizedOut.decision.task.gear_level = autoGear.level;
    normalizedOut.decision.task.gear_hold_turns = 0;
  }

  const tLlm = Date.now() - tBeforeLlm;
  const brainProvider = llmResult.provider;
  const brainModel = llmResult.model;

  const rawInputJson = {
    brain: {
      provider: brainProvider,
      model: brainModel,
      routeReason: llmResult.routeReason,
      systemInstruction,
      contents: turnCtx.llmMessages.map((m) => ({
        role: m.role,
        parts: [
          ...(m.inlineImage
            ? [
                {
                  inlineData: {
                    mimeType: m.inlineImage.mimeType,
                    dataLengthBytes: m.inlineImage.data ? m.inlineImage.data.length : 0,
                    preview: '[BASE64_IMAGE_DATA_VIEWPORT_SCREENSHOT]',
                  },
                },
              ]
            : []),
          { text: m.text },
        ],
      })),
    },
  };

  const { decision, actionTypeFinal, isRequestScreenshotAction } = normalizedOut;

  const isRequestReplanAction = plannerEnabled && actionTypeFinal === 'request_replan';
  const isDisabledReplanAction = !plannerEnabled && actionTypeFinal === 'request_replan';
  const isBouncedEmptyFinish = Boolean(decision.task?.needs_final_answer);
  const isFinishAction = actionTypeFinal === 'finish';
  const isPauseWaitAction =
    actionTypeFinal === 'wait' && (decision.task_status === 'pause' || !decision.should_call_myself);
  const skipDomExecution =
    isRequestScreenshotAction ||
    isRequestReplanAction ||
    isDisabledReplanAction ||
    isBouncedEmptyFinish ||
    isFinishAction ||
    isPauseWaitAction;

  const tBeforeExec = Date.now();
  const timedExec =
    execute_action && decision.action && !skipDomExecution
      ? await runWithExecTiming(() =>
          executeBrowserAction(browserManager, decision.action, currentLiveState, {
            isPauseWait: decision.task_status === 'pause' || !decision.should_call_myself,
            failedRoutes: decision.agent_memory?.failed_routes,
            userPrompt: user_prompt,
            myself,
            agentMemory: decision.agent_memory || agent_memory,
            history,
            extraObservedUrls: [
              active_task?.last_search_url,
              ...(Array.isArray(active_task?.recent_urls) ? active_task.recent_urls : []),
              ...(Array.isArray(active_task?.visited_urls)
                ? active_task.visited_urls.map((v: any) => v?.url).filter(Boolean)
                : []),
            ].filter(Boolean),
          })
        )
      : null;
  const execOutcome = timedExec
    ? timedExec.result
    : {
        executionResult: isRequestReplanAction
          ? { success: true, message: 'Replan requested from planner agent.' }
          : isDisabledReplanAction
            ? { success: false, changed: false, message: 'Planner (Beta) is disabled; continue with a direct browser action or alternate route.' }
            : isRequestScreenshotAction
              ? { success: true, message: 'Screenshot requested for next turn.' }
              : isFinishAction
                ? { success: true, changed: false, message: 'Task completed.' }
                : isPauseWaitAction
                  ? { success: true, changed: false, message: 'Paused for user input.' }
                  : null,
        updatedBrowserState: currentLiveState,
        failed: false,
      };
  const tExec = Date.now() - tBeforeExec;
  const tExecVtr = Math.min(tExec, timedExec?.vtrMs || 0);
  const tExecSettle = Math.min(Math.max(0, tExec - tExecVtr), timedExec?.settleMs || 0);
  const tExecAction = Math.max(0, tExec - tExecSettle - tExecVtr);
  const actionReceipt: ActionReceipt | undefined =
    execute_action && decision.action && !skipDomExecution
      ? buildActionReceipt(decision.action, currentLiveState, execOutcome)
      : undefined;

  if (decision.task && !skipDomExecution) {
    updateTaskProgressAndCaptureFailedRoutes({
      decision,
      active_task,
      actionTypeFinal,
      execOutcome,
      actionReceipt,
      currentLiveState,
      currentUrl,
      currentTitle,
      activeTabId,
      currentPathKey: turnCtx.currentPathKey,
      aboveCount: turnCtx.aboveCount,
      belowCount: turnCtx.belowCount,
      uiProfile: turnCtx.uiProfile,
      visionAvailable,
      prevSamePathTurns: turnCtx.prevSamePathTurns,
      prevStagnantCount: turnCtx.prevStagnantCount,
      prevConsecutiveScrolls: turnCtx.prevConsecutiveScrolls,
      prevSingleGridTypes: turnCtx.prevSingleGridTypes,
      prevCopyReads: turnCtx.prevCopyReads,
    });
  }

  const rawOutputJson = {
    rawText: llmResult.rawText || '',
    parsedDecision: decision,
    usageMetadata: llmResult.usageMetadata || null,
    candidates: llmResult.candidates || null,
  };

  const completedAt = new Date().toISOString();
  const totalLatencyMs = Math.max(1, Date.now() - t0);
  decision.timestamp = completedAt;

  const usageMeta = llmResult.usageMetadata;
  const promptToks = Number(usageMeta?.promptTokenCount || 0);
  const cachedToks = Number(usageMeta?.cachedContentTokenCount || 0);
  const cachePct = promptToks > 0 ? Math.round((cachedToks / promptToks) * 100) : 0;
  const tokenLogPart = promptToks > 0 ? ` tokens=${promptToks}(cached=${cachedToks}/${cachePct}%)` : '';

  const gearLogPart = isAutoGear && autoGear
    ? ` gear=${autoGear.gear}(${autoGear.reason})`
    : '';
  console.log(
    `[AgentStep] ${brainProvider}:${brainModel} (${llmResult.routeReason})${gearLogPart} attempts=${llmResult.attemptsUsed || 1} screenshot=${effectiveHasScreenshot ? effectiveScreenshotReason : 'none'} getState=${tState}ms llm=${tLlm}ms exec=${tExec}ms(action=${tExecAction}ms, settle=${tExecSettle}ms, VTR=${tExecVtr}ms) total=${totalLatencyMs}ms action=${decision.action?.type || 'none'} status=${decision.task_status}${tokenLogPart}`
  );

  return {
    ...decision,
    replan_request: isRequestReplanAction
      ? {
          why_failed: String(
            decision.action?.why_failed || decision.action?.summary || 'Current plan stalled or blocked'
          ).trim(),
        }
      : undefined,
    action_receipt: actionReceipt,
    reasoning: llmResult.reasoningText || '',
    gear:
      isAutoGear && autoGear
        ? {
            level: autoGear.level,
            gear: autoGear.gear,
            reason: autoGear.reason,
          }
        : undefined,
    timestamp: completedAt,
    latencyMs: totalLatencyMs,
    attemptsUsed: llmResult.attemptsUsed || 1,
    retryEvents: llmResult.retryEvents || [],
    executionResult: execOutcome.executionResult,
    browserState: execOutcome.updatedBrowserState,
    isChromium,
    isLocalBrowser,
    clientName,
    modelInputInspector: {
      timestamp: completedAt,
      provider: brainProvider,
      model: brainModel,
      routeReason: llmResult.routeReason,
      hasScreenshot: effectiveHasScreenshot,
      screenshotReason: effectiveScreenshotReason,
      screenshotPreview: effectiveHasScreenshot
        ? (effectiveAttachedImageSource || currentLiveState?.screenshotBase64 || null)
        : null,
      userPrompt: user_prompt || '(None - autonomous step)',
      myself,
      activeTask: decision.task || active_task,
      agentMemory: decision.agent_memory || agent_memory || null,
      taskDbView: effectiveTaskDbView,
      plannerTrace: effectivePlannerTrace,
      accessibilityTree: currentLiveState?.accessibilityTree || '',
      fullSystemInstruction: systemInstruction,
      fullCurrentTurnPrompt: turnCtx.currentTurnPrompt,
      chatHistory: turnCtx.exactChatHistoryPayload,
      recentHistoryCount: turnCtx.exactChatHistoryPayload.length,
      rawInputJson,
      rawOutputJson,
    },
  };
}

export function classifyAgentStepError(err: any) {
  const isLlmDiag = err instanceof LlmDiagnosticError || (err?.origin && err?.category);
  const errorOrigin = isLlmDiag ? err.origin : 'code';
  const errorCategory = isLlmDiag ? err.category : 'INTERNAL_CODE_ERROR';
  const diagnostics = isLlmDiag ? err.diagnostics : undefined;

  if (errorOrigin === 'inference') {
    console.error(
      `[AgentStep Error] origin=INFERENCE category=${errorCategory} message="${err?.message || err}" diagnostics=${JSON.stringify(diagnostics || {})}`
    );
  } else {
    console.error(
      `[AgentStep Error] origin=CODE category=${errorCategory} message="${err?.message || err}"`,
      diagnostics ? JSON.stringify(diagnostics) : '',
      err?.stack || err
    );
  }

  const formatSafeInferenceDetail = (): string => {
    const httpStatus = Number(diagnostics?.httpStatus || 0);
    if (httpStatus === 429) return 'rate limited (HTTP 429)';
    if (httpStatus >= 500) return `upstream provider error (HTTP ${httpStatus})`;
    if (diagnostics?.phase && diagnostics?.elapsedMs && /timeout/i.test(String(diagnostics?.detail || ''))) {
      return `timed out after ${Math.round(Number(diagnostics.elapsedMs) / 1000)}s`;
    }
    if (errorCategory === 'INFERENCE_EMPTY_RESPONSE') return 'empty response from model';
    if (errorCategory === 'INFERENCE_INVALID_JSON') return 'invalid JSON format from model';
    if (errorCategory === 'INFERENCE_TRUNCATED_LENGTH') return 'response hit token limit';
    if (errorCategory === 'INFERENCE_SAFETY_BLOCKED') return 'response blocked by safety filter';
    if (/network error/i.test(String(err?.message || ''))) return 'network error reaching model endpoint';
    return '';
  };

  const safeDetail = errorOrigin === 'inference' ? formatSafeInferenceDetail() : '';
  const friendlyMessage =
    errorOrigin === 'inference'
      ? safeDetail
        ? `Inference failed on this turn (${safeDetail}). Check the server terminal for full details.`
        : "Inference ran into an issue on this turn and couldn't complete. Check the server terminal for full details."
      : 'A configuration or application issue prevented this turn from completing. Check the server terminal for full details.';

  return {
    error: err?.message || 'Unknown error',
    errorOrigin,
    errorCategory,
    friendlyMessage,
    diagnostics,
    agent_text: friendlyMessage,
    action: { type: 'wait', summary: 'Error recovery' },
    should_call_myself: false,
    task_status: 'pause' as const,
    timestamp: new Date().toISOString(),
  };
}

export async function handleAgentStep(req: Request, res: Response) {
  const wantsStream =
    req.query.stream === '1' ||
    String(req.headers.accept || '').toLowerCase().includes('text/event-stream');
  let sseStarted = false;
  const sendSse = (event: string, data: any) => {
    if (!wantsStream || !sseStarted || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const endAgentTask = beginAgentTask();
  try {
    const {
      user_prompt = '',
      myself = false,
      timestamp = new Date().toISOString(),
      history = [],
      active_task = null,
      agent_memory = null,
      execute_action = true,
      target,
    } = req.body || {};

    if (target === 'extension' && !extensionManager.isConnected()) {
      return res.status(400).json({
        error: 'Firefox extension is not connected to this server yet. Open Settings in the sidebar to verify the server URL.',
        agent_text: 'Firefox extension is not connected to this server yet. Check the server URL in Settings and try again.',
        task_status: 'stop',
        should_call_myself: false,
      });
    }

    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      sseStarted = true;
    }

    const stepResponsePayload = await executeAgentStep({
      user_prompt,
      myself,
      timestamp,
      history,
      active_task,
      agent_memory,
      execute_action,
      target,
      stream: wantsStream,
      onRetry: (evt) => sendSse('retry', evt),
      onStreamDelta: wantsStream ? (delta) => sendSse(delta.kind, { text: delta.text }) : undefined,
    });

    const { requireAuth } = getCoreAuthConfig();
    const publicPayload = requireAuth
      ? { ...stepResponsePayload, modelInputInspector: null }
      : stepResponsePayload;

    if (wantsStream && sseStarted) {
      sendSse('result', publicPayload);
      return res.end();
    }
    return res.json(publicPayload);
  } catch (err: any) {
    if (err instanceof AgentTargetNotConnectedError) {
      if (wantsStream && sseStarted) {
        sendSse('error', err.payload);
        return res.end();
      }
      return res.status(err.statusCode).json(err.payload);
    }

    const errorPayload = classifyAgentStepError(err);

    if (wantsStream && sseStarted) {
      sendSse('error', errorPayload);
      return res.end();
    }
    return res.status(500).json(errorPayload);
  } finally {
    endAgentTask();
  }
}
