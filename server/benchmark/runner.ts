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
  private sessions: BenchmarkSession[] = [];
  private activeSessionId: string | null = null;
  private abortController: AbortController | null = null;
  private activePromise: Promise<void> | null = null;

  constructor(baseDir?: string) {
    this.baseDir = path.resolve(baseDir || path.resolve(process.cwd(), '.benchmark-runs'));
    this.resultsFile = path.join(this.baseDir, 'results.json');
    this.screenshotsDir = path.join(this.baseDir, 'screenshots');
    // Fully isolated AgentRunManager instance so benchmark runs never touch .agent-runs/ or the main chat session
    this.isolatedRunManager = new AgentRunManager({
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
    try {
      for (let i = 0; i < session.results.length; i++) {
        if (signal.aborted) break;
        const result = session.results[i];
        const runId = `${session.id}-${result.taskId}`.slice(0, 64);
        const taskStartAt = Date.now();
        result.status = 'running';
        result.startedAt = new Date(taskStartAt).toISOString();
        session.currentTaskId = result.taskId;
        session.summary = computeBenchmarkSummary(session.results);
        session.updatedAt = result.startedAt;
        this.persistSessions();

        try {
          await this.prepareBrowserForTask(
            result.startUrl,
            (i === 0 && resetSessionBeforeStart) || (i > 0 && session.resetBetweenTasks)
          );
          if (signal.aborted) {
            result.status = 'stopped';
            result.durationMs = Date.now() - taskStartAt;
            break;
          }

          await this.isolatedRunManager.resetRun(runId);
          await this.isolatedRunManager.startOrSendMessage({
            runId,
            prompt: result.prompt,
            target: 'cloud',
            maxSteps: session.maxSteps,
          });

          const deadline = taskStartAt + session.taskTimeoutSec * 1000;
          let timedOut = false;

          while (!signal.aborted) {
            await sleep(500, signal);
            const snap = this.isolatedRunManager.getRunSnapshot(runId);

            // Live progress updates into the benchmark table
            const agentMsgs = (snap.messages || []).filter((m) => m.sender === 'agent');
            result.steps = Math.max(snap.stepCount || 0, agentMsgs.length);
            result.durationMs = Date.now() - taskStartAt;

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
          const agentMsgs = (finalSnap.messages || []).filter((m) => m.sender === 'agent');
          result.steps = agentMsgs.length || finalSnap.stepCount || 0;
          result.durationMs = Date.now() - taskStartAt;
          result.finishedAt = new Date().toISOString();
          result.stepsTrace = agentMsgs.map(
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

          const lastAgentMsg = agentMsgs[agentMsgs.length - 1];
          result.finalAnswer = String(lastAgentMsg?.text || '').trim().slice(0, 1600);

          if (signal.aborted) {
            result.status = 'stopped';
            result.stopReason = 'Benchmark stopped by user';
          } else if (timedOut) {
            result.status = 'timeout';
            result.stopReason = `Exceeded ${session.taskTimeoutSec}s timeout`;
          } else if (finalSnap.status === 'completed') {
            result.status = 'completed';
          } else if (finalSnap.status === 'paused') {
            result.status = 'paused';
            result.stopReason = result.finalAnswer.slice(0, 160) || 'Paused before finishing';
          } else if (finalSnap.status === 'error') {
            result.status = 'error';
            result.stopReason = finalSnap.lastError || 'Run errored';
          } else {
            result.status = 'stopped';
          }

          // Capture final page state + screenshot cleanly
          try {
            const finalState = await chromiumManager.getState({ allowReuse: false, skipScreenshot: false });
            result.finalUrl = finalState.url || '';
            result.finalTitle = finalState.title || '';
            result.finalVtrSnippet = String(finalState.accessibilityTree || '').slice(0, 3000);
            const savedFile = this.saveScreenshot(session.id, result.taskId, finalState.screenshotBase64);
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
          result.status = signal.aborted ? 'stopped' : 'error';
          result.durationMs = Date.now() - taskStartAt;
          result.finishedAt = new Date().toISOString();
          result.stopReason = String(taskErr?.message || taskErr).slice(0, 220);
        }

        session.summary = computeBenchmarkSummary(session.results);
        session.updatedAt = new Date().toISOString();
        this.persistSessions();
      }

      session.status = signal.aborted ? 'stopped' : 'completed';
    } catch (err: any) {
      session.status = 'error';
      session.error = String(err?.message || err).slice(0, 260);
    } finally {
      session.currentTaskId = null;
      session.finishedAt = new Date().toISOString();
      session.updatedAt = session.finishedAt;
      session.summary = computeBenchmarkSummary(session.results);
      this.persistSessions();
    }
  }
}

export const benchmarkRunner = new BenchmarkRunner();
