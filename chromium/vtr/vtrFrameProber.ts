import type { Frame, Page } from 'patchright';
import { isNoisyAdFrameUrl } from '../runtimeUtils.ts';
import { registerBrowserContainerGrouping } from './browserContainerGrouping.ts';
import { registerBrowserDomObserver } from './browserDomObserver.ts';
import { runBrowserVtrRender } from './browserDomWalker.ts';
import { registerBrowserNamingAndIcons } from './browserNamingAndIcons.ts';
import { registerBrowserPortalDiscovery } from './browserPortalDiscovery.ts';
import { registerBrowserRoleResolver } from './browserRoleResolver.ts';
import { registerBrowserTableHeaders } from './browserTableHeaders.ts';
import { registerBrowserVisibility } from './browserVisibility.ts';
import type { VtrChildFrameBox, VtrChildFrameProbeResult, VtrFrameEvalResult } from './types.ts';

export async function evalVtrFrame(
  frame: Frame,
  offX: number,
  offY: number,
  frameVw: number,
  frameVh: number,
  isMainFrame: boolean,
  extractProse: boolean
): Promise<VtrFrameEvalResult> {
  await Promise.all([
    frame.evaluate(registerBrowserDomObserver),
    frame.evaluate(registerBrowserPortalDiscovery),
    frame.evaluate(registerBrowserNamingAndIcons),
    frame.evaluate(registerBrowserContainerGrouping),
    frame.evaluate(registerBrowserVisibility),
    frame.evaluate(registerBrowserTableHeaders),
    frame.evaluate(registerBrowserRoleResolver),
  ]);

  return frame.evaluate(runBrowserVtrRender, {
    offX,
    offY,
    vw: frameVw,
    vh: frameVh,
    isMain: isMainFrame,
    includeProse: extractProse,
  });
}

export async function probeVtrChildFrames(
  page: Page,
  vp: { width: number; height: number }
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
            box.width >= 180 && box.height >= 120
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
