export * from './llm/types.ts';
export { parseModelJsonResponse } from './llm/jsonParser.ts';
export { ThinkAndJsonStreamParser } from './llm/streamParser.ts';

import type {
  CustomLlmSettings,
  LlmInferenceRequest,
  LlmInferenceResult,
  LlmProviderType,
  LlmPublicConfig,
} from './llm/types.ts';
import {
  PERSISTED_CONFIG_PATH,
  applyPersistedConfigToSettings,
  createDefaultCustomSettingsFromEnv,
  normalizeReasoningMode,
  normalizeReasoningParamFormat,
  normalizeThinkingControlMode,
  resolveDefaultApiKeyForUrl,
  savePersistedCustomSettings,
} from './llm/configStore.ts';
import { OpenAiCompatibleAdapter } from './llm/openaiAdapter.ts';

export class LlmGateway {
  private provider: LlmProviderType = 'custom';
  private customSettings: CustomLlmSettings;
  private runtimeApiKey: string = '';
  private runtimeVisionApiKey: string = '';
  private primaryAdapter: OpenAiCompatibleAdapter;
  private visionAdapter: OpenAiCompatibleAdapter;
  private readonly persistedConfigPath: string;

  constructor(configPath: string = PERSISTED_CONFIG_PATH) {
    this.persistedConfigPath = configPath;
    this.customSettings = createDefaultCustomSettingsFromEnv();
    applyPersistedConfigToSettings(this.customSettings, this.persistedConfigPath);

    this.primaryAdapter = new OpenAiCompatibleAdapter(
      () => this.customSettings,
      (url) => this.resolvePrimaryApiKey(url)
    );
    this.visionAdapter = new OpenAiCompatibleAdapter(
      () => ({
        ...this.customSettings,
        baseUrl: this.customSettings.visionBaseUrl.trim() || this.customSettings.baseUrl,
        model: this.customSettings.visionModel.trim(),
        supportsVision: true,
        supportsReasoning: false,
        reasoningMode: 'off',
      }),
      (url) => this.resolveVisionApiKey(url)
    );

    const hasPrimaryKey = Boolean(this.resolvePrimaryApiKey(this.customSettings.baseUrl));
    console.log(
      `[LlmGateway] Boot config: baseUrl=${this.customSettings.baseUrl || '(EMPTY)'} model=${this.customSettings.model || '(EMPTY)'} hasApiKey=${hasPrimaryKey} supportsVision=${this.customSettings.supportsVision} visionFallback=${this.customSettings.visionFallbackEnabled}`
    );
  }

  private resolvePrimaryApiKey(baseUrl: string, overrideKey?: string): string {
    if (typeof overrideKey === 'string' && overrideKey.trim()) {
      return overrideKey.trim();
    }
    if (this.runtimeApiKey) {
      return this.runtimeApiKey;
    }
    return resolveDefaultApiKeyForUrl(baseUrl, false);
  }

  private resolveVisionApiKey(baseUrl: string, overrideKey?: string): string {
    if (typeof overrideKey === 'string' && overrideKey.trim()) {
      return overrideKey.trim();
    }
    if (this.runtimeVisionApiKey) {
      return this.runtimeVisionApiKey;
    }
    const envVisionKey = String(process.env.VISION_LLM_API_KEY || '').trim();
    if (envVisionKey) {
      return envVisionKey;
    }
    if (this.runtimeApiKey) {
      return this.runtimeApiKey;
    }
    return resolveDefaultApiKeyForUrl(baseUrl, true);
  }

  public getPublicConfig(): LlmPublicConfig {
    const primaryUrl = this.customSettings.baseUrl;
    const visionUrl = this.customSettings.visionBaseUrl.trim() || primaryUrl;
    return {
      provider: this.provider,
      custom: { ...this.customSettings },
      hasCustomApiKey: Boolean(this.resolvePrimaryApiKey(primaryUrl)),
      hasVisionApiKey: Boolean(this.resolveVisionApiKey(visionUrl)),
    };
  }

  public hasVisionCapability(): boolean {
    if (this.customSettings.supportsVision) return true;
    return Boolean(
      this.customSettings.visionFallbackEnabled && this.customSettings.visionModel.trim()
    );
  }

  public isVisionFallbackActive(hasScreenshot: boolean = false): boolean {
    return Boolean(
      hasScreenshot &&
        !this.customSettings.supportsVision &&
        this.customSettings.visionFallbackEnabled &&
        this.customSettings.visionModel.trim()
    );
  }

  public getThinkingControlMode(): 'manual' | 'auto' {
    return this.customSettings.thinkingControlMode === 'auto' ? 'auto' : 'manual';
  }

  public isNativeReasoningActive(hasScreenshot: boolean = false): boolean {
    if (this.isVisionFallbackActive(hasScreenshot)) {
      return false;
    }
    return Boolean(this.customSettings.supportsReasoning && this.customSettings.reasoningMode !== 'off');
  }

  public isCustomThoughtActive(hasScreenshot: boolean = false): boolean {
    if (this.isNativeReasoningActive(hasScreenshot)) {
      return false;
    }
    return Boolean(this.customSettings.customThoughtEnabled);
  }

  public configure(next: {
    provider?: LlmProviderType;
    custom?: Partial<CustomLlmSettings> & { apiKey?: string; visionApiKey?: string };
    apiKey?: string;
    visionApiKey?: string;
  }): LlmPublicConfig {
    const candidate: CustomLlmSettings = { ...this.customSettings };
    const wasSupportsReasoning = this.customSettings.supportsReasoning;

    if (next.custom) {
      if (typeof next.custom.baseUrl === 'string') {
        candidate.baseUrl = next.custom.baseUrl.trim();
      }
      if (typeof next.custom.model === 'string') {
        candidate.model = next.custom.model.trim();
      }
      if (typeof next.custom.supportsVision === 'boolean') {
        candidate.supportsVision = next.custom.supportsVision;
      }
      if (typeof next.custom.visionFallbackEnabled === 'boolean') {
        candidate.visionFallbackEnabled = next.custom.visionFallbackEnabled;
      }
      if (typeof next.custom.visionBaseUrl === 'string') {
        candidate.visionBaseUrl = next.custom.visionBaseUrl.trim();
      }
      if (typeof next.custom.visionModel === 'string') {
        candidate.visionModel = next.custom.visionModel.trim();
      }
      if (next.custom.thinkingControlMode !== undefined) {
        candidate.thinkingControlMode = normalizeThinkingControlMode(next.custom.thinkingControlMode);
      }
      if (typeof next.custom.supportsReasoning === 'boolean') {
        const wasSupported = candidate.supportsReasoning;
        candidate.supportsReasoning = next.custom.supportsReasoning;
        if (!next.custom.supportsReasoning) {
          candidate.reasoningMode = 'off';
        } else if (!wasSupported && next.custom.reasoningMode === undefined) {
          candidate.reasoningMode = 'low';
        }
      }
      if (next.custom.reasoningMode !== undefined && candidate.supportsReasoning) {
        candidate.reasoningMode = normalizeReasoningMode(next.custom.reasoningMode);
      }
      if (next.custom.reasoningParamFormat !== undefined) {
        candidate.reasoningParamFormat = normalizeReasoningParamFormat(
          next.custom.reasoningParamFormat
        );
      }
      if (typeof next.custom.customThoughtEnabled === 'boolean') {
        candidate.customThoughtEnabled = next.custom.customThoughtEnabled;
      }
      if (!candidate.supportsReasoning) {
        candidate.reasoningMode = 'off';
        if (wasSupportsReasoning && next.custom.customThoughtEnabled === undefined) {
          candidate.customThoughtEnabled = true;
        }
      } else if (candidate.reasoningMode !== 'off') {
        candidate.customThoughtEnabled = false;
      }
      if (typeof next.custom.temperature === 'number' && Number.isFinite(next.custom.temperature)) {
        candidate.temperature = Math.max(0, Math.min(1.5, next.custom.temperature));
      }
      if (next.custom.maxTokens === null) {
        candidate.maxTokens = 2400;
      } else if (typeof next.custom.maxTokens === 'number' && Number.isFinite(next.custom.maxTokens)) {
        candidate.maxTokens = Math.max(256, Math.min(32768, Math.round(next.custom.maxTokens)));
      }
      if (typeof next.custom.timeoutMs === 'number' && Number.isFinite(next.custom.timeoutMs)) {
        candidate.timeoutMs = Math.max(3000, Math.min(120000, Math.round(next.custom.timeoutMs)));
      }
    }

    if (!candidate.baseUrl || !candidate.model) {
      throw new Error('Endpoint Base URL and Model ID are required.');
    }
    if (!/^https?:\/\//i.test(candidate.baseUrl)) {
      throw new Error('Endpoint Base URL must start with http:// or https://.');
    }
    if (candidate.visionBaseUrl && !/^https?:\/\//i.test(candidate.visionBaseUrl)) {
      throw new Error('Vision Base URL must start with http:// or https://.');
    }

    if (
      !candidate.supportsVision &&
      candidate.visionFallbackEnabled &&
      !candidate.visionModel.trim()
    ) {
      throw new Error('Vision Model ID is required when Optional VLM Fallback is enabled.');
    }

    const nextApiKey =
      typeof next.apiKey === 'string'
        ? next.apiKey
        : typeof next.custom?.apiKey === 'string'
          ? next.custom.apiKey
          : undefined;
    const nextVisionApiKey =
      typeof next.visionApiKey === 'string'
        ? next.visionApiKey
        : typeof next.custom?.visionApiKey === 'string'
          ? next.custom.visionApiKey
          : undefined;

    this.customSettings = candidate;
    if (nextApiKey !== undefined) {
      this.runtimeApiKey = nextApiKey.trim();
    }
    if (nextVisionApiKey !== undefined) {
      this.runtimeVisionApiKey = nextVisionApiKey.trim();
    }

    this.provider = 'custom';
    savePersistedCustomSettings(this.provider, this.customSettings, this.persistedConfigPath);
    return this.getPublicConfig();
  }

  public async generate(request: LlmInferenceRequest): Promise<LlmInferenceResult> {
    const useVlmFallback = this.isVisionFallbackActive(Boolean(request.hasScreenshot));
    const effectiveNativeReasoning =
      request.nativeReasoning ??
      (request.reasoningMode !== undefined
        ? request.reasoningMode !== 'off'
        : this.isNativeReasoningActive(Boolean(request.hasScreenshot)));
    const customThought =
      request.customThought ??
      (effectiveNativeReasoning ? false : this.isCustomThoughtActive(Boolean(request.hasScreenshot)));
    const reqWithReasoning: LlmInferenceRequest = {
      ...request,
      nativeReasoning: effectiveNativeReasoning,
      customThought,
    };

    if (useVlmFallback) {
      const res = await this.visionAdapter.generate({
        ...reqWithReasoning,
        nativeReasoning: false,
        reasoningMode: 'off',
      });
      return {
        ...res,
        routeReason: res.routeReason.startsWith('custom_endpoint')
          ? `vlm_fallback:${res.routeReason}`
          : res.routeReason,
      };
    }

    return this.primaryAdapter.generate(reqWithReasoning);
  }

  public async testCustomConnection(
    override?: Partial<CustomLlmSettings> & { apiKey?: string; visionApiKey?: string },
    target: 'primary' | 'vision' = 'primary',
    secretOverrides?: { apiKey?: string; visionApiKey?: string }
  ): Promise<{
    success: boolean;
    model: string;
    latencyMs: number;
    sample?: any;
    error?: string;
  }> {
    const isVisionTest = target === 'vision';
    const supportsReasoning = isVisionTest
      ? false
      : typeof override?.supportsReasoning === 'boolean'
        ? override.supportsReasoning
        : this.customSettings.supportsReasoning;
    const baseUrl = isVisionTest
      ? String(override?.visionBaseUrl ?? this.customSettings.visionBaseUrl ?? '').trim() ||
        String(override?.baseUrl ?? this.customSettings.baseUrl ?? '').trim()
      : String(override?.baseUrl ?? this.customSettings.baseUrl ?? '').trim();
    const model = isVisionTest
      ? String(override?.visionModel ?? this.customSettings.visionModel ?? '').trim()
      : String(override?.model ?? this.customSettings.model ?? '').trim();

    const tempSettings: CustomLlmSettings = {
      ...this.customSettings,
      ...(override || {}),
      supportsVision: isVisionTest ? true : Boolean(override?.supportsVision ?? this.customSettings.supportsVision),
      supportsReasoning,
      reasoningMode: supportsReasoning
        ? normalizeReasoningMode(override?.reasoningMode ?? this.customSettings.reasoningMode)
        : 'off',
      reasoningParamFormat: normalizeReasoningParamFormat(
        override?.reasoningParamFormat ?? this.customSettings.reasoningParamFormat
      ),
      baseUrl,
      model,
    };
    const keyOverride = isVisionTest
      ? typeof secretOverrides?.visionApiKey === 'string'
        ? secretOverrides.visionApiKey
        : typeof override?.visionApiKey === 'string'
          ? override.visionApiKey
          : undefined
      : typeof secretOverrides?.apiKey === 'string'
        ? secretOverrides.apiKey
        : typeof override?.apiKey === 'string'
          ? override.apiKey
          : undefined;
    const tester = new OpenAiCompatibleAdapter(
      () => tempSettings,
      (url) => (isVisionTest ? this.resolveVisionApiKey(url, keyOverride) : this.resolvePrimaryApiKey(url, keyOverride))
    );
    const t0 = Date.now();
    try {
      const res = await tester.generate({
        systemInstruction: 'You are a diagnostic ping endpoint. Reply ONLY with JSON: {"ok":true,"status":"ready"}',
        messages: [{ role: 'user', text: 'Reply with {"ok":true,"status":"ready"}' }],
        stream: false,
        nativeReasoning: false,
        maxRetries: 0,
      });
      return {
        success: true,
        model: res.model,
        latencyMs: Date.now() - t0,
        sample: res.parsed,
      };
    } catch (err: any) {
      return {
        success: false,
        model: tempSettings.model || 'unknown',
        latencyMs: Date.now() - t0,
        error: err?.message || 'Failed to connect to endpoint',
      };
    }
  }
}

export const llmGateway = new LlmGateway();
