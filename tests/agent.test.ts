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
  formatPromptUrl,
  parseAxtSnapshot,
  validateNavigationUrlProvenance,
} from '../actionVerification.ts';
import {
  AGENT_MEMORY_LIMITS,
  findMatchingFailedRoute,
  mergeAgentMemoryPatch,
  normalizeAndBoundAgentMemory,
} from '../server/agent/memory.ts';
import { executeBrowserAction } from '../server/agent/actionExecutor.ts';
import {
  buildAgentResponseSchema,
  buildAgentTurnContext,
  buildSystemInstruction,
} from '../server/agent/promptBuilder.ts';
import {
  buildBrainActionKey,
  buildSemanticRepeatKey,
  normalizeActionType,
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
import { buildRetryFeedbackMessage, parseModelJsonResponse } from '../llm/jsonParser.ts';
import { OpenAiCompatibleAdapter, resolveReasoningParams } from '../llm/openaiAdapter.ts';
import { normalizeThinkingControlMode } from '../llm/configStore.ts';
import { LlmGateway } from '../llmProvider.ts';
import {
  appendRecentActionKey,
  appendRecentUrl,
  getRecentSameActionStreak,
  getUrlBounceLevel,
  hasActionOscillation,
  selectAdaptiveGear,
} from '../server/agent/gearShifter.ts';
import {
  PAST_OBSERVATION_LIMITS,
  appendPastObservation,
  toReadOnlyObservation,
} from '../server/agent/pastObservations.ts';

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

  // URLs inside read_page / non-FAILED action_receipt (including BibTeX {url}) are trusted,
  // while FAILED error receipts quoting an unverified URL must never self-whitelist it.
  assert.equal(
    validateNavigationUrlProvenance('https://arxiv.org/abs/2505.09388', {
      history: [
        {
          role: 'agent',
          action_receipt: {
            tag: 'CONFIRMED_UPDATE',
            summary: 'read_page(part=3/3): url={https://arxiv.org/abs/2505.09388},',
          },
        },
      ],
    }).allowed,
    true
  );
  assert.equal(
    validateNavigationUrlProvenance('https://arxiv.org/abs/9999.99999', {
      history: [
        {
          role: 'agent',
          action_receipt: {
            tag: 'FAILED',
            summary: 'Blocked unverified deep URL "https://arxiv.org/abs/9999.99999"',
          },
        },
      ],
    }).allowed,
    false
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

  const oversizedNotes = Array.from({ length: 48 }, (_, i) => `Note ${i}: ${'x'.repeat(280)}`);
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

  // Advancing repeated clicks with CONFIRMED_UPDATE to genuinely new DOM states (e.g., stepper "+" or sibling "add" buttons) do NOT trip the 3x pause breaker
  let stepperTask: any = null;
  const stepperTrees = [
    '- [el-10] button "add" @ (400, 200)\n- text "Count: 0"',
    '- [el-10] button "add" @ (400, 200)\n- text "Count: 1"',
    '- [el-10] button "add" @ (400, 200)\n- text "Count: 2"',
    '- [el-10] button "add" @ (400, 200)\n- text "Count: 3"',
    '- [el-10] button "add" @ (400, 200)\n- text "Count: 4"',
  ];
  for (let i = 0; i < 4; i++) {
    const stTurn = normalizeAgentDecision({
      llmResult: {
        parsed: {
          action: { type: 'click', target: 'el-10', summary: `Increment count to ${i + 1}` },
          agent_memory: {},
          should_call_myself: true,
          task_status: 'processing',
        },
      },
      active_task: stepperTask,
      agent_memory: null,
      incomingMemoryState: normalizeAndBoundAgentMemory(null),
      visionAvailable: false,
      hasScreenshot: false,
      myself: i > 0,
      preAccessibilityTree: stepperTrees[i],
      currentUrl: 'https://booking.example.com/',
    });
    assert.equal(stTurn.actionTypeFinal, 'click');
    assert.equal(stTurn.decision.task_status, 'processing');
    assert.equal(stTurn.decision.task.repeat_breaker_tripped, false);
    updateTaskProgressAndCaptureFailedRoutes({
      decision: stTurn.decision,
      active_task: stepperTask,
      actionTypeFinal: stTurn.actionTypeFinal,
      actionReceipt: { tag: 'CONFIRMED_UPDATE', targetLabel: 'button "add"', summary: 'DOM updated' },
      execOutcome: {
        executionResult: { success: true, changed: true },
        updatedBrowserState: {
          url: 'https://booking.example.com/',
          activeTabId: 'tab-1',
          accessibilityTree: stepperTrees[i + 1],
        },
        failed: false,
      },
      currentLiveState: {
        url: 'https://booking.example.com/',
        activeTabId: 'tab-1',
        accessibilityTree: stepperTrees[i],
      },
      currentUrl: 'https://booking.example.com/',
      currentTitle: 'Booking',
      activeTabId: 'tab-1',
      currentPathKey: 'https://booking.example.com/',
      aboveCount: 0,
      belowCount: 0,
      visionAvailable: false,
      prevSamePathTurns: i,
      prevStagnantCount: 0,
      prevConsecutiveScrolls: 0,
      prevSingleGridTypes: 0,
      prevCopyReads: 0,
    });
    assert.equal(stTurn.decision.task.consecutive_same_action_count, 0);
    stepperTask = stTurn.decision.task;
  }

  // Open/close toggle loops that revert to a recently observed DOM state STILL accumulate repeat count and trip the breaker
  const closedTree = '- [el-12] button "Options" @ (200, 100)\n- text "Panel: closed"';
  const openTree = '- [el-12] button "Options" @ (200, 100)\n- text "Panel: open"';
  let toggleTask: any = null;
  for (let i = 0; i < 3; i++) {
    const pre = i % 2 === 0 ? closedTree : openTree;
    const post = i % 2 === 0 ? openTree : closedTree;
    const togTurn = normalizeAgentDecision({
      llmResult: {
        parsed: {
          action: { type: 'click', target: 'el-12', summary: 'Toggle options' },
          agent_memory: {},
          should_call_myself: true,
          task_status: 'processing',
        },
      },
      active_task: toggleTask,
      agent_memory: null,
      incomingMemoryState: normalizeAndBoundAgentMemory(null),
      visionAvailable: false,
      hasScreenshot: false,
      myself: i > 0,
      preAccessibilityTree: pre,
      currentUrl: 'https://toggle.example.com/',
    });
    updateTaskProgressAndCaptureFailedRoutes({
      decision: togTurn.decision,
      active_task: toggleTask,
      actionTypeFinal: togTurn.actionTypeFinal,
      actionReceipt: { tag: 'CONFIRMED_UPDATE', targetLabel: 'button "Options"', summary: 'DOM updated' },
      execOutcome: {
        executionResult: { success: true, changed: true },
        updatedBrowserState: {
          url: 'https://toggle.example.com/',
          activeTabId: 'tab-1',
          accessibilityTree: post,
        },
        failed: false,
      },
      currentLiveState: {
        url: 'https://toggle.example.com/',
        activeTabId: 'tab-1',
        accessibilityTree: pre,
      },
      currentUrl: 'https://toggle.example.com/',
      currentTitle: 'Toggle',
      activeTabId: 'tab-1',
      currentPathKey: 'https://toggle.example.com/',
      aboveCount: 0,
      belowCount: 0,
      visionAvailable: false,
      prevSamePathTurns: i,
      prevStagnantCount: 0,
      prevConsecutiveScrolls: 0,
      prevSingleGridTypes: 0,
      prevCopyReads: 0,
    });
    toggleTask = togTurn.decision.task;
  }
  assert.equal(toggleTask.consecutive_same_action_count, 2);
  const toggleBlocked = normalizeAgentDecision({
    llmResult: {
      parsed: {
        action: { type: 'click', target: 'el-12', summary: 'Toggle options' },
        agent_memory: {},
        should_call_myself: true,
        task_status: 'processing',
      },
    },
    active_task: toggleTask,
    agent_memory: null,
    incomingMemoryState: normalizeAndBoundAgentMemory(null),
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
    preAccessibilityTree: openTree,
    currentUrl: 'https://toggle.example.com/',
  });
  assert.equal(toggleBlocked.actionTypeFinal, 'wait');
  assert.equal(toggleBlocked.decision.task.repeat_breaker_tripped, true);

  // Consecutive drag_and_drop strokes (e.g., drawing multiple strokes on <canvas>) never trip the repeat pause breaker
  let dragTask: any = null;
  for (let s = 0; s < 4; s++) {
    const dragTurn = normalizeAgentDecision({
      llmResult: {
        parsed: {
          action: {
            type: 'drag_and_drop',
            from_x: 300 + s * 10,
            from_y: 250,
            x: 350 + s * 10,
            y: 380,
            summary: `Draw stroke ${s + 1}`,
          },
          agent_memory: {},
          should_call_myself: true,
          task_status: 'processing',
        },
      },
      active_task: dragTask,
      agent_memory: null,
      incomingMemoryState: normalizeAndBoundAgentMemory(null),
      visionAvailable: false,
      hasScreenshot: false,
      myself: true,
      preAccessibilityTree: preTree,
      currentUrl: 'https://canvas.example.com/draw',
    });
    assert.equal(dragTurn.actionTypeFinal, 'drag_and_drop');
    assert.equal(dragTurn.decision.task_status, 'processing');
    assert.equal(dragTurn.decision.task.repeat_breaker_tripped, false);
    updateTaskProgressAndCaptureFailedRoutes({
      decision: dragTurn.decision,
      active_task: dragTask,
      actionTypeFinal: dragTurn.actionTypeFinal,
      execOutcome: {
        executionResult: { success: true, changed: true, canvasDiffRatio: 0.02 },
        updatedBrowserState: { url: 'https://canvas.example.com/draw', activeTabId: 'tab-1', accessibilityTree: preTree },
        failed: false,
      },
      currentLiveState: { url: 'https://canvas.example.com/draw', activeTabId: 'tab-1', accessibilityTree: preTree },
      currentUrl: 'https://canvas.example.com/draw',
      currentTitle: 'Canvas',
      activeTabId: 'tab-1',
      currentPathKey: 'https://canvas.example.com/draw',
      aboveCount: 0,
      belowCount: 0,
      visionAvailable: false,
      prevSamePathTurns: s,
      prevStagnantCount: 0,
      prevConsecutiveScrolls: 0,
      prevSingleGridTypes: 0,
      prevCopyReads: 0,
    });
    assert.equal(dragTurn.decision.task.consecutive_same_action_count, 0);
    dragTask = dragTurn.decision.task;
  }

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
      enablePlanner: true,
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

test('Slim JSON output requires only action (with summary), agent_memory, should_call_myself, task_status (+thought when enabled) and preserves history/task defaults', async () => {
  const schemaNoThought = buildAgentResponseSchema(false, false);
  assert.deepEqual(schemaNoThought.required, ['action', 'agent_memory', 'should_call_myself', 'task_status']);
  assert.deepEqual(schemaNoThought.properties.action.required, ['type', 'summary']);
  assert.equal((schemaNoThought.properties.task as any).required, undefined);

  const schemaWithThought = buildAgentResponseSchema(false, true);
  assert.deepEqual(schemaWithThought.required, ['thought', 'action', 'agent_memory', 'should_call_myself', 'task_status']);

  const mem = normalizeAndBoundAgentMemory(null);
  const existingTask = {
    id: 'task-1',
    title: 'Book flight',
    summary: 'Find Mumbai to Delhi flight',
    approach: 'Fill origin, destination, and date',
    status: 'processing',
  };

  // Omitted task, visual_summary, and agent_text fill empty defaults and preserve active_task
  const omitted = normalizeAgentDecision({
    llmResult: {
      parsed: {
        action: { type: 'click', target: 'el-14', summary: 'Focus origin field' },
        should_call_myself: true,
        task_status: 'processing',
      },
    },
    active_task: existingTask,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: false,
    hasScreenshot: false,
  });
  assert.equal(omitted.decision.agent_text, '');
  assert.equal(omitted.decision.visual_summary, '');
  assert.equal(omitted.decision.action.summary, 'Focus origin field');
  assert.equal(omitted.decision.task.title, 'Book flight');
  assert.equal(omitted.decision.task.approach, 'Fill origin, destination, and date');
  assert.equal(omitted.decision.task.id, 'task-1');

  // Partial task update inherits missing title/summary/approach from active_task
  const partial = normalizeAgentDecision({
    llmResult: {
      parsed: {
        action: { type: 'click', target: 'el-15', summary: 'Focus destination field' },
        should_call_myself: true,
        task_status: 'processing',
        task: { completed_sub_task_ids: ['st-1'], active_sub_task_id: 'st-2' },
      },
    },
    active_task: existingTask,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: false,
    hasScreenshot: false,
  });
  assert.equal(partial.decision.task.title, 'Book flight');
  assert.equal(partial.decision.task.summary, 'Find Mumbai to Delhi flight');
  assert.equal(partial.decision.task.approach, 'Fill origin, destination, and date');
  assert.deepEqual(partial.decision.task.completed_sub_task_ids, ['st-1']);

  // History thread preserves action (with summary), empty visual_summary/agent_text, and receipt outcome
  const ctx = await buildAgentTurnContext({
    history: [
      {
        role: 'agent',
        action: omitted.decision.action,
        agent_memory_delta: { add_info: ['Origin input focused'] },
        visual_summary: omitted.decision.visual_summary,
        agent_text: omitted.decision.agent_text,
        action_receipt: { tag: 'CONFIRMED_UPDATE', summary: 'Origin focused' },
        task_status: 'processing',
        should_call_myself: true,
      },
    ],
    currentLiveState: {
      url: 'https://www.cleartrip.com/',
      title: 'Cleartrip',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Cleartrip', url: 'https://www.cleartrip.com/' }],
      accessibilityTree: '- [el-14] textbox "Where from?"',
    },
    isChromium: true,
    visionAvailable: false,
    customThoughtEnabled: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: existingTask,
    agent_memory: null,
  });
  const histObj = JSON.parse(ctx.llmMessages[0].text);
  assert.equal(histObj.action.summary, 'Focus origin field');
  assert.deepEqual(histObj.agent_memory, { add_info: ['Origin input focused'] });
  assert.equal(histObj.visual_summary, '');
  assert.equal(histObj.agent_text, '');
  assert.equal(histObj.outcome, undefined);
  assert.equal(ctx.llmMessages[1].role, 'user');
  assert.equal(ctx.llmMessages[1].text, '[Result] [CONFIRMED_UPDATE] Origin focused');

  // Giant read_page receipts in older history are compacted to their 1-line header
  const rpCtx = await buildAgentTurnContext({
    history: [
      {
        role: 'agent',
        action: { type: 'read_page', part: 1, summary: 'Read part 1' },
        agent_memory_delta: {},
        visual_summary: '',
        agent_text: '',
        action_receipt: {
          tag: 'CONFIRMED_UPDATE',
          summary: `read_page(part=1/3, ~2%-33% down, 12000 total chars):\n${'Very long page content line.\n'.repeat(120)}`,
        },
        task_status: 'processing',
        should_call_myself: true,
      },
    ],
    currentLiveState: {
      url: 'https://example.com/item/1',
      title: 'Item',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Item', url: 'https://example.com/item/1' }],
      accessibilityTree: '- [el-1] button "Buy"',
    },
    isChromium: true,
    visionAvailable: false,
    customThoughtEnabled: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: {
      ...existingTask,
      read_page_by_url: {
        'example.com/item/1': { parts: [1], total: 3 },
      },
    },
    agent_memory: null,
  });
  assert.equal(rpCtx.llmMessages[1].text, '[Result] [CONFIRMED_UPDATE] read_page(part=1/3, ~2%-33% down, 12000 total chars):');
  assert.ok(!rpCtx.llmMessages[1].text.includes('Very long page content line'));
  assert.ok(rpCtx.currentTurnPrompt.includes('[ALREADY READ ON THIS PAGE — DO NOT RE-READ]'));
  assert.ok(rpCtx.currentTurnPrompt.includes('1 of 3'));
});

test('Planner (Beta) is unplugged by default: no planner calls, no stale paused plan carryover, clean prompt/schema', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-no-planner-test-'));
  try {
    let plannerCalls = 0;
    const seenInputs: any[] = [];
    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
      includeInspector: false,
      planner: new TaskPlanner({
        generatePlan: async () => {
          plannerCalls += 1;
          throw new Error('Planner should not be called when Beta flag is off');
        },
      }),
      stepExecutor: async (input) => {
        seenInputs.push(input);
        if (input.user_prompt === 'first task') {
          return {
            thought: 'Need pause',
            agent_text: 'Paused',
            action: { type: 'wait', summary: 'Pause' },
            should_call_myself: false,
            task_status: 'pause',
            task: {
              title: 'Old Paused Task',
              summary: 'Old summary',
              approach: 'Old approach',
              status: 'pause',
              sub_tasks: [{ id: 'st-1', title: 'Old step', approach: 'Old', status: 'active' }],
            },
          };
        }
        return {
          thought: 'Done',
          agent_text: `Handled ${input.user_prompt}`,
          action: { type: 'finish', summary: 'Done' },
          should_call_myself: false,
          task_status: 'stop',
        };
      },
    });

    await mgr.startOrSendMessage({ runId: 'beta-off', prompt: 'first task' });
    await new Promise((r) => setTimeout(r, 40));
    await mgr.startOrSendMessage({ runId: 'beta-off', prompt: 'select 2 adults' });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(plannerCalls, 0);
    assert.equal(seenInputs.length, 2);
    assert.equal(seenInputs[0].planner_enabled, false);
    assert.equal(seenInputs[0].task_db_view, null);
    assert.equal(seenInputs[1].active_task.title, 'select 2 adults');
    assert.equal(seenInputs[1].active_task.sub_tasks, undefined);

    const sys = buildSystemInstruction(false, false, false);
    assert.ok(!sys.includes('request_replan'));
    assert.ok(!sys.includes('Task DB & Sub-Task To-Do Discipline'));

    const schema = buildAgentResponseSchema(false, false, false);
    assert.equal(schema.properties.action.properties.why_failed, undefined);
    assert.equal(schema.properties.task.properties.completed_sub_task_ids, undefined);
    assert.equal(schema.properties.task.properties.active_sub_task_id, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Empty finish bounces back once for grounded agent_text and falls back cleanly on retry', async () => {
  const first = normalizeAgentDecision({
    llmResult: {
      rawText: '{}',
      parsed: {
        action: { type: 'finish', summary: 'Found launch date on Wikipedia' },
        agent_text: '',
        should_call_myself: false,
        task_status: 'stop',
      },
    },
    active_task: { title: 'JWST', summary: 'Look up JWST', approach: '', status: 'processing' },
    agent_memory: null,
    incomingMemoryState: normalizeAndBoundAgentMemory(null),
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
    preAccessibilityTree: 'heading [1] "James Webb Space Telescope"',
    currentUrl: 'https://en.wikipedia.org/wiki/James_Webb_Space_Telescope',
  });
  assert.equal(first.decision.should_call_myself, true);
  assert.equal(first.decision.task_status, 'processing');
  assert.equal(first.decision.task.needs_final_answer, true);

  const ctx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://en.wikipedia.org/wiki/James_Webb_Space_Telescope',
      title: 'James Webb Space Telescope - Wikipedia',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'JWST', url: 'https://en.wikipedia.org/wiki/James_Webb_Space_Telescope' }],
      accessibilityTree: 'heading [1] "James Webb Space Telescope"',
    },
    isChromium: true,
    visionAvailable: false,
    customThoughtEnabled: false,
    plannerEnabled: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: first.decision.task,
    agent_memory: null,
  });
  assert.ok(ctx.currentTurnPrompt.includes('[FINAL ANSWER REQUIRED]'));
  const closingPart = ctx.currentTurnPrompt.slice(ctx.currentTurnPrompt.lastIndexOf('[FINAL ANSWER REQUIRED]'));
  assert.ok(closingPart.includes("REQUIRED: Include a non-empty 'agent_text'"));
  assert.ok(!closingPart.includes("Omit 'visual_summary', 'task', and mid-task 'agent_text'"));

  const requiredSchema = buildAgentResponseSchema(false, false, false, true);
  assert.ok(requiredSchema.required.includes('agent_text'));

  // jsonParser rejects empty agent_text on finish when requireAgentTextOnFinish is true
  let caughtMissing: any = null;
  try {
    parseModelJsonResponse(
      JSON.stringify({
        action: { type: 'finish', summary: 'Task complete' },
        agent_text: '   ',
        should_call_myself: false,
        task_status: 'stop',
      }),
      { requireActionObject: true, requireAgentTextOnFinish: true }
    );
  } catch (err) {
    caughtMissing = err;
  }
  assert.ok(caughtMissing);
  assert.equal(caughtMissing.retryable, true);
  const retryMsg = buildRetryFeedbackMessage(1, 3, caughtMissing, { includeThought: false });
  assert.ok(retryMsg.includes('Do NOT omit "agent_text"'));
  assert.ok(!retryMsg.includes('Omit optional "visual_summary"'));

  // OpenAiCompatibleAdapter retries in-place when finish omits agent_text and succeeds on attempt 2
  const adapterSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsedBody = JSON.parse(body);
      const hasRetryMsg = parsedBody.messages.some((m: any) => String(m.content || '').includes('Do NOT omit "agent_text"'));
      if (!hasRetryMsg) {
        assert.ok(String(parsedBody.messages[0].content).includes('- agent_text (string — REQUIRED, MUST BE NON-EMPTY)'));
      }
      const replyObj = hasRetryMsg
        ? {
            action: { type: 'finish', summary: 'Answered JWST launch details' },
            agent_memory: {},
            agent_text: 'JWST launched on December 25, 2021 aboard an Ariane 5 rocket.',
            should_call_myself: false,
            task_status: 'stop',
          }
        : {
            action: { type: 'finish', summary: 'Task complete' },
            agent_memory: {},
            agent_text: '',
            should_call_myself: false,
            task_status: 'stop',
          };
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          model: 'mock-model',
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(replyObj) } }],
        })
      );
    });
  });
  await new Promise<void>((resolve) => adapterSrv.listen(0, '127.0.0.1', resolve));
  try {
    const adapterPort = (adapterSrv.address() as any).port;
    const adapter = new OpenAiCompatibleAdapter(
      () => ({
        baseUrl: `http://127.0.0.1:${adapterPort}/v1`,
        model: 'mock-model',
        supportsVision: false,
        visionFallbackEnabled: false,
        visionBaseUrl: '',
        visionModel: '',
        thinkingControlMode: 'manual',
        supportsReasoning: false,
        reasoningMode: 'off',
        reasoningParamFormat: 'openai',
        customThoughtEnabled: false,
        temperature: 0,
        maxTokens: 512,
        timeoutMs: 5000,
      }),
      () => ''
    );
    const out = await adapter.generate({
      systemInstruction: 'Test system',
      messages: [{ role: 'user', text: 'When did JWST launch?' }],
      responseSchema: requiredSchema,
      stream: false,
      maxRetries: 2,
    });
    assert.equal(out.attemptsUsed, 2);
    assert.equal(out.parsed.agent_text, 'JWST launched on December 25, 2021 aboard an Ariane 5 rocket.');
  } finally {
    adapterSrv.closeAllConnections?.();
    adapterSrv.close();
  }

  const second = normalizeAgentDecision({
    llmResult: {
      rawText: '{}',
      parsed: {
        action: { type: 'finish', summary: 'Launched Dec 25, 2021 on Ariane 5' },
        agent_text: '',
        should_call_myself: false,
        task_status: 'stop',
      },
    },
    active_task: first.decision.task,
    agent_memory: null,
    incomingMemoryState: normalizeAndBoundAgentMemory(null),
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
    preAccessibilityTree: 'heading [1] "James Webb Space Telescope"',
    currentUrl: 'https://en.wikipedia.org/wiki/James_Webb_Space_Telescope',
  });
  assert.equal(second.decision.should_call_myself, false);
  assert.equal(second.decision.task_status, 'stop');
  assert.equal(second.decision.agent_text, 'Launched Dec 25, 2021 on Ariane 5');
  assert.equal(second.decision.task.needs_final_answer, false);

  // Qwen nested-action regression: promote agent_text/task_status/should_call_myself misplaced inside action
  const nestedParsed = parseModelJsonResponse(
    JSON.stringify({
      action: {
        type: 'finish',
        summary: 'Report top 3 highest-grossing films',
        task_status: 'stop',
        should_call_myself: false,
        agent_text: '1. Avatar ($2.92B) 2. Avengers: Endgame ($2.80B) 3. Avatar: The Way of Water ($2.32B)',
      },
      outcome: '[EXECUTED] echoed from history',
    }),
    { requireActionObject: true, requireAgentTextOnFinish: true }
  );
  assert.equal(nestedParsed.agent_text, '1. Avatar ($2.92B) 2. Avengers: Endgame ($2.80B) 3. Avatar: The Way of Water ($2.32B)');
  assert.equal(nestedParsed.task_status, 'stop');
  assert.equal(nestedParsed.should_call_myself, false);
  assert.equal(nestedParsed.action.agent_text, undefined);
  assert.equal(nestedParsed.action.task_status, undefined);
  assert.equal(nestedParsed.action.should_call_myself, undefined);
  assert.equal(nestedParsed.outcome, undefined);

  const nestedDecision = normalizeAgentDecision({
    llmResult: {
      rawText: '{}',
      parsed: {
        action: {
          type: 'finish',
          summary: 'Report JWST',
          task_status: 'stop',
          should_call_myself: false,
          agent_text: 'Launched December 25, 2021 on Ariane 5.',
        },
      },
    },
    active_task: { title: 'JWST', summary: 'Look up JWST', approach: '', status: 'processing' },
    agent_memory: null,
    incomingMemoryState: normalizeAndBoundAgentMemory(null),
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
    preAccessibilityTree: 'heading [1] "JWST"',
    currentUrl: 'https://en.wikipedia.org/wiki/James_Webb_Space_Telescope',
  });
  assert.equal(nestedDecision.decision.agent_text, 'Launched December 25, 2021 on Ariane 5.');
  assert.equal(nestedDecision.decision.task_status, 'stop');
  assert.equal(nestedDecision.decision.should_call_myself, false);
  assert.equal(nestedDecision.decision.task.needs_final_answer, false);
});

test('Adaptive 3-gear shifter uses strict failure-only escalation, zero hold carryover, path reset, and per-request reasoning overrides', async () => {
  // 1. Oscillation detection & recent key tracking
  assert.equal(hasActionOscillation(['click:search', 'click:done', 'click:search', 'click:done']), true);
  assert.equal(hasActionOscillation(['click:search', 'click:search', 'click:search', 'click:search']), false);
  assert.equal(hasActionOscillation(['click:search', 'click:done']), false);
  assert.deepEqual(
    appendRecentActionKey(['a', 'b', 'c'], 'd', false),
    ['a', 'b', 'c', 'd']
  );
  assert.deepEqual(
    appendRecentActionKey(['a', 'b', 'c', 'd'], 'e', true),
    ['e']
  );
  assert.deepEqual(
    appendRecentActionKey(['1', '2', '3', '4', '5', '6'], '7', false),
    ['2', '3', '4', '5', '6', '7']
  );

  // 2. Gear 1 (routine fast) even when dialog [modal] widgets or 2-3 scrolls appear
  const g1 = selectAdaptiveGear({ activeTask: {}, currentTree: '- [el-1] link "Home"', myself: true, visionAvailable: true });
  assert.equal(g1.level, 1);
  assert.equal(g1.gear, 'fast');
  assert.equal(g1.reasoningMode, 'off');
  assert.equal(g1.nativeReasoning, false);
  assert.equal(g1.customThought, false);
  assert.equal(g1.forceScreenshot, false);

  const g1InlineDialogAndScroll = selectAdaptiveGear({
    activeTask: { consecutive_scrolls: 2 },
    currentTree: '- dialog [modal] "Featured carousel"',
    myself: true,
    visionAvailable: true,
  });
  assert.equal(g1InlineDialogAndScroll.level, 1);
  assert.equal(g1InlineDialogAndScroll.reason, 'routine_step');

  // 3. Gear 2 triggers only on real friction (NO_EFFECT, 2x repeat, stagnant_1, popup unconfirmed, missing final answer)
  const g2NoEffect = selectAdaptiveGear({
    activeTask: { last_action_receipt: { tag: 'NO_EFFECT' } },
    myself: true,
    visionAvailable: true,
  });
  assert.equal(g2NoEffect.level, 2);
  assert.equal(g2NoEffect.customThought, true);
  assert.equal(g2NoEffect.reasoningMode, 'off');
  assert.equal(g2NoEffect.forceScreenshot, false);
  assert.equal(g2NoEffect.holdTurnsRemaining, 0);

  const g2Repeat2x = selectAdaptiveGear({
    activeTask: { consecutive_same_action_count: 2 },
    myself: true,
  });
  assert.equal(g2Repeat2x.level, 2);
  assert.equal(g2Repeat2x.reason, 'repeat_2x');

  const g2Popup = selectAdaptiveGear({
    activeTask: { last_action_receipt: { tag: 'POPUP_OPENED_UNCONFIRMED' } },
    myself: true,
  });
  assert.equal(g2Popup.level, 2);
  assert.equal(g2Popup.reason, 'popup_unconfirmed');

  const g2Answer = selectAdaptiveGear({
    activeTask: { needs_final_answer: true },
    myself: true,
  });
  assert.equal(g2Answer.level, 2);
  assert.equal(g2Answer.reason, 'missing_final_answer');

  // 4. Gear 3 triggers strictly on persistent failures/loops (oscillation, stagnant>=2, repeat>=3, scroll>=4)
  const g3Osc = selectAdaptiveGear({
    activeTask: { recent_action_keys: ['click:search', 'click:done', 'click:search', 'click:done'] },
    myself: true,
    visionAvailable: true,
  });
  assert.equal(g3Osc.level, 3);
  assert.equal(g3Osc.reasoningMode, 'low');
  assert.equal(g3Osc.nativeReasoning, true);
  assert.equal(g3Osc.forceScreenshot, true);
  assert.equal(g3Osc.reason, 'oscillation_loop');
  assert.equal(g3Osc.holdTurnsRemaining, 0);

  const g3Stag = selectAdaptiveGear({ activeTask: { stagnant_count: 2 }, myself: true, visionAvailable: false });
  assert.equal(g3Stag.level, 3);
  assert.equal(g3Stag.forceScreenshot, false);

  const g3Repeat3x = selectAdaptiveGear({ activeTask: { consecutive_same_action_count: 3 }, myself: true });
  assert.equal(g3Repeat3x.level, 3);
  assert.equal(g3Repeat3x.reason, 'repeat_3x');

  // 5. No sticky hold carryover: returns immediately to Gear 1 once progress resets failure counters
  const gNoHold = selectAdaptiveGear({
    activeTask: { gear_level: 3, gear_hold_turns: 2 },
    myself: true,
    visionAvailable: true,
  });
  assert.equal(gNoHold.level, 1);
  assert.equal(gNoHold.reason, 'routine_step');
  assert.equal(gNoHold.holdTurnsRemaining, 0);

  // 6. resolveReasoningParams honors overrideMode across OpenRouter / vLLM / OpenAI without mutating config
  const baseCfg: any = {
    supportsReasoning: false,
    reasoningMode: 'off',
    reasoningParamFormat: 'auto',
  };
  assert.deepEqual(resolveReasoningParams(baseCfg, 'https://openrouter.ai/api/v1/chat/completions', true, 'low'), {
    reasoning: { effort: 'low' },
  });
  assert.deepEqual(resolveReasoningParams(baseCfg, 'https://openrouter.ai/api/v1/chat/completions', true, 'off'), {
    reasoning: { enabled: false },
  });
  assert.deepEqual(resolveReasoningParams(baseCfg, 'https://ep-test.modal.direct/v1/chat/completions', true, 'low'), {
    chat_template_kwargs: { enable_thinking: true },
  });
  assert.deepEqual(resolveReasoningParams(baseCfg, 'https://api.groq.com/openai/v1/chat/completions', true, 'low'), {
    reasoning_effort: 'low',
  });
  assert.equal(baseCfg.supportsReasoning, false);

  // 7. normalizeThinkingControlMode & LlmGateway persistence
  assert.equal(normalizeThinkingControlMode('auto'), 'auto');
  assert.equal(normalizeThinkingControlMode('manual'), 'manual');
  assert.equal(normalizeThinkingControlMode('invalid'), 'manual');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-gear-cfg-'));
  try {
    const cfgPath = path.join(tmpDir, '.llm-config.json');
    const gw = new LlmGateway(cfgPath);
    assert.equal(gw.getThinkingControlMode(), 'manual');
    gw.configure({
      custom: {
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'test/model',
        thinkingControlMode: 'auto',
      },
    });
    assert.equal(gw.getThinkingControlMode(), 'auto');
    const gwReloaded = new LlmGateway(cfgPath);
    assert.equal(gwReloaded.getThinkingControlMode(), 'auto');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 8. Prompt builder appends Gear 2 thought nudge and keeps internal gear state out of [ACTIVE TASK STATE]
  const ctxG2 = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://www.google.com/travel/flights',
      title: 'Google Flights',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Google Flights', url: 'https://www.google.com/travel/flights' }],
      accessibilityTree: '- [el-1] button "Search"',
    },
    isChromium: false,
    visionAvailable: false,
    customThoughtEnabled: false,
    autoGear: g2NoEffect,
    forceScreenshot: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: {
      title: 'Find flights',
      summary: 'Search flights',
      approach: '',
      status: 'processing',
      gear_level: 2,
      gear_hold_turns: 0,
      recent_action_keys: ['click:search'],
      finish_verified: false,
    },
    agent_memory: null,
  });
  assert.ok(ctxG2.currentTurnPrompt.includes('[AUTO GEAR 2 — THOUGHT (receipt_no_effect)]'));
  const taskBlock = ctxG2.currentTurnPrompt.split('[ACTIVE TASK STATE]:')[1]?.split('[AGENT WORKING MEMORY')[0] || '';
  assert.ok(!taskBlock.includes('gear_level'));
  assert.ok(!taskBlock.includes('recent_action_keys'));
  assert.ok(!taskBlock.includes('finish_verified'));
  assert.ok(!taskBlock.includes('recent_urls'));

  // 8b. Navigating to a new pathname clears stale recent_action_keys, and unread read_page resets consecutive_scrolls
  const navDecision: any = {
    action: { type: 'press_key', key: 'Enter', summary: 'Submit CAPTCHA' },
    task: { title: 'Find keyboard', summary: 'Search Amazon', approach: '', status: 'processing' },
    task_status: 'processing',
    agent_memory: { entries: [], next_id: 1, failed_routes: [] },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision: navDecision,
    active_task: {
      recent_action_keys: ['click:button:"i am human"', 'press_key:enter:el-18', 'click:button:"i am human"'],
      consecutive_scrolls: 2,
    },
    actionTypeFinal: 'press_key',
    execOutcome: {
      executionResult: { success: true, changed: true },
      updatedBrowserState: {
        url: 'https://www.amazon.com/s?k=keyboard',
        title: 'Amazon Search',
        activeTabId: 'tab-1',
        accessibilityTree: '- [el-17] link "SOPPY Keyboard"',
      },
      failed: false,
    },
    currentLiveState: { accessibilityTree: '- [el-19] button "I am human"' },
    currentUrl: 'https://www.amazon.com/checkpoint/continue?token=abc',
    currentTitle: 'Amazon Checkpoint',
    activeTabId: 'tab-1',
    currentPathKey: 'https://www.amazon.com/checkpoint/continue',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 2,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 2,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.deepEqual(navDecision.task.recent_action_keys, ['press_key:enter:focused']);

  const jumpDecision: any = {
    action: { type: 'read_page', part: 1, summary: 'Read page part 1' },
    task: { title: 'Find keyboard', summary: 'Check specs', approach: '', status: 'processing' },
    task_status: 'processing',
    agent_memory: { entries: [], next_id: 1, failed_routes: [] },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision: jumpDecision,
    active_task: { consecutive_scrolls: 2 },
    actionTypeFinal: 'read_page',
    execOutcome: {
      executionResult: { success: true, changed: true, part: 1, totalParts: 2, isFinalPart: false },
      updatedBrowserState: {
        url: 'https://www.amazon.com/dp/B0H8N5J85Q',
        title: 'SOPPY Keyboard',
        activeTabId: 'tab-1',
        accessibilityTree: '# Product information\n- [el-9] button "Features & Specs"',
      },
      failed: false,
    },
    currentLiveState: { accessibilityTree: 'heading "SOPPY Keyboard"' },
    currentUrl: 'https://www.amazon.com/dp/B0H8N5J85Q',
    currentTitle: 'SOPPY Keyboard',
    activeTabId: 'tab-1',
    currentPathKey: 'https://www.amazon.com/dp/B0H8N5J85Q',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 3,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 2,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(jumpDecision.task.consecutive_scrolls, 0);
  assert.equal(jumpDecision.task.stagnant_count, 0);

  // 9. Regression: Hugging Face URL-toggle loop (?search=llama <-> ?search=llama&model=X) escalates G2 -> G3
  const baseUrl = 'https://huggingface.co/inference/models?search=llama';
  const drawerUrl = 'https://huggingface.co/inference/models?search=llama&model=meta-llama%2FLlama-3.1-8B-Instruct';
  const urls2 = appendRecentUrl([baseUrl], drawerUrl);
  const urls3 = appendRecentUrl(urls2, baseUrl);
  const urls4 = appendRecentUrl(urls3, drawerUrl);
  assert.equal(getUrlBounceLevel(urls3), 'revisit');
  assert.equal(getUrlBounceLevel(urls4), 'pingpong');
  assert.equal(getRecentSameActionStreak(['click:button:"llama"', 'click:button:"llama"']), 2);
  assert.equal(getRecentSameActionStreak(['click:button:"llama"', 'click:button:"llama"', 'click:button:"llama"']), 3);

  const g2Toggle = selectAdaptiveGear({
    activeTask: {
      recent_action_keys: ['click:button:"llama"', 'click:button:"llama"'],
      recent_urls: urls2,
      stagnant_count: 0,
      consecutive_same_action_count: 0,
    },
    myself: true,
  });
  assert.equal(g2Toggle.level, 2);
  assert.equal(g2Toggle.reason, 'repeat_2x_across_nav');

  const g3PingPong = selectAdaptiveGear({
    activeTask: {
      recent_action_keys: ['click:button:"llama"', 'click:button:"llama"', 'click:button:"llama"', 'click:button:"llama"'],
      recent_urls: urls4,
      stagnant_count: 0,
      consecutive_same_action_count: 0,
    },
    myself: true,
    visionAvailable: true,
  });
  assert.equal(g3PingPong.level, 3);
  assert.equal(g3PingPong.reason, 'url_pingpong_loop');
  assert.equal(g3PingPong.forceScreenshot, true);

  // Hallucinated action.outcome is stripped during parsing
  const strippedAction = parseModelJsonResponse(
    JSON.stringify({
      action: { type: 'click', target: 'el-25', summary: 'Open model', outcome: '[NAVIGATED] fake' },
      should_call_myself: true,
      task_status: 'processing',
    }),
    { requireActionObject: true }
  );
  assert.equal(strippedAction.action.outcome, undefined);
});

test('Rolling read-only past observations strip IDs and chrome buttons, deduplicate near-identical views, cap at 3, and isolate prompt sections', async () => {
  const sampleVtr = [
    '[above viewport: 2 elements]',
    'heading [1] "Flights Mumbai to Delhi"',
    '- [el-1] button "Menu" [icon: bars] @ (20, 20)',
    '- [el-2] button "Close" @ (1200, 20)',
    '- [el-3] button "Clear" @ (300, 80)',
    '- [el-4] button "Search" @ (900, 80)',
    '- [el-5] button "Add to cart" @ (900, 120)',
    '- [el-6] combobox "From" (value: "Mumbai (BOM)") [focused: true] @ (180, 160)',
    '- [el-7] textbox "Promo code" (value: "") @ (180, 200)',
    '- [el-8] checkbox "Free cancellation" [checked: true] @ (180, 240)',
    '- [el-9] checkbox "Red-eye only" [checked: false] @ (180, 265)',
    '- [el-10] tab "Code" [selected: true] @ (220, 300)',
    '- [el-11] link "IndiGo 6E-204" (-> www.goindigo.in) @ (300, 340)',
    '- [el-12] button "$249 Non-stop Mumbai" @ (500, 340)',
    'text "4.8 stars · 2h 10m direct"',
    '[below viewport: 14 elements]',
  ].join('\n');

  const stripped = toReadOnlyObservation(sampleVtr);
  assert.ok(stripped.includes('# Flights Mumbai to Delhi'));
  assert.ok(stripped.includes('From: "Mumbai (BOM)"'));
  assert.ok(stripped.includes('Free cancellation [checked]'));
  assert.ok(stripped.includes('Code [selected]'));
  assert.ok(stripped.includes('IndiGo 6E-204'));
  assert.ok(stripped.includes('$249 Non-stop Mumbai'));
  assert.ok(stripped.includes('4.8 stars · 2h 10m direct'));

  // Stripped interactive metadata and generic chrome buttons
  for (const forbidden of [
    '[el-',
    '@ (',
    '-> www.goindigo.in',
    '[icon:',
    'above viewport',
    'below viewport',
    'Menu',
    'Close',
    'Clear',
    'Add to cart',
    'Promo code',
    'Red-eye only',
  ]) {
    assert.ok(!stripped.includes(forbidden), `Expected stripped observation to exclude "${forbidden}"`);
  }
  assert.ok(!stripped.split('\n').includes('Search'));

  // appendPastObservation: exact dedupe, same-path >= 85% Jaccard in-place replace, and max-3 bound
  const pageA = appendPastObservation([], {
    url: 'https://example.com/list',
    title: 'List',
    accessibilityTree: 'heading [1] "Search Results"\ntext "Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Juliet"',
  });
  assert.equal(pageA.length, 1);

  const pageADup = appendPastObservation(pageA, {
    url: 'https://example.com/list',
    title: 'List',
    accessibilityTree: 'heading [1] "Search Results"\ntext "Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Juliet"',
  });
  assert.equal(pageADup.length, 1);

  const pageB = appendPastObservation(pageADup, {
    url: 'https://example.com/item-1',
    title: 'Item 1',
    accessibilityTree: 'heading [1] "Item One"\ntext "Price $120 in stock ships tomorrow"',
  });
  assert.equal(pageB.length, 2);

  // Minor tweak on same path replaces pageB in-place without evicting pageA
  const pageBMinor = appendPastObservation(pageB, {
    url: 'https://example.com/item-1?ref=tab',
    title: 'Item 1 Updated',
    accessibilityTree: 'heading [1] "Item One"\ntext "Price $120 in stock ships tomorrow"\ntext "Saved"',
  });
  assert.equal(pageBMinor.length, 2);
  assert.equal(pageBMinor[0].title, 'List');
  assert.equal(pageBMinor[1].title, 'Item 1 Updated');

  // Adding two more distinct pages bounds total entries to MAX_ENTRIES (3)
  const pageC = appendPastObservation(pageBMinor, {
    url: 'https://example.com/item-2',
    title: 'Item 2',
    accessibilityTree: 'heading [1] "Item Two"\ntext "Price $180 free shipping"',
  });
  const pageD = appendPastObservation(pageC, {
    url: 'https://example.com/item-3',
    title: 'Item 3',
    accessibilityTree: 'heading [1] "Item Three"\ntext "Price $95 clearance"',
  });
  assert.equal(pageD.length, PAST_OBSERVATION_LIMITS.MAX_ENTRIES);
  assert.deepEqual(
    pageD.map((e) => e.title),
    ['Item 1 Updated', 'Item 2', 'Item 3']
  );

  // updateTaskProgressAndCaptureFailedRoutes records preTreeBrain (not postTree)
  const decision: any = {
    action: { type: 'click', target: 'el-1', summary: 'Open details' },
    task_status: 'processing',
    task: { title: 'Compare', summary: 'Compare items', approach: 'Check list', status: 'processing' },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision,
    active_task: null,
    actionTypeFinal: 'click',
    execOutcome: {
      executionResult: { success: true },
      updatedBrowserState: {
        url: 'https://example.com/details',
        activeTabId: 'tab-1',
        accessibilityTree: 'heading [1] "Post Tree Only"',
      },
      failed: false,
    },
    currentLiveState: {
      url: 'https://example.com/list',
      activeTabId: 'tab-1',
      accessibilityTree: sampleVtr,
    },
    currentUrl: 'https://example.com/list',
    currentTitle: 'Flights',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.com/list',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 0,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(decision.task.recent_observations.length, 1);
  assert.equal(decision.task.recent_observations[0].title, 'Flights');
  assert.ok(decision.task.recent_observations[0].text.includes('IndiGo 6E-204'));
  assert.ok(!decision.task.recent_observations[0].text.includes('Post Tree Only'));

  // buildAgentTurnContext shows read-only past observations only when myself=true and keeps them out of [ACTIVE TASK STATE]
  const taskWithObs = {
    title: 'Compare',
    summary: 'Compare items',
    approach: 'Check items',
    status: 'processing',
    recent_observations: pageBMinor,
  };
  const liveState = {
    url: 'https://example.com/item-2',
    title: 'Item 2',
    activeTabId: 'tab-1',
    tabs: [{ id: 'tab-1', title: 'Item 2', url: 'https://example.com/item-2' }],
    accessibilityTree: 'heading [1] "Item Two"',
  };

  const autoCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: liveState,
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: taskWithObs,
    agent_memory: null,
  });
  assert.ok(autoCtx.currentTurnPrompt.includes('[RECENT PAST OBSERVATIONS (READ-ONLY'));
  assert.ok(autoCtx.currentTurnPrompt.includes('(2 turns ago) "List"'));
  assert.ok(autoCtx.currentTurnPrompt.includes('(1 turn ago) "Item 1 Updated"'));
  const activeTaskBlock = autoCtx.currentTurnPrompt.split('[ACTIVE TASK STATE]:')[1]?.split('[AGENT WORKING MEMORY')[0] || '';
  assert.ok(!activeTaskBlock.includes('recent_observations'));

  const userCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: liveState,
    isChromium: true,
    visionAvailable: false,
    myself: false,
    timestamp: new Date().toISOString(),
    user_prompt: 'Compare items',
    active_task: taskWithObs,
    agent_memory: null,
  });
  assert.ok(!userCtx.currentTurnPrompt.includes('[RECENT PAST OBSERVATIONS'));
});

test('Pivot guidance and progress banners prioritize changing method on-page before ever switching websites', async () => {
  const sys = buildSystemInstruction(false, false, false);
  assert.ok(sys.includes('changing your *method/approach* FIRST'));
  assert.ok(sys.includes('ONLY if Blocked/Broken & Not User-Specified'));

  const mkCtx = (taskOverrides: Record<string, any>) =>
    buildAgentTurnContext({
      history: [],
      currentLiveState: {
        url: 'https://www.amazon.com/dp/B0TEST1234',
        title: 'Keyboard',
        activeTabId: 'tab-1',
        tabs: [{ id: 'tab-1', title: 'Keyboard', url: 'https://www.amazon.com/dp/B0TEST1234' }],
        accessibilityTree: 'heading [1] "Mechanical Keyboard"',
      },
      isChromium: true,
      visionAvailable: false,
      myself: true,
      timestamp: new Date().toISOString(),
      user_prompt: '',
      active_task: {
        title: 'Check keyboard',
        summary: 'Verify box contents',
        approach: '',
        status: 'processing',
        last_path_key: 'https://www.amazon.com/dp/B0TEST1234',
        ...taskOverrides,
      },
      agent_memory: null,
    });

  // 1 scroll and 6 turns on a detail page do not fire panic banners
  const calmCtx = await mkCtx({ consecutive_scrolls: 1, turns_on_same_path: 6, stagnant_count: 0 });
  assert.ok(!calmCtx.currentTurnPrompt.includes('[SCROLL LIMIT REACHED'));
  assert.ok(!calmCtx.currentTurnPrompt.includes('[SAME-PAGE PROGRESS CHECK'));

  // 2 scrolls, 8 turns, and 2 stagnant turns nudge switching to read_page / changing method — never blindly abandoning site
  const nudgeCtx = await mkCtx({ consecutive_scrolls: 2, turns_on_same_path: 8, stagnant_count: 2 });
  assert.ok(nudgeCtx.currentTurnPrompt.includes('[SCROLL LIMIT REACHED — 2 CONSECUTIVE SCROLLS]'));
  assert.ok(nudgeCtx.currentTurnPrompt.includes('read_page({ part: 1 })'));
  assert.ok(!nudgeCtx.currentTurnPrompt.includes('PIVOT to a better site'));
  assert.ok(nudgeCtx.currentTurnPrompt.includes('[CHANGE APPROACH — 2 CONSECUTIVE TURNS WITHOUT PROGRESS'));
  assert.ok(!nudgeCtx.currentTurnPrompt.includes('[ROUTE PIVOT ALERT'));
  assert.ok(nudgeCtx.currentTurnPrompt.includes('[SAME-PAGE PROGRESS CHECK — 8 TURNS ON THIS URL'));
  assert.ok(!nudgeCtx.currentTurnPrompt.includes('PIVOT to an alternate website'));
});

test('Prompt URL formatter strips tracking clutter, eliminates active-tab duplication, and preserves provenance matching', async () => {
  const rawAmazonUrl =
    'https://www.amazon.sg/RK-ROYAL-KLUDGE-R75-Mechanical/dp/B0CJ2LXNFN/ref=sr_1_1?dib=eyJ2IjoiMSJ9.' +
    'x'.repeat(280) +
    '&dib_tag=se&keywords=hot%2Bswappable%2Bmechanical%2Bkeyboard&qid=1798203087&sr=8-1&th=1';
  const rawGoogleUrl =
    'https://www.google.com/search?q=hot+swappable+keyboard&sca_esv=abc123&ei=xyz&ved=0ahUKEw&uact=5&oq=hot&gs_lcrp=longblob';

  const cleanAmazon = formatPromptUrl(rawAmazonUrl);
  assert.equal(
    cleanAmazon,
    'https://www.amazon.sg/RK-ROYAL-KLUDGE-R75-Mechanical/dp/B0CJ2LXNFN?keywords=hot%2Bswappable%2Bmechanical%2Bkeyboard&th=1'
  );
  assert.ok(!cleanAmazon.includes('dib='));
  assert.ok(!cleanAmazon.includes('qid='));
  assert.ok(!cleanAmazon.includes('/ref=sr_1_1'));

  const cleanGoogle = formatPromptUrl(rawGoogleUrl);
  assert.equal(cleanGoogle, 'https://www.google.com/search?q=hot+swappable+keyboard');

  // Navigating to the cleaned URL shown in the prompt still passes provenance checks against raw observedUrls
  assert.equal(
    validateNavigationUrlProvenance(cleanAmazon, {
      observedUrls: [rawAmazonUrl],
    }).allowed,
    true
  );

  const ctx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: rawAmazonUrl,
      title: 'RK ROYAL KLUDGE R75',
      activeTabId: 'tab-1',
      tabs: [
        { id: 'tab-1', title: 'RK ROYAL KLUDGE R75', url: rawAmazonUrl },
        { id: 'tab-2', title: 'Google', url: rawGoogleUrl },
      ],
      accessibilityTree: 'heading [1] "RK R75"',
    },
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: {
      title: 'Find keyboard',
      summary: 'Check RK R75',
      approach: '',
      status: 'processing',
      recent_observations: [
        { url: rawGoogleUrl, title: 'Google Search', text: 'Search results', sig: 's1' },
      ],
    },
    agent_memory: null,
  });

  assert.ok(ctx.currentTurnPrompt.includes(`- Current URL: ${cleanAmazon}`));
  assert.ok(ctx.currentTurnPrompt.includes('* tab_id="tab-1" [ACTIVE] (1/2) (current page above)'));
  assert.ok(ctx.currentTurnPrompt.includes(`* tab_id="tab-2" [BACKGROUND] (2/2) | "Google" | ${cleanGoogle}`));
  assert.ok(ctx.currentTurnPrompt.includes(`"Google Search" | ${cleanGoogle}`));
  assert.ok(!ctx.currentTurnPrompt.includes('dib=eyJ2'));
  assert.ok(!ctx.currentTurnPrompt.includes('sca_esv='));
});

test('Required indexed agent_memory supports add_info, update_info, del_info, {} no-op, stable IDs, and protected failed_routes', async () => {
  const initial = normalizeAndBoundAgentMemory({
    entries: [
      { id: 1, text: 'YUNZII C75 | S$64.95 | 4.8 stars' },
      { id: 2, text: 'Verify return policy' },
    ],
    failed_routes: [{ route: 'blocked.example.com', reason: '403 Forbidden' }],
  });

  // 1. {} no-op leaves entries, next_id, and failed_routes untouched
  const noOp = normalizeAgentDecision({
    llmResult: {
      parsed: {
        action: { type: 'scroll', direction: 'down', amount: 600, summary: 'Scroll down' },
        agent_memory: {},
        should_call_myself: true,
        task_status: 'processing',
      },
    },
    active_task: { title: 'Find keyboard', summary: 'Check YUNZII C75', approach: 'Inspect specs', status: 'processing' },
    agent_memory: initial.memory,
    incomingMemoryState: initial,
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
    preAccessibilityTree: 'heading [1] "YUNZII C75"',
    currentUrl: 'https://www.amazon.sg/dp/B0FLX2HTML',
  });
  assert.deepEqual(noOp.decision.agent_memory, initial.memory);

  // 2. add_info + update_info + del_info keep stable non-shifting IDs and protect failed_routes
  const edited = mergeAgentMemoryPatch(initial, {
    add_info: [
      'In the box: 2.4G Dongle, Extra Keycaps, Puller, USB Cable, Manual',
      'Return policy: Change of mind until Jan 31, 2027',
    ],
    update_info: [{ id: 1, text: 'YUNZII C75 | S$64.95 | 4.8 stars (499 reviews) | Pink Milk V2' }],
    del_info: [2],
  });
  assert.equal(edited.memory.failed_routes[0].route, 'blocked.example.com');
  assert.deepEqual(edited.memory.entries, [
    { id: 1, text: 'YUNZII C75 | S$64.95 | 4.8 stars (499 reviews) | Pink Milk V2' },
    { id: 3, text: 'In the box: 2.4G Dongle, Extra Keycaps, Puller, USB Cable, Manual' },
    { id: 4, text: 'Return policy: Change of mind until Jan 31, 2027' },
  ]);
  assert.equal(edited.memory.next_id, 5);

  // Subsequent add_info allocates next_id=5 without reusing deleted id=2
  const addedAgain = mergeAgentMemoryPatch(edited, {
    add_info: ['Verdict: Buy — meets under-$80 & 4.3+ rating'],
  });
  assert.equal(addedAgain.memory.entries[addedAgain.memory.entries.length - 1].id, 5);

  // 3. System prompt & responseSchema require agent_memory and distinguish durable facts from UI chatter
  const sys = buildSystemInstruction(false, false, false);
  assert.ok(!sys.includes('Required keys ONLY'));
  assert.ok(sys.includes('REQUIRED FIELD'));
  assert.ok(sys.includes('What to Save vs. Skip'));
  assert.ok(sys.includes('add_info'));
  assert.ok(sys.includes('update_info'));
  assert.ok(sys.includes('del_info'));
  assert.ok(sys.includes('failed_routes'));

  const schema = buildAgentResponseSchema(false, false, false);
  assert.ok(schema.required.includes('agent_memory'));
  assert.ok(schema.properties.agent_memory.properties.add_info);
  assert.ok(schema.properties.agent_memory.properties.update_info);
  assert.ok(schema.properties.agent_memory.properties.del_info);
  assert.ok(schema.properties.agent_memory.properties.failed_routes);

  // 4. Empty memory triggers reminders at >=3 history turns; populated memory renders compact [id] lines and clears reminder
  const history3 = [
    { role: 'user', text: 'Find keyboard' },
    { role: 'agent', action: { type: 'click', target: 'el-1', summary: 'Open' }, task_status: 'processing', should_call_myself: true },
    { role: 'agent', action: { type: 'scroll', direction: 'down', summary: 'Scroll' }, task_status: 'processing', should_call_myself: true },
  ];
  const emptyMemCtx = await buildAgentTurnContext({
    history: history3,
    currentLiveState: {
      url: 'https://www.amazon.sg/dp/B0FLX2HTML',
      title: 'YUNZII C75',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'YUNZII C75', url: 'https://www.amazon.sg/dp/B0FLX2HTML' }],
      accessibilityTree: 'heading [1] "YUNZII C75"',
    },
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: { title: 'Find keyboard', summary: 'Check specs', approach: '', status: 'processing' },
    agent_memory: null,
  });
  assert.ok(emptyMemCtx.currentTurnPrompt.includes('[MEMORY EMPTY — SAVE FINDINGS NOW]'));
  assert.ok(emptyMemCtx.currentTurnPrompt.includes('[MEMORY CHECK]: Memory is still EMPTY'));

  const populatedMemCtx = await buildAgentTurnContext({
    history: history3,
    currentLiveState: {
      url: 'https://www.amazon.sg/dp/B0FLX2HTML',
      title: 'YUNZII C75',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'YUNZII C75', url: 'https://www.amazon.sg/dp/B0FLX2HTML' }],
      accessibilityTree: 'heading [1] "YUNZII C75"',
    },
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: { title: 'Find keyboard', summary: 'Check specs', approach: '', status: 'processing' },
    agent_memory: addedAgain.memory,
  });
  assert.ok(populatedMemCtx.currentTurnPrompt.includes('[1] YUNZII C75 | S$64.95 | 4.8 stars (499 reviews) | Pink Milk V2'));
  assert.ok(populatedMemCtx.currentTurnPrompt.includes('[3] In the box: 2.4G Dongle, Extra Keycaps, Puller, USB Cable, Manual'));
  assert.ok(!populatedMemCtx.currentTurnPrompt.includes('[MEMORY EMPTY — SAVE FINDINGS NOW]'));
  assert.ok(!populatedMemCtx.currentTurnPrompt.includes('[MEMORY CHECK]: Memory is still EMPTY'));

  // 5. Turn-1 "Task: ..." echo entry does NOT silence empty-memory reminder
  const echoOnlyCtx = await buildAgentTurnContext({
    history: history3,
    currentLiveState: {
      url: 'https://www.amazon.sg/dp/B0FLX2HTML',
      title: 'YUNZII C75',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'YUNZII C75', url: 'https://www.amazon.sg/dp/B0FLX2HTML' }],
      accessibilityTree: 'heading [1] "YUNZII C75"',
    },
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: { title: 'Find keyboard', summary: 'Check specs', approach: '', status: 'processing' },
    agent_memory: { entries: [{ id: 1, text: 'Task: Find keyboard under $80 on Amazon' }], next_id: 2, failed_routes: [] },
  });
  assert.ok(echoOnlyCtx.currentTurnPrompt.includes('[MEMORY EMPTY — SAVE FINDINGS NOW]'));
  assert.ok(echoOnlyCtx.currentTurnPrompt.includes('[MEMORY CHECK]: Memory is still EMPTY'));

  // 6. Assistant chat history always serializes agent_memory ({} if unchanged) so model never drops it on Turn 2+
  const deltaDecision = normalizeAgentDecision({
    llmResult: {
      parsed: {
        action: {
          type: 'scroll',
          direction: 'down',
          summary: 'Scroll to specs',
          agent_memory: { add_info: ['RK R75 | S$72 | 4.5 stars'] },
        },
        should_call_myself: true,
        task_status: 'processing',
      },
    },
    active_task: { title: 'Find keyboard', summary: 'Check specs', approach: '', status: 'processing' },
    agent_memory: null,
    incomingMemoryState: normalizeAndBoundAgentMemory(null),
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
  });
  assert.deepEqual(deltaDecision.decision.agent_memory_delta, { add_info: ['RK R75 | S$72 | 4.5 stars'] });
  assert.equal(deltaDecision.decision.agent_memory.entries[0].text, 'RK R75 | S$72 | 4.5 stars');

  const histCtx = await buildAgentTurnContext({
    history: [
      {
        role: 'agent',
        action: deltaDecision.decision.action,
        agent_memory_delta: deltaDecision.decision.agent_memory_delta,
        task_status: 'processing',
        should_call_myself: true,
      },
      {
        role: 'agent',
        action: { type: 'scroll', direction: 'down', summary: 'Scroll more' },
        task_status: 'processing',
        should_call_myself: true,
      },
    ],
    currentLiveState: {
      url: 'https://www.amazon.sg/dp/B0FLX2HTML',
      title: 'RK R75',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'RK R75', url: 'https://www.amazon.sg/dp/B0FLX2HTML' }],
      accessibilityTree: 'heading [1] "RK R75"',
    },
    isChromium: true,
    visionAvailable: false,
    customThoughtEnabled: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: deltaDecision.decision.task,
    agent_memory: deltaDecision.decision.agent_memory,
  });
  assert.deepEqual(JSON.parse(histCtx.llmMessages[0].text).agent_memory, { add_info: ['RK R75 | S$72 | 4.5 stars'] });
  assert.deepEqual(JSON.parse(histCtx.llmMessages[1].text).agent_memory, {});

  // 7. jsonParser promotes nested action.agent_memory and throws retryable error when required agent_memory is omitted
  const promoted = parseModelJsonResponse(
    JSON.stringify({
      action: { type: 'scroll', direction: 'down', summary: 'Down', agent_memory: { add_info: ['Promoted note'] } },
      should_call_myself: true,
      task_status: 'processing',
    }),
    { requireActionObject: true, requireAgentMemory: true }
  );
  assert.deepEqual(promoted.agent_memory, { add_info: ['Promoted note'] });
  assert.equal(promoted.action.agent_memory, undefined);

  let missingMemErr: any = null;
  try {
    parseModelJsonResponse(
      JSON.stringify({
        action: { type: 'scroll', direction: 'down', summary: 'Down' },
        should_call_myself: true,
        task_status: 'processing',
      }),
      { requireActionObject: true, requireAgentMemory: true }
    );
  } catch (err) {
    missingMemErr = err;
  }
  assert.ok(missingMemErr);
  assert.equal(missingMemErr.retryable, true);
  assert.ok(buildRetryFeedbackMessage(1, 3, missingMemErr, { includeThought: false }).includes('REQUIRED top-level "agent_memory"'));
});

test('read_page is first-class, preserves full chunked receipts, tracks read parts sequentially, and flags duplicate reads', async () => {
  // 1. Action normalization maps aliases to read_page
  assert.equal(normalizeActionType('read_page'), 'read_page');
  assert.equal(normalizeActionType('read'), 'read_page');
  assert.equal(normalizeActionType('read_chunk'), 'read_page');
  assert.equal(normalizeActionType('read_full_page'), 'read_page');
  assert.equal(normalizeActionType('page_text'), 'read_page');
  assert.equal(normalizeActionType('next_part'), 'read_page');

  // 2. Prompt & schema advertise read_page with numeric part field (no find_text/scroll_to_text)
  const sys = buildSystemInstruction(false, false, false);
  assert.ok(sys.includes('- read_page [CHUNKED FULL-PAGE READER — READ-ONLY, NO CLICK IDs]:'));
  assert.ok(!sys.includes('find_text'));
  assert.ok(!sys.includes('scroll_to_text'));
  const schema = buildAgentResponseSchema(false, false);
  assert.ok(schema.properties.action.properties.part?.description?.includes('read_page'));
  assert.ok(!schema.properties.action.properties.text.description.includes('find_text'));

  const tallState = {
    url: 'https://example.com/item/1',
    title: 'Product',
    activeTabId: 'tab-1',
    tabs: [{ id: 'tab-1', title: 'Product', url: 'https://example.com/item/1' }],
    accessibilityTree: 'heading [1] "Sample Item"',
    scrollProgress: { percent: 0, scrollY: 0, maxScrollY: 4200, canScrollDown: true, canScrollUp: false, atBottom: false },
  };
  const beforeReadCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: tallState,
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: { title: 'Check item', summary: 'Verify details', approach: '', status: 'processing' },
    agent_memory: null,
  });
  assert.ok(beforeReadCtx.currentTurnPrompt.includes('LONG PAGE — USE read_page({ part: 1 }) IF NEEDED'));
  assert.ok(beforeReadCtx.currentTurnPrompt.includes('[TIP — READ FULL PAGE IN CHUNKS]'));

  const midReadCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: tallState,
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: {
      title: 'Check item',
      summary: 'Verify details',
      approach: '',
      status: 'processing',
      last_path_key: 'https://example.com/item/1',
      read_page_parts: [1],
      read_page_total: 3,
    },
    agent_memory: null,
  });
  assert.ok(midReadCtx.currentTurnPrompt.includes('Already read part(s) 1 of 3'));
  assert.ok(midReadCtx.currentTurnPrompt.includes('read_page({ part: 2 })'));

  const doneReadCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: tallState,
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: {
      title: 'Check item',
      summary: 'Verify details',
      approach: '',
      status: 'processing',
      last_path_key: 'https://example.com/item/1',
      read_page_parts: [1, 2, 3],
      read_page_total: 3,
    },
    agent_memory: null,
  });
  assert.ok(doneReadCtx.currentTurnPrompt.includes('FULL PAGE ALREADY READ (3/3 parts)'));

  const scrollLimitCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: tallState,
    isChromium: false,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: {
      title: 'Check item',
      summary: 'Verify details',
      approach: '',
      status: 'processing',
      consecutive_scrolls: 2,
    },
    agent_memory: null,
  });
  assert.ok(scrollLimitCtx.currentTurnPrompt.includes('[SCROLL LIMIT REACHED — 2 CONSECUTIVE SCROLLS]'));
  assert.ok(scrollLimitCtx.currentTurnPrompt.includes('read_page({ part: 1 })'));

  // 3. Action receipt preserves long read_page chunks (>5000 chars, up to 7200)
  const chunkBody =
    'READ_PAGE PART 1/3 (~0%-33% down) — clean read-only text:\n' +
    'sample detail line '.repeat(260) +
    '\n[PART 1/3 COMPLETE — Call read_page({ part: 2 })]';
  assert.ok(chunkBody.length > 4800 && chunkBody.length < 7000);

  const readReceipt = buildActionReceipt(
    { type: 'read_page', part: 1, summary: 'Read part 1' },
    { url: 'https://example.com/item/1', accessibilityTree: '- [el-1] button "Buy"' },
    {
      failed: false,
      executionResult: { success: true, changed: true, part: 1, totalParts: 3, isFinalPart: false, message: chunkBody },
      updatedBrowserState: { url: 'https://example.com/item/1', accessibilityTree: '- [el-1] button "Buy"' },
    }
  );
  assert.equal(readReceipt.tag, 'CONFIRMED_UPDATE');
  assert.ok(readReceipt.summary.length > 4800);
  assert.ok(readReceipt.summary.includes('[PART 1/3 COMPLETE'));

  // 4. Executor wires read_page part number (defaults to 1)
  const recorded: any[] = [];
  const fakeState = { activeTabId: 'tab-1', tabs: [], url: 'https://example.com/item/1', title: 'P', accessibilityTree: '- [el-1] button "Buy"' };
  const fakeMgr = {
    readPage: async (part: any, opts?: any) => {
      recorded.push({ part, opts });
      return { success: true, changed: true, part: part || 1, totalParts: 3, isFinalPart: false, message: 'ok', state: fakeState };
    },
    getState: async () => fakeState,
  };
  await executeBrowserAction(fakeMgr, { type: 'read_page', part: 2, summary: 'Read part 2' }, fakeState);
  await executeBrowserAction(fakeMgr, { type: 'read_page', summary: 'Read default' }, fakeState);
  assert.deepEqual(recorded, [
    { part: 2, opts: undefined },
    { part: 1, opts: undefined },
  ]);

  // 5. Repeat keys distinguish read_page parts; unread part resets stagnant_count & consecutive_scrolls, duplicate part increments stagnant_count
  assert.equal(buildSemanticRepeatKey({ type: 'read_page', part: 1 }, ''), 'read_page:part=1');
  assert.notEqual(
    buildSemanticRepeatKey({ type: 'read_page', part: 1 }, ''),
    buildSemanticRepeatKey({ type: 'read_page', part: 2 }, '')
  );
  assert.equal(buildBrainActionKey({ type: 'read_page', part: 3 }, ''), 'read_page:part=3');

  const unreadDecision: any = {
    action: { type: 'read_page', part: 1, summary: 'Read part 1' },
    task: { title: 'Check item', summary: 'Verify details', approach: '', status: 'processing' },
    task_status: 'processing',
    agent_memory: { entries: [], next_id: 1, failed_routes: [] },
  };
  updateTaskProgressAndCaptureFailedRoutes({
    decision: unreadDecision,
    active_task: { consecutive_scrolls: 2, stagnant_count: 2 },
    actionTypeFinal: 'read_page',
    execOutcome: {
      failed: false,
      executionResult: { success: true, changed: true, part: 1, totalParts: 3, isFinalPart: false, message: chunkBody },
      updatedBrowserState: { url: 'https://example.com/item/1', activeTabId: 'tab-1', accessibilityTree: '- [el-1] button "Buy"' },
    },
    actionReceipt: readReceipt,
    currentLiveState: { accessibilityTree: '- [el-1] button "Buy"' },
    currentUrl: 'https://example.com/item/1',
    currentTitle: 'Product',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.com/item/1',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 1,
    prevStagnantCount: 2,
    prevConsecutiveScrolls: 2,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(unreadDecision.task.consecutive_scrolls, 0);
  assert.equal(unreadDecision.task.stagnant_count, 0);
  assert.deepEqual(unreadDecision.task.read_page_parts, [1]);
  assert.equal(unreadDecision.task.read_page_total, 3);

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
      failed: false,
      executionResult: { success: true, changed: true, part: 1, totalParts: 3, isFinalPart: false, message: chunkBody },
      updatedBrowserState: { url: 'https://example.com/item/1', activeTabId: 'tab-1', accessibilityTree: '- [el-1] button "Buy"' },
    },
    actionReceipt: readReceipt,
    currentLiveState: { accessibilityTree: '- [el-1] button "Buy"' },
    currentUrl: 'https://example.com/item/1',
    currentTitle: 'Product',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.com/item/1',
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: false,
    prevSamePathTurns: 2,
    prevStagnantCount: 0,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(dupDecision.task.stagnant_count, 1);
  assert.ok(dupDecision.task.attempted_action_keys.includes('read_page:part=1'));
});
