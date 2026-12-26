import { Router } from 'express';
import type { Request, Response } from 'express';
import { chromiumManager } from '../../chromiumManager.ts';
import { llmGateway } from '../../llmProvider.ts';
import { getActivityStatus, markActivity } from '../../contracts/management/activity.ts';
import { getCoreAuthConfig, requireManagementCaller } from '../../contracts/portal/auth.ts';

export function createSystemRouter(gateway = llmGateway): Router {
  const router = Router();
  const managementOnly = requireManagementCaller();

  // --- Health & Activity Endpoints ---

  router.get('/api/health', (_req: Request, res: Response) => {
    return res.json({ ok: true, status: 'healthy' });
  });

  router.get('/api/activity', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawThreshold = typeof req.query.thresholdMs === 'string' ? Number(req.query.thresholdMs) : NaN;
    return res.json(getActivityStatus(Number.isFinite(rawThreshold) && rawThreshold > 0 ? rawThreshold : undefined));
  });

  // Authoritative server-side UI mode (never trust client query params when auth is enabled)
  router.get('/api/ui/config', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const { requireAuth } = getCoreAuthConfig();
    return res.json({
      success: true,
      uiMode: requireAuth ? 'viewport' : 'studio',
      requireAuth,
      hideInspector: requireAuth,
    });
  });

  // --- Proxy Management Endpoints ---

  router.get('/api/proxy/status', managementOnly, (_req: Request, res: Response) => {
    try {
      const proxyConfig = chromiumManager.getProxyConfig();
      return res.json({
        success: true,
        proxyConfig,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/proxy/configure', managementOnly, async (req: Request, res: Response) => {
    markActivity();
    try {
      const { enabled, server, username, password } = req.body || {};
      const wantEnabled = Boolean(enabled);

      if (wantEnabled && !String(server || '').trim()) {
        return res.json({
          success: false,
          proxyConfig: chromiumManager.getProxyConfig(),
          error: 'Enter a Proxy Server URL first (for example http://bore.pub:12345).',
        });
      }

      const result = await chromiumManager.setProxyConfig({
        enabled: wantEnabled,
        server: String(server || ''),
        username: username || '',
        password: password || '',
      });

      return res.json({
        success: result.success,
        proxyConfig: chromiumManager.getProxyConfig(),
        ipInfo: result.ipInfo,
        error: result.error,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/proxy/test', managementOnly, async (_req: Request, res: Response) => {
    markActivity();
    try {
      const ipInfo = await chromiumManager.checkEgressIp();
      return res.json({
        success: true,
        ipInfo,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // --- Unified OpenAI-Compatible Inference + Optional VLM Endpoints ---

  router.get('/api/llm/status', managementOnly, (_req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        success: true,
        config: gateway.getPublicConfig(),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  router.post('/api/llm/configure', managementOnly, (req: Request, res: Response) => {
    markActivity();
    try {
      const { provider, custom, apiKey, visionApiKey } = req.body || {};
      const config = gateway.configure({ provider, custom, apiKey, visionApiKey });
      return res.json({
        success: true,
        config,
      });
    } catch (err: any) {
      console.warn('[LlmGateway] /api/llm/configure rejected:', err?.message || err);
      return res.status(400).json({
        success: false,
        config: gateway.getPublicConfig(),
        error: err.message,
      });
    }
  });

  router.post('/api/llm/test', managementOnly, async (req: Request, res: Response) => {
    markActivity();
    try {
      const { custom, target, apiKey, visionApiKey } = req.body || {};
      const testTarget = target === 'vision' ? 'vision' : 'primary';
      const result = await gateway.testCustomConnection(custom, testTarget, {
        apiKey,
        visionApiKey,
      });
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // --- Browser Session Reset ---

  router.post('/api/browser/session/reset', managementOnly, async (_req: Request, res: Response) => {
    markActivity();
    try {
      const state = await chromiumManager.resetSession();
      return res.json({
        success: true,
        state,
      });
    } catch (err: any) {
      console.error('Failed to reset persistent browser session:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
