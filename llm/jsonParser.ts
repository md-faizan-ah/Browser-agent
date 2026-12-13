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
        ? `your previous response hit finish_reason=${diag.finishReason || 'length'} before completing a valid JSON object (keep "thought" under 25 words with zero repetition so "action" completes cleanly)`
        : `your previous response hit finish_reason=${diag.finishReason || 'length'} before completing a valid JSON object (keep "visual_summary" and "agent_text" brief with zero repetition so "action" completes cleanly)`
    );
  } else if (err.category === 'INFERENCE_INVALID_JSON') {
    reasons.push(`your previous response failed JSON/schema validation (${diag.detail || err.message})`);
  } else {
    reasons.push(err.message);
  }

  return [
    `[RETRY ${retryIndex}/${maxRetries}] Your previous output failed because ${reasons.join('; ')}.`,
    'Respond NOW with ONLY a single complete, syntactically valid JSON object matching the required schema.',
    includeThought
      ? 'Keep "thought" to 1 short sentence under 25 words (<= 180 chars; NEVER repeat phrases or emit <think> tags outside JSON).'
      : 'Keep "visual_summary" to 1 short sentence under 25 words and mid-task "agent_text" under 20 words (NEVER emit <think> tags outside JSON).',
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
  }

  return parsed;
}
