/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, useEffect, useRef, useState } from 'react';
import { RealBrowserStateResponse } from './types/browser';
import { ChromiumBrowser } from './components/browser/ChromiumBrowser';

const StudioWorkbench = React.lazy(() => import('./components/StudioWorkbench'));

type UiShellMode = 'loading' | 'viewport' | 'studio' | 'unauthorized';

function ViewportOnlyBrowser() {
  const [realBrowserState, setRealBrowserState] = useState<RealBrowserStateResponse | null>(null);
  const [isLoadingBrowser, setIsLoadingBrowser] = useState<boolean>(false);
  const [activeTarget, setActiveTarget] = useState<'cloud' | 'extension'>('cloud');

  const isLoadingBrowserRef = useRef(isLoadingBrowser);
  isLoadingBrowserRef.current = isLoadingBrowser;

  const activeTargetRef = useRef(activeTarget);
  activeTargetRef.current = activeTarget;

  const isScreencastConnectedRef = useRef<boolean>(false);

  const fetchBrowserState = async (forceFresh: boolean = false) => {
    try {
      const url = forceFresh === true ? '/api/firefox/state?fresh=1' : '/api/firefox/state';
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setRealBrowserState(data);
          if (data.activeTarget) setActiveTarget(data.activeTarget);
        }
      }
    } catch (e) {
      console.warn('State fetch error:', e);
    }
  };

  useEffect(() => {
    fetchBrowserState();
    const interval = setInterval(() => {
      if (!isLoadingBrowserRef.current) {
        if (!isScreencastConnectedRef.current || activeTargetRef.current === 'extension') {
          fetchBrowserState();
        }
      }
    }, 3500);

    return () => clearInterval(interval);
  }, []);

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

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-[#0a0a0b] font-sans text-zinc-100">
      <ChromiumBrowser
        realBrowserState={realBrowserState}
        isLoadingBrowser={isLoadingBrowser}
        onNavigate={(url) => handleBrowserAction('navigate', { url })}
        onGoBack={() => handleBrowserAction('go_back')}
        onGoForward={() => handleBrowserAction('go_forward')}
        onOpenTab={(url) =>
          handleBrowserAction('open_tab', { url: url || 'https://www.google.com' })
        }
        onSwitchTab={(tabId) => handleBrowserAction('switch_tab', { tab_id: tabId })}
        onCloseTab={(tabId) => handleBrowserAction('close_tab', { tab_id: tabId })}
        onRefresh={fetchBrowserState}
        onScroll={(direction) => handleBrowserAction('scroll', { direction, amount: 400 })}
        onManualClickCanvas={(x, y) => handleBrowserAction('mouse_click', { x, y })}
        onKeyboardType={(text) => handleBrowserAction('keyboard_type', { text })}
        onKeyboardPress={(key) => handleBrowserAction('keyboard_press', { key })}
        onClearInput={() => handleBrowserAction('clear_input')}
        onScreencastMeta={handleScreencastMeta}
        onWsConnectionChange={(connected) => {
          isScreencastConnectedRef.current = connected;
        }}
        lastAction={null}
        activeTarget={activeTarget}
        hideDevTools={true}
      />
    </div>
  );
}

export default function App() {
  const [mode, setMode] = useState<UiShellMode>('loading');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/ui/config', { cache: 'no-store' })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 401 || res.status === 403) {
          setMode('unauthorized');
          return;
        }
        if (!res.ok) {
          setMode('viewport');
          return;
        }
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (data?.uiMode === 'studio' && data?.requireAuth === false) {
          setMode('studio');
        } else {
          setMode('viewport');
        }
      })
      .catch(() => {
        if (!cancelled) setMode('viewport');
      });

    return () => {
      cancelled = true;
    };
  }, []);

  if (mode === 'loading') {
    return <div className="h-screen w-screen bg-[#0a0a0b]" />;
  }

  if (mode === 'unauthorized') {
    return (
      <div className="h-screen w-screen bg-[#0a0a0b] text-zinc-300 flex items-center justify-center p-6 text-xs font-sans">
        <div className="rounded-xl border border-white/[0.08] bg-[#111113] px-5 py-4 max-w-sm text-center space-y-1.5">
          <div className="text-sm font-medium text-zinc-100">Session Authentication Required</div>
          <p className="text-zinc-400">
            Open this browser viewport from an authenticated Portal session.
          </p>
        </div>
      </div>
    );
  }

  if (mode === 'studio') {
    return (
      <Suspense fallback={<div className="h-screen w-screen bg-[#0a0a0b]" />}>
        <StudioWorkbench />
      </Suspense>
    );
  }

  return <ViewportOnlyBrowser />;
}
