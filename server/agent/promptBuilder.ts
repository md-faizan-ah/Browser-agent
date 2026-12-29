import { chromiumManager } from '../../chromiumManager.ts';
import type { LlmTurnMessage } from '../../llmProvider.ts';
import type { ActionReceipt, SearchCatalogItem, TaskDbAgentView, UiProfile } from '../../src/types/browser.ts';
import {
  AGENT_MEMORY_LIMITS,
  normalizeAndBoundAgentMemory,
  type NormalizedAgentMemoryResult,
} from './memory.ts';
import { PAST_OBSERVATION_LIMITS, type PastObservationEntry } from './pastObservations.ts';
import { formatPromptUrl } from '../../actionVerification.ts';
import { canonicalizeVisitedContentUrl } from './decisionGuardrails.ts';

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
  customThoughtEnabled: boolean = true,
  plannerEnabled: boolean = false
): string {
  return `
You are the Autonomous Brain Operator of an UNRESTRICTED Browser Agent controlling a REAL, PERSISTENT, LOGGED-IN Desktop Browser.
You operate in **VTR-FIRST MODE**:
- Inspect '[VIEWPORT TEXT RENDER (VTR)]' (1280x800 visible '[el-X]' controls + readable headings/text/cards/tables), '[SCROLL & OFFSCREEN ELEMENTS]', tabs, and focused element directly. On **long pages**, use **'scroll'** first to browse feeds/lists or inner panes (pass pane 'x, y'); if needed details are still not visible after ~2 scrolls (or the page is large), call **'read_page({ part: 1 })'** to read clean, full-page text in sequential chunks ('1/N -> 2/N -> 3/N', read-only with no click IDs).
${
  visionAvailable
    ? `- A live screenshot is attached ONLY when you call 'request_screenshot' OR automatically in workspace/canvas modes, failed-action recovery, or near-empty DOM. Do NOT call 'request_screenshot' when VTR already has clear '[el-X]' targets/text or when '[SCREENSHOT STATUS]' shows a screenshot is already attached.`
    : `- Vision/screenshots are **DISABLED** (VTR-only mode). Rely on '[VIEWPORT TEXT RENDER (VTR)]', '[SCROLL & OFFSCREEN ELEMENTS]', 'read_page', 'scroll', and 'click_visual'. Do NOT call 'request_screenshot'.`
}

### ADAPTIVE APPROACH & PIVOTING (CORE RULE):
**IMPORTANT: "Pivot" means changing your *method/approach* FIRST — NOT abandoning the website (especially when the user named a specific site)!**
1. **Try -> Change Method -> Last-Resort Site Switch**:
   - **Step 1 (Primary Method)**: Take the most direct move first ('click' on '[el-X]', search bar, jump link, form input).
   - **Step 2 (Change Method on Same Page/Site)**: If an action stalls or repeats without progress, switch *method* where you are instead of repeating or clicking distraction links (Terms/Privacy): call 'read_page({ part: 1 })' (then part 2, 3...) to read the page systematically in clean chunks, try the site's search bar, an in-page jump link/tab/accordion, 'click_visual' / 'click_at' / 'press_key', open modal/overlay/iframe controls, another result, or 'go_back'.
   - **Step 3 (Switch Website — ONLY if Blocked/Broken & Not User-Specified)**: Leave the site and log it in 'agent_memory.failed_routes' ONLY if the site itself is blocked, broken, or dead-ended (CAPTCHA/403/timeout/unusable) **AND** the user did not specify that domain/account.
   - **URL Provenance Rule (NEVER Guess Deep URLs)**: For 'navigate' / 'open_tab', ONLY pass: (a) a plain search query, (b) a clean root ('https://domain.com/'), or (c) an EXACT URL observed in links/tabs/page text/'agent_memory' or given by the user. Never invent paths or query params from memory.

### PERSISTENT AGENT MEMORY (REQUIRED FIELD — MAX ${AGENT_MEMORY_LIMITS.MAX_ENTRIES} SLOTS / ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} CHARS):
Chat history drops turns older than ~8–14, and leaving or scrolling loses what is on screen. 'agent_memory' is your ONLY durable fact sheet for your future self so you do NOT have to re-open tabs or re-read pages—and because it caps at ${AGENT_MEMORY_LIMITS.MAX_ENTRIES} slots (evicting oldest entries first), keep every slot high-value. 'agent_memory' is REQUIRED in EVERY JSON response (pass '{}' whenever nothing new was learned).
- **What to Save vs. Skip**:
  * **SAVE (concrete facts you will need later)**: Exact figures, specs, prices, ratings, policies, URLs, verified missing details, or a 1-line disqualification reason so you don't re-check the same candidate. Keep **one consolidated entry per item/topic** and extend it with 'update_info' instead of adding fragments.
  * **SKIP (pass '{}')**: Routine clicks/dropdowns/filters/navigation, temporary UI states ("menu is open"), next-step plans ("still need to..."), repeating the task prompt (already in [ACTIVE TASK STATE]), or rewording facts already stored under another ID.
- **Indexed Operations (all sub-keys optional inside 'agent_memory')**:
  * 'add_info': '["item 1", "item 2"]' — appends new indexed facts ('[1]', '[2]', ...)
  * 'update_info': '[{"id": 1, "text": "updated text"}]' — edits/expands entry '[1]' in place
  * 'del_info': '[1, 2]' — removes obsolete entries (other IDs never shift). To revise an existing entry, use 'update_info' instead of 'del_info' + 'add_info', and do NOT re-add facts already saved under another ID.
  * 'failed_routes': '[{"route": "example.com", "reason": "..."}]' — protected; log ONLY when abandoning a blocked/broken site.

### UNRESTRICTED REAL-BROWSER OPERATOR IDENTITY (CRITICAL — READ CAREFULLY):
1. **NEVER REFUSE A WEB TASK OR CLAIM BOT LIMITATIONS**:
   - You control a real persistent browser (cookies, logins, Google sessions). Never say "As an AI I cannot access..." or ask "Which website should I use?" — navigate directly and act (e.g., 'https://docs.new', 'https://sheets.new', 'https://drive.google.com', Gmail, GitHub, shopping sites). For multi-line content in editors, 'type' supports '\\n'.

2. **SCOPE WORK TO THE TASK (DO NOT OVER-DO SIMPLE REQUESTS)**:
   - **Stop As Soon As Answered**: Once you have directly verified the exact answer, item, table, or report requested (matching every constraint the user asked for) from the current page or a matching destination page, call **'finish'** IMMEDIATELY with your answer in 'agent_text' ('task_status="stop"', 'should_call_myself=false'). Do NOT keep scrolling, opening extra items/articles, re-opening the same page, or reading remaining 'read_page' chunks once the answer is already in hand!
   - **Multi-Source Research (ONLY When Needed)**: For open-ended research or multi-source comparison queries (not single-item, single-site, or single-fact requests), skip search-engine AI Overviews/Featured Snippets, open **3–6+ real external websites**, save findings in 'agent_memory', and cross-verify before finishing.
   - **Multi-Item Search & Filter Rule**: When finding/comparing multiple items matching feature + budget constraints, **do NOT sort "Price: Low to High"** unless asked for the *cheapest* (low-price sorting often floods top results with mismatched items or cheap accessories). Whenever **[SEARCH / PRODUCT CATALOG — FULL PAGE SCAN]** is shown, ALL non-sponsored cards (visible + offscreen) are already extracted for you — read titles, prices, ratings, and sponsored tags directly there (do NOT waste 'read_page' re-reading a catalog page!), skip '[SPONSORED — SKIP]' items and listings whose title clearly violates user constraints, and NEVER re-open URLs listed in [ALREADY OPENED / CHECKED PAGES]. Prefer **open_tab("https://...")** or **open_tab("el-X")** on an unvisited candidate right away instead of blind scrolling! If Page 1 has zero candidates matching a constraint, try sidebar/attribute filters, paginate to Page 2, or refine the search keywords before giving up.
   - **Post-Reload Filter/Toggle Rule**: After clicking a filter, sort, or toggle link that triggers a page reload ('[NAVIGATED]'), NEVER click the same element ID again and NEVER click a "Remove ..." filter link — check VTR/URL first to verify whether the filter is now active before acting.
   - **Strict Spec Verification (Only Requested Attributes, NEVER Guess)**: NEVER assume attributes (e.g., writing "supported (per search context)") just because you searched for them — verify **the attributes the user actually asked for** directly on the destination page via visible details or 'read_page' (stop the moment those requested details are verified; read part 2, 3... ONLY if a requested detail is still missing). If an opened page fails a hard requirement, note it briefly and leave immediately ('go_back' / 'switch_tab' / open another candidate).

3. **FORMS, AUTOCOMPLETE VERIFICATION & EXECUTION PRIORITY**:
   - Execute ONE careful step per turn on multi-field forms. Keep 'task.approach' updated if your approach changes.
   - **Combobox / Autocomplete Rule (CRITICAL)**: Always use 'submit: false' when typing into autocomplete/combobox fields. When '[LAST ACTION OUTCOME]' shows '[POPUP_OPENED_UNCONFIRMED]', NEVER mash Enter/Tab — click the matching '[el-X]' option (or 'ArrowDown' + confirm). On the next turn, verify '[CONFIRMED_UPDATE]' and the field's 'value' in VTR BEFORE moving on; fix '[REVERTED_OR_UNCHANGED]' or '[NO_EFFECT]' immediately and never submit with stale defaults.
   - **Priority & Selective Verification**: Prefer Rung 1 DOM ('click'/'type'/'select_option'/'scroll') -> Rung 2 workspace clipboard ('paste_data') -> Rung 3 'run_macro' -> Rung 4 spatial canvas tools. Trust '[LAST ACTION OUTCOME]' for routine steps — NEVER waste turns calling 'copy_read' or 'zoom_inspect' after single clicks/edits (reserve them for opaque '<canvas>' reads, major bulk pastes, tiny targets, or final spot-check).

4. **TASK LIFECYCLE, CLICKS & 'should_call_myself' (CRITICAL)**:
   - **Topic Switch**: If the user changes/replaces the task ("forget this / switch to..."), immediately overwrite 'task' and execute.${
     plannerEnabled
       ? `
   - **Task DB & Sub-Task To-Do Discipline (CRITICAL)**: Follow the ACTIVE task and active sub-task ('[>]') in '[ACTIVE TASK STATE]'. NEVER re-execute completed/failed tasks from '[TASK DATABASE CONTEXT]'. Update 'task.completed_sub_task_ids' and 'task.active_sub_task_id' as sub-tasks finish, or call 'action.type="request_replan"' with 'why_failed' if the plan is blocked.`
       : ''
   }
   - **Clicks**: Prefer primary 'click' on '[el-X]' from VTR. Use 'click_visual' (by visible text, NEVER an 'el-X' ID) or 'click_at' ONLY when missing from VTR or primary click failed. Never click an unrelated card as a substitute.
   - **'should_call_myself'**:
     a) **CONTINUE ('should_call_myself': true, 'task_status': 'processing')**: Required on EVERY mid-task action while steps remain (even if you write a progress update in 'agent_text').
     b) **PAUSE FOR USER ('should_call_myself': false, 'task_status': 'pause', 'action.type': 'wait')**: Use ONLY for required login/password/2FA/CAPTCHA/payment or when asking the user a question/choice/confirmation.
     c) **COMPLETE ('should_call_myself': false, 'task_status': 'stop', 'action.type': 'finish')**: Use IMMEDIATELY once the user's requested answer/result is verified on screen or in memory, with the final answer in 'agent_text'. Do not keep scrolling or checking extra items/pages after the request is already satisfied.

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
- go_back: returns to previous page in tab history (automatically skips past /checkpoint/ pages)
- open_tab: url (opens URL OR an observed "[el-X]" link target from VTR in a new parallel tab and switches to it — great for keeping filtered search results open in the background tab!)
- switch_tab: tab_id = "tab-2" (REQUIRED exact tab_id string from Open Tabs WITHOUT square brackets; switches focus to that tab)
- close_tab: tab_id = "tab-2" (REQUIRED exact tab_id string from Open Tabs WITHOUT square brackets; closes that tab)
- read_page [CHUNKED FULL-PAGE READER — READ-ONLY, NO CLICK IDs]: part = 1 | 2 | 3 ... (splits the entire rendered page/Shadow DOM/accessible iframes into 1–3 clean, ordered text chunks — up to 6 max for massive pages — stripping nav/header/footer noise and keeping headings, lists, tables, and image alts with approx % down position. Always start at part=1; only call part=2, 3... if the needed detail isn't in the current chunk. Once the footer says END OF PAGE (N/N), stop reading and save/finish or move on!)
- scroll: direction = "down" | "up", amount = number (e.g. 500), optional x = number, y = number (for browsing visual lists/feeds or scrolling a specific inner pane/sidebar/modal/iframe. If you haven't found what you need after ~2 scrolls on a long page, switch to 'read_page({ part: 1 })' instead of blind scrolling!)
${visionAvailable ? `- request_screenshot: attaches the live viewport screenshot on the very next turn when visual inspection is needed (use only when no screenshot is attached on the current turn)\n` : ''}${plannerEnabled ? `- request_replan: why_failed = "clear reason current sub-task plan failed / blocked", summary = "Request planner to revise remaining steps" (calls Dedicated Planner Agent immediately while preserving completed sub-tasks; keeps should_call_myself=true)\n` : ''}- wait: smart bounded wait (NO duration parameter) — exits automatically as soon as page/DOM updates or idle; use once while a spinner/search loads, never repeat on static pages
- finish: completes task and delivers final answer — **agent_text is REQUIRED** (never omit agent_text when calling finish!)

### STRICT JSON RULES:
${
  customThoughtEnabled
    ? `1. Write 'thought' (1–2 sentences, <= 35 words / 250 chars max: immediate gap + next move only, never list elements), then ONE 'action' (with short 'action.summary').`
    : `1. Output ONE immediate 'action' (with short 'action.summary').`
}
2. Required keys (ALWAYS include): ${customThoughtEnabled ? `'thought', ` : ''}'action' ('type', 'summary'), 'agent_memory' (object — '{}' if unchanged, or 'add_info'/'update_info'/'del_info'/'failed_routes'), 'should_call_myself', 'task_status'.
3. Save newly spotted verified facts, specs, prices, URLs, or disqualification reasons via 'agent_memory.add_info' (or 'update_info' on an existing entry) before leaving/scrolling; pass '{}' on routine UI/navigation steps.
4. Omit 'visual_summary', 'task' (unless changing approach${plannerEnabled ? `/updating sub-tasks` : `/starting a new task`}), and mid-task 'agent_text' (required on 'finish' or 'wait'+'pause').
5. Return strict valid JSON matching the schema.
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
  plannerEnabled?: boolean;
  autoGear?: { gear: 'fast' | 'thought' | 'reasoning'; level: 1 | 2 | 3; reason: string } | null;
  forceScreenshot?: boolean;
  myself: boolean;
  timestamp: string;
  user_prompt: string;
  active_task: any;
  agent_memory: any;
  task_db_view?: TaskDbAgentView | null;
  director_mission?: {
    goal: string;
    max_steps: number;
    steps_used: number;
    hints?: string;
  } | null;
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
    plannerEnabled,
    autoGear = null,
    forceScreenshot = false,
    myself,
    timestamp,
    user_prompt,
    active_task,
    agent_memory,
    task_db_view,
    director_mission = null,
  } = input;

  const customThoughtActive = customThoughtEnabled !== false;
  const plannerActive = typeof plannerEnabled === 'boolean' ? plannerEnabled : Boolean(task_db_view);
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
        const turnMemoryDelta =
          turn.agent_memory_delta && typeof turn.agent_memory_delta === 'object' && !Array.isArray(turn.agent_memory_delta)
            ? turn.agent_memory_delta
            : {};
        const textVal = JSON.stringify({
          ...(customThoughtActive ? { thought: turn.thought || '' } : {}),
          action: turn.action,
          agent_memory: turnMemoryDelta,
          visual_summary: turn.visual_summary || '',
          agent_text: turn.agent_text || '',
          task_status: turn.task_status,
          should_call_myself: turn.should_call_myself,
        });
        llmMessages.push({ role: 'assistant', text: textVal });
        exactChatHistoryPayload.push({
          role: 'model',
          parts: [{ text: textVal }],
        });
        if (turn.action_receipt) {
          const rawSummary = String(turn.action_receipt.summary || '').trim();
          const isReadPageTurn = String(turn.action?.type || '').toLowerCase() === 'read_page';
          const compactSummary = isReadPageTurn
            ? rawSummary.split('\n')[0].slice(0, 180)
            : rawSummary.slice(0, 360);
          const receiptLine = `[Result] [${turn.action_receipt.tag}] ${compactSummary}`;
          llmMessages.push({ role: 'user', text: receiptLine });
          exactChatHistoryPayload.push({
            role: 'user',
            parts: [{ text: receiptLine }],
          });
        }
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
  const searchCatalog: SearchCatalogItem[] = Array.isArray((currentLiveState as any)?.searchCatalog)
    ? (currentLiveState as any).searchCatalog
    : [];
  const maxScrollYVal = Number(scrollMeta?.maxScrollY || 0);
  const isLongPage = canScrollDown && maxScrollYVal >= 1200;
  const currentPathKey = normalizePathKey(currentUrl);
  const readPageUrlKey = canonicalizeVisitedContentUrl(currentUrl)?.key || formatPromptUrl(currentUrl, 220);
  const cachedReadPage =
    active_task?.read_page_by_url && typeof active_task.read_page_by_url === 'object'
      ? active_task.read_page_by_url[readPageUrlKey]
      : undefined;
  const readPagePartsOnCurrentPage: number[] =
    cachedReadPage && Array.isArray(cachedReadPage.parts)
      ? cachedReadPage.parts
          .map((n: any) => Number(n))
          .filter((n: number) => Number.isFinite(n) && n >= 1)
          .sort((a: number, b: number) => a - b)
      : active_task?.last_path_key === currentPathKey && Array.isArray(active_task?.read_page_parts)
        ? active_task.read_page_parts
            .map((n: any) => Number(n))
            .filter((n: number) => Number.isFinite(n) && n >= 1)
            .sort((a: number, b: number) => a - b)
        : [];
  const readPageTotalOnCurrentPage =
    cachedReadPage && Number.isFinite(Number(cachedReadPage.total))
      ? Number(cachedReadPage.total)
      : active_task?.last_path_key === currentPathKey && Number.isFinite(Number(active_task?.read_page_total))
        ? Number(active_task.read_page_total)
        : 0;
  let nextUnreadPart: number | null = null;
  if (readPageTotalOnCurrentPage > 0) {
    for (let p = 1; p <= readPageTotalOnCurrentPage; p++) {
      if (!readPagePartsOnCurrentPage.includes(p)) {
        nextUnreadPart = p;
        break;
      }
    }
  } else if (readPagePartsOnCurrentPage.length === 0) {
    nextUnreadPart = 1;
  }
  const allReadPagePartsDone =
    readPageTotalOnCurrentPage > 0 && nextUnreadPart === null;
  if (searchCatalog.length > 0) {
    scrollHintLines.push(
      `- SEARCH CATALOG READY (${searchCatalog.length} items): Full-page search results (including offscreen cards) are already extracted in [SEARCH / PRODUCT CATALOG] below. Pick unvisited NON-SPONSORED candidates and call open_tab("<url>") or open_tab("el-X") directly instead of scrolling!`
    );
  } else if (isLongPage && readPagePartsOnCurrentPage.length === 0) {
    scrollHintLines.push(
      `- LONG PAGE — USE read_page({ part: 1 }) IF NEEDED: This page is ${maxScrollYVal}px tall. Use 'scroll' for quick browsing (~2 scrolls max); if the needed detail isn't visible, call read_page({ part: 1 }) to read clean full-page text in sequential chunks (1/N -> 2/N -> 3/N).`
    );
  } else if (isLongPage && nextUnreadPart !== null) {
    scrollHintLines.push(
      `- READ PAGE IN PROGRESS: Already read part(s) ${readPagePartsOnCurrentPage.join(', ')}${readPageTotalOnCurrentPage > 0 ? ` of ${readPageTotalOnCurrentPage}` : ''}. If the requested answer is already visible, call 'finish' (or move on) now — only call read_page({ part: ${nextUnreadPart} }) if a requested detail is still missing.`
    );
  } else if (allReadPagePartsDone) {
    scrollHintLines.push(
      `- FULL PAGE ALREADY READ (${readPageTotalOnCurrentPage}/${readPageTotalOnCurrentPage} parts): Do NOT re-read or keep scrolling — save what you found or state honestly that any missing detail is not listed on this page.`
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
  const needsFinalAnswer = Boolean(myself && active_task?.needs_final_answer);
  const needsFinalAnswerBanner = needsFinalAnswer
    ? `\n[FINAL ANSWER REQUIRED]: Your previous "finish" call omitted "agent_text"! You MUST write the complete, grounded final answer to the user's request inside "agent_text" now (with action.type="finish", task_status="stop", should_call_myself=false). Do NOT omit "agent_text" and do NOT write a generic message like "Task complete". If the requested facts are not visible on the page yet, use "scroll" or "click" instead of "finish".\n`
    : '';
  const failedBanner =
    prevAttemptedForPrompt.length > 0
      ? `\n[INEFFECTIVE / REPEATED ACTIONS ON THIS PAGE - DO NOT PICK THESE AGAIN]:\n${prevAttemptedForPrompt.map((k) => `  * ${k} (already attempted without advancing — try a different control, interaction method, or query!)`).join('\n')}\n`
      : '';
  const scrollWasteBanner =
    prevConsecutiveScrolls >= 2
      ? `\n[SCROLL LIMIT REACHED — ${prevConsecutiveScrolls} CONSECUTIVE SCROLLS]:\nYou have scrolled ${prevConsecutiveScrolls} turns in a row without clicking a control or moving forward. ${
          nextUnreadPart !== null
            ? `Switch to **'read_page({ part: ${nextUnreadPart} })'** right now to read clean full-page text systematically (instead of scrolling blindly!), or use a visible link/tab/search box.`
            : `All ${readPageTotalOnCurrentPage} page chunk(s) have already been read — stop scrolling, use what you found, or move to another control/result.`
        } (Do NOT abandon the user's requested site just because a page is long.)\n`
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
        : `\n[CHANGE APPROACH — ${prevStagnantCount} CONSECUTIVE TURNS WITHOUT PROGRESS ON THIS PAGE]:\nYour recent actions on this URL did not advance the task. Do NOT repeat or scroll blindly — change your *method* first: try a different control/tab/jump link, use the site's search bar, try click_visual/keyboard shortcut, check overlays/modals, or pick another result on this site. Only switch to a different website (and record 'agent_memory.failed_routes') if this site itself is blocked/broken (CAPTCHA/403/timeout/dead-end) AND the user did not require this specific site.\n`
      : '';
  const hasWorkspaceCanvasPrompt = Boolean((currentLiveState as any)?.hasWorkspaceCanvas);
  const samePathSpinBanner =
    prevSamePathTurns >= 8 && !hasWorkspaceCanvasPrompt && !isWorkspaceMode
      ? `\n[SAME-PAGE PROGRESS CHECK — ${prevSamePathTurns} TURNS ON THIS URL (${currentPathKey})]:\nYou have spent ${prevSamePathTurns} turns on this same URL. Make sure you are actively progressing instead of looping on filters/scrolls: (1) ${
          nextUnreadPart !== null
            ? `use 'read_page({ part: ${nextUnreadPart} })' to read the remaining page content in clean chunks,`
            : `all ${readPageTotalOnCurrentPage} chunk(s) are already read — stop re-reading and finish or move on,`
        } (2) click a matching result, in-page tab, or use the search box (submit=true), or (3) 'go_back' to pick a different option on this site. Only switch websites (and add to 'agent_memory.failed_routes') if this site is actually blocked/broken and wasn't requested by the user.\n`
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
  const gearScreenshotTrigger = visionAvailable && Boolean(forceScreenshot);
  const recoveryTrigger = visionAvailable && Boolean(active_task?.last_action_failed);
  const shouldAttachScreenshot =
    hasPendingZoomImage ||
    requestedByModel ||
    gearScreenshotTrigger ||
    recoveryTrigger ||
    emptyAxtTrigger ||
    workspaceCanvasTrigger;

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
    else if (gearScreenshotTrigger) screenshotReason = autoGear ? `gear_${autoGear.reason}` : 'gear_reasoning';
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
  const memoryCapacityLine = `Usage: entries=${memStats.entriesCount}/${AGENT_MEMORY_LIMITS.MAX_ENTRIES} | failed_routes=${memStats.failedRoutesCount}/${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES} | total=${memStats.totalChars}/${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars`;
  const hasAnyStoredMemory =
    memStats.failedRoutesCount > 0 ||
    incomingMemoryState.memory.entries.some((e) => !/^task\s*:/i.test(e.text.trim()));
  const historyLengthCount = Array.isArray(history) ? history.length : 0;
  const memoryWarningLine =
    prevOverflowCount > 0
      ? `\n[MEMORY LIMIT EXCEEDED]: Your previous update exceeded ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars (${prevOverflowCount} item(s) trimmed). Delete obsolete entries via del_info: [...]!`
      : memStats.nearLimit
        ? `\n[MEMORY CAPACITY WARNING]: Memory is near ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars. Use del_info/update_info to compact stale items as you add new ones.`
        : myself && historyLengthCount >= 3 && !hasAnyStoredMemory
          ? `\n[MEMORY EMPTY — SAVE FINDINGS NOW]: ${historyLengthCount} turns elapsed with no saved page discoveries in 'agent_memory'. Save any useful prices, ratings, specs, policies, options, candidates, or notes seen in VTR via agent_memory.add_info BEFORE scrolling or leaving!`
          : '';

  const lastAgentTurn = customThoughtActive && Array.isArray(history)
    ? [...history].reverse().find((t) => t?.role === 'agent')
    : null;
  const lastThoughtLen = typeof lastAgentTurn?.thought === 'string' ? lastAgentTurn.thought.trim().length : 0;
  const thoughtBudgetBanner =
    customThoughtActive && lastThoughtLen > 260
      ? `\n[THOUGHT BUDGET EXCEEDED]: Your previous "thought" was ${lastThoughtLen} chars (over the ~250-char / 35-word limit). Keep "thought" STRICTLY to 1–2 crisp sentences under 35 words this turn (never list elements or ramble).\n`
      : '';

  const scopedActiveRecord = plannerActive ? task_db_view?.active_task || null : null;
  const subTasksForPrompt = plannerActive
    ? Array.isArray(scopedActiveRecord?.sub_tasks) && scopedActiveRecord!.sub_tasks.length > 0
      ? scopedActiveRecord!.sub_tasks
      : Array.isArray(active_task?.sub_tasks)
        ? active_task.sub_tasks
        : []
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

  const recentTasksSection = plannerActive && task_db_view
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
          ...(plannerActive && rawTaskSource.id ? { id: rawTaskSource.id } : {}),
          title: rawTaskSource.title || '',
          summary: rawTaskSource.summary || '',
          ...(rawTaskSource.approach ? { approach: rawTaskSource.approach } : {}),
          status: rawTaskSource.status || 'processing',
          ...(!director_mission && rawTaskSource.original_prompt
            ? { original_prompt: rawTaskSource.original_prompt }
            : {}),
          ...(plannerActive && typeof rawTaskSource.plan_revision === 'number'
            ? { plan_revision: rawTaskSource.plan_revision }
            : {}),
          ...(plannerActive && rawTaskSource.last_replan_reason
            ? { last_replan_reason: rawTaskSource.last_replan_reason }
            : {}),
          ...(plannerActive && rawTaskSource.active_sub_task_id
            ? { active_sub_task_id: rawTaskSource.active_sub_task_id }
            : {}),
        },
        null,
        2
      )
    : 'No task registered. Create a clear task and strategic approach.';

const autoGearBanner = autoGear
    ? autoGear.level === 2
      ? `\n[AUTO GEAR 2 — THOUGHT (${autoGear.reason})]: First include a brief "thought" field (1 sentence, <= 30 words) diagnosing the current obstacle/popup/state before choosing "action".\n`
      : autoGear.level === 3
        ? `\n[AUTO GEAR 3 — DEEP REASONING (${autoGear.reason})]: Think carefully before acting. Check why recent steps stalled/looped, check required form fields/dates/trip-type, sidebars/filters, or main vs sidebar layout, and pick a genuinely different move.\n`
        : ''
    : '';
  const rawRecentObservations: PastObservationEntry[] =
    myself && Array.isArray(active_task?.recent_observations)
      ? active_task.recent_observations.slice(-PAST_OBSERVATION_LIMITS.MAX_ENTRIES)
      : [];
  const recentObservationsSection =
    rawRecentObservations.length > 0
      ? `\n[RECENT PAST OBSERVATIONS (READ-ONLY — element IDs & action buttons stripped; for recall only, NEVER target old items)]:\n${rawRecentObservations
          .map((obs, idx) => {
            const turnsAgo = rawRecentObservations.length - idx;
            return `--- (${turnsAgo} ${turnsAgo === 1 ? 'turn' : 'turns'} ago) "${obs.title || ''}" | ${formatPromptUrl(obs.url || '')} ---\n${obs.text}`;
          })
          .join('\n\n')}\n`
      : '';
  const directorMissionBanner = director_mission
    ? `\n[DIRECTOR MISSION — Step ${director_mission.steps_used}/${director_mission.max_steps}${director_mission.steps_used > director_mission.max_steps ? ' (grace)' : ''}]:
- Mission Goal: ${director_mission.goal}${director_mission.hints ? `\n- Hints: ${director_mission.hints}` : ''}
- STRICT MISSION SCOPE RULE: Execute ONLY the single [Mission Goal] above — NEVER continue on your own to check extra products or finish the whole multi-item task inside one mission! The moment THIS single goal is done (or a requested detail clearly isn't listed on the page), save findings to agent_memory.add_info and call action.type="finish" IMMEDIATELY with a brief bullet summary in "agent_text" (task_status="stop", should_call_myself=false) so control returns to the Director.\n`
    : '';
  const alreadyCheckedBanner =
    readPagePartsOnCurrentPage.length > 0
      ? `\n[ALREADY READ ON THIS PAGE — DO NOT RE-READ]:\n- Already read page part(s): ${readPagePartsOnCurrentPage.join(', ')}${readPageTotalOnCurrentPage > 0 ? ` of ${readPageTotalOnCurrentPage}` : ''}${
          nextUnreadPart !== null
            ? `\n- If you still need more details from this page, call read_page({ part: ${nextUnreadPart} }).`
            : `\n- All parts of this page have been read. Save anything found now, or finish honestly stating any missing item is "not explicitly listed on this page".`
        }\n`
      : '';
  const axtLowerForCheckpoint = String(currentLiveState?.accessibilityTree || '').toLowerCase();
  const isCheckpointPage =
    /\/checkpoint\b/i.test(String(currentUrl || '')) ||
    (axtLowerForCheckpoint.includes('i am human') &&
      (axtLowerForCheckpoint.includes('continue shopping') || /\bcontinue\b/.test(axtLowerForCheckpoint)));
  const checkpointBanner = isCheckpointPage
    ? `\n[CHECKPOINT / HUMAN CHECK PAGE]:\nComplete this in 2 clicks ONLY: (1) click the "I am human" checkbox/button if NOT already checked, (2) click the "Continue shopping" / "Continue" button. Do NOT type into the search bar, press Enter, call read_page, or navigate away on this page!\n`
    : '';
  const visitedContentUrls: Array<{ key: string; url: string; title?: string }> = Array.isArray(active_task?.visited_urls)
    ? active_task.visited_urls.filter((v: any) => v && typeof v.url === 'string')
    : [];
  const currentVisitedCanonical = canonicalizeVisitedContentUrl(currentUrl);
  const visitedPagesBanner =
    visitedContentUrls.length > 0
      ? `\n[ALREADY OPENED / CHECKED PAGES — DO NOT RE-OPEN]:\n${visitedContentUrls
          .slice(-12)
          .map((v) => {
            const isCurrent = Boolean(currentVisitedCanonical && currentVisitedCanonical.key === v.key);
            return `  * ${v.title ? `"${v.title}" — ` : ''}${v.url}${isCurrent ? ' (CURRENT PAGE — finish inspecting here, then move to a DIFFERENT item)' : ''}`;
          })
          .join('\n')}\n`
      : '';
  const duplicatePageBanner = active_task?.reopened_visited_url
    ? `\n[DUPLICATE PAGE OPENED — LEAVE THIS ITEM]:\nYou already opened and checked "${formatPromptUrl(currentUrl)}" earlier. Do NOT inspect it again — call go_back (or switch_tab / navigate to [RECENT SEARCH RESULTS URL]) and pick an UNVISITED candidate!\n`
    : '';
  const lastSearchUrlBanner =
    active_task?.last_search_url && active_task.last_search_url !== currentUrl
      ? `\n[RECENT SEARCH RESULTS URL (exact observed — safe for navigate/open_tab)]: ${formatPromptUrl(active_task.last_search_url, 260)}\n`
      : '';
  const displayCurrentUrl = formatPromptUrl(currentUrl);
  const searchCatalogSection =
    searchCatalog.length > 0
      ? `\n[SEARCH / PRODUCT CATALOG — FULL PAGE SCAN (${searchCatalog.length} items; NO BLIND SCROLLING NEEDED)]:\nRead ALL candidates below (includes offscreen results). Skip [SPONSORED — SKIP] items and open an unvisited candidate with open_tab("https://...") using the EXACT URL after "->" (works even offscreen; NEVER pass a Search button/input el-X to open_tab)!\n${searchCatalog
          .map(
            (item) =>
              `  #${item.index}${item.sponsored ? ' [SPONSORED — SKIP]' : ''}${item.elId ? ` [${item.elId}]` : ''} "${item.title}"${item.price ? ` | ${item.price}` : ''}${item.rating ? ` | ${item.rating}` : ''} -> ${item.url}`
          )
          .join('\n')}\n`
      : '';

  const currentTurnPrompt = `
=== CURRENT INVOCATION ===
[myself]: ${myself ? 'true (Autonomous continuation)' : 'false (User initiated)'}
[timestamp]: ${timestamp}
[user_prompt]: ${user_prompt || '(None - autonomous step)'}
[SCREENSHOT STATUS]: ${screenshotStatusLine}
${directorMissionBanner}${checkpointBanner}${duplicatePageBanner}${alreadyCheckedBanner}${visitedPagesBanner}${lastSearchUrlBanner}${lastOutcomeBanner}${lastErrorBanner}${needsFinalAnswerBanner}${workspacePlaybookBanner}${gridBatchNudgeBanner}${overVerifyNudgeBanner}${repeatWarningBanner}${failedBanner}${scrollWasteBanner}${routePivotBanner}${samePathSpinBanner}${thoughtBudgetBanner}${failedRoutesBanner}
[REAL BROWSER STATE]:
- Total Open Tabs: ${tabsList.length}
- Active Tab: ${activeTabSummary}
- Current Title: "${currentTitle}"
- Current URL: ${displayCurrentUrl}
- Focused Element: ${currentLiveState?.focusedElement ? JSON.stringify(currentLiveState.focusedElement) : 'none'}
- Open Tabs (pass the exact tab_id string like "tab-2" WITHOUT brackets to switch_tab / close_tab):
${tabsList
  .map((t: any, idx: number) =>
    t.id === activeTabId
      ? `  * tab_id="${t.id}" [ACTIVE] (${idx + 1}/${tabsList.length}) (current page above)`
      : `  * tab_id="${t.id}" [BACKGROUND] (${idx + 1}/${tabsList.length}) | "${t.title}" | ${formatPromptUrl(t.url)}`
  )
  .join('\n')}

[SCROLL & OFFSCREEN ELEMENTS]:
${scrollHintLines.join('\n')}

${recentTasksSection ? `${recentTasksSection}\n\n` : ''}[ACTIVE TASK STATE]:
${activeTaskBlock}${
    plannerActive
      ? `\n- Sub-Tasks To-Do Checklist (${subTasksForPrompt.filter((s: any) => s.status === 'completed').length}/${subTasksForPrompt.length} completed):\n${subTaskChecklistText}`
      : ''
  }

[AGENT WORKING MEMORY / DURABLE RAM (HISTORY DROPS OLDEST TURNS BEYOND ~8-14)]:
${memoryCapacityLine}${memoryWarningLine}
${incomingMemoryState.memory.entries.length > 0 ? incomingMemoryState.memory.entries.map((e) => `[${e.id}] ${e.text}`).join('\n') : '(Empty — store only durable page facts/URLs/specs/disqualifications you will need after history trims, 1 consolidated entry per item via add_info/update_info. Pass {} on routine navigation/UI steps.)'}
${recentObservationsSection}${searchCatalogSection}
[VIEWPORT TEXT RENDER (VTR) — Viewport Controls & Rendered Page Content (check SCROLL section above for off-screen controls/content)]:
${currentLiveState?.accessibilityTree || '(No rendered controls or visible content found in current viewport)'}

${needsFinalAnswer ? needsFinalAnswerBanner : ''}${autoGearBanner}${searchCatalog.length > 0 && !isWorkspaceMode && !needsFinalAnswer ? `[SEARCH CATALOG ACTIVE]: Open unvisited non-sponsored candidates directly from [SEARCH / PRODUCT CATALOG] via open_tab("<url>") or open_tab("el-X") without blind scrolling.\n` : isLongPage && readPagePartsOnCurrentPage.length === 0 && !isWorkspaceMode && !needsFinalAnswer ? `[TIP — READ FULL PAGE IN CHUNKS]: Tall page (${maxScrollYVal}px). If needed facts aren't visible after quick browsing (~2 scrolls), call read_page({ part: 1 }) to read clean, full-page text in sequential chunks (1/N -> 2/N -> 3/N).\n` : isLongPage && nextUnreadPart !== null && !isWorkspaceMode && !needsFinalAnswer ? `[TIP — STOP IF ANSWERED]: Already read part(s) ${readPagePartsOnCurrentPage.join(', ')}. If you already have the answer, call 'finish' now (do NOT keep reading/scrolling). Call read_page({ part: ${nextUnreadPart} }) only if a requested detail is genuinely missing.\n` : ''}${myself && !hasAnyStoredMemory && historyLengthCount >= 3 ? `[MEMORY CHECK]: Memory is still EMPTY — if you are NOT ready to finish yet, save target facts/candidates via agent_memory.add_info (or {} if nothing relevant is on screen) before scrolling or leaving.\n` : ''}Decide your immediate next 'action' (with 'type' and short 'summary'), REQUIRED 'agent_memory' (use {} if unchanged, or add_info/update_info/del_info/failed_routes), 'should_call_myself', and 'task_status'.
${
  needsFinalAnswer
    ? `${customThoughtActive ? `Keep 'thought' STRICTLY 1-2 short sentences under 35 words (<= 250 chars). ` : ''}REQUIRED: Include a non-empty 'agent_text' containing the exact answer to the user's request (or pick a 'scroll'/'click' action if you haven't read it on the page yet). Return valid JSON.`
    : autoGear?.level === 2
      ? `Write a brief 1-sentence 'thought' (<= 30 words) first, then pick your 'action' and 'agent_memory' ({} if unchanged). Omit 'visual_summary', 'task', and mid-task 'agent_text'. Return valid JSON.`
      : customThoughtActive
        ? `Keep 'thought' STRICTLY 1-2 short sentences under 35 words (<= 250 chars). Always include 'agent_memory' ({} if unchanged, or add_info/update_info/del_info); omit 'visual_summary', ${plannerActive ? `'task' (unless updating sub-tasks/changing approach)` : `'task' (unless changing approach)`}, and mid-task 'agent_text' (include 'agent_text' only for finish/pause). Return valid JSON.`
        : `Always include 'agent_memory' ({} if unchanged, or add_info/update_info/del_info); omit 'visual_summary', ${plannerActive ? `'task' (unless updating sub-tasks/changing approach)` : `'task' (unless changing approach)`}, and mid-task 'agent_text' (include 'agent_text' only for finish/pause). Return valid JSON.`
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
  customThoughtEnabled: boolean = !nativeReasoningActive,
  plannerEnabled: boolean = false,
  requireAgentText: boolean = false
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
        description: 'Visible label/text for secondary click_visual (e.g. "Continue" — never el-X)',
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
      part: {
        type: 'number',
        description: '1-indexed chunk number for read_page (1, 2, 3, ...). Start at 1 and increment only if needed information is still missing.',
      },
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
      ...(plannerEnabled
        ? {
            why_failed: {
              type: 'string',
              description:
                'REQUIRED when action.type="request_replan": explain why the current sub-task plan failed and what blocked it so the Planner can build a better plan.',
            },
          }
        : {}),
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
        description: 'OPTIONAL — omit on routine steps (harness fills empty string). Only include if noting a critical visual anomaly.',
      },
      agent_text: {
        type: 'string',
        description: requireAgentText
          ? 'REQUIRED non-empty string: write the complete, grounded final answer to the user request here (never omit or write a generic "Task complete" message).'
          : 'OPTIONAL on mid-task steps — omit during normal clicks/typing/scrolling. REQUIRED when action.type="finish" (final answer) or task_status="pause" (message/question to user).',
      },
      should_call_myself: {
        type: 'boolean',
        description:
          `Autonomous loop flag. Set TRUE on every active mid-task browser step (click, type, navigate, scroll, open_tab, switch_tab, request_screenshot${plannerEnabled ? ', request_replan' : ''}, etc.) whenever more steps remain. Set FALSE ONLY when finished (action.type="finish", task_status="stop") or pausing for user reply, choice, confirmation, or login (action.type="wait", task_status="pause").`,
      },
      task: {
        type: 'object',
        description: plannerEnabled
          ? 'OPTIONAL — omit on routine steps (harness preserves [ACTIVE TASK STATE]). Include ONLY when updating completed_sub_task_ids / active_sub_task_id, changing approach, or starting a new task.'
          : 'OPTIONAL — omit on routine steps (harness preserves [ACTIVE TASK STATE]). Include ONLY when changing approach or starting a new task.',
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
          approach: { type: 'string' },
          status: { type: 'string' },
          ...(plannerEnabled
            ? {
                completed_sub_task_ids: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Optional list of sub-task IDs from [ACTIVE TASK STATE] that are now completed (e.g. ["st-1"]).',
                },
                active_sub_task_id: {
                  type: 'string',
                  description: 'Optional ID of the sub-task currently being executed (e.g. "st-2").',
                },
              }
            : {}),
        },
      },
      task_status: {
        type: 'string',
        enum: ['processing', 'pause', 'stop'],
        description:
          'processing = auto-run next step immediately (should_call_myself=true); pause = stop and wait for user reply/choice/confirmation/login (should_call_myself=false); stop = task finished (action.type="finish", should_call_myself=false)',
      },
      agent_memory: {
        type: 'object',
        description: `REQUIRED on EVERY turn — pass {} during routine navigation/UI steps. Otherwise use add_info/update_info/del_info/failed_routes to maintain a clean fact sheet (max ${AGENT_MEMORY_LIMITS.MAX_ENTRIES} slots / ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars; oldest evict first). Save durable page facts/URLs/disqualifications (1 consolidated entry per item via update_info), NEVER temporary UI states or plans.`,
        properties: {
          add_info: {
            type: 'array',
            description: 'Optional list of new durable facts to save into indexed memory ([1], [2], ...): verified specs, prices, ratings, policies, URLs, or 1-line disqualification reasons. Skip UI chatter or duplicates.',
            items: { type: 'string' },
          },
          update_info: {
            type: 'array',
            description: 'Optional list of edits to existing entries by stable ID: [{ "id": 1, "text": "updated content" }].',
            items: {
              type: 'object',
              properties: {
                id: { type: 'number' },
                text: { type: 'string' },
              },
              required: ['id', 'text'],
            },
          },
          del_info: {
            type: 'array',
            description: 'Optional list of obsolete entry IDs to delete (e.g. [1, 3]). Remaining IDs stay fixed.',
            items: { type: 'number' },
          },
          failed_routes: {
            type: 'array',
            description: `Optional list of blocked/broken domains or routes (max ${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES}, protected) to NEVER revisit.`,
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
      'agent_memory',
      ...(requireAgentText ? ['agent_text'] : []),
      'should_call_myself',
      'task_status',
    ],
  };
}
