# vtr-engine (Python)

Two-pass Viewport Text Renderer (VTR) engine for browser agents. Turns live web viewports into compact, structured text with stable `[el-X]` handles, real visibility filtering, paint-gap recovery, iframe splicing, and UI profile classification.

Zero runtime dependencies. Works with Playwright Python and Patchright Python (sync and async).

## Install

```bash
pip install vtr-engine
```

## Quick Start (Async)

```python
import asyncio
from playwright.async_api import async_playwright
from vtr_engine import render_vtr

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        page = await browser.new_page(viewport={"width": 1280, "height": 800})
        await page.goto("https://example.com")

        vtr = await render_vtr(page)
        print(vtr.text)
        print(vtr.targets.get("el-1"))

        await browser.close()

asyncio.run(main())
```

## Quick Start (Sync)

```python
from playwright.sync_api import sync_playwright
from vtr_engine import render_vtr_sync

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.goto("https://example.com")

    vtr = render_vtr_sync(page)
    print(vtr.text)
    browser.close()
```

## Output

`render_vtr(page)` and `render_vtr_sync(page)` return a pure `VtrRenderResult` dataclass:

- `text`: Rendered viewport representation as compact indented text with `[el-X]` handles.
- `targets`: `dict[str, VtrTarget]` mapping each `el-X` handle to `{ frame, ref_key, role, name, value, url, frame_off_x, frame_off_y, in_overlay, fallback_point, tree_path }`.
- `links`: `dict[str, str]` mapping `el-X` handles to absolute HTTP(S) URLs.
- `observed_urls`: Deduplicated normalized URLs discovered in the current viewport.
- `search_catalog`: Structured search result items when a search results grid is detected.
- `ui_profile`: Mode classification (`STANDARD_DOM`, `GRID_SPREADSHEET`, `RICH_TEXT_EDITOR`, `SAAS_WORKSPACE`, `SPATIAL_CANVAS_WORKSPACE`, `DATA_VIZ_CANVAS`) plus anchors and capabilities.
- `scroll_y`, `scroll_progress`, `scrollable_panes`: Page and inner scrollable container state.
- `offscreen_elements`: Counts and sample labels above and below the fold.
- `quick_dom_sig` & `timing`: DOM epoch signature and per-stage millisecond breakdown.

## Incremental Cache Checks

Skip re-walking the DOM when scroll, focus, element count, and the MutationObserver epoch have not changed:

```python
from vtr_engine import VtrCacheCheck, VtrCacheHit, render_vtr_or_cache_hit

res = await render_vtr_or_cache_hit(
    page,
    cache_check=VtrCacheCheck(
        major_epoch=12,
        scroll_y=0,
        el_count=642,
        el_drift_limit=10,
        focus_sig="",
    ),
)

if isinstance(res, VtrCacheHit):
    print("Viewport unchanged in", res.check_ms, "ms")
```

## Optional Icon Resolver

Pass an `icon_resolver` object with `resolve_icons(svgs, include_all_icons=False)` to label unlabeled inline `<svg>` buttons (sync or async in `render_vtr`, sync in `render_vtr_sync`).

```python
from vtr_engine import VtrIconClassification, render_vtr

class MyIconResolver:
    def resolve_icons(self, svgs, *, include_all_icons=False):
        return {
            ic.hash: VtrIconClassification(label="search", score=0.99)
            for ic in svgs
        }

vtr = await render_vtr(page, icon_resolver=MyIconResolver())
```

## Browser Script Access

```python
from vtr_engine import get_vtr_browser_script, VTR_HELPERS_VERSION

script = get_vtr_browser_script()
```

## Publishing to PyPI

Source lives in `packages/vtr-py` inside [Browser-agent](https://github.com/md-faizan-ah/Browser-agent). It bundles the exact same `browser-runtime.js` built by `packages/vtr`.

```bash
cd packages/vtr-py
python3 -m pip install --upgrade build twine
python3 -m build
python3 -m twine upload dist/*
```

## License

Apache-2.0
