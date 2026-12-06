import type {
  CustomLlmSettings,
  EgressIpInfo,
  LlmProviderType,
  LlmPublicConfig,
  ProxyTunnelConfig,
  RealBrowserStateResponse,
} from '../../src/types/browser.ts';

/**
 * Management Backend <-> Core Sandbox Control-Plane Contract
 * Endpoints consumed by the Management backend for VM lifecycle, health/idle telemetry,
 * token minting, and runtime provisioning.
 */
export const MANAGEMENT_ENDPOINTS = {
  HEALTH: '/api/health',
  ACTIVITY: '/api/activity',
  LLM_STATUS: '/api/llm/status',
  LLM_CONFIGURE: '/api/llm/configure',
  LLM_TEST: '/api/llm/test',
  PROXY_STATUS: '/api/proxy/status',
  PROXY_CONFIGURE: '/api/proxy/configure',
  PROXY_TEST: '/api/proxy/test',
  SESSION_RESET: '/api/browser/session/reset',
} as const;

export interface CoreTokenPayload {
  exp: number;
  iat?: number;
  nbf?: number;
  sub?: string;
  role?: 'management' | 'portal' | string;
  typ?: string;
  [key: string]: unknown;
}

export interface CoreHealthResponse {
  ok: true;
  status: 'healthy';
}

export interface CoreActivityStatus {
  ok: true;
  active: boolean;
  busy: boolean;
  activeTasks: number;
  idleMs: number;
  lastActivityAt: number;
  serverTime: number;
  resumedFromFreeze: boolean;
}

export interface LlmConfigureRequest {
  provider?: LlmProviderType;
  custom?: Partial<CustomLlmSettings>;
  apiKey?: string;
  visionApiKey?: string;
}

export interface LlmTestRequest {
  custom?: Partial<CustomLlmSettings>;
  target?: 'primary' | 'vision';
  apiKey?: string;
  visionApiKey?: string;
}

export interface LlmConfigureResponse {
  success: boolean;
  config: LlmPublicConfig;
  error?: string;
}

export interface ProxyStatusResponse {
  success: boolean;
  proxyConfig: ProxyTunnelConfig;
}

export interface ProxyConfigureRequest {
  enabled: boolean;
  server: string;
  username?: string;
  password?: string;
}

export interface ProxyConfigureResponse {
  success: boolean;
  proxyConfig: ProxyTunnelConfig;
  ipInfo?: EgressIpInfo;
  error?: string;
}

export interface BrowserSessionResetResponse {
  success: boolean;
  state?: RealBrowserStateResponse;
  error?: string;
}
