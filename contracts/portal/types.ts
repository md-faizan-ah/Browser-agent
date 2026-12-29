import type {
  AgentMemory,
  AgentRetryEvent,
  AgentTask,
  BrowserAction,
  BrowserTab,
  ChatMessage,
  DirectorState,
  ModelInputInspector,
  RealBrowserStateResponse,
  StreamingTurnState,
  TaskDbAgentView,
  TaskStatus,
} from '../../src/types/browser.ts';

/**
 * Portal Frontend <-> Core Sandbox Client Contract
 * Endpoints, WebSocket/SSE channels, and wire payloads consumed by the Portal
 * (and Core's standalone UI) for viewport streaming, manual input, and agent observation.
 */
export const PORTAL_ENDPOINTS = {
  AGENT_STEP_LEGACY: '/api/agent/step',
  AGENT_WS: '/ws/agent',
  agentRunWs: (runId: string = 'current', afterSeq?: number) => {
    const qs = new URLSearchParams({ runId });
    if (typeof afterSeq === 'number') {
      qs.set('afterSeq', String(Math.floor(afterSeq)));
    }
    return `/ws/agent?${qs.toString()}`;
  },
  BROWSER_STATE: '/api/firefox/state',
  BROWSER_ACTION: '/api/firefox/action',
  CHROMIUM_SCREENSHOT: '/api/chromium/screenshot',
  CHROMIUM_SCREENCAST_SSE: '/api/chromium/screencast-sse',
  CHROMIUM_MANUAL_INPUT: '/api/chromium/input',
  SCREENCAST_WS: '/ws/screencast',
  EXTENSION_STATUS: '/api/extension/status',
  EXTENSION_TARGET: '/api/extension/target',
  EXTENSION_DOWNLOAD: '/api/extension/download',
  UI_CONFIG: '/api/ui/config',
} as const;

export type RunLifecycleStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'stopped'
  | 'completed'
  | 'error';

export type RunTarget = 'cloud' | 'extension' | 'auto';

export interface PublicAgentRunSnapshot {
  runId: string;
  status: RunLifecycleStatus;
  taskStatus: TaskStatus;
  isProcessing: boolean;
  isPlanning?: boolean;
  directorEnabled?: boolean;
  isDirecting?: boolean;
  directorState?: DirectorState | null;
  target: RunTarget;
  messages: ChatMessage[];
  activeTask: AgentTask | null;
  taskDbView?: TaskDbAgentView | null;
  agentMemory: AgentMemory | null;
  lastAction: BrowserAction | null;
  streamingTurn: StreamingTurnState | null;
  processingRetryStatus: AgentRetryEvent | null;
  modelInputInspector: ModelInputInspector | null;
  lastError: string | null;
  stepCount: number;
  maxSteps: number;
  seq: number;
  createdAt: string;
  updatedAt: string;
}

export type AgentRunStreamEventType =
  | 'snapshot'
  | 'message'
  | 'retry'
  | 'thinking'
  | 'agent_text'
  | 'streaming_sync'
  | 'step_result'
  | 'status'
  | 'error';

export interface AgentRunStreamEvent {
  type: AgentRunStreamEventType;
  seq: number;
  data: any;
}

export type AgentWsCommandAction =
  | 'send_message'
  | 'pause'
  | 'resume'
  | 'stop'
  | 'reset'
  | 'set_director_mode'
  | 'get_snapshot';

export type AgentWsClientCommand =
  | {
      type: 'ping';
    }
  | {
      type: 'pong';
    }
  | {
      type: 'get_snapshot';
      requestId?: string;
      runId?: string;
    }
  | {
      type: 'send_message';
      requestId?: string;
      runId?: string;
      prompt: string;
      target?: RunTarget;
      history?: ChatMessage[];
      active_task?: AgentTask | null;
      agent_memory?: AgentMemory | null;
      maxSteps?: number;
      directorEnabled?: boolean;
    }
  | {
      type: 'set_director_mode';
      requestId?: string;
      runId?: string;
      enabled: boolean;
    }
  | {
      type: 'pause' | 'stop' | 'reset';
      requestId?: string;
      runId?: string;
    }
  | {
      type: 'resume';
      requestId?: string;
      runId?: string;
      target?: RunTarget;
    };

export type AgentWsServerControlMessage =
  | {
      type: 'pong';
      ts: number;
    }
  | {
      type: 'ack';
      action: AgentWsCommandAction;
      requestId?: string;
      run: PublicAgentRunSnapshot;
    }
  | {
      type: 'command_error';
      action?: string;
      requestId?: string;
      error: string;
    };

export interface ScreencastMetaPayload {
  type: 'meta';
  url: string;
  title: string;
  activeTabId: string;
  tabs: BrowserTab[];
}

export interface ManualInputPayload {
  type: string;
  [key: string]: unknown;
}

export interface BrowserActionRequest {
  action: string;
  skipScreenshot?: boolean;
  [key: string]: unknown;
}

export interface BrowserStateApiResponse extends RealBrowserStateResponse {
  success: boolean;
  isChromium?: boolean;
  activeTarget?: 'cloud' | 'extension';
  isExtensionConnected?: boolean;
  warning?: string;
}

export interface CoreUiConfigResponse {
  success: boolean;
  uiMode: 'studio' | 'viewport';
  requireAuth: boolean;
  hideInspector: boolean;
}
