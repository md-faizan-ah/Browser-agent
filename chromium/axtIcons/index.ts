import { getBitmapReferenceIndex, matchIconWithBitmapLibrary } from './bitmapMatcher.ts';
import {
  classifyIconsWithClip,
  isClipClassifierReady,
  warmUpClipClassifier,
} from './clipClassifier.ts';

export type IconMatchStage = 'cache' | 'bitmap' | 'clip' | 'none';

export interface AxtIconClassification {
  label: string | null;
  stage: IconMatchStage;
  score: number;
  isDropdownTrigger: boolean;
  directional?: boolean;
  expandedHint?: boolean;
  sourceKey?: string;
}

export interface AxtIconInput {
  hash: string;
  svg: string;
}

const MAX_CACHE_ENTRIES = 2000;
const MAX_BG_CLIP_QUEUE = 24;
const BG_CLIP_DEBOUNCE_MS = 450;
const iconHashCache = new Map<string, AxtIconClassification>();
const bitmapMissHashes = new Set<string>();
let cacheEpoch = 0;
const bgClipQueuedOrRunning = new Set<string>();
const bgClipPendingItems = new Map<string, AxtIconInput>();
let bgClipWorkerRunning = false;
let bgClipWorkerPromise: Promise<void> | null = null;
let bgClipDebounceTimer: NodeJS.Timeout | null = null;
let activeForegroundOps = 0;

function cacheSet(hash: string, val: AxtIconClassification) {
  if (iconHashCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = iconHashCache.keys().next().value;
    if (oldest !== undefined) iconHashCache.delete(oldest);
  }
  iconHashCache.set(hash, val);
  bitmapMissHashes.delete(hash);
}

function recordBitmapMiss(hash: string) {
  if (bitmapMissHashes.size >= MAX_CACHE_ENTRIES) {
    const oldest = bitmapMissHashes.values().next().value;
    if (oldest !== undefined) bitmapMissHashes.delete(oldest);
  }
  bitmapMissHashes.add(hash);
}

function scheduleBgClipWorkerFlush(delayMs: number = BG_CLIP_DEBOUNCE_MS): void {
  if (bgClipPendingItems.size === 0 || bgClipWorkerRunning || bgClipWorkerPromise) return;
  if (bgClipDebounceTimer) {
    clearTimeout(bgClipDebounceTimer);
    bgClipDebounceTimer = null;
  }
  bgClipDebounceTimer = setTimeout(() => {
    bgClipDebounceTimer = null;
    if (bgClipPendingItems.size === 0 || bgClipWorkerRunning || bgClipWorkerPromise) return;
    if (activeForegroundOps > 0) {
      scheduleBgClipWorkerFlush(250);
      return;
    }
    bgClipWorkerPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        void runBackgroundClipWorker().finally(resolve);
      });
    });
  }, Math.max(0, delayMs));
  bgClipDebounceTimer.unref?.();
}

export async function runWithBackgroundClipPaused<T>(fn: () => Promise<T>): Promise<T> {
  activeForegroundOps++;
  if (bgClipDebounceTimer) {
    clearTimeout(bgClipDebounceTimer);
    bgClipDebounceTimer = null;
  }
  try {
    return await fn();
  } finally {
    activeForegroundOps = Math.max(0, activeForegroundOps - 1);
    if (activeForegroundOps === 0 && bgClipPendingItems.size > 0) {
      scheduleBgClipWorkerFlush(BG_CLIP_DEBOUNCE_MS);
    }
  }
}

async function runBackgroundClipWorker(): Promise<void> {
  if (bgClipWorkerRunning) return;
  bgClipWorkerRunning = true;
  try {
    while (bgClipPendingItems.size > 0) {
      if (activeForegroundOps > 0) {
        scheduleBgClipWorkerFlush(250);
        break;
      }
      const epochAtStart = cacheEpoch;
      const batch: AxtIconInput[] = [];
      for (const [hash, item] of bgClipPendingItems.entries()) {
        bgClipPendingItems.delete(hash);
        if (iconHashCache.has(hash)) {
          bgClipQueuedOrRunning.delete(hash);
          continue;
        }
        batch.push(item);
        if (batch.length >= 2) break;
      }
      if (batch.length === 0) continue;

      try {
        const yielded = () => activeForegroundOps > 0 || epochAtStart !== cacheEpoch;
        const clipResults = await classifyIconsWithClip(batch, {
          waitForReady: true,
          maxWaitMs: 15000,
          chunkSize: 1,
          shouldYield: yielded,
        });
        if (epochAtStart === cacheEpoch) {
          const wasPaused = activeForegroundOps > 0;
          for (const item of batch) {
            const clipHit = clipResults.get(item.hash);
            if (clipHit) {
              cacheSet(item.hash, {
                label: clipHit.label,
                stage: 'clip',
                score: clipHit.score,
                isDropdownTrigger: false,
                directional: false,
                sourceKey: clipHit.sourceKey,
              });
            } else if (wasPaused && !iconHashCache.has(item.hash)) {
              // Re-queue items skipped when a foreground getState paused background CLIP
              bgClipPendingItems.set(item.hash, item);
            } else if (isClipClassifierReady()) {
              cacheSet(item.hash, {
                label: null,
                stage: 'none',
                score: 0,
                isDropdownTrigger: false,
              });
            }
          }
        }
      } catch {
        // Ignore background CLIP failure; Stage 1 remains active
      } finally {
        for (const item of batch) {
          if (!bgClipPendingItems.has(item.hash)) {
            bgClipQueuedOrRunning.delete(item.hash);
          }
        }
      }

      if (activeForegroundOps > 0) {
        scheduleBgClipWorkerFlush(250);
        break;
      }
      if (bgClipPendingItems.size > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  } finally {
    bgClipWorkerRunning = false;
    bgClipWorkerPromise = null;
    if (activeForegroundOps === 0 && bgClipPendingItems.size > 0 && !bgClipDebounceTimer) {
      scheduleBgClipWorkerFlush(250);
    }
  }
}

function scheduleBackgroundClip(items: AxtIconInput[]): void {
  if (items.length === 0) return;
  for (const item of items) {
    if (bgClipQueuedOrRunning.size >= MAX_BG_CLIP_QUEUE) break;
    if (iconHashCache.has(item.hash) || bgClipQueuedOrRunning.has(item.hash)) continue;
    bgClipQueuedOrRunning.add(item.hash);
    bgClipPendingItems.set(item.hash, item);
  }
  if (bgClipPendingItems.size > 0 && !bgClipWorkerRunning && !bgClipWorkerPromise) {
    // Wait for a brief quiet window (e.g. LLM HTTP wait) so background CLIP never stalls live clicks/getState
    scheduleBgClipWorkerFlush(BG_CLIP_DEBOUNCE_MS);
  }
}

export async function waitForBackgroundClipIdleForTests(): Promise<void> {
  while (bgClipDebounceTimer || bgClipWorkerPromise) {
    if (bgClipDebounceTimer) {
      clearTimeout(bgClipDebounceTimer);
      bgClipDebounceTimer = null;
      if (bgClipPendingItems.size > 0 && !bgClipWorkerRunning && !bgClipWorkerPromise) {
        bgClipWorkerPromise = new Promise<void>((resolve) => {
          setImmediate(() => {
            void runBackgroundClipWorker().finally(resolve);
          });
        });
      }
    }
    if (bgClipWorkerPromise) {
      await bgClipWorkerPromise;
    }
  }
}

/**
 * Warms up both Stage 1 (Material/Lucide/Tabler normalized bitmaps)
 * and Stage 2 (CLIP ONNX vision model + catalog embeddings) in background.
 */
export function warmUpAxtIconClassifier(): Promise<boolean> {
  try {
    getBitmapReferenceIndex();
  } catch {}
  return warmUpClipClassifier();
}

export function clearAxtIconCacheForTests(): void {
  cacheEpoch++;
  iconHashCache.clear();
  bitmapMissHashes.clear();
  bgClipPendingItems.clear();
  bgClipQueuedOrRunning.clear();
  if (bgClipDebounceTimer) {
    clearTimeout(bgClipDebounceTimer);
    bgClipDebounceTimer = null;
  }
}

export function getAxtIconClassifierStats(): {
  cacheSize: number;
  bitmapRefCount: number;
  clipReady: boolean;
} {
  return {
    cacheSize: iconHashCache.size,
    bitmapRefCount: getBitmapReferenceIndex().length,
    clipReady: isClipClassifierReady(),
  };
}

/**
 * Hybrid 3-stage icon recognition pipeline for AXT extraction:
 *   Stage 0: SVG-hash LRU cache (< 0.1ms)
 *   Stage 1: Material + Lucide + Tabler normalized bitmap matching (~1-3ms, preserves orientation)
 *   Stage 2: CLIP ONNX image-to-image fallback (synchronous only when waitForClip=true; background-queued on live turns)
 */
export function getAxtIconCacheEpoch(): number {
  return cacheEpoch;
}

export function getCachedAxtIconMatches(hashes: Iterable<string>): Map<string, AxtIconClassification> {
  const hits = new Map<string, AxtIconClassification>();
  for (const hash of hashes) {
    if (!hash || hits.has(hash)) continue;
    const cached = iconHashCache.get(hash);
    if (cached) {
      hits.set(hash, { ...cached, stage: 'cache' });
    }
  }
  return hits;
}

export async function classifyAxtIcons(
  inputs: AxtIconInput[],
  options?: { waitForClip?: boolean; maxClipWaitMs?: number; maxBitmapBudgetMs?: number }
): Promise<Map<string, AxtIconClassification>> {
  const results = new Map<string, AxtIconClassification>();
  if (!Array.isArray(inputs) || inputs.length === 0) return results;

  const clipMisses: AxtIconInput[] = [];
  const seenHashes = new Set<string>();
  const bitmapBudgetMs =
    typeof options?.maxBitmapBudgetMs === 'number' && options.maxBitmapBudgetMs >= 0
      ? options.maxBitmapBudgetMs
      : Infinity;
  const bitmapDeadline = Number.isFinite(bitmapBudgetMs) ? performance.now() + bitmapBudgetMs : Infinity;

  for (const item of inputs) {
    if (!item?.hash || !item?.svg || seenHashes.has(item.hash)) continue;
    seenHashes.add(item.hash);

    // Stage 0: Cache hit
    const cached = iconHashCache.get(item.hash);
    if (cached) {
      results.set(item.hash, { ...cached, stage: 'cache' });
      continue;
    }

    // Avoid re-rasterizing SVGs that already missed Stage 1 while waiting for background CLIP
    if (!options?.waitForClip && bitmapMissHashes.has(item.hash)) {
      clipMisses.push(item);
      continue;
    }

    // Cap synchronous Stage 1 Resvg rasterization on live turns so icon-heavy pages don't stall getState/VTR
    if (!options?.waitForClip && performance.now() >= bitmapDeadline) {
      clipMisses.push(item);
      continue;
    }

    // Stage 1: Material/Lucide/Tabler bitmap matching
    const bmp = matchIconWithBitmapLibrary(item.svg);
    if (bmp) {
      const hit: AxtIconClassification = {
        label: bmp.label,
        stage: 'bitmap',
        score: bmp.score,
        isDropdownTrigger: bmp.isDropdownTrigger,
        directional: bmp.directional,
        expandedHint: bmp.expandedHint,
        sourceKey: bmp.sourceKey,
      };
      cacheSet(item.hash, hit);
      results.set(item.hash, hit);
      continue;
    }

    recordBitmapMiss(item.hash);
    clipMisses.push(item);
  }

  // Stage 2: CLIP ONNX fallback only for icons that failed Stage 1
  if (clipMisses.length > 0) {
    if (!options?.waitForClip) {
      // Never block live browser extraction/clicks on CPU CLIP inference; classify in background to warm Stage 0 cache
      scheduleBackgroundClip(clipMisses);
      for (const miss of clipMisses) {
        results.set(miss.hash, {
          label: null,
          stage: 'none',
          score: 0,
          isDropdownTrigger: false,
        });
      }
      return results;
    }

    const epochAtStart = cacheEpoch;
    const clipResults = await classifyIconsWithClip(clipMisses, {
      waitForReady: true,
      maxWaitMs: options?.maxClipWaitMs ?? 15000,
    });

    for (const miss of clipMisses) {
      const clipHit = clipResults.get(miss.hash);
      if (clipHit) {
        const hit: AxtIconClassification = {
          label: clipHit.label,
          stage: 'clip',
          score: clipHit.score,
          isDropdownTrigger: false,
          directional: false,
          sourceKey: clipHit.sourceKey,
        };
        if (epochAtStart === cacheEpoch) cacheSet(miss.hash, hit);
        results.set(miss.hash, hit);
      } else {
        const missEntry: AxtIconClassification = {
          label: null,
          stage: 'none',
          score: 0,
          isDropdownTrigger: false,
        };
        if (epochAtStart === cacheEpoch && isClipClassifierReady()) {
          cacheSet(miss.hash, missEntry);
        }
        results.set(miss.hash, missEntry);
      }
    }
  }

  return results;
}
