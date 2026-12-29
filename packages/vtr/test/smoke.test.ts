import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'patchright';
import { resolveChromiumExecutablePath } from '../../../chromium/runtimeUtils.ts';
import {
  getVtrBrowserScript,
  markVtrFrameCold,
  renderVtr,
  renderVtrOrCacheHit,
  VTR_HELPERS_VERSION,
} from '../dist/index.js';
import { getVtrBrowserScript as getBrowserEntryScript } from '../dist/browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimePath = path.resolve(__dirname, '../dist/browser-runtime.js');

test('pre-bundled browser runtime contains no esbuild __name helpers', () => {
  const diskScript = fs.readFileSync(runtimePath, 'utf8');
  assert.ok(diskScript.length > 50_000, `Expected substantial bundle, got ${diskScript.length} bytes`);
  assert.equal(/\b__name\s*\(/.test(diskScript), false, 'browser-runtime.js must not contain __name(');
  assert.equal(getVtrBrowserScript(), diskScript);
  assert.equal(getBrowserEntryScript(), diskScript);
  assert.ok(VTR_HELPERS_VERSION >= 23);
});

test('renderVtr works end-to-end on Patchright with Pass 1 + Pass 2 recovery and pure result output', async () => {
  const executablePath = resolveChromiumExecutablePath();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    await page.setContent(`
      <!doctype html>
      <html>
        <head>
          <title>VTR SDK Smoke Test</title>
          <style>
            body { font-family: sans-serif; margin: 0; padding: 24px; }
            .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
            .header-title { display: flex; align-items: baseline; gap: 8px; }
            .grid { display: grid; grid-template-columns: repeat(2, 300px); gap: 20px; margin-top: 20px; }
            .card { position: relative; border: 1px solid #ddd; padding: 16px; height: 220px; }
            .card-link-overlay { position: absolute; inset: 0; z-index: 10; background: transparent; color: transparent; font-size: 0; }
            .price { position: relative; z-index: 1; font-weight: bold; margin-top: 16px; }
            .custom-select { position: relative; margin-top: 24px; width: 220px; height: 40px; }
            .custom-select select { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; }
            .custom-select-label { display: flex; align-items: center; height: 100%; border: 1px solid #333; padding: 0 12px; pointer-events: none; }
          </style>
        </head>
        <body>
          <div class="header-title">
            <h1>Air Max Shoes <span aria-hidden="true">(311)</span><span class="sr-only">311 products</span></h1>
          </div>

          <div class="grid">
            <article class="card">
              <a class="card-link-overlay" href="https://example.com/products/air-max-90">Nike Air Max 90</a>
              <div class="title">Nike Air Max 90</div>
              <div class="price">S$269</div>
            </article>
            <article class="card">
              <a class="card-link-overlay" href="https://example.com/products/air-max-dn">Nike Air Max Dn</a>
              <div class="title">Nike Air Max Dn</div>
              <div class="price">S$229</div>
            </article>
          </div>

          <div class="custom-select">
            <label class="custom-select-label" for="sort-select">Sort: Featured</label>
            <select id="sort-select" aria-label="Sort products">
              <option value="featured" selected>Featured</option>
              <option value="price-asc">Price: Low-High</option>
            </select>
          </div>

          <button type="button" id="unlabeled-icon" style="margin-top:20px;width:40px;height:40px;">
            <svg width="20" height="20" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          </button>
        </body>
      </html>
    `);

    const vtr = await renderVtr(page, {
      iconResolver: {
        resolveIcons: async (svgs) => {
          const out = new Map();
          for (const item of svgs) {
            out.set(item.hash, { label: 'search', score: 0.99 });
          }
          return out;
        },
      },
    });

    assert.equal(vtr.title, 'VTR SDK Smoke Test');
    assert.ok(vtr.targets instanceof Map);
    assert.ok(vtr.links instanceof Map);
    assert.ok(Array.isArray(vtr.observedUrls));
    assert.ok(vtr.elementCount >= 3, `Expected >= 3 interactive elements, got ${vtr.elementCount}`);

    // Pass 2 recovers numeric header count and stretched-link overlay prices
    assert.match(vtr.text, /\(311\)/, 'Expected Pass 2 to recover (311) header count');
    assert.match(vtr.text, /S\$269/, 'Expected Pass 2 to recover S$269 under stretched link');
    assert.match(vtr.text, /S\$229/, 'Expected Pass 2 to recover S$229 under stretched link');

    // Pass 1 keeps opacity:0 native select and iconResolver labels unlabeled SVG button
    assert.match(vtr.text, /combobox "Sort products"/, 'Expected hidden native select');
    assert.match(vtr.text, /button "search"/, 'Expected iconResolver hook to label icon button');
    assert.equal(vtr.scrollY, 0);

    // Links and observedUrls populated purely on return object
    const linkUrls = Array.from(vtr.links.values());
    assert.ok(linkUrls.includes('https://example.com/products/air-max-90'));
    assert.ok(vtr.observedUrls.some((u) => u.includes('example.com/products/air-max-dn')));

    // Warm frame cache hit check works
    const warmSig = await page.evaluate(() => ({
      majorEpoch: Number((window as any).__aiMajorDomEpoch || 0),
      scrollY: Math.round(window.scrollY || 0),
      elCount: document.getElementsByTagName('*').length,
      elDriftLimit: 5,
      focusSig: '',
    }));
    const hitRes = await renderVtrOrCacheHit(page, { cacheCheck: warmSig });
    assert.equal('cacheHit' in hitRes && hitRes.cacheHit, true, 'Expected incremental cache hit');
    if ('cacheHit' in hitRes) {
      assert.equal(typeof hitRes.checkMs, 'number');
    }

    // Cold reset works cleanly
    markVtrFrameCold(page.mainFrame());
    const coldAfterReset = await renderVtr(page);
    assert.equal(coldAfterReset.timing?.coldInit, true);
  } finally {
    await browser.close();
  }
});
