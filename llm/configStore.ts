import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import type {
  CustomLlmSettings,
  LlmProviderType,
  ReasoningMode,
  ReasoningParamFormat,
  ThinkingControlMode,
} from './types.ts';

export const PERSISTED_CONFIG_PATH = path.resolve(process.cwd(), '.llm-config.json');

export function resolveDefaultApiKeyForUrl(baseUrl: string, preferVisionEnv: boolean = false): string {
  const customKey = String(process.env.CUSTOM_LLM_API_KEY || '').trim();
  const visionKey = preferVisionEnv ? String(process.env.VISION_LLM_API_KEY || '').trim() : '';
  if (visionKey) return visionKey;
  if (customKey) return customKey;
  if (/generativelanguage\.googleapis\.com/i.test(baseUrl)) {
    return String(process.env.GEMINI_API_KEY || '').trim();
  }
  return '';
}

export function normalizeReasoningMode(val: any): ReasoningMode {
  const lower = String(val || '').toLowerCase();
  if (lower === 'off' || lower === 'low' || lower === 'medium' || lower === 'high') return lower;
  if (lower === 'on') return 'high';
  return 'low';
}

export function normalizeReasoningParamFormat(val: any): ReasoningParamFormat {
  if (val === 'auto' || val === 'openai' || val === 'openrouter' || val === 'vllm') return val;
  return 'auto';
}

export function normalizeThinkingControlMode(val: any): ThinkingControlMode {
  return String(val || '').toLowerCase() === 'auto' ? 'auto' : 'manual';
}

export function createDefaultCustomSettingsFromEnv(): CustomLlmSettings {
  return {
    baseUrl: String(process.env.CUSTOM_LLM_BASE_URL || '').trim(),
    model: String(process.env.CUSTOM_LLM_MODEL || '').trim(),
    supportsVision: String(process.env.CUSTOM_LLM_SUPPORTS_VISION || '').toLowerCase() === 'true',
    visionFallbackEnabled:
      String(process.env.VISION_LLM_ENABLED || '').toLowerCase() === 'true' ||
      String(process.env.CUSTOM_LLM_VISION_FALLBACK || '').toLowerCase() === 'true',
    visionBaseUrl: String(process.env.VISION_LLM_BASE_URL || '').trim(),
    visionModel: String(process.env.VISION_LLM_MODEL || '').trim(),
    thinkingControlMode: normalizeThinkingControlMode(process.env.CUSTOM_LLM_THINKING_CONTROL_MODE),
    supportsReasoning: String(process.env.CUSTOM_LLM_SUPPORTS_REASONING || '').toLowerCase() === 'true',
    reasoningMode: 'off',
    reasoningParamFormat: 'auto',
    customThoughtEnabled:
      String(process.env.CUSTOM_LLM_THOUGHT_ENABLED || '').toLowerCase() === 'false'
        ? false
        : String(process.env.CUSTOM_LLM_SUPPORTS_REASONING || '').toLowerCase() !== 'true',
    temperature: 0.2,
    maxTokens: 2400,
    timeoutMs: 25000,
  };
}

export function applyPersistedConfigToSettings(
  target: CustomLlmSettings,
  configPath: string = PERSISTED_CONFIG_PATH
): void {
  try {
    if (!fs.existsSync(configPath)) return;
    const raw = fs.readFileSync(configPath, 'utf8');
    const saved = JSON.parse(raw);
    if (saved && typeof saved === 'object' && saved.custom && typeof saved.custom === 'object') {
      if (typeof saved.custom.baseUrl === 'string') {
        target.baseUrl = saved.custom.baseUrl.trim();
      }
      if (typeof saved.custom.model === 'string') {
        target.model = saved.custom.model.trim();
      }
      if (typeof saved.custom.supportsVision === 'boolean') {
        target.supportsVision = saved.custom.supportsVision;
      }
      if (typeof saved.custom.visionBaseUrl === 'string') {
        target.visionBaseUrl = saved.custom.visionBaseUrl.trim();
      }
      if (typeof saved.custom.visionModel === 'string') {
        target.visionModel = saved.custom.visionModel.trim();
      }
      if (typeof saved.custom.visionFallbackEnabled === 'boolean') {
        target.visionFallbackEnabled = saved.custom.visionFallbackEnabled;
      } else {
        target.visionFallbackEnabled = Boolean(target.visionModel);
      }
      if (saved.custom.thinkingControlMode !== undefined) {
        target.thinkingControlMode = normalizeThinkingControlMode(saved.custom.thinkingControlMode);
      }
      if (typeof saved.custom.supportsReasoning === 'boolean') {
        target.supportsReasoning = saved.custom.supportsReasoning;
      }
      if (saved.custom.reasoningMode !== undefined) {
        target.reasoningMode = normalizeReasoningMode(saved.custom.reasoningMode);
      }
      if (saved.custom.reasoningParamFormat !== undefined) {
        target.reasoningParamFormat = normalizeReasoningParamFormat(saved.custom.reasoningParamFormat);
      }
      if (typeof saved.custom.customThoughtEnabled === 'boolean') {
        target.customThoughtEnabled = saved.custom.customThoughtEnabled;
      } else {
        target.customThoughtEnabled = !target.supportsReasoning;
      }
      if (!target.supportsReasoning) {
        target.reasoningMode = 'off';
      } else if (target.reasoningMode !== 'off') {
        target.customThoughtEnabled = false;
      }
      if (typeof saved.custom.temperature === 'number' && Number.isFinite(saved.custom.temperature)) {
        target.temperature = Math.max(0, Math.min(1.5, saved.custom.temperature));
      }
      if (typeof saved.custom.maxTokens === 'number' && Number.isFinite(saved.custom.maxTokens)) {
        target.maxTokens = Math.max(256, Math.min(32768, Math.round(saved.custom.maxTokens)));
      }
      if (typeof saved.custom.timeoutMs === 'number' && Number.isFinite(saved.custom.timeoutMs)) {
        target.timeoutMs = Math.max(3000, Math.min(120000, Math.round(saved.custom.timeoutMs)));
      }
    }
  } catch (err: any) {
    console.warn('[LlmGateway] Failed to load persisted .llm-config.json:', err?.message || err);
  }
}

export function savePersistedCustomSettings(
  provider: LlmProviderType,
  customSettings: CustomLlmSettings,
  configPath: string = PERSISTED_CONFIG_PATH
): void {
  try {
    // Persist ONLY non-secret endpoint metadata (API keys stay strictly in memory / server env secrets)
    const payload = {
      provider,
      custom: {
        baseUrl: customSettings.baseUrl,
        model: customSettings.model,
        supportsVision: customSettings.supportsVision,
        visionFallbackEnabled: customSettings.visionFallbackEnabled,
        visionBaseUrl: customSettings.visionBaseUrl,
        visionModel: customSettings.visionModel,
        thinkingControlMode: customSettings.thinkingControlMode,
        supportsReasoning: customSettings.supportsReasoning,
        reasoningMode: customSettings.reasoningMode,
        reasoningParamFormat: customSettings.reasoningParamFormat,
        customThoughtEnabled: customSettings.customThoughtEnabled,
        temperature: customSettings.temperature,
        maxTokens: customSettings.maxTokens,
        timeoutMs: customSettings.timeoutMs,
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err: any) {
    console.warn('[LlmGateway] Failed to persist .llm-config.json:', err?.message || err);
  }
}
