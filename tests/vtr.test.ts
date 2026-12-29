import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'patchright';
import { transformSync as esbuildTransformSync } from 'esbuild';
import { parseAst } from 'vite';

import { parseAxtSnapshot, validateNavigationUrlProvenance } from '../actionVerification.ts';
import { renderViewportText } from '../chromium/vtrEngine.ts';
import { classifyUiProfile } from '../chromium/uiClassifier.ts';
import { runWithExecTiming } from '../chromium/execTiming.ts';
import { click as chromiumClick } from '../chromium/actions/pointerActions.ts';
import { type as chromiumType } from '../chromium/actions/inputActions.ts';
import { readPage } from '../chromium/actions/spatialAndMacroActions.ts';
import { classifyAxtIcons, clearAxtIconCacheForTests } from '../chromium/axtIcons/index.ts';
import { readActiveControlSnapshot } from '../chromium/cdpHelpers.ts';
import { resolveChromiumExecutablePath } from '../chromium/runtimeUtils.ts';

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
    recordObservedUrl: (u?: string) => {
      if (u) runtime.observedUrls.add(u);
    },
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
  const exe = resolveChromiumExecutablePath();
  sharedBrowser = await chromium.launch({
    ...(exe ? { executablePath: exe } : {}),
    headless: true,
    args: ['--no-sandbox'],
  });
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
    assert.equal(
      rendered.uiProfile.mode,
      'STANDARD_DOM',
      `Expected calendar widget to classify as STANDARD_DOM, got ${rendered.uiProfile.mode}`
    );
  } finally {
    await context.close();
  }
});

test('19. classifyUiProfile requires explicit spreadsheet chrome before returning GRID_SPREADSHEET', () => {
  const vp = { width: 1280, height: 800 };

  // Generic calendar / picker / table with many gridcells and no spreadsheet chrome
  const calendarProfile = classifyUiProfile({
    signals: { gridRoleCount: 35, formulaNameHints: 0 },
    viewport: vp,
    hasCanvas: false,
    hasWorkspaceCanvas: false,
    axTargetMap: new Map(),
  });
  assert.equal(calendarProfile.mode, 'STANDARD_DOM');

  // Single large canvas (e.g. map or chart) plus a calendar grid and no spreadsheet chrome
  const mapWithCalendar = classifyUiProfile({
    signals: {
      canvasCount: 1,
      maxCanvasArea: 250000,
      maxCanvasRect: { x: 0, y: 120, width: 500, height: 500 },
      gridRoleCount: 35,
      formulaNameHints: 0,
    },
    viewport: vp,
    hasCanvas: true,
    hasWorkspaceCanvas: true,
    axTargetMap: new Map(),
  });
  assert.notEqual(mapWithCalendar.mode, 'GRID_SPREADSHEET');
  assert.equal(mapWithCalendar.mode, 'DATA_VIZ_CANVAS');

  // Google Sheets style: single canvas + Name Box A1
  const sheetsMap = new Map<string, any>([
    ['el-1', { role: 'textbox', name: 'Name box', value: 'A1', fallbackPoint: { x: 40, y: 90 } }],
    ['el-2', { role: 'canvas', name: 'Sheet', fallbackPoint: { x: 400, y: 300 } }],
  ]);
  const sheetsProfile = classifyUiProfile({
    signals: {
      canvasCount: 1,
      maxCanvasArea: 600000,
      gridRoleCount: 0,
      formulaNameHints: 1,
    },
    viewport: vp,
    hasCanvas: true,
    hasWorkspaceCanvas: true,
    axTargetMap: sheetsMap,
  });
  assert.equal(sheetsProfile.mode, 'GRID_SPREADSHEET');

  // Excel Online style: multi-canvas + Formula Bar
  const excelMap = new Map<string, any>([
    ['el-1', { role: 'textbox', name: 'Formula Bar', value: '=SUM(A1:A5)', fallbackPoint: { x: 200, y: 110 } }],
  ]);
  const excelProfile = classifyUiProfile({
    signals: {
      canvasCount: 2,
      maxCanvasArea: 500000,
      gridRoleCount: 0,
      formulaNameHints: 0,
    },
    viewport: vp,
    hasCanvas: true,
    hasWorkspaceCanvas: true,
    axTargetMap: excelMap,
  });
  assert.equal(excelProfile.mode, 'GRID_SPREADSHEET');

  // DOM spreadsheet with gridcells and explicit Formula Bar
  const domSheetProfile = classifyUiProfile({
    signals: { gridRoleCount: 12, formulaNameHints: 1 },
    viewport: vp,
    hasCanvas: false,
    hasWorkspaceCanvas: false,
    axTargetMap: new Map(),
  });
  assert.equal(domSheetProfile.mode, 'GRID_SPREADSHEET');

  // Stray formula hint without any grid or workspace canvas stays STANDARD_DOM
  const strayHintProfile = classifyUiProfile({
    signals: { gridRoleCount: 0, formulaNameHints: 1 },
    viewport: vp,
    hasCanvas: false,
    hasWorkspaceCanvas: false,
    axTargetMap: new Map(),
  });
  assert.equal(strayHintProfile.mode, 'STANDARD_DOM');
});

test('20. VTR wraps active blocking modals (ARIA and CSS-fallback) under a dialog [modal] header with indented children', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();

    // 20a. ARIA blocking modal
    await page.setContent(`<!doctype html><html><body style="margin:0;">
      <main><button>Background action</button></main>
      <div style="position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:1000;">
        <div role="dialog" aria-modal="true" aria-label="Sign in" style="width:420px;height:260px;background:#fff;padding:20px;">
          <input type="text" placeholder="Enter email" />
          <button>Continue</button>
          <p>Use your account to proceed.</p>
        </div>
      </div>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const ariaRes = await renderViewportText(runtime, page);
    const ariaLines = ariaRes.accessibilityTree.split('\n');
    const ariaHeaderIdx = ariaLines.findIndex((l) => l === 'dialog "Sign in" [modal]');
    assert.ok(ariaHeaderIdx >= 0, `Expected dialog "Sign in" [modal] header in:\n${ariaRes.accessibilityTree}`);
    assert.ok(
      ariaLines.some((l, i) => i > ariaHeaderIdx && l.startsWith('  - [el-') && l.includes('Enter email')),
      `Expected indented textbox under modal header in:\n${ariaRes.accessibilityTree}`
    );
    assert.ok(
      ariaLines.some((l, i) => i > ariaHeaderIdx && l.startsWith('  - [el-') && l.includes('button "Continue"')),
      `Expected indented button under modal header in:\n${ariaRes.accessibilityTree}`
    );
    assert.ok(
      !ariaRes.accessibilityTree.includes('Background action'),
      `Expected background page to stay suppressed in:\n${ariaRes.accessibilityTree}`
    );

    // 20b. CSS-fallback blocking modal (no role="dialog" / aria-modal)
    await page.setContent(`<!doctype html><html><body style="margin:0;">
      <main><button>Hidden behind overlay</button></main>
      <div style="position:fixed;inset:0;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;z-index:1000;">
        <div style="width:460px;height:280px;background:#fff;padding:24px;">
          <button aria-label="closeIcon">X</button>
          <input type="tel" placeholder="Enter mobile number" />
          <button>Get OTP</button>
        </div>
      </div>
    </body></html>`);

    const fallbackRes = await renderViewportText(runtime, page);
    const fbLines = fallbackRes.accessibilityTree.split('\n');
    const fbHeaderIdx = fbLines.findIndex((l) => l === 'dialog [modal]');
    assert.ok(fbHeaderIdx >= 0, `Expected dialog [modal] header for CSS fallback modal in:\n${fallbackRes.accessibilityTree}`);
    assert.ok(
      !fallbackRes.accessibilityTree.includes('open_overlay'),
      `Did not expect duplicate open_overlay header in:\n${fallbackRes.accessibilityTree}`
    );
    assert.ok(
      fbLines.some((l, i) => i > fbHeaderIdx && l.startsWith('  - [el-') && l.includes('Get OTP')),
      `Expected indented Get OTP button under modal header in:\n${fallbackRes.accessibilityTree}`
    );

    // 20c. CSS-fallback modal followed by 35 trailing <script> tags (analytics/ads)
    const trailingScripts = Array.from({ length: 35 }, () => '<script>/* noop */</script>').join('');
    await page.setContent(`<!doctype html><html><body style="margin:0;">
      <main><header><button>Offers</button></header><button>Background action</button></main>
      <div style="position:fixed;inset:0;background:rgba(0,0,0,0.2);display:flex;align-items:center;justify-content:center;z-index:100;">
        <div style="width:810px;height:437px;background:#fff;padding:24px;">
          <button aria-label="closeIcon">X</button>
          <input type="tel" placeholder="Enter mobile number" />
          <button>Get OTP</button>
        </div>
      </div>
      ${trailingScripts}
    </body></html>`);

    const scriptsRes = await renderViewportText(runtime, page);
    const scLines = scriptsRes.accessibilityTree.split('\n');
    const scHeaderIdx = scLines.findIndex((l) => l === 'dialog [modal]');
    assert.ok(
      scHeaderIdx >= 0,
      `Expected dialog [modal] header even with 35 trailing <script> tags in:\n${scriptsRes.accessibilityTree}`
    );
    assert.ok(
      !scriptsRes.accessibilityTree.includes('Offers') && !scriptsRes.accessibilityTree.includes('Background action'),
      `Expected background header/actions to stay suppressed behind modal in:\n${scriptsRes.accessibilityTree}`
    );
    assert.ok(
      scLines.some((l, i) => i > scHeaderIdx && l.startsWith('  - [el-') && l.includes('Get OTP')),
      `Expected indented Get OTP button under modal header in:\n${scriptsRes.accessibilityTree}`
    );
  } finally {
    await context.close();
  }
});

test('21. VTR wraps visible non-ARIA floating header popovers under a popover node with indented children', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <header style="position:sticky;top:0;z-index:100;height:64px;display:flex;align-items:center;justify-content:flex-end;gap:16px;padding:0 24px;background:#fff;">
        <button>Offers</button>
        <div style="position:relative;width:72px;height:64px;display:flex;align-items:center;justify-content:center;">
          <button aria-label="more options">...</button>
          <div style="position:relative;width:72px;height:0;">
            <div style="position:fixed;top:76px;left:853px;width:360px;height:300px;z-index:1002;background:#fff;padding:16px;box-shadow:0 4px 16px rgba(0,0,0,0.15);">
              <h3>Flight date change at 9</h3>
              <h3>Min. 20% off on Hotels</h3>
              <button>Login to check eligibility</button>
            </div>
          </div>
        </div>
        <button>Log in</button>
      </header>
      <main style="padding:32px;"><p>Home content</p></main>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const res = await renderViewportText(runtime, page);
    const lines = res.accessibilityTree.split('\n');
    const popIdx = lines.findIndex((l) => l.trim() === 'popover');
    assert.ok(popIdx >= 0, `Expected popover node in:\n${res.accessibilityTree}`);
    const moreLine = lines.find((l) => l.includes('button "more options"'));
    assert.ok(moreLine, `Expected button "more options" in:\n${res.accessibilityTree}`);
    const moreIndent = moreLine.length - moreLine.trimStart().length;
    const popIndent = lines[popIdx].length - lines[popIdx].trimStart().length;
    assert.equal(popIndent, moreIndent + 2, `Expected popover indented under "more options", got:\n${res.accessibilityTree}`);
    const childIndent = ' '.repeat(popIndent + 2);
    assert.ok(
      lines.some((l, i) => i > popIdx && l.startsWith(childIndent) && l.includes('Flight date change at 9')),
      `Expected indented heading under popover in:\n${res.accessibilityTree}`
    );
    assert.ok(
      lines.some((l, i) => i > popIdx && l.startsWith(childIndent) && l.includes('Login to check eligibility')),
      `Expected indented button under popover in:\n${res.accessibilityTree}`
    );
    const loginLine = lines.find((l) => l.includes('button "Log in"'));
    assert.ok(loginLine, `Expected button "Log in" in:\n${res.accessibilityTree}`);
    const loginIndent = loginLine.length - loginLine.trimStart().length;
    assert.equal(loginIndent, moreIndent, `Expected "Log in" to stay at header level (same indent as "more options"), got:\n${res.accessibilityTree}`);

    // Hidden opacity:0 popover must NOT emit popover header
    await page.setContent(`<!doctype html><html><body style="margin:0;">
      <div style="position:sticky;top:0;z-index:1000;height:64px;display:flex;align-items:center;gap:16px;">
        <button>Offers</button>
        <div style="position:relative;width:72px;height:64px;">
          <button aria-label="more options">...</button>
          <div style="position:fixed;top:76px;left:853px;width:360px;height:300px;z-index:1002;opacity:0;pointer-events:none;">
            <h3>Hidden promo</h3>
          </div>
        </div>
        <button>Log in</button>
      </div>
    </body></html>`);
    const hiddenRes = await renderViewportText(runtime, page);
    assert.ok(!hiddenRes.accessibilityTree.includes('popover'), `Did not expect hidden popover in:\n${hiddenRes.accessibilityTree}`);
    assert.ok(!hiddenRes.accessibilityTree.includes('Hidden promo'), `Did not expect hidden promo in:\n${hiddenRes.accessibilityTree}`);
  } finally {
    await context.close();
  }
});

test('22. VTR nests z-50 non-ARIA dropdown popovers under their sibling trigger and labels framed +/- SVG steppers accurately', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <section aria-label="Flight Search" style="padding:40px;">
        <div style="display:flex;align-items:center;gap:16px;">
          <div style="position:relative;width:354px;height:52px;">
            <div tabindex="0" style="width:215px;height:52px;display:flex;align-items:center;cursor:pointer;border:1px solid #ddd;padding:0 12px;">
              1 Adult, Economy
            </div>
            <div style="position:absolute;top:48px;left:0;z-index:50;width:360px;height:280px;background:#fff;box-shadow:0 4px 16px rgba(0,0,0,0.12);padding:16px;">
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
                <div><div>Adults</div><div>12+ Years</div></div>
                <div style="display:flex;align-items:center;gap:12px;">
                  <button disabled style="border:0;background:transparent;padding:0;cursor:default;">
                    <svg width="32" height="32" viewBox="0 0 32 32" fill="none"><path d="M9 16H23" stroke="#B3B3B3" stroke-linecap="round" stroke-linejoin="round"></path><rect x="0.5" y="0.5" width="31" height="31" rx="15.5" stroke="#E6E6E6"></rect></svg>
                  </button>
                  <span>1</span>
                  <button style="border:0;background:transparent;padding:0;cursor:pointer;">
                    <svg width="32" height="32" viewBox="0 0 32 32" fill="none"><rect fill="white" height="31" rx="15.5" stroke="#3366CC" width="31" x="0.5" y="0.5"></rect><path d="M16 9V23M9 16H23" stroke="#3366CC" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                  </button>
                </div>
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:8px;">
                <div style="cursor:pointer;padding:6px 12px;border:1px solid #ccc;border-radius:16px;">Economy/Premium Economy</div>
                <div style="cursor:pointer;padding:6px 12px;border:1px solid #ccc;border-radius:16px;">Business class</div>
              </div>
            </div>
          </div>
          <button>Track flights</button>
        </div>
      </section>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const res = await renderViewportText(runtime, page);
    const tree = res.accessibilityTree;
    const lines = tree.split('\n');

    const trigIdx = lines.findIndex((l) => l.includes('button "1 Adult, Economy"'));
    assert.ok(trigIdx >= 0, `Expected trigger button in:\n${tree}`);
    const trigIndent = lines[trigIdx].length - lines[trigIdx].trimStart().length;

    const popIdx = lines.findIndex((l, i) => i > trigIdx && l.trim() === 'popover');
    assert.ok(popIdx >= 0, `Expected popover node after trigger in:\n${tree}`);
    const popIndent = lines[popIdx].length - lines[popIdx].trimStart().length;
    assert.equal(popIndent, trigIndent + 2, `Expected popover indented under trigger, got:\n${tree}`);

    const childIndent = ' '.repeat(popIndent + 2);
    assert.ok(
      lines.some((l, i) => i > popIdx && l.startsWith(childIndent) && l.includes('button "remove"')),
      `Expected indented button "remove" inside popover, got:\n${tree}`
    );
    assert.ok(
      lines.some((l, i) => i > popIdx && l.startsWith(childIndent) && l.includes('button "add"')),
      `Expected indented button "add" inside popover, got:\n${tree}`
    );
    assert.ok(!tree.includes('button "info"'), `Did not expect stepper buttons mislabeled as "info":\n${tree}`);
    assert.ok(!tree.includes('card "Economy/Premium Economy"'), `Did not expect fake card title from pill button:\n${tree}`);

    const trackLine = lines.find((l) => l.includes('button "Track flights"'));
    assert.ok(trackLine, `Expected sibling "Track flights" button in:\n${tree}`);
    const trackIndent = trackLine.length - trackLine.trimStart().length;
    assert.equal(trackIndent, trigIndent, `Expected "Track flights" at same indent as trigger, got:\n${tree}`);
  } finally {
    await context.close();
  }
});

test('23. VTR emits and labels non-button cursor-pointer SVG icon controls (e.g. <i> steppers without viewBox)', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <section style="padding:40px;">
        <div style="display:flex;align-items:center;justify-content:space-between;width:320px;">
          <div><div>Adults</div><div>12+ Years</div></div>
          <div style="display:flex;align-items:center;gap:12px;">
            <i style="cursor:pointer;display:inline-flex;">
              <svg width="32" height="32" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect width="31" height="31" x="0.5" y="0.5" stroke="#3366CC" rx="15.5"></rect>
                <path d="M9 16H23" stroke="#3366CC" stroke-linecap="round" stroke-linejoin="round"></path>
              </svg>
            </i>
            <span>2</span>
            <i style="cursor:pointer;display:inline-flex;">
              <svg xmlns="http://www.w3.org/2000/svg" width="32px" height="32px" fill="none">
                <path stroke="#3366CC" stroke-linecap="round" stroke-linejoin="round" d="M16 9v14m-7-7h14"></path>
                <rect width="31" height="31" x="0.5" y="0.5" stroke="#3366CC" rx="15.5"></rect>
              </svg>
            </i>
          </div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;width:320px;margin-top:16px;">
          <div><div>Children</div><div>2 - 12 yrs</div></div>
          <div style="display:flex;align-items:center;gap:12px;">
            <i style="cursor:not-allowed;display:inline-flex;">
              <svg width="32" height="32" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect width="32" height="32" rx="16" fill="#F3F3F3"></rect>
                <path d="M9 16H23" stroke="#B3B3B3" stroke-linecap="round" stroke-linejoin="round"></path>
              </svg>
            </i>
            <span>0</span>
            <i style="cursor:pointer;display:inline-flex;">
              <svg xmlns="http://www.w3.org/2000/svg" width="32px" height="32px" fill="none">
                <path stroke="#3366CC" stroke-linecap="round" stroke-linejoin="round" d="M16 9v14m-7-7h14"></path>
                <rect width="31" height="31" x="0.5" y="0.5" stroke="#3366CC" rx="15.5"></rect>
              </svg>
            </i>
          </div>
        </div>
      </section>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const res = await renderViewportText(runtime, page);
    const tree = res.accessibilityTree;
    const removeMatches = tree.match(/button "remove"/g) || [];
    const addMatches = tree.match(/button "add"/g) || [];
    assert.equal(removeMatches.length, 1, `Expected 1 enabled remove button (not the disabled one) in:\n${tree}`);
    assert.equal(addMatches.length, 2, `Expected 2 enabled add buttons in:\n${tree}`);
    assert.ok(!tree.includes('button "info"'), `Did not expect mislabeled info buttons in:\n${tree}`);
  } finally {
    await context.close();
  }
});

test('24. VTR exposes visible aria-hidden +/- steppers and counts behind hidden range inputs without turning label wrappers into buttons', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const minusSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path d="M20.25 12.75H3.75a.75.75 0 0 1 0-1.5h16.5a.75.75 0 0 1 0 1.5"/></svg>';
    const plusSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path d="M20.25 11.25h-7.5v-7.5a.75.75 0 0 0-1.5 0v7.5h-7.5a.75.75 0 0 0 0 1.5h7.5v7.5a.75.75 0 0 0 1.5 0v-7.5h7.5a.75.75 0 0 0 0-1.5"/></svg>';
    const row = (id: string, label: string, val: number, min: number) => `
      <div style="display:flex;align-items:center;justify-content:space-between;width:286px;height:42px;cursor:pointer;">
        <div><label for="${id}" style="cursor:default;">${label}</label></div>
        <div style="position:relative;display:flex;align-items:center;justify-content:space-between;width:126px;height:42px;border:1px solid #888;cursor:pointer;">
          <input type="range" id="${id}" min="${min}" max="30" step="1" value="${val}" style="position:absolute;inset:0;width:124px;height:40px;opacity:0;pointer-events:none;" />
          <button tabindex="-1" type="button" aria-hidden="true" ${val <= min ? 'disabled' : ''} style="width:40px;height:40px;display:flex;align-items:center;justify-content:center;border:0;background:transparent;cursor:${val <= min ? 'not-allowed' : 'pointer'};">
            <span><span aria-hidden="true">${minusSvg}</span></span>
          </button>
          <span aria-hidden="true" style="display:block;width:36px;text-align:center;">${val}</span>
          <button tabindex="-1" type="button" aria-hidden="true" style="width:40px;height:40px;display:flex;align-items:center;justify-content:center;border:0;background:transparent;cursor:pointer;">
            <span><span aria-hidden="true">${plusSvg}</span></span>
          </button>
        </div>
      </div>`;

    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <main style="padding:40px;">
        <div style="position:relative;width:240px;">
          <button type="button" aria-expanded="true">Select occupancy</button>
          <div style="position:fixed;top:90px;left:40px;z-index:100;width:318px;padding:16px;background:#fff;box-shadow:0 4px 16px rgba(0,0,0,0.15);">
            ${row('group_adults', 'Adults', 2, 1)}
            ${row('group_children', 'Children', 0, 0)}
            ${row('no_rooms', 'Rooms', 1, 1)}
            <button type="button">Done</button>
          </div>
        </div>
        <div aria-hidden="true">
          <button type="button">Hidden Background</button>
        </div>
        <button type="button" aria-hidden="true">Standalone Hidden Btn</button>
      </main>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const res = await renderViewportText(runtime, page);
    const tree = res.accessibilityTree;

    assert.ok(!tree.includes('button "Adults"'), `Label wrapper must not become a button:\n${tree}`);
    assert.ok(!tree.includes('button "Children"'), `Label wrapper must not become a button:\n${tree}`);
    assert.ok(!tree.includes('button "Rooms"'), `Label wrapper must not become a button:\n${tree}`);
    assert.ok(!tree.includes('button "2"') && !tree.includes('button "0"') && !tree.includes('button "1"'), `Count spans must not become buttons:\n${tree}`);

    assert.ok(tree.includes('text "Adults"') && tree.includes('text "2"'), `Expected Adults label and count:\n${tree}`);
    assert.ok(tree.includes('text "Children"') && tree.includes('text "0"'), `Expected Children label and count:\n${tree}`);
    assert.ok(tree.includes('text "Rooms"') && tree.includes('text "1"'), `Expected Rooms label and count:\n${tree}`);

    const removeButtons = tree.split('\n').filter((l) => /button "remove"/.test(l));
    const addButtons = tree.split('\n').filter((l) => /button "add"/.test(l));
    assert.equal(removeButtons.length, 3, `Expected 3 remove buttons in:\n${tree}`);
    assert.equal(addButtons.length, 3, `Expected 3 add buttons in:\n${tree}`);
    assert.equal(removeButtons.filter((l) => l.includes('disabled: true')).length, 2, `Expected Children and Rooms remove buttons disabled in:\n${tree}`);

    assert.ok(!tree.includes('Hidden Background'), `Global aria-hidden ancestor suppression must stay intact:\n${tree}`);
    assert.ok(!tree.includes('Standalone Hidden Btn'), `Standalone aria-hidden button outside stepper must stay suppressed:\n${tree}`);
  } finally {
    await context.close();
  }
});

test('25. VTR retries once when caught on an empty mid-redirect "Loading https://..." shell', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><head><title>Loading https://example.com/</title></head><body><script>
      setTimeout(() => {
        document.title = 'Loaded Example';
        document.body.innerHTML = '<main><h1>Ready</h1><button>Continue</button></main>';
      }, 120);
    </script></body></html>`);

    const runtime = createMockRuntime(page, context);
    const res = await renderViewportText(runtime, page);
    assert.ok(
      res.title === 'Loaded Example' && res.accessibilityTree.includes('button "Continue"'),
      `Expected retry to capture loaded content, got title="${res.title}" tree:\n${res.accessibilityTree}`
    );
  } finally {
    await context.close();
  }
});

test('26. VTR splits short uniform stacked option wrappers into separate buttons without breaking cards', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const runtime = createMockRuntime(page, context);

    // 26a. Inherited cursor:pointer wrapper with short option list (textLen < 90)
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;font-size:14px;">
      <div style="padding:40px;">
        <div style="cursor:pointer;width:160px;border:1px solid #ccc;background:#fff;">
          <div style="padding:10px 12px;">1 room</div>
          <div style="padding:10px 12px;">2 rooms</div>
          <div style="padding:10px 12px;">3 rooms</div>
        </div>
      </div>
    </body></html>`);
    const resA = await renderViewportText(runtime, page);
    assert.ok(!resA.accessibilityTree.includes('button "1 room 2 rooms 3 rooms"'), `Options must not merge into one button:\n${resA.accessibilityTree}`);
    assert.ok(resA.accessibilityTree.includes('button "1 room"'), `Expected 1 room button:\n${resA.accessibilityTree}`);
    assert.ok(resA.accessibilityTree.includes('button "2 rooms"'), `Expected 2 rooms button:\n${resA.accessibilityTree}`);
    assert.ok(resA.accessibilityTree.includes('button "3 rooms"'), `Expected 3 rooms button:\n${resA.accessibilityTree}`);

    // 26b. tabindex=0 wrapper (non-pointer) with 2 explicit cursor:pointer option rows
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;font-size:14px;">
      <div style="padding:40px;">
        <div tabindex="0" style="width:180px;border:1px solid #ccc;background:#fff;">
          <div style="padding:10px 12px;cursor:pointer;">1 room</div>
          <div style="padding:10px 12px;cursor:pointer;">2 rooms</div>
        </div>
      </div>
    </body></html>`);
    const resB = await renderViewportText(runtime, page);
    assert.ok(!resB.accessibilityTree.includes('button "1 room 2 rooms"'), `Options must not merge into one button:\n${resB.accessibilityTree}`);
    assert.ok(resB.accessibilityTree.includes('button "1 room"') && resB.accessibilityTree.includes('button "2 rooms"'), `Expected separate buttons:\n${resB.accessibilityTree}`);

    // 26c. role=button wrapper with 3 uniform stacked cursor:pointer options
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;font-size:14px;">
      <div style="padding:40px;">
        <div role="button" style="width:180px;border:1px solid #ccc;background:#fff;">
          <div style="padding:10px 12px;cursor:pointer;">1 room</div>
          <div style="padding:10px 12px;cursor:pointer;">2 rooms</div>
          <div style="padding:10px 12px;cursor:pointer;">3 rooms</div>
        </div>
      </div>
    </body></html>`);
    const resC = await renderViewportText(runtime, page);
    assert.ok(!resC.accessibilityTree.includes('button "1 room 2 rooms 3 rooms"'), `role=button wrapper must split uniform options:\n${resC.accessibilityTree}`);
    assert.ok(resC.accessibilityTree.includes('button "1 room"') && resC.accessibilityTree.includes('button "3 rooms"'), `Expected separate option buttons:\n${resC.accessibilityTree}`);

    // 26d. Negative: 3-line product card with distinct typography MUST stay one button
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <div style="padding:40px;">
        <div style="cursor:pointer;width:220px;border:1px solid #ddd;padding:12px;">
          <div style="font-size:16px;font-weight:700;height:22px;">Deluxe Suite</div>
          <div style="font-size:12px;font-weight:400;height:18px;color:#666;">Free cancellation</div>
          <div style="font-size:15px;font-weight:600;height:20px;">$240</div>
        </div>
      </div>
    </body></html>`);
    const resD = await renderViewportText(runtime, page);
    const cardBtns = resD.accessibilityTree.split('\n').filter((l) => l.includes('button "'));
    assert.equal(cardBtns.length, 1, `Multi-line card must remain a single button:\n${resD.accessibilityTree}`);
  } finally {
    await context.close();
  }
});

test('27. VTR preserves sr-only radio checked state, wrapped opacity:0 overlay selects, and ARIA-trigger labels inside pointer wrappers', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const runtime = createMockRuntime(page, context);

    // 27a. Sr-only 1x1 overflow:hidden radio inputs + cursor:pointer labels inside cursor:auto wrappers
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;font-size:14px;">
      <div role="group" aria-label="Journey type" style="padding:40px;display:flex;gap:20px;">
        <div style="position:relative;cursor:auto;">
          <input id="r-ow" type="radio" name="journey" value="oneway" aria-label="One-way" checked
                 style="position:absolute;opacity:0;width:1px;height:1px;overflow:hidden;display:block;pointer-events:auto;" />
          <label for="r-ow" style="display:flex;align-items:center;gap:8px;cursor:pointer;">
            <span style="display:inline-block;width:20px;height:20px;border:2px solid #006ce4;border-radius:50%;"></span>
            <span style="display:inline-block;"><div style="cursor:pointer;">One-way</div></span>
          </label>
        </div>
        <div style="position:relative;cursor:auto;">
          <input id="r-rt" type="radio" name="journey" value="return" aria-label="Return"
                 style="position:absolute;opacity:0;width:1px;height:1px;overflow:hidden;display:block;pointer-events:auto;" />
          <label for="r-rt" style="display:flex;align-items:center;gap:8px;cursor:pointer;">
            <span style="display:inline-block;width:20px;height:20px;border:2px solid #888;border-radius:50%;"></span>
            <span style="display:inline-block;"><div style="cursor:pointer;">Return</div></span>
          </label>
        </div>
      </div>
    </body></html>`);
    const resA = await renderViewportText(runtime, page);
    const treeA = resA.accessibilityTree;
    assert.ok(treeA.includes('radio "One-way" [checked: true]'), `Expected checked radio One-way in:\n${treeA}`);
    assert.ok(treeA.includes('radio "Return"'), `Expected radio Return in:\n${treeA}`);
    assert.ok(!treeA.includes('button "One-way"') && !treeA.includes('button "Return"'), `Did not expect duplicate fake buttons in:\n${treeA}`);
    assert.equal((treeA.match(/One-way/g) || []).length, 1, `Expected single One-way entry in:\n${treeA}`);

    // 27b. Label wrapping an opacity:0 pointer-events:auto <select> overlay
    const opts = Array.from({ length: 16 }, (_, i) => `<option value="${i + 1}" ${i + 1 === 2 ? 'selected' : ''}>${i + 1}</option>`).join('');
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;font-size:14px;">
      <div style="padding:40px;">
        <div style="cursor:pointer;display:inline-block;">
          <label aria-label="Passenger selection: 2 passengers, Add or remove passengers" style="position:relative;display:flex;align-items:center;width:100px;height:48px;border:1px solid #ccc;">
            <select style="position:absolute;inset:0;width:100px;height:48px;opacity:0;pointer-events:auto;">${opts}</select>
            <span>2</span>
          </label>
        </div>
      </div>
    </body></html>`);
    const resB = await renderViewportText(runtime, page);
    const treeB = resB.accessibilityTree;
    assert.ok(
      treeB.includes('combobox "Passenger selection: 2 passengers, Add or remove passengers" (value: "2")'),
      `Expected labeled combobox with value "2" in:\n${treeB}`
    );
    assert.ok(!treeB.includes('2123456789'), `Must not dump option text into name:\n${treeB}`);
    assert.ok(!treeB.includes('text "2"'), `Must not leak duplicate text "2":\n${treeB}`);
    const refB = Array.from(runtime.axTargetMap.values()).find((v: any) => v && v.role === 'combobox') as any;
    assert.ok(refB, 'Expected combobox target in axTargetMap');
    const tagB = await page.evaluate((rk: string) => (window as any).__aiRefs?.get(rk)?.tagName, refB.refKey);
    assert.equal(tagB, 'SELECT', `Expected combobox ref to target real SELECT element, got ${tagB}`);

    // 27c. Two levels of cursor:pointer wrappers around a label with aria-label and aria-expanded (no .control)
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;font-size:14px;">
      <div style="padding:40px;">
        <div style="cursor:pointer;display:inline-block;">
          <div style="cursor:pointer;">
            <label aria-label="Passenger selection: 2 passengers, Add or remove passengers" aria-expanded="false" style="cursor:default;display:flex;align-items:center;width:96px;height:48px;border:1px solid #ccc;">
              <div style="display:flex;align-items:center;gap:8px;">
                <span aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"></circle></svg></span>
                <div><span><span>2<span aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"></path></svg></span></span></span></div>
              </div>
            </label>
          </div>
        </div>
      </div>
    </body></html>`);
    const resC = await renderViewportText(runtime, page);
    const treeC = resC.accessibilityTree;
    assert.ok(
      treeC.includes('button "Passenger selection: 2 passengers, Add or remove passengers" [expanded: false]'),
      `Expected ARIA-trigger label button in:\n${treeC}`
    );
    assert.ok(!treeC.includes('button "2"'), `Must not collapse wrapper into button "2":\n${treeC}`);
    assert.ok(!treeC.includes('text "2"'), `Must not leak duplicate text "2":\n${treeC}`);
  } finally {
    await context.close();
  }
});

test('28. axtIcons rejects false circled/box Stage 1 matches, identifies outlined user-circle and microphone, and gates decorative icon badges', async () => {
  clearAxtIconCacheForTests();
  const userCircleSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="9.5" r="3"/><path d="M6.5 19.5c1.2-2.6 3.2-4 5.5-4s4.3 1.4 5.5 4"/></svg>';
  const micSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';
  const subscriptionsSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3h12M4 6h16M3 9h18v12H3z"/><path d="M10 12.5l5 2.5-5 2.5z" fill="currentColor" stroke="none"/></svg>';
  const banCircleSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="5" y1="19" x2="19" y2="5"/></svg>';

  const stage1 = await classifyAxtIcons(
    [
      { hash: 'user-circle', svg: userCircleSvg },
      { hash: 'mic', svg: micSvg },
      { hash: 'subs', svg: subscriptionsSvg },
      { hash: 'ban', svg: banCircleSvg },
    ],
    { waitForClip: false }
  );
  assert.equal(stage1.get('user-circle')?.label, 'user account', `Expected user account, got ${JSON.stringify(stage1.get('user-circle'))}`);
  assert.equal(stage1.get('mic')?.label, 'microphone', `Expected microphone, got ${JSON.stringify(stage1.get('mic'))}`);
  assert.equal(stage1.get('subs')?.label, null, `Expected subscriptions icon rejected in Stage 1, got ${JSON.stringify(stage1.get('subs'))}`);
  assert.equal(stage1.get('ban')?.label, null, `Expected ban circle rejected in Stage 1 (not help/user), got ${JSON.stringify(stage1.get('ban'))}`);

  // Verify VTR renders button "Sign in" [icon: user account] and does not mislabel Subscriptions
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;padding:40px;">
      <button type="button" style="display:inline-flex;align-items:center;gap:6px;">${userCircleSvg}<span>Sign in</span></button>
      <a href="https://example.com/subs" style="display:inline-flex;align-items:center;gap:6px;margin-left:16px;">${subscriptionsSvg}<span>Subscriptions</span></a>
    </body></html>`);
    const tree = (await renderViewportText(createMockRuntime(page, context), page, { waitForIconClip: false })).accessibilityTree;
    assert.ok(tree.includes('button "Sign in" [icon: user account]'), `Expected Sign in with user account icon in:\n${tree}`);
    assert.ok(!tree.includes('icon: help'), `Must not label Sign in as help:\n${tree}`);
    assert.ok(!tree.includes('icon: shopping cart'), `Must not label Subscriptions as shopping cart:\n${tree}`);
  } finally {
    await context.close();
  }
});

test('29. VTR extracts full-page searchCatalog (sponsored flags, offscreen cards, canonical URLs, provenance) and skips /dp/ pages', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const searchHtml = `<!doctype html><html><head><title>Amazon.com : hot-swappable wireless mechanical keyboard</title></head><body style="margin:0;font-family:sans-serif;">
      <div class="s-main-slot">
        <div data-component-type="s-search-result" data-asin="B0SPONS001" class="AdHolder" style="padding:12px;">
          <span class="puis-sponsored-label-text">Sponsored</span>
          <h2><a href="/Sponsored-Keyboard/dp/B0SPONS001/ref=sr_1_1_sspa"><span>Sponsored Ad Keyboard</span></a></h2>
          <span class="a-price"><span class="a-offscreen">$79.99</span></span>
          <span aria-label="4.5 out of 5 stars"></span>
        </div>
        <div data-component-type="s-search-result" data-asin="B0ORGAN002" style="padding:12px;">
          <h2><a href="/RK-Wireless-Keyboard/dp/B0ORGAN002/ref=sr_1_2?qid=123"><span>RK Royal Kludge RK61 Wireless 60% Keyboard</span></a></h2>
          <span class="a-price" data-a-strike="true"><span class="a-offscreen">$69.99</span></span>
          <span class="a-price"><span class="a-offscreen">$49.99</span></span>
          <span aria-label="4.4 out of 5 stars"></span>
          <a href="#customerReviews" aria-label="3,245 ratings">3,245</a>
        </div>
        <div style="height:1200px;">Spacer pushing card 3 offscreen below fold</div>
        <div data-component-type="s-search-result" data-asin="B0OFFSC003" style="padding:12px;">
          <h2><a href="/Keychron-Wireless/dp/B0OFFSC003/ref=sr_1_8"><span>Keychron K2 Hot-Swappable Wireless Mechanical Keyboard</span></a></h2>
          <span class="a-price"><span class="a-offscreen">$74.00</span></span>
          <span aria-label="4.7 out of 5 stars"></span>
          <a href="#customerReviews" aria-label="1,120 ratings">1,120</a>
        </div>
      </div>
    </body></html>`;

    const detailHtml = `<!doctype html><html><head><title>RK61 Keyboard</title></head><body>
      <h1>RK Royal Kludge RK61</h1>
      <div id="ppd">Price $49.99</div>
    </body></html>`;

    await page.route('https://www.amazon.com/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/dp/')) {
        await route.fulfill({ status: 200, contentType: 'text/html', body: detailHtml });
      } else {
        await route.fulfill({ status: 200, contentType: 'text/html', body: searchHtml });
      }
    });

    await page.goto('https://www.amazon.com/s?k=wireless+mechanical+keyboard', { waitUntil: 'domcontentloaded' });
    const runtime = createMockRuntime(page, context);
    const res = await renderViewportText(runtime, page);

    assert.ok(Array.isArray(res.searchCatalog) && res.searchCatalog.length === 3, `Expected 3 searchCatalog items, got ${JSON.stringify(res.searchCatalog)}`);
    assert.equal(res.searchCatalog[0].sponsored, true);
    assert.equal(res.searchCatalog[0].url, 'https://www.amazon.com/dp/B0SPONS001');
    assert.equal(res.searchCatalog[1].sponsored, undefined);
    assert.equal(res.searchCatalog[1].price, '$49.99');
    assert.equal(res.searchCatalog[1].rating, '4.4★ (3,245)');
    assert.equal(res.searchCatalog[1].url, 'https://www.amazon.com/dp/B0ORGAN002');
    assert.equal(res.searchCatalog[2].title, 'Keychron K2 Hot-Swappable Wireless Mechanical Keyboard');
    assert.equal(res.searchCatalog[2].price, '$74.00');
    assert.equal(res.searchCatalog[2].url, 'https://www.amazon.com/dp/B0OFFSC003');

    const provFromObserved = validateNavigationUrlProvenance('https://www.amazon.com/dp/B0OFFSC003', {
      observedUrls: Array.from(runtime.observedUrls),
    });
    assert.equal(provFromObserved.allowed, true, 'Offscreen canonical catalog URL must be in runtime.observedUrls');

    const provFromCatalog = validateNavigationUrlProvenance('https://www.amazon.com/dp/B0OFFSC003', {
      preState: { url: page.url(), tabs: [], searchCatalog: res.searchCatalog },
    });
    assert.equal(provFromCatalog.allowed, true, 'Offscreen canonical catalog URL must pass via preState.searchCatalog');

    // Detail (/dp/) pages should NOT populate searchCatalog
    await page.goto('https://www.amazon.com/dp/B0ORGAN002', { waitUntil: 'domcontentloaded' });
    const detailRes = await renderViewportText(runtime, page);
    assert.equal(detailRes.searchCatalog?.length || 0, 0);
  } finally {
    await context.close();
  }
});

test('30. readPage extracts clean ordered text, strips style/script, formats tables with pipes, captures img alt swatches, and splits into chunks', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const longParagraphs = Array.from(
      { length: 40 },
      (_, i) => `<p>Specification section ${i + 1}: Detailed description of item attributes, dimensions, build materials, compatibility notes, and care instructions for reference.</p>`
    ).join('\n');
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;padding:24px;">
      <header><nav><a>Global Nav Header Link</a></nav></header>
      <main>
        <h1>Sample Mechanical Device</h1>
        <div id="price"><span>$59.99</span></div>
        <div role="radio" aria-checked="true"><img alt="Midnight Slate" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></div>
        <section id="contents">
          <style>.included-item { word-wrap: break-word; }</style>
          <script>window.__secret = "script_only_token_xyz";</script>
          <h2>What's in the box</h2>
          <ul>
            <li>1x Main Unit</li>
            <li>1x USB-C Cable</li>
            <li>1x User Manual</li>
          </ul>
          <table>
            <tr><th>Weight</th><td>520 g</td></tr>
            <tr><th>Warranty</th><td>2 Years</td></tr>
          </table>
        </section>
        ${longParagraphs}
      </main>
      <footer><p>Site Copyright Footer</p></footer>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    runtime.getStateUnsafe = async () => ({
      url: page.url(),
      title: 'Test Product',
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', title: 'Test Product', url: page.url() }],
      accessibilityTree: '',
      elementCount: 0,
    });

    const part1 = await readPage(runtime, 1, { skipScreenshot: true, maxChunkChars: 3000 });
    assert.equal(part1.success, true);
    assert.equal(part1.part, 1);
    assert.ok(part1.totalParts >= 2, `Expected multi-part split, got ${part1.totalParts}`);
    assert.equal(part1.isFinalPart, false);
    assert.match(part1.text, /## Sample Mechanical Device/);
    assert.match(part1.text, /\$59\.99/);
    assert.match(part1.text, /\[img: Midnight Slate\]/);
    assert.match(part1.text, /## What's in the box/);
    assert.match(part1.text, /- 1x Main Unit/);
    assert.match(part1.text, /Weight \| 520 g/);
    assert.doesNotMatch(part1.text, /word-wrap|included-item|script_only_token_xyz/);
    assert.doesNotMatch(part1.text, /Global Nav Header Link/);
    assert.doesNotMatch(part1.text, /Site Copyright Footer/);
    assert.match(part1.message, /call read_page\(\{ part: 2 \}\)/i);

    const lastPart = await readPage(runtime, 99, { skipScreenshot: true, maxChunkChars: 3000 });
    assert.equal(lastPart.part, part1.totalParts, 'Out-of-bounds part must clamp to last chunk');
    assert.equal(lastPart.isFinalPart, true);
    assert.match(lastPart.message, /END OF PAGE/);
  } finally {
    await context.close();
  }
});

test('31. VTR strips noscript/script/style/template content when computing accessible names', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body>
      <main>
        <a href="https://example.com/item/1" style="display:inline-block;width:260px;height:180px;">
          <noscript><img src="https://example.com/thmb/abcdef/282x188/filters:no_upscale():max_bytes(150000)/photo.jpg" alt="" /></noscript>
          <style>.card-badge{color:red;}</style>
          <script>window.__ignoredCardScript = 1;</script>
          <template>HIDDEN TEMPLATE TEXT</template>
          <div class="card-title">Easy Sample Dish</div>
          <span class="card-meta">117 Ratings</span>
        </a>
        <div id="lbl-1"><noscript><img src="https://example.com/x.png" /></noscript> Filter by rating</div>
        <button aria-labelledby="lbl-1" style="width:160px;height:40px;"></button>
      </main>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const { accessibilityTree } = await renderViewportText(runtime, page);
    assert.doesNotMatch(accessibilityTree, /<img\s+src=/i);
    assert.doesNotMatch(accessibilityTree, /card-badge|__ignoredCardScript|HIDDEN TEMPLATE TEXT/);
    assert.match(accessibilityTree, /link "Easy Sample Dish 117 Ratings"/);
    assert.match(accessibilityTree, /button "Filter by rating"/);
  } finally {
    await context.close();
  }
});

test('32. VTR keeps non-modal in-flow role="dialog" sidebars and toolbars in-place without [modal] or inOverlay', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <header style="height:64px;display:flex;align-items:center;padding:0 16px;">
        <a href="https://example.com/">Home</a>
        <input type="search" placeholder="Search items" />
      </header>
      <div style="display:flex;padding:16px;gap:24px;">
        <aside style="width:220px;">
          <div role="dialog" aria-label="Filters" style="position:relative;">
            <h2>Popular Brands</h2>
            <a href="https://example.com/brand-a">Brand A</a>
            <label><input type="checkbox" /> Free Shipping</label>
          </div>
        </aside>
        <main style="flex:1;">
          <div role="dialog" style="position:relative;">
            <button>Sort by Featured</button>
          </div>
          <article><h3>Sample Laptop</h3><a href="https://example.com/laptop">View laptop</a></article>
        </main>
      </div>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const { accessibilityTree } = await renderViewportText(runtime, page);
    const headerIdx = accessibilityTree.indexOf('header');
    const filtersIdx = accessibilityTree.indexOf('dialog "Filters"');
    assert.ok(headerIdx >= 0 && filtersIdx > headerIdx, `Expected dialog "Filters" after header, not hoisted:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('[modal]'), `Did not expect [modal] for non-modal in-flow role="dialog":\n${accessibilityTree}`);
    assert.ok(accessibilityTree.includes('link "Brand A"'), accessibilityTree);
    assert.ok(accessibilityTree.includes('button "Sort by Featured"'), accessibilityTree);

    const targets = Array.from(runtime.axTargetMap.values()) as Array<{ name: string; inOverlay?: boolean }>;
    const brandTarget = targets.find((t) => t.name === 'Brand A');
    const sortTarget = targets.find((t) => t.name === 'Sort by Featured');
    assert.equal(brandTarget?.inOverlay, false, 'Sidebar filter link should not be flagged inOverlay');
    assert.equal(sortTarget?.inOverlay, false, 'Results toolbar button should not be flagged inOverlay');
  } finally {
    await context.close();
  }
});

test('33. Pass 2 paint-visibility gap check recovers split aria-hidden prices and hidden-select dropdowns without Pass 1 patches or doubling', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;padding:24px;">
      <style>
        .sr-only {
          position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
          overflow: hidden; clip: rect(0px, 0px, 0px, 0px); white-space: nowrap; border: 0;
        }
      </style>
      <main>
        <h1>Acer Test Laptop</h1>
        <p>Limited Time Deal</p>
        <!-- Split price with clip sr-only sibling (Pass 1 skips BOTH in this snapshot) -->
        <div>
          <span class="sr-only">S$649.00</span>
          <span aria-hidden="true" style="display:inline-block;font-size:20px;">
            <span>S$</span><span>649<span>.</span></span><span>00</span>
          </span>
        </div>
        <!-- Split price with NO sr-only sibling AND visually collapsed decimal dot -->
        <div>
          <span style="display:inline-block;font-size:0;">
            <span aria-hidden="true" style="display:inline-block;font-size:0;">
              <span style="font-size:13px;">S$</span><span style="font-size:28px;">803<span style="opacity:0;font-size:0;">.</span></span><span style="font-size:13px;">64</span>
            </span>
          </span>
        </div>
        <!-- European split price with visually collapsed decimal comma -->
        <div>
          <span aria-hidden="true" style="display:inline-block;">
            <span style="font-size:13px;">€</span><span style="font-size:28px;">49<span style="opacity:0;font-size:0;">,</span></span><span style="font-size:13px;">99</span>
          </span>
        </div>
        <!-- Struck-through list price -->
        <div>
          <span aria-hidden="true" data-a-strike="true" style="display:inline-block;text-decoration:line-through;font-size:14px;">
            <span>S$</span><span>999.00</span>
          </span>
        </div>
        <!-- Multi-level aria-hidden label backed by expanded opacity:0 sr-only sibling -->
        <div style="position:relative;margin:8px 0;">
          <span style="position:absolute;opacity:0;font-size:14px;">0% was claimed</span>
          <div>
            <div aria-hidden="true" style="display:flex;">
              <div>
                <span style="font-size:12px;">0% claimed</span>
              </div>
            </div>
          </div>
        </div>
        <a href="https://example.com/learn">Learn More.</a>
        <div style="margin:12px 0;">
          <span class="dd-wrap">
            <label for="deep-qty" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);">Quantity:</label>
            <select id="deep-qty" name="quantity" style="position:absolute;width:1px;height:1px;opacity:0;visibility:hidden;">
              <option value="1" selected>1</option>
              <option value="2">2</option>
            </select>
            <span aria-hidden="true" style="display:inline-flex;align-items:center;width:140px;height:30px;border:1px solid #999;background:#eee;padding:0 8px;">
              <span><span>Quantity:</span> <span>1</span></span>
            </span>
          </span>
        </div>
        <div style="margin:12px 0;">
          <a href="https://example.com/login" aria-label="You must be signed in to fork a repository" style="display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid #ccc;">
            <span>Fork <span aria-hidden="true"><span>14k</span></span><span class="sr-only"> (<span>14k</span>)</span></span>
          </a>
          <a href="https://example.com/star" style="display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid #ccc;">
            <span>Star<span aria-hidden="true">125k</span><span class="sr-only"> (125k)</span></span>
          </a>
        </div>
        <button type="button">Add to cart</button>
        <span aria-hidden="true" style="display:inline-block;font-size:16px;">DECORATIVE_HIDDEN_BADGE</span>
        <span class="sr-only">SCREEN_READER_ONLY_SKIP</span>
      </main>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const { accessibilityTree } = await renderViewportText(runtime, page);

    assert.equal((accessibilityTree.match(/S\$649\.00/g) || []).length, 1, `Expected S$649.00 once in:\n${accessibilityTree}`);
    assert.equal((accessibilityTree.match(/S\$803\.64/g) || []).length, 1, `Expected S$803.64 once in:\n${accessibilityTree}`);
    assert.equal((accessibilityTree.match(/€49,99/g) || []).length, 1, `Expected €49,99 once in:\n${accessibilityTree}`);
    assert.ok(accessibilityTree.includes('S$999.00 [strikethrough]'), `Expected struck-through S$999.00 in:\n${accessibilityTree}`);
    assert.equal((accessibilityTree.match(/0% claimed/g) || []).length, 1, `Expected 0% claimed once in:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('0% was claimed'), `Did not expect sr-only 0% was claimed in:\n${accessibilityTree}`);
    assert.equal((accessibilityTree.match(/combobox "Quantity:"/g) || []).length, 1, `Expected Quantity combobox once in:\n${accessibilityTree}`);
    assert.ok(accessibilityTree.includes('combobox "Quantity:" (value: "1")'), `Expected Quantity value 1 in:\n${accessibilityTree}`);
    assert.ok(
      accessibilityTree.includes('link "You must be signed in to fork a repository (14k)"'),
      `Expected Pass 2 to recover omitted counter badge 14k on aria-label link:\n${accessibilityTree}`
    );
    assert.ok(!accessibilityTree.includes('(Star)'), `Did not expect redundant (Star) suffix on Star125k:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('text "14k"'), `Did not expect standalone text "14k" line:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('DECORATIVE_HIDDEN_BADGE'), `Did not expect decorative aria-hidden text:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('SCREEN_READER_ONLY_SKIP'), `Did not expect sr-only text:\n${accessibilityTree}`);

    const price803Idx = accessibilityTree.indexOf('S$803.64');
    const claimedIdx = accessibilityTree.indexOf('0% claimed');
    const learnIdx = accessibilityTree.indexOf('Learn More.');
    const qtyIdx = accessibilityTree.indexOf('combobox "Quantity:"');
    const addIdx = accessibilityTree.indexOf('Add to cart');
    assert.ok(price803Idx >= 0 && claimedIdx > price803Idx, `Expected S$803.64 before 0% claimed:\n${accessibilityTree}`);
    assert.ok(learnIdx >= 0 && qtyIdx > learnIdx && addIdx > qtyIdx, `Expected Quantity between Learn More. and Add to cart:\n${accessibilityTree}`);

    const qtyTarget = Array.from(runtime.axTargetMap.values()).find((v: any) => v && v.role === 'combobox' && v.name === 'Quantity:') as any;
    assert.ok(qtyTarget, 'Expected Quantity target in axTargetMap');
    const qtyTag = await page.evaluate((rk: string) => (window as any).__aiRefs?.get(rk)?.tagName, qtyTarget.refKey);
    assert.equal(qtyTag, 'SELECT', `Expected Quantity ref to target SELECT, got ${qtyTag}`);
  } finally {
    await context.close();
  }
});

test('34. Pass 2 recovers prices beneath transparent stretched-link overlays and header aria-hidden counts paired with sr-only labels', async () => {
  const context = await sharedBrowser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;font-family:sans-serif;">
      <style>
        .u-a11y-h {
          position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
          overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
        }
        .product-card__body { position: relative; width: 280px; height: 360px; border: 1px solid #eee; }
        .product-card__link-overlay {
          font-size: 0; display: block;
          position: absolute; top: 0; left: 0; bottom: 0; right: 0; z-index: 1;
        }
        .product-card__info { position: relative; padding: 12px; }
      </style>
      <header style="padding:16px 24px;">
        <div style="display:flex;align-items:baseline;gap:8px;">
          <h1 style="margin:0;">Air Max</h1>
          <span>
            <span aria-hidden="true">(311)</span>
            <span class="u-a11y-h">311 Results</span>
          </span>
        </div>
        <div>
          <span aria-hidden="true">1</span>
          <span class="u-a11y-h">Step 10</span>
        </div>
      </header>
      <main style="padding:24px;">
        <div class="product-card__body" data-testid="product-card">
          <a class="product-card__link-overlay" href="https://example.com/shoe">Nike SB Air Max 95</a>
          <div class="product-card__info">
            <div class="product-card__title">Nike SB Air Max 95</div>
            <div class="product-card__subtitle">Skate Shoes</div>
            <div role="link" data-testid="product-card__price" style="margin-top:8px;">
              <div data-testid="product-price">S$269</div>
              <div data-testid="product-price-reduced" style="text-decoration:line-through;">S$329</div>
            </div>
            <div>Available in SNKRS</div>
          </div>
        </div>
      </main>
    </body></html>`);

    const runtime = createMockRuntime(page, context);
    const { accessibilityTree } = await renderViewportText(runtime, page);

    assert.equal((accessibilityTree.match(/\(311\)/g) || []).length, 1, `Expected (311) result count once in:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('311 Results'), `Did not expect sr-only 311 Results in:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('text "1"'), `Did not expect decorative aria-hidden "1" matching "Step 10" in:\n${accessibilityTree}`);
    assert.equal((accessibilityTree.match(/card "Nike SB Air Max 95"/g) || []).length, 1, `Expected Nike card group not to split:\n${accessibilityTree}`);
    assert.ok(accessibilityTree.includes('  text "(311)"'), `Expected (311) indented inside header:\n${accessibilityTree}`);
    assert.equal((accessibilityTree.match(/S\$269/g) || []).length, 1, `Expected S$269 price once in:\n${accessibilityTree}`);
    assert.ok(accessibilityTree.includes('S$329 [strikethrough]'), `Expected struck-through S$329 in:\n${accessibilityTree}`);
    assert.ok(!accessibilityTree.includes('text "Nike SB Air Max 95"'), `Did not expect duplicate standalone title text:\n${accessibilityTree}`);
  } finally {
    await context.close();
  }
});

