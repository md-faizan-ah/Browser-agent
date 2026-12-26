import { Router } from 'express';
import type { Request, Response } from 'express';
import { chromiumManager } from '../../chromiumManager.ts';
import { extensionManager } from '../../extensionManager.ts';
import { markActivity } from '../../contracts/management/activity.ts';
import { getActiveBrowserManager } from '../agent/browserTarget.ts';
import { coerceFiniteNumber, normalizeActionPayload, normalizeActionType } from '../agent/decisionGuardrails.ts';

export function createBrowserRouter(): Router {
  const router = Router();

  // 1. Get Live Browser State (from active manager: Local Firefox or Cloud Chromium)
  router.get('/api/firefox/state', async (_req: Request, res: Response) => {
    try {
      const manager = getActiveBrowserManager();
      const state =
        manager === chromiumManager
          ? await chromiumManager.getState({
              allowReuse: true,
              maxAgeMs: 2500,
              skipScreenshot: chromiumManager.hasScreencastSubscribers(),
            })
          : await manager.getState();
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
      },
      (pointer) => {
        if (closed || res.writableEnded) return;
        res.write(`event: agent_pointer\ndata: ${JSON.stringify(pointer)}\n\n`);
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
      const rawBody = req.body && typeof req.body === 'object' ? req.body : {};
      const params: Record<string, any> = { ...rawBody, type: rawBody.action ?? rawBody.type };
      normalizeActionPayload(params);
      const action = normalizeActionType(params.type);
      const coordX = coerceFiniteNumber(params.x);
      const coordY = coerceFiniteNumber(params.y);
      const hasCoords = coordX !== undefined && coordY !== undefined;
      const isChromium = 'clickVisual' in manager;
      const actionOpts = params.skipScreenshot && isChromium ? { skipScreenshot: true } : undefined;

      if (action === 'navigate') {
        const navUrl = String(params.url || params.target || params.text || '').trim();
        if (!navUrl) {
          return res.status(400).json({ success: false, error: 'navigate requires url.' });
        }
        const state = isChromium ? await manager.navigate(navUrl, actionOpts) : await manager.navigate(navUrl);
        return res.json({ success: true, state });
      }

      if (action === 'open_tab') {
        const tabUrl = String(params.url || params.target || params.text || '').trim();
        const state = isChromium ? await manager.openTab(tabUrl || undefined, actionOpts) : await manager.openTab(tabUrl || undefined);
        return res.json({ success: true, state });
      }

      if (action === 'switch_tab') {
        const state = isChromium ? await manager.switchTab(params.tab_id, actionOpts) : await manager.switchTab(params.tab_id);
        return res.json({ success: true, state });
      }

      if (action === 'close_tab') {
        const state = isChromium ? await manager.closeTab(params.tab_id, actionOpts) : await manager.closeTab(params.tab_id);
        return res.json({ success: true, state });
      }

      if (action === 'click') {
        const clickTarget = String(params.target || '').trim();
        const clickText = String(params.text || '').trim();
        if (clickTarget) {
          const result = isChromium
            ? await (manager as typeof chromiumManager).click(clickTarget, {
                ...actionOpts,
                ...(clickText ? { text: clickText } : {}),
                ...(params.role ? { role: String(params.role) } : {}),
                ...(params.region ? { region: params.region } : {}),
              })
            : await manager.click(clickTarget);
          return res.json(result);
        }
        if (clickText) {
          const result = isChromium
            ? await (manager as typeof chromiumManager).clickVisual(clickText, coordX, coordY, actionOpts)
            : await manager.click(clickText);
          return res.json(result);
        }
        if (hasCoords) {
          if (isChromium && 'clickAt' in manager) {
            const result = await (manager as any).clickAt(coordX, coordY, actionOpts);
            return res.json(result);
          }
          if ('mouseClickCoordinates' in manager) {
            const state = await (manager as any).mouseClickCoordinates(coordX, coordY);
            return res.json({ success: true, state });
          }
        }
        return res.status(400).json({ success: false, error: 'click requires target, text, or (x, y) coordinates.' });
      }

      if (action === 'click_visual') {
        const rawTarget = String(params.target || '').trim();
        const rawText = String(params.text || '').trim();
        const strippedId = rawTarget.replace(/^\[+|\]+$/g, '').trim();
        if (/^el-\d+$/i.test(strippedId) && (!rawText || /^\[?el-\d+\]?$/i.test(rawText))) {
          const result = isChromium
            ? await (manager as typeof chromiumManager).click(strippedId, actionOpts)
            : await manager.click(strippedId);
          return res.json(result);
        }
        const label = rawText || rawTarget;
        if (isChromium) {
          const result = await (manager as any).clickVisual(label, coordX, coordY, {
            ...actionOpts,
            ...(params.role ? { role: String(params.role) } : {}),
            ...(params.region ? { region: params.region } : {}),
          });
          return res.json(result);
        }
        if (label) {
          const result = await manager.click(label);
          return res.json(result);
        }
        if (hasCoords && 'mouseClickCoordinates' in manager) {
          const state = await (manager as any).mouseClickCoordinates(coordX, coordY);
          return res.json({ success: true, state });
        }
        return res.status(400).json({ success: false, error: 'click_visual requires text, target, or (x, y) coordinates.' });
      }

      if (action === 'click_at') {
        if (!hasCoords) {
          return res.status(400).json({ success: false, error: 'click_at requires numeric x, y coordinates.' });
        }
        if (isChromium && 'clickAt' in manager) {
          const result = await (manager as any).clickAt(coordX, coordY, actionOpts);
          return res.json(result);
        }
        if ('mouseClickCoordinates' in manager) {
          const state = await (manager as any).mouseClickCoordinates(coordX, coordY);
          return res.json({ success: true, state });
        }
        return res.status(400).json({ success: false, error: 'click_at is not supported by the active browser manager.' });
      }

      if (action === 'right_click') {
        const rightTarget = String(params.target || '').trim();
        const rightText = String(params.text || '').trim();
        if (!rightTarget && !rightText && !hasCoords) {
          return res.status(400).json({ success: false, error: 'right_click requires target, text, or (x, y) coordinates.' });
        }
        const result = isChromium
          ? await (manager as typeof chromiumManager).rightClick(rightTarget, {
              ...actionOpts,
              ...(hasCoords ? { x: coordX, y: coordY } : {}),
              ...(rightText ? { text: rightText } : {}),
            })
          : await (manager as any).rightClick(rightTarget || rightText, coordX, coordY);
        return res.json(result);
      }

      if (action === 'hover') {
        const hoverTarget = String(params.target || '').trim();
        const hoverText = String(params.text || '').trim();
        if (!hoverTarget && !hoverText && !hasCoords) {
          return res.status(400).json({ success: false, error: 'hover requires target, text, or (x, y) coordinates.' });
        }
        if (!hoverTarget && !hoverText && hasCoords) {
          if (isChromium && 'hoverAt' in manager) {
            const result = await (manager as any).hoverAt(coordX, coordY, actionOpts);
            return res.json(result);
          }
          const result = await (manager as any).hover('', coordX, coordY);
          return res.json(result);
        }
        const result = isChromium
          ? await (manager as typeof chromiumManager).hover(hoverTarget || hoverText, {
              ...actionOpts,
              ...(hoverText ? { text: hoverText } : {}),
            })
          : await manager.hover(hoverTarget || hoverText);
        return res.json(result);
      }

      if (action === 'hover_at') {
        if (!hasCoords) {
          return res.status(400).json({ success: false, error: 'hover_at requires numeric x, y coordinates.' });
        }
        if (isChromium && 'hoverAt' in manager) {
          const result = await (manager as any).hoverAt(coordX, coordY, actionOpts);
          return res.json(result);
        }
        const result = await (manager as any).hover('', coordX, coordY);
        return res.json(result);
      }

      if (action === 'press_key') {
        const keyStr = String(params.key ?? params.value ?? params.text ?? '').trim();
        if (!keyStr) {
          return res.status(400).json({ success: false, error: 'press_key requires key.' });
        }
        const result = isChromium ? await manager.pressKey(keyStr, actionOpts) : await manager.pressKey(keyStr);
        return res.json(result);
      }

      if (action === 'drag_and_drop') {
        const fromX = coerceFiniteNumber(params.from_x);
        const fromY = coerceFiniteNumber(params.from_y);
        const result = isChromium
          ? await (manager as typeof chromiumManager).dragAndDrop({
              source: params.source,
              target: params.target,
              from_x: fromX,
              from_y: fromY,
              x: coordX,
              y: coordY,
              path: params.path,
            }, actionOpts)
          : await manager.dragAndDrop(params.source, params.target);
        return res.json(result);
      }

      const mgr: any = manager;

      if (action === 'mouse_click') {
        if ('mouseClickCoordinates' in mgr && hasCoords) {
          const state = await mgr.mouseClickCoordinates(coordX, coordY);
          return res.json({ success: true, state });
        }
        const state = await mgr.getState();
        return res.json({ success: true, state });
      }

      if (action === 'keyboard_type') {
        if ('keyboardType' in mgr) {
          const state = await mgr.keyboardType(String(params.text ?? params.value ?? ''));
          return res.json({ success: true, state });
        }
        const state = await mgr.getState();
        return res.json({ success: true, state });
      }

      if (action === 'keyboard_press') {
        const keyStr = String(params.key ?? params.value ?? 'Enter');
        if ('keyboardPress' in mgr) {
          const state = await mgr.keyboardPress(keyStr);
          return res.json({ success: true, state });
        }
        const result = await mgr.pressKey(keyStr);
        return res.json(result);
      }

      if (action === 'clear_input') {
        if ('clearFocusedInput' in mgr) {
          const state = await mgr.clearFocusedInput();
          return res.json({ success: true, state });
        }
        const state = await mgr.getState();
        return res.json({ success: true, state });
      }

      if (action === 'double_click') {
        const dblTarget = String(params.target || '').trim();
        const dblText = String(params.text || '').trim();
        if ('doubleClick' in mgr) {
          const result = isChromium
            ? await (manager as typeof chromiumManager).doubleClick(dblTarget, coordX, coordY, {
                ...actionOpts,
                ...(dblText ? { text: dblText } : {}),
              })
            : await mgr.doubleClick(dblTarget || dblText, coordX, coordY);
          return res.json(result);
        }
        const result = await mgr.click(dblTarget || dblText);
        return res.json(result);
      }

      if (action === 'type') {
        const typedVal = String(params.value ?? params.text ?? '');
        const result = isChromium
          ? await (manager as typeof chromiumManager).type(params.target || '', typedVal, params.submit, {
              ...actionOpts,
              clear: params.clear,
            })
          : await mgr.type(params.target || '', typedVal, params.submit);
        return res.json(result);
      }

      if (action === 'select_option') {
        const optVal = String(params.value ?? params.text ?? '').trim();
        if (!params.target || !optVal) {
          return res.status(400).json({ success: false, error: 'select_option requires target and option value.' });
        }
        if ('selectOption' in mgr) {
          const result = await mgr.selectOption(params.target, optVal, actionOpts);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'select_option is not supported by the active browser manager.' });
      }

      if (action === 'find_text') {
        const rawQueries = Array.isArray(params.queries)
          ? params.queries.map((q: any) => String(q || '').trim()).filter(Boolean).join('|')
          : '';
        const query = String(rawQueries || params.text || params.value || params.target || '').trim();
        if (!query) {
          return res.status(400).json({ success: false, error: 'find_text requires non-empty text.' });
        }
        if ('findText' in mgr) {
          const result = await (mgr as any).findText(query, actionOpts);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'find_text is not supported by the active browser manager.' });
      }

      if (action === 'scroll_to_text') {
        const query = String(params.text || params.value || params.target || '').trim();
        if (!query) {
          return res.status(400).json({ success: false, error: 'scroll_to_text requires non-empty text.' });
        }
        if ('scrollToText' in mgr) {
          const result = await mgr.scrollToText(query, actionOpts);
          return res.json(result);
        }
        const state = await mgr.scroll('down', 500);
        return res.json({ success: true, state });
      }

      if (action === 'zoom_inspect') {
        if (!hasCoords) {
          return res.status(400).json({ success: false, error: 'zoom_inspect requires numeric x, y coordinates.' });
        }
        if (isChromium && 'zoomInspect' in mgr) {
          const result = await mgr.zoomInspect(coordX, coordY, coerceFiniteNumber(params.radius), actionOpts);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'zoom_inspect is supported on Chromium engine.' });
      }

      if (action === 'paste_data') {
        const rawPaste = String(params.value ?? params.data ?? params.text ?? '');
        if (!rawPaste) {
          return res.status(400).json({ success: false, error: 'paste_data requires value/data text.' });
        }
        if (isChromium && 'pasteData' in mgr) {
          const result = await mgr.pasteData({ data: rawPaste, format: params.format || 'text', target: params.target }, actionOpts);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'paste_data is supported on Chromium engine.' });
      }

      if (action === 'copy_read') {
        if (isChromium && 'copyRead' in mgr) {
          const result = await mgr.copyRead({ selectAll: Boolean(params.select_all), target: params.target }, actionOpts);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'copy_read is supported on Chromium engine.' });
      }

      if (action === 'run_macro') {
        if (!Array.isArray(params.steps) || params.steps.length === 0) {
          return res.status(400).json({ success: false, error: 'run_macro requires non-empty steps array.' });
        }
        if (isChromium && 'runMacro' in mgr) {
          const result = await mgr.runMacro(params.steps, actionOpts);
          return res.json(result);
        }
        return res.status(400).json({ success: false, error: 'run_macro is supported on Chromium engine.' });
      }

      if (action === 'wait') {
        if ('smartWait' in mgr) {
          const result = await mgr.smartWait(actionOpts);
          return res.json(result);
        }
        await new Promise((r) => setTimeout(r, 450));
        const state = await mgr.getState();
        return res.json({ success: true, state });
      }

      if (action === 'scroll') {
        const scrollDir = String(params.direction || 'down').trim().toLowerCase() === 'up' ? 'up' : 'down';
        const scrollAmt = coerceFiniteNumber(params.amount) ?? 400;
        const state = await mgr.scroll(scrollDir, scrollAmt, coordX, coordY, actionOpts);
        return res.json({ success: true, state });
      }

      if (action === 'go_back') {
        if ('goBack' in mgr) {
          const state = isChromium
            ? await (manager as typeof chromiumManager).goBack(actionOpts)
            : await mgr.goBack();
          return res.json({ success: true, state });
        }
        const result = await mgr.pressKey('Alt+ArrowLeft');
        return res.json(result);
      }

      if (action === 'go_forward') {
        if ('goForward' in mgr) {
          const state = isChromium
            ? await (manager as typeof chromiumManager).goForward(actionOpts)
            : await mgr.goForward();
          return res.json({ success: true, state });
        }
        const result = await mgr.pressKey('Alt+ArrowRight');
        return res.json(result);
      }

      return res.status(400).json({ success: false, error: `Unknown action: ${action || String(rawBody.action || '')}` });
    } catch (err: any) {
      console.error('Failed to execute browser action:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
