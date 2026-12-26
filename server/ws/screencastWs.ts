import type http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { chromiumManager } from '../../chromiumManager.ts';
import { verifyCoreWsUpgrade } from '../../contracts/portal/auth.ts';
import { markActivity } from '../../contracts/management/activity.ts';

export function attachScreencastWebSocket(server: http.Server): WebSocketServer {
  const screencastWss = new WebSocketServer({ noServer: true });

  screencastWss.on('connection', (ws) => {
    let wsSending = false;
    let pendingFrameBuf: Buffer | null = null;
    let pumpTimer: NodeJS.Timeout | null = null;

    const pumpWsFrame = () => {
      if (wsSending || !pendingFrameBuf || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 0) {
        if (!pumpTimer) {
          pumpTimer = setTimeout(() => {
            pumpTimer = null;
            pumpWsFrame();
          }, 8);
        }
        return;
      }
      const buf = pendingFrameBuf;
      pendingFrameBuf = null;
      wsSending = true;
      ws.send(buf, { binary: true }, () => {
        wsSending = false;
        if (pendingFrameBuf && ws.readyState === WebSocket.OPEN) {
          setImmediate(pumpWsFrame);
        }
      });
    };

    const unsubscribe = chromiumManager.subscribeScreencast(
      (frameBuf) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        // Keep at most 1 frame in flight so the client never falls behind on queued frames
        pendingFrameBuf = frameBuf;
        pumpWsFrame();
      },
      (meta) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ type: 'meta', ...meta }), () => {});
      },
      (pointer) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ type: 'agent_pointer', ...pointer }), () => {});
      }
    );

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw.toString());
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }), () => {});
          }
          return;
        }
        markActivity();
        void chromiumManager.dispatchManualInput(msg);
      } catch {}
    });

    const cleanup = () => {
      if (pumpTimer) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      pendingFrameBuf = null;
      unsubscribe();
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (reqUrl.pathname === '/ws/screencast') {
        const wsAuth = verifyCoreWsUpgrade(req);
        if (!wsAuth.ok) {
          socket.write(`HTTP/1.1 ${wsAuth.reason || '401 Unauthorized'}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
          return;
        }
        screencastWss.handleUpgrade(req, socket, head, (ws) => {
          screencastWss.emit('connection', ws, req);
        });
      }
    } catch {}
  });

  return screencastWss;
}
