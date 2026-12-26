import React, { useEffect, useMemo, useState } from 'react';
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

interface BenchmarkModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const VERDICT_STYLE: Record<BenchmarkVerdict, string> = {
  pass: 'text-emerald-300 bg-emerald-500/15 border-emerald-500/30',
  fail: 'text-rose-300 bg-rose-500/15 border-rose-500/30',
  blocked: 'text-amber-300 bg-amber-500/15 border-amber-500/30',
  unjudged: 'text-zinc-400 bg-white/[0.04] border-white/[0.08]',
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

export function BenchmarkModal({ isOpen, onClose }: BenchmarkModalProps) {
  const [state, setState] = useState<BenchmarkStateResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Batch & run configuration
  const [selectedBatchId, setSelectedBatchId] = useState<string>('magnitude-patched');
  const [selectedSites, setSelectedSites] = useState<string[]>([]);
  const [samplingMode, setSamplingMode] = useState<BenchmarkSamplingMode>('balanced');
  const [sampleLimit, setSampleLimit] = useState<number>(100);
  const [perDomainLimit, setPerDomainLimit] = useState<number>(5);
  const [remoteCache, setRemoteCache] = useState<Record<string, BenchmarkRemoteDatasetInfo>>({});
  const [loadingRemote, setLoadingRemote] = useState<boolean>(false);
  const [maxSteps, setMaxSteps] = useState<number>(15);
  const [taskTimeoutSec, setTaskTimeoutSec] = useState<number>(120);
  const [autoJudge, setAutoJudge] = useState<boolean>(false);
  const [resetBetweenTasks, setResetBetweenTasks] = useState<boolean>(false);
  const [customJsonl, setCustomJsonl] = useState<string>('');

  // Session & detail view
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [inspectedTaskId, setInspectedTaskId] = useState<string | null>(null);
  const [judgingId, setJudgingId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<boolean>(false);

  const isRemoteSelected =
    selectedBatchId === 'magnitude-patched' || selectedBatchId === 'webvoyager-official';

  const fetchState = async () => {
    try {
      const res = await fetch('/api/benchmark/state');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: BenchmarkStateResponse = await res.json();
      setState(data);
      setActiveSessionId((prev) => {
        if (data.activeSessionId) return data.activeSessionId;
        if (prev && data.sessions.some((s) => s.id === prev)) return prev;
        return data.sessions[0]?.id || null;
      });
    } catch (err: any) {
      setError(err?.message || 'Failed to load benchmark state.');
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setLoading(true);
    setError(null);
    fetchState().finally(() => setLoading(false));
  }, [isOpen]);

  // Poll while a benchmark session is actively running
  useEffect(() => {
    if (!isOpen || !state?.running) return;
    const id = window.setInterval(() => {
      fetchState();
    }, 1500);
    return () => window.clearInterval(id);
  }, [isOpen, state?.running]);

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
    if (!isOpen || !isRemoteSelected) return;
    if (!remoteCache[selectedBatchId]?.loaded) {
      loadRemoteDatasetInfo(selectedBatchId as RemoteDatasetId);
    }
  }, [isOpen, selectedBatchId, isRemoteSelected]);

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
    // balanced round-robin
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
    if (isRemoteSelected) {
      return remotePreview.count;
    }
    if (!currentBatch) return 0;
    if (selectedSites.length === 0) return currentBatch.tasks.length;
    const allowed = new Set(selectedSites);
    return currentBatch.tasks.filter((t) => allowed.has(t.site)).length;
  }, [selectedBatchId, isRemoteSelected, remotePreview.count, currentBatch, selectedSites, customJsonl]);

  if (!isOpen) return null;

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
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not start benchmark');
      setState(data.state);
      setActiveSessionId(data.session.id);
      setInspectedTaskId(null);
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
      setState(data.state);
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
      setState(data.state);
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
      setState(data.state);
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
      setState(data.state);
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
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-[#111113] rounded-xl border border-white/[0.1] w-full max-w-6xl h-[86vh] flex flex-col overflow-hidden text-zinc-200 shadow-2xl">
        {/* Header */}
        <div className="px-5 py-3 border-b border-white/[0.08] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <h2 className="text-sm font-semibold text-zinc-100 whitespace-nowrap">
              WebVoyager Benchmark
            </h2>
            <span className="text-[11px] font-mono text-zinc-400 truncate">
              {state?.modelLabel || 'loading...'} · {state?.visionEnabled ? 'vision on' : 'VTR-only'}
            </span>
            {state?.running && (
              <span className="text-[11px] font-medium text-sky-300 flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                Running
              </span>
            )}
          </div>
          <button
            onClick={onClose}
            className="text-zinc-400 hover:text-zinc-100 p-1 rounded-md hover:bg-white/[0.06] transition-colors"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Isolated notice + Controls */}
        <div className="px-5 py-3.5 border-b border-white/[0.08] bg-[#0d0d10] space-y-3 shrink-0">
          <div className="flex flex-wrap items-end gap-3">
            {/* Batch selector */}
            <label className="flex flex-col gap-1 min-w-[260px]">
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
                  <option value="magnitude-patched">Magnitude Patched WebVoyager (590 · 15 domains)</option>
                  <option value="webvoyager-official">Official WebVoyager (643 · 15 domains)</option>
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

            {/* Max steps */}
            <label className="flex flex-col gap-1 w-24">
              <span className="text-[11px] text-zinc-400">Max Steps</span>
              <input
                type="number"
                min={1}
                max={40}
                value={maxSteps}
                disabled={Boolean(state?.running)}
                onChange={(e) => setMaxSteps(Math.max(1, Math.min(40, Number(e.target.value) || 15)))}
                className="h-8 px-2.5 rounded-md bg-[#18181b] border border-white/[0.1] text-xs text-zinc-100 font-mono"
              />
            </label>

            {/* Timeout */}
            <label className="flex flex-col gap-1 w-28">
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
                className="h-8 px-2.5 rounded-md bg-[#18181b] border border-white/[0.1] text-xs text-zinc-100 font-mono"
              />
            </label>

            {/* Flags */}
            <div className="flex items-center gap-4 h-8 text-xs text-zinc-300">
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
              <label
                className="flex items-center gap-1.5 cursor-pointer select-none"
                title="Clear cookies/storage between tasks"
              >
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

            {/* Start / Stop */}
            <div className="ml-auto flex items-center gap-2">
              {state?.running ? (
                <button
                  onClick={handleStop}
                  disabled={busyAction}
                  className="h-8 px-3.5 rounded-md bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-medium flex items-center gap-1.5 transition-colors"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  onClick={handleStart}
                  disabled={busyAction || loading || filteredTaskCount === 0}
                  className="h-8 px-3.5 rounded-md bg-zinc-100 hover:bg-white disabled:opacity-40 text-zinc-950 text-xs font-medium flex items-center gap-1.5 transition-colors"
                >
                  <Play className="w-3 h-3 fill-current" />
                  <span>
                    Run {selectedBatchId === 'custom' ? 'Custom' : `${filteredTaskCount} Task${filteredTaskCount === 1 ? '' : 's'}`}
                  </span>
                </button>
              )}
            </div>
          </div>

          {/* Remote WebVoyager balanced sampling controls + domain filters */}
          {isRemoteSelected && (
            <div className="space-y-2 pt-2 border-t border-white/[0.06]">
              <div className="flex flex-wrap items-center gap-2.5 text-[11px]">
                <span className="text-zinc-400">Sampling:</span>
                <div className="inline-flex rounded-md bg-[#18181b] border border-white/[0.08] p-0.5">
                  {(
                    [
                      ['balanced', 'Balanced across domains'],
                      ['per_domain', 'Per domain'],
                      ['all', 'All tasks'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      disabled={Boolean(state?.running)}
                      onClick={() => setSamplingMode(id)}
                      className={`px-2 py-0.5 rounded transition-colors ${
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
                          Math.max(1, Math.min(activeRemoteInfo?.totalCount || 643, Number(e.target.value) || 1))
                        )
                      }
                      className="w-16 h-6 px-2 rounded bg-[#18181b] border border-white/[0.1] text-[11px] font-mono text-zinc-100"
                    />
                    {[30, 60, 100, 150].map((preset) => (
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
                      className="w-14 h-6 px-2 rounded bg-[#18181b] border border-white/[0.1] text-[11px] font-mono text-zinc-100"
                    />
                  </div>
                )}

                {loadingRemote ? (
                  <span className="text-zinc-400 flex items-center gap-1">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Loading dataset...
                  </span>
                ) : activeRemoteInfo?.loaded ? (
                  <span className="text-zinc-400 font-mono tabular-nums">
                    {remotePreview.count} tasks · {remotePreview.domainCount} domains ({remotePreview.perDomainText})
                  </span>
                ) : null}

                <button
                  type="button"
                  disabled={loadingRemote || Boolean(state?.running)}
                  onClick={() => loadRemoteDatasetInfo(selectedBatchId as RemoteDatasetId, true)}
                  className="ml-auto px-2 py-0.5 rounded border border-white/[0.08] text-zinc-400 hover:text-zinc-100 flex items-center gap-1 transition-colors disabled:opacity-40"
                  title="Re-fetch latest JSONL from GitHub"
                >
                  <RefreshCw className={`w-3 h-3 ${loadingRemote ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              </div>

              {activeRemoteInfo?.loaded && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-zinc-500 mr-1">Domains:</span>
                  <button
                    onClick={() => setSelectedSites([])}
                    disabled={Boolean(state?.running)}
                    className={`px-2 py-0.5 rounded text-[11px] border transition-colors ${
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
                        onClick={() => toggleSite(d.site)}
                        disabled={Boolean(state?.running)}
                        className={`px-2 py-0.5 rounded text-[11px] border transition-colors ${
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
              )}
            </div>
          )}

          {/* Site filter bar for built-in batches */}
          {selectedBatchId !== 'custom' && !isRemoteSelected && currentBatch && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-zinc-500 mr-1">Filter sites:</span>
              <button
                onClick={() => setSelectedSites([])}
                disabled={Boolean(state?.running)}
                className={`px-2 py-0.5 rounded text-[11px] border transition-colors ${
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
                    onClick={() => toggleSite(site)}
                    disabled={Boolean(state?.running)}
                    className={`px-2 py-0.5 rounded text-[11px] border transition-colors ${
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

          {/* Custom JSONL textarea */}
          {selectedBatchId === 'custom' && (
            <textarea
              value={customJsonl}
              onChange={(e) => setCustomJsonl(e.target.value)}
              disabled={Boolean(state?.running)}
              placeholder={`Paste WebVoyager JSONL or JSON array, one task per line:\n{"id":"w1","web_name":"Wikipedia","web":"https://en.wikipedia.org/","ques":"When was the Apollo 11 moon landing?"}`}
              className="w-full h-24 px-3 py-2 rounded-md bg-[#18181b] border border-white/[0.1] text-xs font-mono text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-500"
            />
          )}

          {error && (
            <div className="px-3 py-2 rounded-md bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        {/* Body: Sessions sidebar + Active Results table */}
        <div className="flex-1 min-h-0 flex">
          {/* Left: Session history */}
          <div className="w-56 border-r border-white/[0.08] bg-[#0e0e11] flex flex-col shrink-0">
            <div className="px-3 py-2 text-[11px] font-medium text-zinc-400 border-b border-white/[0.06]">
              Runs ({state?.sessions.length || 0})
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-white/[0.05]">
              {(state?.sessions || []).length === 0 ? (
                <div className="p-4 text-[11px] text-zinc-500 leading-relaxed">
                  No benchmark runs yet. Pick a batch above and click Run.
                  <br />
                  <br />
                  Runs are isolated in <code className="text-zinc-400">.benchmark-runs/</code> and never touch your main chat.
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
                      }}
                      className={`px-3 py-2.5 cursor-pointer transition-colors group ${
                        selected ? 'bg-white/[0.07]' : 'hover:bg-white/[0.03]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-xs font-medium text-zinc-100 truncate">
                          {s.batchName}
                        </span>
                        {s.status !== 'running' && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteSession(s.id);
                            }}
                            className="opacity-0 group-hover:opacity-100 text-zinc-500 hover:text-rose-300 p-0.5"
                            title="Delete run"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      <div className="text-[10px] font-mono text-zinc-500 truncate mt-0.5">
                        {s.modelLabel}
                      </div>
                      <div className="flex items-center justify-between text-[10px] mt-1">
                        <span className={STATUS_STYLE[s.status] || 'text-zinc-400'}>
                          {s.status} ({s.summary.finished}/{s.summary.total})
                        </span>
                        <span className="font-mono text-zinc-400">
                          {s.summary.passRate !== null ? `${s.summary.passRate}%` : '—'}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: Session metrics + task table */}
          <div className="flex-1 min-w-0 flex flex-col">
            {!activeSession ? (
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-500">
                Select or start a benchmark batch to view results.
              </div>
            ) : (
              <>
                {/* Metrics + Export bar */}
                <div className="px-4 py-2.5 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3 shrink-0 bg-[#111113]">
                  <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono tabular-nums">
                    <span className="text-zinc-300">
                      Done: <strong className="text-zinc-100">{sum?.finished}/{sum?.total}</strong>
                    </span>
                    <span className="text-emerald-300">Pass: {sum?.passCount}</span>
                    <span className="text-rose-300">Fail: {sum?.failCount}</span>
                    <span className="text-amber-300">Blocked: {sum?.blockedCount}</span>
                    <span className="text-zinc-400">Unjudged: {sum?.unjudgedCount}</span>
                    <span className="text-zinc-300">
                      Pass Rate: <strong className="text-zinc-100">{sum?.passRate !== null && sum?.passRate !== undefined ? `${sum.passRate}%` : '—'}</strong>
                    </span>
                    <span className="text-zinc-400">
                      Avg Steps: {sum?.avgSteps ?? '—'}
                    </span>
                    <span className="text-zinc-400">
                      Avg Time: {sum?.avgDurationMs ? formatDuration(sum.avgDurationMs) : '—'}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => handleRunJudge()}
                      disabled={Boolean(judgingId) || (sum?.unjudgedCount || 0) === 0 || state?.running}
                      className="h-7 px-2.5 rounded border border-white/[0.1] bg-[#18181b] hover:bg-zinc-800 disabled:opacity-40 text-[11px] text-zinc-200 flex items-center gap-1.5"
                      title="Run isolated LLM Judge on all unjudged tasks"
                    >
                      <Scale className="w-3 h-3" />
                      <span>{judgingId === '__all__' ? 'Judging...' : 'Judge Unjudged'}</span>
                    </button>
                    <a
                      href={`/api/benchmark/sessions/${activeSession.id}/export?format=csv`}
                      className="h-7 px-2.5 rounded border border-white/[0.1] bg-[#18181b] hover:bg-zinc-800 text-[11px] text-zinc-200 flex items-center gap-1"
                    >
                      <Download className="w-3 h-3" />
                      CSV
                    </a>
                    <a
                      href={`/api/benchmark/sessions/${activeSession.id}/export?format=json`}
                      className="h-7 px-2.5 rounded border border-white/[0.1] bg-[#18181b] hover:bg-zinc-800 text-[11px] text-zinc-200 flex items-center gap-1"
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

                {/* Table */}
                <div className="flex-1 overflow-y-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-[#141417] border-b border-white/[0.08] text-[11px] text-zinc-400">
                      <tr>
                        <th className="py-2 px-3 font-medium">Site</th>
                        <th className="py-2 px-3 font-medium">Task & Answer</th>
                        <th className="py-2 px-2 font-medium w-24">Status</th>
                        <th className="py-2 px-2 font-medium w-14 text-right">Steps</th>
                        <th className="py-2 px-2 font-medium w-16 text-right">Time</th>
                        <th className="py-2 px-3 font-medium w-44">Verdict / Grade</th>
                        <th className="py-2 px-2 font-medium w-10"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05]">
                      {activeSession.results.map((r) => (
                        <tr
                          key={r.taskId}
                          className="hover:bg-white/[0.025] transition-colors align-top"
                        >
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="font-medium text-zinc-200">{r.site}</div>
                            <div className="text-[10px] font-mono text-zinc-500">{r.taskId}</div>
                          </td>
                          <td className="py-2.5 px-3 max-w-md">
                            <div className="text-zinc-200 line-clamp-2">{r.prompt}</div>
                            {r.finalAnswer && (
                              <div className="text-[11px] text-zinc-400 mt-1 line-clamp-2">
                                → {r.finalAnswer}
                              </div>
                            )}
                            {r.judgeReason && (
                              <div className="text-[10px] text-zinc-500 mt-1 italic line-clamp-1">
                                Judge ({r.judgeSource || 'llm'}): {r.judgeReason}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-2 whitespace-nowrap">
                            <span className={`text-[11px] font-medium ${STATUS_STYLE[r.status] || 'text-zinc-400'}`}>
                              {r.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums text-zinc-300">
                            {r.steps > 0 ? r.steps : '—'}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums text-zinc-400">
                            {formatDuration(r.durationMs)}
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="flex items-center gap-1">
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[10px] font-medium uppercase mr-1 ${VERDICT_STYLE[r.verdict]}`}
                              >
                                {r.verdict}
                              </span>
                              <button
                                onClick={() => handleSetVerdict(r.taskId, 'pass')}
                                className="p-1 rounded hover:bg-emerald-500/20 text-zinc-500 hover:text-emerald-300"
                                title="Mark Pass"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => handleSetVerdict(r.taskId, 'fail')}
                                className="p-1 rounded hover:bg-rose-500/20 text-zinc-500 hover:text-rose-300"
                                title="Mark Fail"
                              >
                                <XCircle className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => handleSetVerdict(r.taskId, 'blocked')}
                                className="p-1 rounded hover:bg-amber-500/20 text-zinc-500 hover:text-amber-300"
                                title="Mark Blocked (CAPTCHA/Login)"
                              >
                                <ShieldAlert className="w-3.5 h-3.5" />
                              </button>
                              {r.status !== 'pending' && r.status !== 'running' && (
                                <button
                                  onClick={() => handleRunJudge(r.taskId)}
                                  disabled={Boolean(judgingId)}
                                  className="p-1 rounded hover:bg-white/[0.08] text-zinc-500 hover:text-zinc-200 disabled:opacity-30"
                                  title="Run LLM Judge on this task"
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
                          <td className="py-2.5 px-2 text-right">
                            <button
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
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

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
                <div className="text-[11px] text-zinc-400 truncate">
                  {inspectedResult.prompt}
                </div>
              </div>
              <button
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
              <div className="grid grid-cols-2 gap-3 text-[11px]">
                <div className="p-2.5 rounded bg-[#18181b] border border-white/[0.06]">
                  <div className="text-zinc-500 mb-0.5">Final URL</div>
                  <div className="font-mono text-zinc-300 break-all">
                    {inspectedResult.finalUrl || '—'}
                  </div>
                </div>
                <div className="p-2.5 rounded bg-[#18181b] border border-white/[0.06]">
                  <div className="text-zinc-500 mb-0.5">Stats & Verdict</div>
                  <div className="text-zinc-300 font-mono">
                    {inspectedResult.status} · {inspectedResult.steps} steps · {formatDuration(inspectedResult.durationMs)} · {inspectedResult.verdict.toUpperCase()}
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
                          <span className="text-zinc-500 shrink-0">[{s.receiptTag}]</span>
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
    </div>
  );
}
