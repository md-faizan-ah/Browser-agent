import type {
  AgentTask,
  PersistentTaskRecord,
  PersistentTaskStatus,
  RecentTaskSummary,
  SubTaskRecord,
  TaskDbAgentView,
  TaskDbState,
  TaskStatus,
} from '../../src/types/browser.ts';

export const TASK_DB_LIMITS = {
  RECENT_TASKS_COUNT: 3,
  MAX_STORED_TASKS: 100,
  MAX_SUB_TASKS: 16,
  MAX_TITLE_CHARS: 120,
  MAX_SUMMARY_CHARS: 360,
  MAX_APPROACH_CHARS: 800,
  MAX_SUBTASK_TITLE_CHARS: 140,
  MAX_SUBTASK_APPROACH_CHARS: 420,
} as const;

function clipText(val: unknown, maxLen: number): string {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function normalizePersistentStatus(raw: unknown, fallback: PersistentTaskStatus = 'pending'): PersistentTaskStatus {
  const s = String(raw || '').toLowerCase().trim();
  if (s === 'completed' || s === 'done') return 'completed';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'active' || s === 'processing' || s === 'in_progress') return 'active';
  if (s === 'pending' || s === 'todo') return 'pending';
  return fallback;
}

export function createEmptyTaskDb(): TaskDbState {
  return {
    tasks: [],
    active_task_id: null,
    next_task_seq: 1,
  };
}

export function normalizeTaskDb(raw: any): TaskDbState {
  if (!raw || typeof raw !== 'object') {
    return createEmptyTaskDb();
  }
  const tasks: PersistentTaskRecord[] = Array.isArray(raw.tasks)
    ? raw.tasks
        .filter((t: any) => t && typeof t === 'object' && typeof t.id === 'string')
        .slice(-TASK_DB_LIMITS.MAX_STORED_TASKS)
        .map((t: any): PersistentTaskRecord => {
          const subTasks: SubTaskRecord[] = Array.isArray(t.sub_tasks)
            ? t.sub_tasks
                .filter((st: any) => st && typeof st === 'object')
                .slice(0, TASK_DB_LIMITS.MAX_SUB_TASKS)
                .map((st: any, idx: number): SubTaskRecord => ({
                  id: String(st.id || `st-${idx + 1}`),
                  title: clipText(st.title || `Step ${idx + 1}`, TASK_DB_LIMITS.MAX_SUBTASK_TITLE_CHARS),
                  approach: clipText(st.approach || '', TASK_DB_LIMITS.MAX_SUBTASK_APPROACH_CHARS),
                  status: normalizePersistentStatus(st.status, 'pending'),
                  ...(st.notes ? { notes: clipText(st.notes, 240) } : {}),
                }))
            : [];
          return {
            id: String(t.id),
            title: clipText(t.title || 'Untitled Task', TASK_DB_LIMITS.MAX_TITLE_CHARS),
            summary: clipText(t.summary || '', TASK_DB_LIMITS.MAX_SUMMARY_CHARS),
            approach: clipText(t.approach || '', TASK_DB_LIMITS.MAX_APPROACH_CHARS),
            original_prompt: String(t.original_prompt || t.summary || t.title || '').trim(),
            status: normalizePersistentStatus(t.status, 'pending'),
            sub_tasks: subTasks,
            plan_revision: Math.max(0, Number(t.plan_revision || 0)),
            ...(t.last_replan_reason ? { last_replan_reason: clipText(t.last_replan_reason, 360) } : {}),
            created_at: typeof t.created_at === 'string' ? t.created_at : new Date().toISOString(),
            updated_at: typeof t.updated_at === 'string' ? t.updated_at : new Date().toISOString(),
            ...(typeof t.completed_at === 'string' ? { completed_at: t.completed_at } : {}),
          };
        })
    : [];

  const activeId =
    typeof raw.active_task_id === 'string' && tasks.some((t) => t.id === raw.active_task_id && t.status === 'active')
      ? raw.active_task_id
      : tasks.find((t) => t.status === 'active')?.id || null;

  const maxSeq = tasks.reduce((acc, t) => {
    const m = t.id.match(/^task-(\d+)$/);
    return m ? Math.max(acc, Number(m[1]) + 1) : acc;
  }, 1);

  return {
    tasks,
    active_task_id: activeId,
    next_task_seq: Math.max(maxSeq, Number(raw.next_task_seq || 1)),
  };
}

export function getActiveTaskRecord(db: TaskDbState): PersistentTaskRecord | null {
  if (!db.active_task_id) return null;
  return db.tasks.find((t) => t.id === db.active_task_id) || null;
}

export function getTaskDbAgentView(db: TaskDbState): TaskDbAgentView {
  const active = getActiveTaskRecord(db);
  const nonActive = db.tasks.filter((t) => t.id !== active?.id);
  const recent_tasks: RecentTaskSummary[] = nonActive
    .slice(-TASK_DB_LIMITS.RECENT_TASKS_COUNT)
    .reverse()
    .map((t) => ({
      id: t.id,
      title: t.title,
      summary: t.summary,
      approach: t.approach,
      status: t.status,
      sub_tasks_completed: t.sub_tasks.filter((st) => st.status === 'completed').length,
      sub_tasks_total: t.sub_tasks.length,
      updated_at: t.updated_at,
    }));

  return {
    active_task: active ? cloneTaskRecord(active) : null,
    recent_tasks,
    total_tasks: db.tasks.length,
  };
}

function cloneTaskRecord(record: PersistentTaskRecord): PersistentTaskRecord {
  return {
    ...record,
    sub_tasks: record.sub_tasks.map((st) => ({ ...st })),
  };
}

export function isExplicitTaskSwitchPrompt(prompt: string): boolean {
  const lower = String(prompt || '').toLowerCase();
  return (
    lower.includes('stop') ||
    lower.includes('cancel') ||
    lower.includes('forget') ||
    lower.includes('instead') ||
    lower.includes('terminate') ||
    lower.includes('abort') ||
    lower.includes('new task') ||
    lower.includes('switch to')
  );
}

export function deriveFallbackTaskTitle(prompt: string): string {
  const cleaned = String(prompt || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Browser Task';
  const words = cleaned.split(' ').slice(0, 7).join(' ');
  return clipText(words.length < cleaned.length ? `${words}…` : words, 68);
}

export function prepareTaskDbForPrompt(
  db: TaskDbState,
  prompt: string,
  options: { isResume?: boolean; wasPaused?: boolean } = {}
): {
  taskDb: TaskDbState;
  activeTaskRecord: PersistentTaskRecord;
  isNewTask: boolean;
} {
  const cleanPrompt = String(prompt || '').trim();
  const nextDb = normalizeTaskDb(db);
  const nowIso = new Date().toISOString();
  const existingActive = getActiveTaskRecord(nextDb);

  const shouldKeepExistingActive =
    Boolean(existingActive) &&
    !isExplicitTaskSwitchPrompt(cleanPrompt) &&
    (Boolean(options.isResume) || Boolean(options.wasPaused));

  if (shouldKeepExistingActive && existingActive) {
    existingActive.status = 'active';
    existingActive.updated_at = nowIso;
    return {
      taskDb: nextDb,
      activeTaskRecord: cloneTaskRecord(existingActive),
      isNewTask: false,
    };
  }

  // Mark any previously active unfinished task as failed/superseded before activating the new one
  for (const t of nextDb.tasks) {
    if (t.status === 'active') {
      t.status = 'failed';
      t.updated_at = nowIso;
      t.completed_at = nowIso;
    }
  }

  const newId = `task-${nextDb.next_task_seq}`;
  nextDb.next_task_seq += 1;

  const newTask: PersistentTaskRecord = {
    id: newId,
    title: deriveFallbackTaskTitle(cleanPrompt),
    summary: clipText(cleanPrompt, TASK_DB_LIMITS.MAX_SUMMARY_CHARS),
    approach: 'Creating structured execution plan...',
    original_prompt: cleanPrompt,
    status: 'active',
    sub_tasks: [],
    plan_revision: 0,
    created_at: nowIso,
    updated_at: nowIso,
  };

  nextDb.tasks.push(newTask);
  if (nextDb.tasks.length > TASK_DB_LIMITS.MAX_STORED_TASKS) {
    nextDb.tasks.splice(0, nextDb.tasks.length - TASK_DB_LIMITS.MAX_STORED_TASKS);
  }
  nextDb.active_task_id = newId;

  return {
    taskDb: nextDb,
    activeTaskRecord: cloneTaskRecord(newTask),
    isNewTask: true,
  };
}

export function taskDbNeedsInitialPlanning(db: TaskDbState): boolean {
  const active = getActiveTaskRecord(db);
  if (!active) return false;
  return active.plan_revision === 0 || active.sub_tasks.length === 0;
}

export function applyPlanToTaskDb(
  db: TaskDbState,
  plan: {
    title?: string;
    summary?: string;
    approach: string;
    sub_tasks: Array<{ id?: string; title: string; approach: string }>;
  },
  options: { isReplan?: boolean; whyFailed?: string } = {}
): {
  taskDb: TaskDbState;
  activeTaskRecord: PersistentTaskRecord | null;
} {
  const nextDb = normalizeTaskDb(db);
  const active = getActiveTaskRecord(nextDb);
  if (!active) {
    return { taskDb: nextDb, activeTaskRecord: null };
  }

  const nowIso = new Date().toISOString();
  const nextRevision = active.plan_revision + 1;

  if (plan.title && plan.title.trim()) {
    active.title = clipText(plan.title, TASK_DB_LIMITS.MAX_TITLE_CHARS);
  }
  if (plan.summary && plan.summary.trim()) {
    active.summary = clipText(plan.summary, TASK_DB_LIMITS.MAX_SUMMARY_CHARS);
  }
  active.approach = clipText(plan.approach || active.approach, TASK_DB_LIMITS.MAX_APPROACH_CHARS);
  active.plan_revision = nextRevision;
  active.updated_at = nowIso;

  const isReplan = Boolean(options.isReplan);
  if (isReplan && options.whyFailed) {
    active.last_replan_reason = clipText(options.whyFailed, 360);
  }

  const preservedCompleted: SubTaskRecord[] = isReplan
    ? active.sub_tasks
        .filter((st) => st.status === 'completed')
        .map((st) => ({ ...st }))
    : [];

  const incomingSteps = (Array.isArray(plan.sub_tasks) ? plan.sub_tasks : [])
    .filter((st) => st && String(st.title || '').trim())
    .slice(0, Math.max(1, TASK_DB_LIMITS.MAX_SUB_TASKS - preservedCompleted.length));

  const idPrefix = isReplan ? `st-r${nextRevision}` : 'st';
  const newSteps: SubTaskRecord[] = incomingSteps.map((st, idx) => ({
    id: `${idPrefix}-${idx + 1}`,
    title: clipText(st.title, TASK_DB_LIMITS.MAX_SUBTASK_TITLE_CHARS),
    approach: clipText(st.approach || active.approach, TASK_DB_LIMITS.MAX_SUBTASK_APPROACH_CHARS),
    status: idx === 0 ? 'active' : 'pending',
  }));

  if (newSteps.length === 0) {
    newSteps.push({
      id: `${idPrefix}-1`,
      title: clipText(active.title || 'Execute task', TASK_DB_LIMITS.MAX_SUBTASK_TITLE_CHARS),
      approach: clipText(active.approach, TASK_DB_LIMITS.MAX_SUBTASK_APPROACH_CHARS),
      status: 'active',
    });
  }

  active.sub_tasks = [...preservedCompleted, ...newSteps].slice(0, TASK_DB_LIMITS.MAX_SUB_TASKS);

  return {
    taskDb: nextDb,
    activeTaskRecord: cloneTaskRecord(active),
  };
}

export function syncActiveTaskSubTasks(
  db: TaskDbState,
  update: {
    completedSubTaskIds?: string[];
    activeSubTaskId?: string;
    approach?: string;
    summary?: string;
    title?: string;
  }
): {
  taskDb: TaskDbState;
  activeTaskRecord: PersistentTaskRecord | null;
} {
  const nextDb = normalizeTaskDb(db);
  const active = getActiveTaskRecord(nextDb);
  if (!active) {
    return { taskDb: nextDb, activeTaskRecord: null };
  }

  const nowIso = new Date().toISOString();
  if (update.approach && update.approach.trim()) {
    active.approach = clipText(update.approach, TASK_DB_LIMITS.MAX_APPROACH_CHARS);
  }
  if (update.summary && update.summary.trim()) {
    active.summary = clipText(update.summary, TASK_DB_LIMITS.MAX_SUMMARY_CHARS);
  }
  if (update.title && update.title.trim()) {
    active.title = clipText(update.title, TASK_DB_LIMITS.MAX_TITLE_CHARS);
  }

  const completedSet = new Set(
    Array.isArray(update.completedSubTaskIds)
      ? update.completedSubTaskIds.map((id) => String(id).trim()).filter(Boolean)
      : []
  );

  for (const st of active.sub_tasks) {
    if (completedSet.has(st.id)) {
      st.status = 'completed';
    }
  }

  const requestedActiveId = update.activeSubTaskId ? String(update.activeSubTaskId).trim() : '';
  const hasValidRequestedActive =
    Boolean(requestedActiveId) &&
    active.sub_tasks.some((st) => st.id === requestedActiveId && st.status !== 'completed');

  if (hasValidRequestedActive) {
    for (const st of active.sub_tasks) {
      if (st.status === 'completed' || st.status === 'failed') continue;
      st.status = st.id === requestedActiveId ? 'active' : 'pending';
    }
  } else {
    const alreadyActive = active.sub_tasks.some((st) => st.status === 'active');
    if (!alreadyActive) {
      const nextPending = active.sub_tasks.find((st) => st.status === 'pending');
      if (nextPending) {
        nextPending.status = 'active';
      }
    }
  }

  active.updated_at = nowIso;
  return {
    taskDb: nextDb,
    activeTaskRecord: cloneTaskRecord(active),
  };
}

export function finalizeActiveTaskInDb(
  db: TaskDbState,
  finalStatus: 'completed' | 'failed',
  note?: string
): {
  taskDb: TaskDbState;
  finalizedRecord: PersistentTaskRecord | null;
} {
  const nextDb = normalizeTaskDb(db);
  const active = getActiveTaskRecord(nextDb);
  if (!active) {
    return { taskDb: nextDb, finalizedRecord: null };
  }

  const nowIso = new Date().toISOString();
  active.status = finalStatus;
  active.updated_at = nowIso;
  active.completed_at = nowIso;

  for (const st of active.sub_tasks) {
    if (finalStatus === 'completed') {
      if (st.status === 'active' || st.status === 'pending') {
        st.status = 'completed';
      }
    } else if (st.status === 'active') {
      st.status = 'failed';
      if (note) {
        st.notes = clipText(note, 240);
      }
    }
  }

  nextDb.active_task_id = null;
  return {
    taskDb: nextDb,
    finalizedRecord: cloneTaskRecord(active),
  };
}

export function mergeActiveTaskRecordIntoAgentTask(
  record: PersistentTaskRecord | null,
  existingTask: AgentTask | null,
  runtimeStatus: TaskStatus
): AgentTask | null {
  if (!record) return existingTask ? { ...existingTask, status: runtimeStatus } : null;

  const activeSubTask = record.sub_tasks.find((st) => st.status === 'active');
  const completedIds = record.sub_tasks.filter((st) => st.status === 'completed').map((st) => st.id);

  return {
    ...(existingTask || {}),
    id: record.id,
    title: record.title,
    summary: record.summary,
    approach: record.approach,
    original_prompt: record.original_prompt,
    status: runtimeStatus,
    persistent_status: record.status,
    sub_tasks: record.sub_tasks.map((st) => ({ ...st })),
    completed_sub_task_ids: completedIds,
    active_sub_task_id: activeSubTask?.id,
    plan_revision: record.plan_revision,
    last_replan_reason: record.last_replan_reason,
  };
}
