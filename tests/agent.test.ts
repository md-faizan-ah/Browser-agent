import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { WebSocket } from 'ws';

import {
  buildActionReceipt,
  parseAxtSnapshot,
  validateNavigationUrlProvenance,
} from '../actionVerification.ts';
import {
  AGENT_MEMORY_LIMITS,
  findMatchingFailedRoute,
  normalizeAndBoundAgentMemory,
} from '../server/agent/memory.ts';
import { executeBrowserAction } from '../server/agent/actionExecutor.ts';
import { buildAgentResponseSchema, buildAgentTurnContext } from '../server/agent/promptBuilder.ts';
import {
  buildBrainActionKey,
  buildSemanticRepeatKey,
  normalizeAgentDecision,
  updateTaskProgressAndCaptureFailedRoutes,
} from '../server/agent/decisionGuardrails.ts';
import { AgentRunManager } from '../server/agent/runManager.ts';
import { TaskPlanner } from '../server/agent/planner.ts';
import {
  applyPlanToTaskDb,
  createEmptyTaskDb,
  finalizeActiveTaskInDb,
  getTaskDbAgentView,
  prepareTaskDbForPrompt,
  taskDbNeedsInitialPlanning,
} from '../server/agent/taskDb.ts';
import { createAgentRouter } from '../server/routes/agentRoutes.ts';
import { attachAgentWebSocket, AGENT_WS_HEARTBEAT_MS } from '../server/ws/agentWs.ts';

test('URL provenance, action verification receipts, and agent memory bounds enforce safe grounded navigation', () => {
  assert.equal(validateNavigationUrlProvenance('javascript:alert(1)', {}).allowed, false);
  assert.equal(validateNavigationUrlProvenance('file:///etc/passwd', {}).allowed, false);
  assert.equal(validateNavigationUrlProvenance('https://example.com/', {}).allowed, true);

  const guessedDeepPath = validateNavigationUrlProvenance('https://example.com/products/secret-item?id=99', {
    userPrompt: 'Search example.com for widgets',
  });
  assert.equal(guessedDeepPath.allowed, false);
  assert.equal(guessedDeepPath.suggestedRoot, 'https://example.com/');

  assert.equal(
    validateNavigationUrlProvenance('https://example.com/products/item-1?utm_source=nav', {
      observedUrls: ['https://example.com/products/item-1'],
    }).allowed,
    true
  );

  const preTree = '- [el-1] combobox "City" (value: "") [focused: true] @ (120, 200)';
  const popupTree = [
    '- [el-1] combobox "City" (value: "San") [expanded: true, focused: true] @ (120, 200)',
    '- [el-2] option "San Francisco" @ (120, 240)',
  ].join('\n');
  const snap = parseAxtSnapshot(popupTree);
  assert.equal(snap.options.length, 1);
  assert.equal(snap.expandedComboboxes.length, 1);

  assert.equal(
    buildActionReceipt(
      { type: 'type', target: 'el-1', value: 'San', submit: false, summary: 'Type San' },
      { url: 'https://example.com', accessibilityTree: preTree },
      {
        failed: false,
        executionResult: { beforeValue: '', afterValue: 'San', popupOpen: true },
        updatedBrowserState: { url: 'https://example.com', accessibilityTree: popupTree },
      }
    ).tag,
    'POPUP_OPENED_UNCONFIRMED'
  );

  assert.equal(
    buildActionReceipt(
      { type: 'type', target: 'el-1', value: 'San', submit: true, summary: 'Type San' },
      { url: 'https://example.com', accessibilityTree: preTree },
      {
        failed: false,
        executionResult: { beforeValue: '', afterValue: '', reverted: true },
        updatedBrowserState: { url: 'https://example.com', accessibilityTree: preTree },
      }
    ).tag,
    'REVERTED_OR_UNCHANGED'
  );

  const oversizedNotes = Array.from({ length: 20 }, (_, i) => `Note ${i}: ${'x'.repeat(280)}`);
  const normalized = normalizeAndBoundAgentMemory({
    scratchpad: 'Line 1',
    working_notes: oversizedNotes,
    facts: [{ key: 'budget', value: '$500' }],
    failed_routes: [{ route: 'https://www.blocked-site.com/gate', reason: '403 Forbidden' }],
  });
  assert.ok(normalized.stats.totalChars <= AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS);
  assert.equal(normalized.memory.failed_routes[0].route, 'blocked-site.com');
  assert.ok(normalized.stats.trimmedCount > 0);
  assert.equal(
    findMatchingFailedRoute('https://sub.blocked-site.com/deals', normalized.memory.failed_routes, 'Find laptops', true)?.route,
    'blocked-site.com'
  );
  assert.equal(
    findMatchingFailedRoute('https://blocked-site.com/', normalized.memory.failed_routes, 'Check blocked-site.com', false),
    null
  );
});

test('Decision guardrails trip on 3rd identical action, preserve active clicks with rhetorical questions, and skip DOM getState for finish/pause wait', async () => {
  const preTree = '- [el-5] button "Create" @ (220, 40)';
  const shiftedTree = '- [el-7] button "Create" @ (220, 40)';
  const mem = normalizeAndBoundAgentMemory(null);

  assert.equal(buildSemanticRepeatKey({ type: 'click', target: 'el-5' }, preTree), 'click:button:"create"');
  assert.equal(buildSemanticRepeatKey({ type: 'click', target: 'el-7' }, shiftedTree), 'click:button:"create"');

  const mkTurn = (target: string, prevTask: any, tree: string, myself: boolean) =>
    normalizeAgentDecision({
      llmResult: {
        parsed: {
          agent_text: 'Did I find Create? Clicking Create now.',
          action: { type: 'click', target, summary: 'Click Create' },
          task_status: 'continue',
          should_call_myself: true,
          task: prevTask || { title: 'Confluence', summary: 'Create page', approach: 'Click Create', status: 'processing' },
        },
      },
      active_task: prevTask,
      agent_memory: null,
      incomingMemoryState: mem,
      visionAvailable: false,
      hasScreenshot: false,
      myself,
      preAccessibilityTree: tree,
      currentUrl: 'https://example.atlassian.net/wiki/home',
    });

  // Turn 1: preserves active click despite rhetorical '?' in agent_text
  const t1 = mkTurn('el-5', null, preTree, false);
  assert.equal(t1.actionTypeFinal, 'click');
  assert.equal(t1.decision.task_status, 'processing');
  updateTaskProgressAndCaptureFailedRoutes({
    decision: t1.decision,
    active_task: null,
    actionTypeFinal: t1.actionTypeFinal,
    execOutcome: { executionResult: { success: true }, updatedBrowserState: { url: 'https://example.atlassian.net/wiki/home', activeTabId: 'tab-1', accessibilityTree: shiftedTree }, failed: false },
    currentLiveState: { url: 'https://example.atlassian.net/wiki/home', activeTabId: 'tab-1', accessibilityTree: preTree },
    currentUrl: 'https://example.atlassian.net/wiki/home',
    currentTitle: 'Confluence',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.atlassian.net/wiki/home',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 0,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(t1.decision.task.consecutive_same_action_count, 1);

  // Turn 2: streak becomes 2
  const t2 = mkTurn('el-7', t1.decision.task, shiftedTree, true);
  updateTaskProgressAndCaptureFailedRoutes({
    decision: t2.decision,
    active_task: t1.decision.task,
    actionTypeFinal: t2.actionTypeFinal,
    execOutcome: { executionResult: { success: true }, updatedBrowserState: { url: 'https://example.atlassian.net/wiki/home', activeTabId: 'tab-1', accessibilityTree: preTree }, failed: false },
    currentLiveState: { url: 'https://example.atlassian.net/wiki/home', activeTabId: 'tab-1', accessibilityTree: shiftedTree },
    currentUrl: 'https://example.atlassian.net/wiki/home',
    currentTitle: 'Confluence',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.atlassian.net/wiki/home',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 1,
    prevStagnantCount: 1,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(t2.decision.task.consecutive_same_action_count, 2);

  // Turn 3: hard circuit breaker pauses cleanly; user resume resets cleanly
  const t3 = mkTurn('el-5', t2.decision.task, preTree, true);
  assert.equal(t3.actionTypeFinal, 'wait');
  assert.equal(t3.decision.task_status, 'pause');
  assert.equal(t3.decision.task.repeat_breaker_tripped, true);
  const resumed = mkTurn('el-5', t3.decision.task, preTree, false);
  assert.equal(resumed.actionTypeFinal, 'click');

  // Role & region forwarding + finish/pause-wait skipping getState
  const calls: Array<{ fn: string; args: any[] }> = [];
  let getStateCalls = 0;
  let smartWaitCalls = 0;
  const fakeState = { activeTabId: 'tab-1', tabs: [], url: 'https://example.com/', title: 'Test', accessibilityTree: preTree };
  const fakeMgr = {
    click: async (target: string, opts?: any) => {
      calls.push({ fn: 'click', args: [target, opts] });
      return { success: true, message: 'ok', state: fakeState };
    },
    clickVisual: async (text: string, x?: number, y?: number, opts?: any) => {
      calls.push({ fn: 'clickVisual', args: [text, x, y, opts] });
      return { success: true, message: 'ok', state: fakeState };
    },
    getState: async () => {
      getStateCalls++;
      return fakeState;
    },
    smartWait: async () => {
      smartWaitCalls++;
      return { success: true, changed: true, message: 'updated', state: fakeState };
    },
  };

  assert.deepEqual(buildAgentResponseSchema(true).properties.action.properties.region.enum, ['overlay', 'modal', 'sidebar', 'main', 'any']);
  await executeBrowserAction(fakeMgr, { type: 'click_visual', text: 'Delete', role: 'menuitem', region: 'overlay', x: 420, y: 260, summary: 'Del' });
  await executeBrowserAction(fakeMgr, { type: 'click', target: 'el-9', text: 'Publish', role: 'button', region: 'main', summary: 'Pub' });
  assert.deepEqual(calls[0], { fn: 'clickVisual', args: ['Delete', 420, 260, { skipScreenshot: true, role: 'menuitem', region: 'overlay' }] });
  assert.deepEqual(calls[1], { fn: 'click', args: ['el-9', { skipScreenshot: true, text: 'Publish', role: 'button', region: 'main' }] });
  assert.equal(
    buildBrainActionKey({ type: 'click', text: 'Delete', role: 'menuitem', region: 'overlay' }, ''),
    'click:text="delete":role=menuitem:reg=overlay'
  );

  const fin = await executeBrowserAction(fakeMgr, { type: 'finish', summary: 'Done' }, fakeState);
  const pauseW = await executeBrowserAction(fakeMgr, { type: 'wait', summary: 'Wait user' }, fakeState, { isPauseWait: true });
  assert.equal(getStateCalls, 0);
  assert.equal(smartWaitCalls, 0);
  assert.equal(fin.updatedBrowserState, fakeState);
  assert.equal(pauseW.executionResult?.message, 'Paused for user input.');

  await executeBrowserAction(fakeMgr, { type: 'wait', summary: 'Wait spinner' }, fakeState, { isPauseWait: false });
  assert.equal(smartWaitCalls, 1);
});

test('Task DB, TaskPlanner replanning, and prompt sanitization isolate internal harness bookkeeping from model prompts', async () => {
  let db = createEmptyTaskDb();
  for (let i = 1; i <= 5; i++) {
    db = prepareTaskDbForPrompt(db, `Task ${i}`).taskDb;
    assert.equal(taskDbNeedsInitialPlanning(db), true);
    db = applyPlanToTaskDb(db, {
      title: `Task ${i}`,
      summary: `Summary ${i}`,
      approach: `Approach ${i}`,
      sub_tasks: [
        { title: `Step ${i}.1`, approach: 'First' },
        { title: `Step ${i}.2`, approach: 'Second' },
      ],
    }).taskDb;
    assert.equal(taskDbNeedsInitialPlanning(db), false);
    if (i < 5) db = finalizeActiveTaskInDb(db, i % 2 === 0 ? 'failed' : 'completed').taskDb;
  }

  const view5 = getTaskDbAgentView(db);
  assert.equal(view5.total_tasks, 5);
  assert.deepEqual(view5.recent_tasks.map((t) => t.title), ['Task 4', 'Task 3', 'Task 2']);

  // Planner replan preserves completed sub-tasks
  let planDb = prepareTaskDbForPrompt(createEmptyTaskDb(), 'Write summary in Notion').taskDb;
  const planner = new TaskPlanner({
    generatePlan: async ({ isReplan }) => ({
      parsed: isReplan
        ? { title: 'Summary', summary: 'Use Docs', approach: 'Docs', sub_tasks: [{ title: 'Create Doc', approach: 'docs.new' }] }
        : {
            title: 'Summary',
            summary: 'Use Notion',
            approach: 'Notion',
            sub_tasks: [
              { title: 'Collect info', approach: 'Gather notes' },
              { title: 'Open Notion', approach: 'Quick Find' },
            ],
          },
      rawText: '{}',
      provider: 'mock',
      model: 'mock',
      latencyMs: 2,
    }),
  });
  const initPlan = await planner.planTask({ taskDbView: getTaskDbAgentView(planDb), browserContext: { url: 'about:blank', title: 'New' } });
  planDb = applyPlanToTaskDb(planDb, initPlan.plan).taskDb;
  planDb.tasks[0].sub_tasks[0].status = 'completed';
  const replan = await planner.planTask({
    taskDbView: getTaskDbAgentView(planDb),
    isReplan: true,
    whyFailed: 'Permission denied',
    browserContext: { url: 'https://www.notion.so/', title: 'Notion' },
  });
  planDb = applyPlanToTaskDb(planDb, replan.plan, { isReplan: true, whyFailed: 'Permission denied' }).taskDb;
  const replannedView = getTaskDbAgentView(planDb);
  assert.equal(replannedView.active_task?.plan_revision, 2);
  assert.equal(replannedView.active_task?.sub_tasks[0].status, 'completed');
  assert.equal(replannedView.active_task?.sub_tasks[1].title, 'Create Doc');

  const pollutedActiveTask: any = {
    ...(replannedView.active_task || {}),
    last_url: 'https://www.notion.so/internal-bookkeeping-url',
    last_path_key: 'notion.so/',
    turns_on_same_path: 4,
    last_action_key: 'click:el-99',
    attempted_action_keys: ['click:el-99'],
    consecutive_same_action_count: 3,
    stagnant_count: 2,
    last_action_receipt: 'CLICKED el-99',
  };
  const ctx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://www.notion.so/',
      title: 'Notion',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Notion', url: 'https://www.notion.so/' }],
      accessibilityTree: '- [el-1] button "Search"',
    },
    isChromium: true,
    visionAvailable: false,
    myself: false,
    timestamp: new Date().toISOString(),
    user_prompt: 'Write summary in Notion',
    active_task: pollutedActiveTask,
    agent_memory: null,
    task_db_view: { ...replannedView, active_task: pollutedActiveTask },
  });

  const activeTaskSection = ctx.currentTurnPrompt.split('[ACTIVE TASK STATE]:')[1]?.split('- Sub-Tasks To-Do Checklist')[0] || '';
  assert.ok(activeTaskSection.includes('"plan_revision": 2'));
  for (const forbidden of ['last_url', 'last_path_key', 'turns_on_same_path', 'last_action_key', 'attempted_action_keys', 'consecutive_same_action_count', 'stagnant_count', 'last_action_receipt']) {
    assert.ok(!activeTaskSection.includes(forbidden), `Expected [ACTIVE TASK STATE] to exclude ${forbidden}`);
  }
});

test('AgentRunManager runs autonomous steps, replans, redacts inspector, handles WS interrupt/heartbeat/reset, and recovers after restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mgr-test-'));
  try {
    let busyCount = 0;
    let abortedSignals = 0;
    let slowReady!: () => void;
    const slowGate = new Promise<void>((r) => {
      slowReady = r;
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
      includeInspector: false,
      plannerStateFetcher: async () => ({ url: 'about:blank', title: 'Mock' }),
      beginTaskFn: () => {
        busyCount += 1;
        let ended = false;
        return () => {
          if (!ended) {
            ended = true;
            busyCount -= 1;
          }
        };
      },
      planner: new TaskPlanner({
        generatePlan: async ({ isReplan }) => ({
          parsed: isReplan
            ? { title: 'Run', summary: 'Alt', approach: 'B', sub_tasks: [{ title: 'Finish', approach: 'Finish' }] }
            : { title: 'Run', summary: 'Go', approach: 'A', sub_tasks: [{ title: 'Step 1', approach: 'Go' }] },
          rawText: '{}',
          provider: 'mock',
          model: 'mock',
          latencyMs: 1,
        }),
      }),
      stepExecutor: async (input) => {
        if (input.user_prompt === 'slow task') {
          slowReady();
          await new Promise<void>((_, reject) => {
            input.signal?.addEventListener('abort', () => {
              abortedSignals += 1;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        if (input.user_prompt === 'replan flow' && input.active_task?.plan_revision === 1) {
          return {
            thought: 'Need replan',
            agent_text: 'Replanning...',
            action: { type: 'request_replan', why_failed: 'Blocked', summary: 'Replan' },
            replan_request: { why_failed: 'Blocked' },
            should_call_myself: true,
            task_status: 'processing',
            task: { title: 'Run', summary: 'Replan', approach: 'A', status: 'processing' },
          };
        }
        return {
          thought: 'Done',
          agent_text: `Handled: ${input.user_prompt}`,
          action: { type: 'finish', summary: 'Done' },
          should_call_myself: false,
          task_status: 'stop',
          task: { title: 'Run', summary: 'Done', approach: 'B', status: 'stop' },
          modelInputInspector: { fullSystemInstruction: 'SECRET', rawInputJson: { secret: true } },
        };
      },
    });

    await assert.rejects(() => mgr.startOrSendMessage({ runId: '../escape', prompt: 'hi' }));

    // 1. Inspector redaction + planner replan loop
    const evts: any[] = [];
    const unsub = mgr.subscribe('replan-run', -1, (e) => evts.push(e));
    await mgr.startOrSendMessage({ runId: 'replan-run', prompt: 'replan flow' });
    await new Promise((r) => setTimeout(r, 80));
    unsub();

    const replanSnap = mgr.getRunSnapshot('replan-run');
    assert.equal(replanSnap.status, 'completed');
    assert.equal(replanSnap.modelInputInspector, null);
    assert.equal(busyCount, 0);
    assert.equal(evts.find((e) => e.type === 'step_result')?.data.modelInputInspector, null);
    assert.equal(mgr.getTaskDbView('replan-run').total_tasks, 1);

    // 2. Crash recovery marks previously running JSON as paused
    fs.writeFileSync(
      path.join(tmpDir, 'crashed-run.json'),
      JSON.stringify({ runId: 'crashed-run', status: 'running', taskStatus: 'processing', messages: [], seq: 2 })
    );
    const reloaded = new AgentRunManager({ persistenceDir: tmpDir });
    assert.equal(reloaded.getRunSnapshot('crashed-run').status, 'paused');

    // 3. WebSocket /ws/agent interrupt + ping/pong + error handling + reset
    const app = express();
    app.use(express.json());
    app.use(createAgentRouter());
    const srv = http.createServer(app);
    attachAgentWebSocket(srv, mgr);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as any).port;

    try {
      assert.equal(AGENT_WS_HEARTBEAT_MS, 15000);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/agent/runs/current`)).status, 404);

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/agent?runId=ws-run&afterSeq=-1`);
      const wsEvents: any[] = [];
      const pending = new Map<string, (msg: any) => void>();
      let snapResolve!: () => void;
      const snapReady = new Promise<void>((r) => {
        snapResolve = r;
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        wsEvents.push(msg);
        if (msg.type === 'snapshot') snapResolve();
        if (msg.requestId && pending.has(msg.requestId)) {
          const resolve = pending.get(msg.requestId)!;
          pending.delete(msg.requestId);
          resolve(msg);
        }
      });
      const sendCmd = (payload: Record<string, any>) =>
        new Promise<any>((resolve, reject) => {
          const requestId = `req-${Math.random().toString(36).slice(2, 8)}`;
          const t = setTimeout(() => reject(new Error(`WS timeout: ${payload.type}`)), 4000);
          pending.set(requestId, (m) => {
            clearTimeout(t);
            resolve(m);
          });
          ws.send(JSON.stringify({ ...payload, requestId }));
        });

      await snapReady;
      assert.equal((await sendCmd({ type: 'send_message', prompt: 'slow task' })).run.status, 'running');
      await slowGate;
      await sendCmd({ type: 'send_message', prompt: 'fast replacement' });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(abortedSignals, 1);
      assert.equal((await sendCmd({ type: 'get_snapshot' })).run.status, 'completed');
      assert.equal((await sendCmd({ type: 'send_message', prompt: '  ' })).type, 'command_error');

      ws.send(JSON.stringify({ type: 'ping' }));
      await new Promise<void>((resolve) => {
        const check = () => (wsEvents.some((e) => e.type === 'pong') ? resolve() : setTimeout(check, 10));
        check();
      });

      const resetAck = await sendCmd({ type: 'reset' });
      assert.equal(resetAck.run.status, 'idle');
      assert.equal(resetAck.run.taskDbView?.total_tasks, 0);
      ws.close();
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
