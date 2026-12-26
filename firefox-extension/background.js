/**
 * AI Agent Firefox Background Script
 * Maintains communication with the AI Agent server, captures tab viewports, and drives browser automation.
 */

// Default local server URL (rewritten automatically when downloaded via /api/extension/download)
const DEFAULT_SERVER_URL = 'http://localhost:3000';

let serverUrl = DEFAULT_SERVER_URL;
let isConnected = false;
let isPolling = false;
let pollAbortController = null;

// Load stored server URL if configured
browser.storage.local.get(['serverUrl', 'autoConnect']).then((res) => {
  if (res.serverUrl) {
    serverUrl = res.serverUrl.replace(/\/+$/, '');
  } else {
    serverUrl = DEFAULT_SERVER_URL;
    browser.storage.local.set({ serverUrl: DEFAULT_SERVER_URL });
  }
  console.log('[Firefox Bridge] Initialized. Target server URL:', serverUrl);
  startPollingLoop();
});

// Strip X-Frame-Options and Content-Security-Policy on embedded sidebar frames
// This allows the Firefox sidebar to embed the cloud/local web app without "will not allow Firefox to display the page" errors
if (browser.webRequest && browser.webRequest.onHeadersReceived) {
  browser.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.type === 'sub_frame') {
        const blockedHeaders = [
          'x-frame-options',
          'content-security-policy',
          'x-content-security-policy',
          'frame-options',
        ];
        const responseHeaders = (details.responseHeaders || []).filter(
          (h) => !blockedHeaders.includes(h.name.toLowerCase())
        );
        return { responseHeaders };
      }
      return {};
    },
    { urls: ['<all_urls>'], types: ['sub_frame'] },
    ['blocking', 'responseHeaders']
  );
}

// Broadcast status to popup or storage
function updateStatus(connected, extra = '') {
  isConnected = connected;
  browser.storage.local.set({
    isConnected,
    lastSeen: Date.now(),
    statusText: connected ? 'Connected to AI Agent' : 'Connecting...',
    serverUrl,
  });
}

// Injects content script safely into active tab
async function ensureContentScript(tabId) {
  try {
    await browser.tabs.executeScript(tabId, { file: 'contentScript.js' });
  } catch (err) {
    console.warn('[Firefox Bridge] Content script injection notice:', err);
  }
}

// Get the active browser tab safely across windows and panels
async function getTargetTab() {
  let tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs || tabs.length === 0) {
    tabs = await browser.tabs.query({ active: true, currentWindow: true });
  }
  if (!tabs || tabs.length === 0) {
    tabs = await browser.tabs.query({ active: true });
  }
  if (!tabs || tabs.length === 0) {
    tabs = await browser.tabs.query({});
  }
  if (!tabs || tabs.length === 0) {
    const newTab = await browser.tabs.create({ url: 'https://www.google.com', active: true });
    return newTab;
  }
  return tabs[0];
}

async function waitForTabLoad(tabId, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      browser.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        setTimeout(finish, 250);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    browser.tabs.onUpdated.addListener(onUpdated);
  });
}

// Get full browser state (Screenshot + Accessibility Tree + Tabs)
async function getFullBrowserState() {
  const activeTab = await getTargetTab();
  if (!activeTab || !activeTab.id) {
    throw new Error('No active Firefox tab found.');
  }

  // 1. Capture tab screenshot for the target window
  let screenshotBase64 = '';
  try {
    screenshotBase64 = await browser.tabs.captureVisibleTab(activeTab.windowId ?? null, {
      format: 'jpeg',
      quality: 75,
    });
  } catch (e) {
    console.warn('[Firefox Bridge] Could not capture tab screenshot:', e);
  }

  // 2. Query all open tabs in current/focused window
  let allTabs = await browser.tabs.query({ windowId: activeTab.windowId });
  if (!allTabs || allTabs.length === 0) {
    allTabs = await browser.tabs.query({});
  }
  const formattedTabs = allTabs.map((t) => ({
    id: `tab-${t.id}`,
    title: t.title || 'Untitled Tab',
    url: t.url || '',
    isLoading: t.status === 'loading',
  }));

  // 3. Inject content script and extract interactive DOM
  let pageData = {
    elementCount: 0,
    accessibilityTree: '',
    focusedElement: null,
    rawHtmlLength: 0,
  };

  try {
    await ensureContentScript(activeTab.id);
    const resp = await browser.tabs.sendMessage(activeTab.id, { action: 'getPageData' });
    if (resp && resp.success) {
      pageData = resp;
    }
  } catch (e) {
    console.warn('[Firefox Bridge] DOM extraction fallback:', e);
  }

  return {
    activeTabId: `tab-${activeTab.id}`,
    tabs: formattedTabs,
    url: activeTab.url || '',
    title: activeTab.title || 'Untitled',
    screenshotBase64,
    cleanedHtml: '',
    accessibilityTree: pageData.accessibilityTree || `Active Tab: ${activeTab.title} (${activeTab.url})`,
    elementCount: pageData.elementCount || 0,
    rawHtmlLength: pageData.rawHtmlLength || 0,
    cleanedHtmlLength: 0,
    focusedElement: pageData.focusedElement,
    isLocalBrowser: true,
    clientName: 'Firefox on antiX Linux',
  };
}

function resolveSafeNavigationUrl(rawUrl) {
  let targetUrl = String(rawUrl || 'https://www.google.com').trim();
  if (!targetUrl) return 'https://www.google.com';
  const lower = targetUrl.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:')
  ) {
    throw new Error(`Blocked unsafe URL scheme in navigation: "${targetUrl.slice(0, 48)}"`);
  }
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    if (targetUrl.includes('.') && !targetUrl.includes(' ')) {
      targetUrl = `https://${targetUrl}`;
    } else {
      targetUrl = `https://www.google.com/search?q=${encodeURIComponent(targetUrl)}`;
    }
  }
  return targetUrl;
}

// Execute commands received from the AI Agent server
async function executeCommand(cmd) {
  const { action, params = {} } = cmd;

  if (action === 'getState') {
    return await getFullBrowserState();
  }

  const activeTab = await getTargetTab();
  if (!activeTab || !activeTab.id) {
    throw new Error('No active tab available for action');
  }

  if (action === 'navigate') {
    const targetUrl = resolveSafeNavigationUrl(params.url);
    const loadPromise = waitForTabLoad(activeTab.id, 4500);
    await browser.tabs.update(activeTab.id, { url: targetUrl });
    await loadPromise;
    return await getFullBrowserState();
  }

  if (action === 'open_tab') {
    const url = resolveSafeNavigationUrl(params.url);
    const createdTab = await browser.tabs.create({ url, active: true });
    if (createdTab && createdTab.id) {
      await waitForTabLoad(createdTab.id, 4500);
    } else {
      await new Promise((r) => setTimeout(r, 1000));
    }
    return await getFullBrowserState();
  }

  if (action === 'go_back' || action === 'go_forward') {
    const isBack = action === 'go_back';
    const tabApi = isBack ? browser.tabs.goBack : browser.tabs.goForward;
    if (typeof tabApi === 'function') {
      await tabApi.call(browser.tabs, activeTab.id);
      await waitForTabLoad(activeTab.id, 3000);
    } else {
      await ensureContentScript(activeTab.id);
      await browser.tabs.sendMessage(activeTab.id, { action, params: {} });
      await new Promise((r) => setTimeout(r, 450));
    }
    return await getFullBrowserState();
  }

  if (action === 'switch_tab' || action === 'close_tab') {
    const cleanRef = String(params.tab_id || '').trim().replace(/^\[+/, '').replace(/\]+$/, '').trim();
    const numericCandidate = parseInt(cleanRef.replace(/^tab-/i, ''), 10);
    const allTabs = await browser.tabs.query({});
    let targetTab = !isNaN(numericCandidate) ? allTabs.find((t) => t.id === numericCandidate) : null;
    if (!targetTab && cleanRef) {
      const lowerRef = cleanRef.toLowerCase();
      targetTab = allTabs.find(
        (t) =>
          `tab-${t.id}` === lowerRef ||
          (t.title || '').toLowerCase().includes(lowerRef) ||
          (t.url || '').toLowerCase().includes(lowerRef)
      );
    }
    if (!targetTab || !targetTab.id) {
      throw new Error(`Tab "${params.tab_id || ''}" not found among ${allTabs.length} open Firefox tabs.`);
    }
    if (action === 'switch_tab') {
      await browser.tabs.update(targetTab.id, { active: true });
      await new Promise((r) => setTimeout(r, 400));
    } else {
      if (allTabs.length <= 1) {
        throw new Error('Cannot close the last remaining Firefox tab.');
      }
      await browser.tabs.remove(targetTab.id);
      await new Promise((r) => setTimeout(r, 400));
    }
    return await getFullBrowserState();
  }

  // Interactive page actions dispatched to content script
  await ensureContentScript(activeTab.id);
  const actionRes = await browser.tabs.sendMessage(activeTab.id, { action, params });

  // Wait for any triggered navigation or DOM update before capturing fresh state
  if (action === 'click' || action === 'double_click' || action === 'press_key' || (action === 'type' && params.submit)) {
    await new Promise((r) => setTimeout(r, 350));
    const currentTab = await browser.tabs.get(activeTab.id).catch(() => null);
    if (currentTab && currentTab.status === 'loading') {
      await waitForTabLoad(activeTab.id, 3500);
    }
  } else {
    await new Promise((r) => setTimeout(r, 300));
  }

  const freshState = await getFullBrowserState();

  if (action === 'scroll') {
    if (actionRes && actionRes.lastScrollResult) {
      freshState.lastScrollResult = actionRes.lastScrollResult;
    }
    return freshState;
  }

  return {
    success: actionRes ? actionRes.success : true,
    message: actionRes?.message || `Executed ${action}`,
    state: freshState,
  };
}

// Long-polling loop with AI Agent server
async function startPollingLoop() {
  if (isPolling) return;
  isPolling = true;

  while (isPolling) {
    try {
      // 1. Send poll request
      pollAbortController = new AbortController();
      const res = await fetch(`${serverUrl}/api/extension/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          browserName: 'Firefox',
          browserVersion: navigator.userAgent,
          os: 'antiX Linux',
        }),
        signal: pollAbortController.signal,
      });

      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) {
        updateStatus(false);
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      updateStatus(true);
      const data = await res.json();

      if (data && data.command) {
        const cmd = data.command;
        console.log('[Firefox Bridge] Executing command:', cmd.action, cmd.id);

        try {
          const result = await executeCommand(cmd);
          await fetch(`${serverUrl}/api/extension/respond`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              commandId: cmd.id,
              result,
            }),
          });
        } catch (err) {
          console.error('[Firefox Bridge] Command execution error:', err);
          await fetch(`${serverUrl}/api/extension/respond`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              commandId: cmd.id,
              error: err.message,
            }),
          });
        }
      }
    } catch (e) {
      if (e.name !== 'AbortError') {
        updateStatus(false);
        // Wait before reconnecting
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
}

// Periodic Heartbeat to maintain active connection with server
setInterval(async () => {
  try {
    const activeTab = await getTargetTab().catch(() => null);
    const res = await fetch(`${serverUrl}/api/extension/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        browserName: 'Firefox',
        browserVersion: 'Desktop',
        os: 'antiX Linux',
        activeTabTitle: activeTab?.title || 'Firefox Active Tab',
        activeTabUrl: activeTab?.url || '',
      }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      updateStatus(true);
    } else {
      updateStatus(false);
    }
  } catch (err) {
    console.warn('[Firefox Bridge] Heartbeat notice: Could not reach', serverUrl);
  }
}, 12000);

// Toggle sidebar when extension toolbar icon is clicked
if (browser.browserAction && browser.browserAction.onClicked) {
  browser.browserAction.onClicked.addListener(async () => {
    try {
      if (browser.sidebarAction && typeof browser.sidebarAction.toggle === 'function') {
        await browser.sidebarAction.toggle();
      } else if (browser.sidebarAction && typeof browser.sidebarAction.open === 'function') {
        await browser.sidebarAction.open();
      }
    } catch (err) {
      console.warn('[Firefox Bridge] Could not toggle sidebar:', err);
    }
  });
}

// Messages from extension sidebar or popup
browser.runtime.onMessage.addListener((req, _sender, sendResponse) => {
  if (req.type === 'SET_SERVER_URL') {
    serverUrl = req.url.replace(/\/+$/, '');
    browser.storage.local.set({ serverUrl });
    if (pollAbortController) {
      try { pollAbortController.abort(); } catch (_) {}
    }
    isPolling = false;
    setTimeout(() => startPollingLoop(), 100);
    sendResponse({ success: true, serverUrl });
    return true;
  }

  if (req.type === 'GET_STATUS') {
    sendResponse({
      isConnected,
      serverUrl,
    });
    return true;
  }

  if (req.type === 'OPEN_SIDEBAR') {
    if (browser.sidebarAction && typeof browser.sidebarAction.open === 'function') {
      browser.sidebarAction.open().then(() => sendResponse({ success: true }));
    } else {
      sendResponse({ success: false });
    }
    return true;
  }

  if (req.type === 'GET_BROWSER_STATE') {
    getFullBrowserState()
      .then((state) => sendResponse({ success: true, state }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (req.type === 'EXECUTE_BROWSER_COMMAND') {
    executeCommand(req.command)
      .then((result) => sendResponse({ success: true, result }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }
});
