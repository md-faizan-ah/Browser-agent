# vtr-engine

Two-pass Viewport Text Renderer (VTR) engine for browser agents. Turns live web viewports into compact, structured text with stable `[el-X]` handles, real visibility filtering, paint-gap recovery, iframe splicing, and UI profile classification.

Zero runtime dependencies. Works with Playwright, Patchright, and Puppeteer.

## Install

```bash
npm install vtr-engine
```

## Quick Start

```ts
import { chromium } from 'playwright';
import { renderVtr } from 'vtr-engine';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('https://example.com');

const vtr = await renderVtr(page);
console.log(vtr.accessibilityTree);
console.log(vtr.targets.get('el-1'));
```

Works the same way with Patchright and Puppeteer. Pass `{ viewport: { width, height } }` if a custom page adapter does not implement `viewportSize()` or `viewport()`.

## Output

`renderVtr(page, options?)` returns a pure result object with no shared runtime mutation:

- `accessibilityTree`: Compact text view of visible content and `[el-X]` interactive targets.
- `targets`: `Map<string, VtrTarget>` mapping each `el-X` handle to `{ frame, refKey, role, name, value, url, frameOffX, frameOffY, inOverlay, fallbackPoint, treePath }`.
- `links`: `Map<string, string>` mapping `el-X` handles to absolute HTTP(S) URLs.
- `observedUrls`: Deduplicated normalized URLs discovered in the current viewport.
- `searchCatalog`: Structured search result items when a search results grid is detected.
- `uiProfile`: Mode classification (`STANDARD_DOM`, `GRID_SPREADSHEET`, `RICH_TEXT_EDITOR`, `SAAS_WORKSPACE`, `SPATIAL_CANVAS_WORKSPACE`, `DATA_VIZ_CANVAS`) plus detected anchors and capabilities.
- `scrollProgress` & `scrollablePanes`: Page and inner scrollable container state.
- `offscreenElements`: Counts and sample labels for content above and below the fold.
- `quickDomSig` & `timing`: DOM epoch signature and per-stage millisecond breakdown.

## Incremental Cache Checks

Use `renderVtrOrCacheHit(page, { cacheCheck })` to skip re-walking the DOM when scroll, focus, element count, and the MutationObserver epoch have not changed:

```ts
import { renderVtrOrCacheHit } from 'vtr-engine';

const res = await renderVtrOrCacheHit(page, {
  cacheCheck: {
    majorEpoch: 12,
    scrollY: 0,
    elCount: 642,
    elDriftLimit: 10,
    focusSig: '',
  },
});

if ('cacheHit' in res) {
  console.log('Viewport unchanged in', res.chkMs, 'ms');
}
```

## Optional SVG Icon Resolver

Core stays dependency-free by keeping SVG rasterization and ML classifiers out of the package. Pass an `iconResolver` hook to label unlabeled icon buttons:

```ts
const vtr = await renderVtr(page, {
  iconResolver: {
    resolveIcons: async (svgs) => {
      const matches = new Map();
      // Classify each { hash, svg } entry and set { label, score, directional?, isDropdownTrigger? }
      return matches;
    },
  },
});
```

## Browser-Only / Extension / CDP Usage

The browser runtime is pre-bundled into a plain ES2020 IIFE script with no bundler helpers injected, ready for Chrome/Firefox extensions or CDP `Runtime.evaluate`:

```ts
import { getVtrBrowserScript, VTR_HELPERS_VERSION } from 'vtr-engine/browser';

const script = getVtrBrowserScript();
// Inject `script`, then call `window.__aiVtrRun({ offX: 0, offY: 0, vw: 1280, vh: 800, isMain: true, includeProse: true })`
```

You can also load `vtr-engine/browser-runtime.js` directly from disk.

## Development & Publishing

Source lives in `packages/vtr` inside [Browser-agent](https://github.com/md-faizan-ah/Browser-agent).

```bash
npm run build
npm test
npm pack --dry-run
npm publish --access public
```

## License

Apache-2.0
