import fs from 'fs';
import path from 'path';
import type {
  AgentMemory,
  AgentRetryEvent,
  AgentTask,
  BrowserAction,
  ChatMessage,
  ModelInputInspector,
  PlannerTrace,
  RealBrowserStateResponse,
  StreamingTurnState,
  TaskDbAgentView,
  TaskDbState,
  TaskStatus,
} from '../../src/types/browser.ts';
import { chromiumManager } from '../../chromiumManager.ts';
import { extensionManager } from '../../extensionManager.ts';
import { llmGateway, LlmDiagnosticError } from '../../llmProvider.ts';
import { beginAgentTask } from '../../contracts/management/activity.ts';
import { getCoreAuthConfig } from '../../contracts/portal/auth.ts';
import type {
  AgentRunStreamEvent,
  PublicAgentRunSnapshot,
  RunLifecycleStatus,
  RunTarget,
} from '../../contracts/portal/types.ts';
import { getActiveBrowserManager } from './browserTarget.ts';
import { isPlannerBetaEnabled, TaskPlanner, type PlannerBrowserContext } from './planner.ts';
import {
  applyPlanToTaskDb,
  createEmptyTaskDb,
  finalizeActiveTaskInDb,
  getActiveTaskRecord,
  getTaskDbAgentView,
  mergeActiveTaskRecordIntoAgentTask,
  normalizeTaskDb,
  prepareTaskDbForPrompt,
  syncActiveTaskSubTasks,
  taskDbNeedsInitialPlanning,
} from './taskDb.ts';
import { selectPromptHistoryWindow } from './promptBuilder.ts';
import {
  AgentTargetNotConnectedError,
  classifyAgentStepError,
  executeAgentStep,
  type ExecuteAgentStepInput,
} from './stepHandler.ts';

export type {
  AgentRunStreamEvent,
  PublicAgentRunSnapshot,
  RunLifecycleStatus,
  RunTarget,
};

interface InternalAgentRun {
  runId: string;
  status: RunLifecycleStatus;
  taskStatus: TaskStatus;
  isPlanning: boolean;
  target: RunTarget;
  messages: ChatMessage[];
  activeTask: AgentTask | null;
  taskDb: TaskDbState;
  lastPlannerTrace: PlannerTrace | null;
  agentMemory: AgentMemory | null;
  lastAction: BrowserAction | null;
  streamingTurn: StreamingTurnState | null;
  processingRetryStatus: AgentRetryEvent | null;
  modelInputInspector: ModelInputInspector | null;
  lastError: string | null;
  stepCount: number;
  maxSteps: number;
  seq: number;
  eventLog: AgentRunStreamEvent[];
  subscribers: Set<(event: AgentRunStreamEvent) => void>;
  generation: number;
  abortController: AbortController | null;
  activeLoopPromise: Promise<void> | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRunManagerOptions {
  persistenceDir?: string;
  stepExecutor?: (input: ExecuteAgentStepInput) => Promise<any>;
  planner?: TaskPlanner;
  plannerStateFetcher?: (target?: RunTarget) => Promise<PlannerBrowserContext>;
  enablePlanner?: boolean;
  beginTaskFn?: () => () => void;
  defaultMaxSteps?: number;
  stepDelayMs?: number;
  includeInspector?: boolean;
}

const DEFAULT_RUN_ID = 'default';
const MAX_STORED_MESSAGES = 200;
const MAX_EVENT_LOG_SIZE = 250;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function normalizeRunId(raw?: string): string {
  const id = String(raw || DEFAULT_RUN_ID).trim() || DEFAULT_RUN_ID;
  if (!SAFE_RUN_ID_RE.test(id)) {
    throw new Error('Invalid runId format (allowed: alphanumeric, _, -, max 64 chars).');
  }
  return id;
}

async function defaultProductionPlannerStateFetcher(target?: RunTarget): Promise<PlannerBrowserContext> {
  try {
    if (target === 'extension' && !extensionManager.isConnected()) {
      return { url: 'about:blank', title: 'Firefox Extension Disconnected' };
    }
    const mgr =
      target === 'extension'
        ? extensionManager
        : target === 'cloud'
          ? chromiumManager
          : getActiveBrowserManager();
    const state =
      mgr === chromiumManager
        ? await chromiumManager.getState({ allowReuse: true, maxAgeMs: 6000, skipScreenshot: true })
        : await mgr.getState();
    const tabsSummary = Array.isArray(state?.tabs)
      ? state.tabs.map((t: any) => `${t.id}: "${t.title}" (${t.url})`).join(' | ')
      : undefined;
    return {
      url: state?.url,
      title: state?.title,
      tabsSummary,
      accessibilityTree: state?.accessibilityTree,
    };
  } catch {
    return { url: 'about:blank', title: 'Browser initializing' };
  }
}

export class AgentRunManager {
  private readonly persistenceDir: string;
  private readonly stepExecutor: (input: ExecuteAgentStepInput) => Promise<any>;
  private readonly planner: TaskPlanner;
  private readonly plannerStateFetcher: (target?: RunTarget) => Promise<PlannerBrowserContext>;
  private readonly plannerEnabled: boolean;
  private readonly beginTaskFn: () => () => void;
  private readonly defaultMaxSteps: number;
  private readonly stepDelayMs: number;
  private readonly includeInspectorOverride?: boolean;
  private readonly runs: Map<string, InternalAgentRun> = new Map();

  constructor(options: AgentRunManagerOptions = {}) {
    this.persistenceDir = path.resolve(
      options.persistenceDir || path.resolve(process.cwd(), '.agent-runs')
    );
    this.stepExecutor = options.stepExecutor || executeAgentStep;
    this.planner = options.planner || new TaskPlanner();
    this.plannerEnabled =
      typeof options.enablePlanner === 'boolean' ? options.enablePlanner : isPlannerBetaEnabled();
    this.plannerStateFetcher =
      options.plannerStateFetcher ||
      (options.stepExecutor
        ? async () => ({ url: 'about:blank', title: 'Test Browser' })
        : defaultProductionPlannerStateFetcher);
    this.beginTaskFn = options.beginTaskFn || beginAgentTask;
    this.defaultMaxSteps = Math.max(1, Math.min(250, options.defaultMaxSteps ?? 120));
    this.stepDelayMs = Math.max(0, options.stepDelayMs ?? 30);
    this.includeInspectorOverride = options.includeInspector;

    this.loadPersistedRuns();
  }

  private shouldIncludeInspector(): boolean {
    if (typeof this.includeInspectorOverride === 'boolean') {
      return this.includeInspectorOverride;
    }
    return !getCoreAuthConfig().requireAuth;
  }

  private getRunFilePath(runId: string): string {
    const cleanId = normalizeRunId(runId);
    const resolved = path.resolve(this.persistenceDir, `${cleanId}.json`);
    if (!resolved.startsWith(this.persistenceDir + path.sep)) {
      throw new Error('Run persistence path escapes base directory.');
    }
    return resolved;
  }

  private loadPersistedRuns(): void {
    try {
      if (!fs.existsSync(this.persistenceDir)) return;
      const entries = fs.readdirSync(this.persistenceDir);
      for (const file of entries) {
        if (!file.endsWith('.json')) continue;
        const baseId = file.slice(0, -5);
        if (!SAFE_RUN_ID_RE.test(baseId)) continue;
        try {
          const fullPath = this.getRunFilePath(baseId);
          const raw = fs.readFileSync(fullPath, 'utf8');
          const data = JSON.parse(raw);
          if (!data || typeof data !== 'object') continue;

          const wasRunning = data.status === 'running';
          const restoredStatus: RunLifecycleStatus = wasRunning
            ? 'paused'
            : (data.status as RunLifecycleStatus) || 'idle';
          const restoredTaskStatus: TaskStatus = wasRunning
            ? 'pause'
            : (data.taskStatus as TaskStatus) || 'stop';
          const messages: ChatMessage[] = Array.isArray(data.messages)
            ? data.messages.slice(-MAX_STORED_MESSAGES)
            : [];

          if (wasRunning) {
            messages.push({
              id: `sys-restart-${Date.now()}`,
              sender: 'system',
              text: 'Server restarted while task was active. Click Resume to continue from current browser state.',
              timestamp: new Date().toISOString(),
            });
          }

          const taskDb = normalizeTaskDb(data.taskDb);
          const nowIso = new Date().toISOString();
          const run: InternalAgentRun = {
            runId: baseId,
            status: restoredStatus,
            taskStatus: restoredTaskStatus,
            isPlanning: false,
            target: data.target === 'cloud' || data.target === 'extension' ? data.target : 'auto',
            messages,
            activeTask: data.activeTask || null,
            taskDb,
            lastPlannerTrace: data.lastPlannerTrace || null,
            agentMemory: data.agentMemory || null,
            lastAction: data.lastAction || null,
            streamingTurn: null,
            processingRetryStatus: null,
            modelInputInspector: null,
            lastError: typeof data.lastError === 'string' ? data.lastError : null,
            stepCount: Number(data.stepCount || 0),
            maxSteps: Number(data.maxSteps || this.defaultMaxSteps),
            seq: Number(data.seq || 0),
            eventLog: [],
            subscribers: new Set(),
            generation: 0,
            abortController: null,
            activeLoopPromise: null,
            createdAt: typeof data.createdAt === 'string' ? data.createdAt : nowIso,
            updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : nowIso,
          };

          if (this.plannerEnabled) {
            const activeRecord = getActiveTaskRecord(run.taskDb);
            if (activeRecord) {
              run.activeTask = mergeActiveTaskRecordIntoAgentTask(
                activeRecord,
                run.activeTask,
                restoredTaskStatus
              );
            } else if (run.activeTask && wasRunning) {
              run.activeTask = { ...run.activeTask, status: 'pause' };
            }
          } else if (run.activeTask) {
            const { sub_tasks: _s, plan_revision: _pr, last_replan_reason: _lr, active_sub_task_id: _as, completed_sub_task_ids: _cs, ...cleanTask } = run.activeTask;
            run.activeTask = wasRunning ? { ...cleanTask, status: 'pause' } : cleanTask;
          }
          this.runs.set(baseId, run);
        } catch (err: any) {
          console.warn(`[AgentRunManager] Failed to load persisted run ${file}:`, err?.message || err);
        }
      }
    } catch (err: any) {
      console.warn('[AgentRunManager] Could not scan persisted runs directory:', err?.message || err);
    }
  }

  private persistRun(run: InternalAgentRun): void {
    try {
      fs.mkdirSync(this.persistenceDir, { recursive: true });
      const filePath = this.getRunFilePath(run.runId);
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      const payload = {
        runId: run.runId,
        status: run.status,
        taskStatus: run.taskStatus,
        target: run.target,
        messages: run.messages.slice(-MAX_STORED_MESSAGES),
        activeTask: run.activeTask,
        taskDb: run.taskDb,
        lastPlannerTrace: run.lastPlannerTrace,
        agentMemory: run.agentMemory,
        lastAction: run.lastAction,
        lastError: run.lastError,
        stepCount: run.stepCount,
        maxSteps: run.maxSteps,
        seq: run.seq,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err: any) {
      console.warn(`[AgentRunManager] Failed to persist run ${run.runId}:`, err?.message || err);
    }
  }

  private createBlankRun(runId: string): InternalAgentRun {
    const nowIso = new Date().toISOString();
    return {
      runId,
      status: 'idle',
      taskStatus: 'stop',
      isPlanning: false,
      target: 'auto',
      messages: [],
      activeTask: null,
      taskDb: createEmptyTaskDb(),
      lastPlannerTrace: null,
      agentMemory: null,
      lastAction: null,
      streamingTurn: null,
      processingRetryStatus: null,
      modelInputInspector: null,
      lastError: null,
      stepCount: 0,
      maxSteps: this.defaultMaxSteps,
      seq: 0,
      eventLog: [],
      subscribers: new Set(),
      generation: 0,
      abortController: null,
      activeLoopPromise: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  private getOrCreateRun(rawRunId?: string): InternalAgentRun {
    const runId = normalizeRunId(rawRunId);
    let run = this.runs.get(runId);
    if (!run) {
      run = this.createBlankRun(runId);
      this.runs.set(runId, run);
    }
    return run;
  }

  public getCurrentRunSnapshot(): PublicAgentRunSnapshot {
    for (const run of this.runs.values()) {
      if (run.status === 'running') {
        return this.toPublicSnapshot(run);
      }
    }
    if (this.runs.has(DEFAULT_RUN_ID)) {
      return this.toPublicSnapshot(this.runs.get(DEFAULT_RUN_ID)!);
    }
    let latest: InternalAgentRun | null = null;
    for (const run of this.runs.values()) {
      if (!latest || run.updatedAt > latest.updatedAt) {
        latest = run;
      }
    }
    return this.toPublicSnapshot(latest || this.getOrCreateRun(DEFAULT_RUN_ID));
  }

  public getRunSnapshot(rawRunId?: string): PublicAgentRunSnapshot {
    const run = this.getOrCreateRun(rawRunId);
    return this.toPublicSnapshot(run);
  }

  public getTaskDbView(rawRunId?: string): TaskDbAgentView {
    const run = this.getOrCreateRun(rawRunId);
    return getTaskDbAgentView(run.taskDb);
  }

  public toPublicSnapshot(run: InternalAgentRun): PublicAgentRunSnapshot {
    return {
      runId: run.runId,
      status: run.status,
      taskStatus: run.taskStatus,
      isProcessing: run.status === 'running',
      isPlanning: run.isPlanning,
      target: run.target,
      messages: [...run.messages],
      activeTask: run.activeTask ? { ...run.activeTask } : null,
      taskDbView: getTaskDbAgentView(run.taskDb),
      agentMemory: run.agentMemory ? { ...run.agentMemory } : null,
      lastAction: run.lastAction ? { ...run.lastAction } : null,
      streamingTurn: run.streamingTurn ? { ...run.streamingTurn } : null,
      processingRetryStatus: run.processingRetryStatus ? { ...run.processingRetryStatus } : null,
      modelInputInspector: this.shouldIncludeInspector() ? (run.modelInputInspector || null) : null,
      lastError: run.lastError,
      stepCount: run.stepCount,
      maxSteps: run.maxSteps,
      seq: run.seq,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  private emitReplayable(
    run: InternalAgentRun,
    type: AgentRunStreamEvent['type'],
    data: any
  ): AgentRunStreamEvent {
    run.seq += 1;
    run.updatedAt = new Date().toISOString();
    const evt: AgentRunStreamEvent = { type, seq: run.seq, data };
    run.eventLog.push(evt);
    if (run.eventLog.length > MAX_EVENT_LOG_SIZE) {
      run.eventLog.splice(0, run.eventLog.length - MAX_EVENT_LOG_SIZE);
    }
    for (const sub of run.subscribers) {
      try {
        sub(evt);
      } catch {}
    }
    return evt;
  }

  private emitEphemeral(
    run: InternalAgentRun,
    type: 'thinking' | 'agent_text' | 'retry' | 'streaming_sync',
    data: any
  ): void {
    const evt: AgentRunStreamEvent = { type, seq: run.seq, data };
    for (const sub of run.subscribers) {
      try {
        sub(evt);
      } catch {}
    }
  }

  public subscribe(
    rawRunId: string | undefined,
    afterSeq: number,
    listener: (event: AgentRunStreamEvent) => void
  ): () => void {
    const run = this.getOrCreateRun(rawRunId);
    run.subscribers.add(listener);

    const earliestBufferedSeq = run.eventLog.length > 0 ? run.eventLog[0].seq : run.seq + 1;
    if (afterSeq < 0 || afterSeq < earliestBufferedSeq - 1) {
      listener({
        type: 'snapshot',
        seq: run.seq,
        data: this.toPublicSnapshot(run),
      });
    } else {
      for (const evt of run.eventLog) {
        if (evt.seq > afterSeq) {
          listener(evt);
        }
      }
      if (run.status === 'running' && (run.streamingTurn || run.processingRetryStatus)) {
        listener({
          type: 'streaming_sync',
          seq: run.seq,
          data: {
            streamingTurn: run.streamingTurn,
            processingRetryStatus: run.processingRetryStatus,
          },
        });
      }
    }

    return () => {
      run.subscribers.delete(listener);
    };
  }

  private buildHistoryPayload(messages: ChatMessage[]) {
    return selectPromptHistoryWindow(messages).map((m) => ({
      role: m.sender,
      text: m.text,
      agent_text: m.text,
      thought: m.thought,
      visual_summary: m.visual_summary,
      action: m.action,
      agent_memory_delta: m.agent_memory_delta,
      action_receipt: m.action_receipt,
      task_status: m.task?.status,
      should_call_myself: m.myself,
      timestamp: m.timestamp,
    }));
  }

  private cancelInFlightLoop(run: InternalAgentRun): Promise<void> | null {
    run.generation += 1;
    if (run.abortController) {
      try {
        run.abortController.abort();
      } catch {}
      run.abortController = null;
    }
    return run.activeLoopPromise;
  }

  private async executePlannerPhase(
    run: InternalAgentRun,
    options: { isReplan: boolean; whyFailed?: string; signal: AbortSignal }
  ): Promise<void> {
    run.isPlanning = true;
    this.emitReplayable(run, 'status', {
      status: run.status,
      taskStatus: run.taskStatus,
      isProcessing: true,
      isPlanning: true,
      activeTask: run.activeTask,
      taskDbView: getTaskDbAgentView(run.taskDb),
    });

    try {
      const browserContext = await this.plannerStateFetcher(run.target);
      if (options.signal.aborted) return;

      const planResult = await this.planner.planTask({
        taskDbView: getTaskDbAgentView(run.taskDb),
        browserContext,
        agentMemory: run.agentMemory,
        isReplan: options.isReplan,
        whyFailed: options.whyFailed,
        signal: options.signal,
      });

      if (options.signal.aborted) return;

      const applied = applyPlanToTaskDb(run.taskDb, planResult.plan, {
        isReplan: options.isReplan,
        whyFailed: options.whyFailed,
      });
      run.taskDb = applied.taskDb;
      run.lastPlannerTrace = planResult.trace;

      const merged = mergeActiveTaskRecordIntoAgentTask(
        applied.activeTaskRecord,
        run.activeTask,
        'processing'
      );
      if (merged && options.isReplan) {
        merged.stagnant_count = 0;
        merged.consecutive_same_action_count = 0;
        merged.consecutive_same_action_key = undefined;
      }
      run.activeTask = merged;
    } finally {
      run.isPlanning = false;
      this.emitReplayable(run, 'status', {
        status: run.status,
        taskStatus: run.taskStatus,
        isProcessing: run.status === 'running',
        isPlanning: false,
        activeTask: run.activeTask,
        taskDbView: getTaskDbAgentView(run.taskDb),
      });
      this.persistRun(run);
    }
  }

  public async startOrSendMessage(params: {
    runId?: string;
    prompt: string;
    target?: RunTarget;
    history?: ChatMessage[];
    activeTask?: AgentTask | null;
    agentMemory?: AgentMemory | null;
    maxSteps?: number;
    isResume?: boolean;
  }): Promise<PublicAgentRunSnapshot> {
    const prompt = String(params.prompt || '').trim();
    if (!prompt) {
      throw new Error('Prompt is required.');
    }

    const run = this.getOrCreateRun(params.runId);
    const wasPausedBefore = run.status === 'paused' || run.taskStatus === 'pause';
    const prevLoop = this.cancelInFlightLoop(run);
    if (prevLoop) {
      await Promise.race([
        prevLoop.catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 2500)),
      ]);
    }

    if (params.target === 'cloud' || params.target === 'extension' || params.target === 'auto') {
      run.target = params.target;
    }
    if (Array.isArray(params.history)) {
      run.messages = params.history.slice(-MAX_STORED_MESSAGES);
    }
    if (params.activeTask !== undefined) {
      run.activeTask = params.activeTask;
    }
    if (params.agentMemory !== undefined) {
      run.agentMemory = params.agentMemory;
    }
    if (typeof params.maxSteps === 'number' && Number.isFinite(params.maxSteps)) {
      run.maxSteps = Math.max(1, Math.min(250, Math.round(params.maxSteps)));
    }

    if (this.plannerEnabled) {
      const prepared = prepareTaskDbForPrompt(run.taskDb, prompt, {
        isResume: params.isResume,
        wasPaused: wasPausedBefore,
      });
      run.taskDb = prepared.taskDb;
      run.activeTask = mergeActiveTaskRecordIntoAgentTask(
        prepared.activeTaskRecord,
        prepared.isNewTask ? null : run.activeTask,
        'processing'
      );
    } else if (params.isResume && run.activeTask) {
      const { sub_tasks: _s, plan_revision: _pr, last_replan_reason: _lr, active_sub_task_id: _as, completed_sub_task_ids: _cs, ...cleanTask } = run.activeTask;
      run.activeTask = { ...cleanTask, status: 'processing' };
    } else {
      // Planner (Beta) is unplugged: treat each new user message cleanly without dragging stale paused plans/sub-tasks
      run.activeTask = {
        title: prompt.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Browser Task',
        summary: prompt.slice(0, 240),
        approach: '',
        status: 'processing',
        original_prompt: prompt,
      };
    }

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender: 'user',
      text: prompt,
      timestamp: new Date().toISOString(),
    };
    run.messages.push(userMsg);
    if (run.messages.length > MAX_STORED_MESSAGES) {
      run.messages.splice(0, run.messages.length - MAX_STORED_MESSAGES);
    }

    run.status = 'running';
    run.taskStatus = 'processing';
    run.isPlanning = false;
    run.lastError = null;
    run.streamingTurn = null;
    run.processingRetryStatus = null;
    run.stepCount = 0;

    this.emitReplayable(run, 'message', { message: userMsg });
    this.emitReplayable(run, 'status', {
      status: run.status,
      taskStatus: run.taskStatus,
      isProcessing: true,
      isPlanning: false,
      activeTask: run.activeTask,
      taskDbView: getTaskDbAgentView(run.taskDb),
    });
    this.persistRun(run);

    this.launchRunLoop(run, prompt, false);
    return this.toPublicSnapshot(run);
  }

  public async pauseRun(rawRunId?: string): Promise<PublicAgentRunSnapshot> {
    const run = this.getOrCreateRun(rawRunId);
    this.cancelInFlightLoop(run);
    run.status = 'paused';
    run.taskStatus = 'pause';
    run.isPlanning = false;
    run.streamingTurn = null;
    run.processingRetryStatus = null;
    if (run.activeTask) {
      run.activeTask = { ...run.activeTask, status: 'pause' };
    }
    this.emitReplayable(run, 'status', {
      status: run.status,
      taskStatus: run.taskStatus,
      isProcessing: false,
      isPlanning: false,
      activeTask: run.activeTask,
      taskDbView: getTaskDbAgentView(run.taskDb),
    });
    this.persistRun(run);
    return this.toPublicSnapshot(run);
  }

  public async resumeRun(
    rawRunId?: string,
    target?: RunTarget
  ): Promise<PublicAgentRunSnapshot> {
    const run = this.getOrCreateRun(rawRunId);
    if (run.status === 'running') {
      return this.toPublicSnapshot(run);
    }
    return this.startOrSendMessage({
      runId: run.runId,
      prompt: 'Resume current task from current page state',
      target: target || run.target,
      isResume: true,
    });
  }

  public async stopRun(rawRunId?: string): Promise<PublicAgentRunSnapshot> {
    const run = this.getOrCreateRun(rawRunId);
    this.cancelInFlightLoop(run);
    run.status = 'stopped';
    run.taskStatus = 'stop';
    run.isPlanning = false;
    const finalized = finalizeActiveTaskInDb(run.taskDb, 'failed', 'Stopped by user');
    run.taskDb = finalized.taskDb;
    run.activeTask = null;
    run.streamingTurn = null;
    run.processingRetryStatus = null;
    this.emitReplayable(run, 'status', {
      status: run.status,
      taskStatus: run.taskStatus,
      isProcessing: false,
      isPlanning: false,
      activeTask: null,
      taskDbView: getTaskDbAgentView(run.taskDb),
    });
    this.persistRun(run);
    return this.toPublicSnapshot(run);
  }

  public async resetRun(rawRunId?: string): Promise<PublicAgentRunSnapshot> {
    const run = this.getOrCreateRun(rawRunId);
    const prevLoop = this.cancelInFlightLoop(run);
    if (prevLoop) {
      await Promise.race([
        prevLoop.catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 1500)),
      ]);
    }

    run.status = 'idle';
    run.taskStatus = 'stop';
    run.isPlanning = false;
    run.messages = [];
    run.activeTask = null;
    run.taskDb = createEmptyTaskDb();
    run.lastPlannerTrace = null;
    run.agentMemory = null;
    run.lastAction = null;
    run.streamingTurn = null;
    run.processingRetryStatus = null;
    run.modelInputInspector = null;
    run.lastError = null;
    run.stepCount = 0;

    this.emitReplayable(run, 'snapshot', this.toPublicSnapshot(run));
    this.persistRun(run);
    return this.toPublicSnapshot(run);
  }

  private launchRunLoop(
    run: InternalAgentRun,
    initialPrompt: string,
    initialMyself: boolean
  ): void {
    const myGen = run.generation;
    const abortController = new AbortController();
    run.abortController = abortController;

    let loopPromise: Promise<void> | null = null;
    loopPromise = (async () => {
      const endAgentTask = this.beginTaskFn();
      let currentPrompt = initialPrompt;
      let isMyself = initialMyself;

      try {
        if (this.plannerEnabled && taskDbNeedsInitialPlanning(run.taskDb)) {
          await this.executePlannerPhase(run, {
            isReplan: false,
            signal: abortController.signal,
          });
          if (myGen !== run.generation || abortController.signal.aborted) {
            return;
          }
        }

        while (myGen === run.generation && !abortController.signal.aborted) {
          if (run.stepCount >= run.maxSteps) {
            const capMsg: ChatMessage = {
              id: `sys-cap-${Date.now()}`,
              sender: 'agent',
              text: `Paused after reaching the safety cap of ${run.maxSteps} autonomous steps. Click Resume or send a follow-up message to continue.`,
              timestamp: new Date().toISOString(),
            };
            run.messages.push(capMsg);
            run.status = 'paused';
            run.taskStatus = 'pause';
            if (run.activeTask) run.activeTask = { ...run.activeTask, status: 'pause' };
            run.streamingTurn = null;
            run.processingRetryStatus = null;
            this.emitReplayable(run, 'message', { message: capMsg });
            this.emitReplayable(run, 'status', {
              status: run.status,
              taskStatus: run.taskStatus,
              isProcessing: false,
              isPlanning: false,
              activeTask: run.activeTask,
              taskDbView: getTaskDbAgentView(run.taskDb),
            });
            this.persistRun(run);
            break;
          }

          run.stepCount += 1;
          run.streamingTurn = null;
          run.processingRetryStatus = null;
          const turnStartMs = Date.now();
          const historyPayload = this.buildHistoryPayload(run.messages);
          const taskDbView = getTaskDbAgentView(run.taskDb);

          const data = await this.stepExecutor({
            user_prompt: currentPrompt,
            myself: isMyself,
            timestamp: new Date().toISOString(),
            history: historyPayload,
            active_task: run.activeTask,
            agent_memory: run.agentMemory,
            task_db_view: this.plannerEnabled ? taskDbView : null,
            planner_trace: this.plannerEnabled ? run.lastPlannerTrace : null,
            planner_enabled: this.plannerEnabled,
            execute_action: true,
            target: run.target === 'auto' ? undefined : run.target,
            stream: true,
            signal: abortController.signal,
            onRetry: (evt: AgentRetryEvent) => {
              if (myGen !== run.generation || abortController.signal.aborted) return;
              run.streamingTurn = null;
              run.processingRetryStatus = evt;
              this.emitEphemeral(run, 'retry', evt);
            },
            onStreamDelta: (delta) => {
              if (myGen !== run.generation || abortController.signal.aborted) return;
              if (delta.kind === 'thinking') {
                run.streamingTurn = {
                  thinking: (run.streamingTurn?.thinking || '') + delta.text,
                  agentText: run.streamingTurn?.agentText || '',
                };
                this.emitEphemeral(run, 'thinking', { text: delta.text });
              } else if (delta.kind === 'agent_text') {
                run.streamingTurn = {
                  thinking: run.streamingTurn?.thinking || '',
                  agentText: (run.streamingTurn?.agentText || '') + delta.text,
                };
                this.emitEphemeral(run, 'agent_text', { text: delta.text });
              }
            },
          });

          if (myGen !== run.generation || abortController.signal.aborted) {
            break;
          }

          run.streamingTurn = null;
          run.processingRetryStatus = null;

          if (data.modelInputInspector) {
            run.modelInputInspector = data.modelInputInspector;
          }
          if (data.task) {
            if (this.plannerEnabled) {
              const synced = syncActiveTaskSubTasks(run.taskDb, {
                completedSubTaskIds: data.task.completed_sub_task_ids,
                activeSubTaskId: data.task.active_sub_task_id,
                approach: data.task.approach,
                summary: data.task.summary,
                title: data.task.title,
              });
              run.taskDb = synced.taskDb;
              run.activeTask = mergeActiveTaskRecordIntoAgentTask(
                synced.activeTaskRecord,
                data.task,
                data.task_status || run.taskStatus
              );
            } else {
              const { sub_tasks: _s, plan_revision: _pr, last_replan_reason: _lr, active_sub_task_id: _as, completed_sub_task_ids: _cs, ...cleanIncoming } = data.task;
              run.activeTask = {
                ...(run.activeTask || {}),
                ...cleanIncoming,
                status: data.task_status || run.taskStatus,
              };
            }
          }
          if (data.agent_memory) {
            run.agentMemory = data.agent_memory;
          }
          if (data.task_status) {
            run.taskStatus = data.task_status;
          }
          if (data.action) {
            run.lastAction = data.action;
          }

          let responseText = data.agent_text || '';
          if (!responseText && data.thought) {
            responseText = data.thought;
          }

          const isReplanRequested =
            Boolean(data.replan_request) ||
            String(data.action?.type || '').toLowerCase() === 'request_replan';

          const shouldContinue =
            myGen === run.generation &&
            !abortController.signal.aborted &&
            (isReplanRequested ||
              (data.action?.type !== 'finish' &&
                data.task_status === 'processing' &&
                data.should_call_myself === true));

          if (!shouldContinue) {
            run.status = data.task_status === 'pause' ? 'paused' : 'completed';
            if (data.task_status === 'stop' && data.action?.type === 'finish') {
              run.taskStatus = 'stop';
            }
            if (run.status === 'completed' && this.plannerEnabled) {
              const finalized = finalizeActiveTaskInDb(run.taskDb, 'completed');
              run.taskDb = finalized.taskDb;
              if (finalized.finalizedRecord) {
                run.activeTask = mergeActiveTaskRecordIntoAgentTask(
                  finalized.finalizedRecord,
                  run.activeTask,
                  'stop'
                );
              }
            }
          }

          const replyTimestamp = data.timestamp || new Date().toISOString();
          const turnLatencyMs =
            typeof data.latencyMs === 'number' && Number.isFinite(data.latencyMs)
              ? data.latencyMs
              : Math.max(1, Date.now() - turnStartMs);

          const agentMsg: ChatMessage = {
            id: `agent-${Date.now()}-${run.stepCount}`,
            sender: 'agent',
            text: responseText,
            thought: data.thought || '',
            reasoning: data.reasoning || '',
            visual_summary: data.visual_summary || '',
            action: data.action,
            action_receipt: data.action_receipt,
            task: run.activeTask || data.task,
            agent_memory: data.agent_memory,
            agent_memory_delta: data.agent_memory_delta,
            decisionGate: data.decisionGate,
            gear: data.gear,
            attemptsUsed: data.attemptsUsed,
            retryEvents: data.retryEvents,
            latencyMs: turnLatencyMs,
            myself: isMyself,
            timestamp: replyTimestamp,
          };

          run.messages.push(agentMsg);
          if (run.messages.length > MAX_STORED_MESSAGES) {
            run.messages.splice(0, run.messages.length - MAX_STORED_MESSAGES);
          }

          this.emitReplayable(run, 'step_result', {
            message: agentMsg,
            taskStatus: run.taskStatus,
            status: run.status,
            isProcessing: shouldContinue,
            isPlanning: false,
            activeTask: run.activeTask,
            taskDbView: getTaskDbAgentView(run.taskDb),
            agentMemory: run.agentMemory,
            lastAction: run.lastAction,
            modelInputInspector: this.shouldIncludeInspector() ? run.modelInputInspector : null,
            browserState: data.browserState as RealBrowserStateResponse | undefined,
            isChromium: Boolean(data.isChromium),
            isLocalBrowser: Boolean(data.isLocalBrowser),
          });
          this.persistRun(run);

          if (!shouldContinue) {
            break;
          }

          if (isReplanRequested) {
            if (this.plannerEnabled) {
              const whyFailed = String(
                data.replan_request?.why_failed ||
                  data.action?.why_failed ||
                  data.action?.summary ||
                  'Current sub-task plan failed or blocked'
              ).trim();
              await this.executePlannerPhase(run, {
                isReplan: true,
                whyFailed,
                signal: abortController.signal,
              });
              if (myGen !== run.generation || abortController.signal.aborted) {
                break;
              }
              currentPrompt = `[PLANNER REVISED PLAN]: Previous approach failed ("${whyFailed}"). Completed sub-tasks were preserved. Continue immediately with the new active sub-task.`;
              isMyself = true;
            } else {
              currentPrompt = 'Planner (Beta) is disabled. Choose a direct browser action or alternate route to continue.';
              isMyself = true;
            }
          } else {
            currentPrompt = '';
            isMyself = true;
          }

          if (this.stepDelayMs > 0) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, this.stepDelayMs);
              const onAbort = () => {
                clearTimeout(timer);
                resolve();
              };
              abortController.signal.addEventListener('abort', onAbort, { once: true });
            });
          }
        }
      } catch (err: any) {
        if (myGen !== run.generation || abortController.signal.aborted || err?.name === 'AbortError') {
          return;
        }

        const finalized = finalizeActiveTaskInDb(run.taskDb, 'failed', err?.message || 'Run errored');
        run.taskDb = finalized.taskDb;

        if (err instanceof AgentTargetNotConnectedError) {
          const msgText = err.payload?.agent_text || err.message;
          const sysMsg: ChatMessage = {
            id: `sys-err-${Date.now()}`,
            sender: 'agent',
            text: msgText,
            timestamp: new Date().toISOString(),
          };
          run.messages.push(sysMsg);
          run.status = 'error';
          run.taskStatus = 'stop';
          run.isPlanning = false;
          run.lastError = msgText;
          run.streamingTurn = null;
          run.processingRetryStatus = null;
          this.emitReplayable(run, 'error', {
            message: sysMsg,
            error: msgText,
            taskStatus: 'stop',
            status: 'error',
            taskDbView: getTaskDbAgentView(run.taskDb),
          });
          this.persistRun(run);
          return;
        }

        const classified = classifyAgentStepError(err);
        const userErrorText =
          err instanceof LlmDiagnosticError &&
          err.category === 'AUTH_OR_CONFIG_ERROR' &&
          err.message.includes('GEMINI_API_KEY')
            ? err.message
            : classified.friendlyMessage;
        const errMsg: ChatMessage = {
          id: `sys-err-${Date.now()}`,
          sender: 'agent',
          text: userErrorText,
          timestamp: new Date().toISOString(),
        };
        run.messages.push(errMsg);
        if (run.messages.length > MAX_STORED_MESSAGES) {
          run.messages.splice(0, run.messages.length - MAX_STORED_MESSAGES);
        }
        run.status = 'error';
        run.taskStatus = 'stop';
        run.isPlanning = false;
        run.lastError = userErrorText;
        run.streamingTurn = null;
        run.processingRetryStatus = null;

        this.emitReplayable(run, 'error', {
          message: errMsg,
          error: userErrorText,
          errorOrigin: classified.errorOrigin,
          errorCategory: classified.errorCategory,
          taskStatus: 'stop',
          status: 'error',
          taskDbView: getTaskDbAgentView(run.taskDb),
        });
        this.persistRun(run);
      } finally {
        if (run.abortController === abortController) {
          run.abortController = null;
        }
        if (run.activeLoopPromise === loopPromise) {
          run.activeLoopPromise = null;
        }
        endAgentTask();
      }
    })();

    run.activeLoopPromise = loopPromise;
  }
}

export const agentRunManager = new AgentRunManager();
