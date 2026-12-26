export type BenchmarkRunStatus =
  | 'idle'
  | 'running'
  | 'stopping'
  | 'completed'
  | 'stopped'
  | 'error';

export type BenchmarkTaskStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'paused'
  | 'error'
  | 'timeout'
  | 'stopped';

export type BenchmarkVerdict = 'unjudged' | 'pass' | 'fail' | 'blocked';

export interface BenchmarkTask {
  id: string;
  site: string;
  startUrl: string;
  prompt: string;
  difficulty?: 'easy' | 'medium' | 'hard';
  notes?: string;
}

export interface BenchmarkBatch {
  id: string;
  name: string;
  description: string;
  tasks: BenchmarkTask[];
}

export interface BenchmarkStepTrace {
  step: number;
  actionType: string;
  summary: string;
  target?: string;
  receiptTag?: string;
  receiptSummary?: string;
  latencyMs: number;
}

export interface BenchmarkTaskResult {
  taskId: string;
  site: string;
  startUrl: string;
  prompt: string;
  status: BenchmarkTaskStatus;
  steps: number;
  durationMs: number;
  startedAt: string;
  finishedAt?: string;
  finalUrl: string;
  finalTitle: string;
  finalAnswer: string;
  stopReason?: string;
  screenshotFile?: string;
  screenshotUrl?: string;
  finalVtrSnippet?: string;
  stepsTrace: BenchmarkStepTrace[];
  verdict: BenchmarkVerdict;
  judgeSource?: 'manual' | 'llm';
  judgeReason?: string;
  judgedAt?: string;
}

export interface BenchmarkSummary {
  total: number;
  finished: number;
  pending: number;
  running: number;
  completedRuns: number;
  pausedRuns: number;
  failedRuns: number;
  timeoutRuns: number;
  passCount: number;
  failCount: number;
  blockedCount: number;
  unjudgedCount: number;
  passRate: number | null;
  avgSteps: number | null;
  avgDurationMs: number | null;
}

export interface BenchmarkSession {
  id: string;
  batchId: string;
  batchName: string;
  status: BenchmarkRunStatus;
  modelLabel: string;
  visionEnabled: boolean;
  maxSteps: number;
  taskTimeoutSec: number;
  autoJudge: boolean;
  resetBetweenTasks: boolean;
  siteFilter: string[];
  currentTaskId: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  results: BenchmarkTaskResult[];
  summary: BenchmarkSummary;
}

export type RemoteDatasetId = 'magnitude-patched' | 'webvoyager-official';

export type BenchmarkSamplingMode = 'balanced' | 'per_domain' | 'all';

export interface BenchmarkRemoteDatasetInfo {
  id: RemoteDatasetId;
  name: string;
  description: string;
  url: string;
  sourceRepo: string;
  loaded: boolean;
  cached: boolean;
  fetchedAt?: string;
  totalCount: number;
  domains: Array<{ site: string; count: number }>;
}

export interface StartBenchmarkRequest {
  batchId: string;
  sites?: string[];
  taskIds?: string[];
  customTasksJsonl?: string;
  remoteSource?: RemoteDatasetId;
  samplingMode?: BenchmarkSamplingMode;
  sampleLimit?: number;
  perDomainLimit?: number;
  maxSteps?: number;
  taskTimeoutSec?: number;
  autoJudge?: boolean;
  resetBetweenTasks?: boolean;
  resetSessionBeforeStart?: boolean;
}

export interface BenchmarkStateResponse {
  running: boolean;
  activeSessionId: string | null;
  modelLabel: string;
  visionEnabled: boolean;
  batches: Array<{
    id: string;
    name: string;
    description: string;
    taskCount: number;
    sites: string[];
    tasks: BenchmarkTask[];
  }>;
  remoteDatasets: BenchmarkRemoteDatasetInfo[];
  sessions: BenchmarkSession[];
}
