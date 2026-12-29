export type LlmProviderType = 'custom';
export type ReasoningMode = 'off' | 'low' | 'medium' | 'high';
export type ReasoningParamFormat = 'auto' | 'openai' | 'openrouter' | 'vllm';
export type ThinkingControlMode = 'manual' | 'auto';

export interface LlmStreamDelta {
  kind: 'thinking' | 'agent_text';
  text: string;
}

export interface CustomLlmSettings {
  baseUrl: string;
  model: string;
  supportsVision: boolean;
  visionFallbackEnabled: boolean;
  visionBaseUrl: string;
  visionModel: string;
  thinkingControlMode: ThinkingControlMode;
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

export interface LlmTurnMessage {
  role: 'user' | 'assistant';
  text: string;
  inlineImage?: {
    mimeType: string;
    data: string;
  };
}

export type LlmErrorOrigin = 'inference' | 'code';

export type LlmErrorCategory =
  | 'INFERENCE_EMPTY_RESPONSE'
  | 'INFERENCE_TRUNCATED_LENGTH'
  | 'INFERENCE_INVALID_JSON'
  | 'INFERENCE_SAFETY_BLOCKED'
  | 'INFERENCE_UPSTREAM_HTTP_ERROR'
  | 'AUTH_OR_CONFIG_ERROR'
  | 'CODE_OR_REQUEST_ERROR';

export interface LlmErrorDiagnostics {
  provider: LlmProviderType;
  model: string;
  attempt: number;
  maxRetries: number;
  finishReason?: string | null;
  blockReason?: string | null;
  contentLength?: number;
  reasoningLength?: number;
  thoughtOnlyPartsCount?: number;
  toolCallsCount?: number;
  refusal?: string | null;
  usage?: any;
  configuredMaxTokens?: number;
  hadThinkTag?: boolean;
  unclosedThinkTag?: boolean;
  usedResponseFormat?: boolean;
  httpStatus?: number;
  endpointUrl?: string;
  rawSnippet?: string;
  detail?: string;
  phase?: 'waiting_headers' | 'streaming' | 'reading_body';
  elapsedMs?: number;
  timeoutMs?: number;
  ttfbMs?: number | null;
  ttftMs?: number | null;
  chunksReceived?: number;
  promptChars?: number;
  retryAfterMs?: number;
}

export class LlmDiagnosticError extends Error {
  public readonly origin: LlmErrorOrigin;
  public readonly category: LlmErrorCategory;
  public readonly retryable: boolean;
  public readonly diagnostics: LlmErrorDiagnostics;

  constructor(
    message: string,
    params: {
      origin: LlmErrorOrigin;
      category: LlmErrorCategory;
      retryable: boolean;
      diagnostics: LlmErrorDiagnostics;
    }
  ) {
    super(message);
    this.name = 'LlmDiagnosticError';
    this.origin = params.origin;
    this.category = params.category;
    this.retryable = params.retryable;
    this.diagnostics = params.diagnostics;
  }
}

export interface LlmRetryEvent {
  retryNumber: number;
  maxRetries: number;
  category: LlmErrorCategory;
  reason: string;
}

export interface LlmInferenceRequest {
  systemInstruction: string;
  messages: LlmTurnMessage[];
  responseSchema?: any;
  hasScreenshot?: boolean;
  nativeReasoning?: boolean;
  reasoningMode?: ReasoningMode;
  customThought?: boolean;
  stream?: boolean;
  maxRetries?: number;
  signal?: AbortSignal;
  onRetry?: (event: LlmRetryEvent) => void;
  onStreamDelta?: (delta: LlmStreamDelta) => void;
}

export interface LlmInferenceResult {
  rawText: string;
  parsed: any;
  reasoningText?: string;
  provider: LlmProviderType;
  model: string;
  routeReason: string;
  latencyMs: number;
  attemptsUsed?: number;
  retryEvents?: LlmRetryEvent[];
  usageMetadata?: any;
  candidates?: any;
}

export interface LlmProviderAdapter {
  readonly id: LlmProviderType;
  generate(request: LlmInferenceRequest): Promise<LlmInferenceResult>;
}

export const DEFAULT_MAX_RETRIES = 3;
