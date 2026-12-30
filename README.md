# Browser Agent

> **Stop burning vision tokens on screenshots or choking LLMs on 200KB of HTML noise.**

An autonomous web agent powered by a **Two-Pass Viewport Text Renderer (VTR)**. Instead of feeding raw HTML or screenshots to a model on every click, VTR converts what is actually painted in the viewport into a compact text tree with `(x, y)` coordinates, so fast text-only LLMs can browse, click, fill forms, scroll, and verify actions on real sites.

[Demos](#demos) · [Why VTR](#why-vtr) · [Real Output](#what-the-agent-actually-sees) · [Quick Start](#quick-start) · [How VTR Works](#how-the-two-pass-vtr-engine-works)

---

## Demos

<!-- Tip: add an 8–12s autoplaying side-by-side GIF/WebP here (e.g. ![Live VTR demo](assets/demo.gif)) because GitHub MP4 attachments require a click to play -->

### Demo 1

https://github.com/user-attachments/assets/e56d537c-f459-4f44-9b69-a329fbd10dd2

### Demo 2

https://github.com/user-attachments/assets/3e1eabc1-20f7-4df3-9ecc-c47ffed3f63a

---

## Why VTR?

Most browser agents force a bad trade-off: dump bloated HTML, trust a noisy browser Accessibility Tree that hides prices and widgets, or pay a multi-second VLM screenshot tax on every click. **VTR takes a different approach:**

| Approach | What breaks on real sites | Cost & Speed |
| --- | --- | --- |
| **Raw HTML** | Massive token bloat, invisible/occluded DOM nodes, CSS layout lost | Slow, expensive, noisy |
| **Native AX Tree** | Truncates text, drops `aria-hidden` prices/counters, leaks redundant children | Fast, misses critical UI |
| **Screenshot + VLM every step** | Slow per-turn latency, bad at raw `(x, y)` click coordinates on dense UIs | High latency & token cost |
| **Two-Pass VTR *(this repo)*** | Renders only what is **actually painted** in the viewport, recovers hidden prices/counters/selects, resolves `<svg>` icons, and attaches exact `@ (x, y)` targets | **Fast, compact, text-only LLM ready** *(VLM optional)* |

Works across two browser targets in one workspace (**Solo** mode is the default for fast single-agent execution; **Director (Beta)** is an opt-in multi-mission supervisor):
- **Stealth Chromium (`chromiumManager.ts`)**: Persistent Patchright Chromium context with native C++/CDP stealth, egress-IP timezone sync, and optional HTTP proxy tunneling.
- **Local Firefox Bridge (`firefox-extension/` + `extensionManager.ts`)**: Long-polling extension + sidebar UI so the agent can operate inside your existing desktop Firefox tabs and logged-in sessions.

---

## What the Agent Actually Sees

Real VTR output from a JS-heavy e-commerce listing (Nike). No HTML dump, no OCR, no screenshot:

```text
header
  heading [1] "Air Max"
  text "(311)"
  navigation "Sort By"
    - [el-26] button "Show Filters" [expanded: false] @ (1050, 194)
- [el-27] link "Nike SB Air Max 95" (-> nike.com) @ (236, 519)
card "Nike SB Air Max 95Skate Shoes"
  text "Available in SNKRS"
  text "S$269"
```

Every detail above was recovered deterministically:
- **`(311)`** is marked `aria-hidden="true"` next to a hidden `.sr-only` `311 Results` label. Pass 2 verifies and recovers it inside `header`.
- **`S$269`** sits under a transparent full-card `<a>` stretched-link overlay with `role="link"` on the price `<div>`. Pass 1 keeps the card link clean instead of duplicating clickable targets, and Pass 2 recovers the painted price without duplicating the title.
- **Unlabeled `<svg>` icons** (search, favorites, chevrons) resolve via a 3-stage local icon pipeline with no vision call required.

---

## Quick Start

### Use VTR Standalone (npm / PyPI)

Just want the Two-Pass VTR engine inside an existing Playwright, Patchright, or Puppeteer agent? Zero runtime dependencies (`packages/vtr/` and `packages/vtr-py/`):

```bash
npm install vtr-engine   # Node / TypeScript
pip install vtr-engine   # Python (sync & async Playwright)
```

```ts
import { chromium } from 'playwright';
import { renderVtr } from 'vtr-engine';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('https://example.com');
const vtr = await renderVtr(page);
console.log(vtr.text);
```

### Option A: Docker (Full Agent)

Runs Node 22 + Patchright Chromium + Linux browser libraries with a persistent `.chrome-profile` volume:

```bash
cp .env.example .env
# Set your endpoint/API key env vars in .env
docker compose up --build
```

Open `http://localhost:3000`.

### Option B: Local Node.js

Requires **Node.js 20+** and **npm**:

```bash
npm install
# On Linux, if Chromium system libs are missing:
npx patchright install-deps chromium
```

Configure `.env` (connects to **any OpenAI-compatible endpoint**: OpenRouter, vLLM, SGLang, Groq, Fireworks, Ollama, or Gemini's OpenAI-compatible endpoint):

```env
CUSTOM_LLM_BASE_URL="https://openrouter.ai/api/v1"
CUSTOM_LLM_MODEL="your-model-id"
CUSTOM_LLM_API_KEY="your-api-key"
CUSTOM_LLM_SUPPORTS_VISION="false"
CUSTOM_LLM_THINKING_CONTROL_MODE="auto" # "auto" (3-gear shifter + Finish Check) or "manual"

# Optional separate VLM for screenshot turns when primary model is text-only
VISION_LLM_ENABLED="true"
VISION_LLM_BASE_URL="https://openrouter.ai/api/v1"
VISION_LLM_MODEL="your-vision-model-id"
VISION_LLM_API_KEY="your-vision-api-key"

# Fallback if using Google's OpenAI-compatible endpoint directly
GEMINI_API_KEY="your-gemini-api-key"
```

```bash
npm run dev        # Express API + Vite UI on http://localhost:3000
npm run lint && npm test && npm run build   # Verify types, tests, and build
```

---

## How the Two-Pass VTR Engine Works

```text
Live Browser Page (Chromium / Patchright)
  │
  ├─► Pass 1: Semantic Walk + 2D Viewport Culling + Blink Paint-Stack Hit Testing
  │     • Landmarks, portals (.notion-overlay, Radix, Floating UI), iframes, ARIA widgets
  │     • Clips to 1280×800 viewport & scroll panes; composites inline text into sentences
  │     • Queries document.elementsFromPoint to drop elements behind sticky bars / modals
  │
  ├─► Pass 2: Paint-Visibility Gap Diff Pass (browserPaintGapPass.ts)
  │     • Diffs visibly painted #text nodes against Pass 1 DOM/box/text indexes
  │     • Recovers split aria-hidden prices, [strikethrough] list prices, stretched-link
  │       card prices, single-token sr-only-backed counters, & hidden native <select>s
  │     • Enriches aria-label controls with omitted painted badges (e.g., Fork (14k))
  │
  ├─► 3-Stage Local SVG Icon Pipeline (axtIcons/)
  │     • Stage 0: Hash LRU cache (<0.1ms)
  │     • Stage 1: Orientation-preserving 24×24 Resvg bitmap matcher (Material/Lucide/Tabler)
  │     • Stage 2: Non-blocking background CLIP ONNX fallback (Xenova/clip-vit-base-patch32)
  │
  └─► Compact VTR Tree + @ (x, y) Targets + Scroll Markers
        (Dual-Epoch MutationObserver + single-IPC cache check + rare closed-Shadow CDP fallback)
```

---

## Key Reliability Systems

- **Verified Action Receipts**: Every action diffs pre/post VTR state and field values (`CONFIRMED_UPDATE`, `POPUP_OPENED_UNCONFIRMED`, `REVERTED_OR_UNCHANGED`). Typing into open autocompletes waits for `optionsSig` to refresh before returning so stale suggestions aren't clicked.
- **URL Provenance Guard**: Blocks hallucinated deep paths or query strings never seen in observed links, open tabs, memory, or the user prompt.
- **Adaptive 3-Gear Thinking Shifter (`auto` | `manual`)**: Keeps prompt prefix caches warm while shifting request-level compute:
  - **G1 (Fast)**: Routine steps with reasoning & thought off.
  - **G2 (Thought)**: Brief 1-sentence `thought` on mild friction (`NO_EFFECT`, modals, 2 scrolls).
  - **G3 (Reasoning)**: Native `low` reasoning (+ screenshot when vision is enabled) on stalls/oscillation.
  - **1-Shot Finish Check**: Verifies constraints and layout once before approving `action.type="finish"`.
- **Prompt Caching & History Stability**: OpenRouter ephemeral prompt caching, sticky `session_id` routing, `cached_tokens` logging, and 6-turn chunked history trimming.
- **Nested Scrolling & Spatial Tools**: Detects independent scrollable panes (sidebars, modals, tables, iframes) and supports `click_visual`, `click_at`, `select_option`, `hover`, `hover_at`, `right_click`, `double_click`, `zoom_inspect`, `paste_data` (`tsv`/`html`/`svg`), `copy_read`, `run_macro`, and multi-point `drag_and_drop`.
- **Isolated Benchmark Suite (`server/benchmark/`)**: Private `AgentRunManager` under `.benchmark-runs/` with 23 built-in starter tasks, custom JSONL import, automated judge + manual overrides, screenshots, and CSV export.

---

## Adaptive UI Domains (6 Modes)

At every capture, `chromium/uiClassifier.ts` classifies the page strictly from live DOM, ARIA roles, geometry, and `<canvas>`/`<svg>` metrics (no hardcoded domain allowlists):

| # | Domain Mode | Typical Apps | Execution Strategy |
| --- | --- | --- | --- |
| 1 | `STANDARD_DOM` *(VTR Core)* | Search, e-commerce, travel, news, forms | Pure **VTR-first** execution (`click`, `type`, `select_option`, `scroll`), keeping VLM off unless needed |
| 2 | `GRID_SPREADSHEET` | Google Sheets, Excel Online, Airtable Grid | Name Box jumps + bulk `paste_data(format="tsv")` + `copy_read` |
| 3 | `RICH_TEXT_EDITOR` | Google Docs, Word Online, TinyMCE, Quill | Bulk structured `paste_data(format="html")` + clipboard readback |
| 4 | `SAAS_WORKSPACE` | Notion, Linear, Jira, Asana, Coda, Slack | Portal discovery, `Ctrl/Cmd+K`, non-destructive block edits, hover-reveal handles, auto-vision grounding |
| 5 | `SPATIAL_CANVAS_WORKSPACE` | Figma, Excalidraw, Miro, tldraw, Canva | Toolbar-first selection, `paste_data(format="svg")`, `run_macro`, `drag_and_drop`, `zoom_inspect` |
| 6 | `DATA_VIZ_CANVAS` | Grafana, Looker, Tableau, Power BI, charts | DOM filters first, `hover_at(x, y)` tooltip probing, `zoom_inspect(x, y)` |

---

## Architecture

```text
+-----------------------+   WS /ws/agent (+ /ws/screencast)    +------------------------------+
|  React Workspace      | <----------------------------------> |  Express Server (server.ts)  |
|  - Live Viewport      |                                      |  - AgentRunManager + taskDb  |
|  - Agent Chat         |                                      |  1. Render viewport state    |
|  - Payload Inspector  |   Frames, tokens, receipt & memory   |     (Two-Pass VTR + shot)    |
+-----------------------+                                      |  2. Slim Prompt + LLM Gateway|
                                                               |     (llmProvider.ts + VLM)   |
+-----------------------+   long-poll /api/extension/poll      |  3. Execute on target engine |
|  Firefox Extension    | <----------------------------------> |     (Chromium / Firefox)     |
|  (firefox-extension/) |                                      |  4. Verify & tag outcome     |
+-----------------------+                                      |     (actionVerification.ts)  |
                                                               +------------------------------+
```

| Module | Responsibility |
| --- | --- |
| `server.ts` & `server/` | Routes, WebSocket screencast/agent streams, autonomous `AgentRunManager`, 3-gear shifter, planner/`taskDb.ts`, Finish Check, memory, stagnation guards, and isolated benchmark runner |
| `chromiumManager.ts` & `chromium/` | Patchright Chromium facade, stealth, CDP helpers, **Two-Pass VTR Engine** (`vtrEngine.ts` + `vtr/`), 3-stage SVG icon pipeline (`axtIcons/`), UI classifier, screencast, manual input, navigation, and action handlers |
| `actionVerification.ts` | Post-action receipt diffing & URL provenance validation |
| `llmProvider.ts` & `llm/` | OpenAI-compatible gateway, OpenRouter prompt caching, SSE streaming, JSON recovery, and config store |
| `contracts/` | Consumer-segregated control-plane (`management/`) and browser-client (`portal/`) auth & WebSocket boundaries |
| `extensionManager.ts` & `firefox-extension/` | Desktop Firefox long-polling bridge & sidebar UI |
| `src/` | Monochrome workspace UI (`StudioWorkbench` locally; locked `ViewportOnlyBrowser` when `REQUIRE_CORE_AUTH` / `CORE_SIGNING_SECRET` is set) |
| `tests/` | Unit & Chromium integration tests (`npm test`) covering Pass 1, Pass 2 paint-gap recovery, icons, receipts, caching, 3-gear shifting, benchmark isolation, auth, and lockdown |

---

## Known Limitations & What's Next

Things that are still rough or out of scope right now:
- **Unlabeled CSS `background-image` `<div>` buttons** (no `<button>`, `role`, `aria-label`, text, or `<svg>`) are skipped on purpose to avoid turning clickable wrappers into phantom buttons.
- **Heavy `<canvas>` apps** (WebGL/WASM editors like Figma, Maps, dense charts) currently rely on basic `canvas` nodes, pixel diffs, and screenshots/VLM.
- **Director mode is in Beta:** The agent defaults to **Solo** mode for fast, low-overhead runs. Toggle **Director (Beta)** in the chat header or Benchmark modal to try multi-mission supervision.

**What's next:**
- Standalone zero-dependency **VTR npm SDK** (Playwright / Patchright / Puppeteer adapters with optional SVG icon plugin).
- Stronger **Canvas VTR** support (diff bounding boxes, Set-of-Marks overlays, and fast local bitmap extraction).

---

## Deployment & Optional Extensions

### E2B Sandbox Template
Uses `e2b.Dockerfile` (no `CMD`, so per-sandbox env vars are supplied at boot):
```bash
e2b template create agent --dockerfile e2b.Dockerfile --cpu-count 2 --memory-mb 4096
```
Start with `background: true` and `timeoutMs: 0`, then poll `GET /api/health`. Mount `/app/.chrome-profile` to persist logins.

### Residential Proxy Tunneling (`gost` + Pinggy)
```bash
gost -L "http://myuser:mypass@127.0.0.1:8080"
ssh -p 443 -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:127.0.0.1:8080 tcp@a.pinggy.io
```
Paste the HTTP proxy host/credentials in the top-bar **Proxy** modal and click **Check IP** (Chromium auto-syncs timezone to the egress IP).

### Local Firefox Extension
Download `firefox-agent-bridge.zip` from the top-bar **Extension** modal, load it via `about:debugging#/runtime/this-firefox`, open the sidebar, and switch target to **Local Firefox**.

---

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
