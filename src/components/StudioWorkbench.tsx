/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import { Globe, RotateCcw, ExternalLink } from 'lucide-react';
import {
  BrowserAction,
  AgentTask,
  TaskStatus,
  ChatMessage,
  RealBrowserStateResponse,
  ModelInputInspector,
  AgentMemory,
  DirectorState,
  LlmPublicConfig,
  StreamingTurnState,
} from '../types/browser';
import { AgentChatWidget } from './chat/AgentChatWidget';
import { ChromiumBrowser } from './browser/ChromiumBrowser';
import { ModelInputWindow } from './browser/ModelInputWindow';
import { LocalBrowserModal } from './browser/LocalBrowserModal';
import { ProxyTunnelModal } from './browser/ProxyTunnelModal';
import { ModelSettingsModal } from './browser/ModelSettingsModal';
import { BenchmarkPanel } from './benchmark/BenchmarkPanel';

export default function StudioWorkbench() {
  const isSidebarView =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('view') === 'sidebar';

  // Real Chromium / Firefox Browser State
  const [realBrowserState, setRealBrowserState] = useState<RealBrowserStateResponse | null>(null);
  const [isLoadingBrowser, setIsLoadingBrowser] = useState<boolean>(false);
  const [isResettingSession, setIsResettingSession] = useState<boolean>(false);

  // Firefox Extension Bridge State
  const [showExtensionModal, setShowExtensionModal] = useState<boolean>(false);
  const [showProxyModal, setShowProxyModal] = useState<boolean>(false);
  const [showModelModal, setShowModelModal] = useState<boolean>(false);
  const [showBenchmarkPanel, setShowBenchmarkPanel] = useState<boolean>(false);
  const [benchmarkRunProgress, setBenchmarkRunProgress] = useState<{
    running: boolean;
    finished: number;
    total: number;
  }>({ running: false, finished: 0, total: 0 });
  const [llmConfig, setLlmConfig] = useState<LlmPublicConfig | null>(null);
  const isModelConfigured = Boolean(llmConfig?.custom?.baseUrl && llmConfig?.custom?.model);
  const [activeTarget, setActiveTarget] = useState<'cloud' | 'extension'>(
    isSidebarView ? 'extension' : 'cloud'
  );
  const [isExtensionConnected, setIsExtensionConnected] = useState<boolean>(false);
  const [extensionClientInfo, setExtensionClientInfo] = useState<any>(null);

  // Agent State
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [activeTask, setActiveTask] = useState<AgentTask | null>(null);
  const [agentMemory, setAgentMemory] = useState<AgentMemory | null>(null);
  const [taskStatus, setTaskStatus] = useState<TaskStatus>('stop');
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isPlanning, setIsPlanning] = useState<boolean>(false);
  const [directorEnabled, setDirectorEnabled] = useState<boolean>(true);
  const [isDirecting, setIsDirecting] = useState<boolean>(false);
  const [directorState, setDirectorState] = useState<DirectorState | null>(null);
  const [processingRetryStatus, setProcessingRetryStatus] = useState<{
    retryNumber: number;
    maxRetries: number;
    category: string;
  } | null>(null);
  const [streamingTurn, setStreamingTurn] = useState<StreamingTurnState | null>(null);
  const [lastAction, setLastAction] = useState<BrowserAction | null>(null);
  const [modelInputInspector, setModelInputInspector] = useState<ModelInputInspector | null>(null);

  // Server-owned agent run observer & bidirectional WS command refs
  const runIdRef = useRef<string>('default');
  const lastSeqRef = useRef<number>(-1);
  const agentWsRef = useRef<WebSocket | null>(null);
  const pendingWsCommandsRef = useRef<
    Map<string, { resolve: (run: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>
  >(new Map());
  const pendingWsQueueRef = useRef<Array<() => void>>([]);

  const realBrowserStateRef = useRef(realBrowserState);
  realBrowserStateRef.current = realBrowserState;

  const taskStatusRef = useRef(taskStatus);
  taskStatusRef.current = taskStatus;

  const isProcessingRef = useRef(isProcessing);
  isProcessingRef.current = isProcessing;

  const isLoadingBrowserRef = useRef(isLoadingBrowser);
  isLoadingBrowserRef.current = isLoadingBrowser;

  const activeTargetRef = useRef(activeTarget);
  activeTargetRef.current = activeTarget;

  const isScreencastConnectedRef = useRef<boolean>(false);

  // Fetch real Chromium or Firefox browser state from server
  const fetchBrowserState = async (forceFresh: boolean = false) => {
    try {
      const url = forceFresh === true ? '/api/firefox/state?fresh=1' : '/api/firefox/state';
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setRealBrowserState(data);
          if (data.activeTarget) setActiveTarget(data.activeTarget);
          if (data.isExtensionConnected !== undefined) {
            setIsExtensionConnected(data.isExtensionConnected);
          }
        }
      }
    } catch (e) {
      console.warn('State fetch error:', e);
    }
  };

  const refreshPreviewScreenshot = async () => {
    try {
      const res = await fetch('/api/chromium/screenshot');
      if (res.ok) {
        const shot = await res.json();
        if (shot?.success && shot.screenshotBase64) {
          setRealBrowserState((prev) =>
            prev
              ? {
                  ...prev,
                  screenshotBase64: shot.screenshotBase64,
                  url: shot.url || prev.url,
                  activeTabId: shot.activeTabId || prev.activeTabId,
                }
              : prev
          );
        }
      }
    } catch {}
  };

  // Poll extension connection status
  const fetchExtensionStatus = async () => {
    try {
      const res = await fetch('/api/extension/status');
      if (res.ok) {
        const data = await res.json();
        setIsExtensionConnected(data.connected);
        setActiveTarget(data.target);
        setExtensionClientInfo(data.clientInfo);
      }
    } catch (_) {}
  };

  const handleSwitchTarget = async (target: 'cloud' | 'extension') => {
    try {
      const res = await fetch('/api/extension/target', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target }),
      });
      if (res.ok) {
        const data = await res.json();
        setActiveTarget(data.target);
        setIsExtensionConnected(data.connected);
        fetchBrowserState();
      }
    } catch (e) {
      console.error('Target switch failed:', e);
    }
  };

  const applyRunSnapshot = (run: any) => {
    if (!run || typeof run !== 'object') return;
    if (typeof run.runId === 'string' && run.runId) {
      runIdRef.current = run.runId;
    }
    if (typeof run.seq === 'number' && run.seq < lastSeqRef.current) {
      return;
    }
    if (typeof run.seq === 'number') {
      lastSeqRef.current = run.seq;
    }
    if (Array.isArray(run.messages)) {
      setMessages(run.messages);
    }
    setActiveTask(run.activeTask || null);
    setAgentMemory(run.agentMemory || null);
    if (run.taskStatus) {
      setTaskStatus(run.taskStatus);
      taskStatusRef.current = run.taskStatus;
    }
    const running = Boolean(run.isProcessing || run.status === 'running');
    setIsProcessing(running);
    isProcessingRef.current = running;
    setIsPlanning(Boolean(run.isPlanning));
    if (typeof run.directorEnabled === 'boolean') {
      setDirectorEnabled(run.directorEnabled);
    }
    setIsDirecting(Boolean(run.isDirecting || run.directorState?.isDirecting));
    if (run.directorState !== undefined) {
      setDirectorState(run.directorState || null);
    }
    setLastAction(run.lastAction || null);
    setModelInputInspector(run.modelInputInspector || null);
    setStreamingTurn(run.streamingTurn || null);
    setProcessingRetryStatus(run.processingRetryStatus || null);
  };

  const appendUniqueMessage = (msg: ChatMessage | undefined) => {
    if (!msg || !msg.id) return;
    setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
  };

  useEffect(() => {
    if (isSidebarView) {
      handleSwitchTarget('extension');
    }
    fetchBrowserState();
    fetchExtensionStatus();
    fetch('/api/llm/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.config) {
          setLlmConfig(d.config);
        }
      })
      .catch(() => {});

    let disposed = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSocketTimers = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const rejectPendingCommands = (reason: string) => {
      for (const [, pending] of pendingWsCommandsRef.current.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
      }
      pendingWsCommandsRef.current.clear();
    };

    const connectRunEvents = (runId: string) => {
      if (disposed) return;
      clearSocketTimers();
      if (agentWsRef.current) {
        try {
          agentWsRef.current.onopen = null;
          agentWsRef.current.onclose = null;
          agentWsRef.current.onerror = null;
          agentWsRef.current.onmessage = null;
          agentWsRef.current.close();
        } catch {}
        agentWsRef.current = null;
      }

      const afterSeq = lastSeqRef.current;
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}/ws/agent?runId=${encodeURIComponent(runId)}&afterSeq=${afterSeq}`;
      const ws = new WebSocket(wsUrl);
      agentWsRef.current = ws;

      ws.onopen = () => {
        if (disposed || agentWsRef.current !== ws) return;
        clearSocketTimers();
        const queued = pendingWsQueueRef.current.splice(0);
        for (const fn of queued) fn();
        heartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'ping' }));
            } catch {}
          }
        }, 15000);
      };

      ws.onmessage = (event: MessageEvent) => {
        if (disposed || agentWsRef.current !== ws) return;
        let evt: any = null;
        try {
          evt = JSON.parse(String(event.data || ''));
        } catch {
          return;
        }
        if (!evt || typeof evt.type !== 'string') return;
        if (evt.type === 'pong' || evt.type === 'ping') return;

        if (evt.type === 'ack') {
          if (evt.requestId && pendingWsCommandsRef.current.has(evt.requestId)) {
            const pending = pendingWsCommandsRef.current.get(evt.requestId)!;
            pendingWsCommandsRef.current.delete(evt.requestId);
            clearTimeout(pending.timer);
            pending.resolve(evt.run);
          }
          if (evt.run) applyRunSnapshot(evt.run);
          return;
        }

        if (evt.type === 'command_error') {
          if (evt.requestId && pendingWsCommandsRef.current.has(evt.requestId)) {
            const pending = pendingWsCommandsRef.current.get(evt.requestId)!;
            pendingWsCommandsRef.current.delete(evt.requestId);
            clearTimeout(pending.timer);
            pending.reject(new Error(evt.error || 'Command failed'));
          }
          return;
        }

        if (evt.type === 'snapshot') {
          if (evt.data) applyRunSnapshot(evt.data);
          return;
        }

        if (evt.type === 'message') {
          if (typeof evt.seq === 'number' && evt.seq <= lastSeqRef.current) return;
          if (typeof evt.seq === 'number') lastSeqRef.current = evt.seq;
          appendUniqueMessage(evt.data?.message);
          return;
        }

        if (evt.type === 'status') {
          if (typeof evt.seq === 'number' && evt.seq <= lastSeqRef.current) return;
          if (typeof evt.seq === 'number') lastSeqRef.current = evt.seq;
          const d = evt.data || {};
          if (d.taskStatus) {
            setTaskStatus(d.taskStatus);
            taskStatusRef.current = d.taskStatus;
          }
          const running = Boolean(d.isProcessing || d.status === 'running');
          setIsProcessing(running);
          isProcessingRef.current = running;
          if (d.isPlanning !== undefined) {
            setIsPlanning(Boolean(d.isPlanning));
          }
          if (typeof d.directorEnabled === 'boolean') {
            setDirectorEnabled(d.directorEnabled);
          }
          if (d.isDirecting !== undefined) {
            setIsDirecting(Boolean(d.isDirecting));
          }
          if (d.directorState !== undefined) {
            setDirectorState(d.directorState || null);
          }
          if (d.activeTask !== undefined) {
            setActiveTask(d.activeTask);
          }
          if (!running) {
            setIsPlanning(false);
            setIsDirecting(false);
            setStreamingTurn(null);
            setProcessingRetryStatus(null);
          }
          return;
        }

        if (evt.type === 'retry') {
          if (!evt.data) return;
          setStreamingTurn(null);
          setProcessingRetryStatus(evt.data);
          return;
        }

        if (evt.type === 'thinking') {
          const chunk = typeof evt.data?.text === 'string' ? evt.data.text : '';
          if (chunk) {
            setStreamingTurn((prev) => ({
              thinking: (prev?.thinking || '') + chunk,
              agentText: prev?.agentText || '',
            }));
          }
          return;
        }

        if (evt.type === 'agent_text') {
          const chunk = typeof evt.data?.text === 'string' ? evt.data.text : '';
          if (chunk) {
            setStreamingTurn((prev) => ({
              thinking: prev?.thinking || '',
              agentText: (prev?.agentText || '') + chunk,
            }));
          }
          return;
        }

        if (evt.type === 'streaming_sync') {
          if (!evt.data) return;
          setStreamingTurn(evt.data.streamingTurn || null);
          setProcessingRetryStatus(evt.data.processingRetryStatus || null);
          return;
        }

        if (evt.type === 'step_result') {
          if (typeof evt.seq === 'number' && evt.seq <= lastSeqRef.current) return;
          if (typeof evt.seq === 'number') lastSeqRef.current = evt.seq;
          const d = evt.data || {};
          setStreamingTurn(null);
          setProcessingRetryStatus(null);
          if (d.modelInputInspector) setModelInputInspector(d.modelInputInspector);
          if (d.activeTask !== undefined) setActiveTask(d.activeTask);
          if (d.agentMemory !== undefined) setAgentMemory(d.agentMemory);
          if (d.taskStatus) {
            setTaskStatus(d.taskStatus);
            taskStatusRef.current = d.taskStatus;
          }
          if (d.lastAction) setLastAction(d.lastAction);
          const running = Boolean(d.isProcessing);
          setIsProcessing(running);
          isProcessingRef.current = running;
          if (d.isPlanning !== undefined) setIsPlanning(Boolean(d.isPlanning));
          if (typeof d.directorEnabled === 'boolean') setDirectorEnabled(d.directorEnabled);
          if (d.isDirecting !== undefined) setIsDirecting(Boolean(d.isDirecting));
          if (d.directorState !== undefined) setDirectorState(d.directorState || null);
          appendUniqueMessage(d.message);

          if (d.browserState) {
            setRealBrowserState((prev) => ({
              ...d.browserState,
              screenshotBase64: d.browserState.screenshotBase64 || prev?.screenshotBase64 || '',
            }));
            if (
              d.isChromium &&
              !d.browserState.screenshotBase64 &&
              (!isScreencastConnectedRef.current || activeTargetRef.current === 'extension')
            ) {
              setTimeout(() => {
                refreshPreviewScreenshot();
              }, running ? 260 : 0);
            }
          } else if (!isScreencastConnectedRef.current || activeTargetRef.current === 'extension') {
            fetchBrowserState();
          }
          return;
        }

        if (evt.type === 'error' && evt.data) {
          if (typeof evt.seq === 'number' && evt.seq <= lastSeqRef.current) return;
          if (typeof evt.seq === 'number') lastSeqRef.current = evt.seq;
          setStreamingTurn(null);
          setProcessingRetryStatus(null);
          setIsProcessing(false);
          isProcessingRef.current = false;
          setTaskStatus('stop');
          taskStatusRef.current = 'stop';
          appendUniqueMessage(evt.data.message);
        }
      };

      const scheduleReconnect = () => {
        clearSocketTimers();
        if (agentWsRef.current === ws) {
          agentWsRef.current = null;
          rejectPendingCommands('WebSocket connection closed');
        }
        if (!disposed && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectRunEvents(runIdRef.current);
          }, 1500);
        }
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {}
      };

      ws.onclose = scheduleReconnect;
    };

    // Hydrate current server-side agent run and stream live events over bidirectional WS /ws/agent
    connectRunEvents('current');

    // Poll browser state periodically only in extension mode or when live screencast WS isn't connected
    const interval = setInterval(() => {
      if (
        !isProcessingRef.current &&
        !isLoadingBrowserRef.current &&
        taskStatusRef.current !== 'processing'
      ) {
        if (!isScreencastConnectedRef.current || activeTargetRef.current === 'extension') {
          fetchBrowserState();
        }
        fetchExtensionStatus();
      }
    }, 3500);

    return () => {
      disposed = true;
      clearInterval(interval);
      clearSocketTimers();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      rejectPendingCommands('Component unmounted');
      pendingWsQueueRef.current = [];
      if (agentWsRef.current) {
        try {
          agentWsRef.current.onclose = null;
          agentWsRef.current.close();
        } catch {}
        agentWsRef.current = null;
      }
    };
  }, []);

  // Execute direct manual browser operations (clicks, navigation, tabs)
  const handleBrowserAction = async (action: string, params: Record<string, any> = {}) => {
    setIsLoadingBrowser(true);
    try {
      const skipScreenshot =
        activeTargetRef.current !== 'extension' &&
        isScreencastConnectedRef.current &&
        ['navigate', 'open_tab', 'switch_tab', 'close_tab', 'go_back', 'go_forward'].includes(
          action
        );
      const res = await fetch('/api/firefox/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          ...params,
          ...(skipScreenshot ? { skipScreenshot: true } : {}),
        }),
      });
      const data = await res.json();
      if (data.state) {
        setRealBrowserState((prev) => {
          const sameView =
            prev &&
            prev.activeTabId === data.state.activeTabId &&
            prev.url === data.state.url;
          return {
            ...data.state,
            screenshotBase64:
              data.state.screenshotBase64 || (sameView ? prev?.screenshotBase64 || '' : ''),
          };
        });
      } else {
        await fetchBrowserState();
      }
    } catch (e) {
      console.error('Browser action failed:', e);
    } finally {
      setIsLoadingBrowser(false);
    }
  };

  const handleScreencastMeta = (meta: {
    url: string;
    title: string;
    activeTabId: string;
    tabs: any[];
  }) => {
    setRealBrowserState((prev) =>
      prev
        ? {
            ...prev,
            url: meta.url || prev.url,
            title: meta.title || prev.title,
            activeTabId: meta.activeTabId || prev.activeTabId,
            tabs: meta.tabs && meta.tabs.length > 0 ? meta.tabs : prev.tabs,
            screenshotBase64:
              meta.activeTabId && meta.activeTabId !== prev.activeTabId
                ? ''
                : prev.screenshotBase64,
          }
        : {
            activeTabId: meta.activeTabId || 'tab-1',
            tabs: meta.tabs || [],
            url: meta.url || '',
            title: meta.title || '',
            screenshotBase64: '',
            accessibilityTree: '',
            elementCount: 0,
          }
    );
  };

  const handleNavigate = (url: string) => handleBrowserAction('navigate', { url });
  const handleGoBack = () => handleBrowserAction('go_back');
  const handleGoForward = () => handleBrowserAction('go_forward');
  const handleOpenTab = (url?: string) =>
    handleBrowserAction('open_tab', { url: url || 'https://www.google.com' });
  const handleSwitchTab = (tabId: string) => handleBrowserAction('switch_tab', { tab_id: tabId });
  const handleCloseTab = (tabId: string) => handleBrowserAction('close_tab', { tab_id: tabId });
  const handleScroll = (direction: 'up' | 'down') =>
    handleBrowserAction('scroll', { direction, amount: 400 });
  const handleManualClickCanvas = (x: number, y: number) =>
    handleBrowserAction('mouse_click', { x, y });
  const handleKeyboardType = (text: string) => handleBrowserAction('keyboard_type', { text });
  const handleKeyboardPress = (key: string) => handleBrowserAction('keyboard_press', { key });
  const handleClearInput = () => handleBrowserAction('clear_input');

  const sendAgentWsCommand = (payload: Record<string, any>): Promise<any> => {
    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const dispatch = () => {
        const ws = agentWsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          reject(new Error('Agent WebSocket is not connected.'));
          return;
        }
        const timer = setTimeout(() => {
          pendingWsCommandsRef.current.delete(requestId);
          reject(new Error('Agent command timed out.'));
        }, 12000);
        pendingWsCommandsRef.current.set(requestId, { resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ ...payload, requestId }));
        } catch (err: any) {
          clearTimeout(timer);
          pendingWsCommandsRef.current.delete(requestId);
          reject(err instanceof Error ? err : new Error('Failed to send WebSocket command'));
        }
      };

      const ws = agentWsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        dispatch();
        return;
      }

      if (ws && ws.readyState === WebSocket.CONNECTING) {
        const waitTimer = setTimeout(() => {
          const idx = pendingWsQueueRef.current.indexOf(onReady);
          if (idx >= 0) pendingWsQueueRef.current.splice(idx, 1);
          reject(new Error('Agent WebSocket connection timed out.'));
        }, 4000);
        const onReady = () => {
          clearTimeout(waitTimer);
          dispatch();
        };
        pendingWsQueueRef.current.push(onReady);
        return;
      }

      reject(new Error('Agent WebSocket is disconnected. Reconnecting...'));
    });
  };

  // Send prompt to server-owned autonomous run via bidirectional WS /ws/agent
  const handleSendMessage = async (userPrompt: string) => {
    const trimmed = String(userPrompt || '').trim();
    if (!trimmed) return;
    try {
      const run = await sendAgentWsCommand({
        type: 'send_message',
        runId: runIdRef.current,
        prompt: trimmed,
        target: activeTargetRef.current,
        directorEnabled,
      });
      if (run) {
        applyRunSnapshot(run);
      }
    } catch (err: any) {
      console.error('Failed to send message to agent run:', err);
      appendUniqueMessage({
        id: `sys-${Date.now()}`,
        sender: 'agent',
        text: err?.message || 'Failed to reach the server to start this task.',
        timestamp: new Date().toISOString(),
      });
    }
  };

  const handleStopTask = async () => {
    try {
      const run = await sendAgentWsCommand({
        type: 'stop',
        runId: runIdRef.current,
      });
      if (run) applyRunSnapshot(run);
    } catch (err) {
      console.error('Failed to stop run:', err);
    }
  };

  const handlePauseTask = async () => {
    try {
      const run = await sendAgentWsCommand({
        type: 'pause',
        runId: runIdRef.current,
      });
      if (run) applyRunSnapshot(run);
    } catch (err) {
      console.error('Failed to pause run:', err);
    }
  };

  const handleResumeTask = async () => {
    try {
      const run = await sendAgentWsCommand({
        type: 'resume',
        runId: runIdRef.current,
        target: activeTargetRef.current,
      });
      if (run) applyRunSnapshot(run);
    } catch (err) {
      console.error('Failed to resume run:', err);
    }
  };

  const handleToggleDirector = async (enabled: boolean) => {
    setDirectorEnabled(enabled);
    try {
      const run = await sendAgentWsCommand({
        type: 'set_director_mode',
        runId: runIdRef.current,
        enabled,
      });
      if (run) applyRunSnapshot(run);
    } catch (err) {
      console.error('Failed to switch Director mode:', err);
    }
  };

  const handleResetWorkspace = async () => {
    try {
      const run = await sendAgentWsCommand({
        type: 'reset',
        runId: runIdRef.current,
      });
      if (run) applyRunSnapshot(run);
    } catch (err) {
      console.error('Failed to reset run:', err);
    }
    handleNavigate('https://www.google.com');
  };

  const handleResetBrowserSession = async () => {
    if (isResettingSession) return;
    setIsResettingSession(true);
    setIsLoadingBrowser(true);
    try {
      const res = await fetch('/api/browser/session/reset', {
        method: 'POST',
      });
      if (res.ok) {
        const data = await res.json();
        if (data.state) {
          setRealBrowserState(data.state);
        } else {
          await fetchBrowserState();
        }
      }
    } catch (e) {
      console.error('Failed to reset browser session:', e);
    } finally {
      setIsResettingSession(false);
      setIsLoadingBrowser(false);
    }
  };

  if (isSidebarView) {
    return (
      <div className="flex flex-col h-screen w-screen bg-[#0a0a0b] text-zinc-100 overflow-hidden font-sans select-text">
        <header className="h-11 border-b border-white/[0.08] bg-[#111113] px-3 flex items-center justify-between shrink-0 z-30">
          <div className="flex items-center gap-2 min-w-0">
            <Globe className="w-4 h-4 text-zinc-300 shrink-0" />
            <span className="font-semibold text-xs text-zinc-100 whitespace-nowrap">
              Browser Agent
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() =>
                handleSwitchTarget(activeTarget === 'extension' ? 'cloud' : 'extension')
              }
              className="px-2.5 py-1 rounded-md text-[11px] font-medium border border-white/[0.08] bg-[#18181b] hover:bg-zinc-800 text-zinc-200 transition-colors whitespace-nowrap"
              title="Switch between local Firefox tab and Chromium"
            >
              {activeTarget === 'extension' ? 'Firefox' : 'Chromium'}
            </button>

            <button
              onClick={handleResetWorkspace}
              className="p-1.5 rounded-md border border-white/[0.08] hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 transition-colors"
              title="Reset workspace"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          </div>
        </header>

        <div className="flex-1 overflow-hidden flex flex-col">
          <AgentChatWidget
            messages={messages}
            activeTask={activeTask}
            taskStatus={taskStatus}
            isProcessing={isProcessing}
            isPlanning={isPlanning}
            directorEnabled={directorEnabled}
            isDirecting={isDirecting}
            directorState={directorState}
            onToggleDirector={handleToggleDirector}
            processingRetryStatus={processingRetryStatus}
            streamingTurn={streamingTurn}
            onSendMessage={(prompt) => handleSendMessage(prompt)}
            onStopTask={handleStopTask}
            onPauseTask={handlePauseTask}
            onResumeTask={handleResumeTask}
            currentDomTokens={realBrowserState?.accessibilityTree?.length || 0}
            className="w-full h-full border-none"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-[#0a0a0b] font-sans text-zinc-100">
      {/* Minimalist Top Bar */}
      <header className="h-11 bg-[#111113] border-b border-white/[0.08] px-4 flex items-center justify-between gap-6 shrink-0 z-30 select-none">
        {/* Left: Clean Brand Wordmark */}
        <div className="flex items-center gap-2.5 shrink-0">
          <Globe className="w-4 h-4 text-zinc-200" />
          <span className="font-semibold text-sm tracking-tight text-zinc-100 whitespace-nowrap">
            Browser Agent
          </span>
        </div>

        {/* Center: Browser Target & Agent Engine Segmented Switches */}
        <div className="flex items-center gap-3 shrink-0">
          <div className="flex items-center bg-[#0a0a0b] p-0.5 rounded-lg border border-white/[0.08]">
            <button
              onClick={() => handleSwitchTarget('cloud')}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                activeTarget !== 'extension'
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Chromium
            </button>
            <button
              onClick={() => {
                if (isExtensionConnected) {
                  handleSwitchTarget('extension');
                } else {
                  setShowExtensionModal(true);
                }
              }}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeTarget === 'extension'
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <span>Firefox</span>
              {isExtensionConnected && (
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    activeTarget === 'extension' ? 'bg-emerald-600' : 'bg-emerald-500'
                  }`}
                />
              )}
            </button>
          </div>
        </div>

        {/* Right: Quiet Workspace Controls */}
        <div className="flex items-center gap-1.5 text-xs shrink-0">
          <button
            onClick={() => setShowModelModal(true)}
            className="px-2.5 py-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05] transition-colors flex items-center gap-1.5 whitespace-nowrap"
          >
            <span>Model</span>
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isModelConfigured ? 'bg-emerald-500' : 'bg-amber-500'
              }`}
            />
          </button>

          <button
            onClick={() => setShowProxyModal(true)}
            className="px-2.5 py-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05] transition-colors whitespace-nowrap"
          >
            Proxy
          </button>

          <button
            onClick={() => setShowExtensionModal(true)}
            className="px-2.5 py-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05] transition-colors whitespace-nowrap"
          >
            Extension
          </button>

          <button
            onClick={() => setShowBenchmarkPanel((prev) => !prev)}
            className={`px-2.5 py-1.5 rounded-md transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              showBenchmarkPanel
                ? 'bg-zinc-200 text-zinc-950 font-medium'
                : benchmarkRunProgress.running
                  ? 'text-sky-300 bg-sky-500/10 hover:bg-sky-500/20'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05]'
            }`}
          >
            <span>Benchmark</span>
            {benchmarkRunProgress.running && benchmarkRunProgress.total > 0 && (
              <span className="font-mono tabular-nums text-[11px]">
                {benchmarkRunProgress.finished}/{benchmarkRunProgress.total}
              </span>
            )}
          </button>

          <a
            href={typeof window !== 'undefined' ? window.location.href : '#'}
            target="_blank"
            rel="noopener noreferrer"
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05] transition-colors"
            title="Open in new tab"
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </a>

          <button
            onClick={handleResetWorkspace}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-zinc-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] transition-colors whitespace-nowrap ml-1"
            title="Reset workspace"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Reset</span>
          </button>
        </div>
      </header>

      {/* Main Split Layout */}
      <div className="flex-1 flex flex-col md:flex-row overflow-hidden relative">
        <div className="flex-1 flex flex-col h-full overflow-hidden bg-[#0a0a0b]">
          <ChromiumBrowser
            realBrowserState={realBrowserState}
            isLoadingBrowser={isLoadingBrowser}
            onNavigate={handleNavigate}
            onGoBack={handleGoBack}
            onGoForward={handleGoForward}
            onOpenTab={handleOpenTab}
            onSwitchTab={handleSwitchTab}
            onCloseTab={handleCloseTab}
            onRefresh={fetchBrowserState}
            onScroll={handleScroll}
            onManualClickCanvas={handleManualClickCanvas}
            onKeyboardType={handleKeyboardType}
            onKeyboardPress={handleKeyboardPress}
            onClearInput={handleClearInput}
            onScreencastMeta={handleScreencastMeta}
            onWsConnectionChange={(connected) => {
              isScreencastConnectedRef.current = connected;
            }}
            lastAction={lastAction}
            activeTarget={activeTarget}
            isExtensionConnected={isExtensionConnected}
            clientInfo={extensionClientInfo}
            onToggleTarget={handleSwitchTarget}
            onOpenExtensionModal={() => setShowExtensionModal(true)}
            onOpenProxyModal={() => setShowProxyModal(true)}
            onResetSession={handleResetBrowserSession}
            isResettingSession={isResettingSession}
          />
        </div>

        {showBenchmarkPanel ? (
          <BenchmarkPanel
            onClose={() => setShowBenchmarkPanel(false)}
            onStatusChange={setBenchmarkRunProgress}
          />
        ) : (
          <AgentChatWidget
            messages={messages}
            activeTask={activeTask}
            taskStatus={taskStatus}
            isProcessing={isProcessing}
            isPlanning={isPlanning}
            directorEnabled={directorEnabled}
            isDirecting={isDirecting}
            directorState={directorState}
            onToggleDirector={handleToggleDirector}
            processingRetryStatus={processingRetryStatus}
            streamingTurn={streamingTurn}
            onSendMessage={(prompt) => handleSendMessage(prompt)}
            onStopTask={handleStopTask}
            onPauseTask={handlePauseTask}
            onResumeTask={handleResumeTask}
            currentDomTokens={realBrowserState?.accessibilityTree?.length || 0}
          />
        )}
      </div>

      {/* Bottom Model Payload Inspector */}
      <ModelInputWindow inspectorData={modelInputInspector} />

      {/* Firefox Extension Bridge Modal */}
      {showExtensionModal && (
        <LocalBrowserModal
          isConnected={isExtensionConnected}
          activeTarget={activeTarget}
          clientInfo={extensionClientInfo}
          onSwitchTarget={handleSwitchTarget}
          onClose={() => setShowExtensionModal(false)}
        />
      )}

      {/* Proxy Manager Modal */}
      {showProxyModal && (
        <ProxyTunnelModal
          isOpen={showProxyModal}
          onClose={() => setShowProxyModal(false)}
          onProxyUpdated={fetchBrowserState}
        />
      )}

      {/* Model & Custom Endpoint Modal */}
      {showModelModal && (
        <ModelSettingsModal
          isOpen={showModelModal}
          initialConfig={llmConfig}
          onClose={() => setShowModelModal(false)}
          onConfigUpdated={(cfg) => setLlmConfig(cfg)}
        />
      )}
    </div>
  );
}
