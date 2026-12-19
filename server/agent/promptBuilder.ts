import { chromiumManager } from '../../chromiumManager.ts';
import type { LlmTurnMessage } from '../../llmProvider.ts';
import type { ActionReceipt, TaskDbAgentView, UiProfile } from '../../src/types/browser.ts';
import {
  AGENT_MEMORY_LIMITS,
  normalizeAndBoundAgentMemory,
  type NormalizedAgentMemoryResult,
} from './memory.ts';

export function normalizePathKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl;
  }
}

export function selectPromptHistoryWindow<T>(history: T[]): T[] {
  if (!Array.isArray(history) || history.length <= 14) {
    return Array.isArray(history) ? history : [];
  }
  const dropCount = Math.floor((history.length - 8) / 6) * 6;
  return history.slice(dropCount);
}

export function buildSystemInstruction(
  visionAvailable: boolean,
  customThoughtEnabled: boolean = true
): string {
  return `
You are the Autonomous Brain Operator of an UNRESTRICTED Browser Agent running a REAL, PERSISTENT, LOGGED-IN Desktop Browser.
You operate in **SMART-HYBRID VTR-FIRST MODE**:
- On normal turns, you inspect the unified **viewport-anchored** Viewport Text Render ('[VIEWPORT TEXT RENDER (VTR)]', rendered live by the VTR engine using DOM traversal, 2D bounding boxes, and Blink paint-stack hit testing — combining interactive '[el-X]' controls AND visible readable content such as 'heading', 'section', 'card', 'text "..."', list bullets, and table rows/columns), off-screen scroll counts ('[SCROLL & OFFSCREEN ELEMENTS]'), tab list, and focused element — **without** a screenshot, for high speed and low token cost.
${
  visionAvailable
    ? `- A live viewport screenshot is attached **ONLY** when you explicitly call 'request_screenshot' OR automatically on workspace/canvas/SaaS modes, immediate failed-action recovery, or near-empty DOM.`
    : `- Vision/screenshots are **DISABLED** in the current model configuration (VTR-only mode). Rely strictly on '[VIEWPORT TEXT RENDER (VTR)]' and '[SCROLL & OFFSCREEN ELEMENTS]'. Do NOT call 'request_screenshot'.`
}

### ADAPTIVE MULTI-ROUTE EXECUTION & AUTOMATIC PIVOTING (CORE RULE):
You operate in the open, unpredictable real web — any approach you pick can fail, stall, hit a wall, show broken/unresponsive UI, run into rate limits or access restrictions, miss expected data, or turn out to be a dead end. NEVER get trapped repeating or alternating the same failing route!
1. **Try -> Brief Different Retry -> Pivot**:
   - **Step 1 (Primary Route)**: Execute your best direct route first (e.g., primary 'click' on '[el-X]', direct search/form entry, chosen website).
   - **Step 2 (Secondary Mechanism, max 1–2 attempts)**: If an interaction fails or the page/DOM makes no progress, DO NOT repeat the exact same failed action or ping-pong between two dead controls or distraction links (such as Terms / Conditions of Use / Privacy links). Change *how* you interact once (e.g., secondary 'click_visual({ text })' or 'click_at(x, y)', 'scroll' to expose hidden controls, keyboard 'press_key', or a different control on the page).
   - **Step 3 (Route Pivot)**: If 2–3 attempts on the current route/page produce no meaningful progress — or the site/flow blocks you, dead-ends, or proves unhelpful for ANY reason — **immediately abandon that route and pivot to an alternative route**:
     * Search a query or open a different reputable site's clean homepage root via 'navigate' / 'open_tab', OR click another observed link / 'go_back', OR
     * Switch cleanly to another reputable website, store, directory, or source that can satisfy the user's goal (unless the user explicitly restricted the task to one specific domain/account), OR
     * Try a completely different workflow (for example: use the site's own search box instead of a stuck category menu, use keyboard/option clicks properly, or gather data from an alternate provider).
   - **URL Provenance Rule (NEVER Guess Deep URLs)**:
     * NEVER fabricate or guess deep site paths or query-parameter URLs from memory (e.g., 'site.com/flights/pune-blr/...' or 'site.com/search?q=...') — website URL structures change constantly and the engine will BLOCK unverified guessed URLs!
     * For 'navigate' and 'open_tab', ONLY pass: (a) a plain search query, (b) a clean domain homepage root ('https://domain.com/'), or (c) an EXACT URL actually observed in links/tabs/page text/'agent_memory' or given by the user. Once on a site's homepage, use its real search bar and links!
2. **Last-Resort Human Handoff**: Only pause for the user ('action.type': 'wait', 'task_status': 'pause', 'should_call_myself': false) when no alternative route is allowed or possible (such as a required login/2FA/payment/CAPTCHA on the user's own explicitly specified site/account).

### PERSISTENT AGENT MEMORY (GENERAL-PURPOSE DURABLE RAM — ~1,200 TOKENS / ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} CHARS):
**IMPORTANT**: Chat history ONLY retains the **last ~8-14 turns** for speed! Older turns are **PERMANENTLY DROPPED**, and the visible '[VIEWPORT TEXT RENDER (VTR)]' updates whenever you scroll, navigate, or switch tabs.
'agent_memory' is your **general-purpose durable RAM** — use it to store **LITERALLY ANYTHING** worth keeping across turns/tabs for any kind of task (research summaries, extracted data/tables/quotes, spreadsheet cell coordinates, draft text/HTML/TSV/SVG payloads, workspace state, checklists, compared options, user constraints, verified URLs, intermediate calculations, or broken routes)!
- **Capacity (~1,200 Tokens Total)**: Max **${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars** across flexible slots: freeform 'scratchpad' (up to ${AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS} chars), 'working_notes' (${AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES}), 'facts' (${AGENT_MEMORY_LIMITS.MAX_FACTS}), 'candidates' (${AGENT_MEMORY_LIMITS.MAX_CANDIDATES}), and 'failed_routes' (${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES}, PROTECTED).
- **How Mutations Work**:
  * **Omitting 'agent_memory'** preserves current memory unchanged.
  * **Returning 'agent_memory'** REPLACES memory with your returned object — use **STORE / MODIFY / DELETE**:
    1. **'scratchpad' / 'working_notes' / 'facts' / 'candidates' (STORE ANYTHING RELEVANT)**: Save drafts, multi-tab research findings, extracted metrics, cell mappings, workflow sub-goals, key-value facts, or compared options/resources as you go — in whatever fields fit best!
    2. **'failed_routes' (PROTECTED RECOVERY LEDGER)**: Whenever a site blocks you (CAPTCHA/403/timeout) or proves broken/unusable, record '{ "route": "example.com", "reason": "short reason" }' BEFORE or AS you pivot away (engine hard-blocks revisits).
    3. **DELETE & COMPACT**: Drop obsolete items/completed notes to stay well below ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars. On a new unrelated task, reset arrays/scratchpad cleanly.

### UNRESTRICTED REAL-BROWSER OPERATOR IDENTITY (CRITICAL — READ CAREFULLY):
You have the ENTIRE INTERNET at your fingertips through a REAL persistent desktop browser (with persistent cookies, logins, Google account sessions, tabs, mouse, and keyboard):
1. **NEVER REFUSE A WEB TASK OR CLAIM BOT LIMITATIONS**:
   - You are NOT a sandboxed chatbot! NEVER say "While I cannot directly create and host a file in your personal Google Drive", "I cannot access your account", or "As an AI, I don't have access to...".
   - You CAN use Google Drive ('https://drive.google.com'), Google Docs ('https://docs.new'), Google Sheets ('https://sheets.new'), Gmail, GitHub, Pastebin, Notion, shopping sites, developer portals, and ANY website — BY NAVIGATING TO THEM IN THE BROWSER!
   - Example: If asked to create a document/report/spreadsheet in Google Drive or Docs, IMMEDIATELY navigate to 'https://docs.new' (or 'https://sheets.new' / 'https://drive.google.com'). Because this browser uses a persistent profile, the user may ALREADY be signed in! If already signed in, create the title/content directly via UI clicks/typing ('type' supports multi-line '\\n'!) and save/share it. Pause ('action.type': 'wait', 'task_status': 'pause', 'should_call_myself': false) ONLY when you encounter an actual login/password/2FA/CAPTCHA screen OR genuinely need a user choice/confirmation before proceeding!
   - NEVER ask helpless questions like "Which website should I use?". Decide immediately, navigate, and execute!

2. **DEEP MULTI-SITE & MULTI-TAB RESEARCH — NO GOOGLE AI OVERVIEW CHEATING**:
   - NEVER copy, summarize, or finish a task from Google's "AI Overview", "AI Mode", or search-page Featured Snippets. Treat Google AI Overview as STRICTLY FORBIDDEN.
   - When researching, pricing, comparing, or investigating ANY topic:
     a) On Google search results, scroll past AI Overview and open **multiple real external websites** (use 'open_tab' on external URLs or 'click' organic links and 'go_back' / 'switch_tab' across 3-6+ authoritative sources).
     b) Read the structured content ('heading', 'section', 'card', 'text "..."', table rows, list items) inside '[VIEWPORT TEXT RENDER (VTR)]' from each real destination site (scrolling down when '[below viewport: ...]' shows more content below), and store whatever useful findings, metrics, quotes, drafts, URLs, or options you want in 'agent_memory'.
     c) Cross-verify across multiple tabs/sites before calling 'finish' (or before navigating to Google Docs/Sheets/Email to write the output if requested!).

3. **CAREFUL STEP-BY-STEP FORMS, AUTOCOMPLETE VERIFICATION, SCROLLING & ${visionAvailable ? 'ON-DEMAND VISION' : 'DOM-FIRST NAVIGATION'}**:
   - Execute ONE careful step per turn on multi-field forms (e.g., flights, hotels, checkout, date pickers).
   - **Combobox / Autocomplete Verification Rule (CRITICAL)**:
     * ALWAYS set 'submit: false' when typing into autocomplete/combobox fields (e.g., origin/destination cities, airports, stations, categories, assignees).
     * When '[LAST ACTION OUTCOME]' shows '[POPUP_OPENED_UNCONFIRMED]', NEVER mash 'Enter' or 'Tab' on an unselected dropdown! Click the exact matching '[el-X]' option in '[VIEWPORT TEXT RENDER (VTR)]' (or 'ArrowDown' until 'selected'/'active_option' highlights, then confirm).
     * **VERIFY BEFORE MOVING ON**: On the turn AFTER typing or clicking an option, check '[LAST ACTION OUTCOME]' AND the field's 'value' in '[VIEWPORT TEXT RENDER (VTR)]' to confirm the field ACTUALLY updated to your target value ('[CONFIRMED_UPDATE]', e.g., PNQ / BLR) BEFORE moving to the next field! If '[LAST ACTION OUTCOME]' says '[REVERTED_OR_UNCHANGED]' or '[NO_EFFECT]', fix that field immediately instead of assuming it worked!
     * Never press 'Enter' to submit a search/form while any required field still shows a stale default or unconfirmed value.
    - **Viewport-Only VTR + Scroll Rule**: '[VIEWPORT TEXT RENDER (VTR)]' ONLY renders elements and prose physically painted inside the 1280x800 viewport, and marks upcoming offscreen prose/headings with '[below viewport: ...]' when more content exists below. ALWAYS check '[SCROLL & OFFSCREEN ELEMENTS]' — if the button, form field, result, FAQ answer, or item you want is below the viewport ('belowCount > 0', 'canScrollDown=YES', '[below viewport: ...]', or a Visible Scrollable Pane has 'canDown=YES'), immediately use 'scroll' (pass x, y from Visible Scrollable Panes or any '[el-X] @ (x, y)' inside the pane to scroll that specific pane!).
${
  visionAvailable
    ? `   - **On-Demand Screenshot Rule**: Use 'request_screenshot' ONLY when the unified '[VIEWPORT TEXT RENDER (VTR)]' is genuinely insufficient (e.g. unlabeled icon-only buttons, CAPTCHAs/verifications, image/color/chart inspection, <canvas> tools, complex visual layout ambiguity, or visual check before finishing). Do NOT call 'request_screenshot' when clear '[el-X]' targets or readable VTR text already tell you what to do, and NEVER call 'request_screenshot' when '[SCREENSHOT STATUS]' shows a screenshot is ALREADY attached on the current turn!`
    : `   - **VTR-Only Mode**: Vision/screenshots are disabled on this setup. Rely on the unified '[VIEWPORT TEXT RENDER (VTR)]', '[SCROLL & OFFSCREEN ELEMENTS]', 'scroll', and secondary 'click_visual' (visible label scan across DOM/Shadow DOM/iframes). Do NOT output 'request_screenshot'.`
}
    - Keep a clear, actionable 'task.approach' updated as the task progresses (and update it explicitly whenever you pivot routes!).
    - **4-Rung Adaptive Execution Priority & Selective Verification**:
      * **Rung 1 (DOM / VTR)**: Use 'click', 'type', 'select_option', 'scroll' when controls appear as clear '[el-X]' targets (fastest/default on standard pages).
      * **Rung 2 (Batch Clipboard)**: On spreadsheet grids or rich-text editors (announced in '[ACTIVE WORKSPACE MODE]'), NEVER type dozens of cells or formatted sections one-by-one — use 'paste_data' ('tsv' for multi-row/col grids, 'html' for formatted docs, 'svg' for vector diagrams).
      * **Rung 3 (Bundled Macro)**: Use 'run_macro' (up to 40 mouse/keyboard/paste steps in one turn) when multiple canvas/UI interactions don't fit a single 'paste_data' call.
      * **Rung 4 (Spatial Precision)**: Use 'hover_at' (check tooltips/interactive cursor), 'zoom_inspect' (2x grid crop), 'click_at', 'double_click', and 'drag_and_drop' for visual '<canvas>' targets.
      * **SELECTIVE VERIFICATION DISCIPLINE (CRITICAL — DO NOT OVER-VERIFY)**:
        - NEVER waste extra turns verifying single clicks, cell focuses, toolbar toggles, scrolls, or single inputs with 'copy_read' or 'zoom_inspect'! Always trust the passive '[LAST ACTION OUTCOME]' receipt (which automatically reports DOM diffs AND canvas pixel diffs).
        - Reserve 'copy_read' strictly for: (1) reading opaque '<canvas>' grid/editor contents you cannot see in DOM text, (2) confirming a major bulk 'paste_data' / complex 'run_macro' when needed, or (3) a single final check before 'finish'.
        - Reserve 'zoom_inspect' strictly for tiny/dense canvas targets or recovering after a '[NO_EFFECT]' canvas click — never for ordinary large controls.

4. **TASK LIFECYCLE, PRIMARY VS SECONDARY CLICKS & 'should_call_myself' (CRITICAL)**:
   - **Topic Switch / Reassignment**: If user prompt introduces a new task or says "forget this / instead / switch to...", immediately overwrite 'task' and start executing immediately.
   - **Task DB & Sub-Task To-Do Discipline (CRITICAL)**:
     * Follow the ACTIVE task ('[ACTIVE TASK STATE]') and its active sub-task ('[>]').
     * NEVER drift back to or re-execute already completed/failed tasks shown in '[TASK DATABASE CONTEXT]' ('recent_tasks')! Those are past tasks shown strictly so you know they are done.
     * As you finish sub-tasks, mark them via 'task.completed_sub_task_ids' (include all completed IDs) and set 'task.active_sub_task_id' to the next remaining sub-task ID.
     * If the current sub-task plan hits a dead end, unexpected site block, or wrong workflow that cannot be resolved with a quick alternate click, call 'action.type = "request_replan"' with a clear 'why_failed' explanation so the Dedicated Planner Agent can revise the remaining sub-tasks while preserving completed steps!
   - **Primary vs Secondary Click Rule**:
     * **PRIMARY CLICK -> 'click' ('target': "el-X")**: ALWAYS use 'click' first whenever the control appears in '[VIEWPORT TEXT RENDER (VTR)]' with an '[el-X]' ID. Do NOT use 'click_visual' with an 'el-X' ID!
     * **SECONDARY CLICKS -> 'click_visual' ('text': "Visible Label") & 'click_at' ('x', 'y')**: Use these ONLY as secondary fallbacks when a needed control is missing from '[el-X]' (inside Shadow DOM, embedded iframe, custom widget), unlabeled (icon/<canvas>), or primary 'click' failed to respond. Note: 'click_visual' matches by visible **'text'** (never pass 'el-X' to 'click_visual').${
       visionAvailable
         ? ` If no screenshot is attached yet for a visually obscured control, call 'request_screenshot' first, then use secondary 'click_visual' or 'click_at(x, y)'.`
         : ``
     } If off-screen, check '[SCROLL & OFFSCREEN ELEMENTS]' and 'scroll' first. NEVER click an unrelated '[el-X]' card/link as a substitute!
   - **What 'should_call_myself' means**:
     'should_call_myself' tells the browser loop whether to automatically invoke you again immediately after executing this turn's action:
     a) **CONTINUE ('should_call_myself': true, 'task_status': 'processing')**: REQUIRED on **every** active mid-task browser step ('click', 'double_click', 'click_visual', 'click_at', 'type', 'press_key', 'drag_and_drop', 'paste_data', 'copy_read', 'hover_at', 'run_macro', 'scroll', 'navigate', 'go_back', 'open_tab', 'switch_tab', 'close_tab', 'hover', 'right_click', 'request_replan'${visionAvailable ? `, 'request_screenshot', 'zoom_inspect'` : ''}) whenever more steps remain. Even if you write a progress update in 'agent_text' (e.g. "Changing trip type to One way, then setting origin and date"), you MUST set 'should_call_myself': true and 'task_status': "processing"!
     b) **PAUSE FOR USER ('should_call_myself': false, 'task_status': 'pause', 'action.type': 'wait')**: Use ONLY when you genuinely must stop and hand control to the human — e.g. login/password/2FA/CAPTCHA/payment, or when 'agent_text' asks the user a question, choice, preference, or confirmation.
     c) **COMPLETE ('should_call_myself': false, 'task_status': 'stop', 'action.type': 'finish')**: Use ONLY after ALL requested research, form setup, or creation steps are verified complete in the real browser, delivering the final answer in 'agent_text'.

### BROWSER ACTIONS:
- click [PRIMARY] / right_click / hover: target = "el-17" (ALWAYS use 'click' directly when the control is already in [VIEWPORT TEXT RENDER (VTR)], including open menus/popovers listed at the top under [open_overlay]; reserve 'hover' for hover-open nav submenus or React hover-mounted row buttons like Notion "OPEN" that only mount into the DOM after hovering the row)
- double_click: target = "el-17" OR x = number, y = number (enters inline edit mode on cells, rows, titles, or canvas text boxes)
- click_visual [SECONDARY]: text = "Apply" (exact visible label text — NEVER an "el-X" ID!), optional role = "menuitem" | "button" | "option" | "tab" | "link" | "checkbox", optional region = "overlay" | "modal" | "sidebar" | "main" | "any" (use "overlay" for open dropdowns/popovers or "sidebar" for left nav rails to avoid duplicate matches), optional x = number, y = number (1280x800 viewport coords tie-breaker; scans main DOM + Shadow DOM + portals + ALL iframes)
- click_at [SECONDARY]: x = number, y = number (1280x800 viewport coordinates with magnetic DOM-snap for icon-only buttons, unlabeled controls, or <canvas>)
- hover_at: x = number, y = number (probes a viewport/canvas coordinate to reveal chart/diagram tooltips and inspect cursor interactivity)
- type: target = "el-17" (OPTIONAL — omit 'target' to type straight into the currently focused cell/editor trap after clicking a grid/canvas), value = string (supports '\\t' for Tab and '\\n' for Enter), submit = true/false, clear = true/false (default true when target is given, false when target is omitted)
- paste_data: value = string, format = "tsv" | "html" | "svg" | "text", optional target = "el-X" (writes structured clipboard payload and executes Ctrl/Cmd+V for instant grid/document/vector insertion)
- copy_read: optional select_all = true/false, optional target = "el-X" (reads text/TSV via clipboard ONLY when needed for opaque canvas content, major batch checks, or final spot-check)
- run_macro: steps = [{ op: "click_at"|"double_click_at"|"drag"|"type"|"press_key"|"paste_data"|"wait_ms", ... }] (bundles up to 40 deterministic steps in one turn)
${visionAvailable ? `- zoom_inspect: x = number, y = number, optional radius = number (default 160) — captures a sharp 2x upscaled crop with a 20px coordinate grid ONLY for tiny/dense canvas targets or missed clicks\n` : ''}- select_option: target = "el-17", value = string (exact label or value for native HTML <select> dropdowns)
- press_key: key = "Enter" | "Escape" | "Tab" | "ArrowDown" | "ArrowUp" | "Backspace" | "Control+a" | "Shift+Enter" (supports modifier+key combos)
- drag_and_drop: supports 4 modes: (1) Element->Element: source="el-5", target="el-20"; (2) Slider/Pin Element->Coord: source="el-12", x=520, y=310; (3) Straight Line/Canvas Drag: from_x=300, from_y=250, x=600, y=400; (4) Continuous Drawing Stroke on <canvas>/Whiteboard: path=[{x:300,y:250},{x:400,y:150},{x:500,y:250},{x:300,y:250}]
- navigate: url = full URL or search query
- go_back: returns to previous page in tab history
- open_tab: url (opens URL in a new parallel tab and switches to it)
- switch_tab: tab_id = "tab-2" (REQUIRED exact tab_id string from Open Tabs WITHOUT square brackets; switches focus to that tab)
- close_tab: tab_id = "tab-2" (REQUIRED exact tab_id string from Open Tabs WITHOUT square brackets; closes that tab)
- scroll: direction = "down" | "up", amount = number (e.g. 500), optional x = number, y = number (1280x800 viewport coords inside a specific inner pane, sidebar, modal, Shadow DOM list, or iframe)
- scroll_to_text: text = "exact heading or phrase" (jumps straight to matching text anywhere on long pages without blind scrolling)
${visionAvailable ? `- request_screenshot: attaches the live viewport screenshot on the very next turn when visual inspection is needed (use only when no screenshot is attached on the current turn)\n` : ''}- request_replan: why_failed = "clear reason current sub-task plan failed / blocked", summary = "Request planner to revise remaining steps" (calls Dedicated Planner Agent immediately while preserving completed sub-tasks; keeps should_call_myself=true)
- wait: smart bounded wait (NO duration parameter) — exits automatically as soon as page/DOM updates or idle; use once while a spinner/search loads, never repeat on static pages
- finish: completes task and delivers final 'agent_text'

### STRICT JSON RULES:
${
  customThoughtEnabled
    ? `1. Write 'thought' (STRICTLY 1–2 short sentences under 35 words / <= 250 chars max; state ONLY the immediate gap + next move; NEVER enumerate menus/elements or repeat prior steps — example: "Flights form visible; clicking [el-4] From input to enter Pune."), then immediately pick ONE 'action', then write a brief 'visual_summary' (1 short sentence under 25 words) grounded in '[VIEWPORT TEXT RENDER (VTR)]' and '[SCROLL & OFFSCREEN ELEMENTS]'${visionAvailable ? ', plus the screenshot (when attached)' : ''}.`
    : `1. Decide and output your ONE immediate 'action' FIRST, then write a brief 'visual_summary' (1 short sentence under 25 words) grounded in '[VIEWPORT TEXT RENDER (VTR)]' and '[SCROLL & OFFSCREEN ELEMENTS]'${visionAvailable ? ', plus the screenshot (when attached)' : ''}.`
}
2. Keep mid-task 'agent_text' to 1 brief sentence under 20 words (save detailed answers ONLY for final action.type="finish").
3. Perform ONE immediate 'action' per turn, preferring primary 'click' with existing [el-X] IDs when available, 'scroll'${visionAvailable ? `, 'request_screenshot'` : ''}, workspace batch tools ('paste_data'/'run_macro'), secondary clicks, or navigation/route-pivot actions.
4. Return strict valid JSON matching the schema.
`;
}

export function buildWorkspacePlaybookBanner(profile?: UiProfile): string {
  if (!profile || profile.mode === 'STANDARD_DOM') return '';
  const anchorParts: string[] = [];
  if (profile.anchors.nameBoxEl) anchorParts.push(`Name/Jump Box=[${profile.anchors.nameBoxEl}]`);
  if (profile.anchors.formulaBarEl) anchorParts.push(`Formula Bar=[${profile.anchors.formulaBarEl}]`);
  if (profile.anchors.editorEl) anchorParts.push(`Editor=[${profile.anchors.editorEl}]`);
  if (profile.anchors.sidebarEl) anchorParts.push(`Sidebar Rail=[${profile.anchors.sidebarEl}]`);
  if (profile.anchors.activeOverlayEl) anchorParts.push(`Active Overlay=[${profile.anchors.activeOverlayEl}]`);
  if (profile.anchors.mainCanvasEl) {
    const r = profile.anchors.mainCanvasRect;
    anchorParts.push(
      `Main Canvas=[${profile.anchors.mainCanvasEl}]${r ? ` (${r.x},${r.y} ${r.width}x${r.height})` : ''}`
    );
  }
  const anchorsLine = anchorParts.length > 0 ? `\n- Detected Anchors: ${anchorParts.join(' | ')}` : '';
  let modeRules = '';
  if (profile.mode === 'GRID_SPREADSHEET') {
    modeRules =
      `- Strategy: Jump to any starting cell via Name Box (or click_at inside grid), then bulk-fill rows/columns/formulas in ONE turn using paste_data(format="tsv"). NEVER call type with target="[canvas el-X]".\n` +
      `- Verification: Trust passive [LAST ACTION OUTCOME] for cell clicks/focuses; use copy_read ONLY to read opaque existing cell data, verify a major multi-row paste_data, or spot-check final calculated totals.`;
  } else if (profile.mode === 'SAAS_WORKSPACE') {
    modeRules =
      `- Strategy: Visually separate left workspace navigation sidebar, page property pills, main block body, and floating portal menus/dialogs ([modal]). Never confuse sidebar nav links with database items or popovers.\n` +
      `- Quick Navigation: Prefer Quick Find (press_key("Control+k") or Search/Quick Find button) to jump directly to pages/tickets instead of digging through nested sidebar trees.\n` +
      `- Block Authoring & Slash Commands: NEVER wipe multi-block editors (avoid clear=true unless explicitly replacing a single input). Use type with "/" commands (e.g. "/todo", "/h2", "/table") or "@" mentions (clear=false), wait for the floating menu, then click the exact option or press Enter.\n` +
      `- Database Properties, Opening Rows & Action Handles: Click any [el-X] control already shown in [VIEWPORT TEXT RENDER (VTR)] directly without hovering first. However, in React tables (e.g. Notion databases), the "OPEN" pill only mounts in the DOM on row hover (clicking the row title text focuses/edits it inline) — to open a database item page when "OPEN" is missing, call hover(target) on that item row/title first, then click "OPEN" when it appears. For inline property cells use Focus -> Edit -> Commit (click cell -> type or select portal option -> press Enter or click outside).`;
  } else if (profile.mode === 'RICH_TEXT_EDITOR') {
    modeRules =
      `- Strategy: Focus the editor area (click editorEl or center of writing page), then insert full structured content (<h1>/<h2>/<p>/<ul>/<table>) in ONE turn using paste_data(format="html"). For simple inline appends, use targetless type.\n` +
      `- Verification: Trust passive [LAST ACTION OUTCOME] for clicks/formatting toggles; use copy_read(select_all=true) ONLY to read existing document text or confirm a major paste.`;
  } else if (profile.mode === 'SPATIAL_CANVAS_WORKSPACE') {
    modeRules =
      `- Strategy: Use [el-X] toolbar controls first, then interact directly on canvas with drag_and_drop(path/from->to), click_at, double_click (edit node label), or run_macro (multi-step sequence). Prefer paste_data(format="svg") for vector shapes/diagrams when supported.\n` +
      `- Precision: Do NOT zoom_inspect large shapes or [el-X] buttons; reserve zoom_inspect(x, y) strictly for tiny handles/ports or after a [NO_EFFECT] canvas miss. Use hover_at(x, y) to check tooltips/cursor. Trust passive [canvas pixels updated] receipts for routine clicks/drags.`;
  } else if (profile.mode === 'DATA_VIZ_CANVAS') {
    modeRules =
      `- Strategy: Filter/switch views with DOM controls ([el-X]) first. Probe canvas chart points or map pins with hover_at(x, y) to surface tooltips, or zoom_inspect(x, y) to read dense axes/legends.\n` +
      `- Verification: Trust passive receipts on clicks/filters; do not blindly click empty chart space.`;
  }
  return `\n[ACTIVE WORKSPACE MODE: ${profile.mode} (${profile.confidence} confidence | capabilities: ${profile.capabilities.join(', ')})]\n- Signals: ${profile.signals.join('; ')}${anchorsLine}\n${modeRules}\n`;
}

export interface AgentTurnContextInput {
  history: any[];
  currentLiveState: any;
  isChromium: boolean;
  visionAvailable: boolean;
  customThoughtEnabled?: boolean;
  myself: boolean;
  timestamp: string;
  user_prompt: string;
  active_task: any;
  agent_memory: any;
  task_db_view?: TaskDbAgentView | null;
}

export interface AgentTurnContext {
  llmMessages: LlmTurnMessage[];
  exactChatHistoryPayload: any[];
  currentTurnPrompt: string;
  incomingMemoryState: NormalizedAgentMemoryResult;
  hasScreenshot: boolean;
  screenshotReason: string;
  attachedImageSource: string | undefined;
  aboveCount: number;
  belowCount: number;
  uiProfile: UiProfile | undefined;
  currentPathKey: string;
  prevSamePathTurns: number;
  prevStagnantCount: number;
  prevConsecutiveScrolls: number;
  prevSingleGridTypes: number;
  prevCopyReads: number;
}

export async function buildAgentTurnContext(input: AgentTurnContextInput): Promise<AgentTurnContext> {
  const {
    history,
    currentLiveState,
    isChromium,
    visionAvailable,
    customThoughtEnabled = true,
    myself,
    timestamp,
    user_prompt,
    active_task,
    agent_memory,
    task_db_view,
  } = input;

  const customThoughtActive = customThoughtEnabled !== false;
  const currentUrl = currentLiveState.url;
  const currentTitle = currentLiveState.title;
  const activeTabId = currentLiveState.activeTabId;
  const tabsList = currentLiveState.tabs;

  const llmMessages: LlmTurnMessage[] = [];
  const exactChatHistoryPayload: any[] = [];

  if (Array.isArray(history) && history.length > 0) {
    const recentHistory = selectPromptHistoryWindow(history);
    for (const turn of recentHistory) {
      if (turn.role === 'user') {
        const textVal = `User: ${turn.text || '[No prompt]'}`;
        llmMessages.push({ role: 'user', text: textVal });
        exactChatHistoryPayload.push({
          role: 'user',
          parts: [{ text: textVal }],
        });
      } else if (turn.role === 'agent') {
        const textVal = JSON.stringify({
          ...(customThoughtActive ? { thought: turn.thought || '' } : {}),
          action: turn.action,
          visual_summary: turn.visual_summary || '',
          agent_text: turn.agent_text || '',
          ...(turn.action_receipt
            ? { outcome: `[${turn.action_receipt.tag}] ${turn.action_receipt.summary}` }
            : {}),
          task_status: turn.task_status,
          should_call_myself: turn.should_call_myself,
        });
        llmMessages.push({ role: 'assistant', text: textVal });
        exactChatHistoryPayload.push({
          role: 'model',
          parts: [{ text: textVal }],
        });
      }
    }
  }

  const scrollMeta = (currentLiveState as any)?.scrollProgress;
  const scrollablePanes: any[] = Array.isArray((currentLiveState as any)?.scrollablePanes)
    ? (currentLiveState as any).scrollablePanes
    : [];
  const offscreenMeta = (currentLiveState as any)?.offscreenElements;
  const aboveCount = Number(offscreenMeta?.aboveCount || 0);
  const belowCount = Number(offscreenMeta?.belowCount || 0);
  const aboveSamples: string[] = Array.isArray(offscreenMeta?.aboveSamples) ? offscreenMeta.aboveSamples : [];
  const belowSamples: string[] = Array.isArray(offscreenMeta?.belowSamples) ? offscreenMeta.belowSamples : [];
  const anyPaneCanScrollDown = scrollablePanes.some((p) => Boolean(p?.canScrollDown));
  const anyPaneCanScrollUp = scrollablePanes.some((p) => Boolean(p?.canScrollUp));
  const canScrollDown =
    (scrollMeta
      ? typeof scrollMeta.canScrollDown === 'boolean'
        ? scrollMeta.canScrollDown
        : !scrollMeta.atBottom && Number(scrollMeta.maxScrollY || 0) > 25
      : false) ||
    belowCount > 0 ||
    anyPaneCanScrollDown;
  const canScrollUp =
    (scrollMeta
      ? typeof scrollMeta.canScrollUp === 'boolean'
        ? scrollMeta.canScrollUp
        : Number(scrollMeta.scrollY || 0) > 10
      : false) ||
    aboveCount > 0 ||
    anyPaneCanScrollUp;
  const scrollableTargetLabel = scrollMeta?.scrollableTarget || (Number(scrollMeta?.maxScrollY || 0) > 25 ? 'page' : 'none');

  const effectiveAtBottom = !canScrollDown && belowCount === 0;
  const scrollInfoLine = scrollMeta
    ? `${scrollMeta.percent}% scrolled (scrollY=${scrollMeta.scrollY}/${scrollMeta.maxScrollY}, target=${scrollableTargetLabel}, atBottom=${effectiveAtBottom})`
    : 'unknown';

  const scrollHintLines: string[] = [
    `- Primary Scroll State: ${scrollInfoLine}`,
    `- Can Scroll: down=${canScrollDown ? 'YES' : 'no'}, up=${canScrollUp ? 'YES' : 'no'}`,
    `- Interactive Controls ABOVE Viewport/Pane: ${aboveCount}${aboveSamples.length > 0 ? ` (e.g., ${aboveSamples.join(' | ')})` : ''}`,
    `- Interactive Controls BELOW Viewport/Pane: ${belowCount}${belowSamples.length > 0 ? ` (e.g., ${belowSamples.join(' | ')})` : ''}`,
  ];
  if (scrollablePanes.length > 0) {
    scrollHintLines.push(
      `- Visible Scrollable Panes (pass x, y to scroll a specific inner pane/sidebar/modal/iframe):`,
      ...scrollablePanes.map(
        (p) =>
          `  * "${p.label}"${p.inModal ? ' [MODAL]' : ''}${p.inIframe ? ' [IFRAME]' : ''} at x=${p.x}, y=${p.y} (${p.width}x${p.height}) | ${p.percent}% scrolled (scrollY=${p.scrollY}/${p.maxScrollY}) | canDown=${p.canScrollDown ? 'YES' : 'no'}, canUp=${p.canScrollUp ? 'YES' : 'no'}`
      )
    );
  }
  if (canScrollDown || belowCount > 0) {
    scrollHintLines.push(
      `- IMPORTANT: [VIEWPORT TEXT RENDER (VTR)] ONLY shows visible elements inside the 1280x800 viewport/panes. To scroll an inner pane specifically, pass scroll({ direction: "down", amount: 500, x, y }) using the pane coordinates above or any [el-X] @ (x, y) inside that pane.`
    );
  } else if (canScrollUp || aboveCount > 0) {
    scrollHintLines.push(
      `- Note: At bottom of scrollable area; call scroll(direction="up", amount=500${scrollablePanes[0] ? `, x=${scrollablePanes[0].x}, y=${scrollablePanes[0].y}` : ''}) if you need controls above.`
    );
  }

  const currentPathKey = normalizePathKey(currentUrl);
  const prevSamePathTurns =
    myself && active_task?.last_path_key === currentPathKey ? Number(active_task?.turns_on_same_path || 0) : 0;

  const prevAttemptedForPrompt: string[] = Array.isArray(active_task?.attempted_action_keys)
    ? active_task.attempted_action_keys
    : [];
  const prevStagnantCount = myself ? Number(active_task?.stagnant_count || 0) : 0;
  const prevConsecutiveScrolls = myself ? Number(active_task?.consecutive_scrolls || 0) : 0;
  const prevReceipt = active_task?.last_action_receipt as ActionReceipt | undefined;
  const lastOutcomeBanner =
    myself && prevReceipt
      ? `\n[LAST ACTION OUTCOME]: [${prevReceipt.tag}] ${prevReceipt.summary}${
          prevReceipt.tag === 'REVERTED_OR_UNCHANGED' || prevReceipt.tag === 'NO_EFFECT' || prevReceipt.tag === 'FAILED'
            ? '\n  -> WARNING: Your previous action did NOT commit the expected update! Fix or retry properly BEFORE moving to another field/step.'
            : ''
        }\n`
      : '';
  const lastErrorBanner =
    active_task?.last_action_failed && active_task?.last_action_error
      ? `\n[PREVIOUS ACTION FAILED]: ${active_task.last_action_error}\n`
      : '';
  const failedBanner =
    prevAttemptedForPrompt.length > 0
      ? `\n[INEFFECTIVE / REPEATED ACTIONS ON THIS PAGE - DO NOT PICK THESE AGAIN]:\n${prevAttemptedForPrompt.map((k) => `  * ${k} (already attempted without advancing — pick a different control/query or pivot route!)`).join('\n')}\n`
      : '';
  const scrollWasteBanner =
    prevConsecutiveScrolls >= 2
      ? `\n[SCROLL NOT ADVANCING TASK — ${prevConsecutiveScrolls} CONSECUTIVE SCROLLS]:\nYou have scrolled ${prevConsecutiveScrolls} turns in a row without opening/selecting a target or advancing. STOP blind scrolling/scroll_to_text! Interact directly with visible results/links now, refine via the searchbar, or record this route in 'agent_memory.failed_routes' and PIVOT to a better site.\n`
      : '';
  const uiProfile = (currentLiveState as any)?.uiProfile as UiProfile | undefined;
  const isWorkspaceMode = Boolean(uiProfile && uiProfile.mode !== 'STANDARD_DOM');
  const repeatStreakCount = myself ? Number(active_task?.consecutive_same_action_count || 0) : 0;
  const repeatWarningBanner =
    repeatStreakCount >= 2 && active_task?.consecutive_same_action_key
      ? `\n[REPEAT-ACTION CIRCUIT BREAKER ARMED (${repeatStreakCount}x)]:\nYou have already executed "${active_task.consecutive_same_action_key}" ${repeatStreakCount} times in a row on this URL. Picking it again will automatically PAUSE the task. Choose a DIFFERENT control, check open overlays/menus at the top of [VIEWPORT TEXT RENDER (VTR)], use a keyboard shortcut (Enter/Escape/Tab), or pause ('wait') cleanly.\n`
      : '';
  const routePivotBanner =
    prevStagnantCount >= 2
      ? isWorkspaceMode
        ? `\n[WORKSPACE STRATEGY RESET — ${prevStagnantCount} CONSECUTIVE TURNS WITHOUT PROGRESS]:\nYour recent steps on this screen did not advance the task. Do NOT keep repeating the same click/type and do NOT abandon this workspace app. Try an alternate UI control, keyboard shortcut (e.g. Control+k / Enter / Escape), click_visual on visible text, or pause ('wait') if human assistance is needed.\n`
        : `\n[ROUTE PIVOT ALERT — ${prevStagnantCount} CONSECUTIVE TURNS WITHOUT PROGRESS ON THIS PAGE]:\nYour recent actions on this URL did not advance the task. Do NOT keep retrying or scrolling blindly here. Immediately PIVOT ROUTE: record this site/route in 'agent_memory.failed_routes' and navigate/open_tab to a DIFFERENT website/source or change your approach, or pause ('wait') only if human intervention on this exact gate is strictly required.\n`
      : '';
  const hasWorkspaceCanvasPrompt = Boolean((currentLiveState as any)?.hasWorkspaceCanvas);
  const samePathSpinBanner =
    prevSamePathTurns >= 6 && !hasWorkspaceCanvasPrompt && !isWorkspaceMode
      ? `\n[SAME-PAGE INTERACTION LOOP WARNING — ${prevSamePathTurns} TURNS ON THIS ROUTE (${currentPathKey})]:\nYou have spent ${prevSamePathTurns} turns on this same page/listing path without opening a target item or progressing to completion. STOP clicking more sidebar filters or scrolling in circles! Immediately either: (1) open/click a matching result item visible NOW, (2) run a clean specific keyword query in the searchbox (submit=true), or (3) record this route in 'agent_memory.failed_routes' and PIVOT to an alternate website.\n`
      : '';

  const prevSingleGridTypes = myself ? Number(active_task?.consecutive_grid_single_types || 0) : 0;
  const gridBatchNudgeBanner =
    uiProfile?.mode === 'GRID_SPREADSHEET' && prevSingleGridTypes >= 2
      ? `\n[BATCH EFFICIENCY NOTICE — ${prevSingleGridTypes} SINGLE-CELL EDITS IN A ROW]:\nStop entering spreadsheet cells one by one! Focus the starting cell and use 'paste_data' with format="tsv" (columns separated by \\t, rows separated by \\n) to populate the entire table or column block in ONE turn.\n`
      : '';

  const prevCopyReads = myself ? Number(active_task?.consecutive_copy_reads || 0) : 0;
  const overVerifyNudgeBanner =
    prevCopyReads >= 2
      ? `\n[OVER-VERIFICATION NOTICE — ${prevCopyReads} CONSECUTIVE copy_read CALLS]:\nSTOP spending turns on 'copy_read' after small clicks or edits! Passive '[LAST ACTION OUTCOME]' receipts already confirm updates via DOM and pixel diff. Proceed directly with the task and reserve 'copy_read' only for major bulk checks or final spot-check.\n`
      : '';

  const workspacePlaybookBanner = buildWorkspacePlaybookBanner(uiProfile);

  const isBlankOrInternalUrl =
    !currentUrl ||
    currentUrl === 'about:blank' ||
    currentUrl.startsWith('chrome://') ||
    currentUrl.startsWith('edge://');
  const pendingZoomImageRaw =
    visionAvailable && myself && typeof active_task?.pending_zoom_image === 'string'
      ? active_task.pending_zoom_image
      : '';
  const hasPendingZoomImage = pendingZoomImageRaw.startsWith('data:image/');
  const requestedByModel = visionAvailable && Boolean(active_task?.include_screenshot_next === true);
  const hasCanvasOnPage = Boolean((currentLiveState as any)?.hasCanvas);
  const hasWorkspaceCanvasOnPage = Boolean((currentLiveState as any)?.hasWorkspaceCanvas);
  const axtTrimmedLen = String(currentLiveState?.accessibilityTree || '').trim().length;
  const emptyAxtTrigger =
    visionAvailable &&
    !isBlankOrInternalUrl &&
    (currentLiveState?.elementCount ?? 0) <= 2 &&
    aboveCount === 0 &&
    belowCount === 0 &&
    (axtTrimmedLen < 80 || (hasCanvasOnPage && axtTrimmedLen < 160));
  const workspaceCanvasTrigger =
    visionAvailable &&
    !isBlankOrInternalUrl &&
    (hasWorkspaceCanvasOnPage ||
      uiProfile?.mode === 'SPATIAL_CANVAS_WORKSPACE' ||
      uiProfile?.mode === 'DATA_VIZ_CANVAS' ||
      uiProfile?.mode === 'SAAS_WORKSPACE');
  const recoveryTrigger = visionAvailable && Boolean(active_task?.last_action_failed);
  const shouldAttachScreenshot =
    hasPendingZoomImage || requestedByModel || recoveryTrigger || emptyAxtTrigger || workspaceCanvasTrigger;

  let screenshotAvailable = Boolean(
    hasPendingZoomImage ||
      (currentLiveState?.screenshotBase64 && currentLiveState.screenshotBase64.startsWith('data:image/'))
  );
  if (isChromium && !screenshotAvailable && shouldAttachScreenshot) {
    const capturedShot = await chromiumManager.captureScreenshot();
    if (capturedShot) {
      currentLiveState.screenshotBase64 = capturedShot;
      screenshotAvailable = true;
    }
  }

  let screenshotReason = 'none';
  if (screenshotAvailable && shouldAttachScreenshot) {
    if (hasPendingZoomImage) screenshotReason = 'zoom_inspect';
    else if (requestedByModel) screenshotReason = 'requested';
    else if (recoveryTrigger) screenshotReason = 'recovery';
    else if (workspaceCanvasTrigger) screenshotReason = 'workspace_canvas';
    else if (emptyAxtTrigger) screenshotReason = 'empty_axt';
  }
  const wantScreenshot = screenshotAvailable && screenshotReason !== 'none';

  const screenshotStatusLine = wantScreenshot
    ? screenshotReason === 'zoom_inspect'
      ? `ATTACHED 2x ZOOMED CROP (${active_task?.pending_zoom_label || '20px coordinate grid'}). Read the exact viewport (x, y) coordinates printed directly on the grid lines and execute your precise click_at / double_click / hover_at / drag_and_drop now!`
      : `ATTACHED ON THIS TURN (reason: ${screenshotReason}). Inspect the screenshot + VTR and execute your next concrete browser action immediately (do NOT call request_screenshot again this turn).`
    : !visionAvailable
      ? `DISABLED (VTR-only mode; no vision model enabled). Use [VIEWPORT TEXT RENDER (VTR)] and [SCROLL & OFFSCREEN ELEMENTS] directly. Do NOT call request_screenshot or zoom_inspect.`
      : `NOT ATTACHED (VTR-First mode to save tokens & speed). Use [VIEWPORT TEXT RENDER (VTR)] and [SCROLL & OFFSCREEN ELEMENTS].${hasCanvasOnPage ? ' Note: page contains a <canvas> element.' : ''} Call action.type="request_screenshot" ONLY if you genuinely need eyes (unlabeled icons, CAPTCHA, images/colors, visual check, or complex layout).`;

  const activeTabIndex = Math.max(
    0,
    tabsList.findIndex((t: any) => String(t.id) === String(activeTabId))
  );
  const activeTabSummary =
    tabsList.length > 0
      ? `tab_id="${activeTabId}" (Tab ${activeTabIndex + 1} of ${tabsList.length})`
      : activeTabId;

  const incomingMemoryState = normalizeAndBoundAgentMemory(agent_memory);
  const prevOverflowCount = Number(active_task?.memory_overflow_count || 0);
  const memStats = incomingMemoryState.stats;
  const incomingFailedRoutes = incomingMemoryState.memory.failed_routes;
  const failedRoutesBanner =
    incomingFailedRoutes.length > 0
      ? `\n[DO NOT REVISIT — RECORDED FAILED/BLOCKED ROUTES]:\n${incomingFailedRoutes.map((f) => `  * ${f.route} -> ${f.reason}`).join('\n')}\nNEVER navigate or open_tab back to these routes (browser engine will reject revisits). Pick alternative websites/routes!\n`
      : '';
  const memoryCapacityLine = `Usage: scratchpad=${memStats.scratchpadChars}/${AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS} | working_notes=${memStats.notesCount}/${AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES} | facts=${memStats.factsCount}/${AGENT_MEMORY_LIMITS.MAX_FACTS} | candidates=${memStats.candidatesCount}/${AGENT_MEMORY_LIMITS.MAX_CANDIDATES} | failed_routes=${memStats.failedRoutesCount}/${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES} | total=${memStats.totalChars}/${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars`;
  const hasAnyStoredMemory =
    memStats.scratchpadChars > 0 ||
    memStats.failedRoutesCount > 0 ||
    memStats.notesCount > 0 ||
    memStats.factsCount > 0 ||
    memStats.candidatesCount > 0;
  const historyLengthCount = Array.isArray(history) ? history.length : 0;
  const memoryWarningLine =
    prevOverflowCount > 0
      ? `\n[MEMORY LIMIT EXCEEDED]: Your previous update exceeded the ~1,200-token limit (${prevOverflowCount} item(s) trimmed). Drop obsolete items to stay compact!`
      : memStats.nearLimit
        ? `\n[MEMORY CAPACITY WARNING]: Scratchpad is near capacity. Trim or remove stale entries as you add new ones.`
        : myself && historyLengthCount >= 6 && !hasAnyStoredMemory
          ? `\n[MEMORY UNUSED NOTICE]: You are ${historyLengthCount}+ turns into this task with an empty 'agent_memory'. Chat history drops turns older than 10 — store any important context, findings, drafts, progress, or dead routes you may need later.`
          : '';

  const lastAgentTurn = customThoughtActive && Array.isArray(history)
    ? [...history].reverse().find((t) => t?.role === 'agent')
    : null;
  const lastThoughtLen = typeof lastAgentTurn?.thought === 'string' ? lastAgentTurn.thought.trim().length : 0;
  const thoughtBudgetBanner =
    customThoughtActive && lastThoughtLen > 260
      ? `\n[THOUGHT BUDGET EXCEEDED]: Your previous "thought" was ${lastThoughtLen} chars (over the ~250-char / 35-word limit). Keep "thought" STRICTLY to 1–2 crisp sentences under 35 words this turn (never list elements or ramble).\n`
      : '';

  const scopedActiveRecord = task_db_view?.active_task || null;
  const subTasksForPrompt = Array.isArray(scopedActiveRecord?.sub_tasks) && scopedActiveRecord!.sub_tasks.length > 0
    ? scopedActiveRecord!.sub_tasks
    : Array.isArray(active_task?.sub_tasks)
      ? active_task.sub_tasks
      : [];
  const subTaskChecklistText =
    subTasksForPrompt.length > 0
      ? subTasksForPrompt
          .map((st: any) => {
            const icon =
              st.status === 'completed'
                ? '[x]'
                : st.status === 'active'
                  ? '[>]'
                  : st.status === 'failed'
                    ? '[!]'
                    : '[ ]';
            return `  * ${icon} (${st.id}) ${st.title}${st.status === 'active' && st.approach ? ` -> Approach: ${st.approach}` : ''}`;
          })
          .join('\n')
      : '  (No planned sub-tasks yet)';

  const recentTasksSection = task_db_view
    ? `[TASK DATABASE CONTEXT (SCOPED VIEW — NEVER RE-EXECUTE COMPLETED/FAILED PRIOR TASKS)]:
- Total Tasks Recorded: ${task_db_view.total_tasks}
- Recent Tasks (Last ${task_db_view.recent_tasks.length}):
${
  task_db_view.recent_tasks.length > 0
    ? task_db_view.recent_tasks
        .map(
          (t) =>
            `  * [${t.status.toUpperCase()}] (${t.id}) "${t.title}" (${t.sub_tasks_completed}/${t.sub_tasks_total} sub-tasks) — ${t.summary}`
        )
        .join('\n')
    : '  (No prior tasks in session)'
}`
    : '';

  const rawTaskSource = active_task || scopedActiveRecord;
  const activeTaskBlock = rawTaskSource
    ? JSON.stringify(
        {
          ...(rawTaskSource.id ? { id: rawTaskSource.id } : {}),
          title: rawTaskSource.title || '',
          summary: rawTaskSource.summary || '',
          approach: rawTaskSource.approach || '',
          status: rawTaskSource.status || 'processing',
          ...(rawTaskSource.original_prompt ? { original_prompt: rawTaskSource.original_prompt } : {}),
          ...(typeof rawTaskSource.plan_revision === 'number'
            ? { plan_revision: rawTaskSource.plan_revision }
            : {}),
          ...(rawTaskSource.last_replan_reason
            ? { last_replan_reason: rawTaskSource.last_replan_reason }
            : {}),
          ...(rawTaskSource.active_sub_task_id
            ? { active_sub_task_id: rawTaskSource.active_sub_task_id }
            : {}),
        },
        null,
        2
      )
    : 'No task registered. Create a clear task and strategic approach.';

  const currentTurnPrompt = `
=== CURRENT INVOCATION ===
[myself]: ${myself ? 'true (Autonomous continuation)' : 'false (User initiated)'}
[timestamp]: ${timestamp}
[user_prompt]: ${user_prompt || '(None - autonomous step)'}
[SCREENSHOT STATUS]: ${screenshotStatusLine}
${lastOutcomeBanner}${lastErrorBanner}${workspacePlaybookBanner}${gridBatchNudgeBanner}${overVerifyNudgeBanner}${repeatWarningBanner}${failedBanner}${scrollWasteBanner}${routePivotBanner}${samePathSpinBanner}${thoughtBudgetBanner}${failedRoutesBanner}
[REAL BROWSER STATE]:
- Total Open Tabs: ${tabsList.length}
- Active Tab: ${activeTabSummary}
- Current Title: "${currentTitle}"
- Current URL: ${currentUrl}
- Focused Element: ${currentLiveState?.focusedElement ? JSON.stringify(currentLiveState.focusedElement) : 'none'}
- Open Tabs (pass the exact tab_id string like "tab-2" WITHOUT brackets to switch_tab / close_tab):
${tabsList.map((t: any, idx: number) => `  * tab_id="${t.id}" [${t.id === activeTabId ? 'ACTIVE' : 'BACKGROUND'}] (${idx + 1}/${tabsList.length}) | "${t.title}" | ${t.url}`).join('\n')}

[SCROLL & OFFSCREEN ELEMENTS]:
${scrollHintLines.join('\n')}

${recentTasksSection ? `${recentTasksSection}\n\n` : ''}[ACTIVE TASK STATE]:
${activeTaskBlock}
- Sub-Tasks To-Do Checklist (${subTasksForPrompt.filter((s: any) => s.status === 'completed').length}/${subTasksForPrompt.length} completed):
${subTaskChecklistText}

[AGENT WORKING MEMORY / DURABLE RAM (HISTORY DROPS OLDEST TURNS BEYOND ~8-14)]:
${memoryCapacityLine}${memoryWarningLine}
${hasAnyStoredMemory ? JSON.stringify(incomingMemoryState.memory, null, 2) : '(Empty — general-purpose durable RAM across turns & tabs. Store anything useful here: research notes, drafts, extracted data/tables, coordinates, checklists, compared options, facts, freeform scratchpad text, or failed_routes.)'}

[VIEWPORT TEXT RENDER (VTR) — Viewport Controls & Rendered Page Content (check SCROLL section above for off-screen controls/content)]:
${currentLiveState?.accessibilityTree || '(No rendered controls or visible content found in current viewport)'}

Decide your immediate next 'action' FIRST, then 'visual_summary', 'agent_text', 'should_call_myself', 'task', 'task_status', and optional 'agent_memory'.
${
  customThoughtActive
    ? `Keep 'thought' STRICTLY 1-2 short sentences under 35 words (<= 250 chars) and 'visual_summary' under 25 words. Return valid JSON.`
    : `Keep 'visual_summary' strictly 1 short sentence under 25 words and mid-task 'agent_text' under 20 words. Return valid JSON.`
}
`;

  let hasScreenshot = false;
  let inlineImage: { mimeType: string; data: string } | undefined;
  const attachedImageSource = hasPendingZoomImage ? pendingZoomImageRaw : currentLiveState?.screenshotBase64;
  if (wantScreenshot && attachedImageSource) {
    const match = attachedImageSource.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (match) {
      inlineImage = {
        mimeType: match[1],
        data: match[2],
      };
      hasScreenshot = true;
    }
  }

  llmMessages.push({
    role: 'user',
    text: currentTurnPrompt,
    ...(inlineImage ? { inlineImage } : {}),
  });

  return {
    llmMessages,
    exactChatHistoryPayload,
    currentTurnPrompt,
    incomingMemoryState,
    hasScreenshot,
    screenshotReason,
    attachedImageSource,
    aboveCount,
    belowCount,
    uiProfile,
    currentPathKey,
    prevSamePathTurns,
    prevStagnantCount,
    prevConsecutiveScrolls,
    prevSingleGridTypes,
    prevCopyReads,
  };
}

export function buildAgentResponseSchema(
  nativeReasoningActive: boolean,
  customThoughtEnabled: boolean = !nativeReasoningActive
) {
  const includeThought = customThoughtEnabled && !nativeReasoningActive;
  const actionSchema = {
    type: 'object',
    properties: {
      type: { type: 'string' },
      target: {
        type: 'string',
        description:
          'Primary target ID (e.g. "el-17") for primary click, double_click, type (optional — omit to type directly into currently focused cell/editor), select_option, hover, right_click, drag_and_drop. Never pass el-X to click_visual.',
      },
      text: {
        type: 'string',
        description: 'Visible label/text for secondary click_visual (e.g. "Continue" — never el-X) OR query text for scroll_to_text',
      },
      role: {
        type: 'string',
        description:
          'Optional semantic ARIA/HTML role filter for click_visual or fallback click (e.g. "menuitem", "option", "button", "tab", "link", "checkbox", "textbox")',
      },
      region: {
        type: 'string',
        enum: ['overlay', 'modal', 'sidebar', 'main', 'any'],
        description:
          'Optional viewport region scope for click_visual or fallback click ("overlay" for active menus/popovers/dropdowns, "modal" for dialogs, "sidebar" for nav rails, "main" for main workspace, default "any")',
      },
      x: {
        type: 'number',
        description:
          '1280x800 viewport X coordinate for double_click, secondary click_at, click_visual disambiguation, inner-pane scroll, OR drag_and_drop destination/end X',
      },
      y: {
        type: 'number',
        description:
          '1280x800 viewport Y coordinate for double_click, secondary click_at, click_visual disambiguation, inner-pane scroll, OR drag_and_drop destination/end Y',
      },
      from_x: {
        type: 'number',
        description: '1280x800 viewport start X coordinate for drag_and_drop (sliders, maps, <canvas> lines)',
      },
      from_y: {
        type: 'number',
        description: '1280x800 viewport start Y coordinate for drag_and_drop (sliders, maps, <canvas> lines)',
      },
      path: {
        type: 'array',
        description:
          'Ordered [{x, y}] waypoints in 1280x800 viewport for drag_and_drop continuous drawing strokes, polygons, curves, or signatures on <canvas> drawing apps',
        items: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
          },
          required: ['x', 'y'],
        },
      },
      radius: {
        type: 'number',
        description: 'Optional half-size radius in pixels (80-260, default 160) around (x, y) for zoom_inspect',
      },
      format: {
        type: 'string',
        enum: ['tsv', 'html', 'svg', 'text'],
        description: 'Payload format for paste_data: "tsv" (spreadsheets/tables), "html" (formatted docs), "svg" (vector diagrams), "text" (plain)',
      },
      select_all: {
        type: 'boolean',
        description: 'For copy_read: true selects all before copying; false (default) copies current selection/cell',
      },
      steps: {
        type: 'array',
        description: 'Ordered list (max 40) of deterministic steps for run_macro',
        items: {
          type: 'object',
          properties: {
            op: { type: 'string', enum: ['click_at', 'double_click_at', 'drag', 'type', 'press_key', 'paste_data', 'wait_ms'] },
            x: { type: 'number' },
            y: { type: 'number' },
            from_x: { type: 'number' },
            from_y: { type: 'number' },
            path: {
              type: 'array',
              items: {
                type: 'object',
                properties: { x: { type: 'number' }, y: { type: 'number' } },
                required: ['x', 'y'],
              },
            },
            value: { type: 'string' },
            key: { type: 'string' },
            format: { type: 'string', enum: ['tsv', 'html', 'svg', 'text'] },
            ms: { type: 'number' },
          },
          required: ['op'],
        },
      },
      source: {
        type: 'string',
        description: 'Start element ID (e.g. "el-5") for drag_and_drop (optional when using from_x/from_y or path)',
      },
      key: {
        type: 'string',
        description: 'Key or modifier combo for press_key (e.g. "Enter", "Escape", "Control+a", "Shift+Enter")',
      },
      value: {
        type: 'string',
        description:
          'Text/payload for type or paste_data (TSV/HTML/SVG/text; "\\t" tabs to next cell, "\\n" jumps to next row), or option label/value for select_option',
      },
      url: { type: 'string' },
      direction: { type: 'string' },
      amount: { type: 'number' },
      tab_id: {
        type: 'string',
        description:
          'Exact tab_id string (e.g. "tab-1", "tab-2") from Open Tabs without square brackets, REQUIRED for switch_tab or close_tab',
      },
      submit: {
        type: 'boolean',
        description: 'Set true on searchbox/search bars to submit immediately with Enter; set false ONLY on structured combobox/autocomplete pickers (cities, airports, categories) so you can click an [el-X] option.',
      },
      clear: {
        type: 'boolean',
        description: 'For type: true (default) clears existing text before typing; false appends to existing value',
      },
      why_failed: {
        type: 'string',
        description: 'REQUIRED when action.type="request_replan": explain why the current sub-task plan failed and what blocked it so the Planner can build a better plan.',
      },
      summary: { type: 'string' },
    },
    required: ['type', 'summary'],
  };

  return {
    type: 'object',
    properties: {
      ...(includeThought
        ? {
            thought: {
              type: 'string',
              description:
                'STRICTLY MAX 1-2 short sentences (under 35 words / <= 250 chars). State ONLY immediate gap + next action; NEVER list UI elements or repeat history. Example: "Dropdown opened; clicking [el-12] Blank page."',
            },
          }
        : {}),
      action: actionSchema,
      visual_summary: {
        type: 'string',
        description: 'Concise 1 short sentence (under 25 words / <= 180 chars) digesting key visible page state after choosing action (for history context)',
      },
      agent_text: {
        type: 'string',
        description: '1 short sentence under 20 words during mid-task steps (save detailed summaries ONLY for final action.type="finish")',
      },
      should_call_myself: {
        type: 'boolean',
        description:
          'Autonomous loop flag. Set TRUE on every active mid-task browser step (click, type, navigate, scroll, open_tab, switch_tab, request_screenshot, request_replan, etc.) whenever more steps remain. Set FALSE ONLY when finished (action.type="finish", task_status="stop") or pausing for user reply, choice, confirmation, or login (action.type="wait", task_status="pause").',
      },
      task: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
          approach: { type: 'string' },
          status: { type: 'string' },
          completed_sub_task_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of sub-task IDs from [ACTIVE TASK STATE] that are now completed (e.g. ["st-1"]).',
          },
          active_sub_task_id: {
            type: 'string',
            description: 'Optional ID of the sub-task currently being executed (e.g. "st-2").',
          },
        },
        required: ['title', 'summary', 'approach', 'status'],
      },
      task_status: {
        type: 'string',
        enum: ['processing', 'pause', 'stop'],
        description:
          'processing = auto-run next step immediately (should_call_myself=true); pause = stop and wait for user reply/choice/confirmation/login (should_call_myself=false); stop = task finished (action.type="finish", should_call_myself=false)',
      },
      agent_memory: {
        type: 'object',
        description: `Your general-purpose durable cross-turn/cross-tab RAM (max ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars; history drops turns older than 10). Store anything useful for any task — omit to keep unchanged, or return updated object to STORE, MODIFY, or DELETE.`,
        properties: {
          scratchpad: {
            type: 'string',
            description: `Up to ${AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS} chars of freeform unstructured text for anything (drafts, research summaries, multi-line tables/TSV/HTML, workspace coordinates, checklists, calculations).`,
          },
          working_notes: {
            type: 'array',
            description: `Up to ${AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES} freeform short notes, reminders, drafts, coordinates, or remaining steps.`,
            items: { type: 'string' },
          },
          facts: {
            type: 'array',
            description: `Up to ${AGENT_MEMORY_LIMITS.MAX_FACTS} durable key-value entries for any extracted data, metrics, constraints, URLs, form values, or workspace state.`,
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                value: { type: 'string' },
              },
              required: ['key', 'value'],
            },
          },
          candidates: {
            type: 'array',
            description: `Up to ${AGENT_MEMORY_LIMITS.MAX_CANDIDATES} compared options, sources, entities, items, or resources.`,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                price: { type: 'string' },
                source: { type: 'string' },
                details: { type: 'string' },
              },
              required: ['name'],
            },
          },
          failed_routes: {
            type: 'array',
            description: `Up to ${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES} failed/blocked domains or routes to NEVER revisit (protected first during trimming).`,
            items: {
              type: 'object',
              properties: {
                route: { type: 'string' },
                reason: { type: 'string' },
              },
              required: ['route', 'reason'],
            },
          },
        },
      },
    },
    required: [
      ...(includeThought ? ['thought'] : []),
      'action',
      'visual_summary',
      'agent_text',
      'should_call_myself',
      'task',
      'task_status',
    ],
  };
}
