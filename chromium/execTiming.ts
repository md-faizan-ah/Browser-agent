import { AsyncLocalStorage } from 'node:async_hooks';

export interface ExecTimingAccumulator {
  vtrMs: number;
  settleMs: number;
  vtrDepth: number;
  settleDepth: number;
}

const execTimingAls = new AsyncLocalStorage<ExecTimingAccumulator>();

export async function runWithExecTiming<T>(
  fn: () => Promise<T>
): Promise<{ result: T; vtrMs: number; settleMs: number }> {
  const acc: ExecTimingAccumulator = {
    vtrMs: 0,
    settleMs: 0,
    vtrDepth: 0,
    settleDepth: 0,
  };
  const result = await execTimingAls.run(acc, fn);
  return {
    result,
    vtrMs: Math.round(acc.vtrMs),
    settleMs: Math.round(acc.settleMs),
  };
}

export async function timeExecVtr<T>(fn: () => Promise<T>): Promise<T> {
  const acc = execTimingAls.getStore();
  if (!acc || acc.vtrDepth > 0) return fn();
  acc.vtrDepth++;
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    acc.vtrMs += performance.now() - t0;
    acc.vtrDepth--;
  }
}

export async function timeExecSettle<T>(fn: () => Promise<T>): Promise<T> {
  const acc = execTimingAls.getStore();
  if (!acc || acc.settleDepth > 0) return fn();
  acc.settleDepth++;
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    acc.settleMs += performance.now() - t0;
    acc.settleDepth--;
  }
}
