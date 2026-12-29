import {
  GeminiPlannerProvider,
  type PlannerLlmProvider,
} from '../../llm/plannerProvider.ts';
import type {
  AgentMemory,
  PersistentTaskRecord,
  PlannerTrace,
  SearchCatalogItem,
  TaskDbAgentView,
} from '../../src/types/browser.ts';

/**
 * Beta feature flag for the Dedicated Planner Agent and TaskDB sub-task checklist.
 * Defaults to false so the planner remains unplugged from the main agent loop
 * unless explicitly opted in via AGENT_PLANNER_BETA=true.
 */
export function isPlannerBetaEnabled(): boolean {
  return String(process.env.AGENT_PLANNER_BETA || '').trim().toLowerCase() === 'true';
}

export interface PlannerBrowserContext {
  url?: string;
  title?: string;
  tabsSummary?: string;
  accessibilityTree?: string;
  searchCatalog?: SearchCatalogItem[];
}

export interface PlannedSubTaskDraft {
  title: string;
  approach: string;
}

export interface PlannerOutputPlan {
  title: string;
  summary: string;
  approach: string;
  sub_tasks: PlannedSubTaskDraft[];
}

export interface PlanTaskResult {
  plan: PlannerOutputPlan;
  trace: PlannerTrace;
}

export function buildPlannerResponseSchema() {
  return {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'Short clear title for the active task (max 80 chars).',
      },
      summary: {
        type: 'string',
        description: 'Concise 1-sentence summary of the overall task goal.',
      },
      approach: {
        type: 'string',
        description: 'Cohesive end-to-end execution strategy for the Browser Operator.',
      },
      sub_tasks: {
        type: 'array',
        description: 'Ordered checklist of 2 to 8 concrete sub-tasks.',
        items: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'Action-oriented sub-task step title.',
            },
            approach: {
              type: 'string',
              description: 'Specific execution method, checks, and fallback tips for this sub-task.',
            },
          },
          required: ['title', 'approach'],
        },
      },
    },
    required: ['title', 'summary', 'approach', 'sub_tasks'],
  };
}

export function buildPlannerSystemInstruction(isReplan: boolean): string {
  return `
You are the Dedicated Strategic Planner Agent for an autonomous desktop browser operator.
You do NOT click or type in the browser directly — your job is to design a crisp, realistic, ordered To-Do plan ('sub_tasks') for the Browser Operator agent.

### CORE PLANNING PRINCIPLES:
1. **Stay Strictly Focused on the Active Task**:
   - Plan ONLY what is needed to fulfill the user's CURRENT active request ('original_prompt').
   - NEVER re-open, repeat, or mix in steps from previously completed/failed tasks shown in 'recent_tasks'.
2. **Concrete Sub-Tasks (2 to 8 Steps)**:
   - Decompose complex goals into verifiable milestones (e.g. "Open target site & locate search/form", "Fill & confirm required fields", "Compare/extract matching items into agent_memory", "Create or finalize deliverable & verify result").
   - For simple direct tasks, keep the checklist tight (2–3 sub-tasks).
   - Each sub-task MUST include a clear 'title' and a tactical 'approach' (e.g., search query usage, verifying combobox values before submitting, avoiding unverified deep URLs, saving extracted data in agent_memory, or pivoting sites if blocked).
3. **Resilience & URL Discipline**:
   - Instruct the operator to navigate via clean domain roots ('https://domain.com/') or web search rather than guessing deep paths.
   - Respect 'agent_memory.failed_routes' — NEVER plan a sub-task around a known failed/blocked domain.
${
  isReplan
    ? `4. **ADAPTIVE REPLAN MODE (CRITICAL)**:
   - The Browser Operator called 'request_replan' because the current plan hit an obstacle ('why_failed').
   - Already completed sub-tasks will be PRESERVED automatically — output ONLY the NEW REMAINING sub-tasks needed from this point forward!
   - Explicitly adapt the new 'approach' and new 'sub_tasks' to bypass the reported failure (e.g., use an alternate site, search workflow, workspace shortcut, or pause for human login/2FA if strictly required).`
    : `4. **INITIAL PLANNING MODE**:
   - Inspect the current browser URL/page state so the first sub-task starts smartly from where the browser already is (or opens the right starting site immediately).`
}

Return ONLY strict valid JSON matching the schema.
`.trim();
}

export function buildPlannerUserPrompt(params: {
  taskDbView: TaskDbAgentView;
  browserContext?: PlannerBrowserContext;
  agentMemory?: AgentMemory | null;
  isReplan: boolean;
  whyFailed?: string;
}): string {
  const { taskDbView, browserContext, agentMemory, isReplan, whyFailed } = params;
  const active = taskDbView.active_task;
  const completedSteps = active?.sub_tasks.filter((s) => s.status === 'completed') || [];
  const pendingOrActiveSteps = active?.sub_tasks.filter((s) => s.status !== 'completed') || [];

  const failedRoutes = Array.isArray(agentMemory?.failed_routes) ? agentMemory!.failed_routes! : [];
  const facts = Array.isArray(agentMemory?.facts) ? agentMemory!.facts! : [];

  return [
    `=== PLANNING MODE: ${isReplan ? 'REPLAN AFTER OBSTACLE' : 'INITIAL TASK PLAN'} ===`,
    `Total Tasks in DB: ${taskDbView.total_tasks}`,
    '',
    '### ACTIVE TASK:',
    active
      ? JSON.stringify(
          {
            id: active.id,
            title: active.title,
            original_prompt: active.original_prompt,
            current_summary: active.summary,
            current_approach: active.approach,
            plan_revision: active.plan_revision,
            completed_sub_tasks: completedSteps.map((s) => ({ id: s.id, title: s.title })),
            remaining_sub_tasks_before_plan: pendingOrActiveSteps.map((s) => ({
              id: s.id,
              title: s.title,
              status: s.status,
            })),
          },
          null,
          2
        )
      : '(none)',
    ...(isReplan
      ? ['', `### WHY CURRENT PLAN FAILED / NEEDS REVISION:`, String(whyFailed || 'Current approach stalled or blocked.')]
      : []),
    '',
    `### RECENT PRIOR TASKS (LAST ${taskDbView.recent_tasks.length} ONLY — DO NOT REDO COMPLETED ONES):`,
    taskDbView.recent_tasks.length > 0 ? JSON.stringify(taskDbView.recent_tasks, null, 2) : '(No prior tasks)',
    '',
    '### CURRENT BROWSER CONTEXT:',
    `- URL: ${browserContext?.url || 'about:blank'}`,
    `- Title: ${browserContext?.title || '(untitled)'}`,
    ...(browserContext?.tabsSummary ? [`- Open Tabs: ${browserContext.tabsSummary}`] : []),
    ...(browserContext?.accessibilityTree
      ? [`- Current VTR Output (Controls & Content):\n${String(browserContext.accessibilityTree).slice(0, 2200)}`]
      : []),
    '',
    '### RELEVANT AGENT MEMORY CONSTRAINTS:',
    `- Failed/Blocked Routes (DO NOT USE): ${failedRoutes.length > 0 ? JSON.stringify(failedRoutes) : '(none)'}`,
    `- Saved Facts: ${facts.length > 0 ? JSON.stringify(facts.slice(0, 8)) : '(none)'}`,
    '',
    isReplan
      ? 'Generate the revised remaining sub_tasks and updated approach to overcome the failure.'
      : 'Generate the initial title, summary, approach, and ordered sub_tasks checklist.',
  ].join('\n');
}

function normalizePlannerOutput(
  parsed: any,
  activeTask: PersistentTaskRecord | null,
  whyFailed?: string
): PlannerOutputPlan {
  const fallbackTitle = activeTask?.title || 'Browser Task';
  const fallbackPrompt = activeTask?.original_prompt || activeTask?.summary || fallbackTitle;
  const rawSteps = Array.isArray(parsed?.sub_tasks)
    ? parsed.sub_tasks
    : Array.isArray(parsed?.subtasks)
      ? parsed.subtasks
      : Array.isArray(parsed?.steps)
        ? parsed.steps
        : [];

  const normalizedSubTasks: PlannedSubTaskDraft[] = rawSteps
    .map((item: any, idx: number): PlannedSubTaskDraft | null => {
      if (typeof item === 'string' && item.trim()) {
        return {
          title: item.trim().slice(0, 140),
          approach: String(parsed?.approach || 'Execute cleanly and verify outcome on page.').trim(),
        };
      }
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title || item.step || item.name || item.description || '').trim();
      if (!title) return null;
      const approach = String(
        item.approach || item.strategy || item.details || `Complete step ${idx + 1} and verify page update.`
      ).trim();
      return { title, approach };
    })
    .filter((x: PlannedSubTaskDraft | null): x is PlannedSubTaskDraft => Boolean(x))
    .slice(0, 10);

  if (normalizedSubTasks.length === 0) {
    return buildDeterministicFallbackPlan(activeTask, whyFailed);
  }

  return {
    title: String(parsed?.title || fallbackTitle).trim() || fallbackTitle,
    summary: String(parsed?.summary || fallbackPrompt).trim() || fallbackPrompt,
    approach:
      String(parsed?.approach || 'Execute planned sub-tasks step by step, saving durable findings in agent_memory.').trim(),
    sub_tasks: normalizedSubTasks,
  };
}

export function buildDeterministicFallbackPlan(
  activeTask: PersistentTaskRecord | null,
  whyFailed?: string
): PlannerOutputPlan {
  const title = activeTask?.title || 'Browser Task';
  const prompt = activeTask?.original_prompt || activeTask?.summary || title;

  if (whyFailed) {
    return {
      title,
      summary: prompt,
      approach: `Pivot strategy to overcome: ${whyFailed}. Avoid stalled controls/routes and verify each step.`,
      sub_tasks: [
        {
          title: 'Pivot to alternate route or control',
          approach: `Bypass "${whyFailed}" using a different site, search bar query, or workspace shortcut.`,
        },
        {
          title: 'Complete target action & verify state',
          approach: 'Execute the required action, check [LAST ACTION OUTCOME], and save key results in agent_memory.',
        },
        {
          title: 'Deliver final verified result',
          approach: 'Confirm the user goal is satisfied in browser state and call finish.',
        },
      ],
    };
  }

  return {
    title,
    summary: prompt,
    approach: 'Navigate via clean URL or search, execute required interactions with verified outcomes, and confirm completion.',
    sub_tasks: [
      {
        title: 'Navigate to starting page or search',
        approach: 'Use current tab if relevant or navigate to a clean domain root / web search matching the task.',
      },
      {
        title: 'Execute core steps & store findings',
        approach: 'Interact step by step via [el-X] controls, confirm form updates, and store key details in agent_memory.',
      },
      {
        title: 'Verify result and finish',
        approach: 'Confirm all aspects of the user request are complete before calling finish.',
      },
    ],
  };
}

export class TaskPlanner {
  private readonly provider: PlannerLlmProvider;

  constructor(provider?: PlannerLlmProvider) {
    this.provider = provider || new GeminiPlannerProvider();
  }

  public async planTask(params: {
    taskDbView: TaskDbAgentView;
    browserContext?: PlannerBrowserContext;
    agentMemory?: AgentMemory | null;
    isReplan?: boolean;
    whyFailed?: string;
    signal?: AbortSignal;
  }): Promise<PlanTaskResult> {
    const isReplan = Boolean(params.isReplan);
    const systemInstruction = buildPlannerSystemInstruction(isReplan);
    const userPrompt = buildPlannerUserPrompt({
      taskDbView: params.taskDbView,
      browserContext: params.browserContext,
      agentMemory: params.agentMemory,
      isReplan,
      whyFailed: params.whyFailed,
    });
    const responseSchema = buildPlannerResponseSchema();
    const t0 = Date.now();

    try {
      const response = await this.provider.generatePlan({
        systemInstruction,
        userPrompt,
        responseSchema,
        isReplan,
        signal: params.signal,
      });

      const plan = normalizePlannerOutput(
        response.parsed,
        params.taskDbView.active_task,
        params.whyFailed
      );
      const activeRevision = Number(params.taskDbView.active_task?.plan_revision || 0) + 1;

      return {
        plan,
        trace: {
          provider: response.provider,
          model: response.model,
          isReplan,
          ...(params.whyFailed ? { whyFailed: params.whyFailed } : {}),
          latencyMs: response.latencyMs,
          fallbackUsed: response.fallbackUsed,
          revision: activeRevision,
          subTaskCount: plan.sub_tasks.length,
          timestamp: new Date().toISOString(),
        },
      };
    } catch (err: any) {
      if (params.signal?.aborted || err?.name === 'AbortError') {
        throw err;
      }

      console.warn(`[TaskPlanner] Falling back to deterministic plan due to error: ${err?.message || err}`);
      const fallbackPlan = buildDeterministicFallbackPlan(
        params.taskDbView.active_task,
        params.whyFailed
      );
      const activeRevision = Number(params.taskDbView.active_task?.plan_revision || 0) + 1;

      return {
        plan: fallbackPlan,
        trace: {
          provider: 'deterministic-fallback',
          model: 'heuristic-planner',
          isReplan,
          ...(params.whyFailed ? { whyFailed: params.whyFailed } : {}),
          latencyMs: Math.max(1, Date.now() - t0),
          fallbackUsed: true,
          revision: activeRevision,
          subTaskCount: fallbackPlan.sub_tasks.length,
          timestamp: new Date().toISOString(),
        },
      };
    }
  }
}
