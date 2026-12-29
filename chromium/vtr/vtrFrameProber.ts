import type { Frame, Page } from 'patchright';
import { isNoisyAdFrameUrl } from '../runtimeUtils.ts';
import { registerBrowserContainerGrouping } from './browserContainerGrouping.ts';
import { registerBrowserDomObserver } from './browserDomObserver.ts';
import { runBrowserVtrRender } from './browserDomWalker.ts';
import { registerBrowserNamingAndIcons } from './browserNamingAndIcons.ts';
import { registerBrowserPaintGapPass } from './browserPaintGapPass.ts';
import { registerBrowserPortalDiscovery } from './browserPortalDiscovery.ts';
import { registerBrowserRoleResolver } from './browserRoleResolver.ts';
import { registerBrowserTableHeaders } from './browserTableHeaders.ts';
import { registerBrowserVisibility } from './browserVisibility.ts';
import type {
  VtrCacheCheckInput,
  VtrCacheHitResult,
  VtrChildFrameBox,
  VtrChildFrameProbeResult,
  VtrFrameEvalResult,
} from './types.ts';

const VTR_HELPERS_VERSION = 23;

const readyVtrFrames = new WeakSet<Frame>();

const VTR_HELPERS_INSTALL_SRC = [
  `(${registerBrowserDomObserver.toString()})();`,
  `(${registerBrowserPortalDiscovery.toString()})();`,
  `(${registerBrowserNamingAndIcons.toString()})();`,
  `(${registerBrowserContainerGrouping.toString()})();`,
  `(${registerBrowserVisibility.toString()})();`,
  `(${registerBrowserTableHeaders.toString()})();`,
  `(${registerBrowserRoleResolver.toString()})();`,
  `(${registerBrowserPaintGapPass.toString()})();`,
  `window.__aiVtrRun = ${runBrowserVtrRender.toString()};`,
  `window.__aiVtrReady = ${VTR_HELPERS_VERSION};`,
].join('\n');

export function markVtrFrameCold(frame: Frame): void {
  readyVtrFrames.delete(frame);
}

async function evalVtrFrameImpl(
  frame: Frame,
  offX: number,
  offY: number,
  frameVw: number,
  frameVh: number,
  isMainFrame: boolean,
  extractProse: boolean,
  cacheCheck?: VtrCacheCheckInput,
  iconOpts?: { iconCacheEpoch?: number; includeAllIconSvgs?: boolean }
): Promise<VtrFrameEvalResult | VtrCacheHitResult> {
  const params = {
    offX,
    offY,
    vw: frameVw,
    vh: frameVh,
    isMain: isMainFrame,
    includeProse: extractProse,
    ...(typeof iconOpts?.iconCacheEpoch === 'number' ? { iconCacheEpoch: iconOpts.iconCacheEpoch } : {}),
    ...(iconOpts?.includeAllIconSvgs ? { includeAllIconSvgs: true } : {}),
  };

  let cacheMissReason: string | undefined;

  if (readyVtrFrames.has(frame)) {
    const tCallStart = performance.now();
    const tSentWall = Date.now();
    const warmRes = (await frame.evaluate(
      (arg: { ver: number; params: typeof params; cacheCheck?: VtrCacheCheckInput }) => {
        const jsStartWall = Date.now();
        const jsStartPerf = performance.now();
        const w = window as any;
        let missReason: string | undefined;

        if (arg.cacheCheck) {
          const cc = arg.cacheCheck;
          const docEl = document.scrollingElement || document.documentElement;
          const body = document.body;
          const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
          let fEl: Element | null = document.activeElement;
          let d = 0;
          while (fEl && (fEl as HTMLElement).shadowRoot && (fEl as HTMLElement).shadowRoot!.activeElement && d < 8) {
            d++;
            fEl = (fEl as HTMLElement).shadowRoot!.activeElement;
          }
          let fSig = '';
          if (fEl && fEl !== body && fEl !== document.documentElement) {
            const fTag = fEl.tagName.toLowerCase();
            const fIsInput = fTag === 'input' || fTag === 'textarea' || fEl.getAttribute('contenteditable') === 'true';
            fSig = `${fTag}:${fIsInput ? ((fEl as HTMLInputElement).value || (fEl as HTMLElement).textContent || '').slice(0, 80) : ''}`;
          }
          const sigElCount = document.getElementsByTagName('*').length;
          const liveMajor = Number(w.__aiMajorDomEpoch || 0);

          if (liveMajor <= 0 || liveMajor !== cc.majorEpoch) {
            missReason = `epoch:${cc.majorEpoch}->${liveMajor}`;
          } else if (Math.abs(pageScrollY - cc.scrollY) > 4) {
            missReason = 'scroll';
          } else if (Math.abs(sigElCount - cc.elCount) > cc.elDriftLimit) {
            missReason = `el_count:${cc.elCount}->${sigElCount}`;
          } else if (fSig !== cc.focusSig) {
            missReason = 'focus';
          } else {
            return {
              __aiCacheHit: true as const,
              __aiJsStartWall: jsStartWall,
              __aiJsEndWall: Date.now(),
              __aiJsMs: Math.round(performance.now() - jsStartPerf),
            };
          }
        }

        const fn = w.__aiVtr;
        if (
          w.__aiVtrReady === arg.ver &&
          typeof w.__aiVtrRun === 'function' &&
          fn &&
          typeof fn.sanitize === 'function' &&
          typeof fn.discoverModalsAndPortals === 'function' &&
          typeof fn.resolveInteractiveElementRole === 'function' &&
          typeof fn.getLabelledByText === 'function' &&
          typeof fn.hasOpaquePaintSurface === 'function' &&
          typeof fn.collectTableColumnHeaders === 'function'
        ) {
          const vtrRes = w.__aiVtrRun(arg.params);
          return {
            __aiCacheHit: false as const,
            __aiRes: vtrRes,
            __aiJsStartWall: jsStartWall,
            __aiJsEndWall: Date.now(),
            ...(missReason ? { __aiMissReason: missReason } : {}),
          };
        }
        return {
          __aiNeedsVtrInit: true as const,
          ...(missReason ? { __aiMissReason: missReason } : {}),
        };
      },
      { ver: VTR_HELPERS_VERSION, params, ...(cacheCheck ? { cacheCheck } : {}) }
    )) as
      | { __aiCacheHit: true; __aiJsStartWall: number; __aiJsEndWall: number; __aiJsMs: number }
      | {
          __aiCacheHit: false;
          __aiRes: VtrFrameEvalResult;
          __aiJsStartWall: number;
          __aiJsEndWall: number;
          __aiMissReason?: string;
        }
      | { __aiNeedsVtrInit: true; __aiMissReason?: string };

    const tRecvWall = Date.now();
    const callMs = Math.round(performance.now() - tCallStart);

    if (warmRes && '__aiCacheHit' in warmRes && warmRes.__aiCacheHit) {
      const preMs = Math.max(0, Math.min(callMs, warmRes.__aiJsStartWall - tSentWall));
      const postMs = Math.max(0, Math.min(callMs - preMs, tRecvWall - warmRes.__aiJsEndWall));
      return {
        cacheHit: true,
        chkMs: callMs,
        jsMs: warmRes.__aiJsMs,
        preMs,
        postMs,
      };
    }

    if (warmRes && '__aiCacheHit' in warmRes && !warmRes.__aiCacheHit && warmRes.__aiRes) {
      const res = warmRes.__aiRes;
      const preMs = Math.max(0, Math.min(callMs, warmRes.__aiJsStartWall - tSentWall));
      const postMs = Math.max(0, Math.min(callMs - preMs, tRecvWall - warmRes.__aiJsEndWall));
      res.stats = {
        visited: res.stats?.visited ?? 0,
        hitTests: res.stats?.hitTests ?? 0,
        styleReads: res.stats?.styleReads ?? 0,
        rectReads: res.stats?.rectReads ?? 0,
        ...res.stats,
        preMs,
        postMs,
        ...(warmRes.__aiMissReason ? { cacheMissReason: warmRes.__aiMissReason } : {}),
      };
      return res;
    }

    cacheMissReason = warmRes && '__aiMissReason' in warmRes ? warmRes.__aiMissReason : undefined;
    readyVtrFrames.delete(frame);
  } else if (cacheCheck) {
    cacheMissReason = 'cold';
  }

  const tColdStart = performance.now();
  const tColdSentWall = Date.now();
  const coldScript = `(() => {\nconst __aiSw = Date.now();\n${VTR_HELPERS_INSTALL_SRC}\nconst __aiRes = window.__aiVtrRun(${JSON.stringify(params)});\nreturn { __aiRes, __aiSw, __aiEw: Date.now() };\n})()`;
  const coldEnvelope = (await frame.evaluate(coldScript)) as {
    __aiRes: VtrFrameEvalResult;
    __aiSw: number;
    __aiEw: number;
  };
  const tColdRecvWall = Date.now();
  const coldMs = Math.round(performance.now() - tColdStart);
  const coldRes = coldEnvelope.__aiRes;
  const coldPreMs = Math.max(0, Math.min(coldMs, coldEnvelope.__aiSw - tColdSentWall));
  const coldPostMs = Math.max(0, Math.min(coldMs - coldPreMs, tColdRecvWall - coldEnvelope.__aiEw));
  readyVtrFrames.add(frame);
  if (coldRes) {
    coldRes.stats = {
      visited: coldRes.stats?.visited ?? 0,
      hitTests: coldRes.stats?.hitTests ?? 0,
      styleReads: coldRes.stats?.styleReads ?? 0,
      rectReads: coldRes.stats?.rectReads ?? 0,
      ...coldRes.stats,
      preMs: coldPreMs,
      postMs: coldPostMs,
      coldInit: true,
      ...(cacheMissReason ? { cacheMissReason } : {}),
    };
  }
  return coldRes;
}

export async function evalVtrFrame(
  frame: Frame,
  offX: number,
  offY: number,
  frameVw: number,
  frameVh: number,
  isMainFrame: boolean,
  extractProse: boolean,
  iconOpts?: { iconCacheEpoch?: number; includeAllIconSvgs?: boolean }
): Promise<VtrFrameEvalResult> {
  return (await evalVtrFrameImpl(
    frame,
    offX,
    offY,
    frameVw,
    frameVh,
    isMainFrame,
    extractProse,
    undefined,
    iconOpts
  )) as VtrFrameEvalResult;
}

export async function evalVtrMainOrCacheHit(
  frame: Frame,
  frameVw: number,
  frameVh: number,
  cacheCheck?: VtrCacheCheckInput,
  iconOpts?: { iconCacheEpoch?: number; includeAllIconSvgs?: boolean }
): Promise<VtrFrameEvalResult | VtrCacheHitResult> {
  return evalVtrFrameImpl(frame, 0, 0, frameVw, frameVh, true, true, cacheCheck, iconOpts);
}

export async function probeVtrChildFrames(
  page: Page,
  vp: { width: number; height: number },
  iconOpts?: { iconCacheEpoch?: number; includeAllIconSvgs?: boolean }
): Promise<Array<VtrChildFrameProbeResult | null>> {
  const childFrames = page
    .frames()
    .filter((f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url()))
    .slice(0, 6);
  if (childFrames.length === 0) return [];

  return Promise.all(
    childFrames.map((frame) => {
      const inspectFrame = async (): Promise<VtrChildFrameProbeResult | null> => {
        try {
          const fEl = await frame.frameElement();
          const box = (await fEl
            .evaluate(
              (el, dims) => {
                const elem = el as HTMLElement;
                if (!elem || elem.closest('[aria-hidden="true"], [inert]')) return null;
                let cur: HTMLElement | null = elem;
                while (cur) {
                  const cs = window.getComputedStyle(cur);
                  if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) return null;
                  cur = cur.parentElement;
                }
                const selfCs = window.getComputedStyle(elem);
                if (selfCs.pointerEvents === 'none') return null;
                const r = elem.getBoundingClientRect();
                if (r.width < 50 || r.height < 30) return null;
                if (r.bottom <= 4 || r.top >= dims.vh - 4 || r.right <= 4 || r.left >= dims.vw - 4) return null;
                const visL = Math.max(0, r.left);
                const visR = Math.min(dims.vw, r.right);
                const visT = Math.max(0, r.top);
                const visB = Math.min(dims.vh, r.bottom);
                if (visR - visL < 40 || visB - visT < 24) return null;
                const cx = Math.max(1, Math.min(dims.vw - 1, Math.round((visL + visR) / 2)));
                const cy = Math.max(1, Math.min(dims.vh - 1, Math.round((visT + visB) / 2)));
                const hit = document.elementFromPoint(cx, cy);
                if (hit && hit !== elem && !elem.contains(hit)) {
                  if (!hit.contains(elem)) return null;
                  const hr = hit.getBoundingClientRect();
                  if (hr.width > r.width * 1.6 + 24 || hr.height > r.height * 1.6 + 24) return null;
                }
                const ancestorIds: string[] = [];
                let isFloating = false;
                let anc: HTMLElement | null = elem;
                for (let up = 0; up < 12 && anc && anc !== document.body && anc !== document.documentElement; up++, anc = anc.parentElement) {
                  if (up > 0 && up <= 5 && anc.id && !/^(?:root|app|__next|__nuxt)$/i.test(anc.id)) {
                    ancestorIds.push(anc.id);
                  }
                  const acs = window.getComputedStyle(anc);
                  if (acs) {
                    const az = parseInt(acs.zIndex || '0', 10);
                    if (acs.position === 'fixed' || (acs.position === 'absolute' && (Number.isFinite(az) ? az >= 10 : up > 0))) {
                      isFloating = true;
                    }
                  }
                }
                return {
                  x: Math.round(r.left),
                  y: Math.round(r.top),
                  width: Math.round(r.width),
                  height: Math.round(r.height),
                  visW: Math.round(visR - visL),
                  visH: Math.round(visB - visT),
                  title: elem.getAttribute('title') || elem.getAttribute('aria-label') || '',
                  id: elem.id || '',
                  name: elem.getAttribute('name') || '',
                  ariaLabel: elem.getAttribute('aria-label') || '',
                  ancestorIds,
                  isFloating,
                };
              },
              { vw: vp.width, vh: vp.height }
            )
            .catch(() => null)) as VtrChildFrameBox | null;
          if (!box) return null;

          const frameRes = await evalVtrFrame(
            frame,
            box.x,
            box.y,
            box.visW,
            box.visH,
            false,
            box.width >= 180 && box.height >= 120,
            iconOpts
          ).catch(() => null);
          if (!frameRes) return null;
          return { frame, box, frameRes };
        } catch {
          return null;
        }
      };

      return Promise.race([
        inspectFrame(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 350)),
      ]);
    })
  );
}
