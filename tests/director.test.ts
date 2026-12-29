import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  areAllTodosDoneWithEvidence,
  buildDirectorSystemInstruction,
  buildDirectorUserPrompt,
  createInitialDirectorState,
  DirectorAgent,
  normalizeDirectorDecision,
  shouldInterruptMissionForDirector,
} from '../server/agent/director.ts';
import { AGENT_MEMORY_LIMITS } from '../server/agent/memory.ts';
import { AgentRunManager } from '../server/agent/runManager.ts';
import { buildAgentTurnContext, buildSystemInstruction } from '../server/agent/promptBuilder.ts';
import {
  canonicalizeVisitedContentUrl,
  updateTaskProgressAndCaptureFailedRoutes,
} from '../server/agent/decisionGuardrails.ts';
import { getUrlBounceLevel } from '../server/agent/gearShifter.ts';
import { performGoBackWithCheckpointSkip } from '../chromium/navigation.ts';
import { buildActionReceipt, formatPromptUrl, validateNavigationUrlProvenance } from '../actionVerification.ts';
import { LlmDiagnosticError } from '../llmProvider.ts';

async function waitForRunIdle(mgr: AgentRunManager, runId: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = mgr.getRunSnapshot(runId);
    if (!snap.isProcessing && snap.status !== 'running') return snap;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Run ${runId} did not settle within ${timeoutMs}ms`);
}

test('Director replies directly with 0 browser steps when decision=reply', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-reply-'));
  try {
    let browserSteps = 0;
    const director = new DirectorAgent({
      generateFn: async () => ({
        parsed: {
          thought: 'Simple greeting; no browser needed.',
          decision: 'reply',
          message: 'Hey! Tell me what you want to check in the browser.',
          todo: [],
        },
      }),
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://example.com', title: 'Example' }),
      stepExecutor: async () => {
        browserSteps += 1;
        throw new Error('Browser agent should NOT be called for reply');
      },
    });

    await mgr.startOrSendMessage({ runId: 'r1', prompt: 'hi there' });
    const snap = await waitForRunIdle(mgr, 'r1');

    assert.equal(browserSteps, 0);
    assert.equal(snap.status, 'completed');
    assert.equal(snap.taskStatus, 'stop');
    assert.equal(snap.directorEnabled, true);
    assert.equal(snap.isDirecting, false);
    const lastMsg = snap.messages[snap.messages.length - 1];
    assert.equal(lastMsg.directorRole, 'director');
    assert.equal(lastMsg.text, 'Hey! Tell me what you want to check in the browser.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Director runs multi-mission flow, handles budget_exhausted, reads compact trace, and finishes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-multi-'));
  try {
    const directorPrompts: string[] = [];
    const seenMissionBanners: any[] = [];
    let dirCall = 0;
    let stepCall = 0;

    const director = new DirectorAgent({
      generateFn: async ({ prompt }) => {
        dirCall += 1;
        directorPrompts.push(prompt);
        if (dirCall === 1) {
          return {
            parsed: {
              thought: 'Search Amazon for item price first.',
              decision: 'run_browser',
              todo: [
                { id: 't1', title: 'Find product price', status: 'in_progress' },
                { id: 't2', title: 'Check return policy', status: 'pending' },
              ],
              mission: {
                goal: 'Open product page and save price',
                max_steps: 4,
                mode: 'continue',
                hints: 'Use search bar',
              },
            },
          };
        }
        if (dirCall === 2) {
          return {
            parsed: {
              thought: 'Price captured. Now check return policy with tight 2-step budget.',
              decision: 'run_browser',
              todo: [
                { id: 't1', title: 'Find product price', status: 'done', evidence: '$49.99 on product page' },
                { id: 't2', title: 'Check return policy', status: 'in_progress' },
              ],
              mission: {
                goal: 'Find return policy using read_page',
                max_steps: 2,
                mode: 'fresh_mission',
                hints: 'Call read_page({ part: 1 }) first',
              },
            },
          };
        }
        return {
          parsed: {
            thought: 'Both price and return policy are saved in agent_memory; finish now.',
            decision: 'finish',
            message: 'The item is $49.99 with 30-day free returns.',
            todo: [
              { id: 't1', title: 'Find product price', status: 'done', evidence: '$49.99 on product page' },
              { id: 't2', title: 'Check return policy', status: 'done', evidence: '30-day free returns' },
            ],
          },
        };
      },
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://shop.example', title: 'Shop' }),
      stepExecutor: async (input) => {
        stepCall += 1;
        seenMissionBanners.push({
          stepCall,
          director_mission: input.director_mission,
          historyLen: (input.history || []).length,
          agent_memory: input.agent_memory,
        });
        if (stepCall === 1) {
          return {
            thought: 'Found price',
            agent_text: 'Price is $49.99',
            action: { type: 'finish', summary: 'Mission 1 complete' },
            should_call_myself: false,
            task_status: 'stop',
            agent_memory: {
              entries: [{ id: 1, text: 'Price: $49.99' }],
              next_id: 2,
              failed_routes: [{ route: 'bad.example', reason: 'blocked 403' }],
            },
            browserState: { url: 'https://shop.example/p/1', title: 'Widget' },
          };
        }
        // Mission 2 steps 1 & 2 keep processing -> hit budget_exhausted at 2/2
        return {
          thought: 'Scanning returns',
          agent_text: stepCall === 3 ? 'Found 30-day free returns' : '',
          action: { type: 'read_page', part: 1, summary: 'Read page part 1' },
          action_receipt: { tag: 'EXECUTED', summary: 'Found: 30-day free returns' },
          should_call_myself: true,
          task_status: 'processing',
          agent_memory: {
            entries: [
              { id: 1, text: 'Price: $49.99' },
              { id: 2, text: 'Returns: 30-day free returns' },
            ],
            next_id: 3,
            failed_routes: [{ route: 'bad.example', reason: 'blocked 403' }],
          },
          browserState: { url: 'https://shop.example/p/1', title: 'Widget' },
        };
      },
    });

    await mgr.startOrSendMessage({ runId: 'multi', prompt: 'Check price and return policy' });
    const snap = await waitForRunIdle(mgr, 'multi');

    assert.equal(dirCall, 3);
    assert.equal(stepCall, 3);
    assert.equal(snap.status, 'completed');
    assert.equal(snap.directorState?.missionHistory.length, 2);
    assert.equal(snap.directorState?.missionHistory[0].stopReason, 'mission_done');
    assert.equal(snap.directorState?.missionHistory[1].stopReason, 'budget_exhausted');
    assert.equal(snap.directorState?.todo.every((t) => t.status === 'done'), true);

    // fresh_mission cleared operator transient history while preserving agent_memory & failed_routes
    const mission2Step1 = seenMissionBanners[1];
    assert.equal(mission2Step1.historyLen, 0);
    assert.equal(mission2Step1.agent_memory.failed_routes[0].route, 'bad.example');
    assert.equal(mission2Step1.director_mission.max_steps, 2);

    // Director check-in prompt received compact step trace & stop reason, never raw VTR
    assert.match(directorPrompts[2], /Stop Reason: budget_exhausted \(2\/2 steps used\)/);
    assert.match(directorPrompts[2], /Step 2: read_page/);
    assert.doesNotMatch(directorPrompts[2], /\[VIEWPORT TEXT RENDER/);

    const finalMsg = snap.messages[snap.messages.length - 1];
    assert.equal(finalMsg.directorRole, 'director');
    assert.equal(finalMsg.text, 'The item is $49.99 with 30-day free returns.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Director interrupts Browser Agent early on stall triggers and handles needs_user pause', async () => {
  const stallCheck = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'scroll', summary: 'scroll down' },
      task_status: 'processing',
      should_call_myself: true,
      task: { consecutive_scrolls: 4, stagnant_count: 0 },
    },
    stepsUsedInMission: 4,
    maxStepsForMission: 10,
    consecutiveFailures: 0,
  });
  assert.equal(stallCheck.interrupt, true);
  assert.equal(stallCheck.reason, 'stalled');

  const repeatCheck = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'click', target: 'el-9' },
      task_status: 'processing',
      should_call_myself: true,
      task: { repeat_breaker_tripped: true },
    },
    stepsUsedInMission: 2,
    maxStepsForMission: 8,
    consecutiveFailures: 0,
  });
  assert.equal(repeatCheck.interrupt, true);
  assert.equal(repeatCheck.reason, 'stalled');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-pause-'));
  try {
    let dirCalls = 0;
    const director = new DirectorAgent({
      generateFn: async () => {
        dirCalls += 1;
        if (dirCalls === 1) {
          return {
            parsed: {
              thought: 'Go to login page.',
              decision: 'run_browser',
              todo: [{ id: 't1', title: 'Sign in', status: 'in_progress' }],
              mission: { goal: 'Open account page', max_steps: 5, mode: 'continue' },
            },
          };
        }
        return {
          parsed: {
            thought: 'Browser needs user login.',
            decision: 'ask_user',
            message: 'Please sign in inside the browser and click Resume.',
            todo: [{ id: 't1', title: 'Sign in', status: 'blocked', evidence: 'Login wall hit' }],
          },
        };
      },
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://app.example/login', title: 'Login' }),
      stepExecutor: async () => ({
        agent_text: 'Sign-in screen detected',
        action: { type: 'wait', summary: 'Wait for login' },
        should_call_myself: false,
        task_status: 'pause',
      }),
    });

    await mgr.startOrSendMessage({ runId: 'pause-test', prompt: 'Check my orders' });
    const snap = await waitForRunIdle(mgr, 'pause-test');
    assert.equal(snap.status, 'paused');
    assert.equal(snap.taskStatus, 'pause');
    assert.equal(snap.directorState?.lastStopReason, 'needs_user');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Director/Solo switch toggle bypasses Director in Solo mode and persists across reload', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-toggle-'));
  try {
    let dirCalls = 0;
    let stepCalls = 0;
    const director = new DirectorAgent({
      generateFn: async () => {
        dirCalls += 1;
        return {
          parsed: {
            thought: 'Should not run in Solo mode',
            decision: 'reply',
            message: 'director',
            todo: [],
          },
        };
      },
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      stepExecutor: async () => {
        stepCalls += 1;
        return {
          thought: 'Direct solo turn',
          agent_text: 'Solo done!',
          action: { type: 'finish', summary: 'Done' },
          should_call_myself: false,
          task_status: 'stop',
        };
      },
    });

    const toggled = mgr.setDirectorMode('solo-run', false);
    assert.equal(toggled.directorEnabled, false);

    await mgr.startOrSendMessage({ runId: 'solo-run', prompt: 'Do it solo' });
    const snap = await waitForRunIdle(mgr, 'solo-run');
    assert.equal(dirCalls, 0);
    assert.equal(stepCalls, 1);
    assert.equal(snap.status, 'completed');
    assert.equal(snap.directorEnabled, false);

    const reloaded = new AgentRunManager({ persistenceDir: tmpDir });
    assert.equal(reloaded.getRunSnapshot('solo-run').directorEnabled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Director anti-over-verify completion gate and normalization safety bounds', () => {
  const state = createInitialDirectorState();
  state.todo = [
    { id: 't1', title: 'Find price', status: 'done', evidence: '$39.99' },
    { id: 't2', title: 'Find rating', status: 'done', evidence: '4.7/5' },
  ];
  assert.equal(areAllTodosDoneWithEvidence(state.todo), true);

  const prompt = buildDirectorUserPrompt({
    userPrompt: 'Check price and rating',
    recentMessages: [],
    state,
    agentMemory: null,
    browserSnapshot: { url: 'https://shop.example', title: 'Product' },
    isFollowUpCheckIn: true,
  });
  assert.match(prompt, /COMPLETION GATE — ALL TODO ITEMS DONE WITH EVIDENCE/);

  const normalized = normalizeDirectorDecision(
    {
      thought: 'Run mission',
      decision: 'run_browser',
      todo: [{ id: 't1', title: 'A', status: 'in_progress' }],
      mission: { goal: 'Search', max_steps: 99, mode: 'fresh_mission' },
    },
    state,
    'fallback'
  );
  assert.equal(normalized.mission?.max_steps, 20);
  assert.equal(normalized.mission?.mode, 'fresh_mission');
});

test('Director never silently falls back to blind run_browser loops on malformed/Browser-Agent JSON, and interrupts repeated read_page', async () => {
  const state = createInitialDirectorState();
  const bad = normalizeDirectorDecision(
    {
      action: { type: 'navigate', url: 'https://www.amazon.com', summary: 'oops wrong schema' },
      agent_memory: {},
      should_call_myself: true,
      task_status: 'processing',
    },
    state,
    'are you done yet'
  );
  assert.equal(bad.decision, 'ask_user');
  assert.equal(bad.mission, null);

  let attempts = 0;
  const dir = new DirectorAgent({
    generateFn: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { parsed: { action: { type: 'click' }, should_call_myself: true } };
      }
      return {
        parsed: {
          thought: 'Recovered after retry.',
          decision: 'reply',
          message: 'All set.',
          todo: [],
        },
      };
    },
  });
  const recovered = await dir.decide({
    userPrompt: 'test',
    recentMessages: [],
    state,
    agentMemory: null,
    browserSnapshot: { url: 'https://example.com', title: 'Ex' },
    isFollowUpCheckIn: false,
  });
  assert.equal(attempts, 2);
  assert.equal(recovered.decision.decision, 'reply');

  const repeatRead = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'read_page', part: 1 },
      task_status: 'processing',
      should_call_myself: true,
      task: { consecutive_same_action_count: 2, stagnant_count: 0 },
    },
    stepsUsedInMission: 2,
    maxStepsForMission: 6,
    consecutiveFailures: 0,
  });
  assert.equal(repeatRead.interrupt, true);
  assert.equal(repeatRead.reason, 'stalled');

  // Retries up to 2 times for missing decision, missing mission.goal, and missing message with exact feedback
  const seenPrompts: string[] = [];
  let multiAttempts = 0;
  const multiDir = new DirectorAgent({
    generateFn: async ({ prompt }) => {
      multiAttempts += 1;
      seenPrompts.push(prompt);
      if (multiAttempts === 1) {
        return { parsed: { thought: 'Forgot decision', todo: [] } };
      }
      if (multiAttempts === 2) {
        return { parsed: { thought: 'Forgot mission goal', decision: 'run_browser', todo: [] } };
      }
      return {
        parsed: {
          thought: 'Fixed on 3rd attempt',
          decision: 'run_browser',
          todo: [{ id: '1', title: 'Inspect item', status: 'in_progress' }],
          mission: { goal: 'Open item and read details', max_steps: 6, mode: 'continue' },
        },
      };
    },
  });
  const fixedRes = await multiDir.decide({
    userPrompt: 'Check item',
    recentMessages: [],
    state,
    agentMemory: null,
    browserSnapshot: { url: 'https://example.com', title: 'Ex' },
    isFollowUpCheckIn: true,
  });
  assert.equal(multiAttempts, 3);
  assert.equal(fixedRes.decision.decision, 'run_browser');
  assert.equal(fixedRes.decision.mission?.goal, 'Open item and read details');
  assert.match(seenPrompts[1], /missing required "decision"/i);
  assert.match(seenPrompts[1], /Keys returned previously: \[thought,todo\]/);
  assert.match(seenPrompts[2], /missing required "mission\.goal"/i);

  // Exhausting all 3 attempts surfaces exact diagnostic reason + returned keys
  const alwaysBadDir = new DirectorAgent({
    generateFn: async () => ({ parsed: { thought: 'Still broken', todo: [] } }),
  });
  const badRes = await alwaysBadDir.decide({
    userPrompt: 'Check item',
    recentMessages: [],
    state,
    agentMemory: null,
    browserSnapshot: { url: 'https://example.com', title: 'Ex' },
    isFollowUpCheckIn: true,
  });
  assert.equal(badRes.decision.decision, 'ask_user');
  assert.match(badRes.decision.message || '', /returned keys: thought, todo/);
  assert.match(badRes.decision.message || '', /after 3 attempts/);
});

test('Director tracks exact total browser steps across missions and preserves them on follow-up questions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-stats-'));
  try {
    const prompts: string[] = [];
    let dirCall = 0;
    const director = new DirectorAgent({
      generateFn: async ({ prompt }) => {
        dirCall += 1;
        prompts.push(prompt);
        if (dirCall === 1) {
          return {
            parsed: {
              thought: 'Search first.',
              decision: 'run_browser',
              todo: [{ id: '1', title: 'Check item', status: 'in_progress' }],
              mission: { goal: 'Check item', max_steps: 4, mode: 'continue' },
            },
          };
        }
        if (dirCall === 2) {
          return {
            parsed: {
              thought: 'Done in 2 steps.',
              decision: 'finish',
              message: 'Found it!',
              todo: [{ id: '1', title: 'Check item', status: 'done', evidence: '$20' }],
            },
          };
        }
        return {
          parsed: {
            thought: 'Answer with exact stats.',
            decision: 'reply',
            message: 'It took 2 browser steps across 1 mission.',
            todo: [],
          },
        };
      },
    });

    let stepNum = 0;
    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://shop.example', title: 'Shop' }),
      stepExecutor: async () => {
        stepNum += 1;
        if (stepNum === 1) {
          return {
            action: { type: 'click', target: 'el-1', summary: 'Open item' },
            should_call_myself: true,
            task_status: 'processing',
          };
        }
        return {
          agent_text: '$20',
          action: { type: 'finish', summary: 'Done' },
          should_call_myself: false,
          task_status: 'stop',
        };
      },
    });

    await mgr.startOrSendMessage({ runId: 'stats', prompt: 'Check item price' });
    const first = await waitForRunIdle(mgr, 'stats');
    const firstDirMsg = first.messages[first.messages.length - 1];
    assert.equal(firstDirMsg.directorMeta?.totalSteps, 2);
    assert.equal(firstDirMsg.directorMeta?.missionsUsed, 1);

    await mgr.startOrSendMessage({ runId: 'stats', prompt: 'how many steps did that take?' });
    const second = await waitForRunIdle(mgr, 'stats');
    assert.equal(second.directorState?.stats?.lastTaskBrowserSteps, 2);
    assert.equal(second.directorState?.stats?.sessionTotalBrowserSteps, 2);
    assert.match(prompts[2], /Previous browser task: 2 browser step\(s\) across 1 mission\(s\)/);
    assert.match(prompts[2], /Session total: 2 browser step\(s\) across 1 mission\(s\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Director grants grace extension when actively progressing past max_steps, and stops cleanly on hard cap or no progress', () => {
  const progressing = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'click', target: 'el-16' },
      action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Checked I am human' },
      task_status: 'processing',
      should_call_myself: true,
      task: { stagnant_count: 0, consecutive_scrolls: 0 },
    },
    stepsUsedInMission: 6,
    maxStepsForMission: 6,
    consecutiveFailures: 0,
  });
  assert.equal(progressing.interrupt, false);

  const hardCapHit = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'click', target: 'el-16' },
      action_receipt: { tag: 'NAVIGATED', summary: 'Loaded page' },
      task_status: 'processing',
      should_call_myself: true,
      task: { stagnant_count: 0, consecutive_scrolls: 0 },
    },
    stepsUsedInMission: 12,
    maxStepsForMission: 6,
    consecutiveFailures: 0,
  });
  assert.equal(hardCapHit.interrupt, true);
  assert.equal(hardCapHit.reason, 'budget_exhausted');

  const noProgress = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'scroll', direction: 'down' },
      action_receipt: { tag: 'NO_EFFECT', summary: 'No movement' },
      task_status: 'processing',
      should_call_myself: true,
      task: { stagnant_count: 0, consecutive_scrolls: 0 },
    },
    stepsUsedInMission: 6,
    maxStepsForMission: 6,
    consecutiveFailures: 0,
  });
  assert.equal(noProgress.interrupt, true);
  assert.equal(noProgress.reason, 'budget_exhausted');
});

test('Director inference error pauses cleanly with specific diagnostic detail instead of error lock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-inf-err-'));
  try {
    const director = new DirectorAgent({
      generateFn: async () => {
        throw new LlmDiagnosticError('Custom LLM HTTP 429', {
          origin: 'inference',
          category: 'INFERENCE_UPSTREAM_HTTP_ERROR',
          retryable: true,
          diagnostics: {
            provider: 'custom',
            model: 'test-model',
            attempt: 1,
            maxRetries: 2,
            httpStatus: 429,
            detail: 'Upstream HTTP 429',
          },
        });
      },
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://www.amazon.com/', title: 'Amazon' }),
      stepExecutor: async () => {
        throw new Error('should not execute browser step');
      },
    });

    await mgr.startOrSendMessage({ runId: 'inf-err', prompt: 'Search Amazon' });
    const snap = await waitForRunIdle(mgr, 'inf-err');
    assert.equal(snap.status, 'paused');
    assert.equal(snap.taskStatus, 'pause');
    const lastMsg = snap.messages[snap.messages.length - 1];
    assert.match(lastMsg.text, /HTTP 429/);
    assert.match(lastMsg.text, /Solo mode/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Prompt builder injects 2-click checkpoint banner on human-check pages', async () => {
  const ctx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://www.amazon.com/checkpoint/continue?token=abc',
      title: 'Amazon.com',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Amazon.com', url: 'https://www.amazon.com/checkpoint/continue?token=abc' }],
      accessibilityTree: '- [el-16] checkbox "I am human"\n- [el-17] button "Continue shopping"',
      elementCount: 2,
    },
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: 'Open product page',
    active_task: null,
    agent_memory: null,
  });
  assert.match(ctx.currentTurnPrompt, /\[CHECKPOINT \/ HUMAN CHECK PAGE\]/);
  assert.match(ctx.currentTurnPrompt, /Continue shopping/);
});

test('Remembers read_page parts/total, treats unread parts as progress and duplicate parts as stagnant, and surfaces progress in Operator + Director prompts', async () => {
  const url = 'https://example.com/item/1';
  const task: any = {
    title: 'Check item',
    summary: 'Extract specs',
    approach: '',
    status: 'processing',
    last_path_key: 'https://example.com/item/1',
    read_page_parts: [1],
    read_page_total: 3,
    recent_action_keys: ['read_page:part=1'],
  };

  // 1. Reading unread part 2 counts as progress and stores [1, 2]
  const unreadDecision: any = {
    action: { type: 'read_page', part: 2, summary: 'Read part 2' },
    task: { ...task },
    task_status: 'processing',
    agent_memory: { entries: [], next_id: 1, failed_routes: [] },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision: unreadDecision,
    active_task: task,
    actionTypeFinal: 'read_page',
    execOutcome: {
      executionResult: { success: true, changed: true, part: 2, totalParts: 3, isFinalPart: false },
      updatedBrowserState: { url, title: 'Item', activeTabId: 'tab-1', accessibilityTree: 'section B' },
      failed: false,
    },
    currentLiveState: { accessibilityTree: 'section A' },
    currentUrl: url,
    currentTitle: 'Item',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.com/item/1',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 2,
    prevStagnantCount: 1,
    prevConsecutiveScrolls: 2,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(unreadDecision.task.stagnant_count, 0, 'Reading an unread part must reset stagnant_count');
  assert.equal(unreadDecision.task.consecutive_scrolls, 0);
  assert.deepEqual(unreadDecision.task.read_page_parts, [1, 2]);
  assert.equal(unreadDecision.task.read_page_total, 3);

  // 2. Re-reading part 1 on same URL counts as non-progress
  const dupDecision: any = {
    action: { type: 'read_page', part: 1, summary: 'Re-read part 1' },
    task: { ...unreadDecision.task },
    task_status: 'processing',
    agent_memory: { entries: [], next_id: 1, failed_routes: [] },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision: dupDecision,
    active_task: unreadDecision.task,
    actionTypeFinal: 'read_page',
    execOutcome: {
      executionResult: { success: true, changed: true, part: 1, totalParts: 3, isFinalPart: false },
      updatedBrowserState: { url, title: 'Item', activeTabId: 'tab-1', accessibilityTree: 'section B' },
      failed: false,
    },
    currentLiveState: { accessibilityTree: 'section B' },
    currentUrl: url,
    currentTitle: 'Item',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.com/item/1',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 3,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(dupDecision.task.stagnant_count, 1, 'Re-reading an already-read part must increment stagnant_count');

  // 3. read_page receipt preserves chunk text
  const receipt = buildActionReceipt(
    { type: 'read_page', part: 2 },
    { url, accessibilityTree: 'top' },
    {
      executionResult: {
        success: true,
        changed: true,
        part: 2,
        totalParts: 3,
        isFinalPart: false,
        message: 'READ_PAGE PART 2/3 — Specs table\nWeight | 500g\n[PART 2/3 COMPLETE — Call read_page({ part: 3 })]',
      },
      updatedBrowserState: { url, accessibilityTree: 'specs section' },
      failed: false,
    }
  );
  assert.match(receipt.summary, /PART 2\/3/);
  assert.match(receipt.summary, /Weight \| 500g/);

  // 4. Both Operator prompt and Director prompt show already-read parts
  const ctx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url,
      title: 'Item',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Item', url }],
      accessibilityTree: 'specs',
      elementCount: 1,
    },
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: 'Check specs',
    active_task: unreadDecision.task,
    agent_memory: null,
  });
  assert.match(ctx.currentTurnPrompt, /\[ALREADY READ ON THIS PAGE — DO NOT RE-READ\]/);
  assert.match(ctx.currentTurnPrompt, /1, 2 of 3/);
  assert.match(ctx.currentTurnPrompt, /read_page\(\{ part: 3 \}\)/);

  const dirPrompt = buildDirectorUserPrompt({
    userPrompt: 'Check specs',
    recentMessages: [],
    state: createInitialDirectorState(),
    agentMemory: null,
    browserSnapshot: { url, title: 'Item' },
    checkedOnPage: {
      readPageParts: unreadDecision.task.read_page_parts,
      readPageTotal: unreadDecision.task.read_page_total,
    },
    isFollowUpCheckIn: true,
  });
  assert.match(dirPrompt, /\[ALREADY CHECKED ON THIS PAGE — DO NOT RE-READ\]/);
  assert.match(dirPrompt, /1, 2 of 3/);

  const unexecutedSearchPrompt = buildDirectorUserPrompt({
    userPrompt: 'Search again',
    recentMessages: [],
    state: createInitialDirectorState(),
    agentMemory: null,
    browserSnapshot: { url: 'https://example.com/search?q=a', title: 'Results' },
    lastMissionReport: {
      goal: 'Run a broader search query',
      mode: 'continue',
      stopReason: 'mission_done',
      stepsUsed: 4,
      maxSteps: 10,
      operatorReport: 'Checked results again.',
      stepTrace: [
        { step: 1, action: 'switch_tab', receiptTag: 'NAVIGATED' },
        { step: 2, action: 'read_page', receiptTag: 'CONFIRMED_UPDATE' },
        { step: 3, action: 'finish' },
      ],
      endUrl: 'https://example.com/search?q=a',
      endTitle: 'Results',
    },
    isFollowUpCheckIn: true,
  });
  assert.match(unexecutedSearchPrompt, /Execution Check: Actions executed were \[switch_tab, read_page, finish\]/);
  assert.match(unexecutedSearchPrompt, /NO type, navigate, or click ran/);
});

test('performGoBackWithCheckpointSkip skips /checkpoint/ entries back to real prior search results', async () => {
  const historyUrls = [
    'https://www.amazon.com/s?k=wireless+mechanical+keyboard',
    'https://www.amazon.com/checkpoint/continue?token=abc',
    'https://www.amazon.com/dp/B0FM2VGTZB',
  ];
  let idx = 2;
  const fakePage = {
    url: () => historyUrls[idx],
    goBack: async () => {
      if (idx <= 0) return null;
      idx -= 1;
      return { status: 200 };
    },
  };

  await performGoBackWithCheckpointSkip(fakePage);
  assert.equal(fakePage.url(), 'https://www.amazon.com/s?k=wireless+mechanical+keyboard');
});

test('Tracks visited_urls (canonical ASIN) and last_search_url, catches duplicate opens and checkpoint bounce loops', async () => {
  const searchUrl = 'https://www.amazon.com/s?k=hot+swappable+wireless+keyboard&rh=p_72%3A1248879011&qid=17777&sr=1-1';
  const prodSlugUrl = 'https://www.amazon.com/DIERYA-DK81E-Wired-Mechanical-Keyboard/dp/B0FM2VGTZB/ref=sr_1_3?dib=xyz';
  const prodAltUrl = 'https://www.amazon.com/dp/B0FM2VGTZB?th=1';

  assert.equal(
    canonicalizeVisitedContentUrl(prodSlugUrl)?.key,
    canonicalizeVisitedContentUrl(prodAltUrl)?.key
  );
  assert.equal(canonicalizeVisitedContentUrl(searchUrl), null);

  // Step 1: Search -> Product 1
  const step1Decision: any = {
    action: { type: 'click', target: 'el-10', summary: 'Open keyboard #1' },
    task: { title: 'Test', summary: 'Test', approach: '', status: 'processing' },
    task_status: 'processing',
    agent_memory: { entries: [], next_id: 1, failed_routes: [] },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision: step1Decision,
    active_task: step1Decision.task,
    actionTypeFinal: 'click',
    execOutcome: {
      executionResult: { success: true },
      updatedBrowserState: { url: prodSlugUrl, title: 'DIERYA DK81E Wired Keyboard', activeTabId: 'tab-1', accessibilityTree: 'prod1' },
      failed: false,
    },
    currentLiveState: { accessibilityTree: 'search results' },
    currentUrl: searchUrl,
    currentTitle: 'Amazon Search',
    activeTabId: 'tab-1',
    currentPathKey: 'https://www.amazon.com/s',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 0,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });

  assert.equal(step1Decision.task.visited_urls.length, 1);
  assert.equal(step1Decision.task.visited_urls[0].key, 'amazon.com/dp/B0FM2VGTZB');
  assert.equal(step1Decision.task.last_search_url, searchUrl);
  assert.equal(step1Decision.task.reopened_visited_url, false);

  // URL provenance allows navigating back to cleaned formatPromptUrl(last_search_url)
  const cleanedSearchUrl = formatPromptUrl(searchUrl, 260);
  const provCheck = validateNavigationUrlProvenance(cleanedSearchUrl, {
    observedUrls: [searchUrl],
  });
  assert.equal(provCheck.allowed, true);

  // Step 2: Re-opening same ASIN (different slug/ref) from search triggers reopened_visited_url + stagnant_count > 0
  const reopenDecision: any = {
    action: { type: 'click', target: 'el-12', summary: 'Open DIERYA again' },
    task: { ...step1Decision.task },
    task_status: 'processing',
    agent_memory: { entries: [], next_id: 1, failed_routes: [] },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision: reopenDecision,
    active_task: step1Decision.task,
    actionTypeFinal: 'click',
    execOutcome: {
      executionResult: { success: true },
      updatedBrowserState: { url: prodAltUrl, title: 'DIERYA DK81E', activeTabId: 'tab-1', accessibilityTree: 'prod1' },
      failed: false,
    },
    currentLiveState: { accessibilityTree: 'search results' },
    currentUrl: searchUrl,
    currentTitle: 'Amazon Search',
    activeTabId: 'tab-1',
    currentPathKey: 'https://www.amazon.com/s',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 0,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });

  assert.equal(reopenDecision.task.reopened_visited_url, true);
  assert.ok(reopenDecision.task.stagnant_count >= 1);

  // Banners render in both Operator and Director prompts
  const opCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: prodAltUrl,
      title: 'DIERYA DK81E',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'DIERYA DK81E', url: prodAltUrl }],
      accessibilityTree: 'spec',
      elementCount: 1,
    },
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: 'Find 3 keyboards',
    active_task: reopenDecision.task,
    agent_memory: null,
  });
  assert.match(opCtx.currentTurnPrompt, /\[ALREADY OPENED \/ CHECKED PAGES — DO NOT RE-OPEN\]/);
  assert.match(opCtx.currentTurnPrompt, /\[DUPLICATE PAGE OPENED — LEAVE THIS ITEM\]/);
  assert.match(opCtx.currentTurnPrompt, /\[RECENT SEARCH RESULTS URL/);

  const dirPrompt = buildDirectorUserPrompt({
    userPrompt: 'Find 3 keyboards',
    recentMessages: [],
    state: createInitialDirectorState(),
    agentMemory: null,
    browserSnapshot: { url: prodAltUrl, title: 'DIERYA DK81E' },
    visitedUrls: reopenDecision.task.visited_urls,
    lastSearchUrl: reopenDecision.task.last_search_url,
    isFollowUpCheckIn: true,
  });
  assert.match(dirPrompt, /\[ALREADY VISITED PAGES \/ PRODUCTS IN THIS TASK — DO NOT RE-OPEN\]/);
  assert.match(dirPrompt, /Recent Search Results URL/);

  // Rotating checkpoint tokens are caught as cross-URL ping-pong loop
  const bounceLevel = getUrlBounceLevel([
    'https://www.amazon.com/dp/B0FM2VGTZB?dib=1',
    'https://www.amazon.com/checkpoint/continue?token=t1',
    'https://www.amazon.com/dp/B0FM2VGTZB?dib=2',
    'https://www.amazon.com/checkpoint/continue?token=t2',
  ]);
  assert.equal(bounceLevel, 'pingpong');

  const cpStall = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'click', target: 'el-16' },
      action_receipt: { tag: 'NAVIGATED', summary: 'Loaded checkpoint' },
      task_status: 'processing',
      should_call_myself: true,
      task: { checkpoint_hits_in_mission: 3, stagnant_count: 0 },
      browserState: { url: 'https://www.amazon.com/checkpoint/continue?token=t3' },
    },
    stepsUsedInMission: 4,
    maxStepsForMission: 10,
    consecutiveFailures: 0,
  });
  assert.equal(cpStall.interrupt, true);
  assert.equal(cpStall.reason, 'stalled');

  // Re-opening visited URL does NOT earn a grace extension past max_steps
  const noGraceOnDuplicate = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'click', target: 'el-12' },
      action_receipt: { tag: 'NAVIGATED', summary: 'Loaded product' },
      task_status: 'processing',
      should_call_myself: true,
      task: { reopened_visited_url: true, stagnant_count: 0, consecutive_scrolls: 0 },
      browserState: { url: prodAltUrl },
    },
    stepsUsedInMission: 10,
    maxStepsForMission: 10,
    consecutiveFailures: 0,
  });
  assert.equal(noGraceOnDuplicate.interrupt, true);
  assert.equal(noGraceOnDuplicate.reason, 'budget_exhausted');
});

test('Director mission report does not retain stale checkpoint thought when mission ends on later FAILED step', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-stale-report-'));
  try {
    let dirCall = 0;
    let stepCall = 0;
    const seenPrompts: string[] = [];

    const director = new DirectorAgent({
      generateFn: async ({ prompt }) => {
        dirCall += 1;
        seenPrompts.push(prompt);
        if (dirCall === 1) {
          return {
            parsed: {
              thought: 'Open item',
              decision: 'run_browser',
              todo: [{ id: '1', title: 'Check product', status: 'in_progress' }],
              mission: { goal: 'Open product and extract info', max_steps: 2, mode: 'continue' },
            },
          };
        }
        return {
          parsed: {
            thought: 'Saw failure cleanly',
            decision: 'ask_user',
            message: 'Paused because navigation failed.',
            todo: [{ id: '1', title: 'Check product', status: 'blocked', evidence: 'Nav blocked' }],
          },
        };
      },
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://www.amazon.com/', title: 'Amazon' }),
      stepExecutor: async () => {
        stepCall += 1;
        if (stepCall === 1) {
          return {
            thought: 'Old mid-mission thought about checkbox',
            agent_text: '',
            action: { type: 'click', target: 'el-1', summary: 'Check human box' },
            action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Checked box' },
            should_call_myself: true,
            task_status: 'processing',
            browserState: { url: 'https://www.amazon.com/checkpoint/continue', title: 'Human check' },
          };
        }
        return {
          thought: 'Tried unverified URL fallback',
          agent_text: '',
          action: { type: 'navigate', url: 'https://www.amazon.com/s?k=foo', summary: 'Navigate back' },
          action_receipt: { tag: 'FAILED', summary: 'Blocked unverified deep URL' },
          should_call_myself: true,
          task_status: 'processing',
          task: { last_action_failed: true },
          browserState: { url: 'https://www.amazon.com/', title: 'Amazon.com' },
        };
      },
    });

    await mgr.startOrSendMessage({ runId: 'stale-report', prompt: 'Find keyboards' });
    const snap = await waitForRunIdle(mgr, 'stale-report');

    assert.equal(dirCall, 2);
    assert.ok(snap.directorState?.lastReport);
    assert.doesNotMatch(snap.directorState!.lastReport!.operatorReport, /^Old mid-mission thought/);
    assert.match(snap.directorState!.lastReport!.operatorReport, /Blocked unverified deep URL/);
    assert.match(seenPrompts[1], /Blocked unverified deep URL/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 1-3 pipeline: enlarged memory limits, searchCatalog prompts, >180-char missionHistory across >5 missions, and strict spec rules', async () => {
  assert.ok(AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS >= 800, 'Memory entry limit must hold multi-field product summaries');
  assert.ok(AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS >= 10000);

  const catalog = [
    {
      index: 1,
      title: 'Sponsored Wired Board',
      price: '$39.99',
      rating: '4.1★ (120)',
      sponsored: true,
      url: 'https://www.amazon.com/dp/B0SPONS111',
    },
    {
      index: 2,
      title: 'RK Royal Kludge RK61 Tri-Mode Wireless Keyboard',
      price: '$49.99',
      rating: '4.4★ (3,200)',
      url: 'https://www.amazon.com/dp/B0RK612222',
      elId: 'el-42',
    },
  ];

  // Operator turn context renders [SEARCH / PRODUCT CATALOG] and suppresses blind scroll tip
  const opCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://www.amazon.com/s?k=wireless+keyboard',
      title: 'Amazon Search',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Amazon Search', url: 'https://www.amazon.com/s?k=wireless+keyboard' }],
      accessibilityTree: '[el-42] link "RK61"',
      elementCount: 1,
      scrollProgress: { percent: 0, scrollY: 0, maxScrollY: 3200, atBottom: false },
      searchCatalog: catalog,
    },
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: 'Find 3 keyboards',
    active_task: null,
    agent_memory: null,
  });
  assert.match(opCtx.currentTurnPrompt, /\[SEARCH \/ PRODUCT CATALOG — FULL PAGE SCAN \(2 items/);
  assert.match(opCtx.currentTurnPrompt, /\[SPONSORED — SKIP\]/);
  assert.match(opCtx.currentTurnPrompt, /https:\/\/www\.amazon\.com\/dp\/B0RK612222/);
  assert.doesNotMatch(opCtx.currentTurnPrompt, /\[TIP — SEARCH BEFORE SCROLLING\]/);

  // Director user prompt renders searchCatalog + last 8 missions with >180 char summaries + endTitle/endUrl
  const state = createInitialDirectorState();
  const longDetail =
    'RK61 Tri-Mode confirmed Bluetooth 5.0 + 2.4GHz + USB-C, $49.99, 4.4 stars, hot-swappable red/brown switches, Black/White options, box: Keyboard + USB-C cable + 2.4GHz dongle + keycap puller, 30-day free returns, Free shipping.';
  assert.ok(longDetail.length > 200);
  state.missionHistory = [
    {
      missionNumber: 1,
      goal: 'Extract Candidate #1 RK61',
      stopReason: 'mission_done',
      stepsUsed: 4,
      maxSteps: 10,
      summary: longDetail,
      endTitle: 'RK Royal Kludge RK61',
      endUrl: 'https://www.amazon.com/dp/B0RK612222',
      timestamp: new Date().toISOString(),
    },
    ...Array.from({ length: 5 }, (_, idx) => ({
      missionNumber: idx + 2,
      goal: `Followup ${idx + 2}`,
      stopReason: 'mission_done' as const,
      stepsUsed: 3,
      maxSteps: 8,
      summary: `Candidate detail ${idx + 2}`,
      timestamp: new Date().toISOString(),
    })),
  ];

  const dirPrompt = buildDirectorUserPrompt({
    userPrompt: 'Compare 3 wireless keyboards',
    recentMessages: [],
    state,
    agentMemory: null,
    browserSnapshot: {
      url: 'https://www.amazon.com/s?k=wireless+keyboard',
      title: 'Amazon Search',
      searchCatalog: catalog,
    },
    isFollowUpCheckIn: true,
  });
  assert.match(dirPrompt, /\[SEARCH \/ PRODUCT CATALOG — FULL PAGE/);
  assert.match(dirPrompt, /Extract Candidate #1 RK61/);
  assert.match(dirPrompt, /30-day free returns, Free shipping\./);
  assert.match(dirPrompt, /RK Royal Kludge RK61/);

  // Director & Operator system instructions ban "per search context" guessing
  const dirSys = buildDirectorSystemInstruction();
  const opSys = buildSystemInstruction(false, true, false);
  assert.match(dirSys, /per search context/i);
  assert.match(dirSys, /FINAL SYNTHESIS CHECK/i);
  assert.match(opSys, /per search context/i);
  assert.match(opSys, /SEARCH \/ PRODUCT CATALOG/i);
});

test('Director decision normalization recovers missing/aliased decision, enforces max +2 grace cap, isolates Operator from macro prompts, and surfaces missionSavedNotes', async () => {
  // 1. Decision inference & aliasing
  const prevState = createInitialDirectorState();
  const inferredMission = normalizeDirectorDecision(
    { thought: 'Launch step 1', todo: [{ id: '1', title: 'Search', status: 'in_progress' }], mission: { goal: 'Search Amazon', max_steps: 6, mode: 'continue' } },
    prevState,
    'fallback'
  );
  assert.equal(inferredMission.decision, 'run_browser');
  assert.equal(inferredMission.mission?.goal, 'Search Amazon');

  const aliasedFinish = normalizeDirectorDecision(
    { thought: 'Done', decision: 'complete', message: 'Final result', todo: [{ id: '1', title: 'Search', status: 'done', evidence: 'ok' }] },
    prevState,
    'fallback'
  );
  assert.equal(aliasedFinish.decision, 'finish');

  // 2. Grace cap enforces <= maxSteps + 2 (never 16/10)
  const capAt8 = shouldInterruptMissionForDirector({
    stepData: {
      action: { type: 'open_tab', url: 'https://www.amazon.com/dp/B000000001' },
      action_receipt: { tag: 'NAVIGATED', summary: 'Opened tab' },
      task_status: 'processing',
      should_call_myself: true,
      task: { stagnant_count: 0, consecutive_scrolls: 0 },
    },
    stepsUsedInMission: 8,
    maxStepsForMission: 6,
    consecutiveFailures: 0,
  });
  assert.equal(capAt8.interrupt, true);
  assert.equal(capAt8.reason, 'budget_exhausted');

  // 3. Per-mission Operator isolation (no macro USER prompt leak) & original_prompt omitted in promptBuilder
  const scopedCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://www.amazon.com/s?k=keyboard',
      title: 'Amazon',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Amazon', url: 'https://www.amazon.com/s?k=keyboard' }],
      accessibilityTree: '[el-1] button "Go"',
      elementCount: 1,
    },
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: { title: 'Mission 2', summary: 'Check 1 board', original_prompt: 'Find top 3 keyboards under $100' },
    agent_memory: null,
    director_mission: { goal: 'Check Redragon K671 ONLY and finish', max_steps: 6, steps_used: 2 },
  });
  assert.doesNotMatch(scopedCtx.currentTurnPrompt, /Find top 3 keyboards under \$100/);
  assert.match(scopedCtx.currentTurnPrompt, /STRICT MISSION SCOPE RULE/);

  // 4. AgentRunManager isolates Mission 2 history from Mission 1 & surfaces Saved in mission notes on budget_exhausted
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-scope-'));
  try {
    let dirTurn = 0;
    const seenHistories: number[] = [];
    const dirPrompts: string[] = [];
    const director = new DirectorAgent({
      generateFn: async ({ prompt }) => {
        dirTurn += 1;
        dirPrompts.push(prompt);
        if (dirTurn === 1) {
          return {
            parsed: {
              thought: 'Run mission 1',
              decision: 'run_browser',
              todo: [{ id: '1', title: 'Search', status: 'in_progress' }],
              mission: { goal: 'Extract keyboard 1', max_steps: 1, mode: 'continue' },
            },
          };
        }
        return {
          parsed: {
            thought: 'All set',
            decision: 'finish',
            message: 'Finished safely.',
            todo: [{ id: '1', title: 'Search', status: 'done', evidence: 'Saved note' }],
          },
        };
      },
    });
    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://www.amazon.com/dp/B0TEST1234', title: 'Test' }),
      stepExecutor: async (inp) => {
        seenHistories.push((inp.history || []).length);
        return {
          thought: 'Checked specs',
          agent_text: '',
          action: { type: 'read_page', part: 1, summary: 'Read part 1' },
          action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Found box contents' },
          agent_memory_delta: { add_info: ['Redragon K671 | $49.99 | Box: keyboard + puller'] },
          should_call_myself: true,
          task_status: 'processing',
          browserState: { url: 'https://www.amazon.com/dp/B0TEST1234', title: 'Redragon K671' },
        };
      },
    });
    await mgr.startOrSendMessage({ runId: 'scope-test', prompt: 'Macro prompt find 3 keyboards' });
    await waitForRunIdle(mgr, 'scope-test');
    assert.equal(seenHistories[0], 0, 'Operator mission must start with 0 inherited macro user messages');
    assert.match(dirPrompts[1], /Saved in mission: Redragon K671 \| \$49\.99/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('System instructions remain domain-agnostic, include search-filter recovery, and render up to 18 Director catalog entries', () => {
  const dirSys = buildDirectorSystemInstruction();
  const opSys = buildSystemInstruction(false, true, false);
  const bannedOverfitTerms = /\b(redragon|keyboard|wired|wireless|bluetooth|singapore|yunzii|b0g51y5dd5)\b/i;

  assert.doesNotMatch(dirSys, bannedOverfitTerms);
  assert.doesNotMatch(opSys, bannedOverfitTerms);
  assert.match(dirSys, /SEARCH RECOVERY IF PAGE 1 LACKS MATCHES/);
  assert.match(opSys, /try sidebar\/attribute filters, paginate to Page 2, or refine/i);

  const eighteenCatalogItems = Array.from({ length: 18 }, (_, i) => ({
    index: i + 1,
    title: `Generic Item ${i + 1}`,
    price: `$${20 + i}`,
    url: `https://shop.example.com/item/${i + 1}`,
  }));
  const dirPrompt = buildDirectorUserPrompt({
    userPrompt: 'Compare 3 items',
    recentMessages: [],
    state: createInitialDirectorState(),
    agentMemory: null,
    browserSnapshot: {
      url: 'https://shop.example.com/s?q=test',
      title: 'Search',
      searchCatalog: eighteenCatalogItems,
    },
    isFollowUpCheckIn: false,
  });
  assert.match(dirPrompt, /#18 "Generic Item 18"/);
});

test('Director missionSavedNotes drops del_info entries and replaces updated entries in place', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-mem-del-'));
  try {
    let dirTurn = 0;
    let opStep = 0;
    const dirPrompts: string[] = [];
    const director = new DirectorAgent({
      generateFn: async ({ prompt }) => {
        dirTurn += 1;
        dirPrompts.push(prompt);
        if (dirTurn === 1) {
          return {
            parsed: {
              thought: 'Run mission 1',
              decision: 'run_browser',
              todo: [{ id: '1', title: 'Gather facts', status: 'in_progress' }],
              mission: { goal: 'Verify item details', max_steps: 2, mode: 'continue' },
            },
          };
        }
        return {
          parsed: {
            thought: 'Done',
            decision: 'finish',
            message: 'Finished.',
            todo: [{ id: '1', title: 'Gather facts', status: 'done', evidence: 'Verified' }],
          },
        };
      },
    });
    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://example.com/item', title: 'Item' }),
      stepExecutor: async () => {
        opStep += 1;
        if (opStep === 1) {
          return {
            thought: 'Saved two notes',
            agent_text: '',
            action: { type: 'read_page', part: 1, summary: 'Read part 1' },
            action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Read part 1' },
            agent_memory: {
              entries: [
                { id: 1, text: 'Obsolete draft note' },
                { id: 2, text: 'Item A initial price $50' },
              ],
              next_id: 3,
              failed_routes: [],
            },
            agent_memory_delta: {
              add_info: ['Obsolete draft note', 'Item A initial price $50'],
            },
            should_call_myself: true,
            task_status: 'processing',
            browserState: { url: 'https://example.com/item', title: 'Item' },
          };
        }
        return {
          thought: 'Deleted obsolete note and updated price',
          agent_text: '',
          action: { type: 'read_page', part: 2, summary: 'Read part 2' },
          action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Read part 2' },
          agent_memory: {
            entries: [
              { id: 2, text: 'Item A confirmed price $45' },
              { id: 3, text: 'Item A warranty: 2 years' },
            ],
            next_id: 4,
            failed_routes: [],
          },
          agent_memory_delta: {
            del_info: [1],
            update_info: [{ id: 2, text: 'Item A confirmed price $45' }],
            add_info: ['Item A warranty: 2 years'],
          },
          should_call_myself: true,
          task_status: 'processing',
          browserState: { url: 'https://example.com/item', title: 'Item' },
        };
      },
    });
    await mgr.startOrSendMessage({ runId: 'mem-del-test', prompt: 'Check Item A details' });
    await waitForRunIdle(mgr, 'mem-del-test');
    assert.match(dirPrompts[1], /Item A confirmed price \$45/);
    assert.match(dirPrompts[1], /Item A warranty: 2 years/);
    assert.doesNotMatch(dirPrompts[1], /Obsolete draft note/);
    assert.doesNotMatch(dirPrompts[1], /Item A initial price \$50/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Director enforces phase isolation and does not leak previous mission hints into active_task.approach', async () => {
  const dirSys = buildDirectorSystemInstruction();
  assert.match(dirSys, /PHASE ISOLATION — NEVER MIX DISCOVERY WITH ITEM INSPECTION/);
  assert.doesNotMatch(dirSys, /\b(qwen|huggingface|hugging face|config\.json|mmlu)\b/i);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-approach-iso-'));
  try {
    let dirTurn = 0;
    const seenApproaches: Array<string | undefined> = [];
    const director = new DirectorAgent({
      generateFn: async () => {
        dirTurn += 1;
        if (dirTurn === 1) {
          return {
            parsed: {
              thought: 'Discovery mission with explicit hints',
              decision: 'run_browser',
              todo: [{ id: '1', title: 'Collect candidates', status: 'in_progress' }],
              mission: {
                goal: 'Scan directory results and save candidate URLs',
                max_steps: 2,
                mode: 'continue',
                hints: 'Mission 1 discovery-only hint',
              },
            },
          };
        }
        if (dirTurn === 2) {
          return {
            parsed: {
              thought: 'Inspection mission without hints',
              decision: 'run_browser',
              todo: [
                { id: '1', title: 'Collect candidates', status: 'done', evidence: 'Saved 2 URLs' },
                { id: '2', title: 'Inspect item 1', status: 'in_progress' },
              ],
              mission: {
                goal: 'Open item 1 and extract requested details',
                max_steps: 2,
                mode: 'continue',
              },
            },
          };
        }
        return {
          parsed: {
            thought: 'Complete',
            decision: 'finish',
            message: 'All done.',
            todo: [
              { id: '1', title: 'Collect candidates', status: 'done', evidence: 'Saved 2 URLs' },
              { id: '2', title: 'Inspect item 1', status: 'done', evidence: 'Extracted specs' },
            ],
          },
        };
      },
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 1,
      director,
      enableDirector: true,
      directorStateFetcher: async () => ({ url: 'https://example.com/list', title: 'List' }),
      stepExecutor: async (inp) => {
        seenApproaches.push(inp.active_task?.approach);
        return {
          thought: 'Done mission',
          agent_text: 'Completed current mission.',
          action: { type: 'finish', summary: 'Done' },
          action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Done' },
          should_call_myself: false,
          task_status: 'stop',
          browserState: { url: 'https://example.com/list', title: 'List' },
        };
      },
    });

    await mgr.startOrSendMessage({ runId: 'approach-iso-test', prompt: 'Compare 2 items' });
    await waitForRunIdle(mgr, 'approach-iso-test');

    assert.equal(seenApproaches[0], 'Mission 1 discovery-only hint');
    assert.equal(seenApproaches[1], '', 'Mission 2 without hints must NOT inherit Mission 1 approach');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});





