import {
  DEFAULT_MAX_RETRIES,
  LlmDiagnosticError,
  type CustomLlmSettings,
  type LlmInferenceRequest,
  type LlmInferenceResult,
  type LlmProviderAdapter,
  type LlmProviderType,
  type LlmRetryEvent,
  type LlmTurnMessage,
  type ReasoningMode,
} from './types.ts';
import {
  buildRetryFeedbackMessage,
  formatDiagnosticsForLog,
  parseModelJsonResponse,
} from './jsonParser.ts';
import { ThinkAndJsonStreamParser } from './streamParser.ts';

export function buildEndpointUrls(rawBaseUrl: string): string[] {
  const trimmed = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new LlmDiagnosticError('Custom endpoint Base URL is empty.', {
      origin: 'code',
      category: 'AUTH_OR_CONFIG_ERROR',
      retryable: false,
      diagnostics: {
        provider: 'custom',
        model: 'unknown',
        attempt: 1,
        maxRetries: 0,
        detail: 'Missing custom endpoint baseUrl',
      },
    });
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new LlmDiagnosticError('Custom endpoint Base URL must start with http:// or https://', {
      origin: 'code',
      category: 'AUTH_OR_CONFIG_ERROR',
      retryable: false,
      diagnostics: {
        provider: 'custom',
        model: 'unknown',
        attempt: 1,
        maxRetries: 0,
        endpointUrl: trimmed,
        detail: 'Invalid URL scheme for custom baseUrl',
      },
    });
  }
  if (trimmed.endsWith('/chat/completions')) {
    return [trimmed];
  }
  if (/\/v\d+[a-z]*$/i.test(trimmed)) {
    return [`${trimmed}/chat/completions`];
  }
  let isRootOrigin = false;
  try {
    const parsed = new URL(trimmed);
    isRootOrigin = !parsed.pathname || parsed.pathname === '/';
  } catch {}

  // Dedicated endpoints (Modal .modal.direct, vLLM, Ollama, LM Studio) serve /v1/chat/completions at root
  if (isRootOrigin) {
    return [`${trimmed}/v1/chat/completions`, `${trimmed}/chat/completions`];
  }
  return [`${trimmed}/chat/completions`, `${trimmed}/v1/chat/completions`];
}

export function resolveReasoningParams(
  cfg: CustomLlmSettings,
  targetUrl: string,
  includeOffOptOut: boolean = true,
  overrideMode?: ReasoningMode
): Record<string, any> {
  const effectiveMode: ReasoningMode =
    overrideMode !== undefined ? overrideMode : cfg.supportsReasoning ? cfg.reasoningMode : 'off';

  const fmt =
    cfg.reasoningParamFormat && cfg.reasoningParamFormat !== 'auto'
      ? cfg.reasoningParamFormat
      : /openrouter\.ai/i.test(targetUrl)
        ? 'openrouter'
        : /(?:modal\.direct|localhost|127\.0\.0\.1)/i.test(targetUrl)
          ? 'vllm'
          : 'openai';

  if (effectiveMode === 'off') {
    if (!includeOffOptOut) return {};
    if (fmt === 'openrouter') return { reasoning: { enabled: false } };
    if (fmt === 'vllm') return { chat_template_kwargs: { enable_thinking: false } };
    return { reasoning_effort: 'none' };
  }

  if (fmt === 'openrouter') {
    if (effectiveMode === 'low') return { reasoning: { effort: 'low' } };
    if (effectiveMode === 'medium') return { reasoning: { effort: 'medium' } };
    return { reasoning: { effort: 'high' } };
  }

  if (fmt === 'vllm') {
    return { chat_template_kwargs: { enable_thinking: true } };
  }

  // 'openai' (OpenAI / Groq / Together / NIM / Fireworks)
  if (effectiveMode === 'low') return { reasoning_effort: 'low' };
  if (effectiveMode === 'medium') return { reasoning_effort: 'medium' };
  return { reasoning_effort: 'high' };
}

function computeStickySessionKey(modelName: string, systemText: string): string {
  const input = `${modelName}\n${systemText}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `ba-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function normalizeUsageMetadata(usageRaw: any) {
  if (!usageRaw) return null;
  const cachedTokens = Number(
    usageRaw.prompt_tokens_details?.cached_tokens ??
      usageRaw.prompt_cache_hit_tokens ??
      0
  );
  const cacheWriteTokens = Number(
    usageRaw.prompt_tokens_details?.cache_write_tokens ??
      usageRaw.prompt_cache_creation_tokens ??
      0
  );
  return {
    promptTokenCount: usageRaw.prompt_tokens,
    candidatesTokenCount: usageRaw.completion_tokens,
    totalTokenCount: usageRaw.total_tokens,
    cachedContentTokenCount: Number.isFinite(cachedTokens) && cachedTokens > 0 ? cachedTokens : 0,
    ...(Number.isFinite(cacheWriteTokens) && cacheWriteTokens > 0
      ? { cacheWriteTokenCount: cacheWriteTokens }
      : {}),
    ...(usageRaw.prompt_tokens_details ? { promptTokensDetails: usageRaw.prompt_tokens_details } : {}),
    completionTokensDetails: usageRaw.completion_tokens_details,
  };
}

export class OpenAiCompatibleAdapter implements LlmProviderAdapter {
  public readonly id: LlmProviderType = 'custom';
  private getSettings: () => CustomLlmSettings;
  private resolveApiKey?: (baseUrl: string) => string;

  constructor(getSettings: () => CustomLlmSettings, resolveApiKey?: (baseUrl: string) => string) {
    this.getSettings = getSettings;
    this.resolveApiKey = resolveApiKey;
  }

  private buildJsonSchemaInstruction(
    schema: any,
    nativeReasoningActive: boolean,
    customThoughtActive: boolean
  ): string {
    if (!schema) return '';
    if (!schema?.properties?.action) {
      if (schema?.properties?.decision && schema?.properties?.todo) {
        return [
          '',
          '### REQUIRED STRICT DIRECTOR JSON FORMAT:',
          'Respond with ONLY a single valid JSON object (no markdown fences, no prose outside JSON).',
          'REQUIRED top-level keys:',
          '- "thought" (string): Brief 1-3 sentence reasoning.',
          '- "decision" (string — ALWAYS REQUIRED): MUST be one of "reply" | "run_browser" | "ask_user" | "finish".',
          '- "todo" (array): [{ "id": string, "title": string, "status": "pending"|"in_progress"|"done"|"blocked", "evidence"?: string }].',
          '- "mission" (REQUIRED object when decision="run_browser"): { "goal": string, "max_steps": number (1-20), "mode": "continue"|"fresh_mission", "hints"?: string }.',
          '- "message" (REQUIRED non-empty string when decision is "reply" | "ask_user" | "finish"): Final grounded user message.',
          'Example run_browser: {"thought":"Search catalog shows an unvisited candidate matching constraints.","decision":"run_browser","todo":[{"id":"1","title":"Inspect Candidate 1","status":"in_progress"}],"mission":{"goal":"Open the selected candidate URL, verify all requested details on its page, save them to agent_memory, and call finish.","max_steps":6,"mode":"continue","hints":"Call open_tab with the exact URL then read_page({ part: 1 }) -> part 2 if needed."}}',
        ].join('\n');
      }
      return [
        '',
        '### REQUIRED STRICT JSON OUTPUT FORMAT:',
        'Respond with ONLY a single valid JSON object (no markdown fences, no commentary outside JSON) strictly matching this JSON Schema:',
        JSON.stringify(schema),
      ].join('\n');
    }
    const includeThought =
      customThoughtActive && !nativeReasoningActive && Boolean(schema?.properties?.thought);
    const includePlannerFields = Boolean(
      schema?.properties?.action?.properties?.why_failed ||
        schema?.properties?.task?.properties?.completed_sub_task_ids
    );
    const requireAgentText =
      Array.isArray(schema?.required) && schema.required.includes('agent_text');
    return [
      '',
      '### REQUIRED STRICT JSON OUTPUT FORMAT:',
      'Respond with ONLY a single valid JSON object (no markdown fences, no commentary outside JSON).',
      'REQUIRED fields:',
      ...(includeThought
        ? [
            '- thought (string): STRICTLY 1-2 short sentences (under 35 words / <= 250 chars max). State ONLY the immediate gap + next move; NEVER enumerate elements or ramble. Example: "Menu opened; clicking [el-12] Blank page."',
          ]
        : []),
      `- action (object): { "type": string, "summary": string (REQUIRED concise action summary), plus action-specific fields: "target" ("el-X" for primary click/double_click/type/select_option/hover/right_click/drag_and_drop; OMIT target on type to type directly into currently focused cell/editor), "text" (visible label for secondary click_visual NEVER "el-X"), "part" (1-indexed integer for read_page, e.g. 1 then 2 then 3 — reads full clean page text in sequential chunks without click IDs), "x"/"y" (for double_click coords, secondary click_at, click_visual disambiguation, pane scroll, OR drag_and_drop end coords), "from_x"/"from_y" (drag_and_drop start coords on <canvas>/sliders), "path" (array of {x,y} waypoints for drawing continuous strokes/shapes on <canvas>), "value" (text for type — supports "\\t" for Tab/next column and "\\n" for Enter/next row — or option for select_option), "submit", "clear" (for type, default true when target given, false when target omitted), "url", "direction", "amount", "key" (supports combos like "Control+a", "Shift+Enter"), "source" ("el-X" for drag_and_drop start), "tab_id" (exact tab_id like "tab-2" without brackets for switch_tab/close_tab)${includePlannerFields ? ', "why_failed" (REQUIRED when action.type="request_replan": explain why the current sub-task plan failed so the Planner can revise it)' : ''} }`,
      '- agent_memory (object — REQUIRED on EVERY turn; pass {} on routine clicks/navigation/UI steps): { "add_info"?: string[], "update_info"?: [{"id": number, "text": string}], "del_info"?: number[], "failed_routes"?: [{"route": string, "reason": string}] }. Your 50-slot / 12,000-char durable fact sheet once old turns drop off history: save ONLY concrete verified facts/specs/prices/URLs/disqualifications (1 entry per item; extend via update_info), NEVER temporary UI states ("menu open"), step plans, or duplicates. Example: {} or {"add_info":["Candidate A | $49 | confirmed option X & Y"]}.',
      `- should_call_myself (boolean): Autonomous loop flag. Set TRUE on every mid-task browser action (click, type, navigate, scroll, open_tab, switch_tab, request_screenshot${includePlannerFields ? ', request_replan' : ''}, etc.) whenever more steps remain. Set FALSE ONLY when finished (action.type="finish", task_status="stop") OR pausing to wait for user reply, choice, confirmation, or login (action.type="wait", task_status="pause").`,
      '- task_status ("processing"|"pause"|"stop"): "processing" whenever should_call_myself=true; "pause" when waiting for human input/reply/login; "stop" when finished',
      ...(requireAgentText
        ? [
            '- agent_text (string — REQUIRED, MUST BE NON-EMPTY): Write the complete, grounded final answer to the user request here (never omit or return a generic "Task complete" message).',
          ]
        : []),
      'OPTIONAL fields to OMIT on routine mid-task steps (harness fills empty/preserved defaults automatically):',
      ...(!requireAgentText
        ? [
            '- agent_text (string): OMIT during normal mid-task steps; **REQUIRED** (must be non-empty) on action.type="finish" (write the complete final answer here!) or task_status="pause" (message/question to user).',
          ]
        : []),
      '- visual_summary (string, optional): OMIT on normal steps (harness fills "").',
      includePlannerFields
        ? '- task (object, optional): OMIT on normal steps (harness preserves [ACTIVE TASK STATE]); include ONLY to update { "completed_sub_task_ids"?: string[], "active_sub_task_id"?: string, "title"?: string, "summary"?: string, "approach"?: string, "status"?: string }.'
        : '- task (object, optional): OMIT on normal steps (harness preserves [ACTIVE TASK STATE]); include ONLY to update { "title"?: string, "summary"?: string, "approach"?: string, "status"?: string }.',
      'Close "action" with "}" BEFORE top-level "agent_memory", "agent_text", "should_call_myself", and "task_status". Mid-task example: {"action":{"type":"read_page","part":1,"summary":"Read part 1 of page content for details and policies"},"agent_memory":{"add_info":["Candidate A | $49 | confirmed option X & Y"]},"should_call_myself":true,"task_status":"processing"} | Finish example: {"action":{"type":"finish","summary":"..."},"agent_memory":{},"agent_text":"Complete grounded answer here.","should_call_myself":false,"task_status":"stop"}',
    ].join('\n');
  }

  public async generate(request: LlmInferenceRequest): Promise<LlmInferenceResult> {
    const cfg = this.getSettings();
    const candidateUrls = buildEndpointUrls(cfg.baseUrl);
    const modelName = String(cfg.model || '').trim();
    if (!modelName) {
      throw new LlmDiagnosticError('Custom model name is empty.', {
        origin: 'code',
        category: 'AUTH_OR_CONFIG_ERROR',
        retryable: false,
        diagnostics: {
          provider: 'custom',
          model: 'unknown',
          attempt: 1,
          maxRetries: 0,
          detail: 'Missing custom model ID in configuration',
        },
      });
    }

    const startMs = Date.now();
    const maxRetries = Math.max(0, Math.min(3, request.maxRetries ?? DEFAULT_MAX_RETRIES));
    const requireActionObject = Boolean(request.responseSchema?.properties?.action);
    const effectiveReasoningMode: ReasoningMode =
      request.reasoningMode !== undefined
        ? request.reasoningMode
        : request.nativeReasoning === false
          ? 'off'
          : cfg.supportsReasoning
            ? cfg.reasoningMode
            : 'off';
    const nativeReasoningActive = Boolean(
      request.nativeReasoning ?? effectiveReasoningMode !== 'off'
    );
    const customThoughtActive = Boolean(
      !nativeReasoningActive &&
        (request.customThought ?? Boolean(request.responseSchema?.properties?.thought))
    );
    const wantStreaming = request.stream !== false;

    const apiKey = this.resolveApiKey
      ? this.resolveApiKey(cfg.baseUrl)
      : String(process.env.CUSTOM_LLM_API_KEY || '').trim();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const systemText = `${request.systemInstruction}${this.buildJsonSchemaInstruction(
      request.responseSchema,
      nativeReasoningActive,
      customThoughtActive
    )}`;
    const stickySessionId = computeStickySessionKey(modelName, systemText);
    const baseUserAndAssistantMessages = request.messages.map((m) => ({ ...m }));
    const retryMessages: LlmTurnMessage[] = [];

    const toOpenAiMessages = (turns: LlmTurnMessage[], useSystemCacheBlock: boolean) => {
      const openaiMessages: any[] = [
        useSystemCacheBlock
          ? {
              role: 'system',
              content: [
                {
                  type: 'text',
                  text: systemText,
                  cache_control: { type: 'ephemeral' },
                },
              ],
            }
          : { role: 'system', content: systemText },
      ];
      for (const m of turns) {
        if (m.role === 'assistant') {
          openaiMessages.push({ role: 'assistant', content: m.text });
        } else if (m.inlineImage?.data && m.inlineImage?.mimeType && cfg.supportsVision) {
          openaiMessages.push({
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: {
                  url: `data:${m.inlineImage.mimeType};base64,${m.inlineImage.data}`,
                },
              },
              { type: 'text', text: m.text },
            ],
          });
        } else {
          openaiMessages.push({ role: 'user', content: m.text });
        }
      }
      return openaiMessages;
    };

    const callRemote = async (
      targetUrl: string,
      includeResponseFormat: boolean,
      maxTokens: number,
      openaiMessages: any[],
      attempt: number,
      includeOffOptOut: boolean = true,
      useOpenRouterCacheExtras: boolean = false
    ): Promise<{
      rawText: string;
      reasoningText: string;
      finishReason: string | null;
      toolCallsCount: number;
      refusal: string | null;
      usage: any;
      responseModel: string;
    }> => {
      const reasoningParams = resolveReasoningParams(
        cfg,
        targetUrl,
        includeOffOptOut,
        effectiveReasoningMode
      );
      const reqHeaders: Record<string, string> = useOpenRouterCacheExtras
        ? { ...headers, 'x-session-id': stickySessionId }
        : headers;
      const basePayload: Record<string, any> = {
        model: modelName,
        messages: openaiMessages,
        temperature: Number.isFinite(cfg.temperature) ? cfg.temperature : 0.2,
        max_tokens: maxTokens,
        ...(wantStreaming
          ? {
              stream: true,
              ...(useOpenRouterCacheExtras ? { stream_options: { include_usage: true } } : {}),
            }
          : {}),
        ...(useOpenRouterCacheExtras ? { session_id: stickySessionId } : {}),
        ...reasoningParams,
      };
      const payload = includeResponseFormat
        ? { ...basePayload, response_format: { type: 'json_object' } }
        : basePayload;

      if (request.signal?.aborted) {
        const abortErr = new Error('LLM request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const callStartedAt = Date.now();
      const timeoutMs = Math.max(3000, Number(cfg.timeoutMs) || 25000);
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = request.signal
        ? typeof (AbortSignal as any).any === 'function'
          ? (AbortSignal as any).any([timeoutSignal, request.signal])
          : request.signal
        : timeoutSignal;

      const bodyJson = JSON.stringify(payload);
      const promptChars = bodyJson.length;
      let phase: 'waiting_headers' | 'streaming' | 'reading_body' = 'waiting_headers';
      let httpStatus: number | undefined;
      let firstByteAt: number | null = null;
      let firstDeltaAt: number | null = null;
      let chunksReceived = 0;
      let rawText = '';
      let reasoningText = '';

      const createTimeoutOrNetworkError = (err: any): Error => {
        if (request.signal?.aborted) {
          const abortErr = new Error('LLM request aborted');
          abortErr.name = 'AbortError';
          return abortErr;
        }
        const errMsg = String(err?.message || err || '');
        const isTimeout =
          timeoutSignal.aborted ||
          err?.name === 'TimeoutError' ||
          err?.name === 'AbortError' ||
          /timed?\s*out|timeout/i.test(errMsg);
        const elapsedMs = Date.now() - callStartedAt;
        const ttfbMs = firstByteAt !== null ? firstByteAt - callStartedAt : null;
        const ttftMs = firstDeltaAt !== null ? firstDeltaAt - callStartedAt : null;
        const hadThinkTag = /<think>/i.test(rawText);

        if (isTimeout) {
          console.warn(
            `[LLM Timeout Progress][custom:${modelName}] attempt=${attempt}/${maxRetries + 1} phase=${phase} elapsed=${elapsedMs}ms timeoutMs=${timeoutMs}ms httpStatus=${httpStatus ?? 'none'} ttfb=${ttfbMs !== null ? `${ttfbMs}ms` : 'none'} ttft=${ttftMs !== null ? `${ttftMs}ms` : 'none'} chunks=${chunksReceived} contentChars=${rawText.length} reasoningChars=${reasoningText.length} hadThinkTag=${hadThinkTag} promptChars=${promptChars}`
          );
          return new LlmDiagnosticError(
            `Custom LLM timed out after ${elapsedMs}ms during ${phase} (${targetUrl})`,
            {
              origin: 'inference',
              category: 'INFERENCE_UPSTREAM_HTTP_ERROR',
              retryable: true,
              diagnostics: {
                provider: 'custom',
                model: modelName,
                attempt,
                maxRetries,
                httpStatus,
                endpointUrl: targetUrl,
                configuredMaxTokens: maxTokens,
                usedResponseFormat: includeResponseFormat,
                contentLength: rawText.length,
                reasoningLength: reasoningText.length,
                hadThinkTag,
                phase,
                elapsedMs,
                timeoutMs,
                ttfbMs,
                ttftMs,
                chunksReceived,
                promptChars,
                rawSnippet: (rawText || reasoningText).slice(0, 260) || undefined,
                detail: `Timeout after ${elapsedMs}ms (${phase}, chunks=${chunksReceived}, contentChars=${rawText.length}, reasoningChars=${reasoningText.length})`,
              },
            }
          );
        }

        return new LlmDiagnosticError(
          `Custom LLM network error (${targetUrl}): ${errMsg}`,
          {
            origin: 'inference',
            category: 'INFERENCE_UPSTREAM_HTTP_ERROR',
            retryable: false,
            diagnostics: {
              provider: 'custom',
              model: modelName,
              attempt,
              maxRetries,
              httpStatus,
              endpointUrl: targetUrl,
              configuredMaxTokens: maxTokens,
              usedResponseFormat: includeResponseFormat,
              phase,
              elapsedMs,
              timeoutMs,
              ttfbMs,
              ttftMs,
              chunksReceived,
              promptChars,
              detail: errMsg,
            },
          }
        );
      };

      let res: Response;
      try {
        res = await fetch(targetUrl, {
          method: 'POST',
          headers: reqHeaders,
          body: bodyJson,
          signal: combinedSignal,
        });
        firstByteAt = Date.now();
        httpStatus = res.status;
      } catch (networkErr: any) {
        throw createTimeoutOrNetworkError(networkErr);
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const isConfigOrAuth = res.status === 401 || res.status === 403 || res.status === 404 || res.status === 400;
        const isTransientUpstream =
          res.status === 429 ||
          res.status === 500 ||
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504 ||
          res.status === 520 ||
          res.status === 522 ||
          res.status === 524;
        const retryAfterRaw = res.headers.get('retry-after');
        let retryAfterMs: number | undefined;
        if (res.status === 429 && retryAfterRaw) {
          const asNum = Number(retryAfterRaw);
          if (Number.isFinite(asNum) && asNum > 0) {
            retryAfterMs = Math.min(15_000, Math.round(asNum * 1000));
          } else {
            const parsedDate = Date.parse(retryAfterRaw);
            if (Number.isFinite(parsedDate)) {
              const delta = parsedDate - Date.now();
              if (delta > 0) retryAfterMs = Math.min(15_000, delta);
            }
          }
        }
        throw new LlmDiagnosticError(
          `Custom LLM HTTP ${res.status} (${targetUrl}): ${bodyText.slice(0, 320)}`,
          {
            origin: isConfigOrAuth ? 'code' : 'inference',
            category: isConfigOrAuth ? 'AUTH_OR_CONFIG_ERROR' : 'INFERENCE_UPSTREAM_HTTP_ERROR',
            retryable: isTransientUpstream,
            diagnostics: {
              provider: 'custom',
              model: modelName,
              attempt,
              maxRetries,
              httpStatus: res.status,
              endpointUrl: targetUrl,
              configuredMaxTokens: maxTokens,
              usedResponseFormat: includeResponseFormat,
              rawSnippet: bodyText.slice(0, 260),
              detail: `Upstream HTTP ${res.status}`,
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            },
          }
        );
      }

      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      if (wantStreaming && res.body && contentType.includes('text/event-stream')) {
        phase = 'streaming';
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finishReason: string | null = null;
        let refusal: string | null = null;
        let toolCallsCount = 0;
        let usageRaw: any = null;
        let responseModel = modelName;

        const streamParser = new ThinkAndJsonStreamParser({
          onDelta: request.onStreamDelta,
          emitJsonThought: customThoughtActive,
        });

        const processLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) return;
          const payloadStr = trimmed.slice(5).trim();
          if (!payloadStr || payloadStr === '[DONE]') return;
          try {
            const chunk = JSON.parse(payloadStr);
            if (chunk?.model) responseModel = String(chunk.model);
            if (chunk?.usage) usageRaw = chunk.usage;
            const choice = chunk?.choices?.[0];
            if (!choice) return;
            if (choice.finish_reason) finishReason = String(choice.finish_reason);
            const delta = choice.delta || {};
            if (delta.refusal) refusal = String(delta.refusal);
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
              toolCallsCount = Math.max(toolCallsCount, delta.tool_calls.length);
            }
            const rChunk = delta.reasoning_content ?? delta.reasoning;
            if (typeof rChunk === 'string' && rChunk) {
              if (firstDeltaAt === null) firstDeltaAt = Date.now();
              reasoningText += rChunk;
              streamParser.markNativeThinkingSeen();
              request.onStreamDelta?.({ kind: 'thinking', text: rChunk });
            }
            const cVal = delta.content;
            const cText = Array.isArray(cVal)
              ? cVal.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('')
              : typeof cVal === 'string'
                ? cVal
                : '';
            if (cText) {
              if (firstDeltaAt === null) firstDeltaAt = Date.now();
              rawText += cText;
              const tagThink = streamParser.push(cText);
              if (tagThink) reasoningText += tagThink;
            }
          } catch {
            // Ignore malformed SSE keepalive/partial chunk
          }
        };

        const readNextWithAbort = (): Promise<ReadableStreamReadResult<Uint8Array>> =>
          new Promise((resolve, reject) => {
            if (combinedSignal.aborted) {
              reject(combinedSignal.reason || new DOMException('Aborted', timeoutSignal.aborted ? 'TimeoutError' : 'AbortError'));
              return;
            }
            const onAbort = () => {
              reject(combinedSignal.reason || new DOMException('Aborted', timeoutSignal.aborted ? 'TimeoutError' : 'AbortError'));
            };
            combinedSignal.addEventListener('abort', onAbort, { once: true });
            reader.read().then(
              (resChunk) => {
                combinedSignal.removeEventListener('abort', onAbort);
                resolve(resChunk);
              },
              (err) => {
                combinedSignal.removeEventListener('abort', onAbort);
                reject(err);
              }
            );
          });

        try {
          while (true) {
            if (request.signal?.aborted) {
              await reader.cancel().catch(() => {});
              const abortErr = new Error('LLM stream aborted');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            if (timeoutSignal.aborted) {
              await reader.cancel().catch(() => {});
              throw timeoutSignal.reason || new DOMException('The operation was aborted due to timeout', 'TimeoutError');
            }
            const { value, done } = await readNextWithAbort();
            if (done) break;
            chunksReceived++;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const ln of lines) {
              processLine(ln);
            }
          }
        } catch (streamErr: any) {
          await reader.cancel().catch(() => {});
          if (streamErr instanceof LlmDiagnosticError) throw streamErr;
          throw createTimeoutOrNetworkError(streamErr);
        }
        if (buffer.trim()) {
          processLine(buffer);
        }
        const remThink = streamParser.flush();
        if (remThink) reasoningText += remThink;

        return {
          rawText,
          reasoningText,
          finishReason,
          toolCallsCount,
          refusal,
          usage: normalizeUsageMetadata(usageRaw),
          responseModel,
        };
      }

      // Non-streaming JSON envelope (or server ignored stream=true)
      phase = 'reading_body';
      let bodyText = '';
      try {
        bodyText = await new Promise<string>((resolve, reject) => {
          if (combinedSignal.aborted) {
            reject(combinedSignal.reason || new DOMException('Aborted', timeoutSignal.aborted ? 'TimeoutError' : 'AbortError'));
            return;
          }
          const onAbort = () => {
            reject(combinedSignal.reason || new DOMException('Aborted', timeoutSignal.aborted ? 'TimeoutError' : 'AbortError'));
          };
          combinedSignal.addEventListener('abort', onAbort, { once: true });
          res.text().then(
            (txt) => {
              combinedSignal.removeEventListener('abort', onAbort);
              resolve(txt);
            },
            (err) => {
              combinedSignal.removeEventListener('abort', onAbort);
              reject(err);
            }
          );
        });
        rawText = bodyText;
      } catch (bodyErr: any) {
        throw createTimeoutOrNetworkError(bodyErr);
      }
      let data: any;
      try {
        data = JSON.parse(bodyText);
      } catch (jsonErr: any) {
        throw new LlmDiagnosticError(
          `Custom endpoint HTTP 200 returned non-JSON envelope (${targetUrl}): ${bodyText.slice(0, 180)}`,
          {
            origin: 'code',
            category: 'CODE_OR_REQUEST_ERROR',
            retryable: false,
            diagnostics: {
              provider: 'custom',
              model: modelName,
              attempt,
              maxRetries,
              httpStatus: res.status,
              endpointUrl: targetUrl,
              configuredMaxTokens: maxTokens,
              rawSnippet: bodyText.slice(0, 260),
              detail: `Expected OpenAI JSON envelope, got: ${jsonErr?.message || 'invalid JSON'}`,
            },
          }
        );
      }

      const choice = data?.choices?.[0];
      const msg = choice?.message || {};
      const finishReason = choice?.finish_reason ? String(choice.finish_reason) : null;
      const rawContent = msg?.content;
      rawText = Array.isArray(rawContent)
        ? rawContent.map((part: any) => (typeof part === 'string' ? part : part?.text || '')).join('\n')
        : rawContent === null || rawContent === undefined
          ? ''
          : String(rawContent);
      reasoningText = String(msg?.reasoning_content ?? msg?.reasoning ?? '');
      if (reasoningText && request.onStreamDelta) {
        request.onStreamDelta({ kind: 'thinking', text: reasoningText });
      }
      if (rawText && request.onStreamDelta) {
        const p = new ThinkAndJsonStreamParser({
          onDelta: request.onStreamDelta,
          emitJsonThought: customThoughtActive,
        });
        if (reasoningText) p.markNativeThinkingSeen();
        p.push(rawText);
        p.flush();
      }
      const toolCallsCount = Array.isArray(msg?.tool_calls) ? msg.tool_calls.length : 0;
      const refusal = msg?.refusal ? String(msg.refusal) : null;
      const usage = normalizeUsageMetadata(data?.usage);

      return {
        rawText,
        reasoningText,
        finishReason,
        toolCallsCount,
        refusal,
        usage,
        responseModel: data?.model || modelName,
      };
    };

    let attemptMaxTokens = Number.isFinite(cfg.maxTokens) ? cfg.maxTokens : 2400;
    let useResponseFormat = true;
    let useOffOptOutParam = true;
    let useCacheExtras = true;
    let resolvedEndpointUrl: string | undefined;
    const retryEvents: LlmRetryEvent[] = [];
    let lastError: LlmDiagnosticError | null = null;

    for (let retryIndex = 0; retryIndex <= maxRetries; retryIndex++) {
      const attempt = retryIndex + 1;
      const turnsForAttempt = [...baseUserAndAssistantMessages, ...retryMessages];
      const urlsToTry = resolvedEndpointUrl ? [resolvedEndpointUrl] : candidateUrls;

      let remoteRes: Awaited<ReturnType<typeof callRemote>> | null = null;
      let httpErr: any = null;
      let actualUsedResponseFormat = useResponseFormat;

      for (let u = 0; u < urlsToTry.length; u++) {
        const targetUrl = urlsToTry[u];
        const isOpenRouterTarget = /openrouter\.ai/i.test(targetUrl);
        try {
          const runWithCompatFallbacks = async (
            fmtFlag: boolean,
            optOutFlag: boolean,
            cacheFlag: boolean
          ) => {
            try {
              actualUsedResponseFormat = fmtFlag;
              const useOrCache = isOpenRouterTarget && cacheFlag;
              const openaiMessages = toOpenAiMessages(turnsForAttempt, useOrCache);
              return await callRemote(
                targetUrl,
                fmtFlag,
                attemptMaxTokens,
                openaiMessages,
                attempt,
                optOutFlag,
                useOrCache
              );
            } catch (err: any) {
              const status = err?.diagnostics?.httpStatus;
              const snippet = String(err?.diagnostics?.rawSnippet || err?.message || '').toLowerCase();
              // Retry immediately without response_format if the remote inference server rejects json_object
              if (fmtFlag && status === 400 && snippet.includes('response_format')) {
                useResponseFormat = false;
                return runWithCompatFallbacks(false, optOutFlag, cacheFlag);
              }
              // When native reasoning is OFF, strip the opt-out field once if a strict endpoint rejects it as an unknown param
              if (
                optOutFlag &&
                !nativeReasoningActive &&
                status === 400 &&
                /(?:reasoning_effort|reasoning|enable_thinking|chat_template_kwargs)/.test(snippet)
              ) {
                useOffOptOutParam = false;
                return runWithCompatFallbacks(fmtFlag, false, cacheFlag);
              }
              // Drop optional OpenRouter caching extensions once if an upstream rejects them with 400
              if (
                isOpenRouterTarget &&
                cacheFlag &&
                status === 400 &&
                /(?:cache_control|session_id|stream_options|content.*string|system.*content)/.test(snippet)
              ) {
                useCacheExtras = false;
                return runWithCompatFallbacks(fmtFlag, optOutFlag, false);
              }
              throw err;
            }
          };

          remoteRes = await runWithCompatFallbacks(
            useResponseFormat,
            useOffOptOutParam,
            useCacheExtras
          );
          resolvedEndpointUrl = targetUrl;
          httpErr = null;
          break;
        } catch (err: any) {
          httpErr = err;
          if (err?.diagnostics?.httpStatus === 404 && u < urlsToTry.length - 1) {
            continue;
          }
          break;
        }
      }

      if (httpErr || !remoteRes) {
        if (request.signal?.aborted || (httpErr?.name === 'AbortError' && !(httpErr instanceof LlmDiagnosticError))) {
          const abortErr = new Error('LLM request aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        const diagErr: LlmDiagnosticError =
          httpErr instanceof LlmDiagnosticError
            ? httpErr
            : new LlmDiagnosticError(httpErr?.message || 'Custom LLM HTTP call failed', {
                origin: 'code',
                category: 'CODE_OR_REQUEST_ERROR',
                retryable: false,
                diagnostics: {
                  provider: 'custom',
                  model: modelName,
                  attempt,
                  maxRetries,
                  detail: String(httpErr?.message || httpErr),
                },
              });
        lastError = diagErr;

        if (diagErr.retryable && retryIndex < maxRetries) {
          console.warn(
            `[LLM Retry ${retryIndex + 1}/${maxRetries}][custom:${modelName}] origin=${diagErr.origin} category=${diagErr.category} message="${diagErr.message}" diagnostics=${formatDiagnosticsForLog(diagErr.diagnostics)}`
          );
          const evt: LlmRetryEvent = {
            retryNumber: retryIndex + 1,
            maxRetries,
            category: diagErr.category,
            reason: diagErr.diagnostics.detail || diagErr.message,
          };
          retryEvents.push(evt);
          request.onRetry?.(evt);
          await new Promise<void>((resolve) => {
            const delayMs =
              diagErr.diagnostics?.httpStatus === 429
                ? Math.min(
                    15_000,
                    Math.max(2500 * (retryIndex + 1), diagErr.diagnostics.retryAfterMs || 0)
                  )
                : Math.min(400, 150 * (retryIndex + 1));
            const t = setTimeout(resolve, delayMs);
            if (request.signal) {
              request.signal.addEventListener('abort', () => {
                clearTimeout(t);
                resolve();
              }, { once: true });
            }
          });
          if (request.signal?.aborted) {
            const abortErr = new Error('LLM request aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          continue;
        }

        console.error(
          `[LLM Fatal Error] origin=${diagErr.origin.toUpperCase()} category=${diagErr.category} provider=custom model=${modelName} message="${diagErr.message}" diagnostics=${formatDiagnosticsForLog(diagErr.diagnostics)}`
        );
        throw diagErr;
      }

      const { rawText, reasoningText, finishReason, toolCallsCount, refusal, usage, responseModel } = remoteRes;

      try {
        const parsed = parseModelJsonResponse(rawText, {
          requireActionObject,
          requireAgentTextOnFinish: requireActionObject && retryIndex < maxRetries,
          requireAgentMemory: false,
          provider: 'custom',
          model: responseModel,
          attempt,
          maxRetries,
          finishReason,
          reasoningLength: reasoningText.length,
          toolCallsCount,
          refusal,
          usage,
          configuredMaxTokens: attemptMaxTokens,
          usedResponseFormat: actualUsedResponseFormat,
        });

        const thinkMatch = rawText.match(/<think>([\s\S]*?)<\/think>/i);
        const finalReasoning = reasoningText.trim() || (thinkMatch ? thinkMatch[1].trim() : '');

        return {
          rawText,
          parsed,
          reasoningText: finalReasoning || undefined,
          provider: 'custom',
          model: responseModel,
          routeReason:
            retryIndex > 0 ? `custom_endpoint:retry_${retryIndex}` : 'custom_endpoint',
          latencyMs: Date.now() - startMs,
          attemptsUsed: attempt,
          retryEvents,
          usageMetadata: usage,
          candidates: null,
        };
      } catch (parseErr: any) {
        const diagErr: LlmDiagnosticError =
          parseErr instanceof LlmDiagnosticError
            ? parseErr
            : new LlmDiagnosticError(parseErr?.message || 'Failed to parse custom model output', {
                origin: 'code',
                category: 'CODE_OR_REQUEST_ERROR',
                retryable: false,
                diagnostics: {
                  provider: 'custom',
                  model: responseModel,
                  attempt,
                  maxRetries,
                  detail: String(parseErr?.message || parseErr),
                },
              });
        diagErr.diagnostics.endpointUrl = resolvedEndpointUrl;
        lastError = diagErr;

        if (diagErr.retryable && retryIndex < maxRetries) {
          console.warn(
            `[LLM Retry ${retryIndex + 1}/${maxRetries}][custom:${responseModel}] origin=${diagErr.origin} category=${diagErr.category} message="${diagErr.message}" diagnostics=${formatDiagnosticsForLog(diagErr.diagnostics)}`
          );
          const evt: LlmRetryEvent = {
            retryNumber: retryIndex + 1,
            maxRetries,
            category: diagErr.category,
            reason: diagErr.diagnostics.detail || diagErr.message,
          };
          retryEvents.push(evt);
          request.onRetry?.(evt);

          // Adaptive recovery on retry:
          // 1) If token limit truncated output or reasoning exhausted content, bump max_tokens
          if (
            diagErr.category === 'INFERENCE_TRUNCATED_LENGTH' ||
            reasoningText.length > 0
          ) {
            attemptMaxTokens = Math.min(32768, Math.max(attemptMaxTokens * 2, 4096));
          }
          // 2) Some reasoning/vLLM servers return empty content when json_object grammar collides with thinking tags
          if (retryIndex >= 1 && useResponseFormat) {
            useResponseFormat = false;
          }

          if (rawText.trim()) {
            retryMessages.push({
              role: 'assistant',
              text: rawText.slice(0, 600),
            });
          }
          retryMessages.push({
            role: 'user',
            text: buildRetryFeedbackMessage(retryIndex + 1, maxRetries, diagErr, {
              includeThought: customThoughtActive,
            }),
          });
          continue;
        }

        console.error(
          `[LLM Fatal Error] origin=${diagErr.origin.toUpperCase()} category=${diagErr.category} provider=custom model=${responseModel} message="${diagErr.message}" diagnostics=${formatDiagnosticsForLog(diagErr.diagnostics)}`
        );
        throw diagErr;
      }
    }

    throw lastError!;
  }
}
