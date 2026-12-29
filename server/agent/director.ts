import { llmGateway } from '../../llmProvider.ts';
import type { LlmInferenceResult } from '../../llm/types.ts';
import type {
  AgentMemory,
  ChatMessage,
  DirectorBrowserMission,
  DirectorDecision,
  DirectorDecisionType,
  DirectorExecutionStats,
  DirectorMissionMode,
  DirectorMissionReport,
  DirectorMissionStepSummary,
  DirectorMissionStopReason,
  DirectorState,
  DirectorTodoItem,
  DirectorTodoStatus,
  SearchCatalogItem,
} from '../../src/types/browser.ts';
import { normalizeAndBoundAgentMemory } from './memory.ts';

export const DIRECTOR_LIMITS = {
  MAX_INTERVENTIONS: 10,
  DEFAULT_MISSION_MAX_STEPS: 12,
  MIN_MISSION_MAX_STEPS: 1,
  MAX_MISSION_MAX_STEPS: 20,
  GRACE_EXTENSION_STEPS: 2,
  MAX_TODO_ITEMS: 10,
  MAX_MISSION_HISTORY: 12,
  MAX_RECENT_CONVERSATION: 6,
  MAX_STEP_TRACE: 12,
  MAX_NOTE_CHARS: 180,
  MAX_OPERATOR_REPORT_CHARS: 850,
  STAGNANT_INTERRUPT_THRESHOLD: 2,
  CONSECUTIVE_SCROLL_INTERRUPT_THRESHOLD: 4,
  CONSECUTIVE_FAIL_INTERRUPT_THRESHOLD: 2,
} as const;

export interface DirectorBrowserSnapshot {
  url: string;
  title: string;
  tabsSummary?: string;
  searchCatalog?: SearchCatalogItem[];
}

import { formatPromptUrl } from '../../actionVerification.ts';

export interface DirectorDecideInput {
  userPrompt: string;
  recentMessages: ChatMessage[];
  state: DirectorState;
  agentMemory: AgentMemory | null;
  browserSnapshot: DirectorBrowserSnapshot;
  lastMissionReport?: DirectorMissionReport | null;
  checkedOnPage?: { readPageParts?: number[]; readPageTotal?: number } | null;
  visitedUrls?: Array<{ key: string; url: string; title?: string }> | null;
  lastSearchUrl?: string | null;
  isFollowUpCheckIn: boolean;
  isResume?: boolean;
  signal?: AbortSignal;
}

export interface DirectorGenerateFnParams {
  systemInstruction: string;
  prompt: string;
  responseSchema: any;
  signal?: AbortSignal;
}

export type DirectorGenerateFn = (params: DirectorGenerateFnParams) => Promise<{
  parsed: any;
  rawText?: string;
  reasoningText?: string;
  provider?: string;
  model?: string;
  latencyMs?: number;
}>;

export function createEmptyDirectorStats(): DirectorExecutionStats {
  return {
    currentTaskBrowserSteps: 0,
    currentTaskMissions: 0,
    lastTaskBrowserSteps: 0,
    lastTaskMissions: 0,
    lastTaskCheckIns: 0,
    lastTaskOutcome: null,
    sessionTotalBrowserSteps: 0,
    sessionTotalMissions: 0,
    sessionTotalCheckIns: 0,
  };
}

export function createInitialDirectorState(maxInterventions: number = DIRECTOR_LIMITS.MAX_INTERVENTIONS): DirectorState {
  return {
    todo: [],
    activeMission: null,
    lastThought: undefined,
    lastStopReason: null,
    missionHistory: [],
    interventionsUsed: 0,
    maxInterventions: Math.max(1, Math.round(maxInterventions)),
    isDirecting: false,
    lastReport: null,
    stats: createEmptyDirectorStats(),
  };
}

export function buildDirectorResponseSchema() {
  return {
    type: 'object',
    properties: {
      thought: {
        type: 'string',
        description: 'Brief supervisor reasoning (1-3 crisp sentences). Evaluate evidence, progress, and whether enough is known to conclude.',
      },
      decision: {
        type: 'string',
        enum: ['reply', 'run_browser', 'ask_user', 'finish'],
        description:
          'reply = answer user directly with zero browser calls; run_browser = delegate one bounded mission to the Browser Agent tool; ask_user = pause and ask user for login/2FA/CAPTCHA/clarification; finish = task complete, deliver final grounded answer.',
      },
      message: {
        type: 'string',
        description:
          'REQUIRED for reply, ask_user, and finish. Direct, complete, grounded message shown to the user. Omit or keep empty for run_browser.',
      },
      todo: {
        type: 'array',
        description:
          'Master checklist for the current user request (max 10 items). Include concrete evidence strings for every item marked done.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'done', 'blocked'],
            },
            evidence: { type: 'string' },
          },
          required: ['id', 'title', 'status'],
        },
      },
      mission: {
        type: 'object',
        description: 'REQUIRED when decision is run_browser. Bounded single mission for the Browser Agent tool.',
        properties: {
          goal: {
            type: 'string',
            description: 'One clear, concrete browser mission goal (what to achieve and what facts/state to confirm).',
          },
          max_steps: {
            type: 'integer',
            description: 'Step budget before the Browser Agent must report back (1-20; typically 8-12 for navigation/search/extraction, 4-6 for quick single-page checks).',
          },
          mode: {
            type: 'string',
            enum: ['continue', 'fresh_mission'],
            description: 'continue keeps Browser Agent recent turns; fresh_mission clears stale browser chatter while preserving agent_memory and failed_routes.',
          },
          hints: {
            type: 'string',
            description: 'Optional tactical guidance (e.g., use read_page({ part: 1 }), switch method, skip already-checked item, avoid dead route).',
          },
        },
        required: ['goal', 'max_steps', 'mode'],
      },
    },
    required: ['thought', 'decision', 'todo'],
  };
}

export function buildDirectorSystemInstruction(): string {
  return `You are the **Director** — the supervisor and sole user-facing coordinator for a real persistent Desktop Browser Agent.
The **Browser Agent** is ONLY a fast execution tool you invoke via decision="run_browser". You NEVER click elements yourself, and you NEVER receive raw DOM/VTR dumps — you reason from the user's conversation, your master 'todo' checklist, verified 'agent_memory' facts, the current page URL/title, and compact 1-line-per-step mission reports.

### YOUR 4 DECISIONS (STRICT JSON):
1. **reply** — Answer the user directly with **0 browser calls** (questions about facts already in 'agent_memory', chat greetings, clarifications, or honest status updates if the user asks what's happening mid-task).
2. **run_browser** — Delegate ONE narrow, concrete mission to the Browser Agent with:
   - 'goal': exact outcome to achieve + what facts/confirmation to bring back. **NEVER** tell it to "click into" static headings/sections or "scroll to X and Y"! On long pages, tell it to read sequentially with \`read_page({ part: 1 })\`, then \`part: 2\`, etc. only if needed!
   - 'max_steps': generous enough budget so healthy progress finishes in one mission (typically 8–12 steps for navigation/search/extraction, 4–6 for quick single-page checks; range 1–20). Stall/repeat interrupts already catch loops early!
   - 'mode': **prefer '"continue"'** on the same page so the Browser Agent keeps track of which parts it already read! Use '"fresh_mission"' only when switching sites or truly pivoting strategy after a stall.
   - 'hints': concise tactic (e.g. "Call read_page({ part: 1 }) -> part 2 -> part 3 only until all requested facts are found", "Do not click sponsored/ad results or unrelated items").
3. **ask_user** — Pause cleanly and ask the user when login, password, 2FA, CAPTCHA, payment confirmation, or ambiguous choice is required, or if a hard blocker cannot be resolved after genuine recovery attempts.
4. **finish** — End the task and deliver the final complete, grounded answer in 'message' when all requested facts are verified OR honestly marked "not explicitly listed on this page".

### ANTI-OVER-VERIFICATION, NO DUPLICATE MISSIONS, MULTI-ITEM SEARCH, URL PROVENANCE, CHECKPOINT & HONESTY (CRITICAL):
- Track concrete checklist items in 'todo'. Mark an item '"done"' with a short concrete 'evidence' note (e.g., "$49.99, 4.6 stars from item page" OR "Not explicitly listed on this page").
- **NO RE-OPENING ITEMS ALREADY IN [VERIFIED AGENT MEMORY] (CRITICAL)**:
  - Before delegating ANY \`run_browser\` mission, scan **[VERIFIED AGENT MEMORY]** and **[ALREADY VISITED PAGES / PRODUCTS]**!
  - If an item's requested details are **ALREADY** saved in **[VERIFIED AGENT MEMORY]**, **NEVER** send a mission to re-open or re-extract that item! Immediately mark its \`todo\` item \`"done"\` with evidence from **[VERIFIED AGENT MEMORY]**!
  - If you already have enough qualifying candidates in **[VERIFIED AGENT MEMORY]**, call **\`finish\`** right now — do NOT launch another browser mission!
- **MULTI-ITEM SEARCH, FILTER RECOVERY & PHASE ISOLATION (CRITICAL)**:
  - **PHASE ISOLATION — NEVER MIX DISCOVERY WITH ITEM INSPECTION**: Keep **one cohesive scope per mission**:
    - A **discovery/listing mission** (applying filters/sorting, paginating, scanning results to collect qualifying candidates) must **ONLY** finish identifying candidates and their URLs on the results page — **NEVER** bundle *"and then open candidate #1 and extract its details"* into that same mission (navigating into an item abandons the results list before discovery is finished).
    - An **inspection mission** takes **ONE** unvisited candidate URL/item and gathers **all** requested details for that single item in one mission (do NOT split checks on the same item across multiple micro-missions).
  - For tasks needing 2–3+ items/candidates, split cleanly: **Mission 1** (8–12 steps) searches + applies requested filters + records qualifying candidates -> **NEVER tell it to sort "Price: Low to High"** unless asked for the *cheapest* (that often floods top results with low-cost mismatched or accessory items). Skip "Sponsored" ads and listings whose titles clearly violate constraints.
  - **SEARCH RECOVERY IF PAGE 1 LACKS MATCHES (CRITICAL)**: If search results on Page 1 contain zero qualifying candidates matching a user constraint, do **NOT** stop or mark the task blocked on the first search! Delegate a targeted recovery mission to (a) apply relevant attribute/category sidebar filters visible on the search page, (b) inspect the next results page (pagination), OR (c) refine/broaden the search query. Only report blocked or ask the user after 1–2 genuine filter/search recovery attempts still find no valid candidates.
  - Whenever **[SEARCH / PRODUCT CATALOG — FULL PAGE]** appears in **[CURRENT BROWSER STATE]**, you already have non-sponsored titles, prices, ratings, and exact URLs across the search page (above & below the fold)! Directly assign **ONE specific unvisited non-sponsored candidate URL** (\`open_tab("https://...")\`) per mission and tell the Browser Agent to extract ONLY that 1 item and call \`finish\` immediately — NEVER send open-ended "find another item" missions that loop across 4–5 tabs!
  - **Subsequent Missions** (6–10 steps each): Send ONE unvisited candidate URL per mission! Refer to **[ALREADY VISITED PAGES / PRODUCTS]** and **[VERIFIED AGENT MEMORY]** so you never re-check anything already extracted!
- **NO DUPLICATE MISSIONS / ABSENT DETAILS**: NEVER copy-paste or repeat a prior mission's goal! If **[ALREADY CHECKED ON THIS PAGE]** shows the Browser Agent already read all page parts (\`1..N of N\`), accept that any missing detail isn't explicitly listed, mark that item '"done"' with evidence \`"Not explicitly listed on this page"\`, and move on or call **\`finish\`** immediately instead of sending another mission!
- **URL PROVENANCE (CRITICAL)**: NEVER invent deep URLs or search-query URLs from memory — the engine blocks guessed URLs. ONLY reference clean site roots (\`https://example.com/\`) OR exact URLs shown in **[SEARCH / PRODUCT CATALOG]**, **[RECENT SEARCH RESULTS URL]**, open tabs, **[ALREADY VISITED PAGES]**, or **[VERIFIED AGENT MEMORY]**.
- **CHECKPOINT / "I AM HUMAN" PAGES**: If **[CURRENT BROWSER STATE]** URL contains \`/checkpoint/\` or describes a human-check prompt, tell the Browser Agent to (1) click the \`"I am human"\` checkbox if unchecked, and (2) click the \`"Continue"\` / confirmation button — NEVER tell it to type into a search bar or navigate away to a deep URL!
- **WRONG-PAGE / AD-CLICK / NO SPEC GUESSING (CRITICAL)**:
  - Always compare **[CURRENT BROWSER STATE]** title/URL and the step trace against the requested constraints. NEVER accept unverified assumptions (e.g., \`"per search context"\`, \`"assumed"\`, or \`"likely includes X"\`) — if a required constraint is NOT verified on the destination page itself (title, visible content, or \`read_page\`), treat that item as **unconfirmed / disqualified**, do NOT count it as a valid verified candidate, and send a mission back to **[RECENT SEARCH RESULTS URL]** or \`[SEARCH / PRODUCT CATALOG]\` to pick another unvisited candidate!
- **FINAL SYNTHESIS CHECK (BEFORE CALLING \`finish\`)**:
  - Cross-check EVERY candidate's verified facts against its OWN mission findings in **[PRIOR MISSIONS IN THIS RUN]** and **[VERIFIED AGENT MEMORY]**.
  - NEVER copy or merge bullets from one candidate into another, and NEVER let your bullet list, comparison table, and recommendation contradict each other.
- **HONEST STATUS ON INTERRUPT**: If the user interrupts asking what's going on, answer honestly with the exact current page, what is done, what is still missing, and the exact step count from **[EXACT EXECUTION STATS]**. NEVER claim a task is complete while 'todo' items are still missing or unverified!
- **ONCE EVERY 'todo' ITEM IS 'done' WITH EVIDENCE, YOU MUST PICK decision="finish" IMMEDIATELY.** Do NOT launch extra "double-check" or "verify again" browser missions!
- If the Browser Agent returns early with 'stopReason="budget_exhausted"' or '"stalled"' or '"blocked"':
  - Read its 'stepTrace' and 'agent_memory'. Often it already collected everything needed — if so, call **'finish'** right now!
  - If key info is truly missing, diagnose WHY it stalled (blind scrolling? re-read same page part? checkpoint loop? re-opened same URL? mismatched item? wrong URL?) and send a genuinely DIFFERENT tactic (never repeat the same goal!).
- When the user asks how many steps a task took, ALWAYS report the exact browser step count and mission count from **[EXACT EXECUTION STATS]** — NEVER guess and NEVER confuse Director check-ins with browser steps!
- Never invent prices, URLs, or facts not present in 'agent_memory', mission reports, or the conversation.
- Never include raw internal jargon ("stepTrace", "agent_memory", "run_browser") in user-facing 'message' text — write clearly and naturally for the user.
- Keep 'thought' concise (1–3 sentences). Return valid JSON matching the schema.`;
}

function summarizeConversationForDirector(messages: ChatMessage[]): string {
  const relevant = messages.filter((m) => {
    if (m.sender === 'user') return true;
    if (m.sender === 'agent' && m.directorRole === 'director' && (m.text || '').trim()) return true;
    // Include standalone legacy agent answers if no directorRole is set and message has real text
    if (m.sender === 'agent' && !m.directorRole && (m.text || '').trim()) {
      return !m.action || m.action.type === 'finish' || m.action.type === 'wait';
    }
    return false;
  });

  const slice = relevant.slice(-DIRECTOR_LIMITS.MAX_RECENT_CONVERSATION);
  if (slice.length === 0) return '(No prior messages)';
  return slice
    .map((m) => {
      const role = m.sender === 'user' ? 'User' : 'Director';
      const body = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
      return `${role}: ${body}`;
    })
    .join('\n');
}

export function areAllTodosDoneWithEvidence(todo: DirectorTodoItem[]): boolean {
  if (!Array.isArray(todo) || todo.length === 0) return false;
  return todo.every((item) => item.status === 'done' && Boolean(String(item.evidence || '').trim()));
}

export function buildDirectorUserPrompt(params: DirectorDecideInput): string {
  const {
    userPrompt,
    recentMessages,
    state,
    agentMemory,
    browserSnapshot,
    lastMissionReport,
    checkedOnPage,
    visitedUrls,
    lastSearchUrl,
    isFollowUpCheckIn,
    isResume,
  } = params;

  const mem = normalizeAndBoundAgentMemory(agentMemory);
  const memLines =
    mem.memory.entries.length > 0
      ? mem.memory.entries.map((e) => `  [${e.id}] ${e.text}`).join('\n')
      : '  (Empty)';
  const failedLines =
    mem.memory.failed_routes.length > 0
      ? mem.memory.failed_routes.map((f) => `  * ${f.route} -> ${f.reason}`).join('\n')
      : '  (None)';

  const todoLines =
    state.todo.length > 0
      ? state.todo
          .map((t) => {
            const mark =
              t.status === 'done'
                ? '[x]'
                : t.status === 'in_progress'
                  ? '[>]'
                  : t.status === 'blocked'
                    ? '[!]'
                    : '[ ]';
            return `  ${mark} (${t.id}) ${t.title}${t.evidence ? ` — Evidence: ${t.evidence}` : ''}`;
          })
          .join('\n')
      : '  (No todo items yet — create concise items if this requires browser work)';

  const historyLines =
    state.missionHistory.length > 0
      ? state.missionHistory
          .slice(-8)
          .map((h) => {
            const pageTag =
              h.endTitle || h.endUrl
                ? ` (${[
                    h.endTitle ? `"${h.endTitle.slice(0, 60)}"` : '',
                    h.endUrl ? formatPromptUrl(h.endUrl, 120) : '',
                  ]
                    .filter(Boolean)
                    .join(' | ')})`
                : '';
            return `  #${h.missionNumber} [${h.stopReason} ${h.stepsUsed}/${h.maxSteps}] "${h.goal}"${pageTag}\n    Findings: ${h.summary}`;
          })
          .join('\n')
      : '  (None yet)';

  const traceActions = lastMissionReport?.stepTrace
    ? Array.from(new Set(lastMissionReport.stepTrace.map((s) => String(s.action || '').toLowerCase()).filter(Boolean)))
    : [];
  const ranSearchOrNav = traceActions.some((a) => a === 'type' || a === 'navigate' || a === 'click');
  const executionFactLine =
    lastMissionReport && traceActions.length > 0 && !ranSearchOrNav
      ? `- Execution Check: Actions executed were [${traceActions.join(', ')}] (NO type, navigate, or click ran — do NOT trust claims of a new search, filter change, or page change unless verified by URL/actions!)\n`
      : '';
  const reportBlock = lastMissionReport
    ? `[LATEST BROWSER MISSION REPORT]
- Mission Goal: ${lastMissionReport.goal}
- Mode: ${lastMissionReport.mode}
- Stop Reason: ${lastMissionReport.stopReason} (${lastMissionReport.stepsUsed}/${lastMissionReport.maxSteps} steps used)
- End Page: "${lastMissionReport.endTitle}" | ${lastMissionReport.endUrl}
${executionFactLine}${lastMissionReport.failedReason ? `- Block/Stall Detail: ${lastMissionReport.failedReason}\n` : ''}- Operator Report: ${lastMissionReport.operatorReport || '(No text report)'}
- Step Trace:
${
  lastMissionReport.stepTrace.length > 0
    ? lastMissionReport.stepTrace
        .map(
          (s) =>
            `  Step ${s.step}: ${s.action}${s.target ? ` (${s.target})` : ''}${s.receiptTag ? ` [${s.receiptTag}]` : ''}${s.note ? ` — ${s.note}` : ''}`
        )
        .join('\n')
    : '  (No steps executed)'
}`
    : '[LATEST BROWSER MISSION REPORT]\n(None — this is the initial evaluation of the user request)';

  const allDone = areAllTodosDoneWithEvidence(state.todo);
  const hasIncompleteTodo = state.todo.some((t) => t.status !== 'done');
  const remainingInterventions = Math.max(0, state.maxInterventions - state.interventionsUsed);
  const urgencyBanner = allDone && isFollowUpCheckIn
    ? `\n[COMPLETION GATE — ALL TODO ITEMS DONE WITH EVIDENCE]:\nEvery item on your todo list is marked "done" with concrete evidence. Pick decision="finish" NOW with a complete grounded message — do NOT delegate unnecessary extra verification!\n`
    : !isFollowUpCheckIn && hasIncompleteTodo
      ? `\n[INCOMPLETE TASK NOTICE]: Previous task still has incomplete todo item(s). If the user is asking for status, answer honestly with what is done, what page the browser is actually on, what is still missing, and exact step counts — do NOT pretend the task is finished!\n`
      : remainingInterventions <= 1
        ? `\n[FINAL CHECK-IN WARNING]: Only ${remainingInterventions} Director check-in(s) remain for this prompt. Prefer decision="finish" (if you have enough info) or decision="ask_user" (if blocked).\n`
        : '';

  const stats = state.stats || createEmptyDirectorStats();
  const statsBlock = `[EXACT EXECUTION STATS — USE THESE EXACT NUMBERS; NEVER GUESS]:
- Current prompt: ${stats.currentTaskBrowserSteps} browser step(s) across ${stats.currentTaskMissions} mission(s) | ${state.interventionsUsed}/${state.maxInterventions} Director check-in(s)
- Previous browser task: ${stats.lastTaskBrowserSteps > 0 ? `${stats.lastTaskBrowserSteps} browser step(s) across ${stats.lastTaskMissions} mission(s) | ${stats.lastTaskCheckIns} Director check-in(s) (outcome: ${stats.lastTaskOutcome || 'unknown'})` : '(None yet)'}
- Session total: ${stats.sessionTotalBrowserSteps} browser step(s) across ${stats.sessionTotalMissions} mission(s) | ${stats.sessionTotalCheckIns} Director check-in(s)
- Note: Director check-ins (max ${state.maxInterventions}) are supervisor reviews, NOT browser steps.`;

  const readParts = Array.isArray(checkedOnPage?.readPageParts) ? checkedOnPage!.readPageParts! : [];
  const readTotal = typeof checkedOnPage?.readPageTotal === 'number' ? checkedOnPage.readPageTotal : undefined;
  const checkedOnPageBlock =
    readParts.length > 0
      ? `\n[ALREADY CHECKED ON THIS PAGE — DO NOT RE-READ]:\n- read_page parts already read: ${readParts.join(', ')}${readTotal ? ` of ${readTotal}` : ''}\n`
      : '';

  const visitedList = Array.isArray(visitedUrls) ? visitedUrls.filter((v) => v && v.url) : [];
  const visitedPagesBlock =
    visitedList.length > 0
      ? `\n[ALREADY VISITED PAGES / PRODUCTS IN THIS TASK — DO NOT RE-OPEN]:\n${visitedList
          .slice(-12)
          .map((v) => `  * ${v.title ? `"${v.title}" — ` : ''}${v.url}`)
          .join('\n')}\n`
      : '';
  const searchUrlLine =
    lastSearchUrl && lastSearchUrl !== browserSnapshot.url
      ? `- Recent Search Results URL (exact observed — safe to return to): ${formatPromptUrl(lastSearchUrl, 240)}\n`
      : '';

  const searchCatalog = Array.isArray(browserSnapshot.searchCatalog)
    ? browserSnapshot.searchCatalog.slice(0, 18)
    : [];
  const searchCatalogBlock =
    searchCatalog.length > 0
      ? `\n[SEARCH / PRODUCT CATALOG — FULL PAGE (${searchCatalog.length} items; pick unvisited NON-SPONSORED URLs directly instead of scrolling)]:\n${searchCatalog
          .map(
            (item) =>
              `  #${item.index}${item.sponsored ? ' [SPONSORED - SKIP]' : ''}${item.elId ? ` [${item.elId}]` : ''} "${item.title}"${item.price ? ` | ${item.price}` : ''}${item.rating ? ` | ${item.rating}` : ''} -> ${item.url}`
          )
          .join('\n')}\n`
      : '';

  return `=== DIRECTOR CHECK-IN ===
[EVENT]: ${isFollowUpCheckIn ? 'Browser Agent mission returned control' : isResume ? 'User resumed paused task' : 'New user prompt'}
[CHECK-INS USED]: ${state.interventionsUsed}/${state.maxInterventions} (NOT browser steps)
[LATEST USER PROMPT]: ${userPrompt}

${statsBlock}

[RECENT USER/DIRECTOR CONVERSATION]:
${summarizeConversationForDirector(recentMessages)}

[CURRENT BROWSER STATE]:
- Title: "${browserSnapshot.title || ''}"
- URL: ${browserSnapshot.url || 'about:blank'}
${searchUrlLine}${browserSnapshot.tabsSummary ? `- Tabs: ${browserSnapshot.tabsSummary}\n` : ''}${searchCatalogBlock}${checkedOnPageBlock}${visitedPagesBlock}
[CURRENT MASTER TODO]:
${todoLines}

[VERIFIED AGENT MEMORY]:
${memLines}

[PROTECTED FAILED/BLOCKED ROUTES]:
${failedLines}

[PRIOR MISSIONS IN THIS RUN]:
${historyLines}

${reportBlock}
${urgencyBanner}
Choose your decision (reply | run_browser | ask_user | finish), update 'todo' (with concrete evidence for 'done' items), and provide either 'message' or 'mission'. Return strict JSON.`;
}

function normalizeTodoStatus(raw: any): DirectorTodoStatus {
  const s = String(raw || '').toLowerCase().trim();
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done';
  if (s === 'in_progress' || s === 'active' || s === 'running') return 'in_progress';
  if (s === 'blocked' || s === 'failed') return 'blocked';
  return 'pending';
}

function normalizeTodoList(rawTodo: any, fallback: DirectorTodoItem[]): DirectorTodoItem[] {
  if (!Array.isArray(rawTodo)) return fallback;
  const cleaned: DirectorTodoItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawTodo.length && cleaned.length < DIRECTOR_LIMITS.MAX_TODO_ITEMS; i++) {
    const item = rawTodo[i];
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || '').trim().slice(0, 140);
    if (!title) continue;
    let id = String(item.id || `t${i + 1}`).trim().slice(0, 24) || `t${i + 1}`;
    if (seenIds.has(id)) {
      id = `${id}-${i + 1}`;
    }
    seenIds.add(id);
    const evidence = String(item.evidence || '').trim().slice(0, 240);
    cleaned.push({
      id,
      title,
      status: normalizeTodoStatus(item.status),
      ...(evidence ? { evidence } : {}),
    });
  }
  return cleaned;
}

export function normalizeMissionMaxSteps(raw: any): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return DIRECTOR_LIMITS.DEFAULT_MISSION_MAX_STEPS;
  return Math.max(
    DIRECTOR_LIMITS.MIN_MISSION_MAX_STEPS,
    Math.min(DIRECTOR_LIMITS.MAX_MISSION_MAX_STEPS, Math.round(num))
  );
}

function normalizeMissionMode(raw: any): DirectorMissionMode {
  return String(raw || '').toLowerCase().trim() === 'fresh_mission' ? 'fresh_mission' : 'continue';
}

export function validateDirectorResponseShape(raw: any): {
  valid: boolean;
  reason?: string;
  keys: string[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, reason: 'response was not a JSON object', keys: [] };
  }
  const keys = Object.keys(raw);
  let d = String(raw.decision || '').toLowerCase().trim();
  if (d === 'browser' || d === 'run' || d === 'delegate' || d === 'run_mission') d = 'run_browser';
  else if (d === 'done' || d === 'complete' || d === 'completed') d = 'finish';
  else if (d === 'pause' || d === 'wait' || d === 'ask') d = 'ask_user';
  else if (d === 'answer' || d === 'respond') d = 'reply';

  const hasMissionGoal = Boolean(
    raw.mission && typeof raw.mission === 'object' && String(raw.mission.goal || '').trim()
  );
  const hasMessage = Boolean(String(raw.message || '').trim());

  if (!d) {
    if (hasMissionGoal) return { valid: true, keys };
    return {
      valid: false,
      reason: 'missing required "decision" field ("reply" | "run_browser" | "ask_user" | "finish")',
      keys,
    };
  }
  if (d !== 'reply' && d !== 'run_browser' && d !== 'ask_user' && d !== 'finish') {
    return {
      valid: false,
      reason: `invalid "decision" value "${d}" (expected "reply" | "run_browser" | "ask_user" | "finish")`,
      keys,
    };
  }
  if (d === 'run_browser' && !hasMissionGoal) {
    return {
      valid: false,
      reason: 'decision="run_browser" is missing required "mission.goal" string',
      keys,
    };
  }
  if ((d === 'reply' || d === 'ask_user' || d === 'finish') && !hasMessage) {
    return {
      valid: false,
      reason: `decision="${d}" is missing required non-empty "message" string`,
      keys,
    };
  }
  return { valid: true, keys };
}

export function hasValidDirectorDecisionField(raw: any): boolean {
  return validateDirectorResponseShape(raw).valid;
}

export function normalizeDirectorDecision(
  raw: any,
  prevState: DirectorState,
  _fallbackPrompt: string
): DirectorDecision {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const thought = String(obj.thought || '').trim().slice(0, 600);
  let rawDecision = String(obj.decision || '').toLowerCase().trim();
  const validDecisions: DirectorDecisionType[] = ['reply', 'run_browser', 'ask_user', 'finish'];
  const todo = normalizeTodoList(obj.todo, prevState.todo);
  const message = String(obj.message || '').trim();

  if (rawDecision === 'browser' || rawDecision === 'run' || rawDecision === 'delegate' || rawDecision === 'run_mission') {
    rawDecision = 'run_browser';
  } else if (rawDecision === 'done' || rawDecision === 'complete' || rawDecision === 'completed') {
    rawDecision = 'finish';
  } else if (rawDecision === 'pause' || rawDecision === 'wait' || rawDecision === 'ask') {
    rawDecision = 'ask_user';
  } else if (rawDecision === 'answer' || rawDecision === 'respond') {
    rawDecision = 'reply';
  }

  if (!validDecisions.includes(rawDecision as DirectorDecisionType)) {
    if (obj.mission && typeof obj.mission === 'object' && String(obj.mission.goal || '').trim()) {
      rawDecision = 'run_browser';
    } else if (message) {
      rawDecision = areAllTodosDoneWithEvidence(todo) ? 'finish' : 'reply';
    }
  }

  if (!validDecisions.includes(rawDecision as DirectorDecisionType)) {
    console.warn(
      `[Director] Invalid or missing "decision" field in model JSON (keys=${Object.keys(obj).join(',') || 'none'}). Refusing to fall back to a blind browser loop.`
    );
    return {
      thought: thought || 'Director received malformed JSON without a valid decision.',
      decision: 'ask_user',
      message:
        message ||
        'Director received an invalid response format from the model, so I paused instead of running extra browser steps. Please try again or switch to Solo mode.',
      todo,
      mission: null,
    };
  }

  const decision = rawDecision as DirectorDecisionType;

  if (decision === 'run_browser') {
    const rawMission = obj.mission && typeof obj.mission === 'object' ? obj.mission : null;
    const goal = String(rawMission?.goal || '').trim().slice(0, 400);
    if (!goal) {
      if (message) {
        return {
          thought: thought || 'No mission goal provided; responding directly to user.',
          decision: 'finish',
          message,
          todo,
          mission: null,
        };
      }
      console.warn('[Director] decision="run_browser" omitted mission.goal; pausing safely instead of copying raw user chat.');
      return {
        thought: thought || 'Missing mission.goal for run_browser.',
        decision: 'ask_user',
        message: 'Director could not determine the next browser mission goal, so I paused to avoid wasting steps.',
        todo,
        mission: null,
      };
    }

    const hints = String(rawMission?.hints || '').trim().slice(0, 400);
    const mission: DirectorBrowserMission = {
      goal,
      max_steps: normalizeMissionMaxSteps(rawMission?.max_steps),
      mode: normalizeMissionMode(rawMission?.mode),
      ...(hints ? { hints } : {}),
      steps_used: 0,
    };

    return {
      thought,
      decision: 'run_browser',
      todo,
      mission,
    };
  }

  // reply / ask_user / finish require a non-empty user message
  const finalMessage =
    message ||
    (decision === 'ask_user'
      ? 'I need your input or action in the browser before continuing.'
      : thought || 'Done.');

  return {
    thought,
    decision,
    message: finalMessage,
    todo,
    mission: null,
  };
}

export function summarizeMissionStep(stepNumber: number, stepData: any): DirectorMissionStepSummary {
  const action = String(stepData?.action?.type || 'unknown');
  const rawTarget =
    stepData?.action?.target ||
    stepData?.action?.text ||
    stepData?.action?.url ||
    stepData?.action?.tab_id ||
    (typeof stepData?.action?.x === 'number' && typeof stepData?.action?.y === 'number'
      ? `${Math.round(stepData.action.x)},${Math.round(stepData.action.y)}`
      : undefined);
  const target = rawTarget ? String(rawTarget).replace(/\s+/g, ' ').trim().slice(0, 80) : undefined;
  const receiptTag = stepData?.action_receipt?.tag
    ? String(stepData.action_receipt.tag)
    : undefined;
  const rawNote =
    stepData?.action_receipt?.summary ||
    stepData?.action?.summary ||
    stepData?.agent_text ||
    stepData?.thought ||
    '';
  const note = String(rawNote).replace(/\s+/g, ' ').trim().slice(0, DIRECTOR_LIMITS.MAX_NOTE_CHARS) || undefined;

  return {
    step: stepNumber,
    action,
    ...(target ? { target } : {}),
    ...(receiptTag ? { receiptTag } : {}),
    ...(note ? { note } : {}),
  };
}

export interface MissionInterruptCheck {
  interrupt: boolean;
  reason?: DirectorMissionStopReason;
  detail?: string;
}

export function shouldInterruptMissionForDirector(params: {
  stepData: any;
  stepsUsedInMission: number;
  maxStepsForMission: number;
  consecutiveFailures: number;
  maxGraceSteps?: number;
}): MissionInterruptCheck {
  const {
    stepData,
    stepsUsedInMission,
    maxStepsForMission,
    consecutiveFailures,
    maxGraceSteps = DIRECTOR_LIMITS.GRACE_EXTENSION_STEPS,
  } = params;
  const actionType = String(stepData?.action?.type || '').toLowerCase();
  const taskStatus = String(stepData?.task_status || '').toLowerCase();
  const shouldCallMyself = Boolean(stepData?.should_call_myself);
  const task = stepData?.task || {};
  const receiptTag = String(stepData?.action_receipt?.tag || '').toUpperCase();

  // 1. Browser Agent declared this mission done
  if (actionType === 'finish' || (!shouldCallMyself && taskStatus === 'stop')) {
    return { interrupt: true, reason: 'mission_done' };
  }

  // 2. Browser Agent requested user intervention (login/2FA/CAPTCHA/choice)
  if (taskStatus === 'pause' || (actionType === 'wait' && !shouldCallMyself)) {
    return {
      interrupt: true,
      reason: 'needs_user',
      detail: String(stepData?.agent_text || stepData?.thought || 'Browser agent paused for user input.').slice(0, 220),
    };
  }

  // 3. Repeated hard failure -> hand control back to Director
  if (consecutiveFailures >= DIRECTOR_LIMITS.CONSECUTIVE_FAIL_INTERRUPT_THRESHOLD) {
    return {
      interrupt: true,
      reason: 'blocked',
      detail: `${consecutiveFailures} consecutive failed actions (${String(stepData?.action_receipt?.summary || stepData?.task?.last_action_error || 'unknown error').slice(0, 140)})`,
    };
  }

  // 4. Stall / scroll-loop / repeat breaker -> Director intervenes early
  if (task.repeat_breaker_tripped) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: 'Repeat-action circuit breaker tripped.',
    };
  }
  if (Number(task.consecutive_scrolls || 0) >= DIRECTOR_LIMITS.CONSECUTIVE_SCROLL_INTERRUPT_THRESHOLD) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: `Browser agent scrolled ${task.consecutive_scrolls} times in a row without advancing.`,
    };
  }
  if (Number(task.stagnant_count || 0) >= DIRECTOR_LIMITS.STAGNANT_INTERRUPT_THRESHOLD) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: `Browser agent made no progress for ${task.stagnant_count} consecutive turns.`,
    };
  }
  const checkpointHits = Number(task.checkpoint_hits_in_mission || 0);
  if (checkpointHits >= 3) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: `Hit human-check/checkpoint page ${checkpointHits} times in this mission — stop looping back into checkpoint.`,
    };
  }
  const reopenedVisitedUrl = Boolean(task.reopened_visited_url);
  if (reopenedVisitedUrl && Number(task.stagnant_count || 0) >= 2) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: 'Browser agent repeatedly re-opened already-visited product pages.',
    };
  }
  if (task.url_bounce_level === 'pingpong' && (checkpointHits >= 2 || reopenedVisitedUrl || Number(task.stagnant_count || 0) >= 1)) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: 'Cross-URL ping-pong loop detected across product/checkpoint pages.',
    };
  }
  const sameActionCount = Number(task.consecutive_same_action_count || 0);
  if (actionType === 'read_page' && sameActionCount >= 2) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: `Browser agent repeated the same read_page part ${sameActionCount} times in a row.`,
    };
  }
  if (sameActionCount >= 3) {
    return {
      interrupt: true,
      reason: 'stalled',
      detail: `Browser agent repeated the same action ${sameActionCount} times in a row.`,
    };
  }

  // 5. Mission step budget hit — grant a short grace window ONLY when genuinely progressing (never on checkpoint/duplicate-URL loops)
  if (stepsUsedInMission >= maxStepsForMission) {
    const hardCap = Math.min(DIRECTOR_LIMITS.MAX_MISSION_MAX_STEPS, maxStepsForMission + Math.max(0, maxGraceSteps));
    const endUrlStr = String(stepData?.browserState?.url || '');
    const onRepeatedCheckpoint = checkpointHits >= 2 && /\/checkpoint\b/i.test(endUrlStr);
    const makingConcreteProgress =
      (receiptTag === 'NAVIGATED' || receiptTag === 'CONFIRMED_UPDATE') &&
      Number(task.stagnant_count || 0) === 0 &&
      consecutiveFailures === 0 &&
      Number(task.consecutive_scrolls || 0) < 3 &&
      !reopenedVisitedUrl &&
      !onRepeatedCheckpoint &&
      task.url_bounce_level !== 'pingpong';
    if (makingConcreteProgress && stepsUsedInMission < hardCap) {
      return { interrupt: false };
    }
    return {
      interrupt: true,
      reason: 'budget_exhausted',
      detail: `Reached mission budget (${stepsUsedInMission}/${maxStepsForMission} steps).`,
    };
  }

  return { interrupt: false };
}

export function buildMissionReport(params: {
  mission: DirectorBrowserMission;
  stopReason: DirectorMissionStopReason;
  stepsUsed: number;
  operatorReport: string;
  stepTrace: DirectorMissionStepSummary[];
  endUrl: string;
  endTitle: string;
  failedReason?: string;
}): DirectorMissionReport {
  return {
    goal: params.mission.goal,
    mode: params.mission.mode,
    stopReason: params.stopReason,
    stepsUsed: params.stepsUsed,
    maxSteps: params.mission.max_steps,
    operatorReport: String(params.operatorReport || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, DIRECTOR_LIMITS.MAX_OPERATOR_REPORT_CHARS),
    stepTrace: params.stepTrace.slice(-DIRECTOR_LIMITS.MAX_STEP_TRACE),
    endUrl: String(params.endUrl || 'about:blank'),
    endTitle: String(params.endTitle || ''),
    ...(params.failedReason ? { failedReason: params.failedReason.slice(0, 260) } : {}),
  };
}

export class DirectorAgent {
  private readonly generateFn: DirectorGenerateFn;

  constructor(options: { generateFn?: DirectorGenerateFn } = {}) {
    this.generateFn =
      options.generateFn ||
      (async ({ systemInstruction, prompt, responseSchema, signal }) => {
        const res: LlmInferenceResult = await llmGateway.generate({
          systemInstruction,
          messages: [{ role: 'user', text: prompt }],
          responseSchema,
          hasScreenshot: false,
          nativeReasoning: false,
          customThought: false,
          stream: true,
          maxRetries: 2,
          signal,
        });
        return {
          parsed: res.parsed,
          rawText: res.rawText,
          reasoningText: res.reasoningText,
          provider: res.provider,
          model: res.model,
          latencyMs: res.latencyMs,
        };
      });
  }

  public async decide(input: DirectorDecideInput): Promise<{
    decision: DirectorDecision;
    latencyMs: number;
    provider?: string;
    model?: string;
    reasoningText?: string;
  }> {
    const t0 = Date.now();
    const systemInstruction = buildDirectorSystemInstruction();
    const prompt = buildDirectorUserPrompt(input);
    const responseSchema = buildDirectorResponseSchema();

    const maxSchemaRetries = 2;
    let rawResult = await this.generateFn({
      systemInstruction,
      prompt,
      responseSchema,
      signal: input.signal,
    });
    let validation = validateDirectorResponseShape(rawResult.parsed);

    for (let retryAttempt = 1; !validation.valid && retryAttempt <= maxSchemaRetries; retryAttempt++) {
      const keysLabel = validation.keys.length > 0 ? validation.keys.join(',') : 'none';
      const rawSnippet = String(rawResult.rawText || JSON.stringify(rawResult.parsed ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);
      console.warn(
        `[Director] Retry ${retryAttempt}/${maxSchemaRetries} after malformed JSON (${validation.reason}; keys=${keysLabel}; snippet=${rawSnippet}).`
      );
      const retryNote = [
        `[SCHEMA ERROR — RETRY ${retryAttempt}/${maxSchemaRetries}]:`,
        `Your previous JSON reply failed validation: ${validation.reason}.`,
        `Keys returned previously: [${keysLabel}].`,
        `Return ONLY a single valid JSON object matching ONE of these two exact shapes:`,
        `- To run the browser: {"thought":"...","decision":"run_browser","todo":[{"id":"1","title":"...","status":"in_progress"}],"mission":{"goal":"...","max_steps":6,"mode":"continue","hints":"..."}}`,
        `- To reply/ask/finish: {"thought":"...","decision":"finish","todo":[{"id":"1","title":"...","status":"done","evidence":"..."}],"message":"..."}`,
      ].join('\n');
      rawResult = await this.generateFn({
        systemInstruction,
        prompt: `${prompt}\n\n${retryNote}`,
        responseSchema,
        signal: input.signal,
      });
      validation = validateDirectorResponseShape(rawResult.parsed);
    }

    const decision = normalizeDirectorDecision(rawResult.parsed, input.state, input.userPrompt);
    if (!validation.valid) {
      const keysLabel = validation.keys.length > 0 ? validation.keys.join(', ') : 'none';
      console.warn(
        `[Director] Exhausted ${maxSchemaRetries} schema retries (${validation.reason}; keys=${keysLabel}).`
      );
      if (decision.decision === 'ask_user' && typeof decision.message === 'string' && decision.message.includes('invalid response format')) {
        decision.message = `Director received an invalid response format from the model (${validation.reason}; returned keys: ${keysLabel}) after ${maxSchemaRetries + 1} attempts, so I paused instead of running extra browser steps. Please try again or switch to Solo mode.`;
      }
    }
    const latencyMs =
      typeof rawResult.latencyMs === 'number' && Number.isFinite(rawResult.latencyMs)
        ? rawResult.latencyMs
        : Math.max(1, Date.now() - t0);

    return {
      decision,
      latencyMs,
      provider: rawResult.provider,
      model: rawResult.model,
      reasoningText: rawResult.reasoningText,
    };
  }
}
