import fs from 'node:fs';
import path from 'node:path';
import { parseCustomTasksInput } from './datasets.ts';
import type {
  BenchmarkRemoteDatasetInfo,
  BenchmarkSamplingMode,
  BenchmarkTask,
  RemoteDatasetId,
} from './types.ts';

export interface RemoteDatasetSpec {
  id: RemoteDatasetId;
  name: string;
  description: string;
  url: string;
  sourceRepo: string;
}

export const REMOTE_DATASETS: RemoteDatasetSpec[] = [
  {
    id: 'magnitude-patched',
    name: 'Magnitude Patched WebVoyager',
    description: 'Updated WebVoyager tasks maintained by Magnitude (590 tasks across 15 domains with broken/outdated tasks patched).',
    url: 'https://raw.githubusercontent.com/magnitudedev/webvoyager/main/data/patchedTasks.jsonl',
    sourceRepo: 'magnitudedev/webvoyager',
  },
  {
    id: 'webvoyager-official',
    name: 'Official WebVoyager',
    description: 'Original WebVoyager benchmark dataset (643 tasks across 15 domains).',
    url: 'https://raw.githubusercontent.com/MinorJerry/WebVoyager/main/data/WebVoyager_data.jsonl',
    sourceRepo: 'MinorJerry/WebVoyager',
  },
];

export interface LoadedRemoteDataset extends BenchmarkRemoteDatasetInfo {
  tasks: BenchmarkTask[];
}

const DEFAULT_CACHE_DIR = path.resolve(process.cwd(), '.benchmark-runs', 'datasets-cache');
const memoryCache = new Map<RemoteDatasetId, LoadedRemoteDataset>();

export function getRemoteDatasetSpec(id: string): RemoteDatasetSpec | undefined {
  return REMOTE_DATASETS.find((d) => d.id === id);
}

export function listRemoteDatasetSummaries(): BenchmarkRemoteDatasetInfo[] {
  return REMOTE_DATASETS.map((spec) => {
    const cached = memoryCache.get(spec.id);
    if (cached) {
      const { tasks: _tasks, ...meta } = cached;
      return meta;
    }
    return {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      url: spec.url,
      sourceRepo: spec.sourceRepo,
      loaded: false,
      cached: false,
      totalCount: 0,
      domains: [],
    };
  });
}

function buildDatasetMeta(
  spec: RemoteDatasetSpec,
  tasks: BenchmarkTask[],
  fetchedAt: string,
  cached: boolean
): LoadedRemoteDataset {
  const counts = new Map<string, number>();
  for (const t of tasks) {
    counts.set(t.site, (counts.get(t.site) || 0) + 1);
  }
  const domains = Array.from(counts.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([site, count]) => ({ site, count }));
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    url: spec.url,
    sourceRepo: spec.sourceRepo,
    loaded: true,
    cached,
    fetchedAt,
    totalCount: tasks.length,
    domains,
    tasks,
  };
}

function getCacheFilePath(id: RemoteDatasetId, cacheDir: string): string {
  return path.resolve(cacheDir, `${id}.jsonl`);
}

export async function fetchRemoteDataset(
  id: RemoteDatasetId,
  options?: { forceRefresh?: boolean; cacheDir?: string; fetchFn?: typeof fetch }
): Promise<LoadedRemoteDataset> {
  const spec = getRemoteDatasetSpec(id);
  if (!spec) {
    throw new Error(`Unknown remote dataset "${id}".`);
  }
  const forceRefresh = Boolean(options?.forceRefresh);
  const cacheDir = options?.cacheDir || DEFAULT_CACHE_DIR;
  const fetchFn = options?.fetchFn || fetch;
  const cacheFile = getCacheFilePath(id, cacheDir);

  if (!forceRefresh) {
    const inMem = memoryCache.get(id);
    if (inMem) {
      return { ...inMem, cached: true };
    }
    if (fs.existsSync(cacheFile)) {
      try {
        const raw = fs.readFileSync(cacheFile, 'utf8');
        const tasks = parseCustomTasksInput(raw);
        const stat = fs.statSync(cacheFile);
        const loaded = buildDatasetMeta(spec, tasks, stat.mtime.toISOString(), true);
        memoryCache.set(id, loaded);
        return loaded;
      } catch (err) {
        console.warn(`[Benchmark] Corrupt dataset cache for ${id}, refetching:`, err);
      }
    }
  }

  const res = await fetchFn(spec.url, {
    headers: { 'User-Agent': 'browser-agent-benchmark/1.0' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${spec.name} (HTTP ${res.status}).`);
  }
  const raw = await res.text();
  const tasks = parseCustomTasksInput(raw);

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, raw, 'utf8');
  } catch (err) {
    console.warn(`[Benchmark] Could not persist cache for ${id}:`, err);
  }

  const loaded = buildDatasetMeta(spec, tasks, new Date().toISOString(), false);
  memoryCache.set(id, loaded);
  return loaded;
}

export interface SampleTasksOptions {
  mode: BenchmarkSamplingMode;
  totalLimit?: number;
  perDomainLimit?: number;
  sites?: string[];
}

export interface SampleTasksResult {
  tasks: BenchmarkTask[];
  domainCounts: Array<{ site: string; count: number }>;
  label: string;
}

/**
 * Samples tasks deterministically from a multi-domain dataset.
 * - `balanced`: round-robins evenly across every selected domain until `totalLimit` (default 100).
 * - `per_domain`: takes up to `perDomainLimit` tasks from each selected domain.
 * - `all`: keeps all tasks from the selected domains (no cap).
 */
export function sampleTasksByDomain(
  allTasks: BenchmarkTask[],
  options: SampleTasksOptions
): SampleTasksResult {
  const siteFilter = Array.isArray(options.sites)
    ? options.sites.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const filtered =
    siteFilter.length > 0
      ? (() => {
          const allowed = new Set(siteFilter.map((s) => s.toLowerCase()));
          return allTasks.filter((t) => allowed.has(t.site.toLowerCase()));
        })()
      : [...allTasks];

  const byDomain = new Map<string, BenchmarkTask[]>();
  for (const t of filtered) {
    let bucket = byDomain.get(t.site);
    if (!bucket) {
      bucket = [];
      byDomain.set(t.site, bucket);
    }
    bucket.push(t);
  }

  const sortedDomains = Array.from(byDomain.keys()).sort((a, b) => a.localeCompare(b));
  let selected: BenchmarkTask[] = [];

  if (options.mode === 'all') {
    for (const d of sortedDomains) {
      selected.push(...(byDomain.get(d) || []));
    }
  } else if (options.mode === 'per_domain') {
    const cap = Math.max(1, Math.min(100, Math.round(Number(options.perDomainLimit || 5))));
    // Interleave round-robin so runs progress evenly across sites
    for (let idx = 0; idx < cap; idx++) {
      let addedAny = false;
      for (const d of sortedDomains) {
        const bucket = byDomain.get(d) || [];
        if (idx < bucket.length) {
          selected.push(bucket[idx]);
          addedAny = true;
        }
      }
      if (!addedAny) break;
    }
  } else {
    // 'balanced': round-robin across all selected domains until totalLimit reached
    const totalLimit = Math.max(
      1,
      Math.min(filtered.length || 1, Math.round(Number(options.totalLimit || 100)))
    );
    let idx = 0;
    while (selected.length < totalLimit) {
      let addedAny = false;
      for (const d of sortedDomains) {
        if (selected.length >= totalLimit) break;
        const bucket = byDomain.get(d) || [];
        if (idx < bucket.length) {
          selected.push(bucket[idx]);
          addedAny = true;
        }
      }
      if (!addedAny) break;
      idx += 1;
    }
  }

  const countMap = new Map<string, number>();
  for (const t of selected) {
    countMap.set(t.site, (countMap.get(t.site) || 0) + 1);
  }
  const domainCounts = sortedDomains
    .filter((d) => countMap.has(d))
    .map((site) => ({ site, count: countMap.get(site) || 0 }));

  const minC = domainCounts.length ? Math.min(...domainCounts.map((d) => d.count)) : 0;
  const maxC = domainCounts.length ? Math.max(...domainCounts.map((d) => d.count)) : 0;
  const perDomainText = minC === maxC ? `${minC}/domain` : `${minC}-${maxC}/domain`;
  const label =
    options.mode === 'all'
      ? `${selected.length} all · ${domainCounts.length} sites`
      : options.mode === 'per_domain'
        ? `${selected.length} (${perDomainText} · ${domainCounts.length} sites)`
        : `${selected.length} balanced (${perDomainText} · ${domainCounts.length} sites)`;

  return { tasks: selected, domainCounts, label };
}
