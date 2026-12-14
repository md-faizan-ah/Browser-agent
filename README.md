# Browser Agent

An autonomous AI browser agent that operates a real web browser from live DOM Accessibility Trees, structured page digests, and on-demand viewport screenshots. It drives clicks, typing, dropdown selection, nested scrolling, drag-and-drop/canvas paths, and multi-tab navigation in a verified closed loop—while letting you click, type, or pause for manual handoff inside the viewport at any time.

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
+-----------------------+      POST /api/agent/step (SSE)      +------------------------------+
|  React Workspace      | -----------------------------------> |  Express Server (server.ts)  |
|  - Live Viewport      |                                      |                              |
|  - Agent Chat         | <----------------------------------- |  1. Capture compact state    |
|  - Payload Inspector  |   Tokens, receipt, state & memory    |     (AXT, scroll panes, shot)|
+-----------------------+                                      |  2. Prompt + LLM Gateway     |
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
| `server.ts` & `server/` | Slim composition root wiring modular route handlers (`routes/`), WebSocket screencast (`ws/`), server-owned autonomous `AgentRunManager` (`agent/runManager.ts`), step executor, durable memory, action executor, prompt builder, and stagnation guards (`agent/`) |
| `contracts/` | Consumer-segregated Core boundary contracts: `contracts/management/` (control-plane health/activity watchdog, JWT signing/provisioning, LLM & proxy setup endpoints, `requireManagementCaller` role guard) and `contracts/portal/` (browser-client auth/cookie/WS trust boundary, `/api/ui/config`, `/ws/screencast`, and bidirectional `/ws/agent` contracts) |
| `chromiumManager.ts` & `chromium/` | `ChromiumManager` facade delegating lifecycle, stealth (`stealth.ts`), CDP helpers (`cdpHelpers.ts`), hierarchical AXT/DOM extractors (`fastStateExtractor.ts`, `nativeAxExtractor.ts`), 3-stage SVG icon pipeline (`axtIcons/`), 6-mode classifier (`uiClassifier.ts`), live screencast (`screencast.ts`), manual input (`manualInput.ts`), navigation (`navigation.ts`), and action handlers (`actions/`) |
| `actionVerification.ts` | Post-action verification receipts (`CONFIRMED_UPDATE`, `POPUP_OPENED_UNCONFIRMED`, `REVERTED_OR_UNCHANGED`, etc.) & URL provenance checks |
| `llmProvider.ts` & `llm/` | `LlmGateway` facade delegating to OpenAI-compatible HTTP/SSE transport (`openaiAdapter.ts` with per-phase timeout progress logs & automatic timeout retries), JSON/think stream parser (`streamParser.ts`), retry/error parser (`jsonParser.ts`), config store (`configStore.ts`), and shared types (`types.ts`) |
| `coreAuth.ts` & `coreActivity.ts` | Backward-compatible re-export shims over `contracts/portal/auth.ts` and `contracts/management/activity.ts` |
| `extensionManager.ts` & `firefox-extension/` | Long-polling command bridge and sidebar integration for desktop Firefox |
| `src/` | Monochrome workspace UI: lazy-loaded local `StudioWorkbench` (Browser + Chat + Modals + Payload Inspector) when auth is off, and locked full-bleed `ViewportOnlyBrowser` (no chat, modals, AX drawer, or inspector) when `REQUIRE_CORE_AUTH` / `CORE_SIGNING_SECRET` is active |
| `tests/` | Unit & Chromium integration tests (`npm test`) covering URL provenance, AXT receipt diffing, deep hierarchical AXT grouping, hybrid icon classification & non-blocking background CLIP, LLM timeout retries, JWT auth, freeze-aware activity tracking, server-run lifecycle, boundary contracts, and production viewport lockdown |

---

## Key Reliability Systems

### 1. Low-Latency DOM Extraction & Deep Hierarchical AXT
- **Deep Semantic Tree Hierarchy**: `fastStateExtractor.ts` structures the Accessibility Tree with multi-level semantic nesting (up to 7 levels) across landmarks (`header`, `footer`, `aside`, `navigation`), ARIA collections (`toolbar`, `tablist`, `tree`, `group`), collapsible sections/accordions (`section`, `<details>`, `<fieldset>`), repeating/nested entities (`card`, `row`, `item`, `comment`, `reply`), and nested `treeitem` branches.
- **LCA Grouping & Wrapper Collapsing**: Synchronizes container headers via lowest-common-ancestor (`syncGroupStack`) diffing, strips empty or redundant unlabeled single-child wrappers, and attaches compact `treePath` provenance to each `AxTargetEntry` so controls stay grounded inside their exact card, sidebar, or thread without bloating tokens.
- **Dual-Epoch `MutationObserver`**: Separates minor UI noise (`__aiDomEpoch`, including lazy `<img>`/`<svg>`/non-widget CSS churn) from structural/control updates (`__aiMajorDomEpoch`) so `getState` reuses cached snapshots in ~10–50ms without missing modals, inputs, or focus changes.
- **Viewport-Pruned Traversal**: Skips redundant layout reads on offscreen text nodes and deep subtrees, filters noisy ad/tracker iframes, and uses navigation/settle detection to avoid stalling or double-clicking on `<a href>` transitions.

### 2. Hybrid 3-Stage AXT SVG Icon Pipeline (`chromium/axtIcons/`)
Resolves unlabeled `<svg>` icon buttons, `<use href="#...">` symbol references, trailing chevron `[dropdown]` triggers (including CSS-rotated chevrons), sibling input icons, and status badges directly inside the AXT—no screenshot required:
- **Stage 0 — Hash LRU Cache (`< 0.1ms`)**: Instant lookup by normalized SVG structure + style hash.
- **Stage 1 — Orientation-Preserving Bitmap Matcher (`bitmapMatcher.ts`)**: Renders SVGs into tight-cropped 24×24 ink grids via `Resvg` (`loadSystemFonts: false`) and compares against Material, Lucide, and Tabler references while preserving directionality (e.g., `dropdown arrow` vs. `next arrow`).
- **Stage 2 — Non-Blocking CLIP ONNX Fallback (`clipClassifier.ts`)**: Uses `Xenova/clip-vit-base-patch32` (`q8`) for custom SVGs that miss Stage 1. On live agent turns, Stage 2 misses are queued into a deduplicated background worker (in 8-icon chunks) so `click` and `getState` never block on CPU ONNX inference while warming Stage 0 cache for subsequent turns (`waitForIconClip: true` remains available for synchronous extraction).

### 3. Action Verification & Anti-Hallucination Guards
- **Verified Action Receipts**: Every action diffs pre/post Accessibility Tree snapshots and field values. Unconfirmed combobox inputs are flagged as `POPUP_OPENED_UNCONFIRMED` (prompting explicit option selection instead of blindly pressing Enter), and silent dropdown reverts are flagged as `REVERTED_OR_UNCHANGED`.
- **URL Provenance Check**: Blocks guessed deep paths or query strings never observed in browser links, open tabs, memory, or the user prompt—forcing real search or UI navigation instead.
- **Bounded Working Memory**: Tracks structured `facts`, `candidates`, `working_notes`, and auto-captured `failed_routes` (403/404, CAPTCHAs, dead domains, stalled loops) across turns.

### 4. Heavy UI, Spatial Controls & Execution Resilience
- **Nested Scrollable Panes**: Detects and targets independent scrollable containers (sidebars, modals, split tables, iframes) alongside document scrolling and `scroll_to_text`.
- **Coordinate & Path Actions**: Supports `click_visual`, `click_at`, `select_option`, `hover`, `hover_at`, `right_click`, `double_click`, `zoom_inspect`, `paste_data` (`tsv`/`html`/`svg`), `copy_read`, `run_macro`, and multi-point `drag_and_drop` paths, using `behavior: 'instant'` scroll-into-view to avoid smooth-scroll coordinate drift before pointer events.
- **Native Stealth**: Uses Patchright's C++/CDP-level stealth with full Chromium (`channel: 'chromium'`), host-consistent `User-Agent`/WebGL, and automatic egress-IP timezone synchronization.

---

## Adaptive UI Domains (6 Modes)

At every state capture, `chromiumManager.ts` classifies the active page strictly from live DOM, ARIA roles, layout geometry, and `<canvas>`/`<svg>` metrics (never hardcoded domain allowlists) into one of **6 adaptive execution modes**, automatically injecting domain-specific playbooks, tool anchors, and vision policy into `server.ts`:

| Domain Mode | Typical Applications | Detection Signals | Execution & Reliability Strategy |
| --- | --- | --- | --- |
| `STANDARD_DOM` | Search, e-commerce, news, portals, standard forms | Standard semantic HTML controls, links, forms | Fast token-lean **AXT-first** navigation (`click`, `type`, `select_option`, `scroll`), with on-demand screenshots only when needed |
| `GRID_SPREADSHEET` | Google Sheets, Excel Online, Airtable Grid | Formula bar / Name Box anchors, `grid` / `gridcell` roles, or spreadsheet `<canvas>` | Cell jump via Name Box + single-turn bulk table population via `paste_data(format="tsv")` and `copy_read` inspection |
| `RICH_TEXT_EDITOR` | Google Docs, Word Online, TinyMCE, CKEditor, Quill | Classic formatting toolbar (`Bold`, `Italic`, `Font size`, `Align`) + large editable canvas/frame | Structured document insertion via `paste_data(format="html")` and clipboard readback rather than slow key-by-key typing |
| `SAAS_WORKSPACE` | Notion, Linear, Jira, Asana, Coda, Slack | Multi-block editors (`data-block-id`, `.ProseMirror`, Slate/Lexical), `plaintext-only` blocks, workspace sidebar split, DB view tabs (`Board`/`Table`/`Timeline`), or floating portal overlays | Auto-vision grounding across sidebar/properties/canvas/popovers, `Ctrl/Cmd+K` quick jump, non-destructive block `type()` (preserves multi-block pages unless `clear: true`), real keystrokes for `/` & `@` menus, non-ARIA portal extraction (`.notion-overlay-container`, Radix, Floating UI), **Focus → Edit → Commit**, and direct AXT exposure & one-click activation of hover-revealed row/block handles |
| `SPATIAL_CANVAS_WORKSPACE` | Figma, Excalidraw, Miro, tldraw, Canva, Photopea | Large interactive `<canvas>` + drawing/shape toolbars, crosshair/grab cursors, or zoom `%` controls | Auto-vision grounding, toolbar-first `[el-X]` selection, multi-step `run_macro`, `paste_data(format="svg")`, continuous `drag_and_drop` stroke paths, and 2x `zoom_inspect` for dense handles |
| `DATA_VIZ_CANVAS` | Grafana, Looker, Tableau, Power BI, financial charts | Large `<canvas>` or `<svg>` charts/maps alongside BI filters (`Date range`, `Granularity`, `Slicer`) | Auto-vision grounding, DOM filter control first, non-destructive `hover_at(x, y)` tooltip probing, and `zoom_inspect(x, y)` for dense legends/axes |

---

## Model & Inference Support

The agent connects to **any OpenAI-compatible chat completions endpoint** via `llmProvider.ts` (including vLLM, SGLang, OpenRouter, Groq, Fireworks, Ollama, or Gemini's OpenAI-compatible endpoint).

- **Primary Brain Model**: Handles planning, DOM element selection, memory updates, and tool execution with SSE token streaming and adaptive JSON recovery retries.
- **Optional VLM Fallback**: If your primary LLM is text-only (`supportsVision: false`), screenshot turns (`request_screenshot`, coordinate/visual fallbacks, canvas checks, or error recovery) automatically route to a separate vision model (`VISION_LLM_*` or configured in the **Model** UI).
- **Live Configuration**: Configure base URL, model ID, reasoning mode (`off` / `low` / `medium` / `high` across `auto` / `openai` / `openrouter` / `vllm` formats), vision fallback, temperature, max tokens, and timeouts directly from the top-bar **Model** modal (persisted to `.llm-config.json`, while API keys stay strictly in server environment variables).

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

# Optional separate VLM for screenshot turns when primary model is text-only
VISION_LLM_ENABLED="true"
VISION_LLM_BASE_URL="https://openrouter.ai/api/v1"
VISION_LLM_MODEL="your-vision-model-id"
VISION_LLM_API_KEY="your-vision-api-key"

# Fallback if using Google's OpenAI-compatible endpoint directly
GEMINI_API_KEY="your-gemini-api-key"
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

