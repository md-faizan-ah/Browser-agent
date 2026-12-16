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
  isKnownBlockedOrDeadPage,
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
import { renderViewportText } from '../chromium/vtrEngine.ts';
import {
  classifyAxtIcons,
  clearAxtIconCacheForTests,
  waitForBackgroundClipIdleForTests,
  warmUpAxtIconClassifier,
} from '../chromium/axtIcons/index.ts';
import { chromium } from 'patchright';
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
  OpenAiCompatibleAdapter,
  buildEndpointUrls,
  resolveReasoningParams,
} from '../llm/openaiAdapter.ts';
import { buildRetryFeedbackMessage } from '../llm/jsonParser.ts';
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
import { applyStealthCdpToSession, buildStealthInitScript, getStealthProfile } from '../chromium/stealth.ts';
import { readActiveControlSnapshot, resolveUrlFromRef } from '../chromium/cdpHelpers.ts';
import { coalesceManualEventIntoQueue, type ManualInputEvent } from '../chromium/manualInput.ts';
import { AgentRunManager } from '../server/agent/runManager.ts';
import { buildPlannerUserPrompt, TaskPlanner } from '../server/agent/planner.ts';
import {
  DEFAULT_PLANNER_GEMINI_MODEL,
  GeminiPlannerProvider,
  PLANNER_FALLBACK_GEMINI_MODELS,
} from '../llm/plannerProvider.ts';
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

test('Chromium stealth profile and manual input coalescing behave deterministically', async () => {
  const stealth = getStealthProfile({ majorVersion: '153', fullVersion: '153.0.8010.12' });
  assert.equal(stealth.majorVersion, '153');
  assert.equal(stealth.fullVersion, '153.0.8010.12');
  assert.ok(stealth.userAgent.includes('Chrome/153.0.0.0'));
  assert.ok(!stealth.userAgent.includes('HeadlessChrome'));

  const script = buildStealthInitScript();
  assert.ok(!script.includes('__stealthHardened'));
  assert.ok(!script.includes('Function.prototype'));
  assert.ok(!script.includes('WebGLRenderingContext'));
  assert.ok(!script.includes('Screen.prototype'));

  const sentCommands: Array<{ method: string; params: any }> = [];
  await applyStealthCdpToSession(
    {
      send: async (method: string, params: any) => {
        sentCommands.push({ method, params });
      },
    },
    { majorVersion: '153', fullVersion: '153.0.8010.12' }
  );
  const uaCmd = sentCommands.find((c) => c.method === 'Emulation.setUserAgentOverride');
  const dmCmd = sentCommands.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.ok(uaCmd);
  assert.equal(uaCmd.params.userAgentMetadata.fullVersion, '153.0.8010.12');
  assert.ok(dmCmd);
  assert.equal(dmCmd.params.screenWidth, 1920);
  assert.equal(dmCmd.params.screenHeight, 1080);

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

    const mockPlanner = new TaskPlanner({
      generatePlan: async () => ({
        parsed: {
          title: 'Multi',
          summary: 'Do multi step task',
          approach: 'Nav cleanly',
          sub_tasks: [
            { title: 'Navigate to site', approach: 'Open example.com' },
            { title: 'Complete goal', approach: 'Verify and finish' },
          ],
        },
        rawText: '{}',
        provider: 'mock',
        model: 'mock-planner',
        latencyMs: 2,
      }),
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
      planner: mockPlanner,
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

    const mockPlanner = new TaskPlanner({
      generatePlan: async () => ({
        parsed: {
          title: 'Fast',
          summary: 'Fast task',
          approach: 'Direct',
          sub_tasks: [{ title: 'Handle prompt', approach: 'Execute fast' }],
        },
        rawText: '{}',
        provider: 'mock',
        model: 'mock-planner',
        latencyMs: 1,
      }),
    });

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
      planner: mockPlanner,
      plannerStateFetcher: async () => ({ url: 'about:blank', title: 'Mock' }),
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
      planner: new TaskPlanner({
        generatePlan: async () => ({
          parsed: {
            title: 'Done',
            summary: 'Finish now',
            approach: 'Direct',
            sub_tasks: [{ title: 'Finish step', approach: 'Call finish' }],
          },
          rawText: '{}',
          provider: 'mock',
          model: 'mock-planner',
          latencyMs: 1,
        }),
      }),
      plannerStateFetcher: async () => ({ url: 'about:blank', title: 'Mock' }),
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

      if (
        /vtr[/\\]browser[^/\\]+\.ts$/.test(file) &&
        node.type === 'FunctionDeclaration' &&
        node.id?.name &&
        /^(?:registerBrowser|runBrowser)/.test(node.id.name) &&
        node.body
      ) {
        let foundInnerNameHelper = false;
        walkAst(node.body, (inner) => {
          if (
            inner.type === 'CallExpression' &&
            inner.callee?.type === 'Identifier' &&
            inner.callee.name === '__name'
          ) {
            foundInnerNameHelper = true;
          }
        });
        assert.equal(
          foundInnerNameHelper,
          false,
          `Found esbuild __name() wrapper inside browser helper ${node.id.name} in ${path.relative(rootDir, file)}`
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

test('Prompt builder enforces word-level thought guidance and nudges when prior thought drifted over budget', async () => {
  const sys = buildSystemInstruction(false);
  assert.ok(sys.includes('under 35 words / <= 250 chars'));

  const baseLiveState: any = {
    url: 'https://example.com/',
    title: 'Example',
    activeTabId: 'tab-1',
    tabs: [{ id: 'tab-1', title: 'Example', url: 'https://example.com/' }],
    accessibilityTree: '- [el-1] button "Continue" @ (100, 100)',
  };

  const conciseCtx = await buildAgentTurnContext({
    history: [
      {
        role: 'agent',
        thought: 'Page ready; clicking Continue.',
        visual_summary: 'Button visible.',
        agent_text: 'Clicking Continue.',
        action: { type: 'click', target: 'el-1', summary: 'Click Continue' },
        task_status: 'processing',
        should_call_myself: true,
      },
    ],
    currentLiveState: baseLiveState,
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: null,
    agent_memory: null,
  });
  assert.ok(!conciseCtx.currentTurnPrompt.includes('[THOUGHT BUDGET EXCEEDED]'));
  assert.ok(conciseCtx.currentTurnPrompt.includes('under 35 words (<= 250 chars)'));

  const bloatedCtx = await buildAgentTurnContext({
    history: [
      {
        role: 'agent',
        thought: 'Long rambling explanation. '.repeat(20),
        visual_summary: 'Button visible.',
        agent_text: 'Clicking Continue.',
        action: { type: 'click', target: 'el-1', summary: 'Click Continue' },
        task_status: 'processing',
        should_call_myself: true,
      },
    ],
    currentLiveState: baseLiveState,
    isChromium: true,
    visionAvailable: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: null,
    agent_memory: null,
  });
  assert.ok(bloatedCtx.currentTurnPrompt.includes('[THOUGHT BUDGET EXCEEDED]'));
});

test('Custom Thought toggle auto-disables with Native Reasoning and omits thought cleanly when OFF', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-thought-test-'));
  const cfgFile = path.join(tmpDir, 'llm-cfg.json');
  try {
    const gateway = new LlmGateway(cfgFile);
    gateway.configure({
      custom: {
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'test-model',
        supportsReasoning: false,
        customThoughtEnabled: true,
      },
    });
    assert.equal(gateway.isCustomThoughtActive(false), true);

    // Explicitly turning Custom Thought OFF while Native Reasoning is OFF
    gateway.configure({
      custom: {
        supportsReasoning: false,
        customThoughtEnabled: false,
      },
    });
    assert.equal(gateway.getPublicConfig().custom.customThoughtEnabled, false);
    assert.equal(gateway.isCustomThoughtActive(false), false);

    // Turning Native Reasoning ON forces Custom Thought OFF cleanly
    gateway.configure({
      custom: {
        supportsReasoning: true,
        reasoningMode: 'low',
        customThoughtEnabled: true,
      },
    });
    assert.equal(gateway.getPublicConfig().custom.customThoughtEnabled, false);
    assert.equal(gateway.isNativeReasoningActive(false), true);
    assert.equal(gateway.isCustomThoughtActive(false), false);

    // Turning Native Reasoning back OFF restores Custom Thought ON by default if not explicitly overridden
    gateway.configure({
      custom: {
        supportsReasoning: false,
      },
    });
    assert.equal(gateway.getPublicConfig().custom.customThoughtEnabled, true);
    assert.equal(gateway.isCustomThoughtActive(false), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Prompt, schema, history, retry feedback, and decision normalization omit thought cleanly when OFF
  const sysNoThought = buildSystemInstruction(false, false);
  assert.ok(!sysNoThought.includes("Write 'thought'"));

  const schemaWithThought = buildAgentResponseSchema(false, true);
  assert.deepEqual(Object.keys(schemaWithThought.properties).slice(0, 3), [
    'thought',
    'action',
    'visual_summary',
  ]);
  assert.deepEqual(schemaWithThought.required.slice(0, 3), ['thought', 'action', 'visual_summary']);

  const schemaNoThought = buildAgentResponseSchema(false, false);
  assert.equal((schemaNoThought.properties as any).thought, undefined);
  assert.ok(!schemaNoThought.required.includes('thought'));
  assert.deepEqual(Object.keys(schemaNoThought.properties).slice(0, 2), ['action', 'visual_summary']);
  assert.deepEqual(schemaNoThought.required.slice(0, 2), ['action', 'visual_summary']);

  const noThoughtCtx = await buildAgentTurnContext({
    history: [
      {
        role: 'agent',
        thought: 'Long prior thought '.repeat(25),
        visual_summary: 'Home loaded.',
        agent_text: 'Clicking Search.',
        action: { type: 'click', target: 'el-1', summary: 'Click Search' },
        task_status: 'processing',
        should_call_myself: true,
      },
    ],
    currentLiveState: {
      url: 'https://example.com/',
      title: 'Example',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Example', url: 'https://example.com/' }],
      accessibilityTree: '- [el-1] button "Search" @ (100, 100)',
    },
    isChromium: true,
    visionAvailable: false,
    customThoughtEnabled: false,
    myself: true,
    timestamp: new Date().toISOString(),
    user_prompt: '',
    active_task: null,
    agent_memory: null,
  });

  const histJson = JSON.parse(noThoughtCtx.llmMessages[0].text);
  assert.equal('thought' in histJson, false);
  assert.deepEqual(Object.keys(histJson).slice(0, 2), ['action', 'visual_summary']);
  assert.ok(!noThoughtCtx.currentTurnPrompt.includes('[THOUGHT BUDGET EXCEEDED]'));
  assert.ok(!noThoughtCtx.currentTurnPrompt.includes("Keep 'thought'"));

  const retryMsg = buildRetryFeedbackMessage(
    1,
    2,
    new LlmDiagnosticError('truncated', {
      origin: 'inference',
      category: 'INFERENCE_TRUNCATED_LENGTH',
      retryable: true,
      diagnostics: {
        provider: 'custom',
        model: 'test-model',
        attempt: 1,
        maxRetries: 2,
        finishReason: 'length',
      },
    }),
    { includeThought: false }
  );
  assert.ok(!retryMsg.includes('"thought"'));

  const normalized = normalizeAgentDecision({
    llmResult: {
      parsed: {
        visual_summary: 'Search page',
        agent_text: 'Clicking Search.',
        action: { type: 'click', target: 'el-1', summary: 'Click Search' },
        task_status: 'processing',
        should_call_myself: true,
      },
    },
    active_task: null,
    agent_memory: null,
    incomingMemoryState: normalizeAndBoundAgentMemory(null),
    visionAvailable: false,
    hasScreenshot: false,
    myself: false,
    preAccessibilityTree: '- [el-1] button "Search" @ (100, 100)',
    currentUrl: 'https://example.com/',
  });
  assert.equal(normalized.decision.thought, '');
  assert.equal(typeof OpenAiCompatibleAdapter, 'function');
});

test('renderViewportText extracts nested cursor:pointer location options inside open_overlay wrappers in real Chromium', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif;">
          <main style="padding: 40px;">
            <button type="button">Shop now</button>
            <button type="button" aria-haspopup="listbox" aria-expanded="false">1 kg</button>
            <button type="button" aria-haspopup="menu" aria-expanded="true">Sort</button>
          </main>
          <!-- Simulate BigBasket floating location overlay wrapped in a clickable/expanded portal container -->
          <div
            role="button"
            tabindex="0"
            aria-expanded="true"
            aria-label="Delivery in 10 mins Select Location"
            style="position: fixed; top: 64px; right: 40px; width: 420px; z-index: 999; background: #fff; border: 1px solid #ddd; padding: 16px; cursor: pointer;"
          >
            <div>Select a location for delivery</div>
            <div>Choose your address location to see product availability and delivery options</div>
            <input
              type="search"
              placeholder="Search for area or street name"
              value="Mumbai Central"
              style="width: 100%; height: 36px; margin: 8px 0;"
            />
            <div style="max-height: 220px; overflow-y: auto; cursor: pointer;">
              <div class="loc-opt" style="padding: 10px; cursor: pointer;">
                Mumbai Central, Mumbai, Maharashtra, India
              </div>
              <div class="loc-opt" style="padding: 10px; cursor: pointer;">
                <span style="display: block; font-weight: 600;">Mumbai Central</span>
                <span style="display: block; font-size: 12px;">Jehangir Boman Behram Road, RBI Staff Colony, Mumbai Central, Mumbai, Maharashtra, India</span>
              </div>
              <div class="loc-opt" style="padding: 10px; cursor: pointer;">
                <span style="display: block; font-weight: 600;">Mumbai Central</span>
                <span style="display: block; font-size: 12px;">Mumbai Central, Mumbai, Maharashtra, India</span>
              </div>
            </div>
          </div>
        </body>
      </html>
    `);

    const runtime: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res = await renderViewportText(runtime, page);
    const tree = res.accessibilityTree;

    assert.ok(tree.includes('open_overlay "Delivery in 10 mins Select Location"'), tree);
    assert.ok(!tree.includes('button "Delivery in 10 mins Select Location"'), tree);
    assert.ok(tree.includes('searchbox "Search for area or street name"'), tree);
    assert.ok(tree.includes('button "1 kg" [haspopup: listbox, expanded: false]'), tree);
    assert.ok(tree.includes('button "Sort" [haspopup: menu, expanded: true]'), tree);
    const parsedSnap = parseAxtSnapshot(tree);
    assert.ok(parsedSnap.nodes.some((n) => n.role === 'button' && n.name === '1 kg' && n.extras.includes('haspopup: listbox')));

    const optLines = tree
      .split('\n')
      .filter((line) => line.includes('Mumbai Central') && /\bbutton\b/.test(line));
    assert.equal(optLines.length, 3, `Expected 3 clickable suggestion rows, got:\n${tree}`);
    assert.ok(optLines.some((l) => l.includes('Jehangir Boman Behram Road')), tree);
  } finally {
    await browser.close();
  }
});

test('renderViewportText unifies FAQs, inline-rich paragraphs, lists, closed vs open <details>, and tables cleanly inside VTR', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif; padding: 20px;">
          <header style="padding: 8px; border-bottom: 1px solid #ddd;">
            <nav>
              <a href="/home">Home</a>
              <a href="/pricing">Pricing</a>
            </nav>
          </header>
          <main style="max-width: 900px; margin-top: 16px;">
            <section>
              <h1>Cloud Billing Guide</h1>
              <p>Plans renew on the <strong>1st of every month</strong> with automatic <code>USD</code> invoicing; see <a href="https://billing.example.com/terms">billing terms</a> for details.</p>
              <ul>
                <li>Free tier includes 10,000 API calls monthly.</li>
                <li>Pro tier unlocks dedicated webhooks and SSO.</li>
              </ul>
            </section>
            <section>
              <h2>Frequently Asked Questions</h2>
              <details open>
                <summary>How do I cancel my subscription?</summary>
                <p>Open workspace settings and click Cancel Plan before the renewal date.</p>
              </details>
              <details>
                <summary>Do unused credits roll over?</summary>
                <p>SECRET_COLLAPSED_ANSWER_SHOULD_NOT_LEAK_INTO_AXT</p>
              </details>
            </section>
            <section>
              <h2>Plan Comparison</h2>
              <table>
                <thead>
                  <tr><th>Tier</th><th>Monthly Price</th><th>Support</th></tr>
                </thead>
                <tbody>
                  <tr><td>Starter</td><td>$0</td><td>Community</td></tr>
                  <tr><td>Enterprise</td><td>$199</td><td><button>Contact Sales</button></td></tr>
                </tbody>
              </table>
            </section>
          </main>
        </body>
      </html>
    `);

    const runtime: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const fast = await renderViewportText(runtime, page);
    const tree = fast.accessibilityTree;

    assert.equal((fast as any).pageText, undefined);
    assert.ok(tree.includes('heading [1] "Cloud Billing Guide"'), `Missing H1:\n${tree}`);
    assert.ok(
      tree.includes('Plans renew on the 1st of every month with automatic USD invoicing; see billing terms for details.'),
      `Inline paragraph fragmented or missing:\n${tree}`
    );
    assert.ok(tree.includes('link "billing terms"'), `Inline link lost:\n${tree}`);
    assert.ok(tree.includes('Free tier includes 10,000 API calls monthly.'), `List item missing:\n${tree}`);
    assert.ok(tree.includes('Frequently Asked Questions'), `FAQ heading missing:\n${tree}`);
    assert.ok(tree.includes('Open workspace settings and click Cancel Plan'), `Open details answer missing:\n${tree}`);
    assert.ok(tree.includes('Do unused credits roll over?'), `Closed details summary missing:\n${tree}`);
    assert.ok(!tree.includes('SECRET_COLLAPSED_ANSWER_SHOULD_NOT_LEAK_INTO_AXT'), `Closed details leaked hidden answer:\n${tree}`);
    assert.ok(tree.includes('Columns: Tier | Monthly Price | Support'), `Table columns missing:\n${tree}`);
    assert.ok(tree.includes('Starter | $0 | Community'), `Static table row missing:\n${tree}`);
    assert.ok(tree.includes('button "Contact Sales"'), `Interactive table button missing:\n${tree}`);
  } finally {
    await browser.close();
  }
});

test('renderViewportText reserves budget for interactive controls and annotates below-viewport prose', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const manyParagraphs = Array.from({ length: 50 }, (_, i) =>
      `<p>Paragraph ${i + 1}: Comprehensive technical documentation paragraph explaining distributed caching, retry jitter, and observability guarantees.</p>`
    ).join('\n');
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif; padding: 20px;">
          <main>
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <h1>Long Technical Manual</h1>
              <button id="primary-action">Accept Policy</button>
            </div>
            ${manyParagraphs}
            <section>
              <h2>Appendix Pricing Schedule</h2>
              <p>Final pricing schedule section far below the fold.</p>
            </section>
          </main>
        </body>
      </html>
    `);

    const runtime: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const fast = await renderViewportText(runtime, page);
    const tree = fast.accessibilityTree;
    assert.ok(tree.includes('button "Accept Policy"'), `Interactive button evicted by prose:\n${tree}`);
    assert.ok(tree.includes('[below viewport:'), `Missing below-viewport prose marker:\n${tree}`);
    assert.ok(tree.includes('Appendix Pricing Schedule'), `Missing upcoming heading hint:\n${tree}`);
  } finally {
    await browser.close();
  }
});

test('Prompt builder, planner, verification, and dead-page check rely solely on unified VTR without [EXTRACTED PAGE TEXT]', async () => {
  const sys = buildSystemInstruction(true, true);
  assert.ok(!sys.includes('[EXTRACTED PAGE TEXT]'));
  assert.ok(sys.includes('[VIEWPORT TEXT RENDER (VTR)]'));

  const unifiedAxt = `heading [1] "Policy Overview"\ntext "Full terms at https://docs.example.com/policy/v2"\n- [el-1] button "Continue" @ (120, 200)`;
  const ctx = await buildAgentTurnContext({
    history: [],
    currentLiveState: {
      url: 'https://docs.example.com/',
      title: 'Policy Overview',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Policy Overview', url: 'https://docs.example.com/' }],
      accessibilityTree: unifiedAxt,
      elementCount: 1,
    },
    isChromium: true,
    visionAvailable: true,
    myself: false,
    timestamp: new Date().toISOString(),
    user_prompt: 'Read policy and continue',
    active_task: null,
    agent_memory: null,
  });
  assert.ok(!ctx.currentTurnPrompt.includes('[EXTRACTED PAGE TEXT'));
  assert.ok(ctx.currentTurnPrompt.includes('heading [1] "Policy Overview"'));
  assert.equal(ctx.hasScreenshot, false);

  const plannerPrompt = buildPlannerUserPrompt({
    taskDbView: { total_tasks: 0, recent_tasks: [], active_task: null },
    browserContext: {
      url: 'https://docs.example.com/',
      title: 'Policy Overview',
      accessibilityTree: unifiedAxt,
    },
    isReplan: false,
  });
  assert.ok(!plannerPrompt.includes('Visible Text Snippet'));
  assert.ok(plannerPrompt.includes('Current VTR Output (Controls & Content)'));
  assert.ok(plannerPrompt.includes('Policy Overview'));

  const prov = validateNavigationUrlProvenance('https://docs.example.com/policy/v2', {
    preState: { url: 'https://docs.example.com/', accessibilityTree: unifiedAxt },
  });
  assert.equal(prov.allowed, true);

  const receipt = buildActionReceipt(
    { type: 'scroll', direction: 'down' },
    { url: 'https://docs.example.com/', activeTabId: 'tab-1', accessibilityTree: unifiedAxt },
    {
      executionResult: { success: true },
      updatedBrowserState: {
        url: 'https://docs.example.com/',
        activeTabId: 'tab-1',
        accessibilityTree: `${unifiedAxt}\ntext "Scrolled section two"`,
        lastScrollResult: { moved: true, deltaY: 500, targetType: 'page' },
      },
      failed: false,
    }
  );
  assert.equal(receipt.tag, 'EXECUTED');

  assert.equal(
    isKnownBlockedOrDeadPage('Access Denied', 'text "403 Forbidden by security rules"', 0, 0, 0),
    true
  );
  assert.equal(
    isKnownBlockedOrDeadPage(
      'Documentation',
      'text "Long informative documentation paragraph that renders properly without interactive buttons."',
      0,
      0,
      0
    ),
    false
  );
});


test('axtIcons hybrid pipeline handles Stage 0 cache, Stage 1 directional bitmaps, and Stage 2 CLIP ONNX fallback', async () => {
  clearAxtIconCacheForTests();

  const chevronDownSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  const chevronRightSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
  // Custom double-ring / off-axis shopping cart SVG styled distinctly enough to miss tight Stage 1 bitmap thresholds and route to CLIP ONNX
  const stylizedCartSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="currentColor">' +
    '<path d="M2 5h4.5l3.1 14.2a2 2 0 0 0 2 1.6h12.2a2 2 0 0 0 1.9-1.4l2.8-9.4H9.2l-.6-2.8A2 2 0 0 0 6.6 5H2zm8.8 7h15.1l-2.1 7H11.9l-1.1-7z"/>' +
    '<circle cx="13" cy="26" r="2.6"/><circle cx="24" cy="26" r="2.6"/>' +
    '</svg>';

  const firstPass = await classifyAxtIcons(
    [
      { hash: 'chev-down', svg: chevronDownSvg },
      { hash: 'chev-right', svg: chevronRightSvg },
      { hash: 'custom-cart', svg: stylizedCartSvg },
    ],
    { waitForClip: true, maxClipWaitMs: 30000 }
  );

  const downHit = firstPass.get('chev-down');
  assert.ok(downHit);
  assert.equal(downHit.stage, 'bitmap');
  assert.equal(downHit.label, 'dropdown arrow');
  assert.equal(downHit.isDropdownTrigger, true);

  const rightHit = firstPass.get('chev-right');
  assert.ok(rightHit);
  assert.equal(rightHit.stage, 'bitmap');
  assert.equal(rightHit.label, 'next arrow');
  assert.equal(rightHit.isDropdownTrigger, false);

  const cartHit = firstPass.get('custom-cart');
  assert.ok(cartHit);
  assert.equal(cartHit.label, 'shopping cart');
  assert.ok(cartHit.stage === 'bitmap' || cartHit.stage === 'clip', `Unexpected stage: ${cartHit.stage}`);
  assert.equal(cartHit.isDropdownTrigger, false);

  // Stage 0 cache verification on second call
  const secondPass = await classifyAxtIcons([{ hash: 'chev-down', svg: chevronDownSvg }]);
  assert.equal(secondPass.get('chev-down')?.stage, 'cache');
  assert.equal(secondPass.get('chev-down')?.isDropdownTrigger, true);
});

test('renderViewportText resolves unlabeled icon buttons, <use> SVG symbols, and non-ARIA chevron dropdown buttons in Chromium', async () => {
  clearAxtIconCacheForTests();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <head>
          <style>
            .tw-stroke { fill: none; stroke: #222; }
            .rot-down { transform: rotate(90deg); }
          </style>
        </head>
        <body style="margin:0; padding:32px; font-family: sans-serif;">
          <svg style="display:none" aria-hidden="true">
            <symbol id="sym-search" viewBox="0 0 24 24">
              <circle cx="11" cy="11" r="8" fill="none" stroke="currentColor" stroke-width="2"/>
              <path d="m21 21-4.3-4.3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
            </symbol>
          </svg>

          <!-- BigBasket-style pack selector with visual down chevron only, zero aria-haspopup/aria-expanded -->
          <button type="button" style="display:inline-flex; align-items:center; gap:8px; padding:6px 12px;">
            <span>500 g</span>
            <svg class="tw-stroke" width="16" height="16" viewBox="0 0 24 24">
              <path stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6"/>
            </svg>
          </button>

          <!-- Labeled button whose right-chevron is rotated 90deg via CSS into a down chevron -->
          <button type="button" style="display:inline-flex; align-items:center; gap:8px; padding:6px 12px;">
            <span>Category</span>
            <svg class="tw-stroke rot-down" width="16" height="16" viewBox="0 0 24 24">
              <path stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 18 6-6-6-6"/>
            </svg>
          </button>

          <!-- Labeled button with right arrow: must NOT be flagged [dropdown] -->
          <button type="button" style="display:inline-flex; align-items:center; gap:8px; padding:6px 12px;">
            <span>Continue</span>
            <svg class="tw-stroke" width="16" height="16" viewBox="0 0 24 24">
              <path stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 18 6-6-6-6"/>
            </svg>
          </button>

          <!-- Unlabeled icon-only buttons (inline close + <use> search) -->
          <button type="button" style="padding:8px;">
            <svg class="tw-stroke" width="20" height="20" viewBox="0 0 24 24">
              <path stroke-width="2" stroke-linecap="round" d="M18 6 6 18"/><path stroke-width="2" stroke-linecap="round" d="m6 6 12 12"/>
            </svg>
          </button>
          <button type="button" style="padding:8px;">
            <svg width="20" height="20"><use href="#sym-search"/></svg>
          </button>
        </body>
      </html>
    `);

    const runtime: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res = await renderViewportText(runtime, page, { waitForIconClip: true });
    const tree = res.accessibilityTree;

    assert.ok(tree.includes('button "500 g" [dropdown]'), tree);
    assert.ok(tree.includes('button "Category" [dropdown]'), tree);
    assert.ok(tree.includes('button "Continue" @'), tree);
    assert.ok(!tree.includes('button "Continue" [dropdown]'), tree);
    assert.ok(tree.includes('button "close" @'), tree);
    assert.ok(tree.includes('button "search" @'), tree);
    assert.ok(!tree.includes('button "icon button"'), tree);
  } finally {
    await browser.close();
  }
});

test('renderViewportText groups icons inside header/navigation/card tree nodes and binds sibling input/badge icons', async () => {
  clearAxtIconCacheForTests();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <head>
          <style>
            .tw-stroke { fill: none; stroke: #222; }
            .grid { display: flex; gap: 24px; margin-top: 24px; }
            .product-card { width: 240px; border: 1px solid #ddd; padding: 12px; }
          </style>
        </head>
        <body style="margin:0; font-family: sans-serif;">
          <header style="display:flex; align-items:center; justify-content:space-between; padding:12px 24px; border-bottom:1px solid #eee;">
            <nav>
              <ul style="display:flex; gap:16px; list-style:none; margin:0; padding:0;">
                <li><a href="https://example.com/deals">Deals</a></li>
                <li><a href="https://example.com/fresh">Fresh</a></li>
              </ul>
            </nav>
            <div class="search-box" style="display:flex; align-items:center; gap:6px; border:1px solid #ccc; padding:4px 8px;">
              <svg class="tw-stroke" width="16" height="16" viewBox="0 0 24 24">
                <circle cx="11" cy="11" r="8" stroke-width="2"/><path d="m21 21-4.3-4.3" stroke-width="2" stroke-linecap="round"/>
              </svg>
              <input type="text" placeholder="Type product name" style="border:0; outline:none;" />
            </div>
            <a href="https://example.com/cart" style="display:inline-flex; align-items:center; gap:6px;">
              <svg class="tw-stroke" width="20" height="20" viewBox="0 0 24 24">
                <circle cx="8" cy="21" r="1" stroke-width="2"/><circle cx="19" cy="21" r="1" stroke-width="2"/>
                <path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span>3</span>
            </a>
          </header>

          <main style="padding:24px;">
            <div class="grid">
              <div class="product-card">
                <h3>Fresho Tomato</h3>
                <div style="display:flex; gap:8px; align-items:center;">
                  <button type="button" style="padding:6px;">
                    <svg class="tw-stroke" width="18" height="18" viewBox="0 0 24 24">
                      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                  </button>
                  <button type="button" style="display:inline-flex; align-items:center; gap:6px; padding:6px;">
                    <span>500 g</span>
                    <svg class="tw-stroke" width="14" height="14" viewBox="0 0 24 24">
                      <path stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6"/>
                    </svg>
                  </button>
                  <button type="button" style="padding:6px 10px;">Add</button>
                </div>
              </div>

              <div class="product-card">
                <h3>Fresho Onion</h3>
                <div style="display:flex; gap:8px; align-items:center;">
                  <button type="button" style="padding:6px;">
                    <svg class="tw-stroke" width="18" height="18" viewBox="0 0 24 24">
                      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                  </button>
                  <button type="button" style="display:inline-flex; align-items:center; gap:6px; padding:6px;">
                    <span>1 kg</span>
                    <svg class="tw-stroke" width="14" height="14" viewBox="0 0 24 24">
                      <path stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6"/>
                    </svg>
                  </button>
                  <button type="button" style="padding:6px 10px;">Add</button>
                </div>
              </div>
            </div>
          </main>
        </body>
      </html>
    `);

    const runtime: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res = await renderViewportText(runtime, page, { waitForIconClip: true });
    const tree = res.accessibilityTree;
    const lines = tree.split('\n');

    // Header region contains nav links (without redundant item wrappers), searchbox with sibling icon, and cart badge link
    const headerIdx = lines.indexOf('header');
    assert.ok(headerIdx !== -1, tree);
    assert.ok(tree.includes('  - [el-1] link "Deals"'), tree);
    assert.ok(!tree.includes('item "Deals"'), tree);
    assert.ok(tree.includes('searchbox "Type product name" [icon: search]'), tree);
    assert.ok(tree.includes('link "3" (-> example.com) [icon: shopping cart]'), tree);

    // Side-by-side product cards remain grouped with their own bookmark + dropdown + Add children
    const tomatoIdx = lines.indexOf('card "Fresho Tomato"');
    const onionIdx = lines.indexOf('card "Fresho Onion"');
    assert.ok(tomatoIdx > headerIdx, tree);
    assert.ok(onionIdx > tomatoIdx + 3, tree);
    const tomatoBlock = lines.slice(tomatoIdx, onionIdx).join('\n');
    const onionBlock = lines.slice(onionIdx).join('\n');
    assert.ok(tomatoBlock.includes('  - [') && tomatoBlock.includes('button "bookmark"'), tomatoBlock);
    assert.ok(tomatoBlock.includes('button "500 g" [dropdown]'), tomatoBlock);
    assert.ok(onionBlock.includes('button "bookmark"') && onionBlock.includes('button "1 kg" [dropdown]'), onionBlock);

    // parseAxtSnapshot still parses every indented element cleanly
    const parsed = parseAxtSnapshot(tree);
    assert.ok(parsed.nodes.some((n) => n.role === 'searchbox' && n.name === 'Type product name'));
  } finally {
    await browser.close();
  }
});

test('renderViewportText builds deep hierarchical semantic trees with wrapper collapse, nested threads, treeitems, and treePath', async () => {
  clearAxtIconCacheForTests();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <head>
          <style>
            body { margin: 0; font-family: sans-serif; display: flex; gap: 24px; padding: 20px; }
            aside { width: 240px; border-right: 1px solid #ddd; padding-right: 16px; }
            main { flex: 1; }
            .product-card { border: 1px solid #ccc; padding: 12px; width: 220px; margin-bottom: 16px; }
            .comment-box { border: 1px solid #e0e0e0; padding: 12px; margin-bottom: 12px; }
            .reply-box { border-left: 2px solid #999; padding-left: 12px; margin-top: 8px; }
          </style>
        </head>
        <body>
          <aside aria-label="Filters">
            <section>
              <h4>Brand</h4>
              <label style="display:block;"><input type="checkbox" /> Organic</label>
              <button type="button">Clear</button>
            </section>
            <details open>
              <summary>Price</summary>
              <button type="button">Reset</button>
            </details>
          </aside>

          <main>
            <!-- Single-child unlabeled <section> wrapper around a product card should collapse -->
            <section>
              <div>
                <div class="product-card">
                  <h3>Widget Pro</h3>
                  <button type="button">Buy</button>
                  <button type="button">Save</button>
                </div>
              </div>
            </section>

            <!-- Nested comment -> reply thread -->
            <article class="comment-box">
              <h4>Alex Rivera</h4>
              <p>Great product overall.</p>
              <button type="button">Upvote</button>
              <article class="reply-box">
                <h4>Sam Lee</h4>
                <p>Agreed, works fast.</p>
                <button type="button">Reply</button>
              </article>
            </article>

            <!-- Nested ARIA treeview -->
            <div role="tree" aria-label="Workspace">
              <div role="treeitem" aria-expanded="true" tabindex="0">src
                <div role="group">
                  <div role="treeitem" tabindex="0">index.ts</div>
                </div>
              </div>
            </div>
          </main>
        </body>
      </html>
    `);

    const runtime: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res = await renderViewportText(runtime, page, { waitForIconClip: true });
    const tree = res.accessibilityTree;
    const lines = tree.split('\n');

    // 1. Multi-level aside -> section hierarchy
    const asideIdx = lines.indexOf('aside "Filters"');
    assert.ok(asideIdx !== -1, tree);
    const brandIdx = lines.indexOf('  section "Brand"');
    const priceIdx = lines.indexOf('  section "Price"');
    assert.ok(brandIdx > asideIdx, tree);
    assert.ok(priceIdx > brandIdx, tree);
    const brandBlock = lines.slice(brandIdx, priceIdx).join('\n');
    assert.ok(brandBlock.includes('    - [') && brandBlock.includes('checkbox "Organic"'), brandBlock);
    assert.ok(brandBlock.includes('    - [') && brandBlock.includes('button "Clear"'), brandBlock);
    assert.ok(lines.slice(priceIdx).join('\n').includes('    - [') && lines.slice(priceIdx).join('\n').includes('button "Reset"'), tree);

    // 2. Single-child unlabeled <section> wrapper collapsed cleanly above card "Widget Pro"
    const widgetCardIdx = lines.indexOf('card "Widget Pro"');
    assert.ok(widgetCardIdx !== -1, tree);
    assert.notEqual(lines[widgetCardIdx - 1]?.trim(), 'section', tree);

    // 3. Nested comment -> reply thread
    const commentIdx = lines.indexOf('comment "Alex Rivera"');
    const replyIdx = lines.indexOf('  reply "Sam Lee"');
    assert.ok(commentIdx !== -1, tree);
    assert.ok(replyIdx > commentIdx, tree);
    const commentHeadBlock = lines.slice(commentIdx, replyIdx).join('\n');
    const replyBlock = lines.slice(replyIdx).join('\n');
    assert.ok(commentHeadBlock.includes('\n  - [') && commentHeadBlock.includes('button "Upvote"'), commentHeadBlock);
    assert.ok(replyBlock.includes('\n    - [') && replyBlock.includes('button "Reply"'), replyBlock);

    // 4. Nested ARIA tree -> treeitem controls
    const treeHeaderIdx = lines.indexOf('tree "Workspace"');
    assert.ok(treeHeaderIdx !== -1, tree);
    const treeBlock = lines.slice(treeHeaderIdx).join('\n');
    assert.ok(treeBlock.includes('treeitem "src"'), treeBlock);
    assert.ok(treeBlock.includes('treeitem "index.ts"'), treeBlock);

    // 5. Verify treePath metadata on runtime.axTargetMap
    const targets = Array.from(runtime.axTargetMap.values()) as Array<{ name: string; role: string; treePath?: string[] }>;
    const clearBtn = targets.find((t) => t.role === 'button' && t.name === 'Clear');
    assert.deepEqual(clearBtn?.treePath, ['aside "Filters"', 'section "Brand"']);
    const replyBtn = targets.find((t) => t.role === 'button' && t.name === 'Reply');
    assert.deepEqual(replyBtn?.treePath, ['comment "Alex Rivera"', 'reply "Sam Lee"']);

    // 6. parseAxtSnapshot remains compatible across deep indentation
    const parsed = parseAxtSnapshot(tree);
    assert.ok(parsed.nodes.some((n) => n.role === 'button' && n.name === 'Clear'));
    assert.ok(parsed.nodes.some((n) => n.role === 'button' && n.name === 'Reply'));
  } finally {
    await browser.close();
  }
});

test('OpenAiCompatibleAdapter logs timeout/stream progress and retries on timeouts without retrying caller aborts', async () => {
  const origFetch = globalThis.fetch;
  const origAbortTimeout = AbortSignal.timeout;
  const origWarn = console.warn;
  const origError = console.error;
  const warnLogs: string[] = [];
  console.warn = (...args: any[]) => {
    warnLogs.push(args.map((a) => String(a)).join(' '));
  };
  console.error = () => {};
  const testTimers: NodeJS.Timeout[] = [];
  (AbortSignal as any).timeout = (_ms: number) => {
    const ac = new AbortController();
    const t = setTimeout(() => {
      ac.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }, 45);
    testTimers.push(t);
    return ac.signal;
  };

  const mkAdapter = () =>
    new OpenAiCompatibleAdapter(
      () => ({
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'nvidia/nemotron-3.5-lightning:free',
        supportsVision: false,
        visionFallbackEnabled: false,
        visionBaseUrl: '',
        visionModel: '',
        supportsReasoning: false,
        reasoningMode: 'off',
        reasoningParamFormat: 'openrouter',
        customThoughtEnabled: false,
        temperature: 0.2,
        maxTokens: 4096,
        timeoutMs: 25000,
      }),
      () => 'test-key'
    );

  try {
    // 1. Mid-stream stall timeout logs streamed reasoning/content counts and retries cleanly to succeed on attempt 2
    let callNum = 0;
    const retriesSeen: Array<{ retryNumber: number; category: string; reason: string }> = [];
    globalThis.fetch = (async () => {
      callNum++;
      if (callNum === 1) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"reasoning":"silent think","content":"{\\"action\\":{\\"type\\":\\"wait\\""}}]}\n\n'
              )
            );
            // Intentionally leave stream open so timeoutSignal triggers mid-stream
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response(
        JSON.stringify({
          model: 'nvidia/nemotron-3.5-lightning:free',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  action: { type: 'click', target: 'el-1', summary: 'Click item' },
                  visual_summary: 'Clicked item.',
                  agent_text: 'Clicking item.',
                  should_call_myself: true,
                  task: { title: 'Test', summary: 'Step', approach: 'Direct', status: 'processing' },
                  task_status: 'processing',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const adapter = mkAdapter();
    const res = await adapter.generate({
      systemInstruction: 'sys',
      messages: [{ role: 'user', text: 'click el-1' }],
      responseSchema: { properties: { action: { type: 'object' } } },
      maxRetries: 2,
      onRetry: (evt) => retriesSeen.push({ retryNumber: evt.retryNumber, category: evt.category, reason: evt.reason }),
    });

    assert.equal(callNum, 2);
    assert.equal(res.attemptsUsed, 2);
    assert.equal(res.routeReason, 'custom_endpoint:retry_1');
    assert.equal(res.parsed.action.target, 'el-1');
    assert.equal(retriesSeen.length, 1);
    assert.equal(retriesSeen[0].category, 'INFERENCE_UPSTREAM_HTTP_ERROR');

    const progressLog = warnLogs.find((l) => l.includes('[LLM Timeout Progress]'));
    assert.ok(progressLog, warnLogs.join('\n'));
    assert.ok(progressLog.includes('phase=streaming'), progressLog);
    assert.ok(progressLog.includes('chunks=1'), progressLog);
    assert.ok(progressLog.includes('reasoningChars=12'), progressLog);
    assert.ok(progressLog.includes('contentChars=24'), progressLog);

    // 2. Exhausted waiting_headers timeouts throw retryable LlmDiagnosticError with phase diagnostics
    warnLogs.length = 0;
    let stallCalls = 0;
    globalThis.fetch = ((_url: any, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        stallCalls++;
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason || new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        });
      })) as typeof fetch;

    await assert.rejects(
      () =>
        adapter.generate({
          systemInstruction: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          maxRetries: 1,
        }),
      (err: unknown) =>
        err instanceof LlmDiagnosticError &&
        err.category === 'INFERENCE_UPSTREAM_HTTP_ERROR' &&
        err.retryable === true &&
        err.diagnostics.phase === 'waiting_headers' &&
        err.diagnostics.chunksReceived === 0
    );
    assert.equal(stallCalls, 2);
    assert.ok(warnLogs.some((l) => l.includes('[LLM Timeout Progress]') && l.includes('phase=waiting_headers')));

    // 3. Caller abort signal aborts immediately without retrying
    let abortCalls = 0;
    const callerAc = new AbortController();
    globalThis.fetch = ((_url: any, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        abortCalls++;
        setTimeout(() => callerAc.abort(), 10);
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted by caller', 'AbortError'));
        });
      })) as typeof fetch;

    await assert.rejects(
      () =>
        adapter.generate({
          systemInstruction: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          maxRetries: 2,
          signal: callerAc.signal,
        }),
      (err: any) => err?.name === 'AbortError'
    );
    assert.equal(abortCalls, 1);
  } finally {
    for (const t of testTimers) clearTimeout(t);
    globalThis.fetch = origFetch;
    (AbortSignal as any).timeout = origAbortTimeout;
    console.warn = origWarn;
    console.error = origError;
  }
});

test('live classifyAxtIcons returns immediately without blocking on CLIP ONNX and warms cache in background', async () => {
  clearAxtIconCacheForTests();
  const clipReady = await warmUpAxtIconClassifier();

  const batch = Array.from({ length: 15 }, (_, i) => ({
    hash: `bg-miss-${i}`,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="${2 + (i % 5)}" y="2" width="3" height="20" fill="currentColor"/><rect x="11" y="${12 - (i % 6)}" width="11" height="2" fill="currentColor"/><circle cx="19" cy="5" r="2" fill="currentColor"/></svg>`,
  }));

  const t0 = Date.now();
  const livePass = await classifyAxtIcons(batch, { waitForClip: false, maxClipWaitMs: 0 });
  const elapsedMs = Date.now() - t0;

  // Must not stall live click / getState (~2000ms+ before fix)
  assert.ok(elapsedMs < 100, `Expected non-blocking live classification (<100ms), took ${elapsedMs}ms`);
  assert.equal(livePass.get('bg-miss-0')?.stage, 'none');

  if (clipReady) {
    await waitForBackgroundClipIdleForTests();
    const cachedPass = await classifyAxtIcons([{ hash: 'bg-miss-0', svg: batch[0].svg }]);
    assert.equal(cachedPass.get('bg-miss-0')?.stage, 'cache');
  }
});

test('Task DB scopes view to active_task, last 3 recent_tasks, and total_tasks', () => {
  let db = createEmptyTaskDb();
  for (let i = 1; i <= 5; i++) {
    const prep = prepareTaskDbForPrompt(db, `Task ${i} prompt`);
    db = prep.taskDb;
    assert.equal(taskDbNeedsInitialPlanning(db), true);
    const planned = applyPlanToTaskDb(db, {
      title: `Task ${i}`,
      summary: `Summary ${i}`,
      approach: `Approach ${i}`,
      sub_tasks: [
        { title: `Step ${i}.1`, approach: 'First' },
        { title: `Step ${i}.2`, approach: 'Second' },
      ],
    });
    db = planned.taskDb;
    assert.equal(taskDbNeedsInitialPlanning(db), false);
    if (i < 5) {
      db = finalizeActiveTaskInDb(db, i % 2 === 0 ? 'failed' : 'completed').taskDb;
    }
  }

  const view = getTaskDbAgentView(db);
  assert.equal(view.total_tasks, 5);
  assert.equal(view.active_task?.title, 'Task 5');
  assert.equal(view.active_task?.sub_tasks.length, 2);
  assert.equal(view.active_task?.sub_tasks[0].status, 'active');
  assert.equal(view.active_task?.sub_tasks[1].status, 'pending');

  // Only last 3 non-active tasks are returned in reverse order (4, 3, 2 — not 1)
  assert.equal(view.recent_tasks.length, 3);
  assert.deepEqual(
    view.recent_tasks.map((t) => t.title),
    ['Task 4', 'Task 3', 'Task 2']
  );
});

test('TaskPlanner builds initial sub-tasks and preserves completed sub-tasks on replan', async () => {
  let db = prepareTaskDbForPrompt(createEmptyTaskDb(), 'Find flights Pune to BLR and save to Notion').taskDb;
  let calls = 0;
  const planner = new TaskPlanner({
    generatePlan: async ({ isReplan }) => {
      calls += 1;
      if (!isReplan) {
        return {
          parsed: {
            title: 'Flights to Notion',
            summary: 'Search flights and write top 3 to Notion',
            approach: 'Use Google Flights then Notion page',
            sub_tasks: [
              { title: 'Search Pune to BLR flights', approach: 'Pick top 3 and store in agent_memory' },
              { title: 'Open Notion flights page', approach: 'Use Quick Find to open target page' },
            ],
          },
          rawText: '{}',
          provider: 'mock',
          model: 'mock-planner',
          latencyMs: 5,
        };
      }
      return {
        parsed: {
          title: 'Flights to Notion',
          summary: 'Write stored flights to Docs instead',
          approach: 'Notion failed; use Google Docs',
          sub_tasks: [
            { title: 'Create Google Doc with flights', approach: 'Open docs.new and paste candidate table' },
          ],
        },
        rawText: '{}',
        provider: 'mock',
        model: 'mock-planner',
        latencyMs: 5,
      };
    },
  });

  const initRes = await planner.planTask({
    taskDbView: getTaskDbAgentView(db),
    browserContext: { url: 'about:blank', title: 'New Tab' },
  });
  db = applyPlanToTaskDb(db, initRes.plan).taskDb;
  let view = getTaskDbAgentView(db);
  assert.equal(view.active_task?.sub_tasks.length, 2);
  assert.equal(calls, 1);

  // Mark st-1 completed manually before triggering replan
  view.active_task!.sub_tasks[0].status = 'completed';
  db.tasks[0].sub_tasks[0].status = 'completed';

  const replanRes = await planner.planTask({
    taskDbView: getTaskDbAgentView(db),
    isReplan: true,
    whyFailed: 'Notion workspace permission denied',
    browserContext: { url: 'https://www.notion.so/', title: 'Notion' },
  });
  db = applyPlanToTaskDb(db, replanRes.plan, {
    isReplan: true,
    whyFailed: 'Notion workspace permission denied',
  }).taskDb;

  view = getTaskDbAgentView(db);
  assert.equal(view.active_task?.plan_revision, 2);
  assert.equal(view.active_task?.last_replan_reason, 'Notion workspace permission denied');
  assert.equal(view.active_task?.sub_tasks.length, 2);
  assert.equal(view.active_task?.sub_tasks[0].status, 'completed');
  assert.equal(view.active_task?.sub_tasks[0].title, 'Search Pune to BLR flights');
  assert.equal(view.active_task?.sub_tasks[1].status, 'active');
  assert.equal(view.active_task?.sub_tasks[1].title, 'Create Google Doc with flights');
});

test('Prompt builder & guardrails expose scoped Task DB view, sub-task checklist, and request_replan', async () => {
  let db = prepareTaskDbForPrompt(createEmptyTaskDb(), 'Old completed flights task').taskDb;
  db = applyPlanToTaskDb(db, {
    title: 'Flights Search',
    summary: 'Completed flights search',
    approach: 'Done',
    sub_tasks: [{ title: 'Check flights', approach: 'Google Flights' }],
  }).taskDb;
  db = finalizeActiveTaskInDb(db, 'completed').taskDb;

  db = prepareTaskDbForPrompt(db, 'Write summary in Notion').taskDb;
  db = applyPlanToTaskDb(db, {
    title: 'Notion Summary',
    summary: 'Add summary into Notion',
    approach: 'Open Notion and type summary',
    sub_tasks: [
      { title: 'Open Notion page', approach: 'Use Quick Find Ctrl+K' },
      { title: 'Paste formatted summary', approach: 'Use paste_data' },
    ],
  }).taskDb;

  const view = getTaskDbAgentView(db);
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
    active_task: view.active_task,
    agent_memory: null,
    task_db_view: view,
  });

  assert.ok(ctx.currentTurnPrompt.includes('[TASK DATABASE CONTEXT'));
  assert.ok(ctx.currentTurnPrompt.includes('Total Tasks Recorded: 2'));
  assert.ok(ctx.currentTurnPrompt.includes('[COMPLETED] (task-1) "Flights Search"'));
  assert.ok(ctx.currentTurnPrompt.includes('[>] (st-1) Open Notion page'));

  const replanNormalized = normalizeAgentDecision({
    llmResult: {
      parsed: {
        thought: 'Page read-only; requesting replan.',
        agent_text: 'Notion page is read-only; replanning.',
        action: {
          type: 'request_replan',
          why_failed: 'Target Notion page is read-only',
          summary: 'Ask planner to choose new page or Docs',
        },
        should_call_myself: true,
        task_status: 'processing',
        task: {
          title: 'Notion Summary',
          summary: 'Add summary into Notion',
          approach: 'Replanning',
          status: 'processing',
        },
      },
    },
    active_task: view.active_task,
    agent_memory: null,
    incomingMemoryState: normalizeAndBoundAgentMemory(null),
    visionAvailable: false,
    hasScreenshot: false,
    myself: true,
  });
  assert.equal(replanNormalized.actionTypeFinal, 'request_replan');
  assert.equal(replanNormalized.decision.should_call_myself, true);
  assert.equal(replanNormalized.decision.action.why_failed, 'Target Notion page is read-only');
});

test('AgentRunManager runs initial Planner before Step 1, replans on request_replan, and wipes Task DB on resetRun', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-planner-run-'));
  try {
    const plannerCalls: Array<{ isReplan: boolean; whyFailed?: string }> = [];
    const seenTaskViews: any[] = [];
    let stepNum = 0;

    const mgr = new AgentRunManager({
      persistenceDir: tmpDir,
      stepDelayMs: 5,
      beginTaskFn: () => () => {},
      plannerStateFetcher: async () => ({ url: 'https://example.com/', title: 'Start' }),
      planner: new TaskPlanner({
        generatePlan: async ({ isReplan }) => {
          plannerCalls.push({ isReplan: Boolean(isReplan) });
          if (!isReplan) {
            return {
              parsed: {
                title: 'Research & Save',
                summary: 'Gather pricing and save output',
                approach: 'Site A then save',
                sub_tasks: [
                  { title: 'Collect prices on Site A', approach: 'Open pricing page' },
                  { title: 'Save summary', approach: 'Write final note' },
                ],
              },
              rawText: '{}',
              provider: 'mock',
              model: 'mock-planner',
              latencyMs: 2,
            };
          }
          return {
            parsed: {
              title: 'Research & Save',
              summary: 'Use Site B for pricing instead',
              approach: 'Site A blocked; save from Site B',
              sub_tasks: [{ title: 'Collect prices on Site B', approach: 'Navigate to Site B' }],
            },
            rawText: '{}',
            provider: 'mock',
            model: 'mock-planner',
            latencyMs: 2,
          };
        },
      }),
      stepExecutor: async (input) => {
        stepNum += 1;
        seenTaskViews.push(input.task_db_view);
        if (stepNum === 1) {
          assert.equal(input.active_task?.sub_tasks?.length, 2);
          return {
            thought: 'Site A blocked; calling request_replan.',
            agent_text: 'Site A blocked, requesting new plan.',
            action: {
              type: 'request_replan',
              why_failed: 'Site A returned 403',
              summary: 'Replan using alternate site',
            },
            replan_request: { why_failed: 'Site A returned 403' },
            should_call_myself: true,
            task_status: 'processing',
            task: {
              title: 'Research & Save',
              summary: 'Gather pricing',
              approach: 'Blocked on Site A',
              status: 'processing',
              completed_sub_task_ids: ['st-1'],
            },
          };
        }
        assert.equal(input.active_task?.plan_revision, 2);
        assert.equal(input.active_task?.last_replan_reason, 'Site A returned 403');
        assert.equal(input.active_task?.sub_tasks?.[0]?.status, 'completed');
        assert.equal(input.active_task?.sub_tasks?.[1]?.title, 'Collect prices on Site B');
        return {
          thought: 'All sub-tasks complete.',
          agent_text: 'Collected pricing from Site B cleanly.',
          action: { type: 'finish', summary: 'Done' },
          should_call_myself: false,
          task_status: 'stop',
          task: {
            title: 'Research & Save',
            summary: 'Saved pricing',
            approach: 'Site B succeeded',
            status: 'stop',
          },
        };
      },
    });

    await mgr.startOrSendMessage({ runId: 'plan-run', prompt: 'Research & Save' });
    await new Promise((r) => setTimeout(r, 90));

    assert.equal(plannerCalls.length, 2);
    assert.equal(plannerCalls[0].isReplan, false);
    assert.equal(plannerCalls[1].isReplan, true);
    assert.equal(seenTaskViews.length, 2);

    const completedView = mgr.getTaskDbView('plan-run');
    assert.equal(completedView.total_tasks, 1);
    assert.equal(completedView.active_task, null);
    assert.equal(completedView.recent_tasks[0].status, 'completed');

    // Reset must wipe Task DB cleanly
    const afterReset = await mgr.resetRun('plan-run');
    assert.equal(afterReset.taskDbView?.total_tasks, 0);
    assert.equal(afterReset.taskDbView?.active_task, null);
    assert.equal(afterReset.activeTask, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GeminiPlannerProvider falls back cleanly to customFallback when GEMINI_API_KEY is missing', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    let fallbackCalled = false;
    const provider = new GeminiPlannerProvider({
      timeoutMs: 2000,
      customFallback: async () => {
        fallbackCalled = true;
        return {
          parsed: {
            title: 'Fallback Plan',
            summary: 'Planned via custom gateway fallback',
            approach: 'Direct execution',
            sub_tasks: [{ title: 'Step 1', approach: 'Run cleanly' }],
          },
          rawText: '{}',
          provider: 'custom',
          model: 'mock-custom-model',
          latencyMs: 3,
          fallbackUsed: true,
        };
      },
    });

    const res = await provider.generatePlan({
      systemInstruction: 'Plan',
      userPrompt: 'Do task',
      responseSchema: {},
    });
    assert.equal(fallbackCalled, true);
    assert.equal(res.provider, 'custom');
    assert.equal(res.fallbackUsed, true);
    assert.equal(res.parsed.title, 'Fallback Plan');
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('GeminiPlannerProvider defaults use active Gemini 3.x model IDs rather than deprecated 2.5 models', () => {
  assert.ok(!/^gemini-2\.5/i.test(DEFAULT_PLANNER_GEMINI_MODEL));
  assert.ok(PLANNER_FALLBACK_GEMINI_MODELS.every((m) => !/^gemini-2\.5/i.test(m)));
  assert.ok(PLANNER_FALLBACK_GEMINI_MODELS.includes('gemini-3.5-flash-lite'));
});

test('renderViewportText & readActiveControlSnapshot expose non-ARIA listbox li/div options and reset clip on position:absolute popups', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif; padding: 60px;">
          <div style="position: relative; width: 420px;">
            <div style="overflow: hidden; height: 48px;">
              <input id="from-input" type="text" placeholder="Where from?" value="Mumbai" style="width: 100%; height: 44px;" />
              <div class="dropdown" role="listbox" style="position: absolute; top: 52px; left: 0; width: 400px; background: #fff; border: 1px solid #ccc;">
                <ul class="airportList" style="list-style: none; margin: 0; padding: 0;">
                  <li style="padding: 8px;">
                    <div style="display: flex; align-items: center;">
                      <div>BOM</div>
                      <p style="margin: 0 0 0 8px;">Mumbai, IN - Chatrapati Shivaji Airport (BOM)</p>
                    </div>
                  </li>
                </ul>
                <ul class="airportList" style="list-style: none; margin: 0; padding: 0;">
                  <li style="padding: 8px;">
                    <div style="display: flex; align-items: center;">
                      <div>NMI</div>
                      <p style="margin: 0 0 0 8px;">Navi Mumbai, IN - Navi Mumbai International Airport (NMI)</p>
                    </div>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </body>
      </html>
    `);

    await page.locator('#from-input').focus();
    const ctrlSnap = await readActiveControlSnapshot(page);
    assert.equal(ctrlSnap.isCombobox, true);
    assert.equal(ctrlSnap.hasOpenListbox, true);
    assert.ok(ctrlSnap.optionCount >= 2);

    const runtime: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const fast = await renderViewportText(runtime, page);
    const parsedSnap = parseAxtSnapshot(fast.accessibilityTree);

    assert.equal(parsedSnap.options.length, 2, `Expected 2 option nodes in VTR:\n${fast.accessibilityTree}`);
    assert.ok(parsedSnap.options[0].name.includes('BOM'));
    assert.ok(parsedSnap.options[0].name.includes('Chatrapati Shivaji Airport'));
    assert.ok(parsedSnap.options[1].name.includes('NMI'));
  } finally {
    await browser.close();
  }
});

test('renderViewportText nests both inline and detached owned listboxes hierarchically under their owning input rather than hoisting them to the top', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

    // 1. Inline sibling listbox inside field wrapper (Cleartrip pattern)
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif;">
          <header style="padding: 12px;">
            <button>Offers</button>
            <button>Log in</button>
          </header>
          <main style="padding: 24px;">
            <div style="display:flex; gap: 16px;">
              <div style="position:relative; width:320px;">
                <input id="from-inline" placeholder="Where from?" value="Mumbai" style="width:100%; height:40px;" />
                <div role="listbox" style="position:absolute; top:44px; left:0; width:320px; background:#fff;">
                  <div style="padding:8px;">BOM Mumbai</div>
                  <div style="padding:8px;">NMI Navi Mumbai</div>
                </div>
              </div>
              <div style="width:320px;">
                <input id="to-inline" placeholder="Where to?" style="width:100%; height:40px;" />
              </div>
            </div>
          </main>
        </body>
      </html>
    `);
    await page.locator('#from-inline').focus();
    const runtime1: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const inlineFast = await renderViewportText(runtime1, page);
    const inlineTree = inlineFast.accessibilityTree;
    const offersIdx = inlineTree.indexOf('Offers');
    const fromIdx = inlineTree.indexOf('Where from?');
    const lbIdx = inlineTree.indexOf('listbox');
    const bomIdx = inlineTree.indexOf('BOM Mumbai');
    const toIdx = inlineTree.indexOf('Where to?');
    assert.ok(offersIdx >= 0 && offersIdx < fromIdx, `Expected Offers before Where from?:\n${inlineTree}`);
    assert.ok(fromIdx < lbIdx && lbIdx < bomIdx && bomIdx < toIdx, `Expected Where from? -> listbox -> BOM -> Where to?:\n${inlineTree}`);
    const bomEntry = Array.from(runtime1.axTargetMap.values() as Iterable<any>).find((e) => String(e?.name).includes('BOM'));
    assert.equal(bomEntry?.inOverlay, true);

    // 2. Detached body-level portal listbox linked via aria-controls (Radix/FloatingUI pattern)
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif;">
          <header style="padding: 12px;">
            <button>Top Nav</button>
          </header>
          <main style="padding: 24px;">
            <input id="from-detached" role="combobox" aria-expanded="true" aria-controls="detached-lb" placeholder="Where from?" value="Delhi" style="width:300px; height:40px;" />
            <input id="to-detached" placeholder="Where to?" style="width:300px; height:40px;" />
          </main>
          <div id="portal-root" style="position:fixed; top:110px; left:24px; z-index:999; width:300px; background:#fff;">
            <div id="detached-lb" role="listbox">
              <div role="option" style="padding:8px;">DEL New Delhi</div>
            </div>
          </div>
        </body>
      </html>
    `);
    await page.locator('#from-detached').focus();
    const runtime2: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const detachedFast = await renderViewportText(runtime2, page);
    const detTree = detachedFast.accessibilityTree;
    const dNavIdx = detTree.indexOf('Top Nav');
    const dFromIdx = detTree.indexOf('Where from?');
    const dLbIdx = detTree.indexOf('listbox');
    const dDelIdx = detTree.indexOf('DEL New Delhi');
    const dToIdx = detTree.indexOf('Where to?');
    assert.ok(dNavIdx >= 0 && dNavIdx < dFromIdx, `Expected Top Nav before Where from?:\n${detTree}`);
    assert.ok(dFromIdx < dLbIdx && dLbIdx < dDelIdx && dDelIdx < dToIdx, `Expected Where from? -> listbox -> DEL -> Where to?:\n${detTree}`);
  } finally {
    await browser.close();
  }
});

test('VTR engine prevents leaked control insides, culls text under sticky headers, merges inline paragraphs, and avoids orphaned headings', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

    // 1. Atomic control ownership, paint-stack occlusion behind fixed header, and inline paragraph compositing
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif;">
          <header style="position:fixed; top:0; left:0; width:1280px; height:84px; background:#ffffff; z-index:50; display:flex; align-items:center; padding:0 24px;">
            <a href="https://example.com/flights">Flights</a>
          </header>

          <!-- Controls directly under the fixed header (occluded) -->
          <div role="button" style="position:fixed; top:12px; left:200px; z-index:10; width:180px; height:40px;">
            <span>One way</span>
            <span>Round trip</span>
          </div>
          <div role="combobox" style="position:fixed; top:16px; left:420px; z-index:10; width:200px; height:40px;">
            <h4>Explore</h4>
            <span>Check your eligibility now</span>
          </div>

          <!-- Clipped-side control outside viewport right edge -->
          <div role="button" style="position:fixed; top:120px; left:1340px; width:140px; height:44px;">
            <h4>Login</h4>
            <span>Side clipped button text</span>
          </div>

          <!-- Prose and heading covered by the fixed header -->
          <h3 style="position:fixed; top:20px; left:700px; z-index:5; margin:0; width:240px; height:32px;">Occluded Sticky Heading</h3>
          <p style="position:fixed; top:48px; left:700px; z-index:5; margin:0; width:360px; height:28px;">Occluded prose sentence under sticky navbar.</p>

          <main style="padding: 120px 32px 32px 32px;">
            <h1>About Cleartrip</h1>
            <div class="inline-prose" style="max-width: 720px; line-height: 1.5;">
              Launched in July 2006, <a href="https://example.com/company">Cleartrip Pvt Ltd</a>., a Flipkart company, partners with <strong>global airlines</strong> and <a href="https://example.com/hotels">hotels</a> across India.
            </div>
            <div class="mixed-prose" style="margin-top: 16px;">
              Built for fast bookings <span>with instant confirmation</span> across domestic routes.
              <div style="margin-top: 8px;"><button>Book Now</button></div>
            </div>
            <p class="long-terms" style="margin-top: 12px;">
              Subject to your compliance with these Conditions of Use and any Service Terms, and your payment of any applicable fees, Amazon or its content providers grant you a limited, non-exclusive, non-transferable, non-sublicensable license to access and make personal and non-commercial use of the Amazon Services. This license does not include any resale or commercial use of any Amazon Service, or its contents; any collection and use of any product listings, descriptions, or prices; any derivative use of any Amazon Service or its contents; any downloading, copying, or other use of account information for the benefit of another merchant; or any use of data mining, robots, or similar data gathering and extraction tools.
            </p>
          </main>
        </body>
      </html>
    `);

    const runtime1: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res1 = await renderViewportText(runtime1, page);
    const tree1 = res1.accessibilityTree;

    assert.ok(!tree1.includes('text "One way"'), `Leaked child text of occluded role=button:\n${tree1}`);
    assert.ok(!tree1.includes('text "Round trip"'), `Leaked child text of occluded role=button:\n${tree1}`);
    assert.ok(!tree1.includes('heading [4] "Explore"'), `Leaked heading inside occluded combobox:\n${tree1}`);
    assert.ok(!tree1.includes('Check your eligibility now'), `Leaked span inside occluded combobox:\n${tree1}`);
    assert.ok(!tree1.includes('heading [4] "Login"'), `Leaked heading inside side-clipped button:\n${tree1}`);
    assert.ok(!tree1.includes('Side clipped button text'), `Leaked text inside side-clipped button:\n${tree1}`);
    assert.ok(!tree1.includes('Occluded Sticky Heading'), `Fixed-header covered heading leaked:\n${tree1}`);
    assert.ok(!tree1.includes('Occluded prose sentence'), `Fixed-header covered prose leaked:\n${tree1}`);

    assert.ok(
      tree1.includes('text "Launched in July 2006, Cleartrip Pvt Ltd., a Flipkart company, partners with global airlines and hotels across India."'),
      `Inline div paragraph fragmented instead of composited:\n${tree1}`
    );
    assert.ok(tree1.includes('link "Cleartrip Pvt Ltd"'), `Inline link missing:\n${tree1}`);
    assert.ok(
      tree1.includes('text "Built for fast bookings with instant confirmation across domestic routes."'),
      `Adjacent inline text fragments were not merged cleanly:\n${tree1}`
    );
    assert.ok(
      tree1.includes('for the benefit of another merchant; or any use of data mining, robots, or similar data gathering and extraction tools.'),
      `Long visible paragraph truncated prematurely:\n${tree1}`
    );
    assert.ok(tree1.includes('button "Book Now"'), tree1);

    // 2. Paired heading+body budgeting: trailing FAQs truncated by proseCharBudget must not leave orphaned headings
    const fillerLines = Array.from({ length: 145 }, (_, i) =>
      `<p style="margin:0; font-size:5px; line-height:5px;">Line ${i + 1}: compact visible detail sentence for budget stress testing with realistic sentence padding here.</p>`
    ).join('\n');
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family: sans-serif; padding: 8px;">
          <main>
            <h1 style="margin:0; font-size:8px; line-height:8px;">Travel Guide</h1>
            ${fillerLines}
            <section>
              <h2 style="margin:0; font-size:6px; line-height:6px;">FAQs About Flights</h2>
              <h2 style="margin:0; font-size:6px; line-height:6px;">What services does Cleartrip offer?</h2>
              <p style="margin:0; font-size:5px; line-height:5px;">Cleartrip offers domestic and international flight and hotel booking.</p>
              <h2 style="margin:0; font-size:6px; line-height:6px;">How do I contact support?</h2>
              <p style="margin:0; font-size:5px; line-height:5px;">You can reach 24/7 customer care from the My Trips dashboard.</p>
            </section>
          </main>
        </body>
      </html>
    `);

    const runtime2: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res2 = await renderViewportText(runtime2, page);
    const tree2 = res2.accessibilityTree;

    assert.ok(!tree2.includes('heading [2] "What services does Cleartrip offer?"'), `Orphaned FAQ heading appeared without body:\n${tree2}`);
    assert.ok(!tree2.includes('heading [2] "How do I contact support?"'), `Orphaned FAQ heading appeared without body:\n${tree2}`);
    assert.ok(!tree2.includes('heading [2] "FAQs About Flights"'), `Orphaned parent FAQ heading appeared without body:\n${tree2}`);
    assert.ok(tree2.includes('[below viewport:'), `Expected truncation marker:\n${tree2}`);
    assert.ok(tree2.includes('What services does Cleartrip offer?'), `Expected upcoming headings summary:\n${tree2}`);

    // 3. Next.js/React root container with height: 100vh & overflow: visible must not prune entire app after scrolling down
    await page.setContent(`
      <!doctype html>
      <html style="height:100%;">
        <body style="margin:0; height:100%; font-family: sans-serif;">
          <div id="__next" style="height:100%; overflow:visible;">
            <header style="height:120px; background:#fff;"><button>Top Nav</button></header>
            <main style="padding-top:1400px;">
              <h2>Scrolled Section FAQ</h2>
              <p>Visible detailed description after scrolling past 100vh root container box.</p>
              <button>Continue Booking</button>
            </main>
          </div>
        </body>
      </html>
    `);
    await page.evaluate(() => window.scrollTo(0, 1450));
    const runtime3: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res3 = await renderViewportText(runtime3, page);
    assert.equal(res3.suspectedClosedShadow, false);
    assert.ok(res3.accessibilityTree.includes('heading [2] "Scrolled Section FAQ"'), `Root container falsely pruned after scroll:\n${res3.accessibilityTree}`);
    assert.ok(res3.accessibilityTree.includes('Visible detailed description after scrolling past 100vh root container box.'), res3.accessibilityTree);
    assert.ok(res3.accessibilityTree.includes('button "Continue Booking"'), res3.accessibilityTree);
  } finally {
    await browser.close();
  }
});

test('renderViewportText nests expanded iframe popups, detached portals, and aria-controls panels directly beneath [expanded: true] triggers', async () => {
  clearAxtIconCacheForTests();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

    // 1. Google Privacy & Terms "Google apps" pattern: header button[aria-expanded="true"] owns bottom-mounted fixed iframe
    const appsIframeHtml = `
      <!doctype html>
      <html>
        <body style="margin:0; padding:12px; font-family:sans-serif; background:#fff;">
          <a href="https://www.google.com" style="display:block; margin-bottom:8px;">Search</a>
          <a href="https://maps.google.com" style="display:block; margin-bottom:8px;">Maps</a>
          <a href="https://drive.google.com" style="display:block;">Drive</a>
        </body>
      </html>
    `.replace(/"/g, '&quot;');

    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family:sans-serif;">
          <header style="display:flex; align-items:center; justify-content:space-between; padding:12px 24px; border-bottom:1px solid #ddd;">
            <a href="https://policies.google.com">Privacy & Terms</a>
            <button type="button" aria-label="Google apps" aria-expanded="true" style="padding:8px 12px;">Google apps</button>
          </header>
          <main style="padding:24px;">
            <h1>Google Privacy Policy</h1>
            <p>When you use our services, you are trusting us with your information.</p>
          </main>
          <div style="position:fixed; top:56px; right:24px; width:280px; height:220px; z-index:2000; border:1px solid #ccc; background:#fff;">
            <iframe title="Google apps" name="app" srcdoc="${appsIframeHtml}" style="width:100%; height:100%; border:0;"></iframe>
          </div>
        </body>
      </html>
    `);

    const runtime1: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res1 = await renderViewportText(runtime1, page);
    const lines1 = res1.accessibilityTree.split('\n');

    const appsBtnIdx = lines1.findIndex((l) => l.includes('button "Google apps"') && l.includes('[expanded: true]'));
    const iframeHeaderIdx = lines1.findIndex((l) => l.includes('iframe "Google apps"'));
    const searchLinkIdx = lines1.findIndex((l) => l.includes('link "Search"'));
    const driveLinkIdx = lines1.findIndex((l) => l.includes('link "Drive"'));
    const headingIdx = lines1.findIndex((l) => l.includes('heading [1] "Google Privacy Policy"'));

    assert.ok(appsBtnIdx >= 0, `Missing expanded trigger:\n${res1.accessibilityTree}`);
    assert.ok(iframeHeaderIdx > appsBtnIdx && iframeHeaderIdx < headingIdx, `Iframe header was not nested before <main>:\n${res1.accessibilityTree}`);
    assert.ok(searchLinkIdx > iframeHeaderIdx && searchLinkIdx < headingIdx, `Search link not nested under Google apps:\n${res1.accessibilityTree}`);
    assert.ok(driveLinkIdx > searchLinkIdx && driveLinkIdx < headingIdx, `Drive link not nested under Google apps:\n${res1.accessibilityTree}`);

    // Must not duplicate iframe or its links at the bottom
    assert.equal(lines1.filter((l) => l.includes('link "Search"')).length, 1, res1.accessibilityTree);
    assert.equal(lines1.filter((l) => l.includes('iframe "Google apps"')).length, 1, res1.accessibilityTree);

    // Indentation check: iframe links must be deeper than the owning button
    const btnIndent = lines1[appsBtnIdx].search(/\S/);
    const searchIndent = lines1[searchLinkIdx].search(/\S/);
    assert.ok(searchIndent > btnIndent, `Expected child link indent (${searchIndent}) > trigger indent (${btnIndent}):\n${res1.accessibilityTree}`);

    // Target map check: child iframe link preserves its child frame & viewport offset for clicking
    const parsed1 = parseAxtSnapshot(res1.accessibilityTree);
    const searchNode = parsed1.nodes.find((n) => n.role === 'link' && n.name === 'Search');
    assert.ok(searchNode, 'Expected parsed Search link node');
    const searchTarget = runtime1.axTargetMap.get(searchNode.id);
    assert.ok(searchTarget, 'Expected Search axTargetMap entry');
    assert.notEqual(searchTarget.frame, page.mainFrame(), 'Expected Search target frame to point to child iframe');
    assert.ok(searchTarget.frameOffX > 900 && searchTarget.frameOffY >= 50, `Unexpected child frame offsets: ${JSON.stringify(searchTarget)}`);

    // 2. Same-document expanded triggers: detached portal without role="menu" + separated aria-controls accordion panel
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family:sans-serif;">
          <header style="display:flex; gap:16px; padding:12px 24px; border-bottom:1px solid #ddd;">
            <button type="button" aria-expanded="true">Quick Panel</button>
          </header>
          <main style="padding:120px 24px 24px 24px;">
            <button type="button" aria-expanded="true" aria-controls="acc-body">More Info</button>
            <p>Middle content between trigger and controlled panel.</p>
            <section>
              <div id="acc-body" style="padding:12px; border:1px solid #ddd; margin-top:12px;">
                <p>Expanded accordion body text.</p>
                <button type="button">Inside Action</button>
              </div>
            </section>
          </main>
          <div class="popover" style="position:fixed; top:52px; left:24px; width:220px; padding:12px; z-index:1500; background:#fff; border:1px solid #ccc;">
            <a href="https://example.com/account">Account</a>
          </div>
        </body>
      </html>
    `);

    const runtime2: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res2 = await renderViewportText(runtime2, page);
    const lines2 = res2.accessibilityTree.split('\n');

    const quickIdx = lines2.findIndex((l) => l.includes('button "Quick Panel"') && l.includes('[expanded: true]'));
    const accountIdx = lines2.findIndex((l) => l.includes('link "Account"'));
    const moreInfoIdx = lines2.findIndex((l) => l.includes('button "More Info"') && l.includes('[expanded: true]'));
    const accTextIdx = lines2.findIndex((l) => l.includes('text "Expanded accordion body text."'));
    const insideActIdx = lines2.findIndex((l) => l.includes('button "Inside Action"'));
    const middleTextIdx = lines2.findIndex((l) => l.includes('text "Middle content between trigger and controlled panel."'));

    assert.ok(quickIdx >= 0 && accountIdx > quickIdx && accountIdx < moreInfoIdx, `Detached portal not nested under Quick Panel:\n${res2.accessibilityTree}`);
    assert.ok(moreInfoIdx >= 0 && accTextIdx > moreInfoIdx && accTextIdx < middleTextIdx, `Accordion body not nested under More Info:\n${res2.accessibilityTree}`);
    assert.ok(insideActIdx > accTextIdx && insideActIdx < middleTextIdx, `Accordion button not nested under More Info:\n${res2.accessibilityTree}`);
    assert.equal(lines2.filter((l) => l.includes('link "Account"')).length, 1, res2.accessibilityTree);
    assert.equal(lines2.filter((l) => l.includes('Inside Action')).length, 1, res2.accessibilityTree);
    assert.ok(!res2.accessibilityTree.includes('open_overlay'), `Unexpected open_overlay header for attached portal:\n${res2.accessibilityTree}`);

    // 3. Inline role="menu" sibling dropdown inside button wrapper indents cleanly under trigger
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family:sans-serif; padding:24px;">
          <main>
            <div style="position:relative; display:inline-block;">
              <button type="button" aria-haspopup="menu" aria-expanded="true">Options</button>
              <div role="menu" style="position:absolute; top:32px; left:0; width:160px; background:#fff; border:1px solid #ccc;">
                <div role="menuitem" tabindex="0" style="padding:8px;">Rename</div>
                <div role="menuitem" tabindex="0" style="padding:8px;">Delete</div>
              </div>
            </div>
            <button type="button" style="margin-left:200px;">Save</button>
          </main>
        </body>
      </html>
    `);

    const runtime3: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res3 = await renderViewportText(runtime3, page);
    const lines3 = res3.accessibilityTree.split('\n');
    const optBtnIdx = lines3.findIndex((l) => l.includes('button "Options"') && l.includes('[haspopup: menu, expanded: true]'));
    const menuLineIdx = lines3.findIndex((l) => l.trim() === 'menu');
    const renameIdx = lines3.findIndex((l) => l.includes('menuitem "Rename"'));
    const saveIdx = lines3.findIndex((l) => l.includes('button "Save"'));

    assert.ok(optBtnIdx >= 0 && menuLineIdx > optBtnIdx && renameIdx > menuLineIdx && saveIdx > renameIdx, `Inline role="menu" not nested under Options:\n${res3.accessibilityTree}`);
    const optIndent = lines3[optBtnIdx].search(/\S/);
    const menuIndent = lines3[menuLineIdx].search(/\S/);
    const renameIndent = lines3[renameIdx].search(/\S/);
    assert.ok(menuIndent > optIndent && renameIndent > menuIndent, `Expected renameIndent (${renameIndent}) > menuIndent (${menuIndent}) > optIndent (${optIndent}):\n${res3.accessibilityTree}`);

    // 4. Google Account tall titleless iframe pattern: name="account", no title, height 740px (>90% of 800px), wrapped 6 divs inside position:fixed
    const acctIframeHtml = `
      <!doctype html>
      <html>
        <body style="margin:0; padding:12px; font-family:sans-serif; background:#fff;">
          <button type="button" style="display:block; margin-bottom:8px;">Close</button>
          <a href="https://myaccount.google.com" style="display:block;">Manage your Google Account</a>
        </body>
      </html>
    `.replace(/"/g, '&quot;');

    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; font-family:sans-serif;">
          <header style="display:flex; justify-content:flex-end; padding:12px 24px; border-bottom:1px solid #ddd;">
            <button type="button" aria-label="Google Account: Toto (totowolf32@gmail.com)" aria-haspopup="true" aria-expanded="true" style="padding:8px 12px;">Account</button>
          </header>
          <main style="padding:24px;">
            <input role="combobox" aria-label="Search" aria-expanded="false" />
          </main>
          <footer style="padding:12px 24px;">
            <a href="https://google.com/ads">Advertising</a>
          </footer>
          <div style="position:fixed; top:60px; right:16px; width:400px; height:740px; z-index:991; background:#fff; border:1px solid #ccc;">
            <div><div><div><div><div><div>
              <iframe role="presentation" name="account" srcdoc="${acctIframeHtml}" style="width:100%; height:740px; border:0;"></iframe>
            </div></div></div></div></div></div>
          </div>
        </body>
      </html>
    `);

    const runtime4: any = {
      axTargetMap: new Map(),
      linkMap: new Map(),
      recordObservedUrl: () => {},
    };
    const res4 = await renderViewportText(runtime4, page);
    const lines4 = res4.accessibilityTree.split('\n');
    const acctBtnIdx = lines4.findIndex((l) => l.includes('button "Google Account: Toto') && l.includes('[haspopup: true, expanded: true]'));
    const acctIframeIdx = lines4.findIndex((l) => l.trim() === 'iframe');
    const closeBtnIdx = lines4.findIndex((l) => l.includes('button "Close"'));
    const manageIdx = lines4.findIndex((l) => l.includes('link "Manage your Google Account"'));
    const adsIdx = lines4.findIndex((l) => l.includes('link "Advertising"'));

    assert.ok(acctBtnIdx >= 0, `Missing Google Account button:\n${res4.accessibilityTree}`);
    assert.ok(acctIframeIdx > acctBtnIdx && acctIframeIdx < adsIdx, `Account iframe not nested before footer:\n${res4.accessibilityTree}`);
    assert.ok(closeBtnIdx > acctIframeIdx && manageIdx > closeBtnIdx && manageIdx < adsIdx, `Account items not nested under Account button:\n${res4.accessibilityTree}`);
    assert.equal(lines4.filter((l) => l.includes('button "Close"')).length, 1, res4.accessibilityTree);
  } finally {
    await browser.close();
  }
});





