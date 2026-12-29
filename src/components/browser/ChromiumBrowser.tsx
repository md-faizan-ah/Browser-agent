import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  RotateCw,
  Home,
  Lock,
  Copy,
  Plus,
  X,
  Code2,
  ChevronUp,
  ChevronDown,
  Check,
  Globe,
  RefreshCw,
  Keyboard,
  CornerDownLeft,
  Delete,
  Trash2,
  Camera,
} from 'lucide-react';
import { BrowserAction, BrowserTab, RealBrowserStateResponse } from '../../types/browser';

interface ScreencastMeta {
  url: string;
  title: string;
  activeTabId: string;
  tabs: BrowserTab[];
}

interface Props {
  realBrowserState: RealBrowserStateResponse | null;
  isLoadingBrowser: boolean;
  onNavigate: (url: string) => void;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onOpenTab: (url?: string) => void;
  onSwitchTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onRefresh: (forceFresh?: boolean) => void | Promise<void>;
  onScroll: (direction: 'up' | 'down') => void;
  onManualClickCanvas: (x: number, y: number) => void;
  onKeyboardType?: (text: string) => void;
  onKeyboardPress?: (key: string) => void;
  onClearInput?: () => void;
  onScreencastMeta?: (meta: ScreencastMeta) => void;
  onWsConnectionChange?: (connected: boolean) => void;
  lastAction: BrowserAction | null;
  activeTarget?: 'cloud' | 'extension';
  isExtensionConnected?: boolean;
  clientInfo?: any;
  onToggleTarget?: (target: 'cloud' | 'extension') => void;
  onOpenExtensionModal?: () => void;
  onOpenProxyModal?: () => void;
  onResetSession?: () => void;
  isResettingSession?: boolean;
  hideDevTools?: boolean;
}

export const ChromiumBrowser: React.FC<Props> = ({
  realBrowserState,
  isLoadingBrowser,
  onNavigate,
  onGoBack,
  onGoForward,
  onOpenTab,
  onSwitchTab,
  onCloseTab,
  onRefresh,
  onScroll,
  onManualClickCanvas,
  onKeyboardType,
  onKeyboardPress,
  onClearInput,
  onScreencastMeta,
  onWsConnectionChange,
  lastAction,
  activeTarget,
  onResetSession,
  isResettingSession,
  hideDevTools = false,
}) => {
  const [urlInputValue, setUrlInputValue] = useState(
    realBrowserState?.url || 'https://www.google.com'
  );
  const [typeInputValue, setTypeInputValue] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedVtr, setCopiedVtr] = useState(false);
  const [capturingShot, setCapturingShot] = useState(false);
  const [shotDone, setShotDone] = useState(false);
  const [showKeyboardBar, setShowKeyboardBar] = useState(false);
  const [showDevDrawer, setShowDevDrawer] = useState(false);
  const [devTab, setDevTab] = useState<'overview' | 'dom' | 'action'>('overview');
  const [isRefreshingVtr, setIsRefreshingVtr] = useState(false);
  const [clickIndicator, setClickIndicator] = useState<{ x: number; y: number } | null>(null);
  const [agentCursor, setAgentCursor] = useState<{
    x: number;
    y: number;
    visible: boolean;
    pressing: boolean;
    ripple: { id: number; x: number; y: number; action: string } | null;
  }>({ x: 640, y: 400, visible: false, pressing: false, ripple: null });
  const [isViewportFocused, setIsViewportFocused] = useState(false);
  const [hasAnyFrame, setHasAnyFrame] = useState(false);

  const agentCursorFadeTimerRef = useRef<number | null>(null);
  const agentCursorRippleTimerRef = useRef<number | null>(null);
  const agentCursorRippleSeqRef = useRef(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const tabStripRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sseRef = useRef<EventSource | null>(null);
  const isWsOpenRef = useRef(false);
  const isLiveStreamActiveRef = useRef(false);
  const lastStreamFrameAtRef = useRef(0);
  const isOmniboxFocusedRef = useRef(false);
  const pointerDownButtonRef = useRef<'left' | 'middle' | 'right' | null>(null);
  const lastMoveSentAtRef = useRef(0);
  const httpInFlightRef = useRef(false);
  const httpBatchQueueRef = useRef<Array<Record<string, any>>>([]);
  const showDevDrawerRef = useRef(showDevDrawer);
  showDevDrawerRef.current = showDevDrawer;
  const vtrRefreshInFlightRef = useRef(false);
  const vtrRefreshQueuedRef = useRef(false);
  const vtrAutoRefreshTimerRef = useRef<number | null>(null);
  const lastMetaSigRef = useRef('');

  // Coalesced rendering queue (always draws only the newest incoming frame on rAF)
  const pendingFrameRef = useRef<ArrayBuffer | string | null>(null);
  const frameScheduledRef = useRef(false);
  const hasAnyFrameRef = useRef(false);

  // Micro-batched wheel & typing accumulators
  const wheelAccumRef = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const textBufferRef = useRef('');
  const textFlushTimerRef = useRef<number | null>(null);

  const onScreencastMetaRef = useRef(onScreencastMeta);
  onScreencastMetaRef.current = onScreencastMeta;
  const onWsConnectionChangeRef = useRef(onWsConnectionChange);
  onWsConnectionChangeRef.current = onWsConnectionChange;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const triggerVtrRefresh = useCallback(async (forceFresh: boolean = true) => {
    if (vtrRefreshInFlightRef.current) {
      vtrRefreshQueuedRef.current = true;
      return;
    }
    vtrRefreshInFlightRef.current = true;
    setIsRefreshingVtr(true);
    try {
      await Promise.resolve(onRefreshRef.current(forceFresh));
    } finally {
      vtrRefreshInFlightRef.current = false;
      setIsRefreshingVtr(false);
      if (vtrRefreshQueuedRef.current) {
        vtrRefreshQueuedRef.current = false;
        void triggerVtrRefresh(true);
      }
    }
  }, []);

  const scheduleDrawerVtrRefresh = useCallback(
    (delayMs: number = 180) => {
      if (!showDevDrawerRef.current) return;
      if (vtrAutoRefreshTimerRef.current !== null) {
        clearTimeout(vtrAutoRefreshTimerRef.current);
      }
      vtrAutoRefreshTimerRef.current = window.setTimeout(() => {
        vtrAutoRefreshTimerRef.current = null;
        if (showDevDrawerRef.current) {
          void triggerVtrRefresh(true);
        }
      }, delayMs);
    },
    [triggerVtrRefresh]
  );

  useEffect(() => {
    if (!showDevDrawer || hideDevTools) {
      if (vtrAutoRefreshTimerRef.current !== null) {
        clearTimeout(vtrAutoRefreshTimerRef.current);
        vtrAutoRefreshTimerRef.current = null;
      }
      return;
    }
    const timer = window.setInterval(() => {
      if (!vtrRefreshInFlightRef.current && !isLoadingBrowser) {
        void triggerVtrRefresh(true);
      }
    }, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [showDevDrawer, hideDevTools, isLoadingBrowser, triggerVtrRefresh]);

  const isCloudMode = activeTarget !== 'extension';

  useEffect(() => {
    if (realBrowserState?.url && !isOmniboxFocusedRef.current) {
      setUrlInputValue(realBrowserState.url);
    }
  }, [realBrowserState?.url]);

  const drawFrameSource = useCallback(async (src: ArrayBuffer | string) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const paintBlob = async (blob: Blob) => {
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        return;
      }
      const objUrl = URL.createObjectURL(blob);
      await new Promise<void>((resolve) => {
        const img = new Image();
        img.onload = () => {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          URL.revokeObjectURL(objUrl);
          resolve();
        };
        img.onerror = () => {
          URL.revokeObjectURL(objUrl);
          resolve();
        };
        img.src = objUrl;
      });
    };

    try {
      if (src instanceof ArrayBuffer) {
        await paintBlob(new Blob([src], { type: 'image/jpeg' }));
      } else {
        const commaIdx = src.indexOf(',');
        const b64 = src.startsWith('data:') && commaIdx >= 0 ? src.slice(commaIdx + 1) : src;
        try {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
          }
          await paintBlob(new Blob([bytes], { type: 'image/jpeg' }));
        } catch {
          const dataUrl = src.startsWith('data:') ? src : `data:image/jpeg;base64,${src}`;
          await new Promise<void>((resolve) => {
            const img = new Image();
            img.onload = () => {
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
              resolve();
            };
            img.onerror = () => resolve();
            img.src = dataUrl;
          });
        }
      }

      if (!hasAnyFrameRef.current) {
        hasAnyFrameRef.current = true;
        setHasAnyFrame(true);
      }
    } catch {}
  }, []);

  const scheduleFramePaint = useCallback(
    (src: ArrayBuffer | string) => {
      pendingFrameRef.current = src;
      if (frameScheduledRef.current) return;
      frameScheduledRef.current = true;
      requestAnimationFrame(() => {
        frameScheduledRef.current = false;
        const latest = pendingFrameRef.current;
        pendingFrameRef.current = null;
        if (latest) {
          void drawFrameSource(latest);
        }
      });
    },
    [drawFrameSource]
  );

  // Paint realBrowserState.screenshotBase64 whenever live WS/SSE frames haven't arrived recently
  useEffect(() => {
    if (!isCloudMode) return;
    const b64 = realBrowserState?.screenshotBase64;
    if (!b64) return;
    if (isLiveStreamActiveRef.current && Date.now() - lastStreamFrameAtRef.current < 1500) {
      return;
    }
    scheduleFramePaint(b64);
  }, [isCloudMode, realBrowserState?.screenshotBase64, scheduleFramePaint]);

  // Live CDP Screencast connection in Cloud Chromium mode (WebSocket primary + automatic SSE fallback)
  useEffect(() => {
    if (!isCloudMode) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (sseRef.current) {
        sseRef.current.close();
        sseRef.current = null;
      }
      isWsOpenRef.current = false;
      isLiveStreamActiveRef.current = false;
      onWsConnectionChangeRef.current?.(false);
      return;
    }

    let disposed = false;
    let reconnectDelay = 300;
    let reconnectTimer: number | null = null;
    let sseReconnectTimer: number | null = null;
    let keepaliveTimer: number | null = null;
    let connectTimeoutTimer: number | null = null;
    let wsFailuresWithoutOpen = 0;

    const hideAgentCursor = () => {
      if (agentCursorFadeTimerRef.current !== null) {
        clearTimeout(agentCursorFadeTimerRef.current);
        agentCursorFadeTimerRef.current = null;
      }
      if (agentCursorRippleTimerRef.current !== null) {
        clearTimeout(agentCursorRippleTimerRef.current);
        agentCursorRippleTimerRef.current = null;
      }
      setAgentCursor((prev) => (prev.visible || prev.ripple ? { ...prev, visible: false, pressing: false, ripple: null } : prev));
    };

    const handleAgentPointerPayload = (msg: any) => {
      if (!msg || !Number.isFinite(msg.x) || !Number.isFinite(msg.y)) return;
      const x = Math.max(0, Math.min(1279, Math.round(msg.x)));
      const y = Math.max(0, Math.min(799, Math.round(msg.y)));
      const action = typeof msg.action === 'string' ? msg.action : 'move';
      const pressing = action === 'drag_start' || action === 'drag_move';
      const wantsRipple =
        action === 'click' || action === 'dblclick' || action === 'right_click' || action === 'hover';

      let nextRipple: { id: number; x: number; y: number; action: string } | null = null;
      if (wantsRipple) {
        agentCursorRippleSeqRef.current += 1;
        nextRipple = { id: agentCursorRippleSeqRef.current, x, y, action };
        if (agentCursorRippleTimerRef.current !== null) {
          clearTimeout(agentCursorRippleTimerRef.current);
        }
        agentCursorRippleTimerRef.current = window.setTimeout(() => {
          agentCursorRippleTimerRef.current = null;
          setAgentCursor((prev) => ({ ...prev, ripple: null }));
        }, 560);
      }

      if (agentCursorFadeTimerRef.current !== null) {
        clearTimeout(agentCursorFadeTimerRef.current);
      }
      agentCursorFadeTimerRef.current = window.setTimeout(() => {
        agentCursorFadeTimerRef.current = null;
        setAgentCursor((prev) => ({ ...prev, visible: false, pressing: false }));
      }, 3800);

      setAgentCursor((prev) => ({
        x,
        y,
        visible: true,
        pressing,
        ripple: nextRipple ?? prev.ripple,
      }));
    };

    const handleMetaPayload = (msg: any) => {
      if (!msg) return;
      if (msg.url && !isOmniboxFocusedRef.current) {
        setUrlInputValue(msg.url);
      }
      onScreencastMetaRef.current?.({
        url: msg.url || '',
        title: msg.title || '',
        activeTabId: msg.activeTabId || 'tab-1',
        tabs: Array.isArray(msg.tabs) ? msg.tabs : [],
      });
      const metaSig = `${msg.activeTabId || ''}|${msg.url || ''}|${msg.title || ''}`;
      if (metaSig !== lastMetaSigRef.current) {
        lastMetaSigRef.current = metaSig;
        if (showDevDrawerRef.current) {
          scheduleDrawerVtrRefresh(140);
        }
      }
    };

    const connectSseFallback = () => {
      if (disposed || sseRef.current) return;
      const es = new EventSource('/api/chromium/screencast-sse');
      sseRef.current = es;

      es.onopen = () => {
        if (disposed) {
          es.close();
          return;
        }
        isLiveStreamActiveRef.current = true;
        onWsConnectionChangeRef.current?.(true);
      };

      es.addEventListener('frame', (evt: MessageEvent) => {
        if (typeof evt.data === 'string' && evt.data.length > 0) {
          lastStreamFrameAtRef.current = Date.now();
          isLiveStreamActiveRef.current = true;
          scheduleFramePaint(evt.data);
        }
      });

      es.addEventListener('meta', (evt: MessageEvent) => {
        try {
          handleMetaPayload(JSON.parse(evt.data));
        } catch {}
      });

      es.addEventListener('agent_pointer', (evt: MessageEvent) => {
        try {
          handleAgentPointerPayload(JSON.parse(evt.data));
        } catch {}
      });

      es.onerror = () => {
        isLiveStreamActiveRef.current = false;
        onWsConnectionChangeRef.current?.(false);
        if (!disposed && es.readyState === EventSource.CLOSED) {
          try {
            es.close();
          } catch {}
          if (sseRef.current === es) {
            sseRef.current = null;
          }
          if (sseReconnectTimer === null) {
            sseReconnectTimer = window.setTimeout(() => {
              sseReconnectTimer = null;
              connectSseFallback();
            }, 1000);
          }
        }
      };
    };

    const connectWs = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/screencast`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      let everOpened = false;

      if (connectTimeoutTimer !== null) clearTimeout(connectTimeoutTimer);
      connectTimeoutTimer = window.setTimeout(() => {
        connectTimeoutTimer = null;
        if (!disposed && ws.readyState === WebSocket.CONNECTING) {
          connectSseFallback();
        }
      }, 1200);

      ws.onopen = () => {
        if (connectTimeoutTimer !== null) {
          clearTimeout(connectTimeoutTimer);
          connectTimeoutTimer = null;
        }
        if (disposed) {
          ws.close();
          return;
        }
        everOpened = true;
        wsFailuresWithoutOpen = 0;
        isWsOpenRef.current = true;
        isLiveStreamActiveRef.current = true;
        reconnectDelay = 300;
        if (sseRef.current) {
          sseRef.current.close();
          sseRef.current = null;
        }
        onWsConnectionChangeRef.current?.(true);
        keepaliveTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };

      ws.onmessage = (evt) => {
        if (evt.data instanceof ArrayBuffer) {
          lastStreamFrameAtRef.current = Date.now();
          scheduleFramePaint(evt.data);
          return;
        }
        if (typeof evt.data === 'string') {
          try {
            const msg = JSON.parse(evt.data);
            if (msg?.type === 'meta') {
              handleMetaPayload(msg);
            } else if (msg?.type === 'agent_pointer') {
              handleAgentPointerPayload(msg);
            }
          } catch {}
        }
      };

      ws.onclose = () => {
        if (connectTimeoutTimer !== null) {
          clearTimeout(connectTimeoutTimer);
          connectTimeoutTimer = null;
        }
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        isWsOpenRef.current = false;
        if (!everOpened) {
          wsFailuresWithoutOpen++;
        }
        if (!sseRef.current) {
          isLiveStreamActiveRef.current = false;
          onWsConnectionChangeRef.current?.(false);
        }
        if (disposed) return;

        // Immediately engage SSE fallback so proxy restrictions or transient drops never stall frames
        connectSseFallback();

        if (wsFailuresWithoutOpen >= 2) {
          return;
        }

        reconnectTimer = window.setTimeout(connectWs, everOpened ? 1500 : reconnectDelay);
        reconnectDelay = Math.min(3000, reconnectDelay * 2);
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {}
      };
    };

    // Short 30ms defer avoids React StrictMode mount/unmount throwing transient WS abort warnings
    const startTimer = window.setTimeout(connectWs, 30);

    return () => {
      disposed = true;
      clearTimeout(startTimer);
      if (connectTimeoutTimer !== null) clearTimeout(connectTimeoutTimer);
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      if (sseReconnectTimer !== null) clearTimeout(sseReconnectTimer);
      if (keepaliveTimer !== null) clearInterval(keepaliveTimer);
      if (wheelTimerRef.current !== null) clearTimeout(wheelTimerRef.current);
      if (textFlushTimerRef.current !== null) clearTimeout(textFlushTimerRef.current);
      hideAgentCursor();
      isWsOpenRef.current = false;
      isLiveStreamActiveRef.current = false;
      onWsConnectionChangeRef.current?.(false);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {}
        wsRef.current = null;
      }
      if (sseRef.current) {
        try {
          sseRef.current.close();
        } catch {}
        sseRef.current = null;
      }
    };
  }, [isCloudMode, scheduleFramePaint]);

  const flushHttpBatch = useCallback(() => {
    if (httpInFlightRef.current || httpBatchQueueRef.current.length === 0) return;
    const events = httpBatchQueueRef.current.splice(0);
    const hasMutatingEvent = events.some((ev) => ev?.type && ev.type !== 'mouse_move');
    const body = events.length === 1 ? events[0] : { type: 'batch', events };
    httpInFlightRef.current = true;
    fetch('/api/chromium/input', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
      .catch(() => {})
      .finally(() => {
        httpInFlightRef.current = false;
        if (httpBatchQueueRef.current.length > 0) {
          flushHttpBatch();
        } else if (hasMutatingEvent && showDevDrawerRef.current) {
          scheduleDrawerVtrRefresh(180);
        }
      });
  }, [scheduleDrawerVtrRefresh]);

  const sendCloudInput = useCallback(
    (payload: Record<string, any>): boolean => {
      if (!isCloudMode) return false;
      const shouldRefreshVtr =
        showDevDrawerRef.current &&
        payload.type !== 'mouse_move' &&
        payload.type !== 'mouse_down';
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(payload));
          if (shouldRefreshVtr) {
            scheduleDrawerVtrRefresh(payload.type === 'wheel' ? 220 : 180);
          }
          return true;
        } catch {}
      }

      // Coalesced HTTP fallback: keeps at most 1 POST in flight and merges queued moves/wheel/text
      const queue = httpBatchQueueRef.current;
      const last = queue[queue.length - 1];
      if (payload.type === 'mouse_move' && last?.type === 'mouse_move') {
        last.x = payload.x;
        last.y = payload.y;
      } else if (payload.type === 'wheel' && last?.type === 'wheel') {
        last.x = payload.x;
        last.y = payload.y;
        last.deltaX = (last.deltaX || 0) + (payload.deltaX || 0);
        last.deltaY = (last.deltaY || 0) + (payload.deltaY || 0);
      } else if (payload.type === 'insert_text' && last?.type === 'insert_text') {
        last.text = `${last.text || ''}${payload.text || ''}`;
      } else {
        queue.push({ ...payload });
      }
      flushHttpBatch();
      return true;
    },
    [flushHttpBatch, isCloudMode, scheduleDrawerVtrRefresh]
  );

  const flushBufferedText = useCallback(() => {
    if (textFlushTimerRef.current !== null) {
      clearTimeout(textFlushTimerRef.current);
      textFlushTimerRef.current = null;
    }
    const text = textBufferRef.current;
    if (!text) return;
    textBufferRef.current = '';
    if (!sendCloudInput({ type: 'insert_text', text })) {
      onKeyboardType?.(text);
    }
  }, [onKeyboardType, sendCloudInput]);

  const getCanvasCoords = (clientX: number, clientY: number) => {
    const el = canvasRef.current;
    if (!el) return { x: 640, y: 400, relX: 0, relY: 0 };
    const rect = el.getBoundingClientRect();
    const scaleX = 1280 / Math.max(1, rect.width);
    const scaleY = 800 / Math.max(1, rect.height);
    const x = Math.max(0, Math.min(1279, Math.round((clientX - rect.left) * scaleX)));
    const y = Math.max(0, Math.min(799, Math.round((clientY - rect.top) * scaleY)));
    return { x, y, relX: clientX - rect.left, relY: clientY - rect.top };
  };

  // Native non-passive wheel listener attached to the entire viewport box so scrolling works everywhere over the browser frame
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !isCloudMode) return;

    const handleNativeWheel = (e: WheelEvent) => {
      e.preventDefault();

      const scale = e.deltaMode === 1 ? 36 : e.deltaMode === 2 ? 600 : 1;
      const dx = e.deltaX * scale;
      const dy = e.deltaY * scale;
      const canvas = canvasRef.current;
      const rect = canvas ? canvas.getBoundingClientRect() : viewport.getBoundingClientRect();
      const x = Math.max(0, Math.min(1279, Math.round(((e.clientX - rect.left) / Math.max(1, rect.width)) * 1280)));
      const y = Math.max(0, Math.min(799, Math.round(((e.clientY - rect.top) / Math.max(1, rect.height)) * 800)));

      if (wheelAccumRef.current) {
        wheelAccumRef.current.x = x;
        wheelAccumRef.current.y = y;
        wheelAccumRef.current.dx += dx;
        wheelAccumRef.current.dy += dy;
      } else {
        wheelAccumRef.current = { x, y, dx, dy };
      }

      if (wheelTimerRef.current === null) {
        wheelTimerRef.current = window.setTimeout(() => {
          wheelTimerRef.current = null;
          const acc = wheelAccumRef.current;
          wheelAccumRef.current = null;
          if (!acc) return;
          sendCloudInput({
            type: 'wheel',
            x: acc.x,
            y: acc.y,
            deltaX: Math.round(acc.dx),
            deltaY: Math.round(acc.dy),
          });
        }, 12);
      }
    };

    viewport.addEventListener('wheel', handleNativeWheel, { passive: false });
    return () => {
      viewport.removeEventListener('wheel', handleNativeWheel);
    };
  }, [isCloudMode, sendCloudInput]);

  // Global mouseup safety: if user drags outside canvas and releases, never leave Chromium mouse stuck pressed
  useEffect(() => {
    if (!isCloudMode) return;
    const handleWindowMouseUp = (e: MouseEvent) => {
      const activeBtn = pointerDownButtonRef.current;
      if (!activeBtn) return;
      pointerDownButtonRef.current = null;
      const { x, y } = getCanvasCoords(e.clientX, e.clientY);
      sendCloudInput({
        type: 'mouse_up',
        x,
        y,
        button: activeBtn,
        clickCount: Math.max(1, Math.min(3, e.detail || 1)),
      });
    };
    window.addEventListener('mouseup', handleWindowMouseUp);
    return () => {
      window.removeEventListener('mouseup', handleWindowMouseUp);
    };
  }, [isCloudMode, sendCloudInput]);

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInputValue.trim()) return;
    isOmniboxFocusedRef.current = false;
    onNavigate(urlInputValue.trim());
    viewportRef.current?.focus({ preventScroll: true });
  };

  const copyTextWithFallback = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    }
  };

  const handleCopyUrl = async () => {
    await copyTextWithFallback(realBrowserState?.url || '');
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 1500);
  };

  const handleCopyVtr = async () => {
    const tree = realBrowserState?.accessibilityTree || '';
    if (!tree) return;
    await copyTextWithFallback(tree);
    setCopiedVtr(true);
    setTimeout(() => setCopiedVtr(false), 1800);
  };

  const handleTakeScreenshot = async () => {
    if (capturingShot) return;
    setCapturingShot(true);
    try {
      let pngBlob: Blob | null = null;
      if (isCloudMode && canvasRef.current && hasAnyFrameRef.current) {
        pngBlob = await new Promise<Blob | null>((resolve) =>
          canvasRef.current?.toBlob((b) => resolve(b), 'image/png')
        );
      }

      if (!pngBlob) {
        let shotSrc = realBrowserState?.screenshotBase64 || '';
        if (isCloudMode) {
          try {
            const res = await fetch('/api/chromium/screenshot');
            if (res.ok) {
              const data = await res.json();
              if (data?.success && data.screenshotBase64) {
                shotSrc = data.screenshotBase64;
              }
            }
          } catch {}
        }
        if (shotSrc) {
          const dataUrl = shotSrc.startsWith('data:') ? shotSrc : `data:image/jpeg;base64,${shotSrc}`;
          pngBlob = await new Promise<Blob | null>((resolve) => {
            const img = new Image();
            img.onload = () => {
              const offscreen = document.createElement('canvas');
              offscreen.width = img.naturalWidth || 1280;
              offscreen.height = img.naturalHeight || 800;
              const octx = offscreen.getContext('2d');
              if (!octx) {
                resolve(null);
                return;
              }
              octx.drawImage(img, 0, 0, offscreen.width, offscreen.height);
              offscreen.toBlob((b) => resolve(b), 'image/png');
            };
            img.onerror = () => resolve(null);
            img.src = dataUrl;
          });
        }
      }

      if (pngBlob) {
        // Best-effort copy PNG to clipboard so user can paste directly into a VLM
        try {
          if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
          }
        } catch {}

        // Trigger clean PNG download so it works reliably even in sandboxed iframes
        const dlUrl = URL.createObjectURL(pngBlob);
        const link = document.createElement('a');
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        link.href = dlUrl;
        link.download = `browser-screenshot-${ts}.png`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);

        setShotDone(true);
        setTimeout(() => setShotDone(false), 1800);
      }
    } finally {
      setCapturingShot(false);
    }
  };

  const mapMouseButton = (btnNum: number): 'left' | 'middle' | 'right' => {
    if (btnNum === 2) return 'right';
    if (btnNum === 1) return 'middle';
    return 'left';
  };

  const handleCanvasMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { x, y, relX, relY } = getCanvasCoords(e.clientX, e.clientY);
    viewportRef.current?.focus({ preventScroll: true });
    setIsViewportFocused(true);

    // Human took the mouse: hide the agent cursor immediately so it never gets in the way
    if (agentCursorFadeTimerRef.current !== null) {
      clearTimeout(agentCursorFadeTimerRef.current);
      agentCursorFadeTimerRef.current = null;
    }
    if (agentCursorRippleTimerRef.current !== null) {
      clearTimeout(agentCursorRippleTimerRef.current);
      agentCursorRippleTimerRef.current = null;
    }
    setAgentCursor((prev) =>
      prev.visible || prev.ripple ? { ...prev, visible: false, pressing: false, ripple: null } : prev
    );

    if (e.button === 0) {
      setClickIndicator({ x: relX, y: relY });
      setTimeout(() => setClickIndicator(null), 500);
    }

    const button = mapMouseButton(e.button);
    if (isCloudMode) {
      pointerDownButtonRef.current = button;
      sendCloudInput({
        type: 'mouse_down',
        x,
        y,
        button,
        clickCount: Math.max(1, Math.min(3, e.detail || 1)),
      });
    } else if (e.button === 0) {
      onManualClickCanvas(x, y);
    }
  };

  const handleCanvasMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!isCloudMode) return;
    // Only stream hover moves over WS (or while dragging over HTTP) to keep HTTP fallback lean
    if (!isWsOpenRef.current && !pointerDownButtonRef.current) return;
    const now = performance.now();
    const minInterval = pointerDownButtonRef.current ? 18 : 38;
    if (now - lastMoveSentAtRef.current < minInterval) return;
    lastMoveSentAtRef.current = now;
    const { x, y } = getCanvasCoords(e.clientX, e.clientY);
    sendCloudInput({ type: 'mouse_move', x, y });
  };

  const handleCanvasMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!isCloudMode || !pointerDownButtonRef.current) return;
    const button = pointerDownButtonRef.current;
    pointerDownButtonRef.current = null;
    const { x, y } = getCanvasCoords(e.clientX, e.clientY);
    sendCloudInput({
      type: 'mouse_up',
      x,
      y,
      button,
      clickCount: Math.max(1, Math.min(3, e.detail || 1)),
    });
  };

  const handleFallbackImgClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const rect = img.getBoundingClientRect();
    const scaleX = 1280 / Math.max(1, rect.width);
    const scaleY = 800 / Math.max(1, rect.height);
    const x = Math.max(0, Math.min(1280, Math.round((e.clientX - rect.left) * scaleX)));
    const y = Math.max(0, Math.min(800, Math.round((e.clientY - rect.top) * scaleY)));

    setAgentCursor((prev) =>
      prev.visible || prev.ripple ? { ...prev, visible: false, pressing: false, ripple: null } : prev
    );
    setClickIndicator({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    setTimeout(() => setClickIndicator(null), 500);

    onManualClickCanvas(x, y);
    viewportRef.current?.focus();
    setIsViewportFocused(true);
  };

  const handleViewportPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return;
    }
    const pasted = e.clipboardData?.getData('text/plain');
    if (!pasted) return;
    e.preventDefault();
    flushBufferedText();
    if (!sendCloudInput({ type: 'insert_text', text: pasted })) {
      onKeyboardType?.(pasted);
    }
  };

  const handleViewportKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return;
    }

    // Handle Ctrl/Cmd shortcuts cleanly (Ctrl+A, Ctrl+C, Ctrl+X, Ctrl+Z, etc.), leaving Ctrl/Cmd+V for onPaste
    if (e.ctrlKey || e.metaKey) {
      const lowerKey = e.key.toLowerCase();
      if (lowerKey === 'v') {
        return;
      }
      if (['a', 'c', 'x', 'z', 'y'].includes(lowerKey)) {
        e.preventDefault();
        flushBufferedText();
        const combo = `Control+${lowerKey}`;
        if (!sendCloudInput({ type: 'key_press', key: combo })) {
          onKeyboardPress?.(combo);
        }
        return;
      }
    }

    const specialKeys = [
      'Tab',
      'Enter',
      'Backspace',
      'Delete',
      'Escape',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Home',
      'End',
      'PageUp',
      'PageDown',
    ];
    if (specialKeys.includes(e.key)) {
      e.preventDefault();
      flushBufferedText();
      if (!sendCloudInput({ type: 'key_press', key: e.key })) {
        onKeyboardPress?.(e.key);
      }
      return;
    }

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (isCloudMode) {
        textBufferRef.current += e.key;
        if (textFlushTimerRef.current === null) {
          textFlushTimerRef.current = window.setTimeout(flushBufferedText, 16);
        }
      } else {
        onKeyboardType?.(e.key);
      }
    }
  };

  const handleQuickTypeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!typeInputValue) return;
    if (!sendCloudInput({ type: 'insert_text', text: typeInputValue })) {
      onKeyboardType?.(typeInputValue);
    }
    setTypeInputValue('');
  };

  const handleQuickKeyPress = (key: string) => {
    if (!sendCloudInput({ type: 'key_press', key })) {
      onKeyboardPress?.(key);
    }
  };

  const handleQuickClear = () => {
    if (!sendCloudInput({ type: 'clear_input' })) {
      onClearInput?.();
    }
  };

  const handleToolbarScroll = (direction: 'up' | 'down') => {
    if (isCloudMode) {
      sendCloudInput({
        type: 'wheel',
        x: 640,
        y: 400,
        deltaX: 0,
        deltaY: direction === 'up' ? -420 : 420,
      });
      return;
    }
    onScroll(direction);
  };

  const tabs = realBrowserState?.tabs || [
    {
      id: 'tab-1',
      title: 'Google',
      url: realBrowserState?.url || 'https://www.google.com',
    },
  ];
  const activeTabId = realBrowserState?.activeTabId || 'tab-1';

  // Keep the active/newly-opened tab visible inside the horizontal tab strip
  useEffect(() => {
    const strip = tabStripRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector(`[data-tab-id="${activeTabId}"]`) as HTMLElement | null;
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [activeTabId, tabs.length]);

  const showLoadingOverlay = isCloudMode ? !hasAnyFrame && !realBrowserState?.screenshotBase64 : !realBrowserState?.screenshotBase64;

  return (
    <div className="flex-1 flex flex-col h-full bg-[#0a0a0b] text-zinc-100 overflow-hidden select-none">
      {/* 1. Minimal Tab Strip (Tabs scroll smoothly while New Tab button stays pinned) */}
      <div className="h-9 bg-[#0a0a0b] border-b border-white/[0.08] px-2 flex items-end gap-1">
        <div
          ref={tabStripRef}
          className="flex-1 min-w-0 h-full flex items-end gap-1 overflow-x-auto no-scrollbar"
        >
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                data-tab-id={tab.id}
                onClick={() => onSwitchTab(tab.id)}
                className={`group flex items-center gap-2 px-3 py-1.5 rounded-t-md text-xs cursor-pointer transition-colors max-w-[200px] min-w-[96px] shrink-0 ${
                  isActive
                    ? 'bg-[#161619] text-zinc-100 border-t border-x border-white/[0.1]'
                    : 'text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.03]'
                }`}
              >
                <span className="truncate flex-1">{tab.title || tab.url}</span>
                {tabs.length > 1 && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                    className="opacity-0 group-hover:opacity-100 hover:bg-white/[0.08] p-0.5 rounded text-zinc-400 hover:text-white transition-opacity"
                    title="Close tab"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <button
          onClick={() => onOpenTab('https://www.google.com')}
          className="p-1.5 mb-0.5 text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] rounded-md transition-colors shrink-0"
          title="New tab (Google)"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 2. Clean Address & Navigation Toolbar */}
      <div className="h-11 bg-[#111113] border-b border-white/[0.08] px-3 flex items-center gap-2">
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            onClick={() => (onGoBack ? onGoBack() : onNavigate(realBrowserState?.url || ''))}
            className="p-1.5 rounded-md hover:bg-white/[0.06] text-zinc-400 hover:text-zinc-100 transition-colors"
            title="Back"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => (onGoForward ? onGoForward() : onNavigate(realBrowserState?.url || ''))}
            className="p-1.5 rounded-md hover:bg-white/[0.06] text-zinc-400 hover:text-zinc-100 transition-colors"
            title="Forward"
          >
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => void triggerVtrRefresh(true)}
            className="p-1.5 rounded-md hover:bg-white/[0.06] text-zinc-400 hover:text-zinc-100 transition-colors"
            title="Reload state"
          >
            <RotateCw className={`w-3.5 h-3.5 ${isLoadingBrowser ? 'animate-spin text-zinc-100' : ''}`} />
          </button>
          <button
            onClick={() => onNavigate('https://www.google.com')}
            className="p-1.5 rounded-md hover:bg-white/[0.06] text-zinc-400 hover:text-zinc-100 transition-colors"
            title="Home (Google)"
          >
            <Home className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Omnibox */}
        <form onSubmit={handleUrlSubmit} className="flex-1 max-w-3xl relative flex items-center">
          <div className="absolute left-3 flex items-center text-zinc-500">
            {urlInputValue.startsWith('https://') ? (
              <Lock className="w-3 h-3 text-zinc-400" />
            ) : (
              <Globe className="w-3 h-3" />
            )}
          </div>

          <input
            type="text"
            value={urlInputValue}
            onFocus={() => {
              isOmniboxFocusedRef.current = true;
            }}
            onBlur={() => {
              isOmniboxFocusedRef.current = false;
            }}
            onChange={(e) => setUrlInputValue(e.target.value)}
            className="w-full bg-[#0a0a0b] border border-white/[0.08] hover:border-white/[0.14] focus:border-white/[0.28] rounded-lg py-1.5 pl-8 pr-9 text-xs text-zinc-100 font-mono transition-colors outline-none"
            placeholder="Enter URL or search..."
          />

          <button
            type="button"
            onClick={handleCopyUrl}
            className="absolute right-2 p-1 text-zinc-500 hover:text-zinc-200 rounded transition-colors"
            title="Copy URL"
          >
            {copiedUrl ? <Check className="w-3 h-3 text-zinc-100" /> : <Copy className="w-3 h-3" />}
          </button>
        </form>

        {/* Quiet Utility Controls */}
        <div className="flex items-center gap-1 ml-auto shrink-0">
          <button
            onClick={() => handleToolbarScroll('up')}
            className="p-1.5 rounded-md hover:bg-white/[0.06] text-zinc-400 hover:text-zinc-100 transition-colors"
            title="Scroll up"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => handleToolbarScroll('down')}
            className="p-1.5 rounded-md hover:bg-white/[0.06] text-zinc-400 hover:text-zinc-100 transition-colors"
            title="Scroll down"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-4 bg-white/[0.08] mx-1" />

          <button
            onClick={() => setShowKeyboardBar(!showKeyboardBar)}
            className={`p-1.5 rounded-md transition-colors ${
              showKeyboardBar
                ? 'bg-zinc-100 text-zinc-950'
                : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]'
            }`}
            title="Toggle quick keyboard bar"
          >
            <Keyboard className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void handleTakeScreenshot()}
            disabled={capturingShot || showLoadingOverlay}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 ${
              shotDone
                ? 'bg-zinc-100 text-zinc-950'
                : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]'
            }`}
            title="Capture & download PNG screenshot (and copy to clipboard)"
          >
            {shotDone ? <Check className="w-3.5 h-3.5" /> : <Camera className={`w-3.5 h-3.5 ${capturingShot ? 'animate-pulse' : ''}`} />}
            <span className="hidden lg:inline">{shotDone ? 'Saved' : 'Screenshot'}</span>
          </button>

          {!hideDevTools && (
            <button
              onClick={() => {
                const next = !showDevDrawer;
                setShowDevDrawer(next);
                if (next) void triggerVtrRefresh(true);
              }}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                showDevDrawer
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]'
              }`}
              title="Toggle Viewport Text Renderer (VTR) inspector"
            >
              <Code2 className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">VTR</span>
            </button>
          )}

          {activeTarget !== 'extension' && onResetSession && (
            <button
              onClick={onResetSession}
              disabled={Boolean(isResettingSession)}
              className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-40 transition-colors whitespace-nowrap"
              title="Clear saved cookies & browser profile for a brand-new session"
            >
              <Trash2 className={`w-3.5 h-3.5 ${isResettingSession ? 'animate-pulse' : ''}`} />
              <span className="hidden xl:inline">{isResettingSession ? 'Clearing...' : 'Clear Session'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Optional Quick Keyboard Bar (Collapsed by default for clean viewport) */}
      {showKeyboardBar && (
        <div className="bg-[#111113] border-b border-white/[0.08] px-3 py-1.5 flex flex-wrap items-center gap-2 text-xs">
          <form onSubmit={handleQuickTypeSubmit} className="flex-1 min-w-[220px] flex items-center gap-1.5">
            <input
              type="text"
              value={typeInputValue}
              onChange={(e) => setTypeInputValue(e.target.value)}
              placeholder={
                realBrowserState?.focusedElement?.isInput
                  ? `Type into ${realBrowserState.focusedElement.placeholder || realBrowserState.focusedElement.tagName}...`
                  : 'Click a field in the browser, then type here...'
              }
              className="flex-1 bg-[#0a0a0b] border border-white/[0.08] focus:border-white/[0.25] rounded-md px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none"
            />
            <button
              type="submit"
              disabled={!typeInputValue}
              className="px-2.5 py-1 bg-zinc-100 hover:bg-white disabled:opacity-30 text-zinc-950 rounded-md font-medium text-xs flex items-center gap-1 shrink-0 transition-colors"
            >
              <span>Type</span>
              <CornerDownLeft className="w-3 h-3" />
            </button>
          </form>

          <div className="flex items-center gap-1 font-mono text-[11px]">
            <button
              onClick={() => handleQuickKeyPress('Tab')}
              className="px-2 py-1 rounded-md bg-[#18181b] hover:bg-zinc-800 border border-white/[0.08] text-zinc-300 transition-colors"
            >
              Tab
            </button>
            <button
              onClick={() => handleQuickKeyPress('Enter')}
              className="px-2 py-1 rounded-md bg-[#18181b] hover:bg-zinc-800 border border-white/[0.08] text-zinc-300 transition-colors"
            >
              Enter
            </button>
            <button
              onClick={() => handleQuickKeyPress('Backspace')}
              className="p-1.5 rounded-md bg-[#18181b] hover:bg-zinc-800 border border-white/[0.08] text-zinc-300 transition-colors"
              title="Backspace"
            >
              <Delete className="w-3 h-3" />
            </button>
            {(onClearInput || isCloudMode) && (
              <button
                onClick={handleQuickClear}
                className="px-2 py-1 rounded-md bg-[#18181b] hover:bg-zinc-800 border border-white/[0.08] text-zinc-400 hover:text-zinc-200 transition-colors"
              >
                Clear
              </button>
            )}
          </div>
        </div>
      )}

      {/* 3. Main Browser Viewport (Container-query 16:10 scaling guarantees full viewport visibility with zero clipping) */}
      <div className="flex-1 min-h-0 relative bg-[#0a0a0b] overflow-hidden p-2.5 flex flex-col">
        <div
          ref={viewportRef}
          tabIndex={0}
          onKeyDown={handleViewportKeyDown}
          onPaste={handleViewportPaste}
          onFocus={() => setIsViewportFocused(true)}
          onBlur={() => {
            setIsViewportFocused(false);
            flushBufferedText();
          }}
          className="flex-1 min-h-0 w-full h-full relative [container-type:size] flex items-center justify-center overflow-hidden outline-none"
          title="Click, scroll, or type directly on the live page"
        >
          <div
            className={`relative w-[min(100cqw,calc(100cqh*1.6))] h-[min(100cqh,calc(100cqw/1.6))] border rounded-lg overflow-hidden bg-black transition-colors flex items-center justify-center ${
              isViewportFocused ? 'border-white/[0.22]' : 'border-white/[0.08]'
            }`}
          >
            {isCloudMode ? (
              <canvas
                ref={canvasRef}
                width={1280}
                height={800}
                onMouseDown={handleCanvasMouseDown}
                onMouseMove={handleCanvasMouseMove}
                onMouseUp={handleCanvasMouseUp}
                onContextMenu={(e) => e.preventDefault()}
                className="w-full h-full cursor-crosshair block select-none"
              />
            ) : realBrowserState?.screenshotBase64 ? (
              <img
                src={realBrowserState.screenshotBase64}
                alt="Live browser viewport"
                className="w-full h-full object-contain cursor-crosshair block select-none"
                onClick={handleFallbackImgClick}
              />
            ) : null}

            {showLoadingOverlay && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-zinc-500 bg-[#0a0a0b] p-8 text-center z-10">
                <RefreshCw className="w-5 h-5 text-zinc-300 animate-spin" />
                <p className="text-xs text-zinc-400">Starting browser...</p>
              </div>
            )}

            {isCloudMode && agentCursor.ripple && (
              <div
                key={agentCursor.ripple.id}
                className={`absolute rounded-full pointer-events-none z-20 ${
                  agentCursor.ripple.action === 'dblclick'
                    ? 'w-7 h-7 -ml-3.5 -mt-3.5 border-2 border-white/90 bg-white/20 animate-ping'
                    : agentCursor.ripple.action === 'right_click'
                      ? 'w-6 h-6 -ml-3 -mt-3 border border-dashed border-white/90 bg-white/10 animate-ping'
                      : agentCursor.ripple.action === 'hover'
                        ? 'w-5 h-5 -ml-2.5 -mt-2.5 border border-white/50 bg-white/10'
                        : 'w-6 h-6 -ml-3 -mt-3 border border-white/90 bg-white/20 animate-ping'
                }`}
                style={{
                  left: `${(agentCursor.ripple.x / 1280) * 100}%`,
                  top: `${(agentCursor.ripple.y / 800) * 100}%`,
                }}
              />
            )}

            {isCloudMode && (
              <div
                aria-hidden="true"
                className={`absolute -ml-[3px] -mt-[2px] pointer-events-none select-none z-30 origin-top-left transition-[left,top,opacity,transform] ${
                  agentCursor.pressing
                    ? 'duration-75 ease-linear scale-90'
                    : 'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] scale-100'
                } ${agentCursor.visible ? 'opacity-100' : 'opacity-0'}`}
                style={{
                  left: `${(agentCursor.x / 1280) * 100}%`,
                  top: `${(agentCursor.y / 800) * 100}%`,
                }}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  className="drop-shadow-[0_1px_3px_rgba(0,0,0,0.65)]"
                >
                  <path
                    d="M4 2.5L20 11.2L12.6 13.1L9.5 20.5L4 2.5Z"
                    fill="#fafafa"
                    stroke="#09090b"
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
            )}

            {clickIndicator && (
              <div
                className="absolute w-5 h-5 -ml-2.5 -mt-2.5 rounded-full border border-white bg-white/25 animate-ping pointer-events-none z-30"
                style={{ left: clickIndicator.x, top: clickIndicator.y }}
              />
            )}

            {lastAction && (
              <div className="absolute bottom-2.5 left-2.5 bg-[#111113]/90 backdrop-blur-md border border-white/[0.1] rounded-md px-2.5 py-1 flex items-center gap-2 text-[11px] font-mono pointer-events-none z-20 text-zinc-300">
                <span className="text-zinc-100 font-medium">{lastAction.type}</span>
                {lastAction.target && <span className="text-zinc-400">{lastAction.target}</span>}
                {lastAction.summary && (
                  <span className="text-zinc-500 max-w-[260px] truncate">{lastAction.summary}</span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* 4. Clean Slide-up DOM Drawer */}
        {!hideDevTools && showDevDrawer && (
          <div className="absolute inset-x-0 bottom-0 max-h-[55%] h-64 bg-[#111113] border-t border-white/[0.1] flex flex-col z-20">
            <div className="h-9 flex items-center justify-between px-4 border-b border-white/[0.08] text-xs">
              <div className="flex items-center gap-4">
                <button
                  onClick={() => setDevTab('overview')}
                  className={`py-2 text-xs font-medium border-b-2 transition-colors ${
                    devTab === 'overview'
                      ? 'text-zinc-100 border-zinc-100'
                      : 'text-zinc-500 border-transparent hover:text-zinc-300'
                  }`}
                >
                  Overview
                </button>
                <button
                  onClick={() => {
                    setDevTab('dom');
                    void triggerVtrRefresh(true);
                  }}
                  className={`py-2 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
                    devTab === 'dom'
                      ? 'text-zinc-100 border-zinc-100'
                      : 'text-zinc-500 border-transparent hover:text-zinc-300'
                  }`}
                >
                  <span>VTR ({realBrowserState?.elementCount || 0})</span>
                  {isRefreshingVtr && (
                    <RefreshCw className="w-3 h-3 text-zinc-400 animate-spin" />
                  )}
                </button>
                <button
                  onClick={() => setDevTab('action')}
                  className={`py-2 text-xs font-medium border-b-2 transition-colors ${
                    devTab === 'action'
                      ? 'text-zinc-100 border-zinc-100'
                      : 'text-zinc-500 border-transparent hover:text-zinc-300'
                  }`}
                >
                  Last Action
                </button>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void triggerVtrRefresh(true)}
                  disabled={isRefreshingVtr}
                  className="p-1 rounded hover:bg-white/[0.06] text-zinc-400 hover:text-white disabled:opacity-50 transition-colors"
                  title="Refresh VTR snapshot now"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingVtr ? 'animate-spin text-zinc-100' : ''}`} />
                </button>
                {devTab === 'dom' && (
                  <button
                    type="button"
                    onClick={() => void handleCopyVtr()}
                    disabled={!realBrowserState?.accessibilityTree}
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 ${
                      copiedVtr
                        ? 'bg-zinc-100 text-zinc-950 border-zinc-100'
                        : 'bg-[#0a0a0b] text-zinc-300 hover:text-white border-white/[0.1] hover:bg-white/[0.06]'
                    }`}
                    title="Copy indented VTR hierarchy to clipboard"
                  >
                    {copiedVtr ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedVtr ? 'Copied' : 'Copy VTR'}</span>
                  </button>
                )}
                <button
                  onClick={() => setShowDevDrawer(false)}
                  className="text-zinc-400 hover:text-white p-1 rounded hover:bg-white/[0.06] transition-colors"
                  title="Close drawer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto p-4 text-xs">
              {devTab === 'overview' && (
                <div className="grid grid-cols-3 gap-4 max-w-2xl">
                  <div className="p-3 rounded-lg bg-[#0a0a0b] border border-white/[0.08]">
                    <div className="text-[11px] text-zinc-500">VTR Output Size</div>
                    <div className="text-sm font-mono tabular-nums font-medium text-zinc-100 mt-1">
                      {(realBrowserState?.accessibilityTree?.length || 0).toLocaleString()} chars
                    </div>
                  </div>
                  <div className="p-3 rounded-lg bg-[#0a0a0b] border border-white/[0.08]">
                    <div className="text-[11px] text-zinc-500">Indexed Elements</div>
                    <div className="text-sm font-mono tabular-nums font-medium text-zinc-100 mt-1">
                      {realBrowserState?.elementCount || 0}
                    </div>
                  </div>
                  <div className="p-3 rounded-lg bg-[#0a0a0b] border border-white/[0.08]">
                    <div className="text-[11px] text-zinc-500">Focused Node</div>
                    <div className="text-sm font-mono font-medium text-zinc-100 mt-1 truncate">
                      {realBrowserState?.focusedElement?.tagName || 'none'}
                    </div>
                  </div>
                </div>
              )}

              {devTab === 'dom' && (
                <pre className="font-mono text-[11px] text-zinc-300 whitespace-pre-wrap leading-relaxed select-text">
                  {realBrowserState?.accessibilityTree || 'No VTR render available.'}
                </pre>
              )}

              {devTab === 'action' && (
                <div className="font-mono text-xs text-zinc-300">
                  {lastAction ? (
                    <pre className="p-3 rounded-lg bg-[#0a0a0b] border border-white/[0.08] whitespace-pre-wrap">
                      {JSON.stringify(lastAction, null, 2)}
                    </pre>
                  ) : (
                    <span className="text-zinc-500">No actions executed yet.</span>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
