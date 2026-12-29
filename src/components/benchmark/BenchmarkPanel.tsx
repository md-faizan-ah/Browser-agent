import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Play,
  Square,
  Download,
  Trash2,
  Scale,
  Image as ImageIcon,
  CheckCircle2,
  XCircle,
  ShieldAlert,
  Clock,
  ChevronRight,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import type {
  BenchmarkRemoteDatasetInfo,
  BenchmarkSamplingMode,
  BenchmarkSession,
  BenchmarkStateResponse,
  BenchmarkTaskResult,
  BenchmarkVerdict,
  RemoteDatasetId,
} from '../../../server/benchmark/types';

interface BenchmarkPanelProps {
  onClose: () => void;
  onStatusChange?: (status: { running: boolean; finished: number; total: number }) => void;
}

type BenchmarkViewTab = 'live' | 'setup' | 'runs';

const VERDICT_TEXT_STYLE: Record<BenchmarkVerdict, string> = {
  pass: 'text-emerald-400',
  fail: 'text-rose-400',
  blocked: 'text-amber-400',
  unjudged: 'text-zinc-500',
};

const STATUS_STYLE: Record<string, string> = {
  pending: 'text-zinc-500',
  running: 'text-sky-300',
  completed: 'text-emerald-300',
  paused: 'text-amber-300',
  timeout: 'text-orange-300',
  error: 'text-rose-300',
  stopped: 'text-zinc-400',
};

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function summarizeStopReason(reason?: string): string {
  const raw = String(reason || '').trim();
  if (!raw) return '';
  if (/\b429\b|rate\s*limit|too\s*many\s*requests/i.test(raw)) {
    return 'HTTP 429 rate limited';
  }
  return raw.length > 52 ? `${raw.slice(0, 52)}...` : raw;
}

export function BenchmarkPanel({ onClose, onStatusChange }: BenchmarkPanelProps) {
  const [state, setState] = useState<BenchmarkStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<BenchmarkViewTab>('live');

  // Batch & run configuration
  const [selectedBatchId, setSelectedBatchId] = useState<string>('magnitude-patched');
  const [selectedSites, setSelectedSites] = useState<string[]>([]);
  const [samplingMode, setSamplingMode] = useState<BenchmarkSamplingMode>('balanced');
  const [sampleLimit, setSampleLimit] = useState<number>(30);
  const [perDomainLimit, setPerDomainLimit] = useState<number>(2);
  const [remoteCache, setRemoteCache] = useState<Record<string, BenchmarkRemoteDatasetInfo>>({});
  const [loadingRemote, setLoadingRemote] = useState<boolean>(false);
  const [maxSteps, setMaxSteps] = useState<number>(15);
  const [taskTimeoutSec, setTaskTimeoutSec] = useState<number>(120);
  const [autoJudge, setAutoJudge] = useState<boolean>(false);
  const [resetBetweenTasks, setResetBetweenTasks] = useState<boolean>(false);
  const [directorEnabled, setDirectorEnabled] = useState<boolean>(false);
  const [customJsonl, setCustomJsonl] = useState<string>('');

  // Session & detail view
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [inspectedTaskId, setInspectedTaskId] = useState<string | null>(null);
  const [judgingId, setJudgingId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<boolean>(false);

  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const isRemoteSelected =
    selectedBatchId === 'magnitude-patched' || selectedBatchId === 'webvoyager-official';

  const applyFetchedState = (data: BenchmarkStateResponse, isInitial = false) => {
    setState(data);
    setActiveSessionId((prev) => {
      if (data.activeSessionId) return data.activeSessionId;
      if (prev && data.sessions.some((s) => s.id === prev)) return prev;
      return data.sessions[0]?.id || null;
    });
    if (isInitial && !data.running && data.sessions.length === 0) {
      setActiveTab('setup');
    }
    const targetSession =
      (data.activeSessionId && data.sessions.find((s) => s.id === data.activeSessionId)) ||
      data.sessions[0] ||
      null;
    onStatusChange?.({
      running: Boolean(data.running),
      finished: targetSession?.summary?.finished || 0,
      total: targetSession?.summary?.total || 0,
    });
  };

  const fetchState = async (isInitial = false) => {
    try {
      const res = await fetch('/api/benchmark/state');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: BenchmarkStateResponse = await res.json();
      applyFetchedState(data, isInitial);
    } catch (err: any) {
      setError(err?.message || 'Failed to load benchmark state.');
    }
  };

  useEffect(() => {
    setLoading(true);
    setError(null);
    fetchState(true).finally(() => setLoading(false));
  }, []);

  // Poll live benchmark progress & liveTask messages cleanly while running
  useEffect(() => {
    if (!state?.running) return;
    const id = window.setInterval(() => {
      fetchState(false);
    }, 900);
    return () => window.clearInterval(id);
  }, [state?.running]);

  const loadRemoteDatasetInfo = async (sourceId: RemoteDatasetId, forceRefresh = false) => {
    setLoadingRemote(true);
    setError(null);
    try {
      const url = `/api/benchmark/remote-datasets/${sourceId}${forceRefresh ? '?refresh=1' : ''}`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setRemoteCache((prev) => ({ ...prev, [sourceId]: data }));
    } catch (err: any) {
      setError(err?.message || 'Failed to load remote WebVoyager dataset.');
    } finally {
      setLoadingRemote(false);
    }
  };

  useEffect(() => {
    if (activeTab !== 'setup' || !isRemoteSelected) return;
    if (!remoteCache[selectedBatchId]?.loaded) {
      loadRemoteDatasetInfo(selectedBatchId as RemoteDatasetId);
    }
  }, [activeTab, selectedBatchId, isRemoteSelected]);

  const activeRemoteInfo: BenchmarkRemoteDatasetInfo | null = useMemo(() => {
    if (!isRemoteSelected) return null;
    if (remoteCache[selectedBatchId]) return remoteCache[selectedBatchId];
    return state?.remoteDatasets?.find((d) => d.id === selectedBatchId) || null;
  }, [isRemoteSelected, remoteCache, selectedBatchId, state?.remoteDatasets]);

  const currentBatch = useMemo(
    () => state?.batches.find((b) => b.id === selectedBatchId) || null,
    [state, selectedBatchId]
  );

  const activeSession: BenchmarkSession | null = useMemo(() => {
    if (!state || !activeSessionId) return null;
    return state.sessions.find((s) => s.id === activeSessionId) || null;
  }, [state, activeSessionId]);

  const inspectedResult: BenchmarkTaskResult | null = useMemo(() => {
    if (!activeSession || !inspectedTaskId) return null;
    return activeSession.results.find((r) => r.taskId === inspectedTaskId) || null;
  }, [activeSession, inspectedTaskId]);

  const liveTask = state?.liveTask || null;

  useEffect(() => {
    if (liveTask?.recentMessages?.length || liveTask?.streamingThought || liveTask?.streamingText) {
      feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [
    liveTask?.recentMessages?.length,
    liveTask?.streamingThought,
    liveTask?.streamingText,
  ]);

  const remotePreview = useMemo(() => {
    if (!isRemoteSelected || !activeRemoteInfo?.loaded) {
      return { count: 0, domainCount: 0, perDomainText: '' };
    }
    const allowed = selectedSites.length > 0 ? new Set(selectedSites) : null;
    const domains = activeRemoteInfo.domains.filter((d) => !allowed || allowed.has(d.site));
    const availableTotal = domains.reduce((acc, d) => acc + d.count, 0);
    if (domains.length === 0 || availableTotal === 0) {
      return { count: 0, domainCount: 0, perDomainText: '' };
    }
    if (samplingMode === 'all') {
      const counts = domains.map((d) => d.count);
      const minC = Math.min(...counts);
      const maxC = Math.max(...counts);
      return {
        count: availableTotal,
        domainCount: domains.length,
        perDomainText: minC === maxC ? `${minC} each` : `${minC}–${maxC} each`,
      };
    }
    if (samplingMode === 'per_domain') {
      const cap = Math.max(1, Math.min(100, Math.round(perDomainLimit || 1)));
      const counts = domains.map((d) => Math.min(cap, d.count));
      const minC = Math.min(...counts);
      const maxC = Math.max(...counts);
      return {
        count: counts.reduce((a, b) => a + b, 0),
        domainCount: domains.length,
        perDomainText: minC === maxC ? `${minC} each` : `${minC}–${maxC} each`,
      };
    }
    const target = Math.max(1, Math.min(availableTotal, Math.round(sampleLimit || 1)));
    const taken = domains.map(() => 0);
    let total = 0;
    let idx = 0;
    while (total < target) {
      let added = false;
      for (let i = 0; i < domains.length; i++) {
        if (total >= target) break;
        if (idx < domains[i].count) {
          taken[i] += 1;
          total += 1;
          added = true;
        }
      }
      if (!added) break;
      idx += 1;
    }
    const minC = Math.min(...taken);
    const maxC = Math.max(...taken);
    return {
      count: total,
      domainCount: domains.length,
      perDomainText: minC === maxC ? `${minC} each` : `${minC}–${maxC} each`,
    };
  }, [isRemoteSelected, activeRemoteInfo, selectedSites, samplingMode, sampleLimit, perDomainLimit]);

  const filteredTaskCount = useMemo(() => {
    if (selectedBatchId === 'custom') {
      return customJsonl
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean).length;
    }
    if (isRemoteSelected) return remotePreview.count;
    if (!currentBatch) return 0;
    if (selectedSites.length === 0) return currentBatch.tasks.length;
    const allowed = new Set(selectedSites);
    return currentBatch.tasks.filter((t) => allowed.has(t.site)).length;
  }, [selectedBatchId, isRemoteSelected, remotePreview.count, currentBatch, selectedSites, customJsonl]);

  const toggleSite = (site: string) => {
    setSelectedSites((prev) =>
      prev.includes(site) ? prev.filter((s) => s !== site) : [...prev, site]
    );
  };

  const handleStart = async () => {
    setError(null);
    setBusyAction(true);
    try {
      const res = await fetch('/api/benchmark/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          batchId: selectedBatchId,
          remoteSource: isRemoteSelected ? (selectedBatchId as RemoteDatasetId) : undefined,
          samplingMode: isRemoteSelected ? samplingMode : undefined,
          sampleLimit: isRemoteSelected && samplingMode === 'balanced' ? sampleLimit : undefined,
          perDomainLimit: isRemoteSelected && samplingMode === 'per_domain' ? perDomainLimit : undefined,
          sites: selectedBatchId === 'custom' ? [] : selectedSites,
          customTasksJsonl: selectedBatchId === 'custom' ? customJsonl : undefined,
          maxSteps,
          taskTimeoutSec,
          autoJudge,
          resetBetweenTasks,
          directorEnabled,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not start benchmark');
      applyFetchedState(data.state);
      setActiveSessionId(data.session.id);
      setInspectedTaskId(null);
      setActiveTab('live');
    } catch (err: any) {
      setError(err?.message || 'Failed to start benchmark.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleStop = async () => {
    setError(null);
    setBusyAction(true);
    try {
      const res = await fetch('/api/benchmark/stop', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not stop benchmark');
      applyFetchedState(data.state);
    } catch (err: any) {
      setError(err?.message || 'Failed to stop benchmark.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleSetVerdict = async (taskId: string, verdict: BenchmarkVerdict) => {
    if (!activeSession) return;
    setError(null);
    try {
      const res = await fetch('/api/benchmark/verdict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: activeSession.id, taskId, verdict }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to save verdict');
      applyFetchedState(data.state);
    } catch (err: any) {
      setError(err?.message || 'Failed to save verdict.');
    }
  };

  const handleRunJudge = async (taskId?: string) => {
    if (!activeSession) return;
    setError(null);
    setJudgingId(taskId || '__all__');
    try {
      const res = await fetch('/api/benchmark/judge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: activeSession.id, taskId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Judge failed');
      applyFetchedState(data.state);
    } catch (err: any) {
      setError(err?.message || 'Judge failed.');
    } finally {
      setJudgingId(null);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/benchmark/sessions/${sessionId}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Delete failed');
      applyFetchedState(data.state);
      if (activeSessionId === sessionId) {
        setActiveSessionId(data.state.sessions[0]?.id || null);
        setInspectedTaskId(null);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to delete session.');
    }
  };

  const sum = activeSession?.summary;

  return (
    <aside className="w-full h-full flex flex-col bg-[#111113] text-zinc-200 md:w-[540px] lg:w-[600px] shrink-0 border-l border-white/[0.08] select-text">
      {/* Header */}
      <div className="h-11 px-4 border-b border-white/[0.08] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-zinc-100 whitespace-nowrap shrink-0">
            Benchmark
          </span>
          <span className="text-[11px] font-mono text-zinc-500 truncate">
            {state?.modelLabel || 'loading...'} · {state?.visionEnabled ? 'vision on' : 'VTR-only'}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="inline-flex rounded-md bg-[#0a0a0b] border border-white/[0.08] p-0.5 text-[11px]">
            {(
              [
                ['live', 'Live'],
                ['setup', 'Setup'],
                ['runs', `Runs (${state?.sessions.length || 0})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`px-2 py-0.5 rounded transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === id
                    ? 'bg-zinc-200 text-zinc-950 font-medium'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={onClose}
            className="text-zinc-400 hover:text-zinc-100 p-1 rounded-md hover:bg-white/[0.06] transition-colors shrink-0"
            title="Return to Chat"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Inline error notice */}
      {error && (
        <div className="px-4 py-2 border-b border-rose-500/30 bg-rose-500/10 text-rose-200 text-xs flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-rose-300 hover:text-white text-[11px] whitespace-nowrap shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* TAB 1: LIVE VIEW & QUEUE */}
      {activeTab === 'live' && (
        <div className="flex-1 min-h-0 flex flex-col">
          {/* Active Running Task + Live Step Feed */}
          {state?.running && liveTask && (
            <div className="border-b border-white/[0.08] bg-[#0c0c0f] shrink-0">
              <div className="px-4 py-2.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 text-xs">
                    <span className="text-sky-300 font-medium whitespace-nowrap shrink-0">
                      Running
                    </span>
                    <span className="text-zinc-500">·</span>
                    <span className="font-medium text-zinc-100 truncate">
                      {liveTask.site} · {liveTask.taskId}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] font-mono tabular-nums text-zinc-400 whitespace-nowrap">
                      {liveTask.steps}/{liveTask.maxSteps} steps ·{' '}
                      {liveTask.directorEnabled
                        ? liveTask.isDirecting
                          ? 'Director (Beta) thinking'
                          : 'Director (Beta)'
                        : 'Solo'}
                    </span>
                    <button
                      type="button"
                      onClick={handleStop}
                      disabled={busyAction}
                      className="h-6 px-2.5 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-[11px] font-medium flex items-center gap-1 whitespace-nowrap shrink-0"
                    >
                      <Square className="w-2.5 h-2.5 fill-current" />
                      <span>Stop</span>
                    </button>
                  </div>
                </div>

                <div className="text-xs text-zinc-200 line-clamp-2 leading-snug">
                  {liveTask.prompt}
                </div>

                {liveTask.activeMissionGoal && (
                  <div className="text-[11px] text-zinc-400 line-clamp-1">
                    Mission: {liveTask.activeMissionGoal}
                  </div>
                )}

                {liveTask.cooldownRemainingMs && liveTask.cooldownRemainingMs > 0 ? (
                  <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                    <Clock className="w-3 h-3 shrink-0" />
                    <span>
                      {liveTask.cooldownReason || 'Rate limit cooldown'} (
                      {Math.ceil(liveTask.cooldownRemainingMs / 1000)}s)
                    </span>
                  </div>
                ) : liveTask.retryStatus ? (
                  <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                    <RefreshCw className="w-3 h-3 animate-spin shrink-0" />
                    <span>
                      Retry {liveTask.retryStatus.retryNumber}/{liveTask.retryStatus.maxRetries} ·{' '}
                      {liveTask.retryStatus.category}
                    </span>
                  </div>
                ) : null}
              </div>

              {/* Compact live step stream */}
              {(liveTask.recentMessages.length > 0 ||
                liveTask.streamingThought ||
                liveTask.streamingText) && (
                <div className="max-h-40 overflow-y-auto px-4 py-2 border-t border-white/[0.06] bg-[#0a0a0b] space-y-1.5 text-[11px]">
                  {liveTask.recentMessages.map((m) => (
                    <div key={m.id} className="leading-snug">
                      {m.sender === 'user' ? (
                        <div className="text-zinc-500 truncate">Task: {m.text}</div>
                      ) : m.directorRole === 'director' ? (
                        <div className="text-zinc-300">
                          <span className="text-zinc-500 font-medium mr-1">Director:</span>
                          <span className="line-clamp-2">{m.text}</span>
                        </div>
                      ) : (
                        <div className="flex items-start gap-1.5 text-zinc-300">
                          <span className="font-mono text-zinc-500 shrink-0">
                            {m.actionType || 'step'}
                          </span>
                          <span className="text-zinc-300 flex-1 line-clamp-2">
                            {m.actionSummary || m.thought || m.text || 'Working...'}
                          </span>
                          {m.receiptTag && (
                            <span
                              className={`font-mono text-[10px] shrink-0 ${
                                m.receiptTag === 'FAILED' ? 'text-rose-400' : 'text-zinc-500'
                              }`}
                            >
                              {m.receiptTag}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                  {(liveTask.streamingThought || liveTask.streamingText) && (
                    <div className="text-zinc-400 italic line-clamp-2">
                      {liveTask.streamingText || liveTask.streamingThought}
                    </div>
                  )}
                  <div ref={feedEndRef} />
                </div>
              )}
            </div>
          )}

          {/* Session-level early stop / error callout */}
          {activeSession?.status === 'error' && activeSession.error && (
            <div className="px-4 py-2 border-b border-rose-500/30 bg-rose-500/10 text-rose-200 text-[11px] flex items-center gap-2 shrink-0">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{activeSession.error}</span>
            </div>
          )}

          {!activeSession ? (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
              <p className="text-xs text-zinc-400 max-w-xs leading-relaxed">
                No benchmark session selected. Configure a batch and watch tasks execute live next to
                the browser viewport.
              </p>
              <button
                type="button"
                onClick={() => setActiveTab('setup')}
                className="h-8 px-4 rounded-md bg-zinc-100 hover:bg-white text-zinc-950 text-xs font-medium transition-colors whitespace-nowrap"
              >
                Configure & Run Batch
              </button>
            </div>
          ) : (
            <>
              {/* Metrics + Export Bar */}
              <div className="px-4 py-2 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[#111113]">
                <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-zinc-400">
                  <span className="text-zinc-200 font-medium">
                    {sum?.finished}/{sum?.total}
                  </span>
                  <span>·</span>
                  <span className="text-emerald-400">Pass {sum?.passCount}</span>
                  <span>·</span>
                  <span className="text-rose-400">Fail {sum?.failCount}</span>
                  <span>·</span>
                  <span className="text-amber-400">Blocked {sum?.blockedCount}</span>
                  <span>·</span>
                  <span className="text-zinc-200">
                    Rate{' '}
                    {sum?.passRate !== null && sum?.passRate !== undefined
                      ? `${sum.passRate}%`
                      : '—'}
                  </span>
                  <span>·</span>
                  <span>Avg {sum?.avgSteps ?? '—'} steps</span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {!state?.running && (
                    <button
                      type="button"
                      onClick={() => setActiveTab('setup')}
                      className="h-7 px-2.5 rounded border border-white/[0.1] bg-[#18181b] hover:bg-zinc-800 text-[11px] text-zinc-200 whitespace-nowrap"
                    >
                      New Run
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleRunJudge()}
                    disabled={
                      Boolean(judgingId) || (sum?.unjudgedCount || 0) === 0 || state?.running
                    }
                    className="h-7 px-2.5 rounded border border-white/[0.1] bg-[#18181b] hover:bg-zinc-800 disabled:opacity-40 text-[11px] text-zinc-200 flex items-center gap-1 whitespace-nowrap"
                    title="Run isolated LLM Judge on all unjudged tasks"
                  >
                    <Scale className="w-3 h-3" />
                    <span>{judgingId === '__all__' ? 'Judging...' : 'Judge'}</span>
                  </button>
                  <a
                    href={`/api/benchmark/sessions/${activeSession.id}/export?format=csv`}
                    className="h-7 px-2 rounded border border-white/[0.1] bg-[#18181b] hover:bg-zinc-800 text-[11px] text-zinc-200 flex items-center gap-1 whitespace-nowrap"
                  >
                    <Download className="w-3 h-3" />
                    CSV
                  </a>
                  <a
                    href={`/api/benchmark/sessions/${activeSession.id}/export?format=json`}
                    className="h-7 px-2 rounded border border-white/[0.1] bg-[#18181b] hover:bg-zinc-800 text-[11px] text-zinc-200 flex items-center gap-1 whitespace-nowrap"
                  >
                    <Download className="w-3 h-3" />
                    JSON
                  </a>
                </div>
              </div>

              {/* Progress bar */}
              {activeSession.summary.total > 0 && (
                <div className="h-1 bg-white/[0.04] shrink-0">
                  <div
                    className="h-full bg-zinc-200 transition-all duration-300"
                    style={{
                      width: `${Math.round(
                        (activeSession.summary.finished / activeSession.summary.total) * 100
                      )}%`,
                    }}
                  />
                </div>
              )}

              {/* Results Table */}
              <div className="flex-1 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="sticky top-0 bg-[#141417] border-b border-white/[0.08] text-[11px] text-zinc-400">
                    <tr>
                      <th className="py-2 px-3 font-medium">Task</th>
                      <th className="py-2 px-2 font-medium w-28">Status</th>
                      <th className="py-2 px-2 font-medium w-12 text-right">Steps</th>
                      <th className="py-2 px-2 font-medium w-14 text-right">Time</th>
                      <th className="py-2 px-2 font-medium w-36">Grade</th>
                      <th className="py-2 px-2 font-medium w-8"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {activeSession.results.map((r) => {
                      const shortReason =
                        r.status === 'error' || r.status === 'paused' || r.status === 'timeout'
                          ? summarizeStopReason(r.stopReason || r.finalAnswer)
                          : '';
                      return (
                        <tr
                          key={r.taskId}
                          className={`hover:bg-white/[0.025] transition-colors align-top ${
                            r.status === 'running' ? 'bg-sky-500/[0.04]' : ''
                          }`}
                        >
                          <td className="py-2 px-3 min-w-0">
                            <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                              <span className="font-medium text-zinc-200">{r.site}</span>
                              <span>·</span>
                              <span className="font-mono text-zinc-500">{r.taskId}</span>
                            </div>
                            <div className="text-zinc-200 line-clamp-2 mt-0.5 leading-snug">
                              {r.prompt}
                            </div>
                            {r.finalAnswer && r.status !== 'error' && (
                              <div className="text-[11px] text-zinc-400 mt-0.5 line-clamp-1">
                                → {r.finalAnswer}
                              </div>
                            )}
                            {r.judgeReason && (
                              <div className="text-[10px] text-zinc-500 mt-0.5 italic line-clamp-1">
                                Judge ({r.judgeSource || 'llm'}): {r.judgeReason}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-2">
                            <div
                              className={`text-[11px] font-medium whitespace-nowrap ${
                                STATUS_STYLE[r.status] || 'text-zinc-400'
                              }`}
                            >
                              {r.status}
                            </div>
                            {shortReason && (
                              <div
                                className="text-[10px] text-zinc-400 leading-tight mt-0.5 line-clamp-2"
                                title={r.stopReason || r.finalAnswer}
                              >
                                {shortReason}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-zinc-300">
                            {r.steps > 0 ? r.steps : '—'}
                          </td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-zinc-400">
                            {formatDuration(r.durationMs)}
                          </td>
                          <td className="py-2 px-2">
                            <div className="flex items-center gap-0.5">
                              <span
                                className={`text-[10px] font-mono font-semibold uppercase mr-1 ${VERDICT_TEXT_STYLE[r.verdict]}`}
                              >
                                {r.verdict}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleSetVerdict(r.taskId, 'pass')}
                                className="p-1 rounded hover:bg-emerald-500/20 text-zinc-500 hover:text-emerald-300"
                                title="Mark Pass"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSetVerdict(r.taskId, 'fail')}
                                className="p-1 rounded hover:bg-rose-500/20 text-zinc-500 hover:text-rose-300"
                                title="Mark Fail"
                              >
                                <XCircle className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSetVerdict(r.taskId, 'blocked')}
                                className="p-1 rounded hover:bg-amber-500/20 text-zinc-500 hover:text-amber-300"
                                title="Mark Blocked"
                              >
                                <ShieldAlert className="w-3.5 h-3.5" />
                              </button>
                              {r.status !== 'pending' && r.status !== 'running' && (
                                <button
                                  type="button"
                                  onClick={() => handleRunJudge(r.taskId)}
                                  disabled={Boolean(judgingId)}
                                  className="p-1 rounded hover:bg-white/[0.08] text-zinc-500 hover:text-zinc-200 disabled:opacity-30"
                                  title="Run LLM Judge"
                                >
                                  {judgingId === r.taskId ? (
                                    <Clock className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <Scale className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="py-2 px-2 text-right">
                            <button
                              type="button"
                              onClick={() => setInspectedTaskId(r.taskId)}
                              className="p-1 rounded hover:bg-white/[0.08] text-zinc-400 hover:text-zinc-100"
                              title="Inspect screenshot & steps"
                            >
                              {r.screenshotUrl ? (
                                <ImageIcon className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 2: SETUP */}
      {activeTab === 'setup' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <div className="space-y-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-zinc-400">Dataset / Batch</span>
              <select
                value={selectedBatchId}
                disabled={Boolean(state?.running)}
                onChange={(e) => {
                  setSelectedBatchId(e.target.value);
                  setSelectedSites([]);
                }}
                className="h-8 px-2.5 rounded-md bg-[#18181b] border border-white/[0.1] text-xs text-zinc-100 focus:outline-none focus:border-zinc-500"
              >
                <optgroup label="Industry Benchmarks (GitHub)">
                  <option value="magnitude-patched">
                    Magnitude Patched WebVoyager (590 · 15 domains)
                  </option>
                  <option value="webvoyager-official">
                    Official WebVoyager (643 · 15 domains)
                  </option>
                </optgroup>
                <optgroup label="Local Starter Packs">
                  {(state?.batches || []).map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Custom">
                  <option value="custom">Custom JSONL (WebVoyager format)</option>
                </optgroup>
              </select>
            </label>

            <div className="grid grid-cols-3 gap-2.5">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-zinc-400">Max Steps</span>
                <input
                  type="number"
                  min={1}
                  max={40}
                  value={maxSteps}
                  disabled={Boolean(state?.running)}
                  onChange={(e) =>
                    setMaxSteps(Math.max(1, Math.min(40, Number(e.target.value) || 15)))
                  }
                  className="h-8 px-2.5 rounded-md bg-[#18181b] border border-white/[0.1] text-xs text-zinc-100 font-mono tabular-nums"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-zinc-400">Timeout (sec)</span>
                <input
                  type="number"
                  min={20}
                  max={600}
                  value={taskTimeoutSec}
                  disabled={Boolean(state?.running)}
                  onChange={(e) =>
                    setTaskTimeoutSec(Math.max(20, Math.min(600, Number(e.target.value) || 120)))
                  }
                  className="h-8 px-2.5 rounded-md bg-[#18181b] border border-white/[0.1] text-xs text-zinc-100 font-mono tabular-nums"
                />
              </label>

              <div className="flex flex-col gap-1">
                <span className="text-[11px] text-zinc-400">Mode</span>
                <div className="inline-flex h-8 rounded-md bg-[#18181b] border border-white/[0.1] p-0.5 text-xs">
                  <button
                    type="button"
                    disabled={Boolean(state?.running)}
                    onClick={() => setDirectorEnabled(false)}
                    className={`flex-1 rounded transition-colors whitespace-nowrap ${
                      !directorEnabled
                        ? 'bg-zinc-200 text-zinc-950 font-medium'
                        : 'text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    Solo
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(state?.running)}
                    onClick={() => setDirectorEnabled(true)}
                    className={`flex-1 rounded transition-colors whitespace-nowrap ${
                      directorEnabled
                        ? 'bg-zinc-200 text-zinc-950 font-medium'
                        : 'text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    Director (Beta)
                  </button>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-300 pt-1">
              <label className="flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoJudge}
                  disabled={Boolean(state?.running)}
                  onChange={(e) => setAutoJudge(e.target.checked)}
                  className="accent-zinc-200"
                />
                <span>Auto-judge (LLM)</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={resetBetweenTasks}
                  disabled={Boolean(state?.running)}
                  onChange={(e) => setResetBetweenTasks(e.target.checked)}
                  className="accent-zinc-200"
                />
                <span>Clean session per task</span>
              </label>
            </div>
          </div>

          {/* Remote Sampling + Domains */}
          {isRemoteSelected && (
            <div className="space-y-2.5 pt-3 border-t border-white/[0.08]">
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="text-zinc-400">Sampling:</span>
                <div className="inline-flex rounded-md bg-[#18181b] border border-white/[0.08] p-0.5">
                  {(
                    [
                      ['balanced', 'Balanced'],
                      ['per_domain', 'Per domain'],
                      ['all', 'All tasks'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      disabled={Boolean(state?.running)}
                      onClick={() => setSamplingMode(id)}
                      className={`px-2 py-0.5 rounded transition-colors whitespace-nowrap ${
                        samplingMode === id
                          ? 'bg-zinc-200 text-zinc-950 font-medium'
                          : 'text-zinc-400 hover:text-zinc-100'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {samplingMode === 'balanced' && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-zinc-400">Total:</span>
                    <input
                      type="number"
                      min={1}
                      max={activeRemoteInfo?.totalCount || 643}
                      value={sampleLimit}
                      disabled={Boolean(state?.running)}
                      onChange={(e) =>
                        setSampleLimit(
                          Math.max(
                            1,
                            Math.min(activeRemoteInfo?.totalCount || 643, Number(e.target.value) || 1)
                          )
                        )
                      }
                      className="w-16 h-6 px-2 rounded bg-[#18181b] border border-white/[0.1] text-[11px] font-mono tabular-nums text-zinc-100"
                    />
                    {[15, 30, 60, 100].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={Boolean(state?.running)}
                        onClick={() => setSampleLimit(preset)}
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-mono transition-colors ${
                          sampleLimit === preset
                            ? 'bg-zinc-200 text-zinc-950 border-zinc-200 font-medium'
                            : 'text-zinc-400 border-white/[0.08] hover:text-zinc-200'
                        }`}
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                )}

                {samplingMode === 'per_domain' && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-zinc-400">Each:</span>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={perDomainLimit}
                      disabled={Boolean(state?.running)}
                      onChange={(e) =>
                        setPerDomainLimit(Math.max(1, Math.min(50, Number(e.target.value) || 1)))
                      }
                      className="w-14 h-6 px-2 rounded bg-[#18181b] border border-white/[0.1] text-[11px] font-mono tabular-nums text-zinc-100"
                    />
                  </div>
                )}

                <button
                  type="button"
                  disabled={loadingRemote || Boolean(state?.running)}
                  onClick={() => loadRemoteDatasetInfo(selectedBatchId as RemoteDatasetId, true)}
                  className="ml-auto px-2 py-0.5 rounded border border-white/[0.08] text-zinc-400 hover:text-zinc-100 flex items-center gap-1 transition-colors disabled:opacity-40 whitespace-nowrap"
                >
                  <RefreshCw className={`w-3 h-3 ${loadingRemote ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              </div>

              {activeRemoteInfo?.loaded && (
                <>
                  <div className="text-[11px] font-mono tabular-nums text-zinc-400">
                    {remotePreview.count} tasks · {remotePreview.domainCount} domains (
                    {remotePreview.perDomainText})
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSelectedSites([])}
                      disabled={Boolean(state?.running)}
                      className={`px-2 py-0.5 rounded text-[11px] border transition-colors whitespace-nowrap ${
                        selectedSites.length === 0
                          ? 'bg-zinc-200 text-zinc-950 border-zinc-200 font-medium'
                          : 'bg-transparent text-zinc-400 border-white/[0.08] hover:text-zinc-200'
                      }`}
                    >
                      All ({activeRemoteInfo.totalCount})
                    </button>
                    {activeRemoteInfo.domains.map((d) => {
                      const active = selectedSites.includes(d.site);
                      return (
                        <button
                          key={d.site}
                          type="button"
                          onClick={() => toggleSite(d.site)}
                          disabled={Boolean(state?.running)}
                          className={`px-2 py-0.5 rounded text-[11px] border transition-colors whitespace-nowrap ${
                            active
                              ? 'bg-zinc-200 text-zinc-950 border-zinc-200 font-medium'
                              : 'bg-transparent text-zinc-400 border-white/[0.08] hover:text-zinc-200'
                          }`}
                        >
                          {d.site} ({d.count})
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Local site filter bar */}
          {selectedBatchId !== 'custom' && !isRemoteSelected && currentBatch && (
            <div className="flex flex-wrap items-center gap-1.5 pt-3 border-t border-white/[0.08]">
              <button
                type="button"
                onClick={() => setSelectedSites([])}
                disabled={Boolean(state?.running)}
                className={`px-2 py-0.5 rounded text-[11px] border transition-colors whitespace-nowrap ${
                  selectedSites.length === 0
                    ? 'bg-zinc-200 text-zinc-950 border-zinc-200 font-medium'
                    : 'bg-transparent text-zinc-400 border-white/[0.08] hover:text-zinc-200'
                }`}
              >
                All ({currentBatch.taskCount})
              </button>
              {currentBatch.sites.map((site) => {
                const active = selectedSites.includes(site);
                return (
                  <button
                    key={site}
                    type="button"
                    onClick={() => toggleSite(site)}
                    disabled={Boolean(state?.running)}
                    className={`px-2 py-0.5 rounded text-[11px] border transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-zinc-200 text-zinc-950 border-zinc-200 font-medium'
                        : 'bg-transparent text-zinc-400 border-white/[0.08] hover:text-zinc-200'
                    }`}
                  >
                    {site}
                  </button>
                );
              })}
            </div>
          )}

          {/* Custom JSONL */}
          {selectedBatchId === 'custom' && (
            <textarea
              value={customJsonl}
              onChange={(e) => setCustomJsonl(e.target.value)}
              disabled={Boolean(state?.running)}
              placeholder={`Paste WebVoyager JSONL or JSON array, one task per line:\n{"id":"w1","web_name":"Wikipedia","web":"https://en.wikipedia.org/","ques":"When was the Apollo 11 moon landing?"}`}
              className="w-full h-32 px-3 py-2 rounded-md bg-[#18181b] border border-white/[0.1] text-xs font-mono text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-500"
            />
          )}

          {/* Launch Bar */}
          <div className="pt-3 border-t border-white/[0.08] flex items-center justify-between gap-3">
            <span className="text-[11px] text-zinc-400">
              Runs visibly next to the live browser and saves under{' '}
              <code className="text-zinc-300">.benchmark-runs/</code>.
            </span>
            {state?.running ? (
              <button
                type="button"
                onClick={handleStop}
                disabled={busyAction}
                className="h-8 px-4 rounded-md bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStart}
                disabled={busyAction || loading || filteredTaskCount === 0}
                className="h-8 px-4 rounded-md bg-zinc-100 hover:bg-white disabled:opacity-40 text-zinc-950 text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Play className="w-3 h-3 fill-current" />
                <span>
                  Run{' '}
                  {selectedBatchId === 'custom'
                    ? 'Custom'
                    : `${filteredTaskCount} Task${filteredTaskCount === 1 ? '' : 's'}`}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: RUN HISTORY */}
      {activeTab === 'runs' && (
        <div className="flex-1 overflow-y-auto divide-y divide-white/[0.06]">
          {(state?.sessions || []).length === 0 ? (
            <div className="p-6 text-center text-xs text-zinc-500">
              No saved benchmark runs yet.
            </div>
          ) : (
            state!.sessions.map((s) => {
              const selected = s.id === activeSessionId;
              return (
                <div
                  key={s.id}
                  onClick={() => {
                    setActiveSessionId(s.id);
                    setInspectedTaskId(null);
                    setActiveTab('live');
                  }}
                  className={`px-4 py-3 cursor-pointer transition-colors group ${
                    selected ? 'bg-white/[0.06]' : 'hover:bg-white/[0.03]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-zinc-100 truncate">
                      {s.batchName}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono tabular-nums text-xs text-zinc-200">
                        {s.summary.passRate !== null ? `${s.summary.passRate}%` : '—'}
                      </span>
                      {s.status !== 'running' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteSession(s.id);
                          }}
                          className="opacity-0 group-hover:opacity-100 text-zinc-500 hover:text-rose-300 p-1"
                          title="Delete run"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                    <span className="truncate">
                      {s.directorEnabled === false ? 'solo' : 'director'} · {s.modelLabel}
                    </span>
                    <span className={STATUS_STYLE[s.status] || 'text-zinc-400'}>
                      {s.status} ({s.summary.finished}/{s.summary.total})
                    </span>
                  </div>
                  {s.error && (
                    <div className="text-[11px] text-rose-300 mt-1 line-clamp-1">{s.error}</div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Task detail & screenshot drawer overlay */}
      {inspectedResult && activeSession && (
        <div
          className="fixed inset-0 z-[60] bg-black/80 flex items-center justify-center p-6"
          onClick={() => setInspectedTaskId(null)}
        >
          <div
            className="bg-[#111113] border border-white/[0.12] rounded-xl w-full max-w-4xl max-h-[84vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-zinc-100 truncate">
                  {inspectedResult.site} · {inspectedResult.taskId}
                </div>
                <div className="text-[11px] text-zinc-400 truncate">{inspectedResult.prompt}</div>
              </div>
              <button
                type="button"
                onClick={() => setInspectedTaskId(null)}
                className="text-zinc-400 hover:text-zinc-100 p-1 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
              {inspectedResult.screenshotUrl && (
                <div className="rounded-lg overflow-hidden border border-white/[0.08] bg-black">
                  <img
                    src={inspectedResult.screenshotUrl}
                    alt={`Final screenshot for ${inspectedResult.taskId}`}
                    className="w-full h-auto block"
                  />
                </div>
              )}
              {inspectedResult.stopReason && (
                <div className="p-2.5 rounded bg-rose-500/10 border border-rose-500/30 text-rose-200 text-[11px]">
                  Stop reason: {inspectedResult.stopReason}
                </div>
              )}
              <div className="grid grid-cols-2 gap-3 text-[11px]">
                <div className="p-2.5 rounded bg-[#18181b] border border-white/[0.06]">
                  <div className="text-zinc-500 mb-0.5">Final URL</div>
                  <div className="font-mono text-zinc-300 break-all">
                    {inspectedResult.finalUrl || '—'}
                  </div>
                </div>
                <div className="p-2.5 rounded bg-[#18181b] border border-white/[0.06]">
                  <div className="text-zinc-500 mb-0.5">Stats & Verdict</div>
                  <div className="text-zinc-300 font-mono tabular-nums">
                    {inspectedResult.status} · {inspectedResult.steps} steps ·{' '}
                    {formatDuration(inspectedResult.durationMs)} ·{' '}
                    {inspectedResult.verdict.toUpperCase()}
                  </div>
                </div>
              </div>
              <div className="p-3 rounded bg-[#18181b] border border-white/[0.06]">
                <div className="text-[11px] text-zinc-500 mb-1">Agent Final Answer</div>
                <div className="text-zinc-200 whitespace-pre-wrap leading-relaxed">
                  {inspectedResult.finalAnswer || '(No final answer recorded)'}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500 mb-1.5">
                  Action Trace ({inspectedResult.stepsTrace.length} steps)
                </div>
                <div className="space-y-1">
                  {inspectedResult.stepsTrace.length === 0 ? (
                    <div className="text-zinc-500">No steps recorded.</div>
                  ) : (
                    inspectedResult.stepsTrace.map((s) => (
                      <div
                        key={s.step}
                        className="px-2.5 py-1.5 rounded bg-[#18181b] border border-white/[0.05] text-[11px] font-mono flex gap-2"
                      >
                        <span className="text-zinc-500 shrink-0">#{s.step}</span>
                        <span className="text-zinc-200 shrink-0">{s.actionType}</span>
                        <span className="text-zinc-400 truncate flex-1">{s.summary}</span>
                        {s.receiptTag && (
                          <span className="text-zinc-500 shrink-0">{s.receiptTag}</span>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
