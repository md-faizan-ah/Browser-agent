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
  | 'scroll_to_text'
  | 'go_back'
  | 'open_tab'
  | 'navigate'
  | 'switch_tab'
  | 'close_tab'
  | 'request_screenshot'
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
  | 'DOM_AXT'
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
  tab_id?: string;
  submit?: boolean;
  clear?: boolean;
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

export interface AgentMemory {
  scratchpad?: string;
  working_notes?: string[];
  facts?: AgentMemoryFact[];
  candidates?: AgentMemoryCandidate[];
  failed_routes?: AgentMemoryFailedRoute[];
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

export interface AgentTask {
  title: string;
  summary: string;
  approach: string;
  status: TaskStatus;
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
  action_receipt?: ActionReceipt;
  decisionGate?: DecisionGateTelemetry;
  attemptsUsed?: number;
  retryEvents?: AgentRetryEvent[];
  latencyMs?: number;
  timestamp: string;
}

export interface StreamingTurnState {
  thinking: string;
  agentText: string;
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
  decisionGate?: DecisionGateTelemetry;
  attemptsUsed?: number;
  retryEvents?: AgentRetryEvent[];
  latencyMs?: number;
  myself?: boolean;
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

export interface PageTextMeta {
  totalChars: number;
  aboveChars: number;
  inViewportChars: number;
  belowViewportChars: number;
  remainingBelowChars: number;
  source: 'modal' | 'page' | 'iframe';
}

export interface RealBrowserStateResponse {
  activeTabId: string;
  tabs: BrowserTab[];
  url: string;
  title: string;
  screenshotBase64: string;
  cleanedHtml?: string;
  accessibilityTree?: string;
  pageText?: string;
  pageTextMeta?: PageTextMeta;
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

export interface CustomLlmSettings {
  baseUrl: string;
  model: string;
  supportsVision: boolean;
  visionFallbackEnabled: boolean;
  visionBaseUrl: string;
  visionModel: string;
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
