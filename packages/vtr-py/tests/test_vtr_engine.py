import asyncio
import json
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = ROOT.parents[1]
sys.path.insert(0, str(ROOT / "src"))

from vtr_engine import (  # noqa: E402
    VTR_HELPERS_VERSION,
    VtrCacheCheck,
    VtrCacheHit,
    VtrIconClassification,
    VtrRenderResult,
    VtrTarget,
    classify_ui_profile,
    get_vtr_browser_script,
    mark_vtr_frame_cold,
    render_vtr,
    render_vtr_or_cache_hit,
    render_vtr_or_cache_hit_sync,
    render_vtr_sync,
)
from vtr_engine.utils import (  # noqa: E402
    format_prompt_url,
    is_noisy_ad_frame_url,
    normalize_url_for_provenance,
)


def _capture_real_chromium_payload() -> dict:
    """Runs the bundled browser-runtime.js in real headless Chromium via Patchright and returns the raw VTR payload."""
    js = """
import { chromium } from 'patchright';
import { resolveChromiumExecutablePath } from './chromium/runtimeUtils.ts';
import fs from 'node:fs';

(async () => {
  const runtime = fs.readFileSync('packages/vtr-py/src/vtr_engine/browser-runtime.js', 'utf8');
  const executablePath = resolveChromiumExecutablePath();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <head>
          <title>VTR Python Smoke Test</title>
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
              <a class="card-link-overlay" href="https://example.com/products/air-max-90?utm_source=hn">Nike Air Max 90</a>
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
    const env = await page.evaluate(
      "(() => { const __aiSw = Date.now(); " + runtime + " const __aiRes = window.__aiVtrRun({ offX: 0, offY: 0, vw: 1280, vh: 800, isMain: true, includeProse: true }); return { __aiRes, __aiSw, __aiEw: Date.now() }; })()"
    );
    console.log(JSON.stringify(env));
  } finally {
    await browser.close();
  }
})().catch((err) => { console.error(err); process.exit(1); });
"""
    proc = subprocess.run(
        ["npx", "tsx", "-e", js],
        cwd=str(REPO_ROOT),
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(proc.stdout.strip().splitlines()[-1])


class _SyncFakeFrame:
    def __init__(self, cold_env: dict):
        self.cold_env = cold_env
        self.calls = 0

    def url(self) -> str:
        return "https://example.com/shop"

    def is_detached(self) -> bool:
        return False

    def evaluate(self, script: str, arg=None):
        self.calls += 1
        if arg is not None and isinstance(arg, dict) and arg.get("cacheCheck"):
            return {
                "__aiCacheHit": True,
                "__aiJsStartWall": 100,
                "__aiJsEndWall": 101,
                "__aiJsMs": 1,
            }
        return self.cold_env


class _SyncFakePage:
    def __init__(self, frame: _SyncFakeFrame):
        self.main_frame = frame

    def viewport_size(self):
        return {"width": 1280, "height": 800}

    def frames(self):
        return [self.main_frame]

    def is_closed(self) -> bool:
        return False


class _AsyncFakeFrame(_SyncFakeFrame):
    async def evaluate(self, script: str, arg=None):
        return super().evaluate(script, arg)


class _AsyncFakePage(_SyncFakePage):
    pass


class _FakeSyncResolver:
    def resolve_icons(self, svgs, *, include_all_icons=False):
        return {ic.hash: VtrIconClassification(label="search", score=0.99) for ic in svgs}


class _FakeAsyncResolver:
    async def resolve_icons(self, svgs, *, include_all_icons=False):
        return {ic.hash: VtrIconClassification(label="search", score=0.99) for ic in svgs}


class VtrEnginePythonTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.real_env = _capture_real_chromium_payload()

    def test_bundled_runtime_matches_js_and_has_no_name_helper(self):
        py_runtime = get_vtr_browser_script()
        js_runtime = (REPO_ROOT / "packages/vtr/dist/browser-runtime.js").read_text(encoding="utf-8")
        self.assertEqual(py_runtime, js_runtime)
        self.assertNotIn("__name(", py_runtime)
        self.assertGreaterEqual(VTR_HELPERS_VERSION, 23)

    def test_sync_render_with_real_chromium_payload(self):
        frame = _SyncFakeFrame(self.real_env)
        page = _SyncFakePage(frame)
        res = render_vtr_sync(page, icon_resolver=_FakeSyncResolver())

        self.assertIsInstance(res, VtrRenderResult)
        self.assertEqual(res.title, "VTR Python Smoke Test")
        self.assertIn("(311)", res.text)
        self.assertIn("S$269", res.text)
        self.assertIn("S$229", res.text)
        self.assertIn('combobox "Sort products"', res.text)
        self.assertIn('button "search"', res.text)
        self.assertEqual(res.scroll_y, 0)
        self.assertGreaterEqual(res.element_count, 3)
        self.assertTrue(any("air-max-90" in u for u in res.links.values()))
        self.assertTrue(any("air-max-dn" in u for u in res.observed_urls))
        self.assertTrue(res.timing and res.timing.cold_init)

        hit = render_vtr_or_cache_hit_sync(
            page,
            cache_check=VtrCacheCheck(major_epoch=1, scroll_y=0, el_count=50, el_drift_limit=5, focus_sig=""),
        )
        self.assertIsInstance(hit, VtrCacheHit)
        self.assertTrue(hit.cache_hit)
        self.assertIsInstance(hit.check_ms, int)

        mark_vtr_frame_cold(frame)
        after_reset = render_vtr_sync(page)
        self.assertTrue(after_reset.timing and after_reset.timing.cold_init)

    def test_async_render_with_real_chromium_payload(self):
        frame = _AsyncFakeFrame(self.real_env)
        page = _AsyncFakePage(frame)
        res = asyncio.run(render_vtr(page, icon_resolver=_FakeAsyncResolver()))
        self.assertEqual(res.title, "VTR Python Smoke Test")
        self.assertIn("S$269", res.text)
        self.assertIn('button "search"', res.text)

        hit = asyncio.run(
            render_vtr_or_cache_hit(
                page,
                cache_check=VtrCacheCheck(major_epoch=1, scroll_y=0, el_count=50, el_drift_limit=5, focus_sig=""),
            )
        )
        self.assertIsInstance(hit, VtrCacheHit)

    def test_url_and_ui_classifier_helpers(self):
        self.assertTrue(is_noisy_ad_frame_url("https://securepubads.g.doubleclick.net/gampad"))
        self.assertFalse(is_noisy_ad_frame_url("https://example.com/widget"))
        self.assertEqual(
            format_prompt_url("https://example.com/p?utm_source=hn&id=7"),
            "https://example.com/p?id=7",
        )
        self.assertEqual(
            normalize_url_for_provenance("https://www.Example.com/item/?utm_campaign=x", strip_tracking=True),
            "https://example.com/item",
        )

        profile = classify_ui_profile(
            signals={"gridRoleCount": 1, "formulaNameHints": 1},
            viewport={"width": 1280, "height": 800},
            has_canvas=True,
            has_workspace_canvas=True,
            targets={
                "el-1": VtrTarget(
                    frame=None,
                    ref_key="r1",
                    role="textbox",
                    name="Formula bar",
                    frame_off_x=0,
                    frame_off_y=0,
                    in_overlay=False,
                    fallback_point={"x": 200, "y": 80},
                )
            },
        )
        self.assertEqual(profile.mode, "GRID_SPREADSHEET")
        self.assertIn("GRID_CLIPBOARD", profile.capabilities)


if __name__ == "__main__":
    unittest.main()
