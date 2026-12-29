import type http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { markActivity } from '../../contracts/management/activity.ts';
import { verifyCoreWsUpgrade } from '../../contracts/portal/auth.ts';
import type { RunTarget } from '../../contracts/portal/types.ts';
import { agentRunManager, normalizeRunId } from '../agent/runManager.ts';

export const AGENT_WS_HEARTBEAT_MS = 15_000;

function parseRunTarget(raw: unknown): RunTarget | undefined {
  if (raw === 'cloud' || raw === 'extension' || raw === 'auto') {
    return raw;
  }
  return undefined;
}

function resolveInitialRunId(rawRunId: string | null, manager: typeof agentRunManager): string {
  const trimmed = String(rawRunId || '').trim();
  if (!trimmed || trimmed === 'current') {
    return manager.getCurrentRunSnapshot().runId;
  }
  return normalizeRunId(trimmed);
}

export function attachAgentWebSocket(
  server: http.Server,
  manager = agentRunManager,
  options?: { heartbeatIntervalMs?: number }
): WebSocketServer {
  const agentWss = new WebSocketServer({ noServer: true });
  const heartbeatMs = Math.max(50, options?.heartbeatIntervalMs ?? AGENT_WS_HEARTBEAT_MS);

  agentWss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url || '/ws/agent', `http://${req.headers.host || 'localhost'}`);
    let activeRunId = 'default';
    try {
      activeRunId = resolveInitialRunId(reqUrl.searchParams.get('runId'), manager);
    } catch {
      ws.close(1008, 'Invalid runId');
      return;
    }

    const rawAfter = reqUrl.searchParams.get('afterSeq');
    const parsedAfter = rawAfter !== null ? Number(rawAfter) : -1;
    const initialAfterSeq = Number.isFinite(parsedAfter) ? Math.floor(parsedAfter) : -1;

    let isAlive = true;
    let closed = false;
    let unsubscribe: () => void = () => {};

    const sendJson = (payload: unknown) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify(payload), () => {});
      } catch {}
    };

    const subscribeToRun = (targetRunId: string, afterSeq: number) => {
      unsubscribe();
      activeRunId = targetRunId;
      unsubscribe = manager.subscribe(targetRunId, afterSeq, (evt) => {
        sendJson(evt);
      });
    };

    ws.on('pong', () => {
      isAlive = true;
    });

    subscribeToRun(activeRunId, initialAfterSeq);

    ws.on('message', async (raw, isBinary) => {
      if (isBinary || closed) return;
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        sendJson({ type: 'command_error', error: 'Invalid JSON payload' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') {
        sendJson({ type: 'command_error', error: 'Message must include a string type' });
        return;
      }

      isAlive = true;

      if (msg.type === 'ping') {
        sendJson({ type: 'pong', ts: Date.now() });
        return;
      }
      if (msg.type === 'pong') {
        return;
      }

      const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
      const sendAck = (action: string, run: any) => {
        sendJson({ type: 'ack', action, requestId, run });
      };
      const sendCmdError = (action: string, errMsg: string) => {
        sendJson({ type: 'command_error', action, requestId, error: errMsg });
      };

      const resolveCommandRunId = (rawTargetRunId?: unknown): string => {
        if (typeof rawTargetRunId !== 'string' || !rawTargetRunId.trim()) {
          return activeRunId;
        }
        const trimmed = rawTargetRunId.trim();
        if (trimmed === 'current') {
          return manager.getCurrentRunSnapshot().runId;
        }
        return normalizeRunId(trimmed);
      };

      try {
        if (msg.type === 'get_snapshot') {
          const targetRunId = resolveCommandRunId(msg.runId);
          if (targetRunId !== activeRunId) {
            subscribeToRun(targetRunId, -1);
          }
          const run = manager.getRunSnapshot(targetRunId);
          sendAck('get_snapshot', run);
          return;
        }

        if (msg.type === 'send_message') {
          markActivity();
          const targetRunId = resolveCommandRunId(msg.runId);
          if (targetRunId !== activeRunId) {
            subscribeToRun(targetRunId, manager.getRunSnapshot(targetRunId).seq);
          }
          const run = await manager.startOrSendMessage({
            runId: targetRunId,
            prompt: String(msg.prompt ?? msg.user_prompt ?? ''),
            target: parseRunTarget(msg.target),
            history: Array.isArray(msg.history) ? msg.history : undefined,
            activeTask: msg.active_task !== undefined ? msg.active_task : msg.activeTask,
            agentMemory: msg.agent_memory !== undefined ? msg.agent_memory : msg.agentMemory,
            maxSteps: typeof msg.maxSteps === 'number' ? msg.maxSteps : undefined,
            directorEnabled:
              typeof msg.directorEnabled === 'boolean' ? msg.directorEnabled : undefined,
          });
          sendAck('send_message', run);
          return;
        }

        if (msg.type === 'set_director_mode') {
          markActivity();
          const targetRunId = resolveCommandRunId(msg.runId);
          if (targetRunId !== activeRunId) {
            subscribeToRun(targetRunId, manager.getRunSnapshot(targetRunId).seq);
          }
          const run = manager.setDirectorMode(targetRunId, Boolean(msg.enabled));
          sendAck('set_director_mode', run);
          return;
        }

        if (msg.type === 'pause') {
          markActivity();
          const targetRunId = resolveCommandRunId(msg.runId);
          const run = await manager.pauseRun(targetRunId);
          sendAck('pause', run);
          return;
        }

        if (msg.type === 'resume') {
          markActivity();
          const targetRunId = resolveCommandRunId(msg.runId);
          if (targetRunId !== activeRunId) {
            subscribeToRun(targetRunId, manager.getRunSnapshot(targetRunId).seq);
          }
          const run = await manager.resumeRun(targetRunId, parseRunTarget(msg.target));
          sendAck('resume', run);
          return;
        }

        if (msg.type === 'stop') {
          markActivity();
          const targetRunId = resolveCommandRunId(msg.runId);
          const run = await manager.stopRun(targetRunId);
          sendAck('stop', run);
          return;
        }

        if (msg.type === 'reset') {
          markActivity();
          const targetRunId = resolveCommandRunId(msg.runId);
          const run = await manager.resetRun(targetRunId);
          sendAck('reset', run);
          return;
        }

        sendCmdError(msg.type, `Unknown command type: ${msg.type}`);
      } catch (err: any) {
        console.warn(`[AgentWS] Command "${msg.type}" rejected:`, err?.message || err);
        sendCmdError(msg.type, err?.message || 'Command failed');
      }
    });

    const heartbeatTimer = setInterval(() => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (!isAlive) {
        cleanup();
        ws.terminate();
        return;
      }
      isAlive = false;
      try {
        ws.ping();
      } catch {}
    }, heartbeatMs);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeatTimer);
      unsubscribe();
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (reqUrl.pathname !== '/ws/agent') return;

      const wsAuth = verifyCoreWsUpgrade(req);
      if (!wsAuth.ok) {
        socket.write(`HTTP/1.1 ${wsAuth.reason || '401 Unauthorized'}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }

      try {
        resolveInitialRunId(reqUrl.searchParams.get('runId'), manager);
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      agentWss.handleUpgrade(req, socket, head, (ws) => {
        agentWss.emit('connection', ws, req);
      });
    } catch {}
  });

  return agentWss;
}
