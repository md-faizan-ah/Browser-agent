import type { Page } from 'patchright';
import { AsyncLocalStorage } from 'async_hooks';

export interface StealthProfile {
  majorVersion: string;
  fullVersion: string;
  notABrandVersion: string;
  userAgent: string;
  navigatorPlatform: string;
  chPlatform: string;
  chPlatformVersion: string;
  webglVendor: string;
  webglRenderer: string;
}

let patchrightGuardInstalled = false;
const frameContextRetryAls = new AsyncLocalStorage<{ frame: any; world: string; attempt: number }>();

export function installPatchrightFrameContextGuard(page: Page): void {
  if (patchrightGuardInstalled) return;
  try {
    const mainFrameApi: any = page.mainFrame();
    const implFrame: any = mainFrameApi?._connection?.toImpl?.(mainFrameApi);
    const frameProto = implFrame ? Object.getPrototypeOf(implFrame) : null;
    if (!frameProto || typeof frameProto._context !== 'function') return;
    if ((frameProto._context as any).__antiLoopGuarded) {
      patchrightGuardInstalled = true;
      return;
    }

    const origContext: (this: any, world: string) => Promise<any> = frameProto._context;
    const als = frameContextRetryAls;

    const guardedContext = async function (this: any, world: string): Promise<any> {
      const store = als.getStore();
      const attempt = store && store.frame === this && store.world === world ? store.attempt + 1 : 1;

      if (attempt > 1) {
        if (typeof this._isDetached === 'function' && this._isDetached()) {
          throw new Error('Frame was detached');
        }
        if (
          this._page?.isClosedOrClosingOrCrashed?.() ||
          this._page?.browserContext?.isClosingOrClosed?.() ||
          this._page?.browserContext?._browser?._startedClosing
        ) {
          throw new Error('Frame target closed');
        }
        if (attempt > 6) {
          throw new Error(`Frame execution context unavailable (${world}) after ${attempt - 1} retries`);
        }
        // Yield to the macrotask queue so tight retries never starve Node's HTTP server
        await new Promise((resolve) => setTimeout(resolve, Math.min(40, (attempt - 1) * 10)));
        if (typeof this._isDetached === 'function' && this._isDetached()) {
          throw new Error('Frame was detached');
        }
      }

      return als.run({ frame: this, world, attempt }, () => origContext.call(this, world));
    };

    (guardedContext as any).__antiLoopGuarded = true;
    frameProto._context = guardedContext;
    patchrightGuardInstalled = true;
    console.log('[Patchright Engine] Installed Frame._context anti-recursion guard.');
  } catch (err: any) {
    console.warn('[Patchright Engine] Could not install Frame._context guard:', err?.message || err);
  }
}

let detectedChromeVersion: { majorVersion: string; fullVersion: string } = {
  majorVersion: '153',
  fullVersion: '153.0.0.0',
};

export function setDetectedChromeVersion(info: { majorVersion?: string; fullVersion?: string }): void {
  const major = String(info?.majorVersion || '').trim();
  const full = String(info?.fullVersion || '').trim();
  if (major && full) {
    detectedChromeVersion = { majorVersion: major, fullVersion: full };
  } else if (major) {
    detectedChromeVersion = { majorVersion: major, fullVersion: `${major}.0.0.0` };
  } else if (full) {
    const parsedMajor = full.split('.')[0] || detectedChromeVersion.majorVersion;
    detectedChromeVersion = { majorVersion: parsedMajor, fullVersion: full };
  }
}

export function getStealthProfile(versionOverride?: { majorVersion?: string; fullVersion?: string }): StealthProfile {
  // Match the actual installed Chromium binary version so User-Agent, Client Hints,
  // TLS/HTTP2 fingerprints, and Blink/V8 web-platform features never disagree.
  const rawFull = String(versionOverride?.fullVersion || detectedChromeVersion.fullVersion || '153.0.0.0').trim();
  const rawMajor = String(versionOverride?.majorVersion || rawFull.split('.')[0] || detectedChromeVersion.majorVersion || '153').trim();
  const majorVersion = /^\d+$/.test(rawMajor) ? rawMajor : '153';
  const fullVersion = /^\d+\.\d+\.\d+\.\d+$/.test(rawFull) ? rawFull : `${majorVersion}.0.0.0`;
  const notABrandVersion = '99';

  if (process.platform === 'darwin') {
    return {
      majorVersion,
      fullVersion,
      notABrandVersion,
      userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
      navigatorPlatform: 'MacIntel',
      chPlatform: 'macOS',
      chPlatformVersion: '14.6.1',
      webglVendor: 'Google Inc. (Apple)',
      webglRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
    };
  }

  if (process.platform === 'win32') {
    return {
      majorVersion,
      fullVersion,
      notABrandVersion,
      userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
      navigatorPlatform: 'Win32',
      chPlatform: 'Windows',
      chPlatformVersion: '15.0.0',
      webglVendor: 'Google Inc. (NVIDIA)',
      webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    };
  }

  // Linux container: stay consistent across window, iframe, HTTP Client Hints, ServiceWorkers, and Web Workers
  return {
    majorVersion,
    fullVersion,
    notABrandVersion,
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
    navigatorPlatform: 'Linux x86_64',
    chPlatform: 'Linux',
    chPlatformVersion: '6.8.0',
    webglVendor: 'Google Inc. (Google)',
    webglRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
  };
}

export function buildStealthInitScript(): string {
  // Note: ChromiumManager intentionally does NOT register context.addInitScript() at runtime
  // because Patchright's addInitScript intercepts main documents via CDP Fetch.fulfillRequest
  // (stripping navigation nextHopProtocol), and JS prototype overrides (Function.prototype.toString,
  // WebGLRenderingContext.getParameter, Screen.prototype) trigger nativeTampering, hasToStringProxy,
  // iframe cross-realm source leaks, and Worker/CSS-media-query inconsistencies.
  // Screen geometry, UA, and Client Hints are applied natively in Blink C++ via CDP Emulation.
  return '(() => {})();';
}

export async function applyStealthCdpToSession(
  cdp: any,
  versionOverride?: { majorVersion?: string; fullVersion?: string }
): Promise<void> {
  const profile = getStealthProfile(versionOverride);
  await Promise.all([
    cdp
      .send('Emulation.setUserAgentOverride', {
        userAgent: profile.userAgent,
        acceptLanguage: 'en-US,en',
        platform: profile.navigatorPlatform,
        userAgentMetadata: {
          brands: [
            { brand: 'Chromium', version: profile.majorVersion },
            { brand: 'Google Chrome', version: profile.majorVersion },
            { brand: 'Not.A/Brand', version: profile.notABrandVersion },
          ],
          fullVersionList: [
            { brand: 'Chromium', version: profile.fullVersion },
            { brand: 'Google Chrome', version: profile.fullVersion },
            { brand: 'Not.A/Brand', version: `${profile.notABrandVersion}.0.0.0` },
          ],
          fullVersion: profile.fullVersion,
          platform: profile.chPlatform,
          platformVersion: profile.chPlatformVersion,
          architecture: 'x86',
          model: '',
          mobile: false,
          bitness: '64',
          wow64: false,
        },
      })
      .catch(() => {}),
    cdp
      .send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: 1920,
        screenHeight: 1080,
        positionX: 64,
        positionY: 48,
      })
      .catch(() => {}),
  ]);
}
