import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { WebSocket } from 'ws';

import {
  buildActionReceipt,
  parseAxtSnapshot,
  validateNavigationUrlProvenance,
} from '../actionVerification.ts';
import {
  createCoreAuthMiddleware,
  getCoreAuthConfig,
  isAllowedOrigin,
  signCoreJwt,
  verifyCoreJwt,
} from '../coreAuth.ts';
import {
  beginAgentTask,
  getActivityStatus,
  markActivity,
} from '../coreActivity.ts';
import {
  AGENT_MEMORY_LIMITS,
  extractNormalizedHost,
  findMatchingFailedRoute,
  normalizeAndBoundAgentMemory,
} from '../server/agent/memory.ts';
import { executeBrowserAction, resolveRequestedTabId } from '../server/agent/actionExecutor.ts';
import {
  buildAgentResponseSchema,
  buildAgentTurnContext,
  buildSystemInstruction,
} from '../server/agent/promptBuilder.ts';
import {
  buildBrainActionKey,
  buildSemanticRepeatKey,
  normalizeAgentDecision,
  updateTaskProgressAndCaptureFailedRoutes,
} from '../server/agent/decisionGuardrails.ts';
import { extractNativeAccessibilityTree, findPriorityOverlayRootIds } from '../chromium/nativeAxExtractor.ts';
import { transformSync as esbuildTransformSync } from 'esbuild';
import { parseAst } from 'vite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LlmDiagnosticError,
  LlmGateway,
  ThinkAndJsonStreamParser,
  parseModelJsonResponse,
} from '../llmProvider.ts';
import {
  buildEndpointUrls,
  resolveReasoningParams,
} from '../llm/openaiAdapter.ts';
import {
  applyPersistedConfigToSettings,
  createDefaultCustomSettingsFromEnv,
  savePersistedCustomSettings,
} from '../llm/configStore.ts';
import {
  isNoisyAdFrameUrl,
  normalizeKeyboardShortcut,
  normalizeObservedUrl,
  normalizeTargetId,
  quadToBox,
  recordObservedUrlToSet,
} from '../chromium/runtimeUtils.ts';
import { classifyUiProfile } from '../chromium/uiClassifier.ts';
import { buildStealthInitScript, getStealthProfile } from '../chromium/stealth.ts';
import { resolveUrlFromRef } from '../chromium/cdpHelpers.ts';
import { coalesceManualEventIntoQueue, type ManualInputEvent } from '../chromium/manualInput.ts';
import { AgentRunManager } from '../server/agent/runManager.ts';
import { createAgentRouter } from '../server/routes/agentRoutes.ts';
import { attachAgentWebSocket, AGENT_WS_HEARTBEAT_MS } from '../server/ws/agentWs.ts';
import { createSystemRouter } from '../server/routes/systemRoutes.ts';
import {
  DEFAULT_MAX_LOG_FILE_BYTES,
  configureServerLogFile,
  installServerLogCapture,
} from '../server/logBuffer.ts';
import * as contracts from '../contracts/index.ts';

test('URL provenance blocks unverified deep paths and dangerous schemes while allowing roots & observed URLs', () => {
  const jsBlocked = validateNavigationUrlProvenance('javascript:alert(1)', {});
  assert.equal(jsBlocked.allowed, false);

  const fileBlocked = validateNavigationUrlProvenance('file:///etc/passwd', {});
  assert.equal(fileBlocked.allowed, false);

  const rootAllowed = validateNavigationUrlProvenance('https://example.com/', {});
  assert.equal(rootAllowed.allowed, true);

  const guessedDeepPath = validateNavigationUrlProvenance('https://example.com/products/secret-item?id=99', {
    userPrompt: 'Search example.com for widgets',
  });
  assert.equal(guessedDeepPath.allowed, false);
  assert.equal(guessedDeepPath.suggestedRoot, 'https://example.com/');

  const observedAllowed = validateNavigationUrlProvenance('https://example.com/products/item-1?utm_source=nav', {
    observedUrls: ['https://example.com/products/item-1'],
  });
  assert.equal(observedAllowed.allowed, true);
});

test('AXT receipt builder detects confirmed updates, combobox popups, and reverted fields', () => {
  const preTree = '- [el-1] combobox "City" (value: "") [focused: true] @ (120, 200)';
  const popupTree = [
    '- [el-1] combobox "City" (value: "San") [expanded: true, focused: true] @ (120, 200)',
    '- [el-2] option "San Francisco" @ (120, 240)',
  ].join('\n');

  const snap = parseAxtSnapshot(popupTree);
  assert.equal(snap.options.length, 1);
  assert.equal(snap.expandedComboboxes.length, 1);

  const popupReceipt = buildActionReceipt(
    { type: 'type', target: 'el-1', value: 'San', submit: false, summary: 'Type San' },
    { url: 'https://example.com', accessibilityTree: preTree },
    {
      failed: false,
      executionResult: { beforeValue: '', afterValue: 'San', popupOpen: true },
      updatedBrowserState: { url: 'https://example.com', accessibilityTree: popupTree },
    }
  );
  assert.equal(popupReceipt.tag, 'POPUP_OPENED_UNCONFIRMED');

  const revertedReceipt = buildActionReceipt(
    { type: 'type', target: 'el-1', value: 'San', submit: true, summary: 'Type San' },
    { url: 'https://example.com', accessibilityTree: preTree },
    {
      failed: false,
      executionResult: { beforeValue: '', afterValue: '', reverted: true },
      updatedBrowserState: { url: 'https://example.com', accessibilityTree: preTree },
    }
  );
  assert.equal(revertedReceipt.tag, 'REVERTED_OR_UNCHANGED');
});

test('Core auth signs/verifies HS256 JWTs, normalizes origins, and fails closed without secret', async () => {
  const prevRequire = process.env.REQUIRE_CORE_AUTH;
  const prevSecret = process.env.CORE_SIGNING_SECRET;
  const prevOrigins = process.env.ALLOWED_FRAME_ORIGINS;

  try {
    process.env.REQUIRE_CORE_AUTH = 'true';
    process.env.CORE_SIGNING_SECRET = '';
    process.env.ALLOWED_FRAME_ORIGINS = 'https://app.example.com/, http://localhost:3000/ ';

    const cfg = getCoreAuthConfig();
    assert.equal(cfg.requireAuth, true);
    assert.deepEqual(cfg.allowedOrigins, ['https://app.example.com', 'http://localhost:3000']);
    assert.equal(isAllowedOrigin('https://app.example.com', cfg.allowedOrigins), true);
    assert.equal(isAllowedOrigin('https://evil.example.com', cfg.allowedOrigins), false);

    const appFailClosed = express();
    appFailClosed.use(createCoreAuthMiddleware());
    appFailClosed.get('/api/health', (_req, res) => res.json({ ok: true }));
    appFailClosed.get('/api/activity', (_req, res) => res.json({ ok: true }));

    const srv1 = http.createServer(appFailClosed);
    await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', resolve));
    const port1 = (srv1.address() as any).port;
    try {
      const health = await fetch(`http://127.0.0.1:${port1}/api/health`);
      assert.equal(health.status, 200);
      const blocked = await fetch(`http://127.0.0.1:${port1}/api/activity`);
      assert.equal(blocked.status, 503);
    } finally {
      srv1.close();
    }

    const secret = 'unit-test-core-signing-secret-0123456789';
    process.env.CORE_SIGNING_SECRET = secret;
    const token = signCoreJwt({ sub: 'tester' }, secret, 60);
    assert.equal(verifyCoreJwt(token, secret)?.sub, 'tester');
    assert.equal(verifyCoreJwt(`${token}tampered`, secret), null);
    assert.equal(verifyCoreJwt(token, 'wrong-secret'), null);

    const srv2 = http.createServer(appFailClosed);
    await new Promise<void>((resolve) => srv2.listen(0, '127.0.0.1', resolve));
    const port2 = (srv2.address() as any).port;
    try {
      const unauth = await fetch(`http://127.0.0.1:${port2}/api/activity`);
      assert.equal(unauth.status, 401);
      const authed = await fetch(`http://127.0.0.1:${port2}/api/activity`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authed.status, 200);
    } finally {
      srv2.close();
    }
  } finally {
    if (prevRequire === undefined) delete process.env.REQUIRE_CORE_AUTH;
    else process.env.REQUIRE_CORE_AUTH = prevRequire;
    if (prevSecret === undefined) delete process.env.CORE_SIGNING_SECRET;
    else process.env.CORE_SIGNING_SECRET = prevSecret;
    if (prevOrigins === undefined) delete process.env.ALLOWED_FRAME_ORIGINS;
    else process.env.ALLOWED_FRAME_ORIGINS = prevOrigins;
  }
});

test('Activity tracker marks tasks busy idempotently and resets idle clock after VM snapshot freeze', () => {
  const realNow = Date.now;
  try {
    const t0 = realNow();
    markActivity(t0);
    const end = beginAgentTask();
    assert.equal(getActivityStatus().busy, true);
    assert.equal(getActivityStatus().activeTasks, 1);
    assert.equal(getActivityStatus().idleMs, 0);
    end();
    end();
    assert.equal(getActivityStatus().busy, false);
    assert.equal(getActivityStatus().activeTasks, 0);

    markActivity(t0);
    Date.now = () => t0 + 20 * 60 * 1000;
    const resumed = getActivityStatus();
    assert.equal(resumed.resumedFromFreeze, true);
    assert.equal(resumed.idleMs, 0);
  } finally {
    Date.now = realNow;
    markActivity(realNow());
  }
});

test('Agent memory normalizes hosts, preserves failed_routes within char budget, and enforces failed-route blocks', () => {
  assert.equal(extractNormalizedHost('https://www.Example.COM/path?x=1'), 'example.com');
  assert.equal(extractNormalizedHost('javascript:alert(1)'), '');

  const oversizedNotes = Array.from({ length: 20 }, (_, i) => `Note ${i}: ${'x'.repeat(280)}`);
  const normalized = normalizeAndBoundAgentMemory({
    scratchpad: 'Line 1\nLine 2',
    working_notes: oversizedNotes,
    facts: [{ key: 'budget', value: '$500' }],
    failed_routes: [{ route: 'https://www.blocked-site.com/gate', reason: '403 Forbidden' }],
  });

  assert.ok(normalized.stats.totalChars <= AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS);
  assert.equal(normalized.memory.failed_routes.length, 1);
  assert.equal(normalized.memory.failed_routes[0].route, 'blocked-site.com');
  assert.ok(normalized.stats.trimmedCount > 0);

  const blocked = findMatchingFailedRoute(
    'https://sub.blocked-site.com/deals',
    normalized.memory.failed_routes,
    'Find laptops anywhere',
    true
  );
  assert.equal(blocked?.route, 'blocked-site.com');

  const explicitOverride = findMatchingFailedRoute(
    'https://blocked-site.com/',
    normalized.memory.failed_routes,
    'Please check blocked-site.com specifically',
    false
  );
  assert.equal(explicitOverride, null);
});

test('Tab resolver matches exact IDs, bracketed IDs, numeric indices, and summary tokens', () => {
  const preState = {
    activeTabId: 'tab-1',
    tabs: [
      { id: 'tab-1', title: 'Google Search', url: 'https://www.google.com/' },
      { id: 'tab-2', title: 'Notion Workspace Pricing', url: 'https://www.notion.so/pricing' },
    ],
  };

  assert.equal(resolveRequestedTabId({ tab_id: '[tab-2]' }, preState), 'tab-2');
  assert.equal(resolveRequestedTabId({ target: '2' }, preState), 'tab-2');
  assert.equal(
    resolveRequestedTabId({ type: 'switch_tab', summary: 'Switch back to Notion pricing tab' }, preState),
    'tab-2'
  );
  assert.equal(resolveRequestedTabId({ tab_id: 'tab-99' }, preState), null);
});

test('Prompt builder and decision guardrails preserve vision schema rules and stagnation tracking', () => {
  const sysTextOnly = buildSystemInstruction(false);
  assert.ok(sysTextOnly.includes("Do NOT call 'request_screenshot'"));
  const schemaNative = buildAgentResponseSchema(true);
  assert.ok(!schemaNative.required.includes('thought'));
  const schemaStandard = buildAgentResponseSchema(false);
  assert.ok(schemaStandard.required.includes('thought'));

  const mem = normalizeAndBoundAgentMemory(null);
  const normalized = normalizeAgentDecision({
    llmResult: {
      parsed: {
        agent_text: 'Clicking next button',
        action: { type: 'click', target: 'el-4', summary: 'Click Next' },
        task_status: 'processing',
        should_call_myself: true,
        task: { title: 'Test', summary: 'Test', approach: 'Test', status: 'processing' },
      },
    },
    active_task: null,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: true,
    hasScreenshot: false,
  });
  assert.equal(normalized.actionTypeFinal, 'click');
  assert.equal(normalized.decision.should_call_myself, true);

  updateTaskProgressAndCaptureFailedRoutes({
    decision: normalized.decision,
    active_task: { last_action_key: 'click:el-4:"Next"', stagnant_count: 1 },
    actionTypeFinal: normalized.actionTypeFinal,
    execOutcome: {
      executionResult: { success: true },
      updatedBrowserState: {
        url: 'https://example.com/step1',
        activeTabId: 'tab-1',
        accessibilityTree: '- [el-4] button "Next" @ (100, 100)',
      },
      failed: false,
    },
    currentLiveState: {
      url: 'https://example.com/step1',
      activeTabId: 'tab-1',
      accessibilityTree: '- [el-4] button "Next" @ (100, 100)',
    },
    currentUrl: 'https://example.com/step1',
    currentTitle: 'Step 1',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.com/step1',
    pageTextDigest: 'Step 1 content',
    totalPageChars: 14,
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: true,
    prevSamePathTurns: 1,
    prevStagnantCount: 1,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(normalized.decision.task.stagnant_count, 2);
  assert.ok(normalized.decision.task.attempted_action_keys.includes('click:el-4:"Next"'));
});

test('LLM JSON parser strips think tags/fences and classifies truncated or invalid outputs', () => {
  const parsed = parseModelJsonResponse(
    '<think>checking button</think>\n```json\n{"thought":"ok","action":{"type":"click","target":"el-1","summary":"Click"}}\n```',
    { requireActionObject: true }
  );
  assert.equal(parsed.action.type, 'click');
  assert.equal(parsed.action.target, 'el-1');

  assert.throws(
    () => parseModelJsonResponse('<think>only reasoning</think>', { requireActionObject: true }),
    (err: unknown) => err instanceof LlmDiagnosticError && err.category === 'INFERENCE_EMPTY_RESPONSE'
  );

  assert.throws(
    () => parseModelJsonResponse('{"action":{"type":"click"', { finishReason: 'length' }),
    (err: unknown) => err instanceof LlmDiagnosticError && err.category === 'INFERENCE_TRUNCATED_LENGTH'
  );

  assert.throws(
    () => parseModelJsonResponse('{"thought":"missing action"}', { requireActionObject: true }),
    (err: unknown) => err instanceof LlmDiagnosticError && err.category === 'INFERENCE_INVALID_JSON'
  );
});

test('ThinkAndJsonStreamParser streams <think> tags, JSON thought, and decoded agent_text across partial chunks', () => {
  const events: Array<{ kind: string; text: string }> = [];
  const parser = new ThinkAndJsonStreamParser({
    onDelta: (d) => events.push(d),
    emitJsonThought: true,
  });

  parser.push('<thi');
  parser.push('nk>plan step 1</thi');
  parser.push('nk>{"thought":"ignored after think","agent_text":"Hello\\nWorld\\u0021","action":{"type":"wait"}}');
  parser.flush();

  const thinkingText = events.filter((e) => e.kind === 'thinking').map((e) => e.text).join('');
  const agentText = events.filter((e) => e.kind === 'agent_text').map((e) => e.text).join('');
  assert.equal(thinkingText, 'plan step 1');
  assert.equal(agentText, 'Hello\nWorld!');
});

test('OpenAI adapter builds endpoint URLs, resolves reasoning formats, and isolates config persistence from secrets', () => {
  assert.deepEqual(buildEndpointUrls('https://api.example.com'), [
    'https://api.example.com/v1/chat/completions',
    'https://api.example.com/chat/completions',
  ]);
  assert.deepEqual(buildEndpointUrls('https://openrouter.ai/api/v1'), [
    'https://openrouter.ai/api/v1/chat/completions',
  ]);
  assert.throws(() => buildEndpointUrls('ftp://invalid.example.com'), LlmDiagnosticError);

  const settings = createDefaultCustomSettingsFromEnv();
  settings.supportsReasoning = true;
  settings.reasoningMode = 'medium';
  settings.reasoningParamFormat = 'auto';
  assert.deepEqual(resolveReasoningParams(settings, 'https://openrouter.ai/api/v1/chat/completions'), {
    reasoning: { effort: 'medium' },
  });
  assert.deepEqual(resolveReasoningParams(settings, 'http://127.0.0.1:8000/v1/chat/completions'), {
    chat_template_kwargs: { enable_thinking: true },
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-cfg-test-'));
  const tmpFile = path.join(tmpDir, 'cfg.json');
  try {
    settings.baseUrl = 'https://llm.example.com/v1';
    settings.model = 'test-model';
    settings.maxTokens = 4096;
    savePersistedCustomSettings('custom', settings, tmpFile);
    const reloaded = createDefaultCustomSettingsFromEnv();
    applyPersistedConfigToSettings(reloaded, tmpFile);
    assert.equal(reloaded.baseUrl, 'https://llm.example.com/v1');
    assert.equal(reloaded.model, 'test-model');
    assert.equal(reloaded.maxTokens, 4096);
    const savedRaw = fs.readFileSync(tmpFile, 'utf8');
    assert.ok(!savedRaw.toLowerCase().includes('apikey'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const gateway = new LlmGateway();
  const pub = gateway.getPublicConfig();
  assert.equal(pub.provider, 'custom');
  assert.equal(typeof pub.hasCustomApiKey, 'boolean');
});

test('Chromium runtime helpers normalize IDs, shortcuts, quads, ad frame URLs, observed URLs, and link refs', () => {
  assert.equal(normalizeTargetId(' [el-42] '), 'el-42');
  assert.deepEqual(quadToBox([10, 20, 110, 20, 110, 70, 10, 70]), { x: 10, y: 20, width: 100, height: 50 });
  assert.equal(quadToBox([10, 20]), null);

  assert.equal(isNoisyAdFrameUrl('https://pagead2.googlesyndication.com/frame'), true);
  assert.equal(isNoisyAdFrameUrl('about:blank'), true);
  assert.equal(isNoisyAdFrameUrl('https://app.example.com/embed'), false);

  assert.equal(normalizeObservedUrl('https://www.Example.COM/items/?q=1'), 'https://example.com/items?q=1');
  assert.equal(normalizeObservedUrl('javascript:void(0)'), null);

  const obs = new Set<string>();
  recordObservedUrlToSet(obs, 'https://www.example.com/a/');
  recordObservedUrlToSet(obs, 'https://example.com/b');
  recordObservedUrlToSet(obs, 'https://example.com/a');
  assert.deepEqual(Array.from(obs), ['https://example.com/b', 'https://example.com/a']);

  assert.equal(normalizeKeyboardShortcut('ctrl+shift+k'), 'Control+Shift+K');
  assert.equal(normalizeKeyboardShortcut('cmd+a'), 'Meta+a');
  assert.equal(normalizeKeyboardShortcut('pgdn'), 'PageDown');
  assert.equal(normalizeKeyboardShortcut('esc'), 'Escape');

  const links = new Map<string, string>([
    ['L1', 'https://example.com/one'],
    ['#L2', 'https://example.com/two'],
  ]);
  assert.equal(resolveUrlFromRef(links, '[L1]'), 'https://example.com/one');
  assert.equal(resolveUrlFromRef(links, 'L2'), 'https://example.com/two');
  assert.equal(resolveUrlFromRef(links, 'el-99'), null);
});

test('Chromium UI classifier selects all 6 adaptive execution profiles accurately from DOM/canvas metrics', () => {
  const vp = { width: 1280, height: 800 };

  const std = classifyUiProfile({
    signals: { canvasCount: 0, gridRoleCount: 0, blockEditorHints: 0 },
    viewport: vp,
    hasCanvas: false,
    hasWorkspaceCanvas: false,
    axTargetMap: new Map(),
  });
  assert.equal(std.mode, 'STANDARD_DOM');

  const grid = classifyUiProfile({
    signals: { gridRoleCount: 8, formulaNameHints: 2, canvasCount: 1, maxCanvasArea: 500000 },
    viewport: vp,
    hasCanvas: true,
    hasWorkspaceCanvas: true,
    axTargetMap: new Map([
      ['el-1', { role: 'textbox', name: 'Name Box', value: 'A1', fallbackPoint: { x: 40, y: 120 } }],
      ['el-2', { role: 'canvas', name: 'Sheet Canvas' }],
    ]),
  });
  assert.equal(grid.mode, 'GRID_SPREADSHEET');
  assert.equal(grid.anchors.nameBoxEl, 'el-1');
  assert.equal(grid.anchors.mainCanvasEl, 'el-2');

  const saas = classifyUiProfile({
    signals: { blockEditorHints: 3, saasViewHints: 2, sidebarSplitDetected: true, portalOverlayHints: 1 },
    viewport: vp,
    hasCanvas: false,
    hasWorkspaceCanvas: false,
    axTargetMap: new Map(),
    firstModalElId: 'el-9',
    firstSidebarElId: 'el-3',
  });
  assert.equal(saas.mode, 'SAAS_WORKSPACE');
  assert.ok(saas.capabilities.includes('BLOCK_EDITOR'));
  assert.ok(saas.capabilities.includes('PORTAL_OVERLAY'));
  assert.equal(saas.anchors.activeOverlayEl, 'el-9');
  assert.equal(saas.anchors.sidebarEl, 'el-3');

  const rich = classifyUiProfile({
    signals: { richToolbarHints: 5, largestContentEditableArea: 42000 },
    viewport: vp,
    hasCanvas: false,
    hasWorkspaceCanvas: false,
    axTargetMap: new Map(),
  });
  assert.equal(rich.mode, 'RICH_TEXT_EDITOR');
  assert.ok(rich.capabilities.includes('DOC_CLIPBOARD'));

  const spatial = classifyUiProfile({
    signals: { canvasCount: 1, maxCanvasArea: 680000, drawingToolHints: 4, canvasCursor: 'crosshair' },
    viewport: vp,
    hasCanvas: true,
    hasWorkspaceCanvas: true,
    axTargetMap: new Map([['el-1', { role: 'canvas', name: 'Canvas' }]]),
  });
  assert.equal(spatial.mode, 'SPATIAL_CANVAS_WORKSPACE');
  assert.ok(spatial.capabilities.includes('SVG_CLIPBOARD'));

  const dataviz = classifyUiProfile({
    signals: { largeSvgChartCount: 2, filterControlHints: 2 },
    viewport: vp,
    hasCanvas: false,
    hasWorkspaceCanvas: false,
    axTargetMap: new Map(),
  });
  assert.equal(dataviz.mode, 'DATA_VIZ_CANVAS');
  assert.equal(dataviz.confidence, 'high');
});

test('Chromium stealth profile and manual input coalescing behave deterministically', () => {
  const stealth = getStealthProfile();
  assert.equal(stealth.majorVersion, '136');
  assert.ok(stealth.userAgent.includes('Chrome/136.0.0.0'));
  const script = buildStealthInitScript();
  assert.ok(script.includes('__stealthHardened'));
  assert.ok(script.includes(stealth.webglVendor));

  const queue: ManualInputEvent[] = [];
  coalesceManualEventIntoQueue(queue, { type: 'mouse_move', x: 10, y: 20 });
  coalesceManualEventIntoQueue(queue, { type: 'mouse_move', x: 50, y: 60 });
  coalesceManualEventIntoQueue(queue, { type: 'wheel', x: 50, y: 60, deltaX: 0, deltaY: 120 });
  coalesceManualEventIntoQueue(queue, { type: 'wheel', deltaX: 5, deltaY: 80 });
  coalesceManualEventIntoQueue(queue, { type: 'insert_text', text: 'hel' });
  coalesceManualEventIntoQueue(queue, { type: 'insert_text', text: 'lo' });

  assert.equal(queue.length, 3);
  assert.deepEqual(queue[0], { type: 'mouse_move', x: 50, y: 60 });
  assert.deepEqual(queue[1], { type: 'wheel', x: 50, y: 60, deltaX: 5, deltaY: 200 });
  assert.deepEqual(queue[2], { type: 'insert_text', text: 'hello' });
});

test('AgentRunManager executes autonomous multi-step runs independently, supports SSE replay, interrupts, and persists recovery state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-test-'));
  try {
    let busyCount = 0;
    let stepCalls = 0;
    let secondStepStarted!: () => void;
    const secondStepGate = new Promise<void>((r) => {
      secondStepStarted = r;
    });
    let releaseSecondStep!: () => void;
    const allowSecondStepFinish = new Promise<void>((r) => {
      releaseSecondStep = r;
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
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
      stepExecutor: async (input) => {
        stepCalls += 1;
        if (stepCalls === 1) {
          assert.equal(input.myself, false);
          assert.equal(input.user_prompt, 'Do multi step task');
          input.onStreamDelta?.({ kind: 'thinking', text: 'Step 1 thought' });
          return {
            thought: 'Navigate first',
            agent_text: 'Navigating...',
            action: { type: 'navigate', url: 'https://example.com', summary: 'Go' },
            should_call_myself: true,
            task_status: 'processing',
            task: { title: 'Multi', summary: 'Step 1', approach: 'Nav', status: 'processing' },
          };
        }
        if (stepCalls === 2) {
          assert.equal(input.myself, true);
          secondStepStarted();
          await allowSecondStepFinish;
          return {
            thought: 'All done',
            agent_text: 'Finished task cleanly.',
            action: { type: 'finish', summary: 'Done' },
            should_call_myself: false,
            task_status: 'stop',
            task: { title: 'Multi', summary: 'Done', approach: 'Nav', status: 'stop' },
          };
        }
        throw new Error('Unexpected extra step');
      },
    });

    // Reject path-traversal runId
    await assert.rejects(() => mgr.startOrSendMessage({ runId: '../escape', prompt: 'hi' }));

    const observed1: any[] = [];
    const unsub1 = mgr.subscribe('demo-run', -1, (evt) => observed1.push(evt));
    const snap = await mgr.startOrSendMessage({ runId: 'demo-run', prompt: 'Do multi step task' });
    assert.equal(snap.status, 'running');
    assert.equal(busyCount, 1);

    await secondStepGate;
    // Simulate client disconnecting completely mid-run
    unsub1();
    const seqBeforeDisconnect = observed1[observed1.length - 1].seq;
    assert.ok(observed1.some((e) => e.type === 'step_result'));

    // Let step 2 finish while zero observers are attached
    releaseSecondStep();
    await new Promise((r) => setTimeout(r, 60));

    const finalSnap = mgr.getRunSnapshot('demo-run');
    assert.equal(finalSnap.status, 'completed');
    assert.equal(finalSnap.taskStatus, 'stop');
    assert.equal(finalSnap.messages.length, 3); // user + step1 + step2
    assert.equal(busyCount, 0);

    // Client reconnects with afterSeq and receives missed step 2 result seamlessly
    const replayed: any[] = [];
    const unsub2 = mgr.subscribe('demo-run', seqBeforeDisconnect, (evt) => replayed.push(evt));
    unsub2();
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].type, 'step_result');
    assert.equal(replayed[0].data.message.text, 'Finished task cleanly.');

    // Verify atomic disk persistence recovery: if a run was 'running' before restart, reload marks it 'paused'
    const crashFile = path.join(tmpDir, 'crashed-run.json');
    fs.writeFileSync(
      crashFile,
      JSON.stringify({
        runId: 'crashed-run',
        status: 'running',
        taskStatus: 'processing',
        messages: [{ id: 'u1', sender: 'user', text: 'Working', timestamp: new Date().toISOString() }],
        activeTask: { title: 'Working', summary: 'In flight', approach: 'A', status: 'processing' },
        seq: 4,
      })
    );
    const reloadedMgr = new AgentRunManager({ persistenceDir: tmpDir });
    const recovered = reloadedMgr.getRunSnapshot('crashed-run');
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.taskStatus, 'pause');
    assert.equal(recovered.activeTask?.status, 'pause');
    assert.ok(recovered.messages.some((m) => m.sender === 'system' && m.text.includes('Server restarted')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgentRunManager aborts in-flight LLM step on interrupt/stop and serves HTTP + SSE observer routes cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-route-test-'));
  try {
    let abortedSignals = 0;
    let firstPromptReady!: () => void;
    const firstPromptGate = new Promise<void>((r) => {
      firstPromptReady = r;
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
      beginTaskFn: () => () => {},
      stepExecutor: async (input) => {
        if (input.user_prompt === 'slow task') {
          firstPromptReady();
          await new Promise<void>((_, reject) => {
            input.signal?.addEventListener('abort', () => {
              abortedSignals += 1;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        return {
          thought: 'Fast reply',
          agent_text: `Handled: ${input.user_prompt}`,
          action: { type: 'finish', summary: 'Done' },
          should_call_myself: false,
          task_status: 'stop',
          task: { title: 'Fast', summary: 'Done', approach: 'Direct', status: 'stop' },
        };
      },
    });

    const app = express();
    app.use(express.json());
    app.use(createAgentRouter());
    const srv = http.createServer(app);
    attachAgentWebSocket(srv, mgr);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as any).port;
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    try {
      // Deprecated HTTP /api/agent/runs/* routes are removed (404)
      const oldRunsRes = await fetch(`${base}/api/agent/runs/current`);
      assert.equal(oldRunsRes.status, 404);
      const oldSseRes = await fetch(`${base}/api/agent/runs/r1/events?afterSeq=-1`);
      assert.equal(oldSseRes.status, 404);

      assert.equal(AGENT_WS_HEARTBEAT_MS, 15000);
      const ws = new WebSocket(`${wsBase}/ws/agent?runId=r1&afterSeq=-1`);
      const events: any[] = [];
      const pending = new Map<string, { resolve: (msg: any) => void }>();
      let snapshotResolve!: () => void;
      const snapshotReady = new Promise<void>((r) => {
        snapshotResolve = r;
      });

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        events.push(msg);
        if (msg.type === 'snapshot') snapshotResolve();
        if (msg.requestId && pending.has(msg.requestId)) {
          const p = pending.get(msg.requestId)!;
          pending.delete(msg.requestId);
          p.resolve(msg);
        }
      });

      const sendCmd = (payload: Record<string, any>) =>
        new Promise<any>((resolve, reject) => {
          const requestId = payload.requestId || `req-${Math.random().toString(36).slice(2, 8)}`;
          const t = setTimeout(() => reject(new Error(`WS command timeout: ${payload.type}`)), 4000);
          pending.set(requestId, {
            resolve: (msg) => {
              clearTimeout(t);
              resolve(msg);
            },
          });
          ws.send(JSON.stringify({ ...payload, requestId }));
        });

      await snapshotReady;

      // 1. Start slow task over WS
      const startAck = await sendCmd({ type: 'send_message', prompt: 'slow task' });
      assert.equal(startAck.type, 'ack');
      assert.equal(startAck.action, 'send_message');
      assert.equal(startAck.run.status, 'running');
      await firstPromptGate;

      // 2. Interrupt mid-flight over WS -> aborts slow step cleanly
      const interruptAck = await sendCmd({ type: 'send_message', prompt: 'fast replacement' });
      assert.equal(interruptAck.type, 'ack');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(abortedSignals, 1);

      const snapAck = await sendCmd({ type: 'get_snapshot' });
      assert.equal(snapAck.type, 'ack');
      assert.equal(snapAck.run.status, 'completed');
      assert.ok(snapAck.run.messages.some((m: any) => m.text === 'Handled: fast replacement'));

      // 3. Verify 15s JSON ping/pong heartbeat
      ws.send(JSON.stringify({ type: 'ping' }));
      await new Promise<void>((resolve) => {
        const check = () => {
          if (events.some((e) => e.type === 'pong' && typeof e.ts === 'number')) resolve();
          else setTimeout(check, 10);
        };
        check();
      });

      // 4. Invalid command returns command_error without closing socket
      const errReply = await sendCmd({ type: 'send_message', prompt: '   ' });
      assert.equal(errReply.type, 'command_error');

      // 5. Reset over WS
      const resetAck = await sendCmd({ type: 'reset' });
      assert.equal(resetAck.type, 'ack');
      assert.equal(resetAck.run.status, 'idle');
      assert.equal(resetAck.run.messages.length, 0);

      ws.close();
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Core boundary contracts segregate management control-plane and portal client surfaces while preserving shims', () => {
  assert.equal(contracts.management.MANAGEMENT_ENDPOINTS.HEALTH, '/api/health');
  assert.equal(contracts.management.MANAGEMENT_ENDPOINTS.ACTIVITY, '/api/activity');
  assert.equal(contracts.management.MANAGEMENT_ENDPOINTS.LLM_CONFIGURE, '/api/llm/configure');
  assert.equal(contracts.management.signCoreJwt, signCoreJwt);
  assert.equal(contracts.management.beginAgentTask, beginAgentTask);
  assert.equal(contracts.management.getActivityStatus, getActivityStatus);

  assert.equal(contracts.portal.PORTAL_ENDPOINTS.SCREENCAST_WS, '/ws/screencast');
  assert.equal(contracts.portal.PORTAL_ENDPOINTS.AGENT_WS, '/ws/agent');
  assert.equal(contracts.portal.PORTAL_ENDPOINTS.agentRunWs('run 1', 5), '/ws/agent?runId=run+1&afterSeq=5');
  assert.equal(contracts.portal.createCoreAuthMiddleware, createCoreAuthMiddleware);
  assert.equal(contracts.portal.verifyCoreJwt, verifyCoreJwt);

  // Ensure management control-plane routes and portal viewport/agent routes stay cleanly separated
  const mgmtPaths: string[] = (Object.values(contracts.management.MANAGEMENT_ENDPOINTS) as unknown[]).filter(
    (v): v is string => typeof v === 'string'
  );
  const portalPathSet = new Set<string>(
    (Object.values(contracts.portal.PORTAL_ENDPOINTS) as unknown[]).filter(
      (v): v is string => typeof v === 'string'
    )
  );
  for (const p of mgmtPaths) {
    assert.ok(!portalPathSet.has(p), `Overlap found for endpoint ${p}`);
  }
});

test('Production auth locks UI to viewport mode and blocks portal/cookie callers from management routes', async () => {
  const prevSecret = process.env.CORE_SIGNING_SECRET;
  const prevReq = process.env.REQUIRE_CORE_AUTH;

  try {
    delete process.env.CORE_SIGNING_SECRET;
    delete process.env.REQUIRE_CORE_AUTH;

    const app = express();
    app.use(express.json());
    app.use(createCoreAuthMiddleware());
    app.use(createSystemRouter());
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Local prototyping mode (auth off): uiMode === 'studio', inspector enabled
      const localUiRes = await fetch(`${base}/api/ui/config`);
      assert.equal(localUiRes.status, 200);
      const localUiJson: any = await localUiRes.json();
      assert.equal(localUiJson.uiMode, 'studio');
      assert.equal(localUiJson.requireAuth, false);
      assert.equal(localUiJson.hideInspector, false);

      // 2. Production mode (auth on): /api/ui/config requires auth, returns viewport + hideInspector
      const secret = 'test-lockdown-secret-123';
      process.env.CORE_SIGNING_SECRET = secret;
      process.env.REQUIRE_CORE_AUTH = 'true';

      const unauthRes = await fetch(`${base}/api/ui/config`);
      assert.equal(unauthRes.status, 401);

      // Exchange ?token= for HttpOnly core_session cookie (portal iframe session)
      const portalInitToken = signCoreJwt({ sub: 'end-user-1', role: 'portal' }, secret);
      const exchangeRes = await fetch(`${base}/?token=${encodeURIComponent(portalInitToken)}`, {
        redirect: 'manual',
      });
      assert.equal(exchangeRes.status, 302);
      const setCookie = exchangeRes.headers.get('set-cookie') || '';
      const cookiePair = setCookie.split(';')[0];
      assert.ok(cookiePair.startsWith('core_session='));

      const prodUiRes = await fetch(`${base}/api/ui/config`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(prodUiRes.status, 200);
      const prodUiJson: any = await prodUiRes.json();
      assert.equal(prodUiJson.uiMode, 'viewport');
      assert.equal(prodUiJson.requireAuth, true);
      assert.equal(prodUiJson.hideInspector, true);

      // Portal cookie session & role="portal" Bearer token are blocked (403) on Management routes
      const cookieMgmtRes = await fetch(`${base}/api/llm/status`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(cookieMgmtRes.status, 403);

      const portalBearerRes = await fetch(`${base}/api/proxy/status`, {
        headers: { Authorization: `Bearer ${portalInitToken}` },
      });
      assert.equal(portalBearerRes.status, 403);

      // Management Bearer token is allowed on Management routes
      const mgmtToken = signCoreJwt({ sub: 'mgmt-service', role: 'management' }, secret);
      const mgmtRes = await fetch(`${base}/api/llm/status`, {
        headers: { Authorization: `Bearer ${mgmtToken}` },
      });
      assert.equal(mgmtRes.status, 200);
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  } finally {
    if (prevSecret === undefined) delete process.env.CORE_SIGNING_SECRET;
    else process.env.CORE_SIGNING_SECRET = prevSecret;
    if (prevReq === undefined) delete process.env.REQUIRE_CORE_AUTH;
    else process.env.REQUIRE_CORE_AUTH = prevReq;
  }
});

test('AgentRunManager redacts modelInputInspector from snapshots and SSE step_result when includeInspector is false', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-redact-test-'));
  try {
    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
      includeInspector: false,
      beginTaskFn: () => () => {},
      stepExecutor: async () => ({
        thought: 'Safe thought',
        agent_text: 'Task done.',
        action: { type: 'finish', summary: 'Done' },
        should_call_myself: false,
        task_status: 'stop',
        task: { title: 'Done', summary: 'Done', approach: 'Direct', status: 'stop' },
        modelInputInspector: {
          fullSystemInstruction: 'SECRET_SYSTEM_PROMPT',
          rawInputJson: { secret: true },
        },
      }),
    });

    const events: any[] = [];
    const unsub = mgr.subscribe('redact-run', -1, (evt) => events.push(evt));

    await mgr.startOrSendMessage({ runId: 'redact-run', prompt: 'Finish now' });
    await new Promise((r) => setTimeout(r, 40));
    unsub();

    const snap = mgr.getRunSnapshot('redact-run');
    assert.equal(snap.modelInputInspector, null);
    assert.equal(snap.messages.some((m) => m.text === 'Task done.'), true);

    const stepResultEvt = events.find((e) => e.type === 'step_result');
    assert.ok(stepResultEvt);
    assert.equal(stepResultEvt.data.modelInputInspector, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Server log capture writes redacted rotating local log files, omits /api/logs, and honors CUSTOM_LLM_VISION_FALLBACK', async () => {
  const prevFallback = process.env.CUSTOM_LLM_VISION_FALLBACK;
  const prevVision = process.env.VISION_LLM_ENABLED;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-log-test-'));
  const logFile = path.join(tmpDir, 'server.log');

  try {
    assert.equal(DEFAULT_MAX_LOG_FILE_BYTES, 10 * 1024 * 1024);
    delete process.env.VISION_LLM_ENABLED;
    process.env.CUSTOM_LLM_VISION_FALLBACK = 'true';
    const settings = createDefaultCustomSettingsFromEnv();
    assert.equal(settings.visionFallbackEnabled, true);

    configureServerLogFile(logFile, 240);
    installServerLogCapture();
    console.warn('Test log with Authorization: Bearer super-secret-jwt and sk-1234567890abcdef');

    const firstContent = fs.readFileSync(logFile, 'utf8');
    assert.ok(firstContent.includes('Test log with Authorization:'));
    assert.ok(!firstContent.includes('super-secret-jwt'));
    assert.ok(!firstContent.includes('sk-1234567890abcdef'));
    assert.ok(firstContent.includes('[REDACTED]'));
    assert.ok(firstContent.includes('[REDACTED_KEY]'));

    // Exceed maxBytes (240) to verify bounded rotation creates .1 backup instead of growing unbounded
    console.log('Second log line ' + 'x'.repeat(200));
    assert.equal(fs.existsSync(`${logFile}.1`), true);
    assert.equal(fs.existsSync(logFile), true);

    // Ensure /api/logs is NOT exposed on system router or management endpoints
    assert.equal('LOGS' in contracts.management.MANAGEMENT_ENDPOINTS, false);
    const app = express();
    app.use(createSystemRouter());
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as any).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/logs`);
      assert.equal(res.status, 404);
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  } finally {
    configureServerLogFile(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevFallback === undefined) delete process.env.CUSTOM_LLM_VISION_FALLBACK;
    else process.env.CUSTOM_LLM_VISION_FALLBACK = prevFallback;
    if (prevVision === undefined) delete process.env.VISION_LLM_ENABLED;
    else process.env.VISION_LLM_ENABLED = prevVision;
  }
});

test('Management can push runtime apiKey & visionApiKey via POST /api/llm/configure and /api/llm/test without persisting or leaking secrets', async () => {
  const prevSecret = process.env.CORE_SIGNING_SECRET;
  const prevReq = process.env.REQUIRE_CORE_AUTH;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-runtime-keys-'));
  const cfgFile = path.join(tmpDir, 'llm-config.json');

  const seenAuthHeaders: Array<{ path: string; auth: string; model: string }> = [];
  const mockUpstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString();
    });
    req.on('end', () => {
      let model = '';
      try {
        model = JSON.parse(body || '{}').model || '';
      } catch {}
      seenAuthHeaders.push({
        path: req.url || '',
        auth: String(req.headers.authorization || ''),
        model,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model,
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify({ ok: true, status: 'ready' }) },
            },
          ],
        })
      );
    });
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (mockUpstream.address() as any).port;
  const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;

  const gateway = new LlmGateway(cfgFile);
  const secret = 'mgmt-llm-push-secret-999';
  process.env.CORE_SIGNING_SECRET = secret;
  process.env.REQUIRE_CORE_AUTH = 'true';

  const app = express();
  app.use(express.json());
  app.use(createCoreAuthMiddleware());
  app.use(createSystemRouter(gateway));
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const mgmtToken = signCoreJwt({ sub: 'mgmt', role: 'management' }, secret);
    const portalToken = signCoreJwt({ sub: 'portal-user', role: 'portal' }, secret);

    // Portal cannot push keys or call /api/llm/configure (403)
    const portalAttempt = await fetch(`${base}/api/llm/configure`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${portalToken}`,
      },
      body: JSON.stringify({
        custom: { baseUrl: upstreamBase, model: 'primary-model' },
        apiKey: 'sk-should-be-blocked',
      }),
    });
    assert.equal(portalAttempt.status, 403);

    // Management pushes primary + vision config & runtime API keys
    const configRes = await fetch(`${base}/api/llm/configure`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mgmtToken}`,
      },
      body: JSON.stringify({
        custom: {
          baseUrl: upstreamBase,
          model: 'primary-model',
          supportsVision: false,
          visionFallbackEnabled: true,
          visionBaseUrl: upstreamBase,
          visionModel: 'vision-model',
        },
        apiKey: 'sk-runtime-primary-key',
        visionApiKey: 'sk-runtime-vision-key',
      }),
    });
    assert.equal(configRes.status, 200);
    const configText = await configRes.text();
    assert.ok(!configText.includes('sk-runtime-primary-key'));
    assert.ok(!configText.includes('sk-runtime-vision-key'));
    const configJson: any = JSON.parse(configText);
    assert.equal(configJson.success, true);
    assert.equal(configJson.config.hasCustomApiKey, true);
    assert.equal(configJson.config.hasVisionApiKey, true);

    // Disk file stores metadata only — never secret keys
    const diskRaw = fs.readFileSync(cfgFile, 'utf8');
    assert.ok(!diskRaw.includes('sk-runtime-primary-key'));
    assert.ok(!diskRaw.includes('sk-runtime-vision-key'));
    assert.ok(!diskRaw.toLowerCase().includes('apikey'));

    // /api/llm/status exposes booleans only
    const statusRes = await fetch(`${base}/api/llm/status`, {
      headers: { Authorization: `Bearer ${mgmtToken}` },
    });
    const statusText = await statusRes.text();
    assert.ok(!statusText.includes('sk-runtime-primary-key'));
    assert.ok(!statusText.includes('sk-runtime-vision-key'));

    // /api/llm/test uses pushed primary & vision runtime keys against upstream
    const testPrimaryRes = await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mgmtToken}`,
      },
      body: JSON.stringify({ target: 'primary' }),
    });
    const testPrimaryJson: any = await testPrimaryRes.json();
    assert.equal(testPrimaryJson.success, true);

    const testVisionRes = await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mgmtToken}`,
      },
      body: JSON.stringify({ target: 'vision' }),
    });
    const testVisionJson: any = await testVisionRes.json();
    assert.equal(testVisionJson.success, true);

    assert.equal(seenAuthHeaders.length, 2);
    assert.equal(seenAuthHeaders[0].auth, 'Bearer sk-runtime-primary-key');
    assert.equal(seenAuthHeaders[0].model, 'primary-model');
    assert.equal(seenAuthHeaders[1].auth, 'Bearer sk-runtime-vision-key');
    assert.equal(seenAuthHeaders[1].model, 'vision-model');
  } finally {
    srv.closeAllConnections?.();
    srv.close();
    mockUpstream.closeAllConnections?.();
    mockUpstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevSecret === undefined) delete process.env.CORE_SIGNING_SECRET;
    else process.env.CORE_SIGNING_SECRET = prevSecret;
    if (prevReq === undefined) delete process.env.REQUIRE_CORE_AUTH;
    else process.env.REQUIRE_CORE_AUTH = prevReq;
  }
});

test('AX overlay promotion detects floating menus and dialogs mounted after large page bodies', () => {
  const nodes: any[] = [
    {
      nodeId: 'root',
      role: { value: 'RootWebArea' },
      childIds: ['bg-wrap', 'empty-listbox', 'hidden-menu', 'portal-menu', 'portal-dialog'],
    },
    {
      nodeId: 'bg-wrap',
      role: { value: 'generic' },
      childIds: Array.from({ length: 650 }, (_, i) => `bg-${i}`),
    },
    ...Array.from({ length: 650 }, (_, i) => ({
      nodeId: `bg-${i}`,
      role: { value: 'button' },
      name: { value: `Item ${i}` },
    })),
    {
      nodeId: 'empty-listbox',
      role: { value: 'listbox' },
      childIds: [],
    },
    {
      nodeId: 'hidden-menu',
      role: { value: 'menu' },
      properties: [{ name: 'hidden', value: { value: true } }],
      childIds: ['hidden-item'],
    },
    {
      nodeId: 'hidden-item',
      role: { value: 'menuitem' },
      name: { value: 'Secret' },
    },
    {
      nodeId: 'portal-menu',
      role: { value: 'menu' },
      childIds: ['menu-item-1'],
    },
    {
      nodeId: 'menu-item-1',
      role: { value: 'menuitem' },
      name: { value: 'Blank page' },
    },
    {
      nodeId: 'portal-dialog',
      role: { value: 'dialog' },
      properties: [{ name: 'modal', value: { value: true } }],
      childIds: ['nested-listbox', 'dialog-btn'],
    },
    {
      nodeId: 'nested-listbox',
      role: { value: 'listbox' },
      childIds: ['opt-1'],
    },
    {
      nodeId: 'opt-1',
      role: { value: 'option' },
      name: { value: 'Template A' },
    },
    {
      nodeId: 'dialog-btn',
      role: { value: 'button' },
      name: { value: 'Confirm' },
    },
  ];

  const promoted = findPriorityOverlayRootIds(nodes);
  assert.deepEqual(promoted, ['portal-menu', 'portal-dialog']);
});

test('Hard repeat-action circuit breaker pauses on 3rd identical action and preserves workspace strategy guidance', async () => {
  const preTree = '- [el-5] button "Create" @ (220, 40)';
  const shiftedTree = '- [el-7] button "Create" @ (220, 40)';
  const mem = normalizeAndBoundAgentMemory(null);

  const key1 = buildSemanticRepeatKey({ type: 'click', target: 'el-5' }, preTree);
  const key2 = buildSemanticRepeatKey({ type: 'click', target: 'el-7' }, shiftedTree);
  assert.equal(key1, 'click:button:"create"');
  assert.equal(key2, key1);

  // Turn 1 -> streak becomes 1
  const t1 = normalizeAgentDecision({
    llmResult: {
      parsed: {
        agent_text: 'Clicking Create',
        action: { type: 'click', target: 'el-5', summary: 'Click Create button' },
        task_status: 'processing',
        should_call_myself: true,
        task: { title: 'Confluence', summary: 'Create page', approach: 'Click Create', status: 'processing' },
      },
    },
    active_task: null,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: false,
    hasScreenshot: false,
    myself: false,
    preAccessibilityTree: preTree,
    currentUrl: 'https://example.atlassian.net/wiki/home',
  });
  assert.equal(t1.actionTypeFinal, 'click');
  updateTaskProgressAndCaptureFailedRoutes({
    decision: t1.decision,
    active_task: null,
    actionTypeFinal: t1.actionTypeFinal,
    execOutcome: {
      executionResult: { success: true },
      updatedBrowserState: {
        url: 'https://example.atlassian.net/wiki/home',
        activeTabId: 'tab-1',
        accessibilityTree: shiftedTree,
      },
      failed: false,
    },
    currentLiveState: {
      url: 'https://example.atlassian.net/wiki/home',
      activeTabId: 'tab-1',
      accessibilityTree: preTree,
    },
    currentUrl: 'https://example.atlassian.net/wiki/home',
    currentTitle: 'Confluence',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.atlassian.net/wiki/home',
    pageTextDigest: 'Confluence home',
    totalPageChars: 15,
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

  // Turn 2 -> streak becomes 2
  const t2 = normalizeAgentDecision({
    llmResult: {
      parsed: {
        agent_text: 'Clicking Create again',
        action: { type: 'click', target: 'el-7', summary: 'Click Create button' },
        task_status: 'processing',
        should_call_myself: true,
        task: t1.decision.task,
      },
    },
    active_task: t1.decision.task,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
    preAccessibilityTree: shiftedTree,
    currentUrl: 'https://example.atlassian.net/wiki/home',
  });
  assert.equal(t2.actionTypeFinal, 'click');
  updateTaskProgressAndCaptureFailedRoutes({
    decision: t2.decision,
    active_task: t1.decision.task,
    actionTypeFinal: t2.actionTypeFinal,
    execOutcome: {
      executionResult: { success: true },
      updatedBrowserState: {
        url: 'https://example.atlassian.net/wiki/home',
        activeTabId: 'tab-1',
        accessibilityTree: preTree,
      },
      failed: false,
    },
    currentLiveState: {
      url: 'https://example.atlassian.net/wiki/home',
      activeTabId: 'tab-1',
      accessibilityTree: shiftedTree,
    },
    currentUrl: 'https://example.atlassian.net/wiki/home',
    currentTitle: 'Confluence',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.atlassian.net/wiki/home',
    pageTextDigest: 'Confluence home',
    totalPageChars: 15,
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

  // Prompt warns about armed repeat-action breaker and avoids telling SAAS_WORKSPACE to leave site
  const promptCtx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://example.atlassian.net/wiki/home',
      title: 'Confluence',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Confluence', url: 'https://example.atlassian.net/wiki/home' }],
      accessibilityTree: preTree,
      pageText: 'Confluence',
      uiProfile: {
        mode: 'SAAS_WORKSPACE',
        confidence: 'high',
        capabilities: ['block_editor'],
        signals: ['atlassian'],
        anchors: {},
      },
    },
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: { ...t2.decision.task, stagnant_count: 2 },
    agent_memory: null,
  });
  assert.ok(promptCtx.currentTurnPrompt.includes('[REPEAT-ACTION CIRCUIT BREAKER ARMED (2x)]'));
  assert.ok(promptCtx.currentTurnPrompt.includes('[WORKSPACE STRATEGY RESET'));
  assert.ok(!promptCtx.currentTurnPrompt.includes('DIFFERENT website/source'));

  // Turn 3 (same action proposed again autonomously) -> hard circuit breaker pauses cleanly
  const t3 = normalizeAgentDecision({
    llmResult: {
      parsed: {
        agent_text: 'Clicking Create a 3rd time',
        action: { type: 'click', target: 'el-5', summary: 'Click Create button' },
        task_status: 'processing',
        should_call_myself: true,
        task: t2.decision.task,
      },
    },
    active_task: t2.decision.task,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
    preAccessibilityTree: preTree,
    currentUrl: 'https://example.atlassian.net/wiki/home',
  });
  assert.equal(t3.actionTypeFinal, 'wait');
  assert.equal(t3.decision.action.type, 'wait');
  assert.equal(t3.decision.task_status, 'pause');
  assert.equal(t3.decision.should_call_myself, false);
  assert.equal(t3.decision.task.repeat_breaker_tripped, true);

  // User resume (myself: false) is allowed cleanly after pause
  const resumed = normalizeAgentDecision({
    llmResult: {
      parsed: {
        agent_text: 'Retrying Create after user check',
        action: { type: 'click', target: 'el-5', summary: 'Click Create button' },
        task_status: 'processing',
        should_call_myself: true,
        task: t3.decision.task,
      },
    },
    active_task: t3.decision.task,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: false,
    hasScreenshot: false,
    myself: false,
    preAccessibilityTree: preTree,
    currentUrl: 'https://example.atlassian.net/wiki/home',
  });
  assert.equal(resumed.actionTypeFinal, 'click');
  assert.equal(resumed.decision.should_call_myself, true);
});

test('Action executor, schema, and guardrails forward semantic role & region targeting for overlays', async () => {
  const schema = buildAgentResponseSchema(true);
  const actionProps = schema.properties.action.properties;
  assert.ok(actionProps.role);
  assert.deepEqual(actionProps.region.enum, ['overlay', 'modal', 'sidebar', 'main', 'any']);

  const calls: Array<{ fn: string; args: any[] }> = [];
  const fakeState = { url: 'https://example.atlassian.net/wiki', title: 'Wiki', tabs: [], activeTabId: 'tab-1' };
  const fakeBrowserManager = {
    click: async (target: string, opts?: any) => {
      calls.push({ fn: 'click', args: [target, opts] });
      return { success: true, message: 'ok', state: fakeState };
    },
    clickVisual: async (text: string, x?: number, y?: number, opts?: any) => {
      calls.push({ fn: 'clickVisual', args: [text, x, y, opts] });
      return { success: true, message: 'ok', state: fakeState };
    },
    getState: async () => fakeState,
  };

  // 1. click_visual passes role and region through to browserManager.clickVisual
  const res1 = await executeBrowserAction(fakeBrowserManager, {
    type: 'click_visual',
    text: 'Delete',
    role: 'menuitem',
    region: 'overlay',
    x: 420,
    y: 260,
    summary: 'Click Delete in overlay menu',
  });
  assert.equal(res1.failed, false);
  assert.deepEqual(calls[0], {
    fn: 'clickVisual',
    args: ['Delete', 420, 260, { skipScreenshot: true, role: 'menuitem', region: 'overlay' }],
  });

  // 2. Semantic click without target ID routes to clickVisual with role/region
  const res2 = await executeBrowserAction(fakeBrowserManager, {
    type: 'click',
    text: 'Settings',
    role: 'link',
    region: 'sidebar',
    summary: 'Click Settings in sidebar',
  });
  assert.equal(res2.failed, false);
  assert.deepEqual(calls[1], {
    fn: 'clickVisual',
    args: ['Settings', undefined, undefined, { skipScreenshot: true, role: 'link', region: 'sidebar' }],
  });

  // 3. Primary click with target forwards optional text/role/region for stale el-N self-healing
  const res3 = await executeBrowserAction(fakeBrowserManager, {
    type: 'click',
    target: 'el-9',
    text: 'Publish',
    role: 'button',
    region: 'main',
    summary: 'Click Publish',
  });
  assert.equal(res3.failed, false);
  assert.deepEqual(calls[2], {
    fn: 'click',
    args: ['el-9', { skipScreenshot: true, text: 'Publish', role: 'button', region: 'main' }],
  });

  // 4. Repeat/brain keys preserve role + region scoping so overlay clicks don't collide with main clicks
  const kOverlay = buildSemanticRepeatKey({ type: 'click_visual', text: 'Delete', role: 'menuitem', region: 'overlay' }, '');
  const kMain = buildSemanticRepeatKey({ type: 'click_visual', text: 'Delete', role: 'button', region: 'main' }, '');
  assert.equal(kOverlay, 'click_visual:delete:role=menuitem:reg=overlay');
  assert.equal(kMain, 'click_visual:delete:role=button:reg=main');
  assert.notEqual(kOverlay, kMain);
  assert.equal(
    buildBrainActionKey({ type: 'click', text: 'Delete', role: 'menuitem', region: 'overlay' }, ''),
    'click:text="delete":role=menuitem:reg=overlay'
  );
});

test('Browser-evaluated callbacks in chromium runtime never emit esbuild __name() wrappers', () => {
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const collectTsFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTsFiles(full));
      else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  };
  const files = [
    ...collectTsFiles(path.join(rootDir, 'chromium')),
    path.join(rootDir, 'chromiumManager.ts'),
  ];

  const walkAst = (node: any, visit: (n: any) => void) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walkAst(item, visit);
      return;
    }
    if (typeof node.type === 'string') visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      walkAst(node[key], visit);
    }
  };

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const transformed = esbuildTransformSync(src, {
      loader: 'ts',
      keepNames: true,
      format: 'esm',
    });
    const ast = parseAst(transformed.code);
    walkAst(ast, (node) => {
      if (
        node.type === 'CallExpression' &&
        node.callee?.type === 'MemberExpression' &&
        node.callee?.property?.type === 'Identifier' &&
        (node.callee.property.name === 'evaluate' || node.callee.property.name === 'evaluateHandle') &&
        Array.isArray(node.arguments) &&
        node.arguments.length > 0
      ) {
        const evalCallback = node.arguments[0];
        let foundNameHelper = false;
        walkAst(evalCallback, (inner) => {
          if (
            inner.type === 'CallExpression' &&
            inner.callee?.type === 'Identifier' &&
            inner.callee.name === '__name'
          ) {
            foundNameHelper = true;
          }
        });
        assert.equal(
          foundNameHelper,
          false,
          `Found esbuild __name() wrapper inside browser-evaluated callback in ${path.relative(rootDir, file)} (offset ${node.start})`
        );
      }
    });
  }
});

test('extractNativeAccessibilityTree aborts cleanly without overwriting existing runtime target maps', async () => {
  const controller = new AbortController();
  const sentinelTarget = { role: 'button', name: 'Existing Fast Target', fallbackPoint: { x: 100, y: 50 } };
  const runtime: any = {
    axTargetMap: new Map([['el-1', sentinelTarget]]),
    linkMap: new Map([['el-1', 'https://example.com']]),
    getCDPSession: async () => ({
      send: async (method: string) => {
        if (method === 'Accessibility.getFullAXTree') {
          controller.abort();
          return {
            nodes: [
              { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['btn-1'] },
              { nodeId: 'btn-1', role: { value: 'button' }, name: { value: 'Slow Fallback' } },
            ],
          };
        }
        if (method === 'Page.getFrameTree') {
          return { frameTree: { childFrames: [] } };
        }
        return {};
      },
    }),
  };

  let framesCalled = false;
  const page: any = {
    viewportSize: () => ({ width: 1280, height: 800 }),
    frames: () => {
      framesCalled = true;
      return [];
    },
    evaluate: async () => ({}),
  };

  await extractNativeAccessibilityTree(runtime, page, { signal: controller.signal });

  assert.equal(framesCalled, false);
  assert.equal(runtime.axTargetMap.get('el-1'), sentinelTarget);
  assert.equal(runtime.axTargetMap.size, 1);
  assert.equal(runtime.linkMap.get('el-1'), 'https://example.com');
});
