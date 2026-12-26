import type { Page } from 'patchright';
import type { AgentPointerEvent, ChromiumRuntime, RealTabInfo } from './types.ts';
import { capturePageJpegBase64 } from './cdpHelpers.ts';

export class ScreencastCoordinator {
  private screencastSubscribers: Set<(frameBuffer: Buffer) => void> = new Set();
  private metaSubscribers: Set<
    (meta: { url: string; title: string; activeTabId: string; tabs: RealTabInfo[] }) => void
  > = new Set();
  private pointerSubscribers: Set<(evt: AgentPointerEvent) => void> = new Set();
  private screencastPage: Page | null = null;
  private screencastCdp: any = null;
  private screencastListenerAttached: WeakSet<any> = new WeakSet();
  private screencastSyncQueue: Promise<void> = Promise.resolve();
  private lastScreencastBuffer: Buffer | null = null;
  private metaBroadcastTimer: NodeJS.Timeout | null = null;

  constructor(private readonly runtime: ChromiumRuntime) {}

  public reset(): void {
    this.screencastPage = null;
    this.screencastCdp = null;
    this.lastScreencastBuffer = null;
  }

  public clearBuffer(): void {
    this.lastScreencastBuffer = null;
  }

  public hasActiveSubscribers(): boolean {
    return this.screencastSubscribers.size > 0;
  }

  public subscribeScreencast(
    onFrame: (frameBuffer: Buffer) => void,
    onMeta?: (meta: { url: string; title: string; activeTabId: string; tabs: RealTabInfo[] }) => void,
    onPointer?: (evt: AgentPointerEvent) => void
  ): () => void {
    this.screencastSubscribers.add(onFrame);
    if (onMeta) {
      this.metaSubscribers.add(onMeta);
    }
    if (onPointer) {
      this.pointerSubscribers.add(onPointer);
    }

    if (this.lastScreencastBuffer) {
      try {
        onFrame(this.lastScreencastBuffer);
      } catch {}
    } else if (this.runtime.context && !this.runtime.isInitializing) {
      void this.runtime
        .captureScreenshotPreview()
        .then((preview) => {
          if (!preview?.screenshotBase64 || !this.screencastSubscribers.has(onFrame)) return;
          const idx = preview.screenshotBase64.indexOf(',');
          const b64 = idx >= 0 ? preview.screenshotBase64.slice(idx + 1) : preview.screenshotBase64;
          const buf = Buffer.from(b64, 'base64');
          this.lastScreencastBuffer = buf;
          onFrame(buf);
        })
        .catch(() => {});
    }

    void this.syncScreencastTarget();
    void this.broadcastMetaNow();

    return () => {
      this.screencastSubscribers.delete(onFrame);
      if (onMeta) {
        this.metaSubscribers.delete(onMeta);
      }
      if (onPointer) {
        this.pointerSubscribers.delete(onPointer);
      }
      if (this.screencastSubscribers.size === 0) {
        void this.syncScreencastTarget();
      }
    };
  }

  public broadcastAgentPointer(evt: AgentPointerEvent): void {
    if (this.pointerSubscribers.size === 0) return;
    if (!Number.isFinite(evt?.x) || !Number.isFinite(evt?.y)) return;
    const clean: AgentPointerEvent = {
      x: Math.round(evt.x),
      y: Math.round(evt.y),
      action: evt.action,
      ts: Number.isFinite(evt.ts) ? evt.ts : Date.now(),
    };
    for (const cb of this.pointerSubscribers) {
      try {
        cb(clean);
      } catch {}
    }
  }

  public scheduleBroadcastMeta(): void {
    if (this.metaSubscribers.size === 0) return;
    if (this.metaBroadcastTimer) return;
    this.metaBroadcastTimer = setTimeout(() => {
      this.metaBroadcastTimer = null;
      void this.broadcastMetaNow();
    }, 90);
  }

  public async broadcastMetaNow(): Promise<void> {
    if (this.metaSubscribers.size === 0 || !this.runtime.context || this.runtime.isInitializing) return;
    try {
      const page = this.runtime.pages.get(this.runtime.activePageId);
      if (!page || page.isClosed()) return;
      const tabs = await this.runtime.getTabs();
      const activeEntry = tabs.find((t) => t.id === this.runtime.activePageId);
      const url = page.url() || activeEntry?.url || '';
      const title = activeEntry?.title || '';
      const payload = {
        url,
        title,
        activeTabId: this.runtime.activePageId,
        tabs,
      };
      for (const cb of this.metaSubscribers) {
        try {
          cb(payload);
        } catch {}
      }
    } catch {}
  }

  public async emitScreencastSnapshot(page: Page): Promise<void> {
    if (this.screencastSubscribers.size === 0 || !this.runtime.context || page.isClosed()) return;
    if (this.runtime.pages.get(this.runtime.activePageId) !== page) return;
    try {
      const cdp = await this.runtime.getCDPSession(page).catch(() => null);
      let buf: Buffer | null = null;
      if (cdp) {
        const res = await Promise.race([
          cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 54 }).catch(() => null),
          new Promise<null>((r) => setTimeout(() => r(null), 900)),
        ]);
        if (res?.data) {
          buf = Buffer.from(res.data, 'base64');
        }
      }
      if (!buf) {
        const b64 = await capturePageJpegBase64(this.runtime, page).catch(() => '');
        if (b64) {
          const idx = b64.indexOf(',');
          buf = Buffer.from(idx >= 0 ? b64.slice(idx + 1) : b64, 'base64');
        }
      }
      if (!buf || page.isClosed() || this.runtime.pages.get(this.runtime.activePageId) !== page) return;
      this.lastScreencastBuffer = buf;
      this.runtime.lastPreviewShotAt = Date.now();
      for (const cb of this.screencastSubscribers) {
        try {
          cb(buf);
        } catch {}
      }
    } catch {}
  }

  public syncScreencastTarget(): Promise<void> {
    const task = this.screencastSyncQueue.then(async () => {
      if (this.screencastSubscribers.size === 0 || !this.runtime.context) {
        if (this.screencastCdp) {
          await this.screencastCdp.send('Page.stopScreencast').catch(() => {});
          this.screencastCdp = null;
          this.screencastPage = null;
        }
        return;
      }

      if (this.runtime.isInitializing) return;
      const page = this.runtime.pages.get(this.runtime.activePageId);
      if (!page || page.isClosed()) return;

      const pageChanged = this.screencastPage !== page;
      if (pageChanged) {
        this.lastScreencastBuffer = null;
      }

      let cdp: any = null;
      try {
        cdp = await this.runtime.getCDPSession(page);
      } catch {
        return;
      }

      if (this.screencastCdp === cdp && this.screencastPage === page) {
        return;
      }

      if (this.screencastCdp && this.screencastCdp !== cdp) {
        await this.screencastCdp.send('Page.stopScreencast').catch(() => {});
      }

      if (!this.screencastListenerAttached.has(cdp)) {
        this.screencastListenerAttached.add(cdp);
        cdp.on('Page.screencastFrame', (evt: any) => {
          if (evt?.sessionId) {
            cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }).catch(() => {});
          }
          if (this.screencastCdp !== cdp || this.screencastSubscribers.size === 0) return;
          if (!evt?.data) return;
          const buf = Buffer.from(evt.data, 'base64');
          this.lastScreencastBuffer = buf;
          this.runtime.lastPreviewShotAt = Date.now();
          for (const cb of this.screencastSubscribers) {
            try {
              cb(buf);
            } catch {}
          }
        });
      }

      this.screencastPage = page;
      this.screencastCdp = cdp;
      const switchedAt = Date.now();
      try {
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 54,
          maxWidth: 1120,
          maxHeight: 700,
          everyNthFrame: 1,
        });
      } catch {
        // Retry once with fresh CDP session if target detached/reset
        try {
          const freshCdp = await this.runtime.getCDPSession(page, true);
          if (!this.screencastListenerAttached.has(freshCdp)) {
            this.screencastListenerAttached.add(freshCdp);
            freshCdp.on('Page.screencastFrame', (evt: any) => {
              if (evt?.sessionId) {
                freshCdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }).catch(() => {});
              }
              if (this.screencastCdp !== freshCdp || this.screencastSubscribers.size === 0) return;
              if (!evt?.data) return;
              const buf = Buffer.from(evt.data, 'base64');
              this.lastScreencastBuffer = buf;
              this.runtime.lastPreviewShotAt = Date.now();
              for (const cb of this.screencastSubscribers) {
                try {
                  cb(buf);
                } catch {}
              }
            });
          }
          this.screencastCdp = freshCdp;
          await freshCdp.send('Page.startScreencast', {
            format: 'jpeg',
            quality: 54,
            maxWidth: 1120,
            maxHeight: 700,
            everyNthFrame: 1,
          });
        } catch {}
      }

      // If switching to an idle/static page that didn't immediately emit a screencast frame, push 1 snapshot
      if (pageChanged) {
        setTimeout(() => {
          if (this.screencastPage === page && this.runtime.lastPreviewShotAt < switchedAt) {
            void this.emitScreencastSnapshot(page);
          }
        }, 120);
      }
    });
    this.screencastSyncQueue = task.catch(() => {});
    return this.screencastSyncQueue;
  }
}
