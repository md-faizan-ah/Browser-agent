import { chromium } from 'patchright';
import type { BrowserContext, Page } from 'patchright';
import path from 'path';
import type { MacroStep } from './src/types/browser.ts';
import type {
  AxTargetEntry,
  ChromiumRuntime,
  FocusedElementInfo,
  ProxyTunnelConfig,
  RealBrowserState,
  RealTabInfo,
  ScrollablePaneInfo,
  StateSnapshotCache,
} from './chromium/types.ts';
import {
  cleanStaleProfileLocks,
  ensureChromiumInstalled,
  getDefaultPatchrightExecutablePath,
  recordObservedUrlToSet,
  resolveChromeVersionInfo,
  resolveChromiumExecutablePath,
} from './chromium/runtimeUtils.ts';
import {
  applyStealthCdpToSession,
  getStealthProfile,
  installPatchrightFrameContextGuard,
  setDetectedChromeVersion,
} from './chromium/stealth.ts';
import { capturePageJpegBase64 } from './chromium/cdpHelpers.ts';
import { timeExecVtr } from './chromium/execTiming.ts';
import { ScreencastCoordinator } from './chromium/screencast.ts';
import { ManualInputDispatcher, type ManualInputEvent } from './chromium/manualInput.ts';
import { extractNativeAccessibilityTree } from './chromium/nativeAxExtractor.ts';
import { renderViewportText, renderViewportTextOrCacheHit, type VtrCacheCheckInput } from './chromium/vtrEngine.ts';
import { runWithBackgroundClipPaused, warmUpAxtIconClassifier } from './chromium/axtIcons/index.ts';
import * as navigationOps from './chromium/navigation.ts';
import * as pointerActions from './chromium/actions/pointerActions.ts';
import * as inputActions from './chromium/actions/inputActions.ts';
import * as spatialAndMacroActions from './chromium/actions/spatialAndMacroActions.ts';

export type {
  RealTabInfo,
  FocusedElementInfo,
  ProxyTunnelConfig,
  ScrollablePaneInfo,
  RealBrowserState,
};

class ChromiumManager {
  private context: BrowserContext | null = null;
  private pages: Map<string, Page> = new Map();
  private activePageId: string = 'tab-1';
  private isInitializing: boolean = false;
  private initPromise: Promise<void> | null = null;
  private tabCounter: number = 0;
  private linkMap: Map<string, string> = new Map();
  private observedUrls: Set<string> = new Set();
  private lastNavStatusByPage: WeakMap<Page, { url: string; status: number }> = new WeakMap();
  private axTargetMap: Map<string, AxTargetEntry> = new Map();
  private cdpSessions: WeakMap<Page, any> = new WeakMap();
  private pageTitleCache: WeakMap<Page, { url: string; title: string }> = new WeakMap();
  private opQueue: Promise<void> = Promise.resolve();
  private lastStateSnapshot: StateSnapshotCache | null = null;
  private lastPreviewShotAt: number = 0;
  private proxyConfig: ProxyTunnelConfig = {
    enabled: false,
    server: '',
    username: '',
    password: '',
  };
  private activeTimezoneId: string = '';
  private resolvedTimezoneCache: Map<string, string> = new Map();
  private stealthAppliedPages: WeakSet<Page> = new WeakSet();
  private stealthPendingPages: WeakMap<Page, Promise<void>> = new WeakMap();
  private pageInFlightRequests: WeakMap<Page, Map<any, number>> = new WeakMap();
  private readonly userDataDir: string = path.resolve(process.cwd(), '.chrome-profile');

  private readonly runtime: ChromiumRuntime;
  private readonly screencast: ScreencastCoordinator;
  private readonly manualInput: ManualInputDispatcher;

  constructor() {
    const self = this;
    this.runtime = {
      get context() {
        return self.context;
      },
      set context(val) {
        self.context = val;
      },
      pages: this.pages,
      get activePageId() {
        return self.activePageId;
      },
      set activePageId(val) {
        self.activePageId = val;
      },
      get isInitializing() {
        return self.isInitializing;
      },
      set isInitializing(val) {
        self.isInitializing = val;
      },
      get tabCounter() {
        return self.tabCounter;
      },
      set tabCounter(val) {
        self.tabCounter = val;
      },
      linkMap: this.linkMap,
      observedUrls: this.observedUrls,
      lastNavStatusByPage: this.lastNavStatusByPage,
      axTargetMap: this.axTargetMap,
      cdpSessions: this.cdpSessions,
      pageTitleCache: this.pageTitleCache,
      pageInFlightRequests: this.pageInFlightRequests,
      stealthAppliedPages: this.stealthAppliedPages,
      userDataDir: this.userDataDir,
      get proxyConfig() {
        return self.proxyConfig;
      },
      set proxyConfig(val) {
        self.proxyConfig = val;
      },
      get activeTimezoneId() {
        return self.activeTimezoneId;
      },
      set activeTimezoneId(val) {
        self.activeTimezoneId = val;
      },
      resolvedTimezoneCache: this.resolvedTimezoneCache,
      get lastStateSnapshot() {
        return self.lastStateSnapshot;
      },
      set lastStateSnapshot(val) {
        self.lastStateSnapshot = val;
      },
      get lastPreviewShotAt() {
        return self.lastPreviewShotAt;
      },
      set lastPreviewShotAt(val) {
        self.lastPreviewShotAt = val;
      },
      init: () => self.init(),
      enqueueBrowserOp: (fn) => self.enqueueBrowserOp(fn),
      invalidateStateCache: () => self.invalidateStateCache(),
      getActivePage: () => self.getActivePage(),
      getTabs: (activeTitleOverride) => self.getTabs(activeTitleOverride),
      registerPage: (page) => self.registerPage(page),
      setupPageListeners: (page, id) => self.setupPageListeners(page, id),
      syncPages: () => self.syncPages(),
      getCDPSession: (page, forceNew) => self.getCDPSession(page, forceNew),
      recordObservedUrl: (rawUrl) => self.recordObservedUrl(rawUrl),
      getStateUnsafe: (options) => self._getStateUnsafe(options),
      captureScreenshotPreview: () => self.captureScreenshotPreview(),
      ensurePageStealth: (page) => self.ensurePageStealth(page),
      syncScreencastTarget: () => self.screencast.syncScreencastTarget(),
      emitScreencastSnapshot: (page) => self.screencast.emitScreencastSnapshot(page),
      broadcastMetaNow: () => self.screencast.broadcastMetaNow(),
      scheduleBroadcastMeta: () => self.screencast.scheduleBroadcastMeta(),
      clearScreencastBuffer: () => self.screencast.clearBuffer(),
      resetScreencastState: () => self.screencast.reset(),
      emitAgentPointer: (evt) => self.screencast.broadcastAgentPointer(evt),
      fastGotoAndReady: (page, url, commitTimeoutMs, readyWaitCapMs) =>
        navigationOps.fastGotoAndReady(self.runtime, page, url, commitTimeoutMs, readyWaitCapMs),
    };

    this.screencast = new ScreencastCoordinator(this.runtime);
    this.manualInput = new ManualInputDispatcher(this.runtime);
  }

  private async ensurePageStealth(page: Page): Promise<void> {
    if (!page || page.isClosed() || this.stealthAppliedPages.has(page)) return;
    const inflight = this.stealthPendingPages.get(page);
    if (inflight) {
      await inflight;
      return;
    }
    const task = (async () => {
      try {
        await this.getCDPSession(page);
      } catch {
        this.stealthAppliedPages.delete(page);
      } finally {
        this.stealthPendingPages.delete(page);
      }
    })();
    this.stealthPendingPages.set(page, task);
    await task;
  }

  private invalidateStateCache(): void {
    this.lastStateSnapshot = null;
  }

  private enqueueBrowserOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(
      () => runWithBackgroundClipPaused(fn),
      () => runWithBackgroundClipPaused(fn)
    );
    this.opQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  public async init(): Promise<void> {
    if (this.context) return;
    if (this.initPromise) {
      return this.initPromise;
    }

    this.isInitializing = true;
    this.initPromise = (async () => {
      try {
        console.log('[Patchright Engine] Launching persistent Patchright Chromium engine...');
        void warmUpAxtIconClassifier();
        cleanStaleProfileLocks(this.userDataDir);

        const proxyKey =
          this.proxyConfig.enabled && this.proxyConfig.server.trim()
            ? this.proxyConfig.server.trim()
            : 'direct';

        const cachedTz = this.resolvedTimezoneCache.get(proxyKey);
        const [chromeVersionInfo, fetchedTz] = await Promise.all([
          resolveChromeVersionInfo(),
          !cachedTz && proxyKey === 'direct'
            ? (async () => {
                try {
                  const geoRes = await fetch('http://ip-api.com/json?fields=status,timezone', {
                    signal: AbortSignal.timeout(600),
                  });
                  if (geoRes.ok) {
                    const geo: any = await geoRes.json();
                    const tz = typeof geo?.timezone === 'string' ? geo.timezone.trim() : '';
                    if (geo?.status === 'success' && tz) {
                      this.resolvedTimezoneCache.set('direct', tz);
                      return tz;
                    }
                  }
                } catch {}
                return '';
              })()
            : Promise.resolve(''),
        ]);

        setDetectedChromeVersion(chromeVersionInfo);
        const stealthProfile = getStealthProfile(chromeVersionInfo);

        const resolvedTimezone = cachedTz || fetchedTz;
        const fallbackTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        this.activeTimezoneId = resolvedTimezone || fallbackTimezone;

        const defaultExe = getDefaultPatchrightExecutablePath();
        const fallbackExe = defaultExe ? null : resolveChromiumExecutablePath();
        const persistentOptions: any = {
          ...(fallbackExe ? { executablePath: fallbackExe } : { channel: 'chromium' }),
          headless: true,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-blink-features=AutomationControlled',
            `--user-agent=${stealthProfile.userAgent}`,
            '--window-size=1280,800',
            '--disable-infobars',
            '--lang=en-US,en',
            '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,MediaRouter,PaintHolding,BlockOriginHeaderModificationOnRedirect,Translate,AutoDeElevate,OptimizationHints',
          ],
          ignoreDefaultArgs: [
            '--enable-automation',
            '--hide-scrollbars',
            '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,BlockOriginHeaderModificationOnRedirect,Translate,AutoDeElevate,OptimizationHints,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion',
          ],
          viewport: { width: 1280, height: 800 },
          userAgent: stealthProfile.userAgent,
          locale: 'en-US',
          timezoneId: this.activeTimezoneId,
          deviceScaleFactor: 1,
          hasTouch: false,
          isMobile: false,
        };

        if (this.proxyConfig.enabled && this.proxyConfig.server.trim()) {
          const cleanServer = this.proxyConfig.server.trim();
          try {
            if (cleanServer.includes('@')) {
              const parsed = new URL(cleanServer.includes('://') ? cleanServer : `http://${cleanServer}`);
              persistentOptions.proxy = {
                server: `${parsed.protocol}//${parsed.host}`,
                username: decodeURIComponent(parsed.username) || this.proxyConfig.username || undefined,
                password: decodeURIComponent(parsed.password) || this.proxyConfig.password || undefined,
              };
            } else {
              persistentOptions.proxy = {
                server: cleanServer.includes('://') ? cleanServer : `http://${cleanServer}`,
                username: this.proxyConfig.username?.trim() || undefined,
                password: this.proxyConfig.password?.trim() || undefined,
              };
            }
            console.log(
              `[Patchright Engine] Routing persistent browser traffic through Stealth Tunnel: ${persistentOptions.proxy.server}`
            );
          } catch (e: any) {
            console.warn('[Patchright Engine] Invalid proxy URL, falling back to direct:', e.message);
          }
        }

        try {
          this.context = (await chromium.launchPersistentContext(
            this.userDataDir,
            persistentOptions
          )) as unknown as BrowserContext;
        } catch (launchErr: any) {
          const errMsg = String(launchErr?.message || '');
          if (errMsg.includes("doesn't exist") || errMsg.includes('Executable') || errMsg.includes('chromium')) {
            await ensureChromiumInstalled();
            const retryDefaultExe = getDefaultPatchrightExecutablePath();
            const retryFallbackExe = retryDefaultExe ? null : resolveChromiumExecutablePath();
            if (retryFallbackExe) {
              delete persistentOptions.channel;
              persistentOptions.executablePath = retryFallbackExe;
            } else {
              delete persistentOptions.executablePath;
              persistentOptions.channel = 'chromium';
            }
            this.context = (await chromium.launchPersistentContext(
              this.userDataDir,
              persistentOptions
            )) as unknown as BrowserContext;
          } else {
            throw launchErr;
          }
        }

        console.log(
          `[Patchright Engine] Persistent context ready at ${this.userDataDir} (timezone: ${this.activeTimezoneId}, Chrome/${stealthProfile.fullVersion}).`
        );

        await this.context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});

        // Targeted telemetry/ad-beacon filter (pattern-matched in Chromium so normal assets incur zero IPC)
        await this.context
          .route(
            /(?:^|\.)(?:google-analytics\.com|analytics\.google\.com|doubleclick\.net|googlesyndication\.com|adservice\.google\.|clarity\.ms|hotjar\.com|bat\.bing\.com|segment\.io|mixpanel\.com)(?:\/|$)/i,
            (route) => {
              const type = route.request().resourceType();
              if (type === 'document') {
                return route.continue().catch(() => {});
              }
              if (type === 'script') {
                return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }).catch(() => {});
              }
              return route.fulfill({ status: 204, body: '' }).catch(() => {});
            }
          )
          .catch(() => {});

        this.context.on('close', () => {
          this.context = null;
          this.pages.clear();
          this.activePageId = 'tab-1';
          this.tabCounter = 0;
          this.screencast.reset();
        });

        // Automatically detect any popups or new tabs (e.g. window.open)
        this.context.on('page', (newPage: Page) => {
          const id = this.registerPage(newPage);
          this.activePageId = id;
          void this.screencast.syncScreencastTarget();
          this.screencast.scheduleBroadcastMeta();
        });

        const existingPages = this.context.pages().filter((p) => !p.isClosed());
        const initialPage = existingPages.length > 0 ? existingPages[0] : await this.context.newPage();
        installPatchrightFrameContextGuard(initialPage);
        for (const p of existingPages) {
          this.registerPage(p);
        }
        this.activePageId = this.registerPage(initialPage);
        await this.ensurePageStealth(initialPage);

        const initialUrl = initialPage.url();
        if (!initialUrl || initialUrl === 'about:blank') {
          await navigationOps.fastGotoAndReady(this.runtime, initialPage, 'https://www.google.com', 10000, 550).catch(() => {});
        }
        console.log(`[Chromium] Persistent Stealth Chromium active on ${this.activePageId}.`);
        void this.screencast.syncScreencastTarget();
        this.screencast.scheduleBroadcastMeta();
      } catch (err) {
        console.error('[Chromium] Failed to launch persistent Chromium:', err);
        throw err;
      } finally {
        this.isInitializing = false;
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  private registerPage(page: Page): string {
    installPatchrightFrameContextGuard(page);
    for (const [id, p] of this.pages.entries()) {
      if (p === page) return id;
    }
    const newId = `tab-${++this.tabCounter}`;
    this.pages.set(newId, page);
    this.setupPageListeners(page, newId);
    void this.ensurePageStealth(page);
    return newId;
  }

  private setupPageListeners(page: Page, id: string): void {
    if ((page as any).__listenersAttached) return;
    (page as any).__listenersAttached = true;

    const reqMap = new Map<any, number>();
    this.pageInFlightRequests.set(page, reqMap);

    page.on('request', (req: any) => {
      try {
        const rType = typeof req.resourceType === 'function' ? req.resourceType() : '';
        if (rType === 'document' || rType === 'xhr' || rType === 'fetch') {
          const now = Date.now();
          if (reqMap.size > 35) {
            for (const [k, ts] of reqMap.entries()) {
              if (now - ts > 6000) reqMap.delete(k);
            }
          }
          reqMap.set(req, now);
        }
      } catch {}
    });

    const clearReq = (req: any) => {
      reqMap.delete(req);
    };
    page.on('requestfinished', clearReq);
    page.on('requestfailed', clearReq);

    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        this.pageTitleCache.delete(page);
        reqMap.clear();
        const fUrl = frame.url();
        if (fUrl) this.recordObservedUrl(fUrl);
        this.screencast.scheduleBroadcastMeta();
      }
    });

    page.on('load', () => {
      page
        .title()
        .then((t) => {
          if (t && !page.isClosed()) {
            this.pageTitleCache.set(page, { url: page.url(), title: t });
            this.screencast.scheduleBroadcastMeta();
          }
        })
        .catch(() => {});
    });

    page.on('close', () => {
      reqMap.clear();
      this.pages.delete(id);
      this.pageTitleCache.delete(page);
      if (this.activePageId === id) {
        const remaining = Array.from(this.pages.keys());
        this.activePageId = remaining[remaining.length - 1] || 'tab-1';
        void this.screencast.syncScreencastTarget();
      }
      this.screencast.scheduleBroadcastMeta();
    });

    page.on('crash', () => {
      reqMap.clear();
      console.warn(`[Chromium] Tab crashed: ${id}`);
      this.pages.delete(id);
      this.pageTitleCache.delete(page);
    });
  }

  private async syncPages(): Promise<void> {
    if (!this.context) return;
    const contextPages = this.context.pages();

    for (const [id, p] of Array.from(this.pages.entries())) {
      if (p.isClosed() || !contextPages.includes(p)) {
        this.pages.delete(id);
      }
    }

    for (const cp of contextPages) {
      if (!cp.isClosed()) {
        this.registerPage(cp);
      }
    }

    if (!this.pages.has(this.activePageId) || this.pages.get(this.activePageId)?.isClosed()) {
      const remaining = Array.from(this.pages.keys());
      if (remaining.length > 0) {
        this.activePageId = remaining[remaining.length - 1];
      }
    }
  }

  public async getActivePage(): Promise<Page> {
    await this.init();
    await this.syncPages();

    let page = this.pages.get(this.activePageId);
    if (!page || page.isClosed()) {
      const remaining = Array.from(this.pages.entries()).filter(([_, p]) => !p.isClosed());
      if (remaining.length > 0) {
        this.activePageId = remaining[remaining.length - 1][0];
        page = remaining[remaining.length - 1][1];
      }
    }

    if ((!page || page.isClosed()) && this.pages.size === 0) {
      if (!this.context) throw new Error('Context not initialized');
      page = await this.context.newPage();
      this.activePageId = this.registerPage(page);
      await this.ensurePageStealth(page);
      await navigationOps.fastGotoAndReady(this.runtime, page, 'https://www.google.com', 10000, 550).catch(() => {});
    }

    return page!;
  }

  public async getTabs(activeTitleOverride?: string): Promise<RealTabInfo[]> {
    await this.syncPages();
    const activeEntries = Array.from(this.pages.entries()).filter(([, page]) => !page.isClosed());
    return Promise.all(
      activeEntries.map(async ([id, page]) => {
        let title = '';
        let url = 'about:blank';
        try {
          url = page.url() || 'about:blank';
          if (id === this.activePageId && activeTitleOverride) {
            title = activeTitleOverride;
            this.pageTitleCache.set(page, { url, title });
          } else {
            const cached = this.pageTitleCache.get(page);
            if (cached && cached.url === url && cached.title) {
              title = cached.title;
            } else {
              title = await Promise.race([
                page.title().catch(() => ''),
                new Promise<string>((resolve) => setTimeout(() => resolve(''), 60)),
              ]);
              if (title) {
                this.pageTitleCache.set(page, { url, title });
              }
            }
          }
        } catch {}
        return {
          id,
          title: title || url || 'Chrome Tab',
          url: url || 'about:blank',
          isLoading: false,
        };
      })
    );
  }

  public getRealUrlForLink(linkId: string): string | undefined {
    return this.linkMap.get(linkId);
  }

  public recordObservedUrl(rawUrl: string): void {
    recordObservedUrlToSet(this.observedUrls, rawUrl);
  }

  public getObservedUrls(): string[] {
    return Array.from(this.observedUrls);
  }

  private async getCDPSession(page: Page, forceNew: boolean = false): Promise<any> {
    if (!this.context) throw new Error('Context not initialized');
    if (!forceNew && this.cdpSessions.has(page)) {
      return this.cdpSessions.get(page);
    }
    const cdp = await this.context.newCDPSession(page);
    await Promise.all([
      cdp.send('DOM.enable').catch(() => {}),
      cdp.send('Accessibility.enable').catch(() => {}),
      cdp.send('Page.enable').catch(() => {}),
      applyStealthCdpToSession(cdp),
    ]);
    this.stealthAppliedPages.add(page);
    this.cdpSessions.set(page, cdp);
    return cdp;
  }

  private async _getStateUnsafe(
    options?: {
      skipScreenshot?: boolean;
      cacheCheck?: VtrCacheCheckInput;
      reuseSnap?: StateSnapshotCache;
      reuseAgeMs?: number;
      verifiedPage?: Page;
    },
    diag?: {
      missReason?: string;
      qMs?: number;
      chkMs?: number;
      startMs?: number;
    }
  ): Promise<RealBrowserState> {
    return timeExecVtr(async () => {
    const tUnsafeStart = performance.now();
    let page: Page;
    if (options?.verifiedPage && !options.verifiedPage.isClosed()) {
      page = options.verifiedPage;
    } else {
      await this.init();
      page = await this.getActivePage();
    }
    const url = page.url();
    const prepMs = Math.round(performance.now() - tUnsafeStart);

    const tVtrStart = performance.now();
    let vtrMs = 0;
    let shotMs = 0;
    const reuseSnap = options?.cacheCheck && options?.reuseSnap ? options.reuseSnap : undefined;
    const shouldEagerShot =
      !options?.skipScreenshot && (!reuseSnap || !reuseSnap.state.screenshotBase64);
    const tShotStart = performance.now();
    const shotPromise = shouldEagerShot
      ? capturePageJpegBase64(this.runtime, page).then((res) => {
          shotMs = Math.round(performance.now() - tShotStart);
          return res;
        })
      : Promise.resolve('');

    const vtrOrHit = reuseSnap
      ? await renderViewportTextOrCacheHit(this.runtime, page, { cacheCheck: options?.cacheCheck })
      : await renderViewportText(this.runtime, page);
    if ('cacheHit' in vtrOrHit && vtrOrHit.cacheHit && reuseSnap) {
      if (shouldEagerShot) {
        const fastB64 = await shotPromise;
        if (fastB64) reuseSnap.state.screenshotBase64 = fastB64;
      }
      const totalHitMs = Math.round(
        diag?.startMs !== undefined ? performance.now() - diag.startMs : performance.now() - tUnsafeStart
      );
      if (totalHitMs >= 50) {
        const chkDetail =
          typeof vtrOrHit.preMs === 'number' && typeof vtrOrHit.postMs === 'number'
            ? `(js=${vtrOrHit.jsMs ?? 0}ms,wait=${vtrOrHit.preMs}ms,ser=${vtrOrHit.postMs}ms)`
            : '';
        console.log(
          `[GetState] ${totalHitMs}ms cache=hit q=${diag?.qMs ?? 0}ms chk=${vtrOrHit.chkMs}ms${chkDetail} shot=${shotMs}ms age=${options?.reuseAgeMs ?? 0}ms`
        );
      }
      return reuseSnap.state;
    }

    const vtrState = vtrOrHit as Exclude<typeof vtrOrHit, { cacheHit: true }>;
    vtrMs = Math.round(performance.now() - tVtrStart);

    let screenshotBase64 = '';
    if (shouldEagerShot) {
      screenshotBase64 = await shotPromise;
    } else if (!options?.skipScreenshot) {
      const tLateShot = performance.now();
      screenshotBase64 = await capturePageJpegBase64(this.runtime, page);
      shotMs = Math.round(performance.now() - tLateShot);
    }

    const tTabsStart = performance.now();
    const tabs = await this.getTabs(vtrState.title || undefined);
    const tabsMs = Math.round(performance.now() - tTabsStart);
    const activeTabEntry = tabs.find((t) => t.id === this.activePageId);
    const title = vtrState.title || activeTabEntry?.title || 'Chromium';
    let {
      accessibilityTree,
      elementCount,
      offscreenElements,
      hasCanvas,
      hasWorkspaceCanvas,
      uiProfile,
      focusedElement,
      quickDomSig,
      pageScrollYVal,
      scrollProgress,
      scrollablePanes,
    } = vtrState;

    // Rare closed-Shadow-DOM automatic safety fallback -> full CDP Accessibility Tree (capped at 300ms)
    let axMs = 0;
    if (vtrState.suspectedClosedShadow && url && url !== 'about:blank') {
      const tAxStart = performance.now();
      const legacyAbort = new AbortController();
      let legacyTimer: NodeJS.Timeout | null = null;
      const legacyAx = await Promise.race([
        extractNativeAccessibilityTree(this.runtime, page, { signal: legacyAbort.signal }),
        new Promise<null>((resolve) => {
          legacyTimer = setTimeout(() => {
            legacyAbort.abort();
            resolve(null);
          }, 300);
        }),
      ]).finally(() => {
        if (legacyTimer) clearTimeout(legacyTimer);
      });
      axMs = Math.round(performance.now() - tAxStart);
      if (
        legacyAx &&
        (legacyAx.elementCount > 0 || legacyAx.accessibilityTree.trim().length > vtrState.accessibilityTree.trim().length)
      ) {
        accessibilityTree = legacyAx.accessibilityTree;
        elementCount = legacyAx.elementCount;
        offscreenElements = legacyAx.offscreenElements;
        hasCanvas = legacyAx.hasCanvas;
        hasWorkspaceCanvas = Boolean(legacyAx.hasWorkspaceCanvas);
      } else if (!legacyAx) {
        legacyAbort.abort();
      }

      try {
        const vp = page.viewportSize() || { width: 1280, height: 800 };
        const fallbackInfo = await page.evaluate(
          ({ vw, vh }) => {
            const docEl = document.scrollingElement || document.documentElement;
            const body = document.body;
            const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
            const sigElCount = document.getElementsByTagName('*').length;
            let fEl: Element | null = document.activeElement;
            let d = 0;
            while (fEl && (fEl as HTMLElement).shadowRoot && (fEl as HTMLElement).shadowRoot!.activeElement && d < 8) {
              d++;
              fEl = (fEl as HTMLElement).shadowRoot!.activeElement;
            }
            let focusedInfo: any = null;
            if (fEl && fEl !== body && fEl !== document.documentElement) {
              const fTag = fEl.tagName.toLowerCase();
              const fIsInput = fTag === 'input' || fTag === 'textarea' || fEl.getAttribute('contenteditable') === 'true';
              focusedInfo = {
                tagName: fTag,
                type: (fEl as HTMLInputElement).type || '',
                placeholder: (fEl as HTMLInputElement).placeholder || '',
                name: (fEl as HTMLInputElement).name || '',
                value: fIsInput ? ((fEl as HTMLInputElement).value || (fEl as HTMLElement).textContent || '') : '',
                isInput: fIsInput,
              };
            }
            return {
              focusedElement: focusedInfo,
              pageScrollY,
              sigElCount,
              pageScrollHeight: Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0, vh),
              vw,
              vh,
            };
          },
          { vw: vp.width, vh: vp.height }
        );
        if (fallbackInfo) {
          focusedElement = fallbackInfo.focusedElement;
          pageScrollYVal = fallbackInfo.pageScrollY;
          quickDomSig = `closed:${fallbackInfo.sigElCount}:${pageScrollYVal}:${focusedElement ? `${focusedElement.tagName}:${focusedElement.value || ''}` : ''}`;
        }
      } catch {}
    }

    const elementLinks: Record<string, string> = {};
    for (const [elId, href] of this.linkMap.entries()) {
      elementLinks[elId] = href;
    }

    if (url && url.startsWith('http')) {
      this.recordObservedUrl(url);
    }
    const navStatusInfo = this.lastNavStatusByPage.get(page);
    const lastNavigationHttpStatus =
      navStatusInfo && navStatusInfo.url && url && navStatusInfo.url.split('#')[0] === url.split('#')[0]
        ? navStatusInfo.status
        : undefined;

    const builtState: RealBrowserState = {
      activeTabId: this.activePageId,
      tabs,
      url,
      title,
      screenshotBase64,
      accessibilityTree,
      scrollProgress,
      scrollablePanes,
      offscreenElements,
      hasCanvas,
      hasWorkspaceCanvas,
      uiProfile,
      elementLinks,
      elementCount,
      focusedElement,
      ...(typeof lastNavigationHttpStatus === 'number' ? { lastNavigationHttpStatus } : {}),
    };

    if (quickDomSig) {
      const sigParts = quickDomSig.split(':');
      const majorEpoch = Number(sigParts[0] || 0);
      const elCount = Number(sigParts[1] || 0);
      const focusSig = sigParts.slice(3).join(':');
      this.lastStateSnapshot = {
        state: builtState,
        capturedAt: Date.now(),
        page,
        url,
        scrollY: pageScrollYVal,
        domSig: quickDomSig,
        majorEpoch,
        elCount,
        focusSig,
        tabCount: tabs.length,
        activeTabId: this.activePageId,
      };
    }

    const totalMs = Math.round(
      diag?.startMs !== undefined ? performance.now() - diag.startMs : performance.now() - tUnsafeStart
    );
    if (totalMs >= 50) {
      const vt = vtrState.timing;
      const walkStat =
        vt && typeof vt.visited === 'number'
          ? `{v=${vt.visited},hit=${vt.hitTests ?? 0},cs=${vt.styleReads ?? 0},rect=${vt.rectReads ?? 0}}`
          : '';
      const mainSplit =
        vt && typeof vt.jsMs === 'number'
          ? typeof vt.preMs === 'number' && typeof vt.postMs === 'number'
            ? `(js=${vt.jsMs}ms,wait=${vt.preMs}ms,ser=${vt.postMs}ms${vt.coldInit ? ',init' : ''})`
            : `(js=${vt.jsMs}ms,ipc=${vt.ipcMs ?? 0}ms${vt.coldInit ? ',init' : ''})`
          : vt?.coldInit
          ? '(init)'
          : '';
      const vtrDetail = vt
        ? `(main=${vt.mainMs}ms${mainSplit}${walkStat},frames=${vt.framesMs}ms[${vt.childFrameCount}],icons=${vt.iconsMs}ms[${vt.iconCount}],compose=${vt.composeMs}ms)`
        : '';
      const finalMissReason = vt?.cacheMissReason || diag?.missReason || 'direct';
      console.log(
        `[GetState] ${totalMs}ms cache=miss(${finalMissReason}) q=${diag?.qMs ?? 0}ms chk=${diag?.chkMs ?? 0}ms prep=${prepMs}ms vtr=${vtrMs}ms${vtrDetail} shot=${shotMs}ms ax=${axMs}ms tabs=${tabsMs}ms`
      );
    }

    return builtState;
    });
  }

  public getState(options?: {
    allowReuse?: boolean;
    maxAgeMs?: number;
    skipScreenshot?: boolean;
  }): Promise<RealBrowserState> {
    const startMs = performance.now();
    return this.enqueueBrowserOp(() => timeExecVtr(async () => {
      const qMs = Math.round(performance.now() - startMs);
      let missReason = options?.allowReuse ? 'no_snap' : 'no_reuse';
      if (options?.allowReuse && this.lastStateSnapshot) {
        const snap = this.lastStateSnapshot;
        const maxAge = options.maxAgeMs ?? 5000;
        const ageMs = Date.now() - snap.capturedAt;
        if (ageMs <= maxAge) {
          try {
            if (this.context) {
              const ctxPages = this.context.pages();
              const page = this.pages.get(this.activePageId);
              const hasUsableCachedAxt =
                snap.state.elementCount > 0 && snap.state.accessibilityTree.trim().length > 0;
              if (!page || page !== snap.page || page.isClosed()) {
                missReason = 'page';
              } else if (ctxPages.length !== snap.tabCount || this.activePageId !== snap.activeTabId) {
                missReason = 'tab';
              } else if (page.url() !== snap.url) {
                missReason = 'url';
              } else if (!hasUsableCachedAxt) {
                missReason = 'empty_axt';
              } else if (!Number.isFinite(snap.majorEpoch) || snap.majorEpoch <= 0) {
                missReason = 'no_epoch';
              } else {
                // Single merged Chromium call: checks live DOM state and runs VTR only on mismatch
                const cacheCheck: VtrCacheCheckInput = {
                  majorEpoch: snap.majorEpoch,
                  scrollY: snap.scrollY,
                  elCount: snap.elCount,
                  // majorEpoch already tracks all meaningful DOM mutations; allow modest noise-tag drift on raw '*' count
                  elDriftLimit: Math.max(15, Math.round(snap.elCount * 0.05)),
                  focusSig: snap.focusSig,
                };
                return this._getStateUnsafe(
                  {
                    skipScreenshot: options?.skipScreenshot,
                    cacheCheck,
                    reuseSnap: snap,
                    reuseAgeMs: ageMs,
                    verifiedPage: page,
                  },
                  { missReason: 'merged', qMs, chkMs: 0, startMs }
                );
              }
            }
          } catch {
            missReason = 'check_err';
          }
        } else {
          missReason = `age:${ageMs}`;
        }
      }
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot }, { missReason, qMs, chkMs: 0, startMs });
    }));
  }

  public captureScreenshot(): Promise<string> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const b64 = await capturePageJpegBase64(this.runtime, page);
      if (b64 && this.lastStateSnapshot && this.lastStateSnapshot.page === page) {
        this.lastStateSnapshot.state.screenshotBase64 = b64;
      }
      return b64;
    });
  }

  // Non-queueing preview screenshot for UI rendering so live preview updates never block agent opQueue
  public async captureScreenshotPreview(): Promise<{ screenshotBase64: string; url: string; activeTabId: string } | null> {
    if (!this.context || this.isInitializing) return null;
    const page = this.pages.get(this.activePageId);
    if (!page || page.isClosed()) return null;
    const now = Date.now();
    if (
      now - this.lastPreviewShotAt < 250 &&
      this.lastStateSnapshot &&
      this.lastStateSnapshot.page === page &&
      this.lastStateSnapshot.state.screenshotBase64
    ) {
      return {
        screenshotBase64: this.lastStateSnapshot.state.screenshotBase64,
        url: page.url(),
        activeTabId: this.activePageId,
      };
    }
    const b64 = await capturePageJpegBase64(this.runtime, page);
    if (!b64) return null;
    this.lastPreviewShotAt = Date.now();
    if (this.lastStateSnapshot && this.lastStateSnapshot.page === page) {
      this.lastStateSnapshot.state.screenshotBase64 = b64;
    }
    return {
      screenshotBase64: b64,
      url: page.url(),
      activeTabId: this.activePageId,
    };
  }

  public hasScreencastSubscribers(): boolean {
    return this.screencast.hasActiveSubscribers();
  }

  public subscribeScreencast(
    onFrame: (frameBuffer: Buffer) => void,
    onMeta?: (meta: { url: string; title: string; activeTabId: string; tabs: RealTabInfo[] }) => void,
    onPointer?: (evt: { x: number; y: number; action: 'move' | 'click' | 'dblclick' | 'right_click' | 'hover' | 'drag_start' | 'drag_move' | 'drag_end'; ts: number }) => void
  ): () => void {
    return this.screencast.subscribeScreencast(onFrame, onMeta, onPointer);
  }

  public dispatchManualInput(input: ManualInputEvent & { events?: Array<Record<string, any>> }): Promise<void> {
    return this.manualInput.dispatchManualInput(input);
  }

  public goBack(options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return navigationOps.goBack(this.runtime, options);
  }

  public goForward(options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return navigationOps.goForward(this.runtime, options);
  }

  public navigate(url: string, options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return navigationOps.navigate(this.runtime, url, options);
  }

  public openTab(url: string = 'https://www.google.com', options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return navigationOps.openTab(this.runtime, url, options);
  }

  public switchTab(tabId: string, options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return navigationOps.switchTab(this.runtime, tabId, options);
  }

  public closeTab(tabId: string, options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return navigationOps.closeTab(this.runtime, tabId, options);
  }

  public click(
    target: string,
    options?: {
      skipScreenshot?: boolean;
      text?: string;
      role?: string;
      region?: 'overlay' | 'modal' | 'sidebar' | 'main' | 'any';
    }
  ) {
    return pointerActions.click(this.runtime, target, options);
  }

  public clickAt(x: number, y: number, options?: { skipScreenshot?: boolean }) {
    return pointerActions.clickAt(this.runtime, x, y, options);
  }

  public clickVisual(
    text: string,
    hintX?: number,
    hintY?: number,
    options?: {
      skipScreenshot?: boolean;
      role?: string;
      region?: 'overlay' | 'modal' | 'sidebar' | 'main' | 'any';
    }
  ) {
    return pointerActions.clickVisual(this.runtime, text, hintX, hintY, options);
  }

  public mouseClickCoordinates(targetX: number, targetY: number): Promise<RealBrowserState> {
    return pointerActions.mouseClickCoordinates(this.runtime, targetX, targetY);
  }

  public keyboardType(text: string): Promise<RealBrowserState> {
    return inputActions.keyboardType(this.runtime, text);
  }

  public keyboardPress(key: string): Promise<RealBrowserState> {
    return inputActions.keyboardPress(this.runtime, key);
  }

  public clearFocusedInput(): Promise<RealBrowserState> {
    return inputActions.clearFocusedInput(this.runtime);
  }

  public rightClick(target: string, options?: { skipScreenshot?: boolean }) {
    return pointerActions.rightClick(this.runtime, target, options);
  }

  public doubleClick(target?: string, x?: number, y?: number, options?: { skipScreenshot?: boolean }) {
    return pointerActions.doubleClick(this.runtime, target, x, y, options);
  }

  public hover(target: string, options?: { skipScreenshot?: boolean }) {
    return pointerActions.hover(this.runtime, target, options);
  }

  public hoverAt(x: number, y: number, options?: { skipScreenshot?: boolean }) {
    return pointerActions.hoverAt(this.runtime, x, y, options);
  }

  public zoomInspect(x: number, y: number, radius: number = 160, options?: { skipScreenshot?: boolean }) {
    return spatialAndMacroActions.zoomInspect(this.runtime, x, y, radius, options);
  }

  public pasteData(
    params: {
      data: string;
      format?: 'tsv' | 'html' | 'svg' | 'text';
      target?: string;
    },
    options?: { skipScreenshot?: boolean }
  ) {
    return spatialAndMacroActions.pasteData(this.runtime, params, options);
  }

  public copyRead(params?: { selectAll?: boolean; target?: string }, options?: { skipScreenshot?: boolean }) {
    return spatialAndMacroActions.copyRead(this.runtime, params, options);
  }

  public runMacro(steps: MacroStep[], options?: { skipScreenshot?: boolean }) {
    return spatialAndMacroActions.runMacro(this.runtime, steps, options);
  }

  public pressKey(key: string, options?: { skipScreenshot?: boolean }) {
    return inputActions.pressKey(this.runtime, key, options);
  }

  public dragAndDrop(
    sourceOrInput:
      | string
      | {
          source?: string;
          target?: string;
          from_x?: number;
          from_y?: number;
          x?: number;
          y?: number;
          path?: Array<{ x: number; y: number }>;
        },
    targetOrOptions?: string | { skipScreenshot?: boolean },
    options?: { skipScreenshot?: boolean }
  ) {
    return spatialAndMacroActions.dragAndDrop(this.runtime, sourceOrInput, targetOrOptions, options);
  }

  public type(
    target: string | undefined | null,
    value: string,
    submit: boolean = false,
    options?: { skipScreenshot?: boolean; clear?: boolean }
  ) {
    return inputActions.type(this.runtime, target, value, submit, options);
  }

  public scroll(
    direction: 'up' | 'down',
    amount: number = 400,
    x?: number,
    y?: number,
    options?: { skipScreenshot?: boolean }
  ): Promise<RealBrowserState> {
    return spatialAndMacroActions.scroll(this.runtime, direction, amount, x, y, options);
  }

  public selectOption(target: string, optionValue: string, options?: { skipScreenshot?: boolean }) {
    return inputActions.selectOption(this.runtime, target, optionValue, options);
  }

  public findText(
    query: string | string[],
    options?: { skipScreenshot?: boolean; maxMatches?: number }
  ) {
    return spatialAndMacroActions.findText(this.runtime, query, options);
  }

  public scrollToText(query: string, options?: { skipScreenshot?: boolean }) {
    return spatialAndMacroActions.scrollToText(this.runtime, query, options);
  }

  public smartWait(options?: { skipScreenshot?: boolean }) {
    return spatialAndMacroActions.smartWait(this.runtime, options);
  }

  public getProxyConfig(): ProxyTunnelConfig {
    return navigationOps.getProxyConfig(this.runtime);
  }

  public setProxyConfig(config: ProxyTunnelConfig): Promise<{ success: boolean; ipInfo?: any; error?: string }> {
    return navigationOps.setProxyConfig(this.runtime, config);
  }

  public checkEgressIp(): Promise<any> {
    return navigationOps.checkEgressIp(this.runtime);
  }

  public resetSession(): Promise<RealBrowserState> {
    return navigationOps.resetSession(this.runtime);
  }
}

export const chromiumManager = new ChromiumManager();
