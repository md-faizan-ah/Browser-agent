# repo.md — Live Architecture Map

> Read this file first before searching or editing. Keep it concise (~150–200 lines) and update **only** when files are added, removed, renamed, or change responsibility/flow.

Autonomous AI browser agent running on Express + Vite + React, driving either **Patchright Chromium** (cloud/local) or a **Firefox WebExtension bridge** via a live **Viewport Text Renderer (VTR)** perception engine.

## Commands & Config
- `npm run dev` / `npm start` — `tsx server.ts` (Express + Vite middleware on port 3000 + WS servers).
- `npm run build` — `vite build` (frontend SPA bundle to `dist/`).
- `npm run lint` — `tsc --noEmit` (excludes `firefox-extension`, `dist`, `node_modules`).
- `npm test` — `tsx --test tests/*.test.ts` (includes real headless Chromium + Firefox content-script checks).
- Key config: `package.json`, `tsconfig.json`, `vite.config.ts`, `.env.example`, `Dockerfile`, `docker-compose.yml`, `e2b.Dockerfile`, `e2b.toml`, `metadata.json`.

---

## Core Runtime Flows

### 1. Autonomous Agent Step & Run Loop
`StudioWorkbench` ↔ WS `/ws/agent` (`server/ws/agentWs.ts`) ↔ `AgentRunManager` (`server/agent/runManager.ts`)
  → `TaskPlanner` (`planner.ts`) + `taskDb.ts` (plans/updates sub-tasks)
  → `executeAgentStep` (`stepHandler.ts`)
    → `buildAgentTurnContext` (`promptBuilder.ts`) (system prompt, playbook, memory, sanitized task view)
    → `llmGateway` (`llmProvider.ts` → `llm/openaiAdapter.ts` + `llm/streamParser.ts` + `llm/jsonParser.ts`)
    → `normalizeAgentDecision` (`decisionGuardrails.ts`) (alias normalization, repeat-loop guard)
    → `runWithExecTiming` (`chromium/execTiming.ts`) wrapping `executeBrowserAction` (`actionExecutor.ts`)
      → active target (`browserTarget.ts`): `chromiumManager` OR `extensionManager`
    → `buildActionReceipt` (`actionVerification.ts`) (verifies pre→post state diff, HTTP/404 errors, URL provenance)
    → `updateTaskProgressAndCaptureFailedRoutes` (`decisionGuardrails.ts`) + `memory.ts`

*Legacy HTTP caller path:* `POST /api/agent/step` (`server/routes/agentRoutes.ts`) calls `handleAgentStep` directly (used by Firefox sidebar / direct API callers).

### 2. Chromium Perception (VTR)
`chromiumManager.getState()` → `renderViewportText` (`chromium/vtrEngine.ts`)
  → `evalVtrFrame` / `probeVtrChildFrames` (`chromium/vtr/vtrFrameProber.ts`) injects `browser*.ts` helpers and runs `runBrowserVtrRender` (`browserDomWalker.ts`) in each frame, storing live DOM element refs in `window.__aiRefs`
  → `vtrComposer.ts` merges frames under `VTR_BUDGETS` (320 interactive / 450 lines / 28k chars)
  → `chromium/axtIcons/` classifies unlabeled SVG icons (cache → bitmap matcher → optional CLIP model)
  → `classifyUiProfile` (`chromium/uiClassifier.ts`) summarizes workspace signals for `promptBuilder.ts`

### 3. Live Viewport Streaming & Manual Input
`ChromiumBrowser.tsx` ↔ WS `/ws/screencast` (`server/ws/screencastWs.ts`, with SSE fallback `/api/chromium/screencast-sse` & snapshot `/api/chromium/screenshot`) ↔ `ScreencastCoordinator` (`chromium/screencast.ts`)
Manual mouse/key input: `POST /api/chromium/input` → `ManualInputDispatcher` (`chromium/manualInput.ts`) with event coalescing.

### 4. Local Firefox Extension Bridge
`firefox-extension/background.js` long-polls `/api/extension/poll`, sends heartbeats (`/api/extension/heartbeat`), and posts results (`/api/extension/respond`).
`server/routes/extensionRoutes.ts` also serves a packaged zip at `/api/extension/download` with `DEFAULT_SERVER_URL` rewritten.
Commands flow `extensionManager.ts` → `background.js` → `contentScript.js` (DOM tree + synthetic actions).

---

## File Map

### Root Modules
| File | Responsibility |
|---|---|
| `server.ts` | Express + HTTP server entry; CORS, auth middleware, routers, Vite dev/prod static serving, WS attach, async Chromium warmup. |
| `chromiumManager.ts` | Singleton `ChromiumManager` owning Patchright context/pages, tabs, snapshot cache, VTR calls, and delegating actions. |
| `extensionManager.ts` | Singleton bridge queue tracking connected Firefox extension client, active target (`cloud`/`extension`), and command RPCs. |
| `actionVerification.ts` | Action payload normalization, URL provenance checks, AXT snapshot parsing, HTTP/404 detection, and `buildActionReceipt`. |
| `llmProvider.ts` | Singleton `LlmGateway` managing primary/vision model settings, fallback routing, and retry orchestration. |
| `pngPixelTools.ts` | Pure PNG decode/encode, perceptual pixel-diff for visual verification, and zoom-grid image rendering. |
| `coreAuth.ts` / `coreActivity.ts` | Thin root re-exports for `contracts/portal/auth.ts` and `contracts/management/activity.ts`. |

### `chromium/` — Patchright Browser Engine
| File | Responsibility |
|---|---|
| `types.ts` | Shared runtime/state interfaces (`ChromiumRuntime`, `RealBrowserState`, `AxTargetEntry`, `StateSnapshotCache`). |
| `execTiming.ts` | `AsyncLocalStorage` timer separating `vtrMs` and `settleMs` from pure action execution time. |
| `cdpHelpers.ts` | CDP target/box resolution, screenshots/clips, `waitForDomReady`, quick DOM signature polling, `waitFastSettle`, overlay animation settle, point hit verification. |
| `navigation.ts` | `fastGotoAndReady`, `navigate`, back/forward, tab CRUD/resolution, proxy config & egress IP check, session reset. |
| `stealth.ts` | Patchright frame context guard, Chrome version/UA stealth profile, init script, CDP stealth patching. |
| `runtimeUtils.ts` | Chromium install/version probe, stale profile lock cleanup, target/quad helpers, ad-frame filter, observed URL tracking, shortcut normalization. |
| `screencast.ts` | `ScreencastCoordinator` managing CDP screencast frame streaming and subscribers. |
| `manualInput.ts` | `ManualInputDispatcher` coalescing and forwarding manual UI mouse/keyboard events to Chromium. |
| `nativeAxExtractor.ts` | Native CDP Accessibility tree extraction and priority overlay root detection. |
| `uiClassifier.ts` | Classifies page profile/capabilities (`UiProfile`) from DOM/VTR signals. |
| `vtrEngine.ts` | Top-level VTR orchestrator combining frame probing, composition, icon labeling, and UI classification. |
| `actions/pointerActions.ts` | `click`, `clickAt`, `clickVisual`, `mouseClickCoordinates`, `rightClick`, `doubleClick`, `hover`, `hoverAt`; strict hit-testing + sequential mouse dispatch + DOM fallback. |
| `actions/inputActions.ts` | `type`, `selectOption`, `pressKey`, `keyboardType`, `keyboardPress`, `clearFocusedInput` (inline waits attributed to `settleMs`). |
| `actions/spatialAndMacroActions.ts` | `scroll`, `scrollToText`, `dragAndDrop`, `pasteData`, `copyRead`, `zoomInspect`, `runMacro`, `smartWait`. |

#### `chromium/vtr/` — In-Browser VTR Modules
| File | Responsibility |
|---|---|
| `types.ts` | VTR entry, pane, child-frame, and render-result types. |
| `vtrFrameProber.ts` | Injects `browser*.ts` helpers into frames and probes/runs `browserDomWalker.ts` with timeouts & ad-frame skipping. |
| `vtrComposer.ts` | Splices main + child-frame entries into final text tree under `VTR_BUDGETS`. |
| `browserDomWalker.ts` | Main in-page tree walker (`runBrowserVtrRender`); populates `window.__aiRefs`. |
| `browserDomObserver.ts` | Registers `window.__aiVtr` text sanitization & shared DOM helpers. |
| `browserVisibility.ts` | Opaque surface & occlusion/visibility checks. |
| `browserRoleResolver.ts` | Maps DOM elements/ARIA/tags to semantic interactive roles. |
| `browserNamingAndIcons.ts` | Accessible name resolution (`aria-labelledby`, labels, SVG probes). |
| `browserPortalDiscovery.ts` | Finds active modals, blocking dialogs, and detached/inline portals/overlays. |
| `browserContainerGrouping.ts` | Groups cards, toolbars, headers, and semantic containers. |
| `browserTableHeaders.ts` | Collects table column headers (`<th>`, `[role="columnheader"]`) for row context. |

#### `chromium/axtIcons/` — Unlabeled SVG Icon Classifier
| File | Responsibility |
|---|---|
| `index.ts` | Multi-stage classifier pipeline (`cache` → `bitmap` → background `clip`) + warmup/stats. |
| `iconCatalog.ts` | Icon concept definitions, SVG normalization, and bundled sample loader (Lucide/Tabler/Material). |
| `bitmapMatcher.ts` | Rasterizes SVGs via `@resvg/resvg-js` and matches normalized bitmaps against reference index. |
| `clipClassifier.ts` | Optional `@huggingface/transformers` CLIP zero-shot icon classification fallback. |

### `server/` — HTTP, WebSockets & Agent Brain
| File | Responsibility |
|---|---|
| `logBuffer.ts` | Captures console/server logs into rotating `.core-logs/server.log` + in-memory ring buffer. |
| `routes/agentRoutes.ts` | `POST /api/agent/step` legacy single-step handler. |
| `routes/browserRoutes.ts` | `/api/firefox/state`, `/api/firefox/action`, `/api/chromium/screenshot`, `/api/chromium/screencast-sse`, `/api/chromium/input`. |
| `routes/extensionRoutes.ts` | `/api/extension/{status,target,poll,respond,heartbeat,download}`. |
| `routes/systemRoutes.ts` | `/api/health`, `/api/activity`, `/api/ui/config`, management-only `/api/proxy/*`, `/api/llm/*`, `/api/browser/session/reset`. |
| `ws/agentWs.ts` | `/ws/agent` bidirectional run streaming, commands, replay (`afterSeq`), and 15s heartbeats. |
| `ws/screencastWs.ts` | `/ws/screencast` binary/meta frame streaming with WS origin/auth verification. |
| `agent/browserTarget.ts` | Returns `extensionManager` when connected and selected, else `chromiumManager`. |
| `agent/runManager.ts` | Stateful autonomous run orchestrator, persistence, WS event broadcast, interrupt/pause/resume/reset. |
| `agent/stepHandler.ts` | Single-step execution (`executeAgentStep`), timing attribution (`vtrMs`/`settleMs`), error classification. |
| `agent/actionExecutor.ts` | Routes normalized actions (with aliases & fallbacks) to browser manager; enforces URL provenance & failed-route checks. |
| `agent/decisionGuardrails.ts` | Action/payload normalization, semantic repeat-loop breaker, task progress & failed-route capture. |
| `agent/promptBuilder.ts` | System instruction, workspace playbook banner, turn context builder, and response JSON schema. |
| `agent/planner.ts` | `TaskPlanner` generating/replanning sub-tasks against current browser context. |
| `agent/taskDb.ts` | Persistent task/sub-task state machine + sanitized `TaskDbAgentView` for model prompts. |
| `agent/memory.ts` | Bounded agent memory (facts, candidates, failed routes, blocked hosts). |

### `llm/`, `contracts/`, `src/`, `firefox-extension/`
- **`llm/`**: `types.ts` (shared LLM/error types), `configStore.ts` (env + `.llm-config.json` persistence), `openaiAdapter.ts` (OpenAI-compatible endpoint/reasoning/streaming adapter), `streamParser.ts` (`ThinkAndJsonStreamParser`), `jsonParser.ts` (robust JSON extraction + retry feedback), `plannerProvider.ts` (`GeminiPlannerProvider` with fallback models).
- **`contracts/`**: `portal/types.ts` (UI/WS/API contracts), `portal/auth.ts` (HS256 JWT, origin checks, portal vs. management middleware, WS upgrade verification), `management/types.ts` (management endpoint & health/activity DTOs), `management/activity.ts` (idle/active task tracking). Barrel re-exports in `index.ts`.
- **`src/`**: `main.tsx` (React root), `index.css` (Tailwind v4), `types/browser.ts` (frontend/shared domain types), `App.tsx` (shell mode loader: `viewport` vs `studio` vs `unauthorized`), `components/StudioWorkbench.tsx` (full workbench UI + `/ws/agent`), `components/chat/AgentChatWidget.tsx` (chat/controls/task progress), `components/browser/ChromiumBrowser.tsx` (screencast viewer + manual input), `ModelSettingsModal.tsx`, `ProxyTunnelModal.tsx`, `LocalBrowserModal.tsx`, `ModelInputWindow.tsx` (redacted inspector).
- **`firefox-extension/`** (MV2): `manifest.json`, `background.js` (polling/tab bridge), `contentScript.js` (in-page DOM tree & actions), `sidebar.js`/`.html` (docked agent UI), `popup.js`/`.html` (connection & config popup).

---

## Key Invariants & Gotchas
1. **No esbuild `__name()` in browser callbacks:** Functions passed to `page.evaluate` / `vtrFrameProber` must never emit `__name()` wrappers (enforced by `tests/vtr.test.ts`).
2. **Patchright isolated world:** `window.__aiRefs` and `window.__aiVtr` live in Patchright's isolated world (same across `evalVtrFrame` and `pointerActions`); page `<script>` globals live in the main world—use DOM/`dataset` to verify main-world effects in tests.
3. **Sequential mouse clicks:** Patchright `page.mouse.click(x, y)` without `delay` pipelines `Promise.all([move, down, up])` with 0ms hold. Use `dispatchSafeMouseClick` (`{ delay: 6 }`) in `chromium/actions/pointerActions.ts`, log failures, and fall back to DOM click when mouse fails.
4. **Strict hit-testing before mouse click:** Never treat covering sibling scrims/wrappers (`hit.contains(target)` / `parentElement.contains(hit)`) as valid direct mouse hits. When hit-test isn't direct, allow DOM fallback even for `hasPopupIntent` / `isLinkOrCheck`.
5. **Honest action timing:** Wrap waits/settles in `timeExecSettle()` and VTR renders in `timeExecVtr()` (`chromium/execTiming.ts`) so `stepHandler.ts` cleanly splits `tExec` into `vtrMs`, `settleMs`, and pure action time. `chromiumManager.getState()` logs `[GetState]` breakdowns (`cache=hit|miss(...)`, `q`, `chk`, `prep`, `vtr(main(js,wait,ser,init),frames,icons,compose)`, `shot`, `ax`, `tabs`) when `>= 50ms`.
6. **Non-blocking VTR & icons:** `vtrFrameProber.ts` bundles all `browser*.ts` helpers + `window.__aiVtrRun` into a single isolated-world install+run script (no `addInitScript`), keeps `readyVtrFrames` warm across SPA `pushState` navigations (1 IPC warm / 2 IPCs cold on full reload), and merges `getState()`'s live cache check (`majorEpoch`, `scrollY`, `elCount`, `focusSig`) into the warm VTR call via `evalVtrMainOrCacheHit` so misses only wait on Chromium once (and `axTargetMap`/`linkMap` are cleared only on a miss). `browserDomObserver.ts` ignores mutations inside `[aria-hidden="true"]`/`[inert]`. `chromium/axtIcons/index.ts` caches Stage 1 bitmap misses, caps live bitmap budget (`maxBitmapBudgetMs: 120`), debounces background CLIP (`450ms`, chunk size 1), and pauses it inside `chromiumManager.enqueueBrowserOp()`.
7. **Auth boundary:** Management endpoints (`/api/llm/*`, `/api/proxy/*`, `/api/browser/session/reset`) require `requireManagementCaller()`; portal/cookie tokens are rejected with `403`.
8. **Always co-run checks:** After code edits run `tsc --noEmit` (`lint_applet`), `vite build` (`compile_applet`), and `npm test`.

---

## Test Map (`tests/`)
- `tests/actions.test.ts` — Action/guardrail alias normalization, `parseAxtSnapshot`/`buildActionReceipt`, `executeBrowserAction` routing, real Chromium pointer/input/scroll/covered-target regressions, Firefox `contentScript.js` parity.
- `tests/vtr.test.ts` — No-`__name()` static AST check, `axtIcons` pipeline, VTR hierarchy/tables/prose/sticky-occlusion, portals/listboxes/iframe popups, hidden-label/Shadow DOM/plain-text clicks, combobox `settleMs` attribution.
- `tests/agent.test.ts` — URL provenance & memory bounds, repeat-loop guardrails, `taskDb`/`TaskPlanner` prompt sanitization, `AgentRunManager` lifecycle/WS interrupt/restart recovery.
- `tests/platform.test.ts` — Core HS256 JWT auth, production viewport lock, secret redaction, LLM JSON/stream parsers, reasoning/URL resolvers, timeout retries.
