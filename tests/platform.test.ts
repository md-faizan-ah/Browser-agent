import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import {
  createCoreAuthMiddleware,
  getCoreAuthConfig,
  isAllowedOrigin,
  signCoreJwt,
  verifyCoreJwt,
} from '../coreAuth.ts';
import {
  LlmDiagnosticError,
  LlmGateway,
  ThinkAndJsonStreamParser,
  parseModelJsonResponse,
} from '../llmProvider.ts';
import {
  OpenAiCompatibleAdapter,
  buildEndpointUrls,
  resolveReasoningParams,
} from '../llm/openaiAdapter.ts';
import { selectPromptHistoryWindow } from '../server/agent/promptBuilder.ts';
import { createSystemRouter } from '../server/routes/systemRoutes.ts';

test('Core auth signs/verifies HS256 JWTs, locks production UI to viewport mode, and pushes runtime API keys without leaking secrets', async () => {
  const prevRequire = process.env.REQUIRE_CORE_AUTH;
  const prevSecret = process.env.CORE_SIGNING_SECRET;
  const prevOrigins = process.env.ALLOWED_FRAME_ORIGINS;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-auth-test-'));
  const cfgFile = path.join(tmpDir, 'llm-config.json');
  const seenUpstream: Array<{ auth: string; model: string }> = [];

  const mockUpstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString();
    });
    req.on('end', () => {
      let model = '';
      try {
        model = JSON.parse(body || '{}').model || '';
      } catch {}
      seenUpstream.push({ auth: String(req.headers.authorization || ''), model });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model,
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ok: true, status: 'ready' }) } }],
        })
      );
    });
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${(mockUpstream.address() as any).port}/v1`;
  const gateway = new LlmGateway(cfgFile);

  const app = express();
  app.use(express.json());
  app.use(createCoreAuthMiddleware());
  app.use(createSystemRouter(gateway));
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;

  try {
    // 1. Local mode (auth off): studio UI & inspector enabled
    delete process.env.REQUIRE_CORE_AUTH;
    delete process.env.CORE_SIGNING_SECRET;
    const localUi: any = await (await fetch(`${base}/api/ui/config`)).json();
    assert.equal(localUi.uiMode, 'studio');
    assert.equal(localUi.requireAuth, false);
    assert.equal(localUi.hideInspector, false);

    // 2. Fail-closed when REQUIRE_CORE_AUTH=true without secret + origin normalization
    process.env.REQUIRE_CORE_AUTH = 'true';
    process.env.CORE_SIGNING_SECRET = '';
    process.env.ALLOWED_FRAME_ORIGINS = 'https://app.example.com/, http://localhost:3000/ ';
    const cfg = getCoreAuthConfig();
    assert.equal(cfg.requireAuth, true);
    assert.equal(isAllowedOrigin('https://app.example.com', cfg.allowedOrigins), true);
    assert.equal(isAllowedOrigin('https://evil.example.com', cfg.allowedOrigins), false);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/ui/config`)).status, 503);

    // 3. Production JWT verification, ?token= cookie exchange, and role isolation (portal vs management)
    const secret = 'unit-test-core-signing-secret-0123456789';
    process.env.CORE_SIGNING_SECRET = secret;
    const portalToken = signCoreJwt({ sub: 'end-user-1', role: 'portal' }, secret, 60);
    const mgmtToken = signCoreJwt({ sub: 'mgmt-service', role: 'management' }, secret, 60);
    assert.equal(verifyCoreJwt(portalToken, secret)?.sub, 'end-user-1');
    assert.equal(verifyCoreJwt(`${portalToken}x`, secret), null);
    assert.equal(verifyCoreJwt(portalToken, 'wrong-secret'), null);

    assert.equal((await fetch(`${base}/api/ui/config`)).status, 401);
    const exchange = await fetch(`${base}/?token=${encodeURIComponent(portalToken)}`, { redirect: 'manual' });
    assert.equal(exchange.status, 302);
    const cookiePair = (exchange.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookiePair.startsWith('core_session='));

    const prodUi: any = await (await fetch(`${base}/api/ui/config`, { headers: { Cookie: cookiePair } })).json();
    assert.equal(prodUi.uiMode, 'viewport');
    assert.equal(prodUi.hideInspector, true);

    assert.equal((await fetch(`${base}/api/llm/status`, { headers: { Cookie: cookiePair } })).status, 403);
    assert.equal(
      (await fetch(`${base}/api/proxy/status`, { headers: { Authorization: `Bearer ${portalToken}` } })).status,
      403
    );
    assert.equal(
      (await fetch(`${base}/api/llm/status`, { headers: { Authorization: `Bearer ${mgmtToken}` } })).status,
      200
    );

    // 4. Management pushes runtime primary + vision API keys without persisting or echoing secrets
    const cfgRes = await fetch(`${base}/api/llm/configure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mgmtToken}` },
      body: JSON.stringify({
        custom: {
          baseUrl: upstreamBase,
          model: 'primary-model',
          supportsVision: false,
          visionFallbackEnabled: true,
          visionBaseUrl: upstreamBase,
          visionModel: 'vision-model',
        },
        apiKey: 'sk-runtime-primary-key',
        visionApiKey: 'sk-runtime-vision-key',
      }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    assert.ok(!cfgText.includes('sk-runtime-primary-key'));
    assert.ok(!cfgText.includes('sk-runtime-vision-key'));

    const diskRaw = fs.readFileSync(cfgFile, 'utf8');
    assert.ok(!diskRaw.toLowerCase().includes('apikey'));
    assert.ok(!diskRaw.includes('sk-runtime-'));

    const primaryTest: any = await (
      await fetch(`${base}/api/llm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mgmtToken}` },
        body: JSON.stringify({ target: 'primary' }),
      })
    ).json();
    const visionTest: any = await (
      await fetch(`${base}/api/llm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mgmtToken}` },
        body: JSON.stringify({ target: 'vision' }),
      })
    ).json();
    assert.equal(primaryTest.success, true);
    assert.equal(visionTest.success, true);
    assert.deepEqual(seenUpstream, [
      { auth: 'Bearer sk-runtime-primary-key', model: 'primary-model' },
      { auth: 'Bearer sk-runtime-vision-key', model: 'vision-model' },
    ]);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
    mockUpstream.closeAllConnections?.();
    mockUpstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevRequire === undefined) delete process.env.REQUIRE_CORE_AUTH;
    else process.env.REQUIRE_CORE_AUTH = prevRequire;
    if (prevSecret === undefined) delete process.env.CORE_SIGNING_SECRET;
    else process.env.CORE_SIGNING_SECRET = prevSecret;
    if (prevOrigins === undefined) delete process.env.ALLOWED_FRAME_ORIGINS;
    else process.env.ALLOWED_FRAME_ORIGINS = prevOrigins;
  }
});

test('LLM JSON parser, stream parser, URL/reasoning resolvers, and timeout retry behave reliably', async () => {
  const parsed = parseModelJsonResponse(
    '<think>checking</think>\n```json\n{"thought":"ok","action":{"type":"click","target":"el-1"}}\n```',
    { requireActionObject: true }
  );
  assert.equal(parsed.action.target, 'el-1');

  assert.throws(
    () => parseModelJsonResponse('<think>only reasoning</think>', { requireActionObject: true }),
    (err: unknown) => err instanceof LlmDiagnosticError && err.category === 'INFERENCE_EMPTY_RESPONSE'
  );
  assert.throws(
    () => parseModelJsonResponse('{"action":{"type":"click"', { finishReason: 'length' }),
    (err: unknown) => err instanceof LlmDiagnosticError && err.category === 'INFERENCE_TRUNCATED_LENGTH'
  );
  assert.throws(
    () => parseModelJsonResponse('{"thought":"missing action"}', { requireActionObject: true }),
    (err: unknown) => err instanceof LlmDiagnosticError && err.category === 'INFERENCE_INVALID_JSON'
  );

  const deltas: Array<{ kind: string; text: string }> = [];
  const streamParser = new ThinkAndJsonStreamParser({ onDelta: (d) => deltas.push(d), emitJsonThought: true });
  streamParser.push('<thi');
  streamParser.push('nk>plan step 1</thi');
  streamParser.push('nk>{"thought":"ignored","agent_text":"Hello\\nWorld\\u0021","action":{"type":"wait"}}');
  streamParser.flush();
  assert.equal(deltas.filter((d) => d.kind === 'thinking').map((d) => d.text).join(''), 'plan step 1');
  assert.equal(deltas.filter((d) => d.kind === 'agent_text').map((d) => d.text).join(''), 'Hello\nWorld!');

  assert.deepEqual(buildEndpointUrls('https://api.example.com'), [
    'https://api.example.com/v1/chat/completions',
    'https://api.example.com/chat/completions',
  ]);
  assert.deepEqual(
    resolveReasoningParams(
      { supportsReasoning: true, reasoningMode: 'medium', reasoningParamFormat: 'auto' } as any,
      'https://openrouter.ai/api/v1/chat/completions'
    ),
    { reasoning: { effort: 'medium' } }
  );

  // Adapter timeout retries cleanly without retrying caller aborts
  const origFetch = globalThis.fetch;
  const origAbortTimeout = AbortSignal.timeout;
  const origWarn = console.warn;
  const origError = console.error;
  const warnLogs: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  console.warn = (...args: any[]) => warnLogs.push(args.map(String).join(' '));
  console.error = () => {};
  (AbortSignal as any).timeout = () => {
    const ac = new AbortController();
    timers.push(setTimeout(() => ac.abort(new DOMException('Timeout', 'TimeoutError')), 40));
    return ac.signal;
  };

  try {
    const adapter = new OpenAiCompatibleAdapter(
      () => ({
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'test-model',
        supportsVision: false,
        visionFallbackEnabled: false,
        visionBaseUrl: '',
        visionModel: '',
        thinkingControlMode: 'manual',
        supportsReasoning: false,
        reasoningMode: 'off',
        reasoningParamFormat: 'openrouter',
        customThoughtEnabled: false,
        temperature: 0.2,
        maxTokens: 4096,
        timeoutMs: 25000,
      }),
      () => 'test-key'
    );

    let callNum = 0;
    globalThis.fetch = (async () => {
      callNum++;
      if (callNum === 1) {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning":"think","content":"{\\"action\\":"}}]}\n\n'));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );
      }
      return new Response(
        JSON.stringify({
          model: 'test-model',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  action: { type: 'click', target: 'el-1', summary: 'Click' },
                  visual_summary: 'Clicked',
                  agent_text: 'Clicking',
                  should_call_myself: true,
                  task: { title: 'Test', summary: 'Step', approach: 'Direct', status: 'processing' },
                  task_status: 'processing',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const res = await adapter.generate({
      systemInstruction: 'sys',
      messages: [{ role: 'user', text: 'click el-1' }],
      responseSchema: { properties: { action: { type: 'object' } } },
      maxRetries: 2,
    });
    assert.equal(callNum, 2);
    assert.equal(res.parsed.action.target, 'el-1');
    assert.ok(warnLogs.some((l) => l.includes('[LLM Timeout Progress]') && l.includes('phase=streaming')));

    // Caller abort stops immediately without retrying
    let abortCalls = 0;
    const ac = new AbortController();
    globalThis.fetch = ((_u: any, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        abortCalls++;
        setTimeout(() => ac.abort(), 10);
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      })) as typeof fetch;

    await assert.rejects(
      () => adapter.generate({ systemInstruction: 'sys', messages: [{ role: 'user', text: 'hi' }], maxRetries: 2, signal: ac.signal }),
      (err: any) => err?.name === 'AbortError'
    );
    assert.equal(abortCalls, 1);
  } finally {
    for (const t of timers) clearTimeout(t);
    globalThis.fetch = origFetch;
    (AbortSignal as any).timeout = origAbortTimeout;
    console.warn = origWarn;
    console.error = origError;
  }
});

test('OpenRouter prompt caching sends cache_control/session_id, parses cached_tokens, falls back cleanly on 400, and keeps non-OpenRouter clean', async () => {
  const origFetch = globalThis.fetch;
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = () => {};
  console.error = () => {};

  const captured: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const makeOkJson = (cachedTokens: number) =>
    new Response(
      JSON.stringify({
        model: 'anthropic/claude-sonnet-4',
        usage: {
          prompt_tokens: 6000,
          completion_tokens: 120,
          total_tokens: 6120,
          prompt_tokens_details: { cached_tokens: cachedTokens },
        },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                action: { type: 'wait', summary: 'Hold' },
                visual_summary: 'Waiting',
                agent_text: 'Waiting',
                should_call_myself: false,
                task: { title: 'Test', summary: 'Ok', approach: 'Direct', status: 'pause' },
                task_status: 'pause',
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

  try {
    const orAdapter = new OpenAiCompatibleAdapter(
      () => ({
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'anthropic/claude-sonnet-4',
        supportsVision: false,
        visionFallbackEnabled: false,
        visionBaseUrl: '',
        visionModel: '',
        thinkingControlMode: 'manual',
        supportsReasoning: false,
        reasoningMode: 'off',
        reasoningParamFormat: 'openrouter',
        customThoughtEnabled: false,
        temperature: 0.2,
        maxTokens: 1024,
        timeoutMs: 10000,
      }),
      () => 'test-key'
    );

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      captured.push({
        url: String(url),
        headers: (init?.headers || {}) as Record<string, string>,
        body: JSON.parse(String(init?.body || '{}')),
      });
      return makeOkJson(4800);
    }) as typeof fetch;

    const r1 = await orAdapter.generate({
      systemInstruction: 'static-sys',
      messages: [{ role: 'user', text: 'turn 1' }],
      stream: true,
      maxRetries: 0,
    });
    const r2 = await orAdapter.generate({
      systemInstruction: 'static-sys',
      messages: [{ role: 'user', text: 'turn 1' }, { role: 'user', text: 'turn 2' }],
      stream: true,
      maxRetries: 0,
    });

    assert.equal(r1.usageMetadata.cachedContentTokenCount, 4800);
    assert.equal(r1.usageMetadata.promptTokenCount, 6000);
    assert.equal(captured[0].body.messages[0].content[0].cache_control.type, 'ephemeral');
    assert.deepEqual(captured[0].body.stream_options, { include_usage: true });
    assert.ok(captured[0].body.session_id.startsWith('ba-'));
    assert.equal(captured[0].headers['x-session-id'], captured[0].body.session_id);
    assert.equal(captured[1].body.session_id, captured[0].body.session_id);
    assert.equal(r2.usageMetadata.cachedContentTokenCount, 4800);

    // 400 rejecting cache_control retries cleanly without OpenRouter cache extras
    captured.length = 0;
    let attempt = 0;
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      attempt++;
      captured.push({
        url: String(url),
        headers: (init?.headers || {}) as Record<string, string>,
        body: JSON.parse(String(init?.body || '{}')),
      });
      if (attempt === 1) {
        return new Response('Invalid parameter: cache_control not supported', { status: 400 });
      }
      return makeOkJson(0);
    }) as typeof fetch;
    const fallbackRes = await orAdapter.generate({
      systemInstruction: 'static-sys',
      messages: [{ role: 'user', text: 'turn 3' }],
      stream: true,
      maxRetries: 0,
    });
    assert.equal(attempt, 2);
    assert.equal(fallbackRes.parsed.action.type, 'wait');
    assert.equal(typeof captured[1].body.messages[0].content, 'string');
    assert.equal(captured[1].body.session_id, undefined);
    assert.equal(captured[1].headers['x-session-id'], undefined);
    assert.equal(captured[1].body.stream_options, undefined);

    // Non-OpenRouter endpoints do not receive OpenRouter cache extras
    captured.length = 0;
    const customAdapter = new OpenAiCompatibleAdapter(
      () => ({
        baseUrl: 'https://api.example.com/v1',
        model: 'custom-model',
        supportsVision: false,
        visionFallbackEnabled: false,
        visionBaseUrl: '',
        visionModel: '',
        thinkingControlMode: 'manual',
        supportsReasoning: false,
        reasoningMode: 'off',
        reasoningParamFormat: 'openai',
        customThoughtEnabled: false,
        temperature: 0.2,
        maxTokens: 1024,
        timeoutMs: 10000,
      }),
      () => 'test-key'
    );
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      captured.push({
        url: String(url),
        headers: (init?.headers || {}) as Record<string, string>,
        body: JSON.parse(String(init?.body || '{}')),
      });
      return makeOkJson(0);
    }) as typeof fetch;
    await customAdapter.generate({
      systemInstruction: 'static-sys',
      messages: [{ role: 'user', text: 'hello' }],
      stream: true,
      maxRetries: 0,
    });
    assert.equal(typeof captured[0].body.messages[0].content, 'string');
    assert.equal(captured[0].body.session_id, undefined);
    assert.equal(captured[0].body.stream_options, undefined);
    assert.equal(captured[0].headers['x-session-id'], undefined);

    // Chunked history window stays prefix-stable and idempotent (8..14 items, drops in chunks of 6)
    const h = Array.from({ length: 26 }, (_, i) => i);
    assert.deepEqual(selectPromptHistoryWindow(h.slice(0, 14)), h.slice(0, 14));
    assert.deepEqual(selectPromptHistoryWindow(h.slice(0, 15)), h.slice(6, 15));
    assert.deepEqual(selectPromptHistoryWindow(h.slice(0, 19)), h.slice(6, 19));
    assert.deepEqual(selectPromptHistoryWindow(h.slice(0, 20)), h.slice(12, 20));
    assert.deepEqual(selectPromptHistoryWindow(h.slice(0, 25)), h.slice(12, 25));
    assert.deepEqual(selectPromptHistoryWindow(selectPromptHistoryWindow(h)), selectPromptHistoryWindow(h));
  } finally {
    globalThis.fetch = origFetch;
    console.warn = origWarn;
    console.error = origError;
  }
});
