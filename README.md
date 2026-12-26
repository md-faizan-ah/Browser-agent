# Browser Agent

An autonomous AI browser agent that operates a real web browser through a live **Viewport Text Renderer (VTR Engine)**, structured page/scroll state, and on-demand viewport screenshots. Rather than feeding the LLM raw HTML or a noisy native accessibility dump, the VTR Engine renders what is physically painted inside the live viewport into clean, interactive text (`[el-X]` controls, atomic widgets, composited sentences, headings, tables, and scroll markers)—driving clicks, typing, dropdowns, nested scrolling, drag-and-drop/canvas paths, and multi-tab navigation in a verified closed loop while letting you take manual control inside the viewport at any time.

Supports two execution targets in one workspace:

- **Stealth Chromium (`chromiumManager.ts`)**: Persistent Patchright Chromium context with native stealth, dynamic egress-IP timezone sync, and toggleable proxy tunneling.
- **Local Firefox Bridge (`firefox-extension/` + `extensionManager.ts`)**: Long-polling extension bridge + sidebar UI so the agent can act inside your existing desktop Firefox tabs and authenticated sessions.

---

## Demos

### Demo 1

https://github.com/user-attachments/assets/e56d537c-f459-4f44-9b69-a329fbd10dd2

### Demo 2

https://github.com/user-attachments/assets/3e1eabc1-20f7-4df3-9ecc-c47ffed3f63a

---

## Architecture

```text
+-----------------------+   WS /ws/agent (+ /ws/screencast)    +------------------------------+
|  React Workspace      | <----------------------------------> |  Express Server (server.ts)  |
|  - Live Viewport      |     (legacy POST /api/agent/step)    |  - AgentRunManager + taskDb  |
|  - Agent Chat         |                                      |  1. Render viewport state    |
|  - Payload Inspector  |   Frames, tokens, receipt & memory   |     (VTR, scroll panes, shot)|
+-----------------------+                                      |  2. Slim Prompt + LLM Gateway|
                                                               |     (llmProvider.ts + VLM)   |
+-----------------------+   long-poll /api/extension/poll      |  3. Execute on target engine |
|  Firefox Extension    | <----------------------------------> |     (Chromium / Firefox)     |
|  (firefox-extension/) |                                      |  4. Verify & tag outcome     |
+-----------------------+                                      |     (actionVerification.ts)  |
                                                               +------------------------------+
```

### Core Modules

| File | Responsibility |
| --- | --- |
| `server.ts` & `server/` | Slim composition root wiring modular route handlers (`routes/`), WebSocket screencast/agent streams (`ws/`), server-owned autonomous `AgentRunManager` (`agent/runManager.ts`), adaptive 3-gear thinking shifter (`agent/gearShifter.ts`), opt-in `TaskPlanner` & persistent `taskDb.ts`, step executor with split timing logs and 1-shot Finish Check, durable memory, action executor, slim prompt builder, stagnation guards (`agent/`), and isolated WebVoyager evaluation runner (`benchmark/` + `routes/benchmarkRoutes.ts`) |
| `contracts/` | Consumer-segregated Core boundary contracts: `contracts/management/` (control-plane health/activity watchdog, JWT signing/provisioning, LLM & proxy setup endpoints, `requireManagementCaller` role guard) and `contracts/portal/` (browser-client auth/cookie/WS trust boundary, `/api/ui/config`, `/ws/screencast`, and bidirectional `/ws/agent` contracts) |
| `chromiumManager.ts` & `chromium/` | `ChromiumManager` facade delegating lifecycle, stealth (`stealth.ts`), CDP helpers (`cdpHelpers.ts`), timing attribution (`execTiming.ts`), the **VTR Engine** (`vtrEngine.ts` + modular `vtr/` compositor/walker/prober with merged single-IPC cache-check+render, compacted `groupTable`, and icon delta caching; rare closed-Shadow CDP fallback in `nativeAxExtractor.ts`), 3-stage SVG icon pipeline (`axtIcons/`), UI classifier (`uiClassifier.ts`), live screencast (`screencast.ts`), manual input (`manualInput.ts`), navigation (`navigation.ts`), and action handlers (`actions/`) |
| `actionVerification.ts` | Post-action verification receipts (`CONFIRMED_UPDATE`, `POPUP_OPENED_UNCONFIRMED`, `REVERTED_OR_UNCHANGED`, etc.) & URL provenance checks |
| `llmProvider.ts` & `llm/` | `LlmGateway` facade delegating to OpenAI-compatible HTTP/SSE transport (`openaiAdapter.ts` with OpenRouter prompt caching, sticky `session_id` routing, `cached_tokens` tracking, per-phase timeout progress logs, and automatic fallback/retries), JSON/think stream parser (`streamParser.ts`), retry/error parser (`jsonParser.ts`), planner provider (`plannerProvider.ts`), config store (`configStore.ts`), and shared types (`types.ts`) |
| `coreAuth.ts` & `coreActivity.ts` | Backward-compatible re-export shims over `contracts/portal/auth.ts` and `contracts/management/activity.ts` |
| `extensionManager.ts` & `firefox-extension/` | Long-polling command bridge and sidebar integration for desktop Firefox |
| `src/` | Monochrome workspace UI: lazy-loaded local `StudioWorkbench` (Browser + Chat with per-turn `G1`/`G2`/`G3` gear badges + Modals including **Benchmark** + Payload Inspector) when auth is off, and locked full-bleed `ViewportOnlyBrowser` (no chat, modals, VTR drawer, or inspector) when `REQUIRE_CORE_AUTH` / `CORE_SIGNING_SECRET` is active |
| `tests/` | Unit & Chromium integration tests (`npm test`) covering URL provenance, VTR receipt diffing, 2D compositor / paint hit-testing / roving-tabindex calendar grids / inline prose compositing, hybrid icon classification & non-blocking background CLIP, combobox refresh waits, OpenRouter prompt caching & chunked history, slim JSON defaults, 3-gear adaptive shifting & oscillation detection, Finish Check / empty-`finish` hoisting, benchmark dataset/summary/export isolation, LLM timeout retries, JWT auth, freeze-aware activity tracking, server-run lifecycle, and production viewport lockdown |

---

## Key Reliability Systems

### 1. Viewport Text Renderer — VTR Engine (`chromium/vtrEngine.ts` & `chromium/vtr/`)
Standard browser Accessibility Trees fail on real-world web apps—truncating copy mid-sentence, leaking redundant button children, misreporting scrolled containers, and dropping unannotated UI controls. **VTR** replaces raw DOM scraping and slow vision-OCR models with a deterministic **2D page-to-text renderer** (powering **Domain 1 of 6: `STANDARD_DOM`**, and feeding semantic context to all other domains) built on three compositing pillars:

1. **DOM Traversal (`browserDomWalker.ts`, `browserPortalDiscovery.ts`, `browserContainerGrouping.ts`)**:
   - Traverses semantic landmarks (`header`, `navigation`, `main`, `aside`, `footer`), open overlays/portals (`.notion-overlay-container`, Radix, Floating UI, top-z `<body>` portals), ARIA widgets, and same-origin/visible child iframes (`vtrFrameProber.ts`), synchronizing container hierarchy via LCA diffing (`treePath`) and collapsing redundant unlabeled wrappers.
   - Handles React/Next.js `overflow: visible` shells (such as `#__next` styled with `height: 100vh`) by checking `scrollHeight` and root-shell clipping before pruning off-screen subtrees.
2. **2D Bounding-Box Layout Culling & Inline Compositing (`vtrComposer.ts`)**:
   - Clips every interactive control and text run strictly to what lies inside the active `1280×800` viewport and visible scroll panes via `getBoundingClientRect()`.
   - Composites contiguous inline `#text` and formatting spans (`<span>`, `<strong>`, `<em>`, `<small>`) inside normal flow blocks into complete, readable sentences—while keeping flexbox/grid chips, badges, and buttons distinct.
   - Reserves priority token budgets for `[el-X]` controls first, applies **paired heading+body pruning** so headless headings never dangle at the bottom, and appends `[above viewport: ...]` / `[below viewport: ... | upcoming headings: ...]` markers for disciplined scrolling.
3. **Blink Paint-Stack Hit Testing (`browserVisibility.ts`)**:
   - Queries Chromium's actual paint compositor (`document.elementsFromPoint`) across visible sample points to discard off-layer elements occluded by sticky headers, modals, or opaque backdrops—ensuring the agent only sees and clicks what is genuinely painted on top.
   - Enforces **atomic control ownership** so buttons, links, cards, and dropdown triggers emit once cleanly instead of leaking duplicated inner text nodes.
   - Paired with a **Dual-Epoch `MutationObserver`** (`browserDomObserver.ts` separating style churn from structural control changes, ignoring `[aria-hidden="true"]`/`[inert]` noise), **merged single-IPC cache-check + VTR rendering** (`evalVtrMainOrCacheHit` in `vtrFrameProber.ts`), compacted `groupTable` / `sentIconHashes` delta serialization, full roving-tabindex ARIA widget role coverage (`gridcell`, `option`, `tab`, `radio`, `switch`, etc.), and a capped **500ms CDP Native AX safety fallback** reserved solely for empty closed-Shadow-DOM pages.

**How the agent sees a page through VTR:**
```text
[above viewport: ~640 chars scrolled past]
main
  heading [2] "FAQs: Flights, Hotels, Bus and Train Booking on Cleartrip"
  heading [3] "How do I search for flights on Cleartrip?"
  text "Enter your departure city, destination, travel dates, and passengers, then select Search Flights."
  button [el-14] "Non-stop flights only" @ (312, 418)
  link [el-15] "Explore destinations" (-> cleartrip.com) @ (488, 418)
[below viewport: ~1,920 more chars | upcoming headings: What services does offer? | How do I book train tickets? — scroll down to read]
```

### 2. Hybrid 3-Stage VTR SVG Icon Pipeline (`chromium/axtIcons/`)
Resolves unlabeled `<svg>` icon buttons, `<use href="#...">` symbol references, trailing chevron `[dropdown]` triggers (including CSS-rotated chevrons), sibling input icons, and status badges directly inside VTR output—no screenshot required:
- **Stage 0 — Hash LRU Cache (`< 0.1ms`)**: Instant lookup by normalized SVG structure + style hash.
- **Stage 1 — Orientation-Preserving Bitmap Matcher (`bitmapMatcher.ts`)**: Renders SVGs into tight-cropped 24×24 ink grids via `Resvg` (`loadSystemFonts: false`) and compares against Material, Lucide, and Tabler references while preserving directionality (e.g., `dropdown arrow` vs. `next arrow`).
- **Stage 2 — Non-Blocking CLIP ONNX Fallback (`clipClassifier.ts`)**: Uses `Xenova/clip-vit-base-patch32` (`q8`) for custom SVGs that miss Stage 1. On live agent turns, Stage 2 misses are queued into a deduplicated background worker (in 8-icon chunks) so `click` and `getState` never block on CPU ONNX inference while warming Stage 0 cache for subsequent turns (`waitForIconClip: true` remains available for synchronous extraction).

### 3. Action Verification & Anti-Hallucination Guards
- **Verified Action Receipts & Combobox Refresh Tracking**: Every action diffs pre/post VTR snapshots and field values. Unconfirmed combobox inputs are flagged as `POPUP_OPENED_UNCONFIRMED`, silent dropdown reverts are flagged as `REVERTED_OR_UNCHANGED`, and typing into already-open autocompletes waits for `optionsSig` to refresh before returning so stale default suggestions aren't clicked.
- **URL Provenance Check**: Blocks guessed deep paths or query strings never observed in browser links, open tabs, memory, or the user prompt—forcing real search or UI navigation instead.
- **Bounded Working Memory**: Tracks structured `facts`, `candidates`, `working_notes`, and auto-captured `failed_routes` (403/404, CAPTCHAs, dead domains, stalled loops) across turns.

### 4. Heavy UI, Spatial Controls & Execution Resilience
- **Nested Scrollable Panes**: Detects and targets independent scrollable containers (sidebars, modals, split tables, iframes) alongside document scrolling and `scroll_to_text`.
- **Coordinate & Path Actions**: Supports `click_visual`, `click_at`, `select_option`, `hover`, `hover_at`, `right_click`, `double_click`, `zoom_inspect`, `paste_data` (`tsv`/`html`/`svg`), `copy_read`, `run_macro`, and multi-point `drag_and_drop` paths, using `behavior: 'instant'` scroll-into-view to avoid smooth-scroll coordinate drift before pointer events.
- **Native Stealth**: Uses Patchright's C++/CDP-level stealth with full Chromium (`channel: 'chromium'`), host-consistent `User-Agent`/WebGL, and automatic egress-IP timezone synchronization.

### 5. Isolated Benchmark Suite (`server/benchmark/` & `src/components/benchmark/`)
Evaluate the live agent end-to-end without polluting interactive chat state or traces:
- **Strict Isolation**: Runs against its own private `AgentRunManager` instance persisted under `.benchmark-runs/` via `/api/benchmark/*`.
- **Built-In Task Packs & Custom JSONL**: Ships with 23 starter tasks organized into `Quick Smoke (5)`, `Core Diverse (15)`, `Interactive Forms & Modals (5)`, `Research & Extraction (10)`, and `All Starter Tasks (23)`, plus custom JSONL import.
- **Automated Judge, Overrides & Export**: Captures final screenshots for inspection, supports automated judging (`judge.ts`) alongside manual pass/fail/blocked verdict overrides (with blocked/unjudged tasks excluded from pass-rate metrics), and exports results to CSV directly from the **Benchmark** modal.

---

## Adaptive UI Domains (6 Modes)

At every state capture, `chromiumManager.ts` classifies the active page strictly from live DOM, ARIA roles, layout geometry, and `<canvas>`/`<svg>` metrics (never hardcoded domain allowlists) into one of **6 adaptive execution modes**, automatically injecting domain-specific playbooks, tool anchors, and vision policy into `server.ts`. **Domain 1 (`STANDARD_DOM`)** is driven natively by the **VTR Engine**, while Domains 2–6 extend VTR with workspace batch tools, spatial coordinates, or automatic vision grounding where pixels matter:

| # | Domain Mode | Typical Applications | Detection Signals | Execution & Reliability Strategy |
| --- | --- | --- | --- | --- |
| 1 | `STANDARD_DOM` *(VTR Engine Core)* | Search, e-commerce, travel, news, portals, standard forms | Standard semantic HTML controls, links, prose, forms | Pure **VTR-first** execution (DOM traversal + 2D bounding boxes + Blink paint hit testing -> `click`, `type`, `select_option`, `scroll`), keeping VLM vision off unless explicitly needed |
| 2 | `GRID_SPREADSHEET` | Google Sheets, Excel Online, Airtable Grid | Formula bar / Name Box anchors, `grid` / `gridcell` roles, or spreadsheet `<canvas>` | Cell jump via Name Box + single-turn bulk table population via `paste_data(format="tsv")` and `copy_read` inspection |
| 3 | `RICH_TEXT_EDITOR` | Google Docs, Word Online, TinyMCE, CKEditor, Quill | Classic formatting toolbar (`Bold`, `Italic`, `Font size`, `Align`) + large editable canvas/frame | Structured document insertion via `paste_data(format="html")` and clipboard readback rather than slow key-by-key typing |
| 4 | `SAAS_WORKSPACE` | Notion, Linear, Jira, Asana, Coda, Slack | Multi-block editors (`data-block-id`, `.ProseMirror`, Slate/Lexical), `plaintext-only` blocks, workspace sidebar split, DB view tabs (`Board`/`Table`/`Timeline`), or floating portal overlays | Auto-vision grounding across sidebar/properties/canvas/popovers, `Ctrl/Cmd+K` quick jump, non-destructive block `type()` (preserves multi-block pages unless `clear: true`), real keystrokes for `/` & `@` menus, non-ARIA portal discovery (`.notion-overlay-container`, Radix, Floating UI), **Focus → Edit → Commit**, and VTR exposure & activation of hover-revealed row/block handles |
| 5 | `SPATIAL_CANVAS_WORKSPACE` | Figma, Excalidraw, Miro, tldraw, Canva, Photopea | Large interactive `<canvas>` + drawing/shape toolbars, crosshair/grab cursors, or zoom `%` controls | Auto-vision grounding, toolbar-first `[el-X]` selection, multi-step `run_macro`, `paste_data(format="svg")`, continuous `drag_and_drop` stroke paths, and 2x `zoom_inspect` for dense handles |
| 6 | `DATA_VIZ_CANVAS` | Grafana, Looker, Tableau, Power BI, financial charts | Large `<canvas>` or `<svg>` charts/maps alongside BI filters (`Date range`, `Granularity`, `Slicer`) | Auto-vision grounding, DOM filter control first, non-destructive `hover_at(x, y)` tooltip probing, and `zoom_inspect(x, y)` for dense legends/axes |

---

## Model & Inference Support

The agent connects to **any OpenAI-compatible chat completions endpoint** via `llmProvider.ts` (including vLLM, SGLang, OpenRouter, Groq, Fireworks, Ollama, or Gemini's OpenAI-compatible endpoint).

- **Primary Brain Model**: Handles element selection, memory updates, and tool execution with SSE token streaming, slim routine JSON output (only `action` with `summary`, `should_call_myself`, and `task_status` required; `task`, `visual_summary`, and routine `agent_text` omitted and defaulted in the harness; `thought` controlled via the UI), and adaptive JSON recovery retries.
- **Prompt Caching & History Stability**: On OpenRouter endpoints, attaches `cache_control: { type: 'ephemeral' }` on the static system prompt, sticky `session_id` / `x-session-id` routing, and `stream_options: { include_usage: true }` (with automatic 400 fallback for strict upstreams). History trims in 6-turn chunks (`8–14` turns) instead of sliding every turn so prefix caches stay warm, and `[AgentStep]` logs report `tokens=<prompt>(cached=<cached>/<pct>%)` alongside split `getState`/`llm`/`exec(action, settle, VTR)` timings.
- **Optional VLM Fallback**: If your primary LLM is text-only (`supportsVision: false`), screenshot turns (`request_screenshot`, coordinate/visual fallbacks, canvas checks, or error recovery) automatically route to a separate vision model (`VISION_LLM_*` or configured in the **Model** UI).
- **Adaptive 3-Gear Thinking Shifter (`Automatic` | `Manual`)**: Toggle between **Automatic** and **Manual** inside **Model & Inference** settings (`thinkingControlMode` / `CUSTOM_LLM_THINKING_CONTROL_MODE`, persisted to `.llm-config.json`):
  - **Automatic** *(cache-safe, zero extra decision model)*: Keeps the `systemInstruction` and `responseSchema` constant across turns to preserve KV prefix caches while dynamically shifting gears with hysteresis:
    - **G1 — Fast**: Routine steps run with native reasoning and custom `thought` off for low-latency browsing.
    - **G2 — Thought**: Adds a brief 1-sentence end-of-turn `thought` nudge on mild friction (`NO_EFFECT`, `FAILED`, `REVERTED_OR_UNCHANGED`, `POPUP_OPENED_UNCONFIRMED`, open modal dialogs, `stagnant_count === 1`, 2 consecutive scrolls, or missing final answers).
    - **G3 — Reasoning**: Switches request-level native reasoning to `low` (+ live screenshot when vision is available) on real stalls (A-B-A-B action oscillation, `stagnant_count >= 2`, repeat streaks, 3+ consecutive scrolls, or repeated retries).
    - **1-Shot Finish Check**: Before finalizing `action.type="finish"` in Automatic mode, runs one `low`-reasoning verification pass (+ live screenshot if vision is enabled) to double-check sidebars/filters, main vs. sidebar layout, and constraint accuracy—approving `finish` or pivoting back to a browser action if anything is missing.
    - **Chat Indicators**: Each Automatic turn displays a subtle `G1`, `G2`, `G3`, or `G3+check` label on its chat metadata line with the trigger reason on hover.
  - **Manual**: Keeps direct toggles for **Internal Model Reasoning** (`off` / `low` / `medium` / `high`), **Custom JSON Thought**, and **Parameter Format** (`auto` / `openai` / `openrouter` / `vllm`).
- **Live Configuration**: Configure base URL, model ID, thinking control mode, reasoning format, vision fallback, temperature, max tokens, and timeouts directly from the top-bar **Model** modal (persisted to `.llm-config.json`, while API keys stay strictly in server environment variables).

---

## Quick Start

### Option A: Docker (Recommended)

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

Configure environment variables in `.env`:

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

# Optional beta planner (off by default)
# AGENT_PLANNER_BETA="true"
```

Start the server (Express API + Vite frontend on port `3000`):

```bash
npm run dev
```

Or build and run in production mode:

```bash
npm run build
npm run start
```

### Verification & Tests

```bash
npm run lint && npm test && npm run build
```

---

## Deployment & Optional Extensions

### E2B Sandbox Template

Uses `e2b.Dockerfile` (identical to `Dockerfile` but without `CMD`, so E2B does not freeze `server.ts` at build time before per-sandbox `envs` exist):

```bash
e2b template create agent --dockerfile e2b.Dockerfile --cpu-count 2 --memory-mb 4096
```

Start the server once on sandbox creation with `background: true` and `timeoutMs: 0`, then poll `GET /api/health`:

```ts
const sandbox = await Sandbox.create('agent', { envs });
await sandbox.commands.run('cd /app && npm run start > /tmp/core.log 2>&1', {
  background: true,
  timeoutMs: 0,
  envs,
});
```

Mount a persistent volume at `/app/.chrome-profile` when preserving browser logins across template upgrades.

### Residential Proxy Tunneling (`gost` + Pinggy / `bore`)
Use the **Proxy** modal in the top bar (`/api/proxy/*`) to route Chromium through a residential IP:

1. Start an authenticated HTTP proxy locally (`http://`, as Chromium does not support user/pass auth on `socks5://`):
   ```bash
   gost -L "http://myuser:mypass@127.0.0.1:8080"
   ```
2. Expose it over SSH port `443`:
   ```bash
   ssh -p 443 -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:127.0.0.1:8080 tcp@a.pinggy.io
   ```
3. Paste the `http://...` host/port + credentials into **Proxy**, enable it, and click **Check IP**. Chromium automatically syncs its browser timezone to the active egress IP.

### Local Firefox Extension
1. Click **Extension** in the top bar and download `firefox-agent-bridge.zip` (pre-configured with your active server origin).
2. Open `about:debugging#/runtime/this-firefox` in Firefox, click **Load Temporary Add-on...**, and select the `.zip` (or extracted `manifest.json`).
3. Open the extension sidebar and switch the target toggle to **Local Firefox**.

---

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).

