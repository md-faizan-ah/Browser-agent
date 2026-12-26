import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { llmGateway } from '../llmProvider.ts';
import { parseModelJsonResponse } from './jsonParser.ts';

export const DEFAULT_PLANNER_GEMINI_MODEL =
  String(process.env.PLANNER_GEMINI_MODEL || '').trim() || 'gemini-3.5-flash-lite';

export const PLANNER_FALLBACK_GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
] as const;

export const PLANNER_ATTEMPT_TIMEOUT_MS = 18000;

export interface PlannerGenerateRequest {
  systemInstruction: string;
  userPrompt: string;
  responseSchema: any;
  isReplan?: boolean;
  signal?: AbortSignal;
}

export interface PlannerGenerateResponse {
  parsed: any;
  rawText: string;
  provider: string;
  model: string;
  latencyMs: number;
  fallbackUsed?: boolean;
}

export interface PlannerLlmProvider {
  generatePlan(request: PlannerGenerateRequest): Promise<PlannerGenerateResponse>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Planner request aborted');
    err.name = 'AbortError';
    throw err;
  }
}

function isAbortError(err: any): boolean {
  return err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('aborted');
}

function supportsThinkingLevelParam(modelId: string): boolean {
  return /^gemini-(?:[3-9]|\d{2,})(?:\.|-|$)/i.test(String(modelId || '').trim());
}

function buildCombinedAbortSignal(timeoutMs: number, callerSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason || new Error('Aborted'));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason || new Error('Aborted'));
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    const timeoutErr = new Error(`Planner inference timed out after ${timeoutMs}ms`);
    timeoutErr.name = 'TimeoutError';
    controller.abort(timeoutErr);
  }, Math.max(1000, timeoutMs));

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

function buildCustomPlannerFormatInstruction(): string {
  return [
    '',
    '### REQUIRED STRICT JSON OUTPUT FORMAT (PLANNER AGENT):',
    'Respond with ONLY a single valid JSON object (no markdown fences, no commentary) containing:',
    '- "title" (string): concise task title (max 80 chars)',
    '- "summary" (string): clear 1-sentence goal summary',
    '- "approach" (string): cohesive overall strategy for executing this task in the browser',
    '- "sub_tasks" (array of 2 to 8 objects): ordered checklist where each item has:',
    '  * "title" (string): concise action-oriented sub-task step',
    '  * "approach" (string): specific guidance/method/verification rule for this sub-task',
  ].join('\n');
}

export class GeminiPlannerProvider implements PlannerLlmProvider {
  private readonly modelId: string;
  private readonly timeoutMs: number;
  private readonly customFallback?: (request: PlannerGenerateRequest) => Promise<PlannerGenerateResponse>;
  private cachedClient: GoogleGenAI | null = null;
  private cachedApiKey: string = '';

  constructor(options?: {
    modelId?: string;
    timeoutMs?: number;
    customFallback?: (request: PlannerGenerateRequest) => Promise<PlannerGenerateResponse>;
  }) {
    this.modelId = String(options?.modelId || DEFAULT_PLANNER_GEMINI_MODEL).trim() || DEFAULT_PLANNER_GEMINI_MODEL;
    this.timeoutMs = Math.max(1000, Number(options?.timeoutMs || PLANNER_ATTEMPT_TIMEOUT_MS));
    this.customFallback = options?.customFallback;
  }

  private resolveGeminiApiKey(): string {
    return String(process.env.GEMINI_API_KEY || '').trim();
  }

  private getClient(): GoogleGenAI | null {
    const apiKey = this.resolveGeminiApiKey();
    if (!apiKey) return null;
    if (!this.cachedClient || this.cachedApiKey !== apiKey) {
      this.cachedClient = new GoogleGenAI({ apiKey });
      this.cachedApiKey = apiKey;
    }
    return this.cachedClient;
  }

  private getModelFallbackChain(): string[] {
    const seen = new Set<string>();
    const chain: string[] = [];
    for (const candidate of [this.modelId, ...PLANNER_FALLBACK_GEMINI_MODELS]) {
      const clean = String(candidate || '').trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        chain.push(clean);
      }
    }
    return chain;
  }

  private async runCustomGatewayFallback(
    request: PlannerGenerateRequest,
    startedAtMs: number
  ): Promise<PlannerGenerateResponse> {
    throwIfAborted(request.signal);

    if (this.customFallback) {
      return await this.customFallback(request);
    }

    // IMPORTANT: Do NOT pass responseSchema here because OpenAiCompatibleAdapter
    // injects the Browser Operator's `action`/`task_status` schema whenever responseSchema is truthy.
    const fallbackResult = await llmGateway.generate({
      systemInstruction: `${request.systemInstruction}${buildCustomPlannerFormatInstruction()}`,
      messages: [{ role: 'user', text: request.userPrompt }],
      responseSchema: undefined,
      hasScreenshot: false,
      nativeReasoning: false,
      customThought: false,
      stream: false,
      signal: request.signal,
      maxRetries: 1,
    });

    const rawText = String(fallbackResult.rawText || '').trim();
    const parsed =
      fallbackResult.parsed && typeof fallbackResult.parsed === 'object'
        ? fallbackResult.parsed
        : parseModelJsonResponse(rawText).parsed;

    return {
      parsed,
      rawText,
      provider: fallbackResult.provider || 'custom',
      model: fallbackResult.model || 'custom-fallback',
      latencyMs: Math.max(1, Date.now() - startedAtMs),
      fallbackUsed: true,
    };
  }

  private async callSingleGeminiModel(
    ai: GoogleGenAI,
    modelId: string,
    request: PlannerGenerateRequest,
    useThinkingConfig: boolean
  ): Promise<{ rawText: string; parsed: any }> {
    const { signal, cleanup } = buildCombinedAbortSignal(this.timeoutMs, request.signal);
    try {
      const config: Record<string, any> = {
        systemInstruction: request.systemInstruction,
        responseMimeType: 'application/json',
        responseJsonSchema: request.responseSchema,
        temperature: 0.2,
        abortSignal: signal,
      };
      if (useThinkingConfig && supportsThinkingLevelParam(modelId)) {
        config.thinkingConfig = {
          thinkingLevel: ThinkingLevel.LOW,
        };
      }

      const response = await ai.models.generateContent({
        model: modelId,
        contents: request.userPrompt,
        config,
      });

      const rawText = String(response?.text || '').trim();
      const jsonAttempt = parseModelJsonResponse(rawText);
      const parsed = jsonAttempt.parsed || (rawText ? JSON.parse(rawText) : null);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error(`Planner model ${modelId} returned empty or non-JSON response.`);
      }
      return { rawText, parsed };
    } finally {
      cleanup();
    }
  }

  public async generatePlan(request: PlannerGenerateRequest): Promise<PlannerGenerateResponse> {
    throwIfAborted(request.signal);
    const t0 = Date.now();
    const ai = this.getClient();

    if (!ai) {
      return await this.runCustomGatewayFallback(request, t0);
    }

    const errors: string[] = [];
    const modelChain = this.getModelFallbackChain();

    for (let i = 0; i < modelChain.length; i++) {
      const candidateModel = modelChain[i];
      throwIfAborted(request.signal);

      try {
        const useThinking = supportsThinkingLevelParam(candidateModel);
        let result: { rawText: string; parsed: any };
        try {
          result = await this.callSingleGeminiModel(ai, candidateModel, request, useThinking);
        } catch (firstErr: any) {
          if (request.signal?.aborted) {
            throw firstErr;
          }
          const status = Number(firstErr?.status || firstErr?.statusCode || 0);
          const msg = String(firstErr?.message || '');
          // If thinkingConfig rejected on 400, retry the same model once without thinkingConfig
          if (useThinking && (status === 400 || /thinking/i.test(msg))) {
            result = await this.callSingleGeminiModel(ai, candidateModel, request, false);
          } else {
            throw firstErr;
          }
        }

        return {
          parsed: result.parsed,
          rawText: result.rawText,
          provider: 'gemini',
          model: candidateModel,
          latencyMs: Math.max(1, Date.now() - t0),
          fallbackUsed: i > 0,
        };
      } catch (err: any) {
        if (request.signal?.aborted && isAbortError(err)) {
          throw err;
        }
        const detail = `${candidateModel}: ${err?.message || err}`;
        errors.push(detail);
        console.warn(`[Planner] Gemini model attempt failed (${detail}). Trying fallback...`);
      }
    }

    try {
      return await this.runCustomGatewayFallback(request, t0);
    } catch (fallbackErr: any) {
      if (request.signal?.aborted) {
        throw fallbackErr;
      }
      throw new Error(
        `All planner providers failed. Gemini errors: [${errors.join(' | ')}]; Custom fallback error: ${fallbackErr?.message || fallbackErr}`
      );
    }
  }
}
