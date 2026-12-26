import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'patchright';

import {
  buildActionReceipt,
  parseAxtSnapshot,
} from '../actionVerification.ts';
import { executeBrowserAction } from '../server/agent/actionExecutor.ts';
import {
  coerceFiniteNumber,
  normalizeActionPayload,
  normalizeActionType,
  normalizeAgentDecision,
} from '../server/agent/decisionGuardrails.ts';
import { normalizeAndBoundAgentMemory } from '../server/agent/memory.ts';
import { renderViewportText } from '../chromium/vtrEngine.ts';
import {
  clickUnsafe,
  clickVisualUnsafe,
  doubleClick,
  hover,
  rightClick,
} from '../chromium/actions/pointerActions.ts';
import { selectOption, type as typeAction } from '../chromium/actions/inputActions.ts';
import {
  findText as findTextAction,
  scroll as scrollAction,
  scrollToText as scrollToTextAction,
} from '../chromium/actions/spatialAndMacroActions.ts';
import { resolveChromiumExecutablePath } from '../chromium/runtimeUtils.ts';

function makeMockState(overrides: Record<string, any> = {}) {
  return {
    activeTabId: 'tab-1',
    tabs: [{ id: 'tab-1', title: 'Test Page', url: 'https://example.com', isLoading: false }],
    url: 'https://example.com',
    title: 'Test Page',
    screenshotBase64: '',
    accessibilityTree: '- [el-1] button "Save"',
    elementCount: 1,
    ...overrides,
  };
}

function createPlaywrightRuntime(page: any) {
  let opChain = Promise.resolve();
  const cdpSessions = new WeakMap<any, any>();
  const runtime: any = {
    context: page.context(),
    axTargetMap: new Map(),
    linkMap: new Map(),
    pageInFlightRequests: new WeakMap(),
    pages: new Map([['tab-1', page]]),
    tabCounter: 1,
    activePageId: 'tab-1',
    setupPageListeners: () => {},
    recordObservedUrl: () => {},
    init: async () => {},
    getActivePage: async () => page,
    getCDPSession: async (p: any, forceNew = false) => {
      if (!forceNew && cdpSessions.has(p)) return cdpSessions.get(p);
      const sess = await p.context().newCDPSession(p);
      cdpSessions.set(p, sess);
      return sess;
    },
    enqueueBrowserOp: <T>(fn: () => Promise<T>): Promise<T> => {
      const next = opChain.then(fn, fn);
      opChain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
    fastGotoAndReady: async (p: any, url: string) => {
      await p.goto(url, { waitUntil: 'domcontentloaded' });
    },
    getStateUnsafe: async () => {
      const vtr = await renderViewportText(runtime, page);
      return {
        activeTabId: 'tab-1',
        tabs: [{ id: 'tab-1', title: await page.title().catch(() => ''), url: page.url(), isLoading: false }],
        url: page.url(),
        title: await page.title().catch(() => ''),
        screenshotBase64: '',
        accessibilityTree: vtr.accessibilityTree,
        elementCount: vtr.elementCount,
        focusedElement: vtr.focusedElement,
      };
    },
  };
  return runtime;
}

test('decisionGuardrails normalizes action type aliases, numeric strings, and field aliases', () => {
  assert.equal(normalizeActionType('CLICK'), 'click');
  assert.equal(normalizeActionType('click_element'), 'click');
  assert.equal(normalizeActionType('left_click'), 'click');
  assert.equal(normalizeActionType('tap'), 'click');
  assert.equal(normalizeActionType('dblclick'), 'double_click');
  assert.equal(normalizeActionType('goto'), 'navigate');
  assert.equal(normalizeActionType('open_url'), 'navigate');
  assert.equal(normalizeActionType('back'), 'go_back');
  assert.equal(normalizeActionType('fill'), 'type');
  assert.equal(normalizeActionType('press'), 'press_key');
  assert.equal(normalizeActionType('wait_for'), 'wait');
  assert.equal(normalizeActionType('done'), 'finish');

  assert.equal(coerceFiniteNumber('420'), 420);
  assert.equal(coerceFiniteNumber('  12.5 '), 12.5);
  assert.equal(coerceFiniteNumber('abc'), undefined);
  assert.equal(coerceFiniteNumber(NaN), undefined);

  const act: any = {
    type: 'Scroll',
    direction: 'UP',
    amount: '350',
    x: '200',
    y: '400',
  };
  normalizeActionPayload(act);
  assert.equal(act.type, 'scroll');
  assert.equal(act.direction, 'up');
  assert.equal(act.amount, 350);
  assert.equal(act.x, 200);
  assert.equal(act.y, 400);

  const incomingMemory = normalizeAndBoundAgentMemory({});
  const { decision, actionTypeFinal } = normalizeAgentDecision({
    llmResult: {
      parsed: {
        thought: 'Open target',
        action: { type: 'click_element', target: '[el-4]', x: '110', y: '220' },
      },
      rawText: '{}',
    },
    active_task: null,
    agent_memory: incomingMemory.memory,
    incomingMemoryState: incomingMemory,
    visionAvailable: true,
    hasScreenshot: true,
    preAccessibilityTree: '- [el-4] button "Save"',
    currentUrl: 'https://example.com',
  });
  assert.equal(actionTypeFinal, 'click');
  assert.equal(decision.action.type, 'click');
  assert.equal(decision.action.x, 110);
  assert.equal(decision.action.y, 220);

  const { decision: fillDecision, actionTypeFinal: fillType } = normalizeAgentDecision({
    llmResult: {
      parsed: {
        thought: 'Fill search box',
        action: { type: 'input_text', target: 'el-2', text: 'wireless mouse' },
      },
      rawText: '{}',
    },
    active_task: null,
    agent_memory: incomingMemory.memory,
    incomingMemoryState: incomingMemory,
    visionAvailable: true,
    hasScreenshot: false,
    preAccessibilityTree: '- [el-2] textbox "Search"',
    currentUrl: 'https://example.com',
  });
  assert.equal(fillType, 'type');
  assert.equal(fillDecision.action.type, 'type');
  assert.equal(fillDecision.action.value, 'wireless mouse');
});

test('parseAxtSnapshot and buildActionReceipt support Chromium VTR, Firefox extension lines, and aliases', () => {
  const mixedSnap = [
    '- [el-1] button "Submit Order"',
    '[el-2] TEXTBOX: "Email" (type="email" [value="a@b.com"]) [FOCUSED] at (120, 240)',
    '[el-3] LINK: "Pricing" [ref="#L1"] [url="https://example.com/pricing"] at (40, 80)',
  ].join('\n');

  const parsed = parseAxtSnapshot(mixedSnap);
  assert.equal(parsed.nodes.length, 3);
  assert.equal(parsed.nodes[0].id, 'el-1');
  assert.equal(parsed.nodes[0].role, 'button');
  assert.equal(parsed.nodes[0].name, 'Submit Order');
  assert.equal(parsed.nodes[1].id, 'el-2');
  assert.equal(parsed.nodes[1].role, 'textbox');
  assert.equal(parsed.nodes[1].value, 'a@b.com');
  assert.equal(parsed.nodes[1].focused, true);
  assert.equal(parsed.nodes[2].id, 'el-3');
  assert.equal(parsed.nodes[2].role, 'link');

  const clickReceipt = buildActionReceipt(
    { type: 'click_element', target: '[el-1]' },
    makeMockState({ accessibilityTree: '- [el-1] button "Submit Order"' }),
    {
      failed: false,
      executionResult: { success: true, changed: true },
      updatedBrowserState: makeMockState({ accessibilityTree: '- [el-1] button "Order Placed"' }),
    }
  );
  assert.equal(clickReceipt.tag, 'CONFIRMED_UPDATE');

  const typeReceipt = buildActionReceipt(
    { type: 'fill', target: 'el-2', text: 'new@example.com' },
    makeMockState({ accessibilityTree: '[el-2] TEXTBOX: "Email" (type="email" [value=""]) at (120, 240)' }),
    {
      failed: false,
      executionResult: { success: true },
      updatedBrowserState: makeMockState({
        accessibilityTree: '[el-2] TEXTBOX: "Email" (type="email" [value="new@example.com"]) [FOCUSED] at (120, 240)',
      }),
    }
  );
  assert.equal(typeReceipt.tag, 'CONFIRMED_UPDATE');
});

test('executeBrowserAction routes aliases, fallbacks, and reports explicit failures for missing params or unknown types', async () => {
  const calls: Array<{ method: string; args: any[] }> = [];
  const makeMockChromium = (extra: Record<string, any> = {}) => ({
    click: async (...args: any[]) => {
      calls.push({ method: 'click', args });
      return { success: true, message: 'clicked', state: makeMockState() };
    },
    clickVisual: async (...args: any[]) => {
      calls.push({ method: 'clickVisual', args });
      return { success: true, message: 'clicked visual', state: makeMockState() };
    },
    clickAt: async (...args: any[]) => {
      calls.push({ method: 'clickAt', args });
      return { success: true, message: 'clicked at', state: makeMockState() };
    },
    doubleClick: async (...args: any[]) => {
      calls.push({ method: 'doubleClick', args });
      return { success: true, message: 'dbl clicked', state: makeMockState() };
    },
    rightClick: async (...args: any[]) => {
      calls.push({ method: 'rightClick', args });
      return { success: true, message: 'right clicked', state: makeMockState() };
    },
    hover: async (...args: any[]) => {
      calls.push({ method: 'hover', args });
      return { success: true, message: 'hovered', state: makeMockState() };
    },
    hoverAt: async (...args: any[]) => {
      calls.push({ method: 'hoverAt', args });
      return { success: true, message: 'hovered at', state: makeMockState() };
    },
    type: async (...args: any[]) => {
      calls.push({ method: 'type', args });
      return { success: true, message: 'typed', state: makeMockState() };
    },
    selectOption: async (...args: any[]) => {
      calls.push({ method: 'selectOption', args });
      return { success: true, message: 'selected', state: makeMockState() };
    },
    pressKey: async (...args: any[]) => {
      calls.push({ method: 'pressKey', args });
      return { success: true, message: 'pressed', state: makeMockState() };
    },
    pasteData: async (...args: any[]) => {
      calls.push({ method: 'pasteData', args });
      return { success: true, message: 'pasted', state: makeMockState() };
    },
    scroll: async (...args: any[]) => {
      calls.push({ method: 'scroll', args });
      return makeMockState(extra.scrollState || {});
    },
    scrollToText: async (...args: any[]) => {
      calls.push({ method: 'scrollToText', args });
      return { success: true, message: 'scrolled to text', state: makeMockState() };
    },
    navigate: async (...args: any[]) => {
      calls.push({ method: 'navigate', args });
      return makeMockState();
    },
    openTab: async (...args: any[]) => {
      calls.push({ method: 'openTab', args });
      return makeMockState();
    },
    goBack: async (...args: any[]) => {
      calls.push({ method: 'goBack', args });
      return makeMockState();
    },
    getState: async () => makeMockState(),
    ...extra,
  });

  const mgr = makeMockChromium();

  // 1. click with alias & (x, y) fallback
  await executeBrowserAction(mgr, { type: 'Click_Element', target: 'el-1' });
  assert.equal(calls.at(-1)?.method, 'click');
  assert.equal(calls.at(-1)?.args[0], 'el-1');

  await executeBrowserAction(mgr, { type: 'click', x: '150', y: '260' });
  assert.equal(calls.at(-1)?.method, 'clickAt');
  assert.deepEqual(calls.at(-1)?.args.slice(0, 2), [150, 260]);

  // 2. click_visual strips [el-5] brackets -> click('el-5')
  await executeBrowserAction(mgr, { type: 'click_visual', target: '[el-5]' });
  assert.equal(calls.at(-1)?.method, 'click');
  assert.equal(calls.at(-1)?.args[0], 'el-5');

  // 3. fill with text alias -> type with clean value
  await executeBrowserAction(mgr, { type: 'fill', target: 'el-2', text: 'hello world' });
  assert.equal(calls.at(-1)?.method, 'type');
  assert.equal(calls.at(-1)?.args[1], 'hello world');

  // 4. press_key with value alias, paste_data with data alias, goto with target alias
  await executeBrowserAction(mgr, { type: 'press', value: 'Enter' });
  assert.equal(calls.at(-1)?.method, 'pressKey');
  assert.equal(calls.at(-1)?.args[0], 'Enter');

  await executeBrowserAction(mgr, { type: 'paste_data', data: 'row1\trow2' });
  assert.equal(calls.at(-1)?.method, 'pasteData');
  assert.equal(calls.at(-1)?.args[0].data, 'row1\trow2');

  await executeBrowserAction(mgr, { type: 'goto', target: 'https://example.com/' });
  assert.equal(calls.at(-1)?.method, 'navigate');
  assert.equal(calls.at(-1)?.args[0], 'https://example.com/');

  // 5. scroll uppercase 'UP' + numeric string amount
  await executeBrowserAction(mgr, { type: 'scroll', direction: 'UP', amount: '500' });
  assert.equal(calls.at(-1)?.method, 'scroll');
  assert.equal(calls.at(-1)?.args[0], 'up');
  assert.equal(calls.at(-1)?.args[1], 500);

  // 6. finish returns clean completion result, missing params & unknown actions fail explicitly
  const finishRes = await executeBrowserAction(mgr, { type: 'finish' });
  assert.equal(finishRes.failed, false);
  assert.equal(finishRes.executionResult?.success, true);

  const emptyClick = await executeBrowserAction(mgr, { type: 'click' });
  assert.equal(emptyClick.failed, true);
  assert.match(String(emptyClick.errorMessage), /requires/i);

  const unknownRes = await executeBrowserAction(mgr, { type: 'totally_bogus_action' });
  assert.equal(unknownRes.failed, true);
  assert.match(String(unknownRes.errorMessage), /Unsupported or unknown action/i);

  const zeroScrollMgr = makeMockChromium({ scrollState: { lastScrollResult: { moved: false, deltaY: 0, error: 'At boundary' } } });
  const zeroScrollRes = await executeBrowserAction(zeroScrollMgr, { type: 'scroll', direction: 'down' });
  assert.equal(zeroScrollRes.failed, true);
  assert.match(String(zeroScrollRes.errorMessage), /At boundary/);

  // 7. Firefox-like manager routing for click (x, y) -> mouseClickCoordinates & selectOption
  const ffCalls: string[] = [];
  const ffMgr = {
    click: async (t: string) => { ffCalls.push(`click:${t}`); return { success: true, message: 'ok', state: makeMockState() }; },
    mouseClickCoordinates: async (x: number, y: number) => { ffCalls.push(`mouse:${x},${y}`); return makeMockState(); },
    selectOption: async (t: string, v: string) => { ffCalls.push(`select:${t}=${v}`); return { success: true, message: 'ok', state: makeMockState() }; },
    getState: async () => makeMockState(),
  };
  await executeBrowserAction(ffMgr, { type: 'click', x: 320, y: 180 });
  await executeBrowserAction(ffMgr, { type: 'select_option', target: 'el-4', value: 'Pro' });
  assert.deepEqual(ffCalls, ['mouse:320,180', 'select:el-4=Pro']);
});

test('Chromium pointer, input, and scroll actions handle PointerEvent, SVG buttons, child frames after scroll, selects, and CSS selectors', async () => {
  const exe = resolveChromiumExecutablePath();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...(exe ? { executablePath: exe } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const childHtml = `
      <!doctype html>
      <html>
        <body style="margin:0; padding:12px;">
          <button id="iframe-btn" type="button" onclick="window.__iframeClicked = true; document.getElementById('out').textContent='IFRAME_OK';">Child Save</button>
          <div id="out">IDLE</div>
        </body>
      </html>
    `.replace(/"/g, '&quot;');

    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; padding:20px; font-family:sans-serif; min-height:2200px;">
          <button id="pointer-only" type="button">Pointer Action</button>
          <button id="svg-btn" type="button" aria-label="Star Item" style="display:inline-flex;align-items:center;gap:4px;">
            <svg width="16" height="16" viewBox="0 0 16 16"><path d="M8 1L10 6H15L11 9L12 15L8 12L4 15L5 9L1 6H6Z"></path></svg>
          </button>
          <label id="label-target" onclick="window.__labelClicked = true; this.textContent='Label Clicked'">Label Clickable</label>
          <div id="ctx-box" tabindex="0" style="display:inline-block;padding:8px 16px;border:1px solid #888;">Context Target</div>
          <div id="hover-box" tabindex="0" style="display:inline-block;padding:8px 16px;border:1px solid #888;">Hover Target</div>
          <select id="plan-select">
            <option value="free">Free Plan</option>
            <option value="pro">Pro Plan</option>
          </select>
          <input id="readonly-pre" type="text" readonly value="LockedValue" />
          <div id="status-log" data-events="">ready</div>
          <div style="margin-top:950px; border:1px solid #ccc; width:320px; height:120px;">
            <iframe title="Nested Actions" srcdoc="${childHtml}" style="width:100%;height:100%;border:0;"></iframe>
          </div>
          <script>
            const log = document.getElementById('status-log');
            const recordEv = (name) => {
              const cur = log.getAttribute('data-events') || '';
              log.setAttribute('data-events', cur ? cur + ',' + name : name);
            };
            document.getElementById('pointer-only').addEventListener('pointerdown', () => {
              recordEv('pointerdown');
              log.textContent = 'pointer-triggered';
            });
            document.getElementById('svg-btn').addEventListener('click', () => {
              recordEv('svg-click');
              log.textContent = 'svg-clicked';
            });
            document.getElementById('ctx-box').addEventListener('contextmenu', (e) => {
              e.preventDefault();
              recordEv('contextmenu');
              document.getElementById('ctx-box').textContent = 'Context Open';
            });
            document.getElementById('ctx-box').addEventListener('dblclick', () => {
              recordEv('dblclick');
              document.getElementById('ctx-box').textContent = 'Double Clicked';
            });
            document.getElementById('hover-box').addEventListener('mouseenter', () => {
              recordEv('mouseenter');
              document.getElementById('hover-box').setAttribute('data-hovered', 'true');
            });
          </script>
        </body>
      </html>
    `);

    const runtime = createPlaywrightRuntime(page);
    await runtime.getStateUnsafe();

    // PointerEvent-only button click
    const parsed1 = parseAxtSnapshot((await runtime.getStateUnsafe()).accessibilityTree);
    const ptrBtn = parsed1.nodes.find((n) => n.name === 'Pointer Action');
    assert.ok(ptrBtn);
    const ptrRes = await clickUnsafe(runtime, ptrBtn.id, { skipScreenshot: true });
    assert.equal(ptrRes.success, true);

    // SVG icon button click
    const svgBtn = parsed1.nodes.find((n) => n.name === 'Star Item');
    assert.ok(svgBtn);
    const svgRes = await clickUnsafe(runtime, svgBtn.id, { skipScreenshot: true });
    assert.equal(svgRes.success, true);

    // CSS selector starting with 'label' must NOT be hijacked by linkMap regex
    const labelRes = await clickUnsafe(runtime, 'label#label-target', { skipScreenshot: true });
    assert.equal(labelRes.success, true);

    // Right click & Double click & Hover
    const ctxNode = parsed1.nodes.find((n) => n.name === 'Context Target');
    assert.ok(ctxNode);
    const rightRes = await rightClick(runtime, ctxNode.id, { skipScreenshot: true });
    assert.equal(rightRes.success, true);

    const dblRes = await doubleClick(runtime, ctxNode.id, undefined, undefined, { skipScreenshot: true });
    assert.equal(dblRes.success, true);

    const hoverNode = parsed1.nodes.find((n) => n.name === 'Hover Target');
    assert.ok(hoverNode);
    const hoverRes = await hover(runtime, hoverNode.id, { skipScreenshot: true });
    assert.equal(hoverRes.success, true);

    // selectOption selects 'Pro Plan' and rejects unknown option
    const selectNode = parsed1.nodes.find((n) => n.role === 'combobox');
    assert.ok(selectNode);
    const selOk = await selectOption(runtime, selectNode.id, 'Pro Plan', { skipScreenshot: true });
    assert.equal(selOk.success, true);
    assert.equal(await page.$eval('#plan-select', (el: any) => el.value), 'pro');

    const selBad = await selectOption(runtime, selectNode.id, 'Nonexistent Tier', { skipScreenshot: true });
    assert.equal(selBad.success, false);

    // Readonly pre-filled input must NOT false-positive pass typing a different string
    const readonlyRes = await typeAction(runtime, '#readonly-pre', 'NewValue', false, { skipScreenshot: true });
    assert.equal(readonlyRes.success, false);

    // Scroll down to child iframe, then refresh VTR and click child iframe button, then test uppercase 'UP' scroll
    await page.evaluate(() => window.scrollTo(0, 700));
    const afterScrollSnap = parseAxtSnapshot((await runtime.getStateUnsafe()).accessibilityTree);
    const childBtn = afterScrollSnap.nodes.find((n) => n.name === 'Child Save');
    assert.ok(childBtn, 'Expected Child Save button inside scrolled iframe');
    // Artificially scroll page slightly further after VTR snapshot so stale frameOffY would miss unless refreshed
    await page.evaluate(() => window.scrollBy(0, 80));
    const iframeClickRes = await clickUnsafe(runtime, childBtn.id, { skipScreenshot: true });
    assert.equal(iframeClickRes.success, true);

    const iframeOut = await page.frames().find((f) => f !== page.mainFrame())?.textContent('#out');
    assert.equal(iframeOut, 'IFRAME_OK');

    const scrollUpState = await scrollAction(runtime, 'UP' as any, 300, undefined, undefined, { skipScreenshot: true });
    assert.equal(scrollUpState.lastScrollResult?.moved, true);
    assert.ok((scrollUpState.lastScrollResult?.deltaY ?? 0) < 0);

    const eventsAttr = (await page.getAttribute('#status-log', 'data-events')) || '';
    const events = eventsAttr.split(',').filter(Boolean);
    assert.ok(events.includes('pointerdown'), `Expected pointerdown in ${eventsAttr}`);
    assert.ok(events.includes('svg-click'), `Expected svg-click in ${eventsAttr}`);
    assert.ok(events.includes('contextmenu'), `Expected contextmenu in ${eventsAttr}`);
    assert.ok(events.includes('dblclick'), `Expected dblclick in ${eventsAttr}`);
    assert.ok(events.includes('mouseenter'), `Expected mouseenter in ${eventsAttr}`);
    assert.equal(await page.textContent('#label-target'), 'Label Clicked');

    // Missing el-999 returns clear failure instead of throwing
    const missingClick = await clickUnsafe(runtime, 'el-999', { skipScreenshot: true });
    assert.equal(missingClick.success, false);
  } finally {
    await browser.close();
  }
});

test('clickUnsafe and clickVisualUnsafe activate targets covered by sibling scrims or wrappers instead of clicking the cover', async () => {
  const exe = resolveChromiumExecutablePath();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...(exe ? { executablePath: exe } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; padding:40px;">
          <div style="position:relative; width:240px; height:48px;">
            <button id="menu-btn" type="button" aria-haspopup="menu" aria-expanded="false" style="width:240px; height:48px;">Open Actions</button>
            <div id="scrim" style="position:absolute; inset:0; background:transparent;"></div>
          </div>
          <div style="position:relative; margin-top:32px; width:260px; height:52px;">
            <button id="vis-btn" type="button" style="width:200px; height:40px; margin:6px;">Visual Target</button>
            <div id="vis-cover" style="position:absolute; inset:0; background:transparent;"></div>
          </div>
          <div style="margin-top:24px;">
            <a id="glued-link" href="#amazon-result" style="display:inline-block; padding:8px; width:420px;">
              <h3 style="margin:0; font-size:16px;">S$80 To S$150 - PC Gaming Keyboards / PC Accessories</h3><span>Amazon.sg</span>
            </a>
          </div>
          <script>
            document.getElementById('menu-btn').addEventListener('click', (e) => {
              e.currentTarget.setAttribute('aria-expanded', 'true');
              document.body.dataset.menuClicked = '1';
            });
            document.getElementById('scrim').addEventListener('click', () => {
              document.body.dataset.scrimClicked = '1';
            });
            document.getElementById('vis-btn').addEventListener('click', () => {
              document.body.dataset.visClicked = '1';
              document.getElementById('vis-btn').textContent = 'Visual Done';
            });
            document.getElementById('vis-cover').addEventListener('click', () => {
              document.body.dataset.visCoverClicked = '1';
            });
            document.getElementById('glued-link').addEventListener('click', (e) => {
              e.preventDefault();
              document.body.dataset.gluedLinkClicked = '1';
              e.currentTarget.querySelector('span').textContent = 'Amazon.sg Opened';
            });
          </script>
        </body>
      </html>
    `);

    const runtime = createPlaywrightRuntime(page);
    const snap = parseAxtSnapshot((await runtime.getStateUnsafe()).accessibilityTree);
    const menuNode = snap.nodes.find((n) => n.name === 'Open Actions');
    assert.ok(menuNode, 'Expected Open Actions button in VTR');

    const menuRes = await clickUnsafe(runtime, menuNode.id, { skipScreenshot: true });
    assert.equal(menuRes.success, true);

    const visRes = await clickVisualUnsafe(runtime, 'Visual Target', undefined, undefined, { skipScreenshot: true });
    assert.equal(visRes.success, true);

    // Matches VTR-concatenated link text ("...AccessoriesAmazon.sg") even when innerText inserts a space
    const gluedRes = await clickVisualUnsafe(
      runtime,
      'S$80 To S$150 - PC Gaming Keyboards / PC AccessoriesAmazon.sg',
      undefined,
      undefined,
      { skipScreenshot: true, role: 'link' }
    );
    assert.equal(gluedRes.success, true);

    const dataset = await page.evaluate(() => ({ ...document.body.dataset }));
    assert.equal(dataset.menuClicked, '1');
    assert.equal(dataset.scrimClicked, undefined);
    assert.equal(dataset.visClicked, '1');
    assert.equal(dataset.visCoverClicked, undefined);
    assert.equal(dataset.gluedLinkClicked, '1');
  } finally {
    await browser.close();
  }
});

test('Firefox extension contentScript executes click ([el-X], #L1, SVG), double_click, right_click, hover, type, select_option, drag_and_drop, scroll, and scroll_to_text', async () => {
  const contentScriptSource = fs.readFileSync(path.resolve(process.cwd(), 'firefox-extension/contentScript.js'), 'utf8');
  const exe = resolveChromiumExecutablePath();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...(exe ? { executablePath: exe } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0; padding:24px; font-family:sans-serif; min-height:2200px;">
          <button id="svg-action" type="button">
            <svg width="16" height="16"><path d="M0 0 H16 V16 H0 Z"></path></svg>
            Icon Submit
          </button>
          <a id="ext-link" href="#section-target">Jump Link</a>
          <input id="ext-input" type="text" placeholder="Query" />
          <select id="ext-select">
            <option value="alpha">Alpha</option>
            <option value="beta">Beta</option>
          </select>
          <div id="ext-box" tabindex="0" style="padding:8px; border:1px solid #888;">Action Box</div>
          <div id="drag-src" draggable="true" style="width:60px;height:40px;background:#eef;">DragMe</div>
          <div id="drag-dst" style="width:80px;height:60px;background:#efe;">DropHere</div>
          <div id="inner-scroll" style="width:240px; height:80px; overflow-y:auto; border:1px solid #999;">
            <div style="height:400px;">Scrollable inner content</div>
          </div>
          <h2 id="section-target" style="margin-top:1100px;">Bottom Target Heading</h2>
        </body>
      </html>
    `);

    await page.evaluate((src) => {
      (window as any).__ffLog = [];
      document.getElementById('svg-action')?.addEventListener('pointerdown', () => (window as any).__ffLog.push('pointerdown'));
      document.getElementById('svg-action')?.addEventListener('click', () => (window as any).__ffLog.push('click'));
      document.getElementById('ext-box')?.addEventListener('dblclick', () => (window as any).__ffLog.push('dblclick'));
      document.getElementById('ext-box')?.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        (window as any).__ffLog.push('contextmenu');
      });
      document.getElementById('ext-box')?.addEventListener('mouseenter', () => (window as any).__ffLog.push('mouseenter'));
      document.getElementById('drag-dst')?.addEventListener('drop', (e) => {
        e.preventDefault();
        (window as any).__ffLog.push('drop');
      });
      document.getElementById('drag-dst')?.addEventListener('mouseup', () => (window as any).__ffLog.push('drag-mouseup'));

      (window as any).browser = {
        runtime: {
          onMessage: {
            addListener(fn: any) {
              (window as any).__csListener = fn;
            },
          },
        },
      };
      (window as any).__dispatchCs = (action: string, params: Record<string, any> = {}) =>
        new Promise((resolve) => {
          (window as any).__csListener({ action, params }, null, resolve);
        });
      // Execute contentScript.js in the same JS realm so Element/HTMLElement constructors & __dispatchCs share globals
      (0, eval)(src);
    }, contentScriptSource);

    const snap: any = await page.evaluate(() => (window as any).__dispatchCs('getPageData'));
    assert.equal(snap.success, true);
    assert.ok(snap.elementCount >= 5);

    // Bracketed [el-1] click on SVG button
    const clickRes: any = await page.evaluate(() => (window as any).__dispatchCs('click', { target: '[el-1]' }));
    assert.equal(clickRes.success, true);

    // Direct #L1 link reference click
    const linkRes: any = await page.evaluate(() => (window as any).__dispatchCs('click', { target: '#L1' }));
    assert.equal(linkRes.success, true);

    // Focus input, then test targetless type fallback
    await page.focus('#ext-input');
    const typeRes: any = await page.evaluate(() => (window as any).__dispatchCs('type', { target: '', value: 'typed via focus' }));
    assert.equal(typeRes.success, true);
    assert.equal(await page.$eval('#ext-input', (el: any) => el.value), 'typed via focus');

    // select_option on <select>
    const selRes: any = await page.evaluate(() => (window as any).__dispatchCs('select_option', { target: '#ext-select', value: 'Beta' }));
    assert.equal(selRes.success, true);
    assert.equal(await page.$eval('#ext-select', (el: any) => el.value), 'beta');

    // right_click, double_click, hover by coordinates
    const rClickRes: any = await page.evaluate(() => (window as any).__dispatchCs('right_click', { target: '#ext-box' }));
    assert.equal(rClickRes.success, true);
    const dblRes: any = await page.evaluate(() => (window as any).__dispatchCs('double_click', { target: '#ext-box' }));
    assert.equal(dblRes.success, true);

    const boxCenter = await page.$eval('#ext-box', (el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    const hoverCoordRes: any = await page.evaluate(
      (pt) => (window as any).__dispatchCs('hover', { x: pt.x, y: pt.y }),
      boxCenter
    );
    assert.equal(hoverCoordRes.success, true);

    // drag_and_drop
    const dragRes: any = await page.evaluate(() =>
      (window as any).__dispatchCs('drag_and_drop', { source: '#drag-src', target: '#drag-dst' })
    );
    assert.equal(dragRes.success, true);

    // Inner pane scroll by coordinates + page scroll uppercase 'UP'
    const innerCenter = await page.$eval('#inner-scroll', (el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    const innerScrollRes: any = await page.evaluate(
      (pt) => (window as any).__dispatchCs('scroll', { direction: 'down', amount: 150, x: pt.x, y: pt.y }),
      innerCenter
    );
    assert.equal(innerScrollRes.lastScrollResult?.moved, true);
    assert.ok((await page.$eval('#inner-scroll', (el) => el.scrollTop)) > 0);

    await page.evaluate(() => window.scrollTo(0, 600));
    const pageUpRes: any = await page.evaluate(() =>
      (window as any).__dispatchCs('scroll', { direction: 'UP', amount: 250 })
    );
    assert.equal(pageUpRes.lastScrollResult?.moved, true);
    assert.ok(pageUpRes.lastScrollResult?.deltaY < 0);

    // scroll_to_text
    const findTextRes: any = await page.evaluate(() =>
      (window as any).__dispatchCs('scroll_to_text', { text: 'Bottom Target Heading' })
    );
    assert.equal(findTextRes.success, true);
    assert.ok((await page.evaluate(() => window.scrollY)) > 400);

    const ffLog = await page.evaluate(() => (window as any).__ffLog);
    for (const expected of ['pointerdown', 'click', 'dblclick', 'contextmenu', 'mouseenter', 'drag-mouseup']) {
      assert.ok(ffLog.includes(expected), `Expected ${expected} in ${JSON.stringify(ffLog)}`);
    }
  } finally {
    await browser.close();
  }
});

test('Chromium findText performs multi-query DOM search with curly-quote normalization and heading fallbacks, and scrollToText falls back to headings', async () => {
  const execPath = resolveChromiumExecutablePath();
  const browser = await chromium.launch({
    headless: true,
    ...(execPath ? { executablePath: execPath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <!doctype html>
      <html>
        <head><title>Long Product Page</title></head>
        <body>
          <h1>Mechanical Keyboard Pro</h1>
          <p>Compact 75% wireless keyboard with hot-swappable switches and USB-C.</p>
          <div style="height: 1600px;"></div>
          <section>
            <h2>What’s in the box</h2>
            <p>Keyboard, 2.4G dongle, USB-C cable, keycap puller, and quick start guide.</p>
          </section>
          <div style="height: 1400px;"></div>
          <section>
            <h2>Warranty &amp; Returns</h2>
            <p>30-day free return policy and 1-year limited manufacturer warranty.</p>
          </section>
          <script>const decoy = "secret_script_only_token";</script>
          <span aria-hidden="true">hidden_aria_only_token</span>
          <div style="display:none">hidden_display_only_token</div>
          <div id="shadow-host"></div>
          <script>
            const host = document.getElementById('shadow-host');
            const root = host.attachShadow({ mode: 'open' });
            const p = document.createElement('p');
            p.textContent = 'Shadow DOM note: extra warranty coverage available.';
            root.appendChild(p);
          </script>
        </body>
      </html>
    `);

    const runtime = createPlaywrightRuntime(page);

    // 1. Multi-query search with curly apostrophe + Shadow DOM match
    const multi = await findTextAction(runtime, "What's in the box|warranty", { skipScreenshot: true });
    assert.equal(multi.success, true);
    assert.equal(multi.changed, true);
    assert.ok(multi.matchCount >= 2, `Expected >=2 matches, got ${multi.matchCount}: ${multi.message}`);
    assert.ok(multi.message.includes('in the box'), multi.message);
    assert.ok(multi.message.includes('warranty'), multi.message);
    assert.ok(multi.message.includes('Shadow DOM note') || multi.message.includes('1-year limited manufacturer warranty'), multi.message);
    assert.ok(multi.matches.some((m) => m.position.includes('% down')));

    // 2. Hidden / script / aria-hidden text is ignored and 0 matches returns page headings
    const miss = await findTextAction(runtime, 'secret_script_only_token|hidden_aria_only_token|hidden_display_only_token', {
      skipScreenshot: true,
    });
    assert.equal(miss.success, true);
    assert.equal(miss.changed, false);
    assert.equal(miss.matchCount, 0);
    assert.ok(miss.headings.some((h) => h.includes('Mechanical Keyboard Pro')));
    assert.ok(miss.message.includes('Available page headings:'));

    // 3. scrollToText matches curly apostrophe text and scrolls down
    const scrolled = await scrollToTextAction(runtime, "What's in the box", { skipScreenshot: true });
    assert.equal(scrolled.success, true);
    assert.equal(scrolled.moved, true);
    assert.ok((await page.evaluate(() => window.scrollY)) > 500);

    // 4. scrollToText miss returns heading fallback pointing to find_text
    const scrollMiss = await scrollToTextAction(runtime, 'Totally Absent Section XYZ', { skipScreenshot: true });
    assert.equal(scrollMiss.success, false);
    assert.equal(scrollMiss.moved, false);
    assert.ok(scrollMiss.message.includes('find_text'), scrollMiss.message);
    assert.ok(scrollMiss.message.includes('Warranty & Returns'), scrollMiss.message);

    // 5. Real-world Amazon noise regression: dedupe repeated carousel ads, prefer whole-word "Red Switch" over "Redragon",
    // scan img[alt] swatches, report zero-match terms, support 10 terms + skipped notice, and include % down on in-view hits
    await page.setContent(`
      <!doctype html>
      <html>
        <body>
          <header><nav><a>Returns &amp; Orders</a></nav></header>
          <main>
            <a href="#">Visit the Redragon Store</a>
            <div role="radio" aria-checked="true"><img alt="Gemini Eclipse" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></div>
            <div><span>Red Switch</span></div>
            <div style="height: 2000px;"></div>
            <section id="sp_detail_carousel">
              <div class="carousel"><a>product: Merdia 104 Keys Mechanical Keyboard | Brown Switch</a></div>
              <div class="carousel"><a>product: Merdia 104 Keys Mechanical Keyboard | Brown Switch</a></div>
              <div class="carousel"><a>Merdia 104 Keys Mechanical Keyboard | Brown Switch</a></div>
            </section>
          </main>
        </body>
      </html>
    `);

    const noiseRes = await findTextAction(
      runtime,
      'red|gemini|brown|t1|t2|t3|t4|t5|t6|t7|t8_skipped',
      { skipScreenshot: true }
    );
    assert.equal(noiseRes.success, true);
    const merdiaHits = noiseRes.matches.filter((m) => m.matchedText.toLowerCase().includes('merdia'));
    assert.equal(merdiaHits.length, 1, `Expected duplicate carousel ads deduped to 1, got ${merdiaHits.length}: ${noiseRes.message}`);
    assert.ok(noiseRes.matches.some((m) => m.matchedText === 'Gemini Eclipse'), `Expected img[alt] swatch match in: ${noiseRes.message}`);
    const redMatches = noiseRes.matches.filter((m) => m.query === 'red');
    assert.equal(redMatches[0]?.matchedText, 'Red Switch', `Expected whole-word "Red Switch" ranked first, got: ${JSON.stringify(redMatches)}`);
    assert.ok(redMatches[0]?.position.includes('% down'), `Expected % down in position label, got: ${redMatches[0]?.position}`);
    assert.ok(noiseRes.message.includes('No matches for:'), noiseRes.message);
    assert.ok(noiseRes.message.includes('"t7"'), noiseRes.message);
    assert.ok(noiseRes.message.includes('skipped: t8_skipped'), noiseRes.message);
  } finally {
    await browser.close();
  }
});

