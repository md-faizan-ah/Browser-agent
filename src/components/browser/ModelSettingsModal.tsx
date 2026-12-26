import React, { useState, useEffect, useCallback } from 'react';
import { X, AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react';
import { LlmPublicConfig } from '../../types/browser';

interface Props {
  isOpen: boolean;
  initialConfig?: LlmPublicConfig | null;
  onClose: () => void;
  onConfigUpdated?: (config: LlmPublicConfig) => void;
}

const DEFAULT_CONFIG: LlmPublicConfig = {
  provider: 'custom',
  custom: {
    baseUrl: '',
    model: '',
    supportsVision: false,
    visionFallbackEnabled: false,
    visionBaseUrl: '',
    visionModel: '',
    thinkingControlMode: 'manual',
    supportsReasoning: false,
    reasoningMode: 'off',
    reasoningParamFormat: 'auto',
    customThoughtEnabled: true,
    temperature: 0.2,
    maxTokens: 2400,
    timeoutMs: 25000,
  },
  hasCustomApiKey: false,
};

function normalizeLlmConfig(raw?: LlmPublicConfig | null): LlmPublicConfig {
  if (!raw) return DEFAULT_CONFIG;
  const thinkingControlMode: LlmPublicConfig['custom']['thinkingControlMode'] =
    raw.custom?.thinkingControlMode === 'auto' ? 'auto' : 'manual';
  const supportsReasoning = Boolean(raw.custom?.supportsReasoning);
  const rawMode = String(raw.custom?.reasoningMode || '').toLowerCase();
  const mappedMode: LlmPublicConfig['custom']['reasoningMode'] =
    rawMode === 'on' || rawMode === 'high'
      ? 'high'
      : rawMode === 'medium'
        ? 'medium'
        : rawMode === 'low'
          ? 'low'
          : 'low';
  const visionModel = String(raw.custom?.visionModel || '');
  const visionFallbackEnabled =
    typeof raw.custom?.visionFallbackEnabled === 'boolean'
      ? raw.custom.visionFallbackEnabled
      : Boolean(visionModel.trim());
  const customThoughtEnabled = supportsReasoning
    ? false
    : typeof raw.custom?.customThoughtEnabled === 'boolean'
      ? raw.custom.customThoughtEnabled
      : true;
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    provider: 'custom',
    custom: {
      ...DEFAULT_CONFIG.custom,
      ...(raw.custom || {}),
      supportsVision: Boolean(raw.custom?.supportsVision),
      visionFallbackEnabled,
      visionBaseUrl: String(raw.custom?.visionBaseUrl || ''),
      visionModel,
      thinkingControlMode,
      supportsReasoning,
      reasoningMode: supportsReasoning ? mappedMode : 'off',
      reasoningParamFormat: raw.custom?.reasoningParamFormat || 'auto',
      customThoughtEnabled,
    },
  };
}

export const ModelSettingsModal: React.FC<Props> = ({
  isOpen,
  initialConfig,
  onClose,
  onConfigUpdated,
}) => {
  const [config, setConfig] = useState<LlmPublicConfig>(() => normalizeLlmConfig(initialConfig));
  const [maxTokensInput, setMaxTokensInput] = useState<string>(() =>
    String(normalizeLlmConfig(initialConfig).custom.maxTokens ?? 2400)
  );

  const [isFetching, setIsFetching] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [testingTarget, setTestingTarget] = useState<'primary' | 'vision' | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);

  const syncModalConfig = useCallback((next: LlmPublicConfig) => {
    setConfig(next);
    setMaxTokensInput(String(next.custom.maxTokens ?? 2400));
  }, []);

  const buildSanitizedCustom = useCallback(
    (nextConfig: LlmPublicConfig) => {
      const trimmedMax = maxTokensInput.trim();
      const parsedMax = trimmedMax ? Number(trimmedMax) : 2400;
      const resolvedMaxTokens =
        Number.isFinite(parsedMax) && parsedMax > 0
          ? Math.max(256, Math.min(32768, Math.round(parsedMax)))
          : 2400;
      const thinkingControlMode =
        nextConfig.custom.thinkingControlMode === 'auto' ? 'auto' : 'manual';
      return {
        ...nextConfig.custom,
        thinkingControlMode,
        maxTokens: resolvedMaxTokens,
        customThoughtEnabled: nextConfig.custom.supportsReasoning
          ? false
          : Boolean(nextConfig.custom.customThoughtEnabled),
        reasoningMode: nextConfig.custom.supportsReasoning ? nextConfig.custom.reasoningMode : 'off',
      };
    },
    [maxTokensInput]
  );

  const loadStatus = useCallback(async () => {
    setIsFetching(true);
    setErrorMessage(null);
    setTestResult(null);
    try {
      const res = await fetch('/api/llm/status', { cache: 'no-store' });
      const data = await res.json();
      if (data.config) {
        const normalized = normalizeLlmConfig(data.config);
        syncModalConfig(normalized);
        onConfigUpdated?.(normalized);
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to load model settings');
    } finally {
      setIsFetching(false);
    }
  }, [onConfigUpdated, syncModalConfig]);

  useEffect(() => {
    if (isOpen) {
      if (initialConfig) {
        syncModalConfig(normalizeLlmConfig(initialConfig));
      }
      loadStatus();
    }
  }, [isOpen]);

  const applyConfig = async (nextConfig: LlmPublicConfig) => {
    setIsSaving(true);
    setErrorMessage(null);
    setSaveSuccess(false);
    try {
      const sanitizedCustom = buildSanitizedCustom(nextConfig);
      const res = await fetch('/api/llm/configure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          custom: sanitizedCustom,
        }),
      });
      const data = await res.json();
      const normalized = data.config ? normalizeLlmConfig(data.config) : null;
      if (normalized) {
        syncModalConfig(normalized);
      }
      if (data.success) {
        setSaveSuccess(true);
        if (normalized) onConfigUpdated?.(normalized);
        setTimeout(() => setSaveSuccess(false), 2500);
      } else {
        setErrorMessage(data.error || 'Failed to update model configuration');
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Error saving model configuration');
    } finally {
      setIsSaving(false);
    }
  };

  const handleTestEndpoint = async (target: 'primary' | 'vision') => {
    setTestingTarget(target);
    setErrorMessage(null);
    setTestResult(null);
    try {
      const res = await fetch('/api/llm/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ custom: buildSanitizedCustom(config), target }),
      });
      const data = await res.json();
      const label = target === 'vision' ? 'VLM' : 'Primary model';
      if (data.success) {
        setTestResult({
          success: true,
          message: `${label} connected to ${data.model} in ${data.latencyMs}ms`,
          latencyMs: data.latencyMs,
        });
      } else {
        setTestResult({
          success: false,
          message: `${label}: ${data.error || 'Connection check failed'}`,
          latencyMs: data.latencyMs,
        });
      }
    } catch (err: any) {
      setTestResult({
        success: false,
        message: err.message || 'Failed to test endpoint',
      });
    } finally {
      setTestingTarget(null);
    }
  };

  if (!isOpen) return null;

  const effectiveVisionBaseUrl = config.custom.visionBaseUrl.trim() || config.custom.baseUrl.trim();
  const canTestPrimary = Boolean(config.custom.baseUrl.trim() && config.custom.model.trim());
  const canTestVision = Boolean(effectiveVisionBaseUrl && config.custom.visionModel.trim());

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-[#111113] border border-white/[0.1] rounded-xl max-w-xl w-full overflow-hidden my-8">
        {/* Header */}
        <div className="px-6 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Model & Inference</h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Configure your OpenAI-compatible inference endpoint (OpenRouter, Groq, Modal vLLM, Fireworks, Ollama, Gemini OpenAI) and an optional VLM for vision turns.
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-md text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-4 text-xs text-zinc-300">
          <div>
            <label className="block font-medium text-zinc-200 mb-1.5">Endpoint Base URL</label>
            <input
              type="text"
              placeholder="https://openrouter.ai/api/v1 or https://api.groq.com/openai/v1"
              value={config.custom.baseUrl}
              onChange={(e) =>
                setConfig({ ...config, custom: { ...config.custom, baseUrl: e.target.value } })
              }
              className="w-full bg-[#0a0a0b] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 outline-none"
            />
          </div>

          <div>
            <label className="block font-medium text-zinc-200 mb-1.5">Model ID</label>
            <input
              type="text"
              placeholder="nvidia/nemotron-3.5-lightning:free or Qwen/Qwen3-8B"
              value={config.custom.model}
              onChange={(e) =>
                setConfig({ ...config, custom: { ...config.custom, model: e.target.value } })
              }
              className="w-full bg-[#0a0a0b] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 outline-none"
            />
          </div>

          {/* Capabilities & Optional Vision Model */}
          <div className="bg-[#0a0a0b] border border-white/[0.08] rounded-lg p-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-medium text-zinc-100">Model Supports Vision (Images)</div>
                <div className="text-[11px] text-zinc-400 mt-0.5">
                  Enable if your primary model natively accepts image inputs. Leave OFF for text-only models.
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer shrink-0 ml-3">
                <input
                  type="checkbox"
                  checked={config.custom.supportsVision}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      custom: { ...config.custom, supportsVision: e.target.checked },
                    })
                  }
                  className="sr-only peer"
                />
                <div className="w-10 h-5 bg-zinc-800 rounded-full peer peer-checked:bg-zinc-100 after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-zinc-400 peer-checked:after:bg-zinc-950 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-5" />
              </label>
            </div>

            {!config.custom.supportsVision && (
              <div className="pt-2.5 border-t border-white/[0.06] space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="font-medium text-zinc-100">Optional Vision Model (VLM)</div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      When ON, only explicit screenshot requests, immediate failed-action recovery, or empty-DOM turns route to this VLM. Leave OFF for VTR-only mode.
                    </div>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer shrink-0 ml-3">
                    <input
                      type="checkbox"
                      checked={config.custom.visionFallbackEnabled}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          custom: { ...config.custom, visionFallbackEnabled: e.target.checked },
                        })
                      }
                      className="sr-only peer"
                    />
                    <div className="w-10 h-5 bg-zinc-800 rounded-full peer peer-checked:bg-zinc-100 after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-zinc-400 peer-checked:after:bg-zinc-950 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-5" />
                  </label>
                </div>

                {config.custom.visionFallbackEnabled && (
                  <div className="pt-2.5 border-t border-white/[0.06] space-y-2.5">
                    <div>
                      <label className="block text-[11px] font-medium text-zinc-300 mb-1">
                        Vision Model ID
                      </label>
                      <input
                        type="text"
                        placeholder="qwen/qwen2.5-vl-72b-instruct or gemini-2.5-flash"
                        value={config.custom.visionModel}
                        onChange={(e) =>
                          setConfig({
                            ...config,
                            custom: { ...config.custom, visionModel: e.target.value },
                          })
                        }
                        className="w-full bg-[#111113] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 outline-none"
                      />
                    </div>
                    <div className="flex items-end gap-2">
                      <div className="flex-1">
                        <label className="block text-[11px] font-medium text-zinc-300 mb-1">
                          Vision Base URL (optional)
                        </label>
                        <input
                          type="text"
                          placeholder="Defaults to primary Endpoint Base URL"
                          value={config.custom.visionBaseUrl}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              custom: { ...config.custom, visionBaseUrl: e.target.value },
                            })
                          }
                          className="w-full bg-[#111113] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 outline-none"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => handleTestEndpoint('vision')}
                        disabled={testingTarget !== null || !canTestVision}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-white/[0.05] hover:bg-white/[0.1] text-zinc-200 border border-white/[0.08] transition-colors disabled:opacity-40 shrink-0"
                      >
                        <RefreshCw className={`w-3 h-3 ${testingTarget === 'vision' ? 'animate-spin' : ''}`} />
                        <span>{testingTarget === 'vision' ? 'Testing...' : 'Test VLM'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="pt-2.5 border-t border-white/[0.06] space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-medium text-zinc-100">Thinking &amp; Reasoning Control</div>
                  <div className="text-[11px] text-zinc-400 mt-0.5">
                    {config.custom.thinkingControlMode === 'auto'
                      ? 'Automatically shifts between Fast, Custom Thought, and Native Reasoning based on stalls, popups, and a final Finish Check.'
                      : 'Manually control Internal Model Reasoning, Custom JSON Thought, and reasoning effort.'}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-1 bg-[#111113] p-0.5 rounded-lg border border-white/[0.08] shrink-0">
                  {(['auto', 'manual'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() =>
                        setConfig({
                          ...config,
                          custom: { ...config.custom, thinkingControlMode: mode },
                        })
                      }
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors ${
                        config.custom.thinkingControlMode === mode
                          ? 'bg-zinc-100 text-zinc-950'
                          : 'text-zinc-400 hover:text-zinc-100'
                      }`}
                    >
                      {mode === 'auto' ? 'Automatic' : 'Manual'}
                    </button>
                  ))}
                </div>
              </div>

              {config.custom.thinkingControlMode === 'auto' ? (
                <div className="pt-2.5 border-t border-white/[0.06] space-y-2.5">
                  <div className="grid grid-cols-3 gap-2 text-[11px]">
                    <div className="rounded-lg bg-[#111113] border border-white/[0.06] px-2.5 py-2">
                      <div className="font-medium text-zinc-200">1. Fast</div>
                      <div className="text-zinc-400 mt-0.5 leading-snug">Routine steps, reasoning &amp; thought off</div>
                    </div>
                    <div className="rounded-lg bg-[#111113] border border-white/[0.06] px-2.5 py-2">
                      <div className="font-medium text-zinc-200">2. Thought</div>
                      <div className="text-zinc-400 mt-0.5 leading-snug">1-line thought on modals, misses &amp; friction</div>
                    </div>
                    <div className="rounded-lg bg-[#111113] border border-white/[0.06] px-2.5 py-2">
                      <div className="font-medium text-zinc-200">3. Reasoning</div>
                      <div className="text-zinc-400 mt-0.5 leading-snug">Low effort + Finish Check on loops &amp; finish</div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <label className="text-[11px] font-medium text-zinc-300 shrink-0">
                      Parameter Format
                    </label>
                    <select
                      value={config.custom.reasoningParamFormat}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          custom: {
                            ...config.custom,
                            reasoningParamFormat: e.target.value as LlmPublicConfig['custom']['reasoningParamFormat'],
                          },
                        })
                      }
                      className="w-60 bg-[#111113] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-2.5 py-1.5 text-[11px] text-zinc-100 outline-none"
                    >
                      <option value="auto">Auto (by URL)</option>
                      <option value="openai">OpenAI / Groq (reasoning_effort)</option>
                      <option value="openrouter">OpenRouter (reasoning)</option>
                      <option value="vllm">vLLM / Modal (enable_thinking)</option>
                    </select>
                  </div>
                </div>
              ) : (
                <>
                  <div className="pt-2.5 border-t border-white/[0.06] flex items-center justify-between">
                    <div>
                      <div className="font-medium text-zinc-100">Internal Model Reasoning (Thinking)</div>
                      <div className="text-[11px] text-zinc-400 mt-0.5">
                        When OFF, sends disable parameters so hybrid models skip internal thinking tokens. When ON, choose Low / Medium / High effort and Custom Thought turns OFF automatically.
                      </div>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer shrink-0 ml-3">
                      <input
                        type="checkbox"
                        checked={Boolean(config.custom.supportsReasoning)}
                        onChange={(e) => {
                          const enabled = e.target.checked;
                          setConfig({
                            ...config,
                            custom: {
                              ...config.custom,
                              supportsReasoning: enabled,
                              customThoughtEnabled: enabled ? false : true,
                              reasoningMode: enabled
                                ? config.custom.reasoningMode === 'off'
                                  ? 'low'
                                  : config.custom.reasoningMode
                                : 'off',
                            },
                          });
                        }}
                        className="sr-only peer"
                      />
                      <div className="w-10 h-5 bg-zinc-800 rounded-full peer peer-checked:bg-zinc-100 after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-zinc-400 peer-checked:after:bg-zinc-950 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-5" />
                    </label>
                  </div>

                  <div className="pt-2.5 border-t border-white/[0.06] flex items-center justify-between">
                    <div>
                      <div className="font-medium text-zinc-100">Custom JSON Thought</div>
                      <div className="text-[11px] text-zinc-400 mt-0.5">
                        {config.custom.supportsReasoning
                          ? 'Automatically OFF while Internal Model Reasoning is ON to prevent duplicate thinking.'
                          : 'When ON, asks the agent for a brief (<=35 words) JSON thought before each action. When OFF, omits thought completely for faster, lower-token replies.'}
                      </div>
                    </div>
                    <label
                      className={`relative inline-flex items-center shrink-0 ml-3 ${
                        config.custom.supportsReasoning ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
                      }`}
                    >
                      <input
                        type="checkbox"
                        disabled={Boolean(config.custom.supportsReasoning)}
                        checked={!config.custom.supportsReasoning && Boolean(config.custom.customThoughtEnabled)}
                        onChange={(e) => {
                          const enabled = e.target.checked;
                          setConfig({
                            ...config,
                            custom: {
                              ...config.custom,
                              customThoughtEnabled: enabled,
                            },
                          });
                        }}
                        className="sr-only peer"
                      />
                      <div className="w-10 h-5 bg-zinc-800 rounded-full peer peer-checked:bg-zinc-100 after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-zinc-400 peer-checked:after:bg-zinc-950 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-5" />
                    </label>
                  </div>

                  {config.custom.supportsReasoning && (
                    <div className="pt-2.5 border-t border-white/[0.06] space-y-2.5">
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-medium text-zinc-300 mb-1.5">
                            Reasoning Effort Budget
                          </label>
                          <div className="grid grid-cols-3 gap-1 bg-[#111113] p-0.5 rounded-lg border border-white/[0.08]">
                            {(['low', 'medium', 'high'] as const).map((mode) => (
                              <button
                                key={mode}
                                type="button"
                                onClick={() =>
                                  setConfig({
                                    ...config,
                                    custom: { ...config.custom, reasoningMode: mode },
                                  })
                                }
                                className={`py-1 rounded-md text-[11px] font-medium capitalize transition-colors ${
                                  config.custom.reasoningMode === mode
                                    ? 'bg-zinc-100 text-zinc-950'
                                    : 'text-zinc-400 hover:text-zinc-100'
                                }`}
                              >
                                {mode}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div>
                          <label className="block text-[11px] font-medium text-zinc-300 mb-1.5">
                            Parameter Format
                          </label>
                          <select
                            value={config.custom.reasoningParamFormat}
                            onChange={(e) =>
                              setConfig({
                                ...config,
                                custom: {
                                  ...config.custom,
                                  reasoningParamFormat: e.target.value as LlmPublicConfig['custom']['reasoningParamFormat'],
                                },
                              })
                            }
                            className="w-full bg-[#111113] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-2.5 py-1.5 text-[11px] text-zinc-100 outline-none"
                          >
                            <option value="auto">Auto (by URL)</option>
                            <option value="openai">OpenAI / Groq (reasoning_effort)</option>
                            <option value="openrouter">OpenRouter (reasoning)</option>
                            <option value="vllm">vLLM / Modal (enable_thinking)</option>
                          </select>
                        </div>
                      </div>
                      <p className="text-[11px] text-zinc-500 leading-relaxed">
                        Reasoning budget parameters are sent strictly as configured when enabled.
                      </p>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Temperature, Max Output Tokens & Timeout */}
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block font-medium text-zinc-200 mb-1.5">Temperature</label>
              <input
                type="number"
                step="0.1"
                min="0"
                max="1.5"
                value={config.custom.temperature}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    custom: { ...config.custom, temperature: Number(e.target.value) || 0 },
                  })
                }
                className="w-full bg-[#0a0a0b] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 outline-none"
              />
            </div>
            <div>
              <label className="block font-medium text-zinc-200 mb-1.5">Max Tokens</label>
              <input
                type="number"
                step="256"
                min="256"
                max="32768"
                placeholder="2400"
                value={maxTokensInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setMaxTokensInput(raw);
                  const parsed = raw.trim() ? Number(raw) : 2400;
                  setConfig({
                    ...config,
                    custom: {
                      ...config.custom,
                      maxTokens: Number.isFinite(parsed) && parsed > 0 ? parsed : 2400,
                    },
                  });
                }}
                className="w-full bg-[#0a0a0b] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 outline-none"
              />
            </div>
            <div>
              <label className="block font-medium text-zinc-200 mb-1.5">Timeout (ms)</label>
              <input
                type="number"
                step="1000"
                min="3000"
                max="120000"
                value={config.custom.timeoutMs}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    custom: { ...config.custom, timeoutMs: Number(e.target.value) || 25000 },
                  })
                }
                className="w-full bg-[#0a0a0b] border border-white/[0.1] focus:border-white/[0.3] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 outline-none"
              />
            </div>
          </div>

          {/* Read-only Server Auth & Connection Check */}
          <div className="bg-[#0a0a0b] border border-white/[0.08] rounded-lg px-3.5 py-2.5 flex items-center justify-between gap-3">
            <div className="text-[11px] text-zinc-400">
              Bearer Auth:{' '}
              <span className="font-mono text-zinc-200">
                {config.hasCustomApiKey ? 'CUSTOM_LLM_API_KEY set' : 'None (public or set CUSTOM_LLM_API_KEY env)'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleTestEndpoint('primary')}
              disabled={testingTarget !== null || !canTestPrimary}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs bg-white/[0.05] hover:bg-white/[0.1] text-zinc-200 border border-white/[0.08] transition-colors disabled:opacity-40 shrink-0"
            >
              <RefreshCw className={`w-3 h-3 ${testingTarget === 'primary' ? 'animate-spin' : ''}`} />
              <span>{testingTarget === 'primary' ? 'Testing...' : 'Test Endpoint'}</span>
            </button>
          </div>

          {testResult && (
            <div
              className={`p-3 rounded-lg border flex items-center gap-2 ${
                testResult.success
                  ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-200'
                  : 'bg-red-500/10 border-red-500/20 text-red-200'
              }`}
            >
              {testResult.success ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{testResult.message}</span>
            </div>
          )}

          {errorMessage && (
            <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-200 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {saveSuccess && (
            <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>Inference configuration applied.</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 border-t border-white/[0.08] flex items-center justify-end gap-2">
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05] transition-colors"
          >
            Close
          </button>
          <button
            onClick={() => applyConfig(config)}
            disabled={isSaving || isFetching}
            className="px-4 py-1.5 rounded-lg text-xs font-medium bg-zinc-100 hover:bg-white text-zinc-950 transition-colors disabled:opacity-50"
          >
            {isSaving ? 'Applying...' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  );
};
