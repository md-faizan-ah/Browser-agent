import fs from 'fs';
import { llmGateway } from '../../llmProvider.ts';
import type { BenchmarkTaskResult, BenchmarkVerdict } from './types.ts';

export interface JudgeTaskOutcome {
  verdict: BenchmarkVerdict;
  reason: string;
}

const JUDGE_SYSTEM_INSTRUCTION = `You are a strict, impartial WebVoyager benchmark evaluator.
Your job is to judge whether an autonomous browser agent actually accomplished the user's task based ONLY on the provided evidence (task prompt, final URL, final page snapshot/screenshot, step trace, and agent's final answer).

Output strictly ONE valid JSON object (no markdown fences, no extra text):
{
  "verdict": "pass" | "fail" | "blocked",
  "reason": "1 concise sentence explaining why"
}

Grading rules:
- "pass": The agent genuinely fulfilled the user's request with grounded evidence matching the final page/trace/answer (all required constraints satisfied — e.g. right route, right date, right passenger count, right paper/product/data).
- "blocked": The task could not proceed because of an external CAPTCHA, bot wall, anti-automation challenge, mandatory login/2FA gate, or site outage/403.
- "fail": Everything else — wrong answer, wrong city/date/item, hallucinated answer without visiting/reading the real page, stopped/paused/timed out before finishing, or stuck in a loop.

Be strict: never give "pass" just because the agent claimed it finished!`;

function parseJudgeJson(rawText: string): JudgeTaskOutcome {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  const tryParse = (candidate: string): JudgeTaskOutcome | null => {
    try {
      const obj = JSON.parse(candidate);
      const rawVerdict = String(obj?.verdict || '').trim().toLowerCase();
      const verdict: BenchmarkVerdict =
        rawVerdict === 'pass'
          ? 'pass'
          : rawVerdict === 'blocked'
            ? 'blocked'
            : rawVerdict === 'fail'
              ? 'fail'
              : 'fail';
      const reason = String(obj?.reason || 'Evaluated by LLM judge.').trim().slice(0, 320);
      return { verdict, reason };
    } catch {
      return null;
    }
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const match = cleaned.match(/\{[\s\S]*\}/);
  if (match) {
    const nested = tryParse(match[0]);
    if (nested) return nested;
  }

  const fallbackVerdict: BenchmarkVerdict = /\bblocked\b/i.test(cleaned)
    ? 'blocked'
    : /\bpass\b/i.test(cleaned) && !/\bfail\b/i.test(cleaned)
      ? 'pass'
      : 'fail';
  return {
    verdict: fallbackVerdict,
    reason: cleaned.slice(0, 260) || 'Judge returned unparseable output.',
  };
}

export async function judgeBenchmarkResult(
  result: BenchmarkTaskResult,
  screenshotPath?: string | null,
  signal?: AbortSignal
): Promise<JudgeTaskOutcome> {
  const visionAvailable = llmGateway.hasVisionCapability();
  let inlineImage: { mimeType: string; data: string } | undefined;

  if (visionAvailable && screenshotPath && fs.existsSync(screenshotPath)) {
    try {
      const buf = fs.readFileSync(screenshotPath);
      if (buf.length > 0 && buf.length < 6 * 1024 * 1024) {
        inlineImage = {
          mimeType: screenshotPath.endsWith('.png') ? 'image/png' : 'image/jpeg',
          data: buf.toString('base64'),
        };
      }
    } catch {
      inlineImage = undefined;
    }
  }

  const compactTrace = result.stepsTrace
    .slice(-15)
    .map(
      (s) =>
        `  #${s.step} ${s.actionType}: ${s.summary}${s.receiptTag ? ` -> [${s.receiptTag}] ${s.receiptSummary || ''}` : ''}`
    )
    .join('\n');

  const promptText = [
    `TASK PROMPT: ${result.prompt}`,
    `START URL: ${result.startUrl}`,
    `RUN STATUS: ${result.status} (${result.steps} steps, ${(result.durationMs / 1000).toFixed(1)}s)${result.stopReason ? ` | stopReason: ${result.stopReason}` : ''}`,
    `FINAL URL: ${result.finalUrl || '(unknown)'}`,
    `FINAL TITLE: ${result.finalTitle || '(unknown)'}`,
    `AGENT FINAL ANSWER:\n${result.finalAnswer || '(no final answer provided)'}`,
    '',
    `RECENT ACTION TRACE:\n${compactTrace || '(none)'}`,
    '',
    `FINAL PAGE VTR EXCERPT:\n${(result.finalVtrSnippet || '(not captured)').slice(0, 2200)}`,
    inlineImage ? '\n[A final viewport screenshot is attached.]' : '',
    '',
    'Return ONLY the strict JSON verdict object: { "verdict": "pass" | "fail" | "blocked", "reason": "..." }',
  ].join('\n');

  const response = await llmGateway.generate({
    systemInstruction: JUDGE_SYSTEM_INSTRUCTION,
    messages: [
      {
        role: 'user',
        text: promptText,
        ...(inlineImage ? { inlineImage } : {}),
      },
    ],
    hasScreenshot: Boolean(inlineImage),
    nativeReasoning: false,
    customThought: false,
    stream: false,
    maxRetries: 1,
    signal,
  });

  return parseJudgeJson(response.rawText);
}
