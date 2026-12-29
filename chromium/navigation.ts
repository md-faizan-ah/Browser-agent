import fs from 'fs';
import path from 'path';
import type { Page } from 'patchright';
import type { ChromiumRuntime, ProxyTunnelConfig, RealBrowserState } from './types.ts';
import { resolveUrlFromRef, waitForDomReady } from './cdpHelpers.ts';

export async function fastGotoAndReady(
  runtime: ChromiumRuntime,
  page: Page,
  url: string,
  commitTimeoutMs: number = 15000,
  readyWaitCapMs: number = 700
): Promise<void> {
  await runtime.ensurePageStealth(page).catch(() => {});
  const resp = await page.goto(url, { waitUntil: 'commit', timeout: commitTimeoutMs });
  if (resp) {
    try {
      const finalUrl = resp.url() || url;
      runtime.lastNavStatusByPage.set(page, { url: finalUrl, status: resp.status() });
      runtime.recordObservedUrl(finalUrl);
    } catch {}
  }
  await waitForDomReady(page, readyWaitCapMs);
}

export function isCheckpointBounceUrl(rawUrl: string): boolean {
  return /\/checkpoint\b|\/errors\/validateCaptcha|\/ap\/cvf\b|\/challenge-platform\b/i.test(String(rawUrl || ''));
}

export async function performGoBackWithCheckpointSkip(
  page: {
    url: () => string;
    goBack: (opts?: { waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle'; timeout?: number }) => Promise<any>;
  },
  waitAfterHop: () => Promise<void> = async () => {}
): Promise<void> {
  const startUrl = page.url();
  const firstResp = await page.goBack({ waitUntil: 'commit', timeout: 12000 });
  await waitAfterHop();
  let currentUrl = page.url();
  if (!firstResp && currentUrl === startUrl) return;

  for (let hop = 0; hop < 2 && isCheckpointBounceUrl(currentUrl); hop++) {
    const stuckUrl = currentUrl;
    const nextResp = await page.goBack({ waitUntil: 'commit', timeout: 10000 }).catch(() => null);
    await waitAfterHop();
    const afterHopUrl = page.url();
    if (!nextResp && afterHopUrl === stuckUrl) break;
    currentUrl = afterHopUrl;
  }
}

export function goBack(
  runtime: ChromiumRuntime,
  options?: { skipScreenshot?: boolean }
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    try {
      await performGoBackWithCheckpointSkip(page, () => waitForDomReady(page, 600));
    } catch (err: any) {
      console.warn('GoBack notice:', err?.message || err);
    }
    void runtime.emitScreencastSnapshot(page);
    void runtime.broadcastMetaNow();
    return runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
  });
}

export function goForward(
  runtime: ChromiumRuntime,
  options?: { skipScreenshot?: boolean }
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    try {
      await page.goForward({ waitUntil: 'commit', timeout: 12000 });
      await waitForDomReady(page, 600);
    } catch (err: any) {
      console.warn('GoForward notice:', err?.message || err);
    }
    void runtime.emitScreencastSnapshot(page);
    void runtime.broadcastMetaNow();
    return runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
  });
}

export function navigate(
  runtime: ChromiumRuntime,
  url: string,
  options?: { skipScreenshot?: boolean }
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    let formatted = url.trim();

    const resolvedFromMap = resolveUrlFromRef(runtime.linkMap, formatted);
    if (resolvedFromMap) {
      formatted = resolvedFromMap;
    } else if (/^#?(?:L|el-)\d+$/i.test(formatted.replace(/^\[+|\]+$/g, ''))) {
      throw new Error(`Element ref "${formatted}" has no navigable href URL in the current viewport. Use click("${formatted.replace(/^\[+|\]+$/g, '')}") instead.`);
    }

    if (!formatted.startsWith('http://') && !formatted.startsWith('https://')) {
      if (formatted.includes('.') && !formatted.includes(' ')) {
        formatted = `https://${formatted}`;
      } else {
        formatted = `https://duckduckgo.com/?q=${encodeURIComponent(formatted)}`;
      }
    }

    try {
      await fastGotoAndReady(runtime, page, formatted, 18000, 700);
    } catch (err: any) {
      console.warn('Navigation notice:', err.message);
    }

    void runtime.emitScreencastSnapshot(page);
    void runtime.broadcastMetaNow();
    return runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
  });
}

export function openTab(
  runtime: ChromiumRuntime,
  url: string = 'https://www.google.com',
  options?: { skipScreenshot?: boolean }
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    if (!runtime.context) throw new Error('Context not initialized');

    let formatted = (url || 'https://www.google.com').trim();
    const resolvedFromMap = resolveUrlFromRef(runtime.linkMap, formatted);
    if (resolvedFromMap) {
      formatted = resolvedFromMap;
    } else if (/^#?(?:L|el-)\d+$/i.test(formatted.replace(/^\[+|\]+$/g, ''))) {
      throw new Error(`Element ref "${formatted}" has no navigable href URL in the current viewport. Use click("${formatted.replace(/^\[+|\]+$/g, '')}") instead.`);
    }

    const newPage = await runtime.context.newPage();
    const assignedId = runtime.registerPage(newPage);
    runtime.activePageId = assignedId;
    runtime.clearScreencastBuffer();
    void runtime.broadcastMetaNow();
    await runtime.ensurePageStealth(newPage);
    await newPage.bringToFront().catch(() => {});
    await runtime.syncScreencastTarget();

    if (!formatted.startsWith('http://') && !formatted.startsWith('https://')) {
      if (formatted.includes('.') && !formatted.includes(' ')) {
        formatted = `https://${formatted}`;
      } else {
        formatted = `https://duckduckgo.com/?q=${encodeURIComponent(formatted)}`;
      }
    }

    await fastGotoAndReady(runtime, newPage, formatted, 15000, 650).catch(() => {});
    void runtime.emitScreencastSnapshot(newPage);
    void runtime.broadcastMetaNow();
    return runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
  });
}

export async function resolveTabId(runtime: ChromiumRuntime, rawInput: string): Promise<string | null> {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;

  const clean = raw
    .replace(/^\[+/, '')
    .replace(/\]+$/, '')
    .replace(/^tab_id\s*=\s*["']?/i, '')
    .replace(/["']$/, '')
    .trim();
  if (!clean) return null;

  if (runtime.pages.has(clean)) return clean;

  const lower = clean.toLowerCase();
  for (const id of runtime.pages.keys()) {
    if (id.toLowerCase() === lower) return id;
  }

  if (/^\d+$/.test(clean)) {
    const asTabId = `tab-${clean}`;
    if (runtime.pages.has(asTabId)) return asTabId;
    const idx = Number(clean) - 1;
    const allIds = Array.from(runtime.pages.keys());
    if (idx >= 0 && idx < allIds.length) return allIds[idx];
  }

  let bestId: string | null = null;
  let bestScore = 0;
  const tokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);

  for (const [id, page] of runtime.pages.entries()) {
    if (page.isClosed()) continue;
    const urlRaw = page.url() || '';
    const cached = runtime.pageTitleCache.get(page);
    const title = (
      cached && cached.url === urlRaw
        ? cached.title
        : await Promise.race([
            page.title().catch(() => ''),
            new Promise<string>((resolve) => setTimeout(() => resolve(''), 120)),
          ])
    ).toLowerCase();
    const url = urlRaw.toLowerCase();
    const hay = `${title} ${url}`;
    if (!hay.trim()) continue;
    if (hay.includes(lower)) {
      return id;
    }
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestId = id;
    }
  }

  return bestScore > 0 ? bestId : null;
}

export function switchTab(
  runtime: ChromiumRuntime,
  tabId: string,
  options?: { skipScreenshot?: boolean }
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    await runtime.syncPages();
    const resolvedId = await resolveTabId(runtime, tabId);
    if (!resolvedId || !runtime.pages.has(resolvedId)) {
      const openSummary = Array.from(runtime.pages.keys()).join(', ') || 'none';
      throw new Error(`Tab "${tabId}" not found. Open tabs: ${openSummary}`);
    }
    runtime.activePageId = resolvedId;
    runtime.clearScreencastBuffer();
    const page = runtime.pages.get(resolvedId)!;
    await page.bringToFront().catch(() => {});
    await runtime.syncScreencastTarget();
    void runtime.emitScreencastSnapshot(page);
    void runtime.broadcastMetaNow();
    await page.waitForTimeout(20).catch(() => {});
    return runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
  });
}

export function closeTab(
  runtime: ChromiumRuntime,
  tabId: string,
  options?: { skipScreenshot?: boolean }
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    await runtime.syncPages();
    const resolvedId = await resolveTabId(runtime, tabId);
    if (!resolvedId || !runtime.pages.has(resolvedId)) {
      const openSummary = Array.from(runtime.pages.keys()).join(', ') || 'none';
      throw new Error(`Tab "${tabId}" not found to close. Open tabs: ${openSummary}`);
    }
    if (runtime.pages.size <= 1) {
      throw new Error('Cannot close the last remaining browser tab.');
    }
    const page = runtime.pages.get(resolvedId)!;
    runtime.pages.delete(resolvedId);
    if (runtime.activePageId === resolvedId) {
      const remaining = Array.from(runtime.pages.keys());
      runtime.activePageId = remaining[remaining.length - 1];
      runtime.clearScreencastBuffer();
      const activeP = runtime.pages.get(runtime.activePageId);
      if (activeP && !activeP.isClosed()) {
        await activeP.bringToFront().catch(() => {});
      }
    }
    await page.close().catch(() => {});
    await runtime.syncScreencastTarget();
    const activeP = runtime.pages.get(runtime.activePageId);
    if (activeP && !activeP.isClosed()) {
      void runtime.emitScreencastSnapshot(activeP);
    }
    void runtime.broadcastMetaNow();
    return runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
  });
}

export function getProxyConfig(runtime: ChromiumRuntime): ProxyTunnelConfig {
  return { ...runtime.proxyConfig };
}

export async function checkEgressIp(runtime: ChromiumRuntime): Promise<any> {
  await runtime.init();
  const testPage = await runtime.context!.newPage();
  try {
    await testPage.goto('http://ip-api.com/json', { timeout: 10000, waitUntil: 'domcontentloaded' });
    const bodyText = await testPage.innerText('body');
    const data = JSON.parse(bodyText);
    await testPage.close();
    return data;
  } catch (err: any) {
    try {
      await testPage.close();
    } catch (_) {}
    throw err;
  }
}

export function setProxyConfig(
  runtime: ChromiumRuntime,
  config: ProxyTunnelConfig
): Promise<{ success: boolean; ipInfo?: any; error?: string }> {
  return runtime.enqueueBrowserOp(async () => {
    runtime.proxyConfig = {
      enabled: Boolean(config.enabled),
      server: (config.server || '').trim(),
      username: (config.username || '').trim(),
      password: (config.password || '').trim(),
    };

    let previousUrl = '';
    try {
      const current = runtime.pages.get(runtime.activePageId);
      if (current && !current.isClosed()) {
        previousUrl = current.url();
      }
    } catch {}

    const recreateContext = async (targetUrl: string) => {
      if (runtime.context) {
        try {
          await runtime.context.close();
        } catch (_) {}
        runtime.context = null;
        runtime.pages.clear();
        runtime.activePageId = 'tab-1';
        runtime.tabCounter = 0;
      }
      await runtime.init();
      if (targetUrl && targetUrl.startsWith('http') && !targetUrl.includes('www.google.com')) {
        const active = await runtime.getActivePage().catch(() => null);
        if (active) {
          await active.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        }
      }
    };

    if (runtime.context) {
      await recreateContext(previousUrl);
    } else {
      await runtime.init();
    }

    try {
      const ipInfo = await checkEgressIp(runtime);
      const detectedTz = typeof ipInfo?.timezone === 'string' ? ipInfo.timezone.trim() : '';
      if (detectedTz) {
        const cacheKey = runtime.proxyConfig.enabled && runtime.proxyConfig.server
          ? runtime.proxyConfig.server
          : 'direct';
        runtime.resolvedTimezoneCache.set(cacheKey, detectedTz);
        if (detectedTz !== runtime.activeTimezoneId) {
          console.log(`[Patchright Engine] Syncing browser timezone to egress IP: ${runtime.activeTimezoneId} -> ${detectedTz}`);
          await recreateContext(previousUrl);
        }
      }
      return { success: true, ipInfo };
    } catch (err: any) {
      return { success: true, error: err.message };
    }
  });
}

export function resetSession(runtime: ChromiumRuntime): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    while (runtime.isInitializing) {
      await new Promise((r) => setTimeout(r, 150));
    }

    runtime.invalidateStateCache();
    if (runtime.context) {
      try {
        await runtime.context.close();
      } catch (_) {}
      runtime.context = null;
    }

    runtime.pages.clear();
    runtime.axTargetMap.clear();
    runtime.linkMap.clear();
    runtime.activePageId = 'tab-1';
    runtime.tabCounter = 0;

    try {
      if (fs.existsSync(runtime.userDataDir)) {
        for (const entry of fs.readdirSync(runtime.userDataDir)) {
          fs.rmSync(path.join(runtime.userDataDir, entry), { recursive: true, force: true });
        }
      }
      console.log(`[Patchright Engine] Cleared persistent profile data at ${runtime.userDataDir}. Starting brand-new session.`);
    } catch (err: any) {
      console.warn('[Patchright Engine] Failed clearing persistent profile directory:', err?.message || err);
    }

    runtime.resetScreencastState();

    await runtime.init();
    void runtime.syncScreencastTarget();
    runtime.scheduleBroadcastMeta();
    return runtime.getStateUnsafe();
  });
}
