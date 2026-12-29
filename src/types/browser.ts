export type ActionType =
  | 'click'
  | 'double_click'
  | 'click_visual'
  | 'click_at'
  | 'right_click'
  | 'hover'
  | 'hover_at'
  | 'type'
  | 'select_option'
  | 'press_key'
  | 'drag_and_drop'
  | 'paste_data'
  | 'copy_read'
  | 'zoom_inspect'
  | 'run_macro'
  | 'scroll'
  | 'read_page'
  | 'go_back'
  | 'open_tab'
  | 'navigate'
  | 'switch_tab'
  | 'close_tab'
  | 'request_screenshot'
  | 'request_replan'
  | 'wait'
  | 'finish';

export type UiRenderingMode =
  | 'STANDARD_DOM'
  | 'GRID_SPREADSHEET'
  | 'RICH_TEXT_EDITOR'
  | 'SAAS_WORKSPACE'
  | 'SPATIAL_CANVAS_WORKSPACE'
  | 'DATA_VIZ_CANVAS';

export type UiCapability =
  | 'VTR_ENGINE'
  | 'BLOCK_EDITOR'
  | 'PORTAL_OVERLAY'
  | 'GRID_CLIPBOARD'
  | 'DOC_CLIPBOARD'
  | 'SVG_CLIPBOARD'
  | 'CANVAS_VISUAL'
  | 'MACRO';

export interface UiProfile {
  mode: UiRenderingMode;
  confidence: 'high' | 'medium';
  signals: string[];
  capabilities: UiCapability[];
  activeOverlayCount?: number;
  anchors: {
    nameBoxEl?: string;
    formulaBarEl?: string;
    editorEl?: string;
    sidebarEl?: string;
    activeOverlayEl?: string;
    mainCanvasEl?: string;
    mainCanvasRect?: { x: number; y: number; width: number; height: number };
  };
}

export interface MacroStep {
  op: 'click_at' | 'double_click_at' | 'drag' | 'type' | 'press_key' | 'paste_data' | 'wait_ms';
  x?: number;
  y?: number;
  from_x?: number;
  from_y?: number;
  path?: Array<{ x: number; y: number }>;
  value?: string;
  key?: string;
  format?: 'tsv' | 'html' | 'svg' | 'text';
  ms?: number;
}

export interface BrowserAction {
  type: ActionType;
  target?: string;
  text?: string;
  role?: string;
  region?: 'overlay' | 'modal' | 'sidebar' | 'main' | 'any';
  x?: number;
  y?: number;
  from_x?: number;
  from_y?: number;
  path?: Array<{ x: number; y: number }>;
  radius?: number;
  format?: 'tsv' | 'html' | 'svg' | 'text';
  select_all?: boolean;
  steps?: MacroStep[];
  source?: string;
  key?: string;
  value?: string;
  url?: string;
  direction?: 'up' | 'down';
  amount?: number;
  part?: number;
  tab_id?: string;
  submit?: boolean;
  clear?: boolean;
  why_failed?: string;
  summary: string;
}

export type TaskStatus = 'processing' | 'pause' | 'stop';

export interface AgentMemoryCandidate {
  name: string;
  price?: string;
  source?: string;
  details?: string;
}

export interface AgentMemoryFact {
  key: string;
  value: string;
}

export interface AgentMemoryFailedRoute {
  route: string;
  reason: string;
}

export interface AgentMemoryEntry {
  id: number;
  text: string;
}

export interface AgentMemory {
  entries?: AgentMemoryEntry[];
  next_id?: number;
  failed_routes?: AgentMemoryFailedRoute[];
  // Optional legacy fields for persisted run snapshot backwards compatibility
  scratchpad?: string;
  working_notes?: string[];
  facts?: AgentMemoryFact[];
  candidates?: AgentMemoryCandidate[];
}

export interface PlannedStep {
  id: string;
  description: string;
  action: BrowserAction;
  match_text?: string;
  expected_visual_state?: string;
  requires_brain_after?: boolean;
}

export interface PendingInput {
  field_hint: string;
  value: string;
  submit?: boolean;
}

export type ActionOutcomeTag =
  | 'CONFIRMED_UPDATE'
  | 'POPUP_OPENED_UNCONFIRMED'
  | 'NAVIGATED'
  | 'REVERTED_OR_UNCHANGED'
  | 'NO_EFFECT'
  | 'FAILED'
  | 'EXECUTED';

export interface ActionReceipt {
  tag: ActionOutcomeTag;
  summary: string;
  targetLabel?: string;
  beforeValue?: string;
  afterValue?: string;
  popupOptionsCount?: number;
}

export type PersistentTaskStatus = 'completed' | 'failed' | 'active' | 'pending';

export interface SubTaskRecord {
  id: string;
  title: string;
  approach: string;
  status: PersistentTaskStatus;
  notes?: string;
}

export interface PersistentTaskRecord {
  id: string;
  title: string;
  summary: string;
  approach: string;
  original_prompt: string;
  status: PersistentTaskStatus;
  sub_tasks: SubTaskRecord[];
  plan_revision: number;
  last_replan_reason?: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
}

export interface RecentTaskSummary {
  id: string;
  title: string;
  summary: string;
  approach: string;
  status: PersistentTaskStatus;
  sub_tasks_completed: number;
  sub_tasks_total: number;
  updated_at: string;
}

export interface TaskDbState {
  tasks: PersistentTaskRecord[];
  active_task_id: string | null;
  next_task_seq: number;
}

export interface TaskDbAgentView {
  active_task: PersistentTaskRecord | null;
  recent_tasks: RecentTaskSummary[];
  total_tasks: number;
}

export interface PlannerTrace {
  provider: string;
  model: string;
  isReplan: boolean;
  whyFailed?: string;
  latencyMs: number;
  fallbackUsed?: boolean;
  revision: number;
  subTaskCount: number;
  timestamp: string;
}

export interface AgentTask {
  id?: string;
  title: string;
  summary: string;
  approach: string;
  original_prompt?: string;
  status: TaskStatus;
  persistent_status?: PersistentTaskStatus;
  sub_tasks?: SubTaskRecord[];
  completed_sub_task_ids?: string[];
  active_sub_task_id?: string;
  plan_revision?: number;
  last_replan_reason?: string;
  handoff_mode?: 'brain_only' | 'hybrid';
  pending_inputs?: PendingInput[];
  plan_steps?: PlannedStep[];
  current_step_index?: number;
  consecutive_fast_steps?: number;
  consecutive_scrolls?: number;
  stagnant_count?: number;
  last_action_key?: string;
  last_tree_sig?: string;
  retry_count?: number;
  last_url?: string;
  last_action_failed?: boolean;
  last_action_error?: string;
  last_action_receipt?: ActionReceipt;
  force_brain_next?: boolean;
  include_screenshot_next?: boolean;
  pending_zoom_image?: string;
  pending_zoom_label?: string;
  consecutive_grid_single_types?: number;
  consecutive_copy_reads?: number;
  attempted_action_keys?: string[];
  consecutive_same_action_key?: string;
  consecutive_same_action_count?: number;
  repeat_breaker_tripped?: boolean;
  memory_overflow_count?: number;
  turns_on_same_path?: number;
  last_path_key?: string;
  read_page_parts?: number[];
  read_page_total?: number;
  read_page_by_url?: Record<string, { parts: number[]; total: number }>;
  visited_urls?: Array<{ key: string; url: string; title?: string }>;
  last_search_url?: string;
  checkpoint_hits_in_mission?: number;
  reopened_visited_url?: boolean;
  url_bounce_level?: 'none' | 'revisit' | 'pingpong';
  recent_observations?: Array<{
    url: string;
    title: string;
    text: string;
    sig: string;
  }>;
}

export interface DecisionGateTelemetry {
  model: string;
  route: 'FAST_EXECUTE_ACTION' | 'FAST_PAUSE_HUMAN_GATE' | 'ROUTE_BRAIN_PLAN_OR_TEXT' | 'ROUTE_BRAIN_ERROR_RECOVERY';
  fastExecuted: boolean;
  routedToBrain: boolean;
  selectedOption?: string;
  escalationReason: string;
  latencyMs: number;
  answers?: Record<string, any>;
}

export interface AgentRetryEvent {
  retryNumber: number;
  maxRetries: number;
  category: string;
  reason: string;
}

export interface AgentGearInfo {
  level: 1 | 2 | 3;
  gear: 'fast' | 'thought' | 'reasoning';
  reason: string;
  finishCheck?: boolean;
}

export interface AgentTurnResponse {
  thought?: string;
  reasoning?: string;
  visual_summary?: string;
  agent_text: string;
  action: BrowserAction;
  should_call_myself: boolean;
  task: AgentTask;
  task_status: TaskStatus;
  agent_memory?: AgentMemory;
  agent_memory_delta?: Record<string, any>;
  action_receipt?: ActionReceipt;
  decisionGate?: DecisionGateTelemetry;
  gear?: AgentGearInfo;
  attemptsUsed?: number;
  retryEvents?: AgentRetryEvent[];
  latencyMs?: number;
  timestamp: string;
}

export interface StreamingTurnState {
  thinking: string;
  agentText: string;
}

export type DirectorTodoStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

export interface DirectorTodoItem {
  id: string;
  title: string;
  status: DirectorTodoStatus;
  evidence?: string;
}

export type DirectorMissionMode = 'continue' | 'fresh_mission';

export interface DirectorBrowserMission {
  goal: string;
  max_steps: number;
  mode: DirectorMissionMode;
  hints?: string;
  steps_used?: number;
}

export type DirectorDecisionType = 'reply' | 'run_browser' | 'ask_user' | 'finish';

export type DirectorMissionStopReason =
  | 'mission_done'
  | 'needs_user'
  | 'budget_exhausted'
  | 'stalled'
  | 'blocked'
  | 'max_steps_cap';

export interface DirectorDecision {
  thought: string;
  decision: DirectorDecisionType;
  message?: string;
  todo?: DirectorTodoItem[];
  mission?: DirectorBrowserMission | null;
}

export interface DirectorMissionStepSummary {
  step: number;
  action: string;
  target?: string;
  receiptTag?: string;
  note?: string;
}

export interface DirectorMissionReport {
  goal: string;
  mode: DirectorMissionMode;
  stopReason: DirectorMissionStopReason;
  stepsUsed: number;
  maxSteps: number;
  operatorReport: string;
  stepTrace: DirectorMissionStepSummary[];
  endUrl: string;
  endTitle: string;
  failedReason?: string;
}

export interface DirectorMissionHistoryItem {
  missionNumber: number;
  goal: string;
  stopReason: DirectorMissionStopReason;
  stepsUsed: number;
  maxSteps: number;
  summary: string;
  endUrl?: string;
  endTitle?: string;
  timestamp: string;
}

export interface DirectorExecutionStats {
  currentTaskBrowserSteps: number;
  currentTaskMissions: number;
  lastTaskBrowserSteps: number;
  lastTaskMissions: number;
  lastTaskCheckIns: number;
  lastTaskOutcome: 'completed' | 'paused' | 'stopped' | 'error' | null;
  sessionTotalBrowserSteps: number;
  sessionTotalMissions: number;
  sessionTotalCheckIns: number;
}

export interface DirectorState {
  todo: DirectorTodoItem[];
  activeMission: DirectorBrowserMission | null;
  lastThought?: string;
  lastStopReason?: DirectorMissionStopReason | null;
  missionHistory: DirectorMissionHistoryItem[];
  interventionsUsed: number;
  maxInterventions: number;
  isDirecting: boolean;
  lastReport?: DirectorMissionReport | null;
  stats?: DirectorExecutionStats;
}

export interface ChatMessage {
  id: string;
  sender: 'user' | 'agent' | 'system';
  text: string;
  thought?: string;
  reasoning?: string;
  visual_summary?: string;
  action?: BrowserAction;
  action_receipt?: ActionReceipt;
  task?: AgentTask;
  agent_memory?: AgentMemory;
  agent_memory_delta?: Record<string, any>;
  decisionGate?: DecisionGateTelemetry;
  gear?: AgentGearInfo;
  attemptsUsed?: number;
  retryEvents?: AgentRetryEvent[];
  latencyMs?: number;
  myself?: boolean;
  directorRole?: 'director' | 'operator';
  directorMeta?: {
    decision?: DirectorDecisionType;
    stopReason?: DirectorMissionStopReason;
    missionGoal?: string;
    stepsUsed?: number;
    maxSteps?: number;
    totalSteps?: number;
    missionsUsed?: number;
  };
  timestamp: string;
}

export interface BrowserTab {
  id: string;
  title: string;
  url: string;
  isLoading?: boolean;
}

export interface FocusedElementInfo {
  tagName: string;
  type?: string;
  role?: string;
  ariaExpanded?: string;
  hasPopup?: string;
  placeholder?: string;
  name?: string;
  value?: string;
  isInput: boolean;
}

export interface ScrollablePaneInfo {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scrollY: number;
  maxScrollY: number;
  percent: number;
  canScrollUp: boolean;
  canScrollDown: boolean;
  inModal: boolean;
  inIframe: boolean;
}

export interface SearchCatalogItem {
  index: number;
  title: string;
  price?: string;
  rating?: string;
  sponsored?: boolean;
  url: string;
  elId?: string;
}

export interface RealBrowserStateResponse {
  activeTabId: string;
  tabs: BrowserTab[];
  url: string;
  title: string;
  screenshotBase64: string;
  cleanedHtml?: string;
  accessibilityTree?: string;
  searchCatalog?: SearchCatalogItem[];
  scrollProgress?: {
    scrollY: number;
    maxScrollY: number;
    viewportHeight: number;
    percent: number;
    atBottom: boolean;
    scrollableTarget?: 'page' | 'inner_pane' | 'none';
    canScrollUp?: boolean;
    canScrollDown?: boolean;
  };
  scrollablePanes?: ScrollablePaneInfo[];
  lastScrollResult?: {
    moved: boolean;
    deltaY: number;
    targetType: 'page' | 'inner_pane' | 'iframe' | 'wheel' | 'none';
    targetLabel?: string;
    x?: number;
    y?: number;
    error?: string;
  };
  offscreenElements?: {
    aboveCount: number;
    belowCount: number;
    aboveSamples?: string[];
    belowSamples?: string[];
  };
  hasCanvas?: boolean;
  hasWorkspaceCanvas?: boolean;
  uiProfile?: UiProfile;
  elementLinks?: Record<string, string>;
  elementCount: number;
  rawHtmlLength?: number;
  cleanedHtmlLength?: number;
  focusedElement?: FocusedElementInfo | null;
  lastNavigationHttpStatus?: number;
  isLocalBrowser?: boolean;
  clientName?: string;
}

export type LlmProviderType = 'custom';
export type ReasoningMode = 'off' | 'low' | 'medium' | 'high';
export type ReasoningParamFormat = 'auto' | 'openai' | 'openrouter' | 'vllm';
export type ThinkingControlMode = 'manual' | 'auto';

export interface CustomLlmSettings {
  baseUrl: string;
  model: string;
  supportsVision: boolean;
  visionFallbackEnabled: boolean;
  visionBaseUrl: string;
  visionModel: string;
  thinkingControlMode?: ThinkingControlMode;
  supportsReasoning: boolean;
  reasoningMode: ReasoningMode;
  reasoningParamFormat: ReasoningParamFormat;
  customThoughtEnabled: boolean;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}

export interface LlmPublicConfig {
  provider: LlmProviderType;
  custom: CustomLlmSettings;
  hasCustomApiKey: boolean;
  hasVisionApiKey?: boolean;
}

export interface ModelInputInspector {
  timestamp: string;
  provider?: LlmProviderType;
  model: string;
  routeReason?: string;
  hasScreenshot: boolean;
  screenshotReason?: string;
  screenshotPreview?: string | null;
  userPrompt: string;
  myself: boolean;
  activeTask: AgentTask | null;
  agentMemory?: AgentMemory | null;
  taskDbView?: TaskDbAgentView | null;
  plannerTrace?: PlannerTrace | null;
  decisionGate?: DecisionGateTelemetry | null;
  accessibilityTree: string;
  fullSystemInstruction: string;
  fullCurrentTurnPrompt: string;
  chatHistory: any[];
  recentHistoryCount: number;
  rawInputJson?: any;
  rawOutputJson?: any;
}

export interface ProxyTunnelConfig {
  enabled: boolean;
  server: string;
  username?: string;
  password?: string;
}

export interface EgressIpInfo {
  query?: string;
  isp?: string;
  org?: string;
  country?: string;
  city?: string;
  regionName?: string;
  status?: string;
  as?: string;
}
