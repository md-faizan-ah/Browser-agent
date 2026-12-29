import fs from 'fs';
import path from 'path';
import { chromiumManager } from '../../chromiumManager.ts';
import { llmGateway } from '../../llmProvider.ts';
import { AgentRunManager } from '../agent/runManager.ts';
import {
  BENCHMARK_BATCHES,
  getBenchmarkBatchById,
  parseCustomTasksInput,
} from './datasets.ts';
import { judgeBenchmarkResult } from './judge.ts';
import {
  fetchRemoteDataset,
  getRemoteDatasetSpec,
  listRemoteDatasetSummaries,
  sampleTasksByDomain,
} from './remoteDatasets.ts';
import type {
  BenchmarkLiveMessage,
  BenchmarkLiveTaskState,
  BenchmarkSamplingMode,
  BenchmarkSession,
  BenchmarkStateResponse,
  BenchmarkStepTrace,
  BenchmarkSummary,
  BenchmarkTask,
  BenchmarkTaskResult,
  BenchmarkTaskStatus,
  BenchmarkVerdict,
  RemoteDatasetId,
  StartBenchmarkRequest,
} from './types.ts';

export interface BenchmarkRunnerOptions {
  baseDir?: string;
  isolatedRunManager?: AgentRunManager;
  prepareBrowserFn?: (startUrl: string, shouldResetSession: boolean) => Promise<void>;
  captureFinalStateFn?: () => Promise<{
    url?: string;
    title?: string;
    accessibilityTree?: string;
    screenshotBase64?: string;
  }>;
  rateLimitCooldownMs?: number;
  maxTaskRateLimitRetries?: number;
  maxConsecutiveRateLimitFailures?: number;
  betweenTaskDelayMs?: number;
  pollIntervalMs?: number;
}

function isRateLimitFailure(
  status: BenchmarkTaskStatus,
  stopReason?: string,
  finalAnswer?: string
): boolean {
  if (status !== 'error' && status !== 'paused') return false;
  const text = `${stopReason || ''} ${finalAnswer || ''}`;
  return /\b429\b|rate\s*limit|too\s*many\s*requests/i.test(text);
}

const MAX_STORED_SESSIONS = 25;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

function getCurrentModelLabel(): string {
  try {
    const cfg = llmGateway.getPublicConfig();
    const model = String(cfg?.custom?.model || '').trim();
    const provider = String(cfg?.provider || 'llm').trim();
    return model ? `${provider}:${model}` : provider;
  } catch {
    return 'unknown';
  }
}

export function computeBenchmarkSummary(results: BenchmarkTaskResult[]): BenchmarkSummary {
  const total = results.length;
  let pending = 0;
  let running = 0;
  let completedRuns = 0;
  let pausedRuns = 0;
  let failedRuns = 0;
  let timeoutRuns = 0;
  let passCount = 0;
  let failCount = 0;
  let blockedCount = 0;
  let unjudgedCount = 0;
  let stepSum = 0;
  let durationSum = 0;
  let finishedCount = 0;

  for (const r of results) {
    if (r.status === 'pending') pending++;
    else if (r.status === 'running') running++;
    else {
      finishedCount++;
      stepSum += r.steps;
      durationSum += r.durationMs;
      if (r.status === 'completed') completedRuns++;
      else if (r.status === 'paused') pausedRuns++;
      else if (r.status === 'timeout') timeoutRuns++;
      else failedRuns++;
    }

    if (r.verdict === 'pass') passCount++;
    else if (r.verdict === 'fail') failCount++;
    else if (r.verdict === 'blocked') blockedCount++;
    else unjudgedCount++;
  }

  const gradedNonBlocked = passCount + failCount;
  return {
    total,
    finished: finishedCount,
    pending,
    running,
    completedRuns,
    pausedRuns,
    failedRuns,
    timeoutRuns,
    passCount,
    failCount,
    blockedCount,
    unjudgedCount,
    passRate: gradedNonBlocked > 0 ? Math.round((passCount / gradedNonBlocked) * 1000) / 10 : null,
    avgSteps: finishedCount > 0 ? Math.round((stepSum / finishedCount) * 10) / 10 : null,
    avgDurationMs: finishedCount > 0 ? Math.round(durationSum / finishedCount) : null,
  };
}

function csvCell(value: unknown): string {
  const s = String(value ?? '');
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export class BenchmarkRunner {
  private readonly baseDir: string;
  private readonly resultsFile: string;
  private readonly screenshotsDir: string;
  private readonly isolatedRunManager: AgentRunManager;
  private readonly prepareBrowserFn?: BenchmarkRunnerOptions['prepareBrowserFn'];
  private readonly captureFinalStateFn?: BenchmarkRunnerOptions['captureFinalStateFn'];
  private readonly rateLimitCooldownMs: number;
  private readonly maxTaskRateLimitRetries: number;
  private readonly maxConsecutiveRateLimitFailures: number;
  private readonly betweenTaskDelayMs: number;
  private readonly pollIntervalMs: number;
  private sessions: BenchmarkSession[] = [];
  private activeSessionId: string | null = null;
  private activeRunId: string | null = null;
  private cooldownUntilMs: number | null = null;
  private cooldownReason: string | null = null;
  private abortController: AbortController | null = null;
  private activePromise: Promise<void> | null = null;

  constructor(baseDirOrOptions?: string | BenchmarkRunnerOptions) {
    const opts: BenchmarkRunnerOptions =
      typeof baseDirOrOptions === 'string' ? { baseDir: baseDirOrOptions } : baseDirOrOptions || {};
    this.baseDir = path.resolve(opts.baseDir || path.resolve(process.cwd(), '.benchmark-runs'));
    this.resultsFile = path.join(this.baseDir, 'results.json');
    this.screenshotsDir = path.join(this.baseDir, 'screenshots');
    this.prepareBrowserFn = opts.prepareBrowserFn;
    this.captureFinalStateFn = opts.captureFinalStateFn;
    this.rateLimitCooldownMs = Math.max(0, opts.rateLimitCooldownMs ?? 15_000);
    this.maxTaskRateLimitRetries = Math.max(0, opts.maxTaskRateLimitRetries ?? 1);
    this.maxConsecutiveRateLimitFailures = Math.max(1, opts.maxConsecutiveRateLimitFailures ?? 3);
    this.betweenTaskDelayMs = Math.max(0, opts.betweenTaskDelayMs ?? 1200);
    this.pollIntervalMs = Math.max(10, opts.pollIntervalMs ?? 500);
    // Fully isolated AgentRunManager instance so benchmark runs never touch .agent-runs/ or the main chat session
    this.isolatedRunManager =
      opts.isolatedRunManager ||
      new AgentRunManager({
        persistenceDir: path.join(this.baseDir, 'agent-traces'),
        includeInspector: false,
        stepDelayMs: 30,
      });
    this.loadSessions();
  }

  private loadSessions(): void {
    try {
      if (!fs.existsSync(this.resultsFile)) return;
      const raw = fs.readFileSync(this.resultsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      this.sessions = parsed.slice(-MAX_STORED_SESSIONS).map((s: BenchmarkSession) => {
        const wasRunning = s.status === 'running' || s.status === 'stopping';
        const results = Array.isArray(s.results)
          ? s.results.map((r) =>
              r.status === 'running' ? { ...r, status: 'stopped' as BenchmarkTaskStatus } : r
            )
          : [];
        return {
          ...s,
          status: wasRunning ? 'stopped' : s.status,
          currentTaskId: null,
          results,
          summary: computeBenchmarkSummary(results),
        };
      });
    } catch (err: any) {
      console.warn('[Benchmark] Could not load persisted sessions:', err?.message || err);
      this.sessions = [];
    }
  }

  private persistSessions(): void {
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      const trimmed = this.sessions.slice(-MAX_STORED_SESSIONS);
      this.sessions = trimmed;
      const tmp = `${this.resultsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf8');
      fs.renameSync(tmp, this.resultsFile);
    } catch (err: any) {
      console.warn('[Benchmark] Could not persist sessions:', err?.message || err);
    }
  }

  private saveScreenshot(sessionId: string, taskId: string, dataUrl?: string | null): string | null {
    if (!dataUrl || typeof dataUrl !== 'string') return null;
    const match = dataUrl.match(/^data:image\/(jpeg|jpg|png);base64,(.+)$/i);
    if (!match) return null;
    try {
      const ext = match[1].toLowerCase() === 'png' ? 'png' : 'jpg';
      const dir = path.join(this.screenshotsDir, sessionId);
      fs.mkdirSync(dir, { recursive: true });
      const filename = `${taskId}.${ext}`;
      const fullPath = path.join(dir, filename);
      fs.writeFileSync(fullPath, Buffer.from(match[2], 'base64'));
      return filename;
    } catch {
      return null;
    }
  }

  public resolveScreenshotPath(sessionId: string, taskId: string): string | null {
    if (!SAFE_ID_RE.test(sessionId) || !SAFE_ID_RE.test(taskId)) return null;
    const session = this.sessions.find((s) => s.id === sessionId);
    const result = session?.results.find((r) => r.taskId === taskId);
    if (!result?.screenshotFile || !/^[a-zA-Z0-9_-]+\.(jpg|png)$/.test(result.screenshotFile)) {
      return null;
    }
    const resolved = path.resolve(this.screenshotsDir, sessionId, result.screenshotFile);
    if (!resolved.startsWith(this.screenshotsDir + path.sep)) return null;
    return fs.existsSync(resolved) ? resolved : null;
  }

  private buildLiveTaskState(): BenchmarkLiveTaskState | null {
    if (!this.activeSessionId) return null;
    const session = this.getSession(this.activeSessionId);
    if (!session || !session.currentTaskId) return null;
    const result = session.results.find((r) => r.taskId === session.currentTaskId);
    if (!result) return null;

    let snap: ReturnType<AgentRunManager['getRunSnapshot']> | null = null;
    if (this.activeRunId) {
      try {
        snap = this.isolatedRunManager.getRunSnapshot(this.activeRunId);
      } catch {
        snap = null;
      }
    }

    const recentMessages: BenchmarkLiveMessage[] = (snap?.messages || [])
      .slice(-14)
      .map((m) => ({
        id: m.id,
        sender: m.sender,
        directorRole: m.directorRole,
        text: String(m.text || '').slice(0, 600),
        thought: m.thought ? String(m.thought).slice(0, 280) : undefined,
        actionType: m.action?.type,
        actionSummary: m.action?.summary ? String(m.action.summary).slice(0, 160) : undefined,
        receiptTag: m.action_receipt?.tag,
        receiptSummary: m.action_receipt?.summary
          ? String(m.action_receipt.summary).slice(0, 180)
          : undefined,
        timestamp: m.timestamp,
      }));

    const cooldownRemainingMs =
      this.cooldownUntilMs && this.cooldownUntilMs > Date.now()
        ? Math.max(0, this.cooldownUntilMs - Date.now())
        : 0;

    return {
      sessionId: session.id,
      taskId: result.taskId,
      site: result.site,
      prompt: result.prompt,
      status: result.status,
      steps: result.steps,
      maxSteps: session.maxSteps,
      directorEnabled: session.directorEnabled !== false,
      isDirecting: Boolean(snap?.isDirecting),
      activeMissionGoal: snap?.directorState?.activeMission?.goal,
      currentUrl: result.finalUrl || undefined,
      currentTitle: result.finalTitle || undefined,
      ...(cooldownRemainingMs > 0
        ? {
            cooldownRemainingMs,
            cooldownReason: this.cooldownReason || 'Cooling down after rate limit...',
          }
        : {}),
      ...(snap?.streamingTurn?.thinking ? { streamingThought: snap.streamingTurn.thinking } : {}),
      ...(snap?.streamingTurn?.agentText ? { streamingText: snap.streamingTurn.agentText } : {}),
      retryStatus: snap?.processingRetryStatus || null,
      recentMessages,
    };
  }

  public getState(): BenchmarkStateResponse {
    return {
      running: Boolean(this.activeSessionId),
      activeSessionId: this.activeSessionId,
      modelLabel: getCurrentModelLabel(),
      visionEnabled: llmGateway.hasVisionCapability(),
      batches: BENCHMARK_BATCHES.map((b) => ({
        id: b.id,
        name: b.name,
        description: b.description,
        taskCount: b.tasks.length,
        sites: Array.from(new Set(b.tasks.map((t) => t.site))),
        tasks: b.tasks,
      })),
      remoteDatasets: listRemoteDatasetSummaries(),
      sessions: [...this.sessions].reverse(),
      liveTask: this.buildLiveTaskState(),
    };
  }

  public getSession(sessionId: string): BenchmarkSession | null {
    return this.sessions.find((s) => s.id === sessionId) || null;
  }

  public async startBenchmarkAsync(req: StartBenchmarkRequest): Promise<BenchmarkSession> {
    if (this.activeSessionId) {
      throw new Error('A benchmark run is already in progress. Stop it before starting a new one.');
    }
    const remoteId = (req.remoteSource || (getRemoteDatasetSpec(req.batchId) ? req.batchId : '')) as RemoteDatasetId;
    if (!remoteId) {
      return this.startBenchmark(req);
    }
    const dataset = await fetchRemoteDataset(remoteId, {
      cacheDir: path.resolve(this.baseDir, 'datasets-cache'),
    });
    const siteFilter = Array.isArray(req.sites)
      ? req.sites.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    const mode: BenchmarkSamplingMode =
      req.samplingMode === 'per_domain' || req.samplingMode === 'all' ? req.samplingMode : 'balanced';
    const sampled = sampleTasksByDomain(dataset.tasks, {
      mode,
      totalLimit: req.sampleLimit,
      perDomainLimit: req.perDomainLimit,
      sites: siteFilter,
    });
    let tasks = sampled.tasks;
    const taskIdFilter = Array.isArray(req.taskIds)
      ? req.taskIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    if (taskIdFilter.length > 0) {
      const allowed = new Set(taskIdFilter);
      tasks = tasks.filter((t) => allowed.has(t.id));
    }
    if (tasks.length === 0) {
      throw new Error('No tasks matched the selected dataset and filters.');
    }
    const batchName = `${dataset.name === 'Magnitude Patched WebVoyager' ? 'Magnitude Patched' : 'WebVoyager Official'} — ${sampled.label}`;
    return this.createAndLaunchSession({ ...req, batchId: remoteId }, batchName, tasks, siteFilter);
  }

  public startBenchmark(req: StartBenchmarkRequest): BenchmarkSession {
    if (this.activeSessionId) {
      throw new Error('A benchmark run is already in progress. Stop it before starting a new one.');
    }

    let batchName = 'Custom Batch';
    let tasks: BenchmarkTask[] = [];

    if (req.batchId === 'custom') {
      tasks = parseCustomTasksInput(req.customTasksJsonl || '');
      batchName = `Custom JSONL (${tasks.length})`;
    } else {
      const batch = getBenchmarkBatchById(req.batchId);
      if (!batch) {
        throw new Error(`Unknown benchmark batch "${req.batchId}".`);
      }
      batchName = batch.name;
      tasks = [...batch.tasks];
    }

    const siteFilter = Array.isArray(req.sites)
      ? req.sites.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    if (siteFilter.length > 0) {
      const allowed = new Set(siteFilter.map((s) => s.toLowerCase()));
      tasks = tasks.filter((t) => allowed.has(t.site.toLowerCase()));
    }

    const taskIdFilter = Array.isArray(req.taskIds)
      ? req.taskIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    if (taskIdFilter.length > 0) {
      const allowed = new Set(taskIdFilter);
      tasks = tasks.filter((t) => allowed.has(t.id));
    }

    if (tasks.length === 0) {
      throw new Error('No tasks matched the selected batch and filters.');
    }

    return this.createAndLaunchSession(req, batchName, tasks, siteFilter);
  }

  private createAndLaunchSession(
    req: StartBenchmarkRequest,
    batchName: string,
    tasks: BenchmarkTask[],
    siteFilter: string[]
  ): BenchmarkSession {

    const maxSteps = Math.max(1, Math.min(40, Math.round(Number(req.maxSteps || 15))));
    const taskTimeoutSec = Math.max(20, Math.min(600, Math.round(Number(req.taskTimeoutSec || 120))));
    const autoJudge = Boolean(req.autoJudge);
    const resetBetweenTasks = Boolean(req.resetBetweenTasks);
    const directorEnabled = req.directorEnabled !== false;
    const nowIso = new Date().toISOString();
    const sessionId = `bench-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const results: BenchmarkTaskResult[] = tasks.map((t) => ({
      taskId: t.id,
      site: t.site,
      startUrl: t.startUrl,
      prompt: t.prompt,
      status: 'pending',
      steps: 0,
      durationMs: 0,
      startedAt: nowIso,
      finalUrl: '',
      finalTitle: '',
      finalAnswer: '',
      stepsTrace: [],
      verdict: 'unjudged',
    }));

    const session: BenchmarkSession = {
      id: sessionId,
      batchId: req.batchId,
      batchName,
      status: 'running',
      modelLabel: getCurrentModelLabel(),
      visionEnabled: llmGateway.hasVisionCapability(),
      maxSteps,
      taskTimeoutSec,
      autoJudge,
      resetBetweenTasks,
      directorEnabled,
      siteFilter,
      currentTaskId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      results,
      summary: computeBenchmarkSummary(results),
    };

    this.sessions.push(session);
    this.activeSessionId = sessionId;
    this.abortController = new AbortController();
    this.persistSessions();

    const signal = this.abortController.signal;
    this.activePromise = this.runSessionLoop(session, Boolean(req.resetSessionBeforeStart), signal).finally(
      () => {
        if (this.activeSessionId === sessionId) {
          this.activeSessionId = null;
          this.abortController = null;
          this.activePromise = null;
        }
      }
    );

    return session;
  }

  public async stopBenchmark(): Promise<BenchmarkSession | null> {
    if (!this.activeSessionId) return null;
    const session = this.getSession(this.activeSessionId);
    if (session) {
      session.status = 'stopping';
      session.updatedAt = new Date().toISOString();
      if (session.currentTaskId) {
        const runId = `${session.id}-${session.currentTaskId}`.slice(0, 64);
        await this.isolatedRunManager.stopRun(runId).catch(() => {});
      }
    }
    this.abortController?.abort();
    await this.activePromise?.catch(() => {});
    return session;
  }

  public setManualVerdict(
    sessionId: string,
    taskId: string,
    verdict: BenchmarkVerdict,
    reason?: string
  ): BenchmarkSession {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('Benchmark session not found.');
    const result = session.results.find((r) => r.taskId === taskId);
    if (!result) throw new Error('Benchmark task result not found.');
    result.verdict = verdict;
    result.judgeSource = 'manual';
    if (reason !== undefined) result.judgeReason = String(reason || '').trim().slice(0, 320);
    result.judgedAt = new Date().toISOString();
    session.summary = computeBenchmarkSummary(session.results);
    session.updatedAt = result.judgedAt;
    this.persistSessions();
    return session;
  }

  public async runJudge(sessionId: string, taskId?: string): Promise<BenchmarkSession> {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('Benchmark session not found.');

    const targets = taskId
      ? session.results.filter((r) => r.taskId === taskId)
      : session.results.filter((r) => r.status !== 'pending' && r.status !== 'running' && r.verdict === 'unjudged');

    if (targets.length === 0) {
      return session;
    }

    for (const r of targets) {
      try {
        const shotPath = this.resolveScreenshotPath(session.id, r.taskId);
        const out = await judgeBenchmarkResult(r, shotPath);
        r.verdict = out.verdict;
        r.judgeSource = 'llm';
        r.judgeReason = out.reason;
        r.judgedAt = new Date().toISOString();
      } catch (err: any) {
        r.judgeSource = 'llm';
        r.judgeReason = `Judge error: ${err?.message || err}`.slice(0, 260);
      }
      session.summary = computeBenchmarkSummary(session.results);
      session.updatedAt = new Date().toISOString();
      this.persistSessions();
    }

    return session;
  }

  public deleteSession(sessionId: string): boolean {
    if (!SAFE_ID_RE.test(sessionId)) throw new Error('Invalid sessionId.');
    if (this.activeSessionId === sessionId) {
      throw new Error('Cannot delete a running benchmark session. Stop it first.');
    }
    const idx = this.sessions.findIndex((s) => s.id === sessionId);
    if (idx === -1) return false;
    this.sessions.splice(idx, 1);
    this.persistSessions();
    try {
      const shotDir = path.join(this.screenshotsDir, sessionId);
      if (shotDir.startsWith(this.screenshotsDir + path.sep) && fs.existsSync(shotDir)) {
        fs.rmSync(shotDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup error
    }
    return true;
  }

  public exportSessionCsv(sessionId: string): string {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('Benchmark session not found.');
    const headers = [
      'session_id',
      'model',
      'task_id',
      'site',
      'status',
      'verdict',
      'judge_source',
      'steps',
      'duration_sec',
      'start_url',
      'final_url',
      'prompt',
      'final_answer',
      'judge_reason',
    ];
    const rows = [headers.join(',')];
    for (const r of session.results) {
      rows.push(
        [
          session.id,
          session.modelLabel,
          r.taskId,
          r.site,
          r.status,
          r.verdict,
          r.judgeSource || '',
          r.steps,
          (r.durationMs / 1000).toFixed(2),
          r.startUrl,
          r.finalUrl,
          r.prompt,
          r.finalAnswer,
          r.judgeReason || '',
        ]
          .map(csvCell)
          .join(',')
      );
    }
    return rows.join('\n');
  }

  private async prepareBrowserForTask(startUrl: string, shouldResetSession: boolean): Promise<void> {
    if (this.prepareBrowserFn) {
      await this.prepareBrowserFn(startUrl, shouldResetSession);
      return;
    }
    if (shouldResetSession) {
      await chromiumManager.resetSession();
    } else {
      await chromiumManager.init();
      // Close any leftover background tabs so each task begins cleanly on one tab
      const tabs = await chromiumManager.getTabs().catch(() => []);
      if (tabs.length > 1) {
        const keepId = tabs[0].id;
        for (const t of tabs) {
          if (t.id !== keepId) {
            await chromiumManager.closeTab(t.id, { skipScreenshot: true }).catch(() => {});
          }
        }
      }
    }
    await chromiumManager.navigate(startUrl, { skipScreenshot: true });
    await sleep(600);
  }

  private async runSessionLoop(
    session: BenchmarkSession,
    resetSessionBeforeStart: boolean,
    signal: AbortSignal
  ): Promise<void> {
    let consecutiveRateLimitFailures = 0;
    let earlyStopRateLimitMsg: string | null = null;

    try {
      for (let i = 0; i < session.results.length; i++) {
        if (signal.aborted) break;
        const result = session.results[i];
        const runId = `${session.id}-${result.taskId}`.slice(0, 64);
        const taskStartAt = Date.now();
        result.status = 'running';
        result.stopReason = undefined;
        result.startedAt = new Date(taskStartAt).toISOString();
        session.currentTaskId = result.taskId;
        this.activeRunId = runId;
        session.summary = computeBenchmarkSummary(session.results);
        session.updatedAt = result.startedAt;
        this.persistSessions();

        let taskDoneOrRetried = false;
        let rateLimitAttempts = 0;

        while (!taskDoneOrRetried && !signal.aborted) {
          try {
            await this.prepareBrowserForTask(
              result.startUrl,
              (i === 0 && rateLimitAttempts === 0 && resetSessionBeforeStart) ||
                (i > 0 && rateLimitAttempts === 0 && session.resetBetweenTasks)
            );
            if (signal.aborted) {
              result.status = 'stopped';
              result.stopReason = 'Benchmark stopped by user';
              result.durationMs = Date.now() - taskStartAt;
              taskDoneOrRetried = true;
              break;
            }

            await this.isolatedRunManager.resetRun(runId);
            await this.isolatedRunManager.startOrSendMessage({
              runId,
              prompt: result.prompt,
              target: 'cloud',
              maxSteps: session.maxSteps,
              directorEnabled: session.directorEnabled !== false,
            });

            const attemptStartAt = Date.now();
            const deadline = attemptStartAt + session.taskTimeoutSec * 1000;
            let timedOut = false;

            while (!signal.aborted) {
              await sleep(this.pollIntervalMs, signal);
              const snap = this.isolatedRunManager.getRunSnapshot(runId);

              const allAgentMsgs = (snap.messages || []).filter((m) => m.sender === 'agent');
              const operatorMsgs = allAgentMsgs.filter((m) => m.directorRole !== 'director');
              result.steps = Math.max(snap.stepCount || 0, operatorMsgs.length);
              result.durationMs = Date.now() - taskStartAt;
              result.stepsTrace = operatorMsgs.map(
                (m, idx): BenchmarkStepTrace => ({
                  step: idx + 1,
                  actionType: String(m.action?.type || 'none'),
                  summary: String(m.action?.summary || '').slice(0, 160),
                  target: m.action?.target,
                  receiptTag: m.action_receipt?.tag,
                  receiptSummary: m.action_receipt?.summary?.slice(0, 180),
                  latencyMs: Number(m.latencyMs || 0),
                })
              );

              if (snap.status !== 'running') {
                break;
              }
              if (Date.now() >= deadline) {
                timedOut = true;
                await this.isolatedRunManager.stopRun(runId).catch(() => {});
                break;
              }
            }

            const finalSnap = this.isolatedRunManager.getRunSnapshot(runId);
            const allAgentMsgs = (finalSnap.messages || []).filter((m) => m.sender === 'agent');
            const operatorMsgs = allAgentMsgs.filter((m) => m.directorRole !== 'director');
            result.steps = finalSnap.stepCount || operatorMsgs.length || allAgentMsgs.length || 0;
            result.durationMs = Date.now() - taskStartAt;
            result.finishedAt = new Date().toISOString();
            const traceSource = operatorMsgs.length > 0 ? operatorMsgs : allAgentMsgs;
            result.stepsTrace = traceSource.map(
              (m, idx): BenchmarkStepTrace => ({
                step: idx + 1,
                actionType: String(m.action?.type || 'none'),
                summary: String(m.action?.summary || '').slice(0, 160),
                target: m.action?.target,
                receiptTag: m.action_receipt?.tag,
                receiptSummary: m.action_receipt?.summary?.slice(0, 180),
                latencyMs: Number(m.latencyMs || 0),
              })
            );

            const lastAgentMsg = allAgentMsgs[allAgentMsgs.length - 1];
            const finalAnswer = String(lastAgentMsg?.text || '').trim().slice(0, 1600);
            result.finalAnswer = finalAnswer;

            let nextStatus: BenchmarkTaskStatus;
            let nextStopReason: string | undefined;

            if (signal.aborted) {
              nextStatus = 'stopped';
              nextStopReason = 'Benchmark stopped by user';
            } else if (timedOut) {
              nextStatus = 'timeout';
              nextStopReason = `Exceeded ${session.taskTimeoutSec}s timeout`;
            } else if (finalSnap.status === 'completed') {
              nextStatus = 'completed';
            } else if (finalSnap.status === 'paused') {
              nextStatus = 'paused';
              nextStopReason = finalAnswer.slice(0, 160) || 'Paused before finishing';
            } else if (finalSnap.status === 'error') {
              nextStatus = 'error';
              nextStopReason = finalSnap.lastError || 'Run errored';
            } else {
              nextStatus = 'stopped';
            }

            if (
              !signal.aborted &&
              !timedOut &&
              isRateLimitFailure(nextStatus, nextStopReason, finalAnswer)
            ) {
              if (rateLimitAttempts < this.maxTaskRateLimitRetries) {
                rateLimitAttempts += 1;
                result.status = 'running';
                result.stopReason = `Rate limited (HTTP 429) — cooling down before retry ${rateLimitAttempts}/${this.maxTaskRateLimitRetries}`;
                this.cooldownUntilMs = Date.now() + this.rateLimitCooldownMs;
                this.cooldownReason = `Rate limited (HTTP 429) — cooling down ${Math.round(this.rateLimitCooldownMs / 1000)}s before retrying ${result.taskId}`;
                session.updatedAt = new Date().toISOString();
                this.persistSessions();
                await sleep(this.rateLimitCooldownMs, signal);
                this.cooldownUntilMs = null;
                this.cooldownReason = null;
                if (signal.aborted) {
                  result.status = 'stopped';
                  result.stopReason = 'Benchmark stopped by user';
                  taskDoneOrRetried = true;
                  break;
                }
                continue;
              }
              consecutiveRateLimitFailures += 1;
            } else {
              consecutiveRateLimitFailures = 0;
            }

            result.status = nextStatus;
            result.stopReason = nextStopReason;
            taskDoneOrRetried = true;

            // Capture final page state + screenshot cleanly
            try {
              const finalState = this.captureFinalStateFn
                ? await this.captureFinalStateFn()
                : await chromiumManager.getState({ allowReuse: false, skipScreenshot: false });
              result.finalUrl = finalState.url || '';
              result.finalTitle = finalState.title || '';
              result.finalVtrSnippet = String(finalState.accessibilityTree || '').slice(0, 3000);
              const savedFile = this.saveScreenshot(
                session.id,
                result.taskId,
                finalState.screenshotBase64
              );
              if (savedFile) {
                result.screenshotFile = savedFile;
                result.screenshotUrl = `/api/benchmark/screenshots/${session.id}/${result.taskId}`;
              }
            } catch {
              // Keep result even if screenshot capture fails
            }

            // Clean up temporary isolated trace so .benchmark-runs stays tiny
            await this.isolatedRunManager.resetRun(runId).catch(() => {});

            if (session.autoJudge && !signal.aborted && result.status !== 'stopped') {
              try {
                const shotPath = this.resolveScreenshotPath(session.id, result.taskId);
                const out = await judgeBenchmarkResult(result, shotPath, signal);
                result.verdict = out.verdict;
                result.judgeSource = 'llm';
                result.judgeReason = out.reason;
                result.judgedAt = new Date().toISOString();
              } catch (judgeErr: any) {
                result.judgeSource = 'llm';
                result.judgeReason = `Judge error: ${judgeErr?.message || judgeErr}`.slice(0, 260);
              }
            }
          } catch (taskErr: any) {
            const errMsg = String(taskErr?.message || taskErr).slice(0, 220);
            if (!signal.aborted && isRateLimitFailure('error', errMsg)) {
              if (rateLimitAttempts < this.maxTaskRateLimitRetries) {
                rateLimitAttempts += 1;
                result.status = 'running';
                result.stopReason = `Rate limited (HTTP 429) — cooling down before retry ${rateLimitAttempts}/${this.maxTaskRateLimitRetries}`;
                this.cooldownUntilMs = Date.now() + this.rateLimitCooldownMs;
                this.cooldownReason = `Rate limited (HTTP 429) — cooling down ${Math.round(this.rateLimitCooldownMs / 1000)}s before retrying ${result.taskId}`;
                await sleep(this.rateLimitCooldownMs, signal);
                this.cooldownUntilMs = null;
                this.cooldownReason = null;
                continue;
              }
              consecutiveRateLimitFailures += 1;
            } else {
              consecutiveRateLimitFailures = 0;
            }
            result.status = signal.aborted ? 'stopped' : 'error';
            result.durationMs = Date.now() - taskStartAt;
            result.finishedAt = new Date().toISOString();
            result.stopReason = errMsg;
            taskDoneOrRetried = true;
          }
        }

        session.summary = computeBenchmarkSummary(session.results);
        session.updatedAt = new Date().toISOString();
        this.persistSessions();

        if (consecutiveRateLimitFailures >= this.maxConsecutiveRateLimitFailures) {
          earlyStopRateLimitMsg = `Stopped early after ${consecutiveRateLimitFailures} consecutive rate-limited (HTTP 429) tasks. Wait for provider rate limit recovery before running again.`;
          break;
        }

        if (
          i + 1 < session.results.length &&
          !signal.aborted &&
          this.betweenTaskDelayMs > 0
        ) {
          await sleep(this.betweenTaskDelayMs, signal);
        }
      }

      if (earlyStopRateLimitMsg) {
        session.status = 'error';
        session.error = earlyStopRateLimitMsg;
      } else {
        session.status = signal.aborted ? 'stopped' : 'completed';
      }
    } catch (err: any) {
      session.status = 'error';
      session.error = String(err?.message || err).slice(0, 260);
    } finally {
      this.cooldownUntilMs = null;
      this.cooldownReason = null;
      this.activeRunId = null;
      session.currentTaskId = null;
      session.finishedAt = new Date().toISOString();
      session.updatedAt = session.finishedAt;
      session.summary = computeBenchmarkSummary(session.results);
      this.persistSessions();
    }
  }
}

export const benchmarkRunner = new BenchmarkRunner();
