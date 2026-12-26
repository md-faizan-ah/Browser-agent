import {
  DEFAULT_MAX_RETRIES,
  LlmDiagnosticError,
  type LlmErrorDiagnostics,
  type LlmProviderType,
} from './types.ts';

export function buildRetryFeedbackMessage(
  retryIndex: number,
  maxRetries: number,
  err: LlmDiagnosticError,
  options?: { includeThought?: boolean }
): string {
  const includeThought = options?.includeThought !== false;
  const diag = err.diagnostics || ({} as LlmErrorDiagnostics);
  const reasons: string[] = [];
  if (err.category === 'INFERENCE_EMPTY_RESPONSE') {
    if (diag.unclosedThinkTag) {
      reasons.push('your <think> block was never closed so no JSON output was emitted');
    } else if (diag.hadThinkTag) {
      reasons.push('you only emitted <think> reasoning with no JSON object afterward');
    } else if ((diag.reasoningLength || 0) > 0 && (diag.contentLength || 0) === 0) {
      reasons.push('reasoning output consumed the response and content was empty');
    } else {
      reasons.push('your previous response was completely empty');
    }
  } else if (err.category === 'INFERENCE_TRUNCATED_LENGTH') {
    reasons.push(
      includeThought
        ? `your previous response hit finish_reason=${diag.finishReason || 'length'} before completing a valid JSON object (keep "thought" under 25 words and omit optional fields so "action" completes cleanly)`
        : `your previous response hit finish_reason=${diag.finishReason || 'length'} before completing a valid JSON object (omit optional "visual_summary", "task", and mid-task "agent_text" so "action" completes cleanly)`
    );
  } else if (err.category === 'INFERENCE_INVALID_JSON') {
    reasons.push(`your previous response failed JSON/schema validation (${diag.detail || err.message})`);
  } else {
    reasons.push(err.message);
  }

  const isMissingFinalAgentText =
    err.category === 'INFERENCE_INVALID_JSON' &&
    String(diag.detail || '').includes('MISSING_FINAL_AGENT_TEXT');
  if (isMissingFinalAgentText) {
    return [
      `[RETRY ${retryIndex}/${maxRetries}] You called action.type="finish" with empty or missing top-level "agent_text".`,
      'Do NOT omit "agent_text", do NOT nest it inside "action", and do NOT write a generic message like "Task complete".',
      'Close "action" with "}" FIRST, then put the complete, specific final answer inside top-level "agent_text" using ONLY facts observed on the page or in memory.',
      'If the requested facts are NOT visible on the page yet, pick a browser action like "scroll" or "click" instead of "finish".',
      'Exact shape: {"action":{"type":"finish","summary":"..."},"agent_memory":{},"agent_text":"<complete grounded answer>","should_call_myself":false,"task_status":"stop"}',
    ].join(' ');
  }

  const isMissingRequiredAgentMemory =
    err.category === 'INFERENCE_INVALID_JSON' &&
    String(diag.detail || '').includes('MISSING_REQUIRED_AGENT_MEMORY');
  if (isMissingRequiredAgentMemory) {
    return [
      `[RETRY ${retryIndex}/${maxRetries}] Your previous output omitted the REQUIRED top-level "agent_memory" object.`,
      'Close "action" with "}" FIRST, then ALWAYS include top-level "agent_memory" ({} if unchanged, or {"add_info":["..."]} / {"update_info":[{"id":1,"text":"..."}]} / {"del_info":[...]} / {"failed_routes":[...]}).',
      'Exact shape: {"action":{"type":"...","summary":"..."},"agent_memory":{},"should_call_myself":true,"task_status":"processing"}',
    ].join(' ');
  }

  return [
    `[RETRY ${retryIndex}/${maxRetries}] Your previous output failed because ${reasons.join('; ')}.`,
    'Respond NOW with ONLY a single complete, syntactically valid JSON object containing "action" (with "type" and "summary"), "agent_memory" ({} if unchanged), "should_call_myself", and "task_status".',
    includeThought
      ? 'Keep "thought" to 1 short sentence under 25 words (<= 180 chars; NEVER repeat phrases or emit <think> tags outside JSON). Omit optional fields on routine steps.'
      : 'Omit optional "visual_summary", "task", and mid-task "agent_text" on routine steps (NEVER emit <think> tags outside JSON).',
    'Ensure "action" is a valid object with a non-empty "type" string.',
  ].join(' ');
}

export function formatDiagnosticsForLog(diag: LlmErrorDiagnostics): string {
  return JSON.stringify(diag);
}

/**
 * Extracts and parses a JSON object from raw model output.
 * Handles reasoning tags (<think>...</think>), markdown code fences, and trailing text.
 */
export function parseModelJsonResponse(
  rawText: string,
  options?: {
    requireActionObject?: boolean;
    requireAgentTextOnFinish?: boolean;
    requireAgentMemory?: boolean;
    provider?: LlmProviderType;
    model?: string;
    attempt?: number;
    maxRetries?: number;
    finishReason?: string | null;
    blockReason?: string | null;
    reasoningLength?: number;
    thoughtOnlyPartsCount?: number;
    toolCallsCount?: number;
    refusal?: string | null;
    usage?: any;
    configuredMaxTokens?: number;
    usedResponseFormat?: boolean;
  }
): any {
  const raw = String(rawText || '');
  const hadThinkTag = /<think>/i.test(raw);
  const unclosedThinkTag = hadThinkTag && !/<\/think>/i.test(raw);

  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  const finishUpper = String(options?.finishReason || '').toUpperCase();
  const truncatedByLength = finishUpper === 'LENGTH' || finishUpper === 'MAX_TOKENS';

  const snippetSource = cleaned || raw;
  const formattedSnippet =
    snippetSource.length > 440
      ? `${snippetSource.slice(0, 220)} ... [TAIL]: ${snippetSource.slice(-220)}`
      : snippetSource.slice(0, 260);

  const makeDiag = (detail: string): LlmErrorDiagnostics => ({
    provider: options?.provider || 'custom',
    model: options?.model || 'unknown',
    attempt: options?.attempt || 1,
    maxRetries: options?.maxRetries ?? DEFAULT_MAX_RETRIES,
    finishReason: options?.finishReason ?? null,
    blockReason: options?.blockReason ?? null,
    contentLength: raw.length,
    reasoningLength: options?.reasoningLength ?? 0,
    thoughtOnlyPartsCount: options?.thoughtOnlyPartsCount ?? 0,
    toolCallsCount: options?.toolCallsCount ?? 0,
    refusal: options?.refusal ?? null,
    usage: options?.usage ?? null,
    configuredMaxTokens: options?.configuredMaxTokens,
    hadThinkTag,
    unclosedThinkTag,
    usedResponseFormat: options?.usedResponseFormat,
    rawSnippet: formattedSnippet,
    detail,
  });

  if (!cleaned) {
    if (options?.blockReason) {
      throw new LlmDiagnosticError(
        `Model prompt/response blocked by safety filter (${options.blockReason}).`,
        {
          origin: 'inference',
          category: 'INFERENCE_SAFETY_BLOCKED',
          retryable: false,
          diagnostics: makeDiag(`Blocked: ${options.blockReason}`),
        }
      );
    }

    if (
      finishUpper === 'SAFETY' ||
      finishUpper === 'PROHIBITED_CONTENT' ||
      finishUpper === 'RECITATION' ||
      finishUpper === 'BLOCKLIST'
    ) {
      throw new LlmDiagnosticError(
        `Model response blocked with finishReason=${options?.finishReason}.`,
        {
          origin: 'inference',
          category: 'INFERENCE_SAFETY_BLOCKED',
          retryable: false,
          diagnostics: makeDiag(`Finish reason blocked output: ${options?.finishReason}`),
        }
      );
    }

    if (truncatedByLength) {
      throw new LlmDiagnosticError(
        `Model returned an empty response after hitting token limit (finish_reason=${options?.finishReason}).`,
        {
          origin: 'inference',
          category: 'INFERENCE_TRUNCATED_LENGTH',
          retryable: true,
          diagnostics: makeDiag('Token limit exhausted before visible JSON output was produced'),
        }
      );
    }

    const detail = unclosedThinkTag
      ? 'Unclosed <think> tag consumed response with no JSON after it'
      : hadThinkTag
        ? 'Response contained only <think> block and no JSON output'
        : (options?.reasoningLength || 0) > 0
          ? 'Reasoning content present but final message content was empty'
          : (options?.toolCallsCount || 0) > 0
            ? 'Model emitted tool_calls instead of JSON message content'
            : (options?.thoughtOnlyPartsCount || 0) > 0
              ? 'Gemini candidate emitted thought parts only with no text part'
              : 'Model returned empty text/content';

    throw new LlmDiagnosticError(`Model returned an empty response (${detail}).`, {
      origin: 'inference',
      category: 'INFERENCE_EMPTY_RESPONSE',
      retryable: true,
      diagnostics: makeDiag(detail),
    });
  }

  let parsed: any;
  try {
    parsed = JSON.parse(cleaned);
  } catch (directErr: any) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const slice = cleaned.slice(firstBrace, lastBrace + 1);
      try {
        parsed = JSON.parse(slice);
      } catch (sliceErr: any) {
        throw new LlmDiagnosticError(
          truncatedByLength
            ? `Model JSON was truncated at token limit (${sliceErr?.message || 'parse failed'}).`
            : `Model output was not valid JSON (${sliceErr?.message || 'parse failed'}): ${cleaned.slice(0, 180)}`,
          {
            origin: 'inference',
            category: truncatedByLength ? 'INFERENCE_TRUNCATED_LENGTH' : 'INFERENCE_INVALID_JSON',
            retryable: true,
            diagnostics: makeDiag(sliceErr?.message || directErr?.message || 'JSON slice parse failed'),
          }
        );
      }
    } else {
      throw new LlmDiagnosticError(
        truncatedByLength
          ? `Model output was truncated at token limit before closing JSON.`
          : `Model output was not valid JSON: ${cleaned.slice(0, 180)}`,
        {
          origin: 'inference',
          category: truncatedByLength ? 'INFERENCE_TRUNCATED_LENGTH' : 'INFERENCE_INVALID_JSON',
          retryable: true,
          diagnostics: makeDiag(directErr?.message || 'Missing complete JSON object braces'),
        }
      );
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmDiagnosticError(
      `Model returned ${Array.isArray(parsed) ? 'JSON array' : typeof parsed} instead of a JSON object.`,
      {
        origin: 'inference',
        category: 'INFERENCE_INVALID_JSON',
        retryable: true,
        diagnostics: makeDiag('Top-level JSON value must be an object'),
      }
    );
  }

  if (parsed.action && typeof parsed.action === 'object' && !Array.isArray(parsed.action)) {
    // Some open-weight models forget the closing '}' after action.summary and nest top-level keys inside action.
    if (typeof parsed.action.agent_text === 'string') {
      if (typeof parsed.agent_text !== 'string' || !parsed.agent_text.trim()) {
        parsed.agent_text = parsed.action.agent_text;
      }
      delete parsed.action.agent_text;
    }
    if (typeof parsed.action.visual_summary === 'string') {
      if (typeof parsed.visual_summary !== 'string' || !parsed.visual_summary.trim()) {
        parsed.visual_summary = parsed.action.visual_summary;
      }
      delete parsed.action.visual_summary;
    }
    if (typeof parsed.action.task_status === 'string') {
      if (typeof parsed.task_status !== 'string' || !parsed.task_status.trim()) {
        parsed.task_status = parsed.action.task_status;
      }
      delete parsed.action.task_status;
    }
    if (typeof parsed.action.should_call_myself === 'boolean') {
      if (typeof parsed.should_call_myself !== 'boolean') {
        parsed.should_call_myself = parsed.action.should_call_myself;
      }
      delete parsed.action.should_call_myself;
    }
    if (
      parsed.action.agent_memory &&
      typeof parsed.action.agent_memory === 'object' &&
      !Array.isArray(parsed.action.agent_memory)
    ) {
      if (
        !parsed.agent_memory ||
        typeof parsed.agent_memory !== 'object' ||
        Array.isArray(parsed.agent_memory)
      ) {
        parsed.agent_memory = parsed.action.agent_memory;
      }
      delete parsed.action.agent_memory;
    }
  }
  if ('outcome' in parsed) {
    delete parsed.outcome;
  }
  if (parsed.action && typeof parsed.action === 'object' && 'outcome' in parsed.action) {
    delete parsed.action.outcome;
  }

  if (options?.requireActionObject) {
    if (!parsed.action || typeof parsed.action !== 'object' || !String(parsed.action.type || '').trim()) {
      throw new LlmDiagnosticError(
        'Model returned JSON object missing required "action.type" field.',
        {
          origin: 'inference',
          category: 'INFERENCE_INVALID_JSON',
          retryable: true,
          diagnostics: makeDiag('Missing parsed.action.type in schema-constrained agent decision'),
        }
      );
    }
    if (options.requireAgentTextOnFinish) {
      const actionTypeNorm = String(parsed.action.type || '').trim().toLowerCase();
      const agentTextTrimmed = typeof parsed.agent_text === 'string' ? parsed.agent_text.trim() : '';
      if (actionTypeNorm === 'finish' && !agentTextTrimmed) {
        throw new LlmDiagnosticError(
          'Model called action.type="finish" without non-empty "agent_text".',
          {
            origin: 'inference',
            category: 'INFERENCE_INVALID_JSON',
            retryable: true,
            diagnostics: makeDiag('MISSING_FINAL_AGENT_TEXT: action.type="finish" requires non-empty "agent_text"'),
          }
        );
      }
    }
    if (options.requireAgentMemory) {
      const hasValidAgentMemory =
        parsed.agent_memory &&
        typeof parsed.agent_memory === 'object' &&
        !Array.isArray(parsed.agent_memory);
      if (!hasValidAgentMemory) {
        throw new LlmDiagnosticError(
          'Model returned JSON object missing required top-level "agent_memory" object.',
          {
            origin: 'inference',
            category: 'INFERENCE_INVALID_JSON',
            retryable: true,
            diagnostics: makeDiag('MISSING_REQUIRED_AGENT_MEMORY: top-level "agent_memory" object is required ({} if unchanged)'),
          }
        );
      }
    }
  }

  return parsed;
}
