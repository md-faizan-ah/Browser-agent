import { Router } from 'express';
import type { Request, Response } from 'express';
import { chromiumManager } from '../../chromiumManager.ts';
import { extensionManager } from '../../extensionManager.ts';
import { markActivity } from '../../contracts/management/activity.ts';
import { getActiveBrowserManager } from '../agent/browserTarget.ts';

export function createBrowserRouter(): Router {
  const router = Router();

  // 1. Get Live Browser State (from active manager: Local Firefox or Cloud Chromium)
  router.get('/api/firefox/state', async (_req: Request, res: Response) => {
    try {
      const manager = getActiveBrowserManager();
      const state = await manager.getState();
      const isExtension = manager === extensionManager;
      return res.json({
        success: true,
        ...state,
        isLocalBrowser: isExtension,
        isChromium: !isExtension,
        clientName: isExtension ? 'Firefox on antiX Linux' : 'Cloud Stealth Engine (Patchright)',
        activeTarget: extensionManager.getActiveTarget(),
        isExtensionConnected: extensionManager.isConnected(),
      });
    } catch (err: any) {
      console.error('Failed to get browser state:', err);
      // If extension failed, provide fallback
      if (extensionManager.getActiveTarget() === 'extension') {
        try {
          const fallbackState = await chromiumManager.getState();
          return res.json({
            success: true,
            ...fallbackState,
            isLocalBrowser: false,
            isChromium: true,
            activeTarget: 'extension',
            isExtensionConnected: false,
            warning: 'Firefox extension disconnected, displaying Cloud Chromium state.',
          });
        } catch (_) {}
      }
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Lightweight non-queueing JPEG preview endpoint for UI updates without contending with agent opQueue
  router.get('/api/chromium/screenshot', async (_req: Request, res: Response) => {
    try {
      const preview = await chromiumManager.captureScreenshotPreview();
      return res.json({
        success: Boolean(preview?.screenshotBase64),
        screenshotBase64: preview?.screenshotBase64 || '',
        url: preview?.url || '',
        activeTabId: preview?.activeTabId || '',
      });
    } catch (err: any) {
      return res.status(200).json({ success: false, screenshotBase64: '', error: err?.message || 'Preview unavailable' });
    }
  });

  // SSE screencast fallback for environments/proxies where WebSocket upgrade isn't available
  router.get('/api/chromium/screencast-sse', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let waitingDrain = false;
    let pendingSseBuf: Buffer | null = null;
    let sseThrottleTimer: NodeJS.Timeout | null = null;
    let lastFrameSentAt = 0;

    const flushSseFrame = () => {
      if (closed || res.writableEnded || waitingDrain || !pendingSseBuf) return;
      const now = Date.now();
      const elapsed = now - lastFrameSentAt;
      if (elapsed < 20) {
        if (!sseThrottleTimer) {
          sseThrottleTimer = setTimeout(() => {
            sseThrottleTimer = null;
            flushSseFrame();
          }, 20 - elapsed);
        }
        return;
      }
      const buf = pendingSseBuf;
      pendingSseBuf = null;
      lastFrameSentAt = now;
      const ok = res.write(`event: frame\ndata: ${buf.toString('base64')}\n\n`);
      if (!ok) {
        waitingDrain = true;
      }
    };

    res.on('drain', () => {
      waitingDrain = false;
      flushSseFrame();
    });

    const unsubscribe = chromiumManager.subscribeScreencast(
      (frameBuf) => {
        if (closed || res.writableEnded) return;
        pendingSseBuf = frameBuf;
        flushSseFrame();
      },
      (meta) => {
        if (closed || res.writableEnded) return;
        res.write(`event: meta\ndata: ${JSON.stringify(meta)}\n\n`);
      }
    );

    const keepalive = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15000);

    req.on('close', () => {
      closed = true;
      clearInterval(keepalive);
      if (sseThrottleTimer) {
        clearTimeout(sseThrottleTimer);
        sseThrottleTimer = null;
      }
      pendingSseBuf = null;
      unsubscribe();
    });
  });

  // Fast zero-AX manual input endpoint (used as fallback when WebSocket isn't open)
  router.post('/api/chromium/input', (req: Request, res: Response) => {
    try {
      const payload = req.body;
      if (!payload || typeof payload.type !== 'string') {
        return res.status(400).json({ success: false, error: 'Invalid input payload' });
      }
      markActivity();
      void chromiumManager.dispatchManualInput(payload);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Input dispatch failed' });
    }
  });

  // 2. Direct Browser Operations (Dispatched to active manager)
  router.post('/api/firefox/action', async (req: Request, res: Response) => {
    markActivity();
    try {
      const manager = getActiveBrowserManager();
      const { action, ...params } = req.body;

      const actionOpts = params.skipScreenshot ? { skipScreenshot: true } : undefined;

      if (action === 'navigate') {
        const state = 'clickVisual' in manager ? await manager.navigate(params.url, actionOpts) : await manager.navigate(params.url);
        return res.json({ success: true, state });
      }

      if (action === 'open_tab') {
        const state = 'clickVisual' in manager ? await manager.openTab(params.url, actionOpts) : await manager.openTab(params.url);
        return res.json({ success: true, state });
      }

      if (action === 'switch_tab') {
        const state = 'clickVisual' in manager ? await manager.switchTab(params.tab_id, actionOpts) : await manager.switchTab(params.tab_id);
        return res.json({ success: true, state });
      }

      if (action === 'close_tab') {
        const state = 'clickVisual' in manager ? await manager.closeTab(params.tab_id, actionOpts) : await manager.closeTab(params.tab_id);
        return res.json({ success: true, state });
      }

      if (action === 'click') {
        const result = await manager.click(params.target);
        return res.json(result);
      }

      if (action === 'click_visual') {
        const label = String(params.text || params.target || '').trim();
        if ('clickVisual' in manager) {
          const result = await (manager as any).clickVisual(label, params.x, params.y);
          return res.json(result);
        }
        if (label) {
          const result = await manager.click(label);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'click_visual requires text or target.' });
      }

      if (action === 'click_at') {
        if ('clickAt' in manager && typeof params.x === 'number' && typeof params.y === 'number') {
          const result = await (manager as any).clickAt(params.x, params.y);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'click_at requires x, y coordinates on Chromium engine.' });
      }

      if (action === 'right_click') {
        const result = await manager.rightClick(params.target);
        return res.json(result);
      }

      if (action === 'hover') {
        const result = await manager.hover(params.target);
        return res.json(result);
      }

      if (action === 'press_key') {
        const result = await manager.pressKey(params.key);
        return res.json(result);
      }

      if (action === 'drag_and_drop') {
        const result =
          'clickVisual' in manager
            ? await (manager as typeof chromiumManager).dragAndDrop({
                source: params.source,
                target: params.target,
                from_x: params.from_x,
                from_y: params.from_y,
                x: params.x,
                y: params.y,
                path: params.path,
              })
            : await manager.dragAndDrop(params.source, params.target);
        return res.json(result);
      }

      if (action === 'mouse_click') {
        if ('mouseClickCoordinates' in manager) {
          const state = await (manager as any).mouseClickCoordinates(params.x, params.y);
          return res.json({ success: true, state });
        }
        const state = await (manager as typeof chromiumManager).getState();
        return res.json({ success: true, state });
      }

      if (action === 'keyboard_type') {
        if ('keyboardType' in manager) {
          const state = await (manager as any).keyboardType(params.text || '');
          return res.json({ success: true, state });
        }
        const state = await (manager as typeof chromiumManager).getState();
        return res.json({ success: true, state });
      }

      if (action === 'keyboard_press') {
        if ('keyboardPress' in manager) {
          const state = await (manager as any).keyboardPress(params.key || 'Enter');
          return res.json({ success: true, state });
        }
        const result = await (manager as typeof chromiumManager).pressKey(params.key || 'Enter');
        return res.json(result);
      }

      if (action === 'clear_input') {
        if ('clearFocusedInput' in manager) {
          const state = await (manager as any).clearFocusedInput();
          return res.json({ success: true, state });
        }
        const state = await (manager as typeof chromiumManager).getState();
        return res.json({ success: true, state });
      }

      if (action === 'double_click') {
        if ('doubleClick' in manager) {
          const result = await (manager as typeof chromiumManager).doubleClick(params.target, params.x, params.y);
          return res.json(result);
        }
        const result = await manager.click(params.target);
        return res.json(result);
      }

      if (action === 'type') {
        const result = 'clickVisual' in manager
          ? await (manager as typeof chromiumManager).type(params.target || '', params.value, params.submit, { clear: params.clear })
          : await manager.type(params.target, params.value, params.submit);
        return res.json(result);
      }

      if (action === 'select_option') {
        if ('selectOption' in manager) {
          const result = await (manager as any).selectOption(params.target, String(params.value ?? params.text ?? ''));
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'select_option is supported on Chromium engine.' });
      }

      if (action === 'scroll_to_text') {
        if ('scrollToText' in manager) {
          const result = await (manager as any).scrollToText(String(params.text || params.value || params.target || ''));
          return res.json(result);
        }
        const state = await (manager as any).scroll('down', 500);
        return res.json({ success: true, state });
      }

      if (action === 'wait') {
        if ('smartWait' in manager) {
          const result = await (manager as any).smartWait();
          return res.json(result);
        }
        await new Promise((r) => setTimeout(r, 450));
        const state = await manager.getState();
        return res.json({ success: true, state });
      }

      if (action === 'scroll') {
        const state = await (manager as any).scroll(params.direction, params.amount, params.x, params.y);
        return res.json({ success: true, state });
      }

      if (action === 'go_back') {
        if ('goBack' in manager) {
          const state = await (manager as typeof chromiumManager).goBack(actionOpts);
          return res.json({ success: true, state });
        }
        const result = await manager.pressKey('Alt+ArrowLeft');
        return res.json(result);
      }

      if (action === 'go_forward') {
        if ('goForward' in manager) {
          const state = await (manager as typeof chromiumManager).goForward(actionOpts);
          return res.json({ success: true, state });
        }
        const result = await manager.pressKey('Alt+ArrowRight');
        return res.json(result);
      }

      return res.status(400).json({ error: `Unknown action: ${action}` });
    } catch (err: any) {
      console.error('Failed to execute browser action:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
