import { Router } from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import AdmZip from 'adm-zip';
import { extensionManager } from '../../extensionManager.ts';

export function createExtensionRouter(): Router {
  const router = Router();

  // Check connection status & active target
  router.get('/api/extension/status', (_req: Request, res: Response) => {
    return res.json({
      connected: extensionManager.isConnected(),
      target: extensionManager.getActiveTarget(),
      clientInfo: extensionManager.getClientInfo(),
    });
  });

  // Toggle target (Cloud Chromium vs Local Firefox)
  router.post('/api/extension/target', (req: Request, res: Response) => {
    const { target } = req.body;
    if (target === 'cloud' || target === 'extension') {
      extensionManager.setActiveTarget(target);
    }
    return res.json({
      success: true,
      target: extensionManager.getActiveTarget(),
      connected: extensionManager.isConnected(),
      clientInfo: extensionManager.getClientInfo(),
    });
  });

  // Long-polling endpoint for Firefox Extension background script
  router.post('/api/extension/poll', async (req: Request, res: Response) => {
    try {
      extensionManager.registerClient(req.body);
      const command = await extensionManager.pollNextCommand(25000);
      return res.json({ command });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Response endpoint for Firefox Extension
  router.post('/api/extension/respond', (req: Request, res: Response) => {
    try {
      const { commandId, result, error } = req.body;
      const handled = extensionManager.handleCommandResponse(commandId, result, error);
      return res.json({ success: handled });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Heartbeat endpoint for Firefox Extension
  router.post('/api/extension/heartbeat', (req: Request, res: Response) => {
    try {
      const { activeTabTitle, activeTabUrl } = req.body || {};
      if (!extensionManager.getClientInfo()) {
        extensionManager.registerClient(req.body || {});
      } else {
        extensionManager.updateHeartbeat(activeTabTitle, activeTabUrl);
      }
      return res.json({
        success: true,
        connected: extensionManager.isConnected(),
        target: extensionManager.getActiveTarget(),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Download Firefox Extension as a ready-to-load .zip file with the active origin URL baked in
  router.get('/api/extension/download', (req: Request, res: Response) => {
    try {
      const extDir = path.join(process.cwd(), 'firefox-extension');
      const zip = new AdmZip();
      zip.addLocalFolder(extDir);

      const rawProto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim().toLowerCase() || req.protocol || 'https';
      const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
      const rawHost = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host');
      const host = rawHost && /^[a-zA-Z0-9._:-]+$/.test(rawHost) ? rawHost : undefined;
      if (host) {
        const origin = `${proto}://${host}`;
        const urlRegex = /(http:\/\/localhost:3000|https:\/\/ais-[a-zA-Z0-9-]+\.[a-zA-Z0-9.-]+\.run\.app)/g;
        for (const fileName of ['background.js', 'sidebar.js', 'popup.js']) {
          const entry = zip.getEntry(fileName);
          if (entry) {
            const content = entry.getData().toString('utf8').replace(urlRegex, origin);
            zip.updateFile(fileName, Buffer.from(content, 'utf8'));
          }
        }
      }

      const zipBuffer = zip.toBuffer();

      res.set({
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="firefox-agent-bridge.zip"',
        'Content-Length': zipBuffer.length.toString(),
      });
      return res.send(zipBuffer);
    } catch (err: any) {
      console.error('Failed to create extension zip:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  return router;
}
