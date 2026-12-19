import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'patchright';
import { transformSync as esbuildTransformSync } from 'esbuild';
import { parseAst } from 'vite';

import { parseAxtSnapshot } from '../actionVerification.ts';
import { renderViewportText } from '../chromium/vtrEngine.ts';
import { runWithExecTiming } from '../chromium/execTiming.ts';
import { click as chromiumClick } from '../chromium/actions/pointerActions.ts';
import { type as chromiumType } from '../chromium/actions/inputActions.ts';
import { classifyAxtIcons, clearAxtIconCacheForTests } from '../chromium/axtIcons/index.ts';
import { readActiveControlSnapshot } from '../chromium/cdpHelpers.ts';

let sharedBrowser: Browser | null = null;

function createMockRuntime(page?: Page, context?: BrowserContext) {
  const axTargetMap = new Map<string, any>();
  const linkMap = new Map<string, string>();
  const cdpSessions = new WeakMap<any, any>();
  const runtime: any = {
    context,
    pages: page ? new Map([['tab-1', page]]) : new Map(),
    activePageId: 'tab-1',
    isInitializing: false,
    tabCounter: 1,
    linkMap,
    observedUrls: new Set<string>(),
    lastNavStatusByPage: new WeakMap(),
    axTargetMap,
    cdpSessions,
    pageTitleCache: new WeakMap(),
    pageInFlightRequests: new WeakMap(),
    stealthAppliedPages: new WeakSet(),
    userDataDir: '',
    proxyConfig: { enabled: false, server: '' },
    activeTimezoneId: 'UTC',
    resolvedTimezoneCache: new Map(),
    lastStateSnapshot: null,
    lastPreviewShotAt: 0,
    init: async () => {},
    enqueueBrowserOp: async <T>(fn: () => Promise<T>) => fn(),
    invalidateStateCache: () => {},
    getActivePage: async () => page,
    getTabs: async () => (page ? [{ id: 'tab-1', title: 'Test', url: page.url(), isLoading: false }] : []),
    getCDPSession: async (p: any) => {
      if (!cdpSessions.has(p)) cdpSessions.set(p, await context!.newCDPSession(p));
      return cdpSessions.get(p);
    },
    recordObservedUrl: () => {},
    getStateUnsafe: async () => {
      const vtr = await renderViewportText(runtime, page!);
      return {
        activeTabId: 'tab-1',
        tabs: [{ id: 'tab-1', title: 'Test', url: page!.url(), isLoading: false }],
        url: page!.url(),
        title: 'Test',
        screenshotBase64: '',
        accessibilityTree: vtr.accessibilityTree,
        elementCount: axTargetMap.size,
      };
    },
  };
  return runtime;
}

before(async () => {
  sharedBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
});

after(async () => {
  await sharedBrowser?.close();
  sharedBrowser = null;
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
  const hasNameWrapper = (node: any): boolean => {
    let found = false;
    walkAst(node, (inner) => {
      if (inner.type === 'CallExpression' && inner.callee?.type === 'Identifier' && inner.callee.name === '__name') {
        found = true;
      }
    });
    return found;
  };

  const files = [...collectTsFiles(path.join(rootDir, 'chromium')), path.join(rootDir, 'chromiumManager.ts')];
  for (const file of files) {
    const transformed = esbuildTransformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', keepNames: true, format: 'esm' });
    walkAst(parseAst(transformed.code), (node) => {
      if (
        node.type === 'CallExpression' &&
        node.callee?.type === 'MemberExpression' &&
        (node.callee?.property?.name === 'evaluate' || node.callee?.property?.name === 'evaluateHandle') &&
        node.arguments?.length > 0
      ) {
        assert.equal(hasNameWrapper(node.arguments[0]), false, `Found __name() in ${path.relative(rootDir, file)}@${node.start}`);
      }
      if (/vtr[/\\]browser[^/\\]+\.ts$/.test(file) && node.type === 'FunctionDeclaration' && /^(?:registerBrowser|runBrowser)/.test(node.id?.name || '') && node.body) {
        assert.equal(hasNameWrapper(node.body), false, `Found __name() in ${node.id.name} (${path.relative(rootDir, file)})`);
      }
    });
  }
});

test('axtIcons pipeline & VTR resolve unlabeled SVG icons, <use> symbols, rotated chevrons, and header/card grouping', async () => {
  clearAxtIconCacheForTests();
  const chevronDown = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  const chevronRight = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
  const stylizedCart = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="currentColor"><path d="M2 5h4.5l3.1 14.2a2 2 0 0 0 2 1.6h12.2a2 2 0 0 0 1.9-1.4l2.8-9.4H9.2l-.6-2.8A2 2 0 0 0 6.6 5H2zm8.8 7h15.1l-2.1 7H11.9l-1.1-7z"/><circle cx="13" cy="26" r="2.6"/><circle cx="24" cy="26" r="2.6"/></svg>';

  const pass1 = await classifyAxtIcons(
    [
      { hash: 'chev-down', svg: chevronDown },
      { hash: 'chev-right', svg: chevronRight },
      { hash: 'custom-cart', svg: stylizedCart },
    ],
    { waitForClip: true, maxClipWaitMs: 30000 }
  );
  assert.equal(pass1.get('chev-down')?.label, 'dropdown arrow');
  assert.equal(pass1.get('chev-down')?.isDropdownTrigger, true);
  assert.equal(pass1.get('chev-right')?.label, 'next arrow');
  assert.equal(pass1.get('chev-right')?.isDropdownTrigger, false);
  assert.equal(pass1.get('custom-cart')?.label, 'shopping cart');

  const pass2 = await classifyAxtIcons([{ hash: 'chev-down', svg: chevronDown }]);
  assert.equal(pass2.get('chev-down')?.stage, 'cache');

  clearAxtIconCacheForTests();
  const page = await sharedBrowser!.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.setContent(`<!doctype html><html><head><style>.tw{fill:none;stroke:#222}.rot{transform:rotate(90deg)}.grid{display:flex;gap:24px;margin-top:24px}.product-card{width:240px;border:1px solid #ddd;padding:12px}</style></head><body style="margin:0;font-family:sans-serif;">
      <svg style="display:none" aria-hidden="true"><symbol id="sym-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="m21 21-4.3-4.3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></symbol></svg>
      <header style="display:flex;align-items:center;justify-content:space-between;padding:12px 24px;border-bottom:1px solid #eee;">
        <nav><ul style="display:flex;gap:16px;list-style:none;margin:0;padding:0;"><li><a href="https://example.com/deals">Deals</a></li></ul></nav>
        <div style="display:flex;align-items:center;gap:6px;border:1px solid #ccc;padding:4px 8px;">
          <svg class="tw" width="16" height="16" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8" stroke-width="2"/><path d="m21 21-4.3-4.3" stroke-width="2" stroke-linecap="round"/></svg>
          <input type="text" placeholder="Type product name" style="border:0;outline:none;" />
        </div>
        <a href="https://example.com/cart" style="display:inline-flex;align-items:center;gap:6px;">
          <svg class="tw" width="20" height="20" viewBox="0 0 24 24"><circle cx="8" cy="21" r="1" stroke-width="2"/><circle cx="19" cy="21" r="1" stroke-width="2"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>3</span>
        </a>
      </header>
      <main style="padding:24px;">
        <button type="button"><span>Category</span><svg class="tw rot" width="16" height="16" viewBox="0 0 24 24"><path stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 18 6-6-6-6"/></svg></button>
        <button type="button"><span>Continue</span><svg class="tw" width="16" height="16" viewBox="0 0 24 24"><path stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 18 6-6-6-6"/></svg></button>
        <button type="button"><svg class="tw" width="20" height="20" viewBox="0 0 24 24"><path stroke-width="2" stroke-linecap="round" d="M18 6 6 18"/><path stroke-width="2" stroke-linecap="round" d="m6 6 12 12"/></svg></button>
        <button type="button"><svg width="20" height="20"><use href="#sym-search"/></svg></button>
        <div class="grid">
          <div class="product-card"><h3>Fresho Tomato</h3>
            <button type="button"><svg class="tw" width="18" height="18" viewBox="0 0 24 24"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" stroke-width="2"/></svg></button>
            <button type="button"><span>500 g</span><svg class="tw" width="14" height="14" viewBox="0 0 24 24"><path stroke-width="2" stroke-linecap="round" d="m6 9 6 6 6-6"/></svg></button>
          </div>
          <div class="product-card"><h3>Fresho Onion</h3><button type="button">Add</button></div>
        </div>
      </main></body></html>`);

    const tree = (await renderViewportText(createMockRuntime(page), page, { waitForIconClip: true })).accessibilityTree;
    assert.ok(tree.includes('button "Category" [dropdown]'), tree);
    assert.ok(tree.includes('button "Continue" @') && !tree.includes('button "Continue" [dropdown]'), tree);
    assert.ok(tree.includes('button "close" @') && tree.includes('button "search" @'), tree);
    assert.ok(!tree.includes('item "Deals"'), tree);
    assert.ok(tree.includes('searchbox "Type product name" [icon: search]'), tree);
    assert.ok(tree.includes('link "3" (-> example.com) [icon: shopping cart]'), tree);
    assert.ok(tree.includes('card "Fresho Tomato"') && tree.includes('button "bookmark"') && tree.includes('button "500 g" [dropdown]'), tree);
  } finally {
    await page.close();
  }
});

test('VTR builds hierarchical semantic trees, unifies tables/details/prose, culls sticky occlusion, and avoids orphaned headings', async () => {
  const page = await sharedBrowser!.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    // 1. Hierarchical tree, tables, open/closed <details>, sticky occlusion culling, inline prose merge
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <header style="position:fixed;top:0;left:0;width:1280px;height:80px;background:#fff;z-index:50;display:flex;align-items:center;padding:0 24px;"><a href="/flights">Flights</a></header>
      <div role="button" style="position:fixed;top:12px;left:200px;z-index:10;width:160px;height:40px;"><span>Occluded Btn</span></div>
      <div role="button" style="position:fixed;top:120px;left:1340px;width:140px;height:44px;"><h4>SideClipped</h4></div>
      <h3 style="position:fixed;top:24px;left:600px;z-index:5;">Occluded Sticky Heading</h3>
      <div style="display:flex;gap:24px;padding:110px 24px 24px;">
        <aside aria-label="Filters" style="width:220px;"><section><h4>Brand</h4><label><input type="checkbox"/> Organic</label><button>Clear</button></section></aside>
        <main style="flex:1;">
          <section><div><div class="product-card" style="border:1px solid #ccc;padding:12px;width:220px;"><h3>Widget Pro</h3><button>Buy</button></div></div></section>
          <article class="comment-box" style="border:1px solid #ddd;padding:12px;"><h4>Alex Rivera</h4><p>Great product.</p><button>Upvote</button>
            <article class="reply-box" style="margin-left:12px;"><h4>Sam Lee</h4><p>Agreed.</p><button>Reply</button></article>
          </article>
          <div role="tree" aria-label="Workspace"><div role="treeitem" aria-expanded="true" tabindex="0">src<div role="group"><div role="treeitem" tabindex="0">index.ts</div></div></div></div>
          <div class="inline-prose">Launched in 2006, <a href="https://example.com/co">Example Co</a>. partners with <strong>airlines</strong> worldwide.</div>
          <details open><summary>Cancel?</summary><p>Click Cancel Plan in settings.</p></details>
          <details><summary>Roll over?</summary><p>SECRET_COLLAPSED_LEAK</p></details>
          <table><thead><tr><th>Tier</th><th>Price</th></tr></thead><tbody><tr><td>Starter</td><td>$0</td></tr><tr><td>Pro</td><td><button>Sales</button></td></tr></tbody></table>
        </main>
      </div></body></html>`);

    const rt1 = createMockRuntime(page);
    const tree1 = (await renderViewportText(rt1, page)).accessibilityTree;
    const lines1 = tree1.split('\n');
    assert.ok(!tree1.includes('Occluded Btn') && !tree1.includes('SideClipped') && !tree1.includes('Occluded Sticky Heading'), tree1);
    assert.ok(!tree1.includes('SECRET_COLLAPSED_LEAK'), tree1);
    assert.ok(tree1.includes('aside "Filters"') && tree1.includes('  section "Brand"'), tree1);
    assert.notEqual(lines1[lines1.indexOf('card "Widget Pro"') - 1]?.trim(), 'section', tree1);
    assert.ok(tree1.includes('comment "Alex Rivera"') && tree1.includes('  reply "Sam Lee"'), tree1);
    assert.ok(tree1.includes('tree "Workspace"') && tree1.includes('treeitem "index.ts"'), tree1);
    assert.ok(tree1.includes('text "Launched in 2006, Example Co. partners with airlines worldwide."'), tree1);
    assert.ok(tree1.includes('Click Cancel Plan in settings.') && tree1.includes('Columns: Tier | Price') && tree1.includes('Starter | $0'), tree1);
    const targets = Array.from(rt1.axTargetMap.values()) as Array<{ name: string; role: string; treePath?: string[] }>;
    assert.deepEqual(targets.find((t) => t.role === 'button' && t.name === 'Reply')?.treePath, ['comment "Alex Rivera"', 'reply "Sam Lee"']);

    // 2. Paired heading+body budget (no orphaned headings) + 100vh scroll preservation
    const filler = Array.from({ length: 145 }, (_, i) => `<p style="margin:0;font-size:5px;line-height:5px;">Line ${i + 1}: compact detail sentence for budget testing with realistic padding.</p>`).join('\n');
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;padding:8px;"><main>
      <div style="display:flex;justify-content:space-between;"><h1 style="margin:0;font-size:8px;">Guide</h1><button>Accept Policy</button></div>
      ${filler}
      <section><h2 style="margin:0;font-size:6px;">FAQs</h2><h2 style="margin:0;font-size:6px;">What is included?</h2><p style="margin:0;font-size:5px;">All core routes.</p></section>
    </main></body></html>`);
    const tree2 = (await renderViewportText(createMockRuntime(page), page)).accessibilityTree;
    assert.ok(tree2.includes('button "Accept Policy"'), tree2);
    assert.ok(!tree2.includes('heading [2] "What is included?"') && !tree2.includes('heading [2] "FAQs"'), tree2);
    assert.ok(tree2.includes('[below viewport:') && tree2.includes('What is included?'), tree2);

    await page.setContent(`<!doctype html><html style="height:100%;"><body style="margin:0;height:100%;"><div id="__next" style="height:100%;overflow:visible;">
      <main style="padding-top:1400px;"><h2>Scrolled Section FAQ</h2><button>Continue Booking</button></main></div></body></html>`);
    await page.evaluate(() => window.scrollTo(0, 1450));
    const res3 = await renderViewportText(createMockRuntime(page), page);
    assert.equal(res3.suspectedClosedShadow, false);
    assert.ok(res3.accessibilityTree.includes('button "Continue Booking"'), res3.accessibilityTree);
  } finally {
    await page.close();
  }
});

test('VTR nests non-ARIA listboxes, inline/detached portals, open_overlay options, and expanded iframe popups beneath their owners', async () => {
  const page = await sharedBrowser!.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    // 1. Non-ARIA <li> options inside clipped wrapper + active control snapshot
    await page.setContent(`<!doctype html><html><body style="margin:0;padding:60px;font-family:sans-serif;">
      <div style="position:relative;width:420px;"><div style="overflow:hidden;height:48px;">
        <input id="from-input" type="text" placeholder="Where from?" value="Mumbai" style="width:100%;height:44px;" />
        <div role="listbox" style="position:absolute;top:52px;left:0;width:400px;background:#fff;border:1px solid #ccc;">
          <ul style="list-style:none;margin:0;padding:0;"><li><div>BOM</div><p>Mumbai Airport (BOM)</p></li><li><div>NMI</div><p>Navi Mumbai (NMI)</p></li></ul>
        </div>
      </div></div></body></html>`);
    await page.locator('#from-input').focus();
    const ctrlSnap = await readActiveControlSnapshot(page);
    assert.equal(ctrlSnap.isCombobox, true);
    assert.equal(ctrlSnap.hasOpenListbox, true);
    const snap1 = parseAxtSnapshot((await renderViewportText(createMockRuntime(page), page)).accessibilityTree);
    assert.equal(snap1.options.length, 2);
    assert.ok(snap1.options[0].name.includes('BOM'));

    // 2a. Detached portal listbox owned by combobox
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <header style="padding:12px;"><button>Top Nav</button></header>
      <main style="padding:24px;">
        <input id="from-det" role="combobox" aria-expanded="true" aria-controls="det-lb" placeholder="Where from?" value="Delhi" style="width:300px;height:40px;" />
        <input id="to-det" placeholder="Where to?" style="width:300px;height:40px;" />
      </main>
      <div style="position:fixed;top:110px;left:24px;z-index:999;width:300px;background:#fff;">
        <div id="det-lb" role="listbox"><div role="option" style="padding:8px;">DEL New Delhi</div></div>
      </div></body></html>`);
    await page.locator('#from-det').focus();
    const tree2a = (await renderViewportText(createMockRuntime(page), page)).accessibilityTree;
    assert.ok(tree2a.indexOf('Where from?') < tree2a.indexOf('DEL New Delhi') && tree2a.indexOf('DEL New Delhi') < tree2a.indexOf('Where to?'), tree2a);

    // 2b. open_overlay wrapper extracts cursor:pointer location options cleanly
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <main style="padding:40px;"><button type="button">Shop now</button></main>
      <div role="button" tabindex="0" aria-expanded="true" aria-label="Select Location" style="position:fixed;top:64px;right:40px;width:360px;z-index:999;background:#fff;padding:12px;cursor:pointer;">
        <input type="search" placeholder="Search area" value="Mumbai" />
        <div style="max-height:220px;overflow-y:auto;cursor:pointer;">
          <div style="padding:10px;cursor:pointer;">Mumbai Central, Maharashtra</div>
          <div style="padding:10px;cursor:pointer;"><span>Bandra West</span><span style="display:block;font-size:12px;">Pali Hill Road</span></div>
          <div style="padding:10px;cursor:pointer;">Andheri East, Mumbai</div>
        </div>
      </div></body></html>`);
    const tree2b = (await renderViewportText(createMockRuntime(page), page)).accessibilityTree;
    assert.ok(tree2b.includes('open_overlay "Select Location"') && !tree2b.includes('button "Select Location"'), tree2b);
    assert.equal(tree2b.split('\n').filter((l) => /\bbutton\b/.test(l) && (l.includes('Mumbai Central') || l.includes('Bandra West') || l.includes('Andheri East'))).length, 3, tree2b);

    // 3. Expanded iframe popup nested under trigger + aria-controls panel
    const iframeHtml = `<!doctype html><html><body style="margin:0;padding:12px;font-family:sans-serif;"><a href="https://www.google.com">Search</a></body></html>`.replace(/"/g, '&quot;');
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <header style="display:flex;justify-content:space-between;padding:12px 24px;">
        <button type="button" aria-label="Google apps" aria-expanded="true">Google apps</button>
      </header>
      <main style="padding:24px;">
        <button type="button" aria-expanded="true" aria-controls="acc-body">More Info</button>
        <p>Middle content</p>
        <section><div id="acc-body"><p>Accordion body</p><button>Inside Action</button></div></section>
      </main>
      <div style="position:fixed;top:56px;right:24px;width:280px;height:180px;z-index:2000;background:#fff;">
        <iframe title="Google apps" name="app" srcdoc="${iframeHtml}" style="width:100%;height:100%;border:0;"></iframe>
      </div></body></html>`);

    const rt3 = createMockRuntime(page);
    const lines3 = (await renderViewportText(rt3, page)).accessibilityTree.split('\n');
    const appsIdx = lines3.findIndex((l) => l.includes('button "Google apps"') && l.includes('[expanded: true]'));
    const searchIdx = lines3.findIndex((l) => l.includes('link "Search"'));
    const moreIdx = lines3.findIndex((l) => l.includes('button "More Info"'));
    const insideIdx = lines3.findIndex((l) => l.includes('button "Inside Action"'));
    const midIdx = lines3.findIndex((l) => l.includes('text "Middle content"'));
    assert.ok(appsIdx >= 0 && searchIdx > appsIdx && searchIdx < moreIdx, lines3.join('\n'));
    assert.ok(insideIdx > moreIdx && insideIdx < midIdx, lines3.join('\n'));
    assert.equal(lines3.filter((l) => l.includes('link "Search"')).length, 1);

    const searchNode = parseAxtSnapshot(lines3.join('\n')).nodes.find((n) => n.role === 'link' && n.name === 'Search')!;
    const searchTarget = rt3.axTargetMap.get(searchNode.id);
    assert.notEqual(searchTarget.frame, page.mainFrame());
    assert.ok(searchTarget.frameOffX > 900 && searchTarget.frameOffY >= 50);
  } finally {
    await page.close();
  }
});

test('Chromium click executes hidden checkbox label, sticky-occluded button, Shadow DOM, plain-text target, and attributes combobox waits to settleMs', async () => {
  clearAxtIconCacheForTests();
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;height:2400px;">
      <header style="position:fixed;top:0;left:0;right:0;height:72px;z-index:9999;background:#111;color:#fff;padding:16px;">Sticky Header</header>
      <button id="occluded-btn" type="button" style="position:absolute;top:340px;left:24px;padding:10px 18px;">Occluded Action</button>
      <div style="margin-top:420px;padding:24px;">
        <label for="agree-box" style="display:inline-flex;align-items:center;gap:8px;padding:10px 14px;border:1px solid #888;cursor:pointer;">
          <input id="agree-box" type="checkbox" style="opacity:0;width:1px;height:1px;pointer-events:none;" /><span>Accept Terms</span>
        </label>
        <button id="plain-btn" type="button" style="margin-left:16px;padding:10px 18px;">Apply Filter</button>
        <div id="shadow-host" style="margin-top:20px;"></div>
        <div style="margin-top:24px;position:relative;">
          <input id="city-combo" type="text" role="combobox" aria-expanded="false" aria-label="Destination city" style="padding:8px;width:260px;" />
          <div id="city-list" role="listbox" style="display:none;position:absolute;top:38px;left:0;width:260px;background:#fff;border:1px solid #999;"><div role="option">San Francisco</div></div>
        </div>
      </div>
      <div id="result-log"></div>
      <script>
        const logEl = document.getElementById('result-log');
        const record = (ev) => logEl.setAttribute('data-events', ((logEl.getAttribute('data-events') || '') + ',' + ev).replace(/^,/, ''));
        document.getElementById('occluded-btn').addEventListener('click', () => record('occluded'));
        document.getElementById('agree-box').addEventListener('change', (e) => { if (e.target.checked) record('agree-checked'); });
        document.getElementById('plain-btn').addEventListener('click', () => record('plain'));
        const sr = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
        const sBtn = document.createElement('button'); sBtn.type = 'button'; sBtn.textContent = 'Shadow Submit';
        sBtn.addEventListener('click', () => record('shadow-inner')); sr.appendChild(sBtn);
        const combo = document.getElementById('city-combo');
        combo.addEventListener('input', () => setTimeout(() => { combo.setAttribute('aria-expanded', 'true'); document.getElementById('city-list').style.display = 'block'; }, 90));
      </script></body></html>`);

    const runtime = createMockRuntime(page, context);
    await renderViewportText(runtime, page);

    await page.evaluate(() => (window as any).__aiRefs.set('hidden-agree-ref', document.getElementById('agree-box')));
    runtime.axTargetMap.set('el-99', { frame: page.mainFrame(), refKey: 'hidden-agree-ref', role: 'checkbox', name: 'Accept Terms' });
    assert.equal((await chromiumClick(runtime, 'el-99', { skipScreenshot: true })).success, true);

    await page.evaluate(() => {
      window.scrollTo(0, 320);
      (window as any).__aiRefs.set('occluded-btn-ref', document.getElementById('occluded-btn'));
    });
    runtime.axTargetMap.set('el-98', { frame: page.mainFrame(), refKey: 'occluded-btn-ref', role: 'button', name: 'Occluded Action' });
    assert.equal((await chromiumClick(runtime, 'el-98', { skipScreenshot: true })).success, true);

    const shadowNode = parseAxtSnapshot((await renderViewportText(runtime, page)).accessibilityTree).nodes.find((n) => /shadow submit/i.test(n.name || ''))!;
    await chromiumClick(runtime, shadowNode.id, { skipScreenshot: true });
    await chromiumClick(runtime, 'Apply Filter', { skipScreenshot: true });

    const events = (await page.evaluate(() => document.getElementById('result-log')?.getAttribute('data-events') || '')).split(',');
    for (const expected of ['agree-checked', 'occluded', 'shadow-inner', 'plain']) {
      assert.ok(events.includes(expected), `Missing ${expected} in ${JSON.stringify(events)}`);
    }

    const comboNode = parseAxtSnapshot((await renderViewportText(runtime, page)).accessibilityTree).nodes.find((n) => /destination city/i.test(n.name || ''))!;
    const typeStart = Date.now();
    const timed = await runWithExecTiming(() => chromiumType(runtime, comboNode.id, 'San', false, { skipScreenshot: true }));
    const totalMs = Date.now() - typeStart;
    assert.equal(timed.result.success, true);
    assert.equal(timed.result.popupOpen, true);
    assert.ok(timed.settleMs >= 65 && totalMs - timed.settleMs - timed.vtrMs < totalMs);

    // Already-open default dropdown (e.g. Cleartrip popular cities) must wait for filtered options to replace stale ones
    await page.evaluate(() => {
      const list = document.getElementById('city-list')!;
      list.innerHTML =
        '<div role="option">BLR Bengaluru</div><div role="option">BOM Mumbai</div><div role="option">CCU Kolkata</div><div role="option">DEL Delhi</div>';
      list.style.display = 'block';
      const combo = document.getElementById('city-combo')!;
      combo.setAttribute('aria-expanded', 'true');
      (combo as HTMLInputElement).value = '';
      combo.addEventListener('input', () => {
        setTimeout(() => {
          list.innerHTML = '<div role="option">NMI Navi Mumbai</div><div role="option">BOM Chhatrapati Shivaji</div>';
        }, 180);
      });
    });
    const openComboNode = parseAxtSnapshot((await renderViewportText(runtime, page)).accessibilityTree).nodes.find((n) => /destination city/i.test(n.name || ''))!;
    const refreshRes = await chromiumType(runtime, openComboNode.id, 'Mumbai', false, { skipScreenshot: true });
    assert.equal(refreshRes.success, true);
    assert.equal(refreshRes.popupOpen, true);
    assert.match(refreshRes.state.accessibilityTree, /NMI Navi Mumbai/);
    assert.doesNotMatch(refreshRes.state.accessibilityTree, /CCU Kolkata/);
  } finally {
    await context.close();
  }
});

test('18. VTR emits gridcells for all rows in roving-tabindex calendars (not just the tabindex=0 row)', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;padding:24px;font-family:sans-serif;">
      <div role="grid" aria-label="February 2027">
        <div role="row">
          <div role="gridcell" tabindex="0" aria-label="Mon Feb 01 2027" style="display:inline-block;width:52px;height:48px;"><div>1</div><div>6019</div></div>
          <div role="gridcell" tabindex="-1" aria-label="Tue Feb 02 2027" style="display:inline-block;width:52px;height:48px;"><div>2</div><div>6019</div></div>
        </div>
        <div role="row">
          <div role="gridcell" tabindex="-1" aria-label="Mon Feb 08 2027" style="display:inline-block;width:52px;height:48px;"><div>8</div><div>6019</div></div>
          <div role="gridcell" tabindex="-1" aria-label="Tue Feb 09 2027" style="display:inline-block;width:52px;height:48px;"><div>9</div><div>6019</div></div>
        </div>
        <div role="row">
          <div role="gridcell" tabindex="-1" aria-label="Mon Feb 15 2027" style="display:inline-block;width:52px;height:48px;"><div>15</div><div>6670</div></div>
          <div role="gridcell" tabindex="-1" aria-label="Tue Feb 16 2027" style="display:inline-block;width:52px;height:48px;"><div>16</div><div>6669</div></div>
        </div>
      </div>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const rendered = await renderViewportText(runtime, page);
    const nodes = parseAxtSnapshot(rendered.accessibilityTree).nodes;
    for (const label of [
      'Mon Feb 01 2027',
      'Tue Feb 02 2027',
      'Mon Feb 08 2027',
      'Tue Feb 09 2027',
      'Mon Feb 15 2027',
      'Tue Feb 16 2027',
    ]) {
      assert.ok(
        nodes.some((n) => n.role === 'gridcell' && n.name === label),
        `Expected gridcell "${label}" in:\n${rendered.accessibilityTree}`
      );
    }
  } finally {
    await context.close();
  }
});
