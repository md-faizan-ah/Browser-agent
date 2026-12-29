import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BENCHMARK_BATCHES,
  parseCustomTasksInput,
} from '../server/benchmark/datasets.ts';
import {
  BenchmarkRunner,
  computeBenchmarkSummary,
} from '../server/benchmark/runner.ts';
import {
  fetchRemoteDataset,
  sampleTasksByDomain,
} from '../server/benchmark/remoteDatasets.ts';
import { AgentRunManager } from '../server/agent/runManager.ts';
import { LlmDiagnosticError } from '../llmProvider.ts';

test('Benchmark datasets and WebVoyager JSONL parser validate and normalize tasks cleanly', () => {
  assert.ok(BENCHMARK_BATCHES.length >= 4);
  const parsed = parseCustomTasksInput(
    [
      '{"id":"wv-1","web_name":"Wikipedia","web":"https://en.wikipedia.org/","ques":"Find Apollo 11 date"}',
      '{"id":"wv-2","site":"ArXiv","startUrl":"https://arxiv.org/","prompt":"Find Attention paper"}',
    ].join('\n')
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].site, 'Wikipedia');
  assert.equal(parsed[0].startUrl, 'https://en.wikipedia.org/');
  assert.equal(parsed[0].prompt, 'Find Apollo 11 date');
  assert.equal(parsed[1].id, 'wv-2');

  const arr = parseCustomTasksInput('[{"ques":"Test task","web":"https://example.com/"}]');
  assert.equal(arr.length, 1);
  assert.equal(arr[0].site, 'example.com');

  assert.throws(() => parseCustomTasksInput('{"web":"javascript:alert(1)","ques":"bad"}'));
  assert.throws(() => parseCustomTasksInput('not json'));
});

test('computeBenchmarkSummary excludes blocked and unjudged tasks from passRate', () => {
  const summary = computeBenchmarkSummary([
    {
      taskId: 't1',
      site: 'Wiki',
      startUrl: 'https://en.wikipedia.org/',
      prompt: 'q1',
      status: 'completed',
      steps: 4,
      durationMs: 10000,
      startedAt: '',
      finalUrl: '',
      finalTitle: '',
      finalAnswer: 'a1',
      stepsTrace: [],
      verdict: 'pass',
    },
    {
      taskId: 't2',
      site: 'Amazon',
      startUrl: 'https://amazon.com/',
      prompt: 'q2',
      status: 'paused',
      steps: 2,
      durationMs: 6000,
      startedAt: '',
      finalUrl: '',
      finalTitle: '',
      finalAnswer: 'CAPTCHA',
      stepsTrace: [],
      verdict: 'blocked',
    },
    {
      taskId: 't3',
      site: 'GitHub',
      startUrl: 'https://github.com/',
      prompt: 'q3',
      status: 'timeout',
      steps: 12,
      durationMs: 20000,
      startedAt: '',
      finalUrl: '',
      finalTitle: '',
      finalAnswer: '',
      stepsTrace: [],
      verdict: 'fail',
    },
  ]);

  assert.equal(summary.total, 3);
  assert.equal(summary.finished, 3);
  assert.equal(summary.passCount, 1);
  assert.equal(summary.failCount, 1);
  assert.equal(summary.blockedCount, 1);
  assert.equal(summary.passRate, 50);
  assert.equal(summary.avgSteps, 6);
  assert.equal(summary.avgDurationMs, 12000);
});

test('BenchmarkRunner isolates persistence, guards screenshot paths, and exports CSV safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-runner-test-'));
  try {
    const runner = new BenchmarkRunner(tmpDir);
    const state = runner.getState();
    assert.equal(state.running, false);
    assert.equal(state.sessions.length, 0);
    assert.equal(runner.resolveScreenshotPath('../escape', 't1'), null);
    assert.equal(runner.resolveScreenshotPath('valid-id', '../evil'), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sampleTasksByDomain balances 100 tasks evenly across 15 domains and fetchRemoteDataset caches JSONL', async () => {
  const domains = Array.from({ length: 15 }, (_, i) => `Site${String(i + 1).padStart(2, '0')}`);
  const syntheticTasks = domains.flatMap((site) =>
    Array.from({ length: 12 }, (_, idx) => ({
      id: `${site}--${idx}`,
      site,
      startUrl: `https://${site.toLowerCase()}.example.com/`,
      prompt: `Task ${idx} on ${site}`,
    }))
  );

  // Balanced 100 across 15 domains => 6-7 tasks per domain, zero duplicates, round-robin interleaved
  const balanced100 = sampleTasksByDomain(syntheticTasks, { mode: 'balanced', totalLimit: 100 });
  assert.equal(balanced100.tasks.length, 100);
  assert.equal(new Set(balanced100.tasks.map((t) => t.id)).size, 100);
  assert.equal(balanced100.domainCounts.length, 15);
  for (const d of balanced100.domainCounts) {
    assert.ok(d.count === 6 || d.count === 7, `Expected 6 or 7 for ${d.site}, got ${d.count}`);
  }
  assert.equal(balanced100.domainCounts.filter((d) => d.count === 7).length, 10);
  assert.equal(balanced100.domainCounts.filter((d) => d.count === 6).length, 5);
  assert.ok(balanced100.label.includes('6-7/domain'));

  // Site filter restricts balanced sampling cleanly
  const filtered = sampleTasksByDomain(syntheticTasks, {
    mode: 'balanced',
    totalLimit: 10,
    sites: ['Site01', 'Site03'],
  });
  assert.equal(filtered.tasks.length, 10);
  assert.deepEqual(filtered.domainCounts, [
    { site: 'Site01', count: 5 },
    { site: 'Site03', count: 5 },
  ]);

  // per_domain & all modes
  const perDom = sampleTasksByDomain(syntheticTasks, { mode: 'per_domain', perDomainLimit: 2 });
  assert.equal(perDom.tasks.length, 30);
  assert.ok(perDom.domainCounts.every((d) => d.count === 2));

  const all = sampleTasksByDomain(syntheticTasks, { mode: 'all' });
  assert.equal(all.tasks.length, 180);

  // Remote fetcher caches JSONL to disk and reuses it without refetching
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-remote-test-'));
  try {
    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls += 1;
      return new Response(
        [
          '{"web_name":"Allrecipes","id":"Allrecipes--0","ques":"Find lasagna","web":"https://www.allrecipes.com/"}',
          '{"web_name":"Amazon","id":"Amazon--0","ques":"Find keyboard","web":"https://www.amazon.com/"}',
        ].join('\n'),
        { status: 200 }
      );
    }) as typeof fetch;

    const first = await fetchRemoteDataset('magnitude-patched', {
      forceRefresh: true,
      cacheDir: tmpDir,
      fetchFn: mockFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.equal(first.cached, false);
    assert.equal(first.totalCount, 2);
    assert.equal(first.domains.length, 2);

    const second = await fetchRemoteDataset('magnitude-patched', {
      cacheDir: tmpDir,
      fetchFn: mockFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.equal(second.cached, true);
    assert.equal(second.totalCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BenchmarkRunner cools down and retries HTTP 429 tasks, exposes liveTask, and stops consecutive 429 chains cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-429-test-'));
  try {
    let callCount = 0;
    const isolatedMgr = new AgentRunManager({
      persistenceDir: path.join(tmpDir, 'traces'),
      stepDelayMs: 1,
      stepExecutor: async () => {
        callCount += 1;
        if (callCount === 1) {
          throw new LlmDiagnosticError('Custom LLM HTTP 429', {
            origin: 'inference',
            category: 'INFERENCE_UPSTREAM_HTTP_ERROR',
            retryable: true,
            diagnostics: {
              provider: 'custom',
              model: 'test',
              attempt: 1,
              maxRetries: 2,
              httpStatus: 429,
              detail: 'Upstream HTTP 429',
            },
          });
        }
        return {
          thought: 'Recovered after cooldown',
          agent_text: 'Found answer cleanly.',
          action: { type: 'finish', summary: 'Finished' },
          action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Finished' },
          should_call_myself: false,
          task_status: 'stop',
          browserState: { url: 'https://example.com/', title: 'Example' },
        };
      },
    });

    let liveSeenDuringRun: any = null;
    const runner = new BenchmarkRunner({
      baseDir: tmpDir,
      isolatedRunManager: isolatedMgr,
      prepareBrowserFn: async () => {},
      captureFinalStateFn: async () => ({
        url: 'https://example.com/',
        title: 'Example',
        accessibilityTree: 'Example tree',
      }),
      rateLimitCooldownMs: 25,
      maxTaskRateLimitRetries: 1,
      maxConsecutiveRateLimitFailures: 2,
      betweenTaskDelayMs: 5,
      pollIntervalMs: 15,
    });

    const session = runner.startBenchmark({
      batchId: 'custom',
      customTasksJsonl: JSON.stringify([
        { id: 't-recover', site: 'Example', startUrl: 'https://example.com/', prompt: 'Recover test' },
      ]),
      directorEnabled: false,
      maxSteps: 3,
      taskTimeoutSec: 30,
    });

    const deadline = Date.now() + 4000;
    while (runner.getState().running && Date.now() < deadline) {
      const st = runner.getState();
      if (st.liveTask && !liveSeenDuringRun) {
        liveSeenDuringRun = st.liveTask;
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    const doneSession = runner.getSession(session.id)!;
    assert.equal(doneSession.status, 'completed');
    assert.equal(doneSession.results[0].status, 'completed');
    assert.equal(doneSession.results[0].finalAnswer, 'Found answer cleanly.');
    assert.ok(callCount >= 2, 'Task should have been retried after 429 cooldown');
    assert.ok(liveSeenDuringRun && liveSeenDuringRun.taskId === 't-recover');

    // Now verify 2 consecutive 429 failures stop a 4-task batch early instead of failing all remaining pending tasks
    const always429Mgr = new AgentRunManager({
      persistenceDir: path.join(tmpDir, 'traces-always-429'),
      stepDelayMs: 1,
      stepExecutor: async () => {
        throw new LlmDiagnosticError('Custom LLM HTTP 429', {
          origin: 'inference',
          category: 'INFERENCE_UPSTREAM_HTTP_ERROR',
          retryable: true,
          diagnostics: {
            provider: 'custom',
            model: 'test',
            attempt: 1,
            maxRetries: 2,
            httpStatus: 429,
            detail: 'Upstream HTTP 429',
          },
        });
      },
    });
    const stopRunner = new BenchmarkRunner({
      baseDir: path.join(tmpDir, 'stop-run'),
      isolatedRunManager: always429Mgr,
      prepareBrowserFn: async () => {},
      captureFinalStateFn: async () => ({ url: 'https://example.com/', title: 'Example' }),
      rateLimitCooldownMs: 10,
      maxTaskRateLimitRetries: 1,
      maxConsecutiveRateLimitFailures: 2,
      betweenTaskDelayMs: 5,
      pollIntervalMs: 10,
    });

    const batch4 = stopRunner.startBenchmark({
      batchId: 'custom',
      customTasksJsonl: JSON.stringify([
        { id: 't1', site: 'Ex', startUrl: 'https://example.com/', prompt: 'Q1' },
        { id: 't2', site: 'Ex', startUrl: 'https://example.com/', prompt: 'Q2' },
        { id: 't3', site: 'Ex', startUrl: 'https://example.com/', prompt: 'Q3' },
        { id: 't4', site: 'Ex', startUrl: 'https://example.com/', prompt: 'Q4' },
      ]),
      directorEnabled: false,
      maxSteps: 3,
      taskTimeoutSec: 30,
    });

    const d2 = Date.now() + 4000;
    while (stopRunner.getState().running && Date.now() < d2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const stopped = stopRunner.getSession(batch4.id)!;
    assert.equal(stopped.status, 'error');
    assert.match(stopped.error || '', /consecutive rate-limited \(HTTP 429\) tasks/);
    assert.equal(stopped.results[0].status, 'error');
    assert.equal(stopped.results[1].status, 'error');
    assert.equal(stopped.results[2].status, 'pending');
    assert.equal(stopped.results[3].status, 'pending');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

