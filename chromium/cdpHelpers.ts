import type { Page } from 'patchright';
import type { ActiveControlSnapshot, AxTargetEntry, ChromiumRuntime } from './types.ts';
import { quadToBox } from './runtimeUtils.ts';
import { timeExecSettle } from './execTiming.ts';

export async function resolveCdpTarget(
  runtime: ChromiumRuntime,
  page: Page,
  backendDOMNodeId: number
): Promise<{ cdp: any; box: { x: number; y: number; width: number; height: number } | null; objectId: string | null }> {
  let cdp = await runtime.getCDPSession(page);

  const readBoxFromCdp = async (session: any): Promise<{ x: number; y: number; width: number; height: number } | null> => {
    try {
      const quadsRes = await session.send('DOM.getContentQuads', { backendNodeId: backendDOMNodeId });
      if (Array.isArray(quadsRes?.quads) && quadsRes.quads.length > 0) {
        for (const q of quadsRes.quads) {
          const candidate = quadToBox(q);
          if (candidate && candidate.width > 0 && candidate.height > 0) {
            return candidate;
          }
        }
      }
    } catch {}
    try {
      const boxRes = await session.send('DOM.getBoxModel', { backendNodeId: backendDOMNodeId });
      const candidate = quadToBox(boxRes?.model?.border || boxRes?.model?.content);
      if (candidate && candidate.width > 0 && candidate.height > 0) {
        return candidate;
      }
    } catch {}
    return null;
  };

  let box: { x: number; y: number; width: number; height: number } | null = null;
  try {
    box = await readBoxFromCdp(cdp);
  } catch {
    cdp = await runtime.getCDPSession(page, true);
    box = await readBoxFromCdp(cdp);
  }

  const vp = page.viewportSize() || { width: 1280, height: 800 };
  // Only scroll into view if element is missing box or actually clipped/outside safe viewport bounds
  const isComfortablyInView = Boolean(
    box &&
      box.width > 0 &&
      box.height > 0 &&
      box.x >= 2 &&
      box.y >= 2 &&
      box.x + box.width <= vp.width - 2 &&
      box.y + box.height <= vp.height - 2
  );

  if (!isComfortablyInView) {
    try {
      await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendDOMNodeId }).catch(() => {});
      await timeExecSettle(() => new Promise((r) => setTimeout(r, 35)));
      const scrolledBox = await readBoxFromCdp(cdp);
      if (scrolledBox) box = scrolledBox;
    } catch {}
  }

  let objectId: string | null = null;
  try {
    const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: backendDOMNodeId });
    objectId = resolved?.object?.objectId || null;
  } catch {
    try {
      cdp = await runtime.getCDPSession(page, true);
      const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: backendDOMNodeId });
      objectId = resolved?.object?.objectId || null;
    } catch {}
  }

  if (!box && objectId) {
    try {
      const rectRes = await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          const el = this.nodeType === 3 ? this.parentElement : this;
          if (!el || typeof el.getBoundingClientRect !== 'function') return null;
          let r = el.getBoundingClientRect();
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= vh - 4 || r.right <= 4 || r.left >= vw - 4) {
            el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            r = el.getBoundingClientRect();
          }
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }`,
        returnByValue: true,
      });
      const v = rectRes?.result?.value;
      if (v && v.width > 0 && v.height > 0) {
        box = v;
      }
    } catch {}
  }

  return { cdp, box, objectId };
}

export async function resolveAxEntryBox(
  runtime: ChromiumRuntime,
  page: Page,
  axEntry: AxTargetEntry
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  let offX = axEntry.frameOffX ?? 0;
  let offY = axEntry.frameOffY ?? 0;
  if (axEntry.frame && axEntry.frame !== page.mainFrame()) {
    try {
      const fEl = await axEntry.frame.frameElement();
      const fBox = await fEl.boundingBox();
      if (fBox) {
        offX = fBox.x;
        offY = fBox.y;
      }
    } catch {}
  }

  if (axEntry.frame && axEntry.refKey) {
    const box = await axEntry.frame
      .evaluate(
        ({ refKey, offX: fx, offY: fy }: { refKey: string; offX: number; offY: number }) => {
          const el = (window as any).__aiRefs?.get(refKey);
          if (!el || !el.isConnected || typeof el.getBoundingClientRect !== 'function') return null;
          const vh = window.innerHeight || 800;
          const vw = window.innerWidth || 1280;
          let r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= vh - 4 || r.right <= 4 || r.left >= vw - 4) {
            el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            r = el.getBoundingClientRect();
          }
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + fx, y: r.top + fy, width: r.width, height: r.height };
        },
        { refKey: axEntry.refKey, offX, offY }
      )
      .catch(() => null);
    if (box) return box;
  }
  if (axEntry.backendDOMNodeId) {
    const pt = (await resolveCdpTarget(runtime, page, axEntry.backendDOMNodeId)).box;
    if (pt) {
      return {
        x: pt.x + offX,
        y: pt.y + offY,
        width: pt.width,
        height: pt.height,
      };
    }
  }
  if (axEntry.fallbackPoint) {
    return { x: axEntry.fallbackPoint.x, y: axEntry.fallbackPoint.y, width: 0, height: 0 };
  }
  return null;
}

export async function capturePageJpegBase64(runtime: ChromiumRuntime, page: Page): Promise<string> {
  try {
    const cdp = await runtime.getCDPSession(page);
    const shotPromise = cdp
      .send('Page.captureScreenshot', { format: 'jpeg', quality: 62, optimizeForSpeed: true })
      .catch(async () => {
        const freshCdp = await runtime.getCDPSession(page, true);
        return freshCdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 62, optimizeForSpeed: true });
      });
    const res: any = await Promise.race([
      shotPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 950)),
    ]);
    if (res?.data && typeof res.data === 'string' && res.data.length > 0) {
      return `data:image/jpeg;base64,${res.data}`;
    }
  } catch {}

  try {
    const screenshotBuffer = await page.screenshot({
      type: 'jpeg',
      quality: 62,
      animations: 'disabled',
      timeout: 1100,
    });
    return `data:image/jpeg;base64,${screenshotBuffer.toString('base64')}`;
  } catch (e) {
    console.warn('Screenshot capture notice:', e);
    return '';
  }
}

export async function captureClipPng(
  page: Page,
  clip: { x: number; y: number; width: number; height: number }
): Promise<Buffer | null> {
  try {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const x = Math.max(0, Math.min(vp.width - 2, Math.round(clip.x)));
    const y = Math.max(0, Math.min(vp.height - 2, Math.round(clip.y)));
    const width = Math.max(2, Math.min(vp.width - x, Math.round(clip.width)));
    const height = Math.max(2, Math.min(vp.height - y, Math.round(clip.height)));
    return await page.screenshot({
      type: 'png',
      clip: { x, y, width, height },
      animations: 'disabled',
      timeout: 700,
    });
  } catch {
    return null;
  }
}

// Wait just until interactive/readable DOM renders after commit (avoids trailing <script defer> stalls AND unhydrated empty SPAs)
export async function waitForDomReady(page: Page, maxWaitMs: number = 650): Promise<void> {
  return timeExecSettle(async () => {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (page.isClosed()) return;
      const status = await page
        .evaluate(() => {
          const rs = document.readyState;
          const body = document.body;
          if (!body) return 'wait';
          const hasMainContent = Boolean(
            document.querySelector('main a[href], [role="main"] a[href], #search a[href], #rso a[href], article p, article h1, article h2')
          );
          if (hasMainContent) return 'ready';
          if (rs === 'loading') return 'wait';
          const interactiveLen = document.querySelectorAll(
            'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="searchbox"]'
          ).length;
          if (interactiveLen >= 3) return 'ready';
          const contentLen = document.querySelectorAll('h1, h2, h3, p, article, main, li').length;
          if (contentLen >= 3) return 'ready';
          if (rs === 'complete') {
            const hasEmptySpaRoot = interactiveLen === 0 && Boolean(document.querySelector('#root, #app, #__next'));
            if (!hasEmptySpaRoot) return 'ready';
          }
          return 'wait';
        })
        .catch((err: any) => {
          const msg = String(err?.message || '');
          return msg.includes('Target closed') || msg.includes('Session closed') ? 'done' : 'wait';
        });
      if (status === 'ready' || status === 'done') return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await new Promise((r) => setTimeout(r, Math.min(40, remaining)));
    }
  });
}

export async function readActiveControlSnapshot(page: Page): Promise<ActiveControlSnapshot> {
  return page
    .evaluate(() => {
      let ae: Element | null = document.activeElement;
      let d = 0;
      while (ae && d < 8) {
        d++;
        if ((ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement) {
          ae = (ae as HTMLElement).shadowRoot!.activeElement;
          continue;
        }
        if (ae.tagName === 'IFRAME') {
          try {
            const idoc = (ae as HTMLIFrameElement).contentDocument;
            if (idoc && idoc.activeElement) {
              ae = idoc.activeElement;
              continue;
            }
          } catch {
            break;
          }
        }
        break;
      }
      let value = '';
      let isCombobox = false;
      let isSearchbox = false;
      let hasActiveOption = false;
      let expanded = false;
      if (ae && ae !== document.body && ae !== document.documentElement) {
        const tag = ae.tagName;
        const role = (ae.getAttribute('role') || '').toLowerCase();
        const inpType = tag === 'INPUT' ? String((ae as HTMLInputElement).type || 'text').toLowerCase() : '';
        const labelHint = `${ae.getAttribute('aria-label') || ''} ${ae.getAttribute('placeholder') || ''} ${ae.getAttribute('name') || ''} ${ae.id || ''}`.toLowerCase();
        const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(labelHint);
        isSearchbox =
          role === 'searchbox' ||
          inpType === 'search' ||
          (!isStructuredPicker &&
            (/\b(?:search|query|keyword|find|lookup|q)\b/i.test(labelHint) || /twotabsearch|searchbox/i.test(labelHint)));
        expanded = ae.getAttribute('aria-expanded') === 'true';
        isCombobox =
          !isSearchbox &&
          (role === 'combobox' ||
            isStructuredPicker ||
            Boolean(ae.getAttribute('aria-autocomplete')) ||
            ae.getAttribute('aria-haspopup') === 'listbox' ||
            Boolean(ae.getAttribute('list')) ||
            Boolean(ae.getAttribute('aria-controls')));
        const activeDesc = ae.getAttribute('aria-activedescendant');
        if (activeDesc && document.getElementById(activeDesc)) {
          hasActiveOption = true;
        }
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          value = String((ae as HTMLInputElement).value || '');
        } else if ((ae as HTMLElement).isContentEditable) {
          value = String((ae as HTMLElement).textContent || '');
        }
      }
      const optEls = document.querySelectorAll(
        '[role="option"], [role="menuitem"], [role="listbox"] li, [role="listbox"] button, [role="listbox"] > div, [role="menu"] li, ' +
        '.notion-overlay-container [role="button"], [data-radix-popper-content-wrapper] button, ' +
        '[data-floating-ui-portal] button, .MuiPopover-root button, .ant-popover button'
      );
      let visibleOpts = 0;
      const optSamples: string[] = [];
      for (let i = 0; i < optEls.length && i < 60; i++) {
        const o = optEls[i] as HTMLElement;
        if (o.closest && o.closest('[aria-hidden="true"], [inert]')) continue;
        const optText = (o.textContent || '').replace(/\s+/g, ' ').trim();
        if (!optText) continue;
        const r = o.getBoundingClientRect();
        if (r.width >= 6 && r.height >= 6) {
          const cs = window.getComputedStyle(o);
          if (cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0) {
            visibleOpts++;
            if (optSamples.length < 4) optSamples.push(optText.slice(0, 32));
            if (o.getAttribute('aria-selected') === 'true') hasActiveOption = true;
          }
        }
      }
      return {
        value: value.trim().slice(0, 120),
        isCombobox,
        isSearchbox,
        hasOpenListbox: expanded || visibleOpts > 0,
        hasActiveOption,
        optionCount: visibleOpts,
        optionsSig: visibleOpts > 0 ? `${visibleOpts}|${optSamples.join('||')}` : '',
      };
    })
    .catch(() => ({ value: '', isCombobox: false, isSearchbox: false, hasOpenListbox: false, hasActiveOption: false, optionCount: 0, optionsSig: '' }));
}

export function resolveUrlFromRef(linkMap: ReadonlyMap<string, string>, ref: string): string | null {
  if (!ref) return null;
  const cleanRef = ref.replace(/^[#\[]/, '').replace(/[\]]$/, '').trim();
  if (linkMap.has(cleanRef)) return linkMap.get(cleanRef)!;
  if (linkMap.has(`#${cleanRef}`)) return linkMap.get(`#${cleanRef}`)!;
  if (linkMap.has(`L${cleanRef}`)) return linkMap.get(`L${cleanRef}`)!;
  return null;
}

export function hasRecentDocNavigation(
  pageInFlightRequests: WeakMap<Page, Map<any, number>>,
  page: Page,
  sinceMs: number = 2500
): boolean {
  const reqMap = pageInFlightRequests.get(page);
  if (!reqMap || reqMap.size === 0) return false;
  const now = Date.now();
  for (const [req, ts] of reqMap.entries()) {
    if (now - ts > sinceMs) continue;
    try {
      if (typeof req.resourceType === 'function' && req.resourceType() === 'document' && (!req.frame || req.frame() === page.mainFrame())) {
        return true;
      }
    } catch {}
  }
  return false;
}

export async function readQuickDomSig(page: Page, targetFrame?: any, fastPoll: boolean = false): Promise<string> {
  const mainPromise = page
    .evaluate((skipElCount: boolean) => {
      const w = window as any;
      const fn: any = {};
      if (!w.__aiObsInstalled && document.documentElement) {
        w.__aiObsInstalled = true;
        w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
        w.__aiMajorDomEpoch = (w.__aiMajorDomEpoch || 0) + 1;
        const NOISE_TAGS: Record<string, number> = {
          SVG: 1,
          IMG: 1,
          PICTURE: 1,
          SOURCE: 1,
          VIDEO: 1,
          SCRIPT: 1,
          STYLE: 1,
          LINK: 1,
          META: 1,
          NOSCRIPT: 1,
        };
        fn.bump = (records?: any) => {
          let anyMeaningful = false;
          let anyMajor = false;
          if (Array.isArray(records) && records.length > 0) {
            for (let ri = 0; ri < records.length; ri++) {
              const rec = records[ri];
              const t = rec?.target as any;
              if (!t) {
                anyMeaningful = true;
                anyMajor = true;
                break;
              }
              const tTag = t.tagName ? String(t.tagName).toUpperCase() : '';
              if (t.ownerSVGElement || NOISE_TAGS[tTag]) continue;
              if (rec.type === 'attributes' && rec.attributeName === 'class') {
                anyMeaningful = true;
                const role = t.getAttribute ? String(t.getAttribute('role') || '').toLowerCase() : '';
                if (
                  tTag === 'DIALOG' ||
                  role === 'dialog' ||
                  role === 'menu' ||
                  role === 'listbox' ||
                  role === 'option' ||
                  role === 'combobox' ||
                  role === 'tab' ||
                  role === 'alert'
                ) {
                  anyMajor = true;
                }
              } else {
                anyMeaningful = true;
                anyMajor = true;
              }
              if (anyMeaningful && anyMajor) break;
            }
            if (!anyMeaningful) return;
          } else {
            anyMeaningful = true;
            anyMajor = true;
          }
          if (anyMeaningful) w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
          if (anyMajor) w.__aiMajorDomEpoch = (w.__aiMajorDomEpoch || 0) + 1;
        };
        try {
          const obs = new MutationObserver(fn.bump);
          obs.observe(document.documentElement, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: [
              'class',
              'hidden',
              'disabled',
              'aria-expanded',
              'aria-selected',
              'aria-checked',
              'aria-hidden',
              'inert',
              'open',
              'value',
            ],
          });
          w.__aiObs = obs;
        } catch {}
        document.addEventListener('input', fn.bump, true);
        document.addEventListener('change', fn.bump, true);
        document.addEventListener('toggle', fn.bump, true);
      }

      let ae: Element | null = document.activeElement;
      let depth = 0;
      while (ae && depth < 8) {
        depth++;
        const sr = (ae as HTMLElement).shadowRoot;
        if (sr && sr.activeElement) {
          ae = sr.activeElement;
          continue;
        }
        if (ae.tagName === 'IFRAME') {
          try {
            const iDoc = (ae as HTMLIFrameElement).contentDocument;
            if (iDoc && iDoc.activeElement) {
              ae = iDoc.activeElement;
              continue;
            }
          } catch {}
        }
        break;
      }
      const elCount = skipElCount ? 0 : document.getElementsByTagName('*').length;
      const aeEl = ae as HTMLElement | null;
      const exp = aeEl ? aeEl.getAttribute('aria-expanded') || '' : '';
      const chk = aeEl ? aeEl.getAttribute('aria-checked') || (aeEl as HTMLInputElement).checked || '' : '';
      const sel = aeEl ? aeEl.getAttribute('aria-selected') || '' : '';
      const aeEditable =
        aeEl &&
        (aeEl.tagName === 'INPUT' ||
          aeEl.tagName === 'TEXTAREA' ||
          aeEl.tagName === 'SELECT' ||
          aeEl.isContentEditable)
          ? '1'
          : '0';
      const val = aeEl && (aeEl.tagName === 'INPUT' || aeEl.tagName === 'TEXTAREA') ? String((aeEl as HTMLInputElement).value || '').slice(0, 40) : '';
      let aePath = '';
      let cur: Element | null = ae;
      let steps = 0;
      while (cur && steps < 4) {
        let idx = 0;
        let sib = cur.previousElementSibling;
        while (sib) {
          idx++;
          sib = sib.previousElementSibling;
        }
        const safeId = (cur.id || '').replace(/:/g, '_');
        aePath += `${cur.tagName}#${safeId}[${idx}]>`;
        cur = cur.parentElement;
        steps++;
      }
      const aeName = aeEl
        ? (aeEl.getAttribute('name') || aeEl.getAttribute('placeholder') || aeEl.getAttribute('aria-label') || '')
            .replace(/:/g, ' ')
            .slice(0, 24)
        : '';
      return `${w.__aiDomEpoch || 0}:${elCount}:${Math.round(window.scrollY || 0)}:${aePath}:${aeName}:${exp}:${chk}:${sel}:${aeEditable}:${val}`;
    }, fastPoll)
    .catch((err: any) => {
      const msg = String(err?.message || '');
      if (/Execution context was destroyed|Cannot find context|frame was detached|Target closed/i.test(msg)) {
        return '__NAV__';
      }
      return '';
    });

  if (targetFrame && targetFrame !== page.mainFrame()) {
    const framePromise = targetFrame
      .evaluate((skipElCount: boolean) => {
        const w = window as any;
        const fn: any = {};
        if (!w.__aiObsInstalled && document.documentElement) {
          w.__aiObsInstalled = true;
          w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
          fn.bump = (records?: any) => {
            if (Array.isArray(records) && records.length > 0) {
              let meaningful = false;
              for (let ri = 0; ri < records.length; ri++) {
                const t = records[ri]?.target as any;
                if (!t) {
                  meaningful = true;
                  break;
                }
                if (t.ownerSVGElement || t.tagName === 'svg' || t.tagName === 'SVG') continue;
                meaningful = true;
                break;
              }
              if (!meaningful) return;
            }
            w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
          };
          try {
            const obs = new MutationObserver(fn.bump);
            obs.observe(document.documentElement, {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
              attributeFilter: ['class', 'hidden', 'disabled', 'aria-expanded', 'aria-selected', 'aria-checked', 'open', 'value'],
            });
            w.__aiObs = obs;
          } catch {}
          document.addEventListener('input', fn.bump, true);
          document.addEventListener('change', fn.bump, true);
        }
        const elCount = skipElCount ? 0 : document.getElementsByTagName('*').length;
        return `${w.__aiDomEpoch || 0}:${elCount}:${Math.round(window.scrollY || 0)}`;
      }, fastPoll)
      .catch((err: any) => {
        const msg = String(err?.message || '');
        if (/Execution context was destroyed|Cannot find context|frame was detached|Target closed/i.test(msg)) {
          return '__NAV__';
        }
        return '';
      });
    const [mSig, fSig] = await Promise.all([mainPromise, framePromise]);
    if (mSig === '__NAV__' || fSig === '__NAV__') return '__NAV__';
    return fSig ? `${mSig}|f:${fSig}` : mSig;
  }

  return mainPromise;
}

export async function waitFastSettle(
  runtime: ChromiumRuntime,
  page: Page,
  preUrl: string,
  initialPagesCount: number,
  preDomSig: string,
  maxWaitMs: number = 140,
  targetFrame?: any,
  ignoreNonInputFocusOnly: boolean = false
): Promise<boolean> {
  return timeExecSettle(async () => {
    const start = Date.now();
    let step = 0;
    // Strip static elCount (and optionally focus on non-editable buttons/divs) when polling fast
    const stripElCount = (sig: string): string => {
      if (!sig || sig === '__NAV__') return sig;
      const parts = sig.split('|f:');
      const normalizeMain = (m: string): string => {
        const fields = m.split(':');
        if (fields.length >= 2) fields[1] = '0';
        if (ignoreNonInputFocusOnly && fields.length >= 9 && fields[8] !== '1') {
          fields[3] = '';
          fields[4] = '';
        }
        return fields.join(':');
      };
      const normMain = normalizeMain(parts[0]);
      const normFrame = parts[1] ? parts[1].replace(/^(\d+):\d+:/, '$1:0:') : '';
      return normFrame ? `${normMain}|f:${normFrame}` : normMain;
    };
    const baseSig = stripElCount(preDomSig);

    while (Date.now() - start < maxWaitMs) {
      await new Promise((r) => setTimeout(r, step === 0 ? 18 : 30));
      step++;
      const pagesNow = (runtime.context?.pages() || []).length;
      if (
        pagesNow > initialPagesCount ||
        page.url() !== preUrl ||
        hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1200)
      ) {
        return true;
      }
      const sigNow = await readQuickDomSig(page, targetFrame, true);
      if (sigNow === '__NAV__') return true;
      if (sigNow && stripElCount(sigNow) !== baseSig) return true;
    }
    return false;
  });
}

export interface OverlayAnimationProbe {
  hasPendingOverlay: boolean;
  activeOverlayCount: number;
  totalOverlayItems: number;
}

export async function probeOverlayAnimationState(
  page: Page,
  targetFrame?: any
): Promise<OverlayAnimationProbe> {
  const probeInDoc = (evalTarget: any): Promise<OverlayAnimationProbe> =>
    evalTarget
      .evaluate(() => {
        const PORTAL_SEL =
          'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], ' +
          '.notion-overlay-container, .atlaskit-portal, .atlaskit-portal-container, [data-ds--portal], ' +
          '[data-radix-menu-content], [data-radix-popper-content-wrapper], [data-floating-ui-portal], ' +
          '[data-popper-placement], .MuiPopover-root, .MuiMenu-root > .MuiPaper-root, ' +
          '.ant-popover:not(.ant-popover-hidden), .ant-dropdown:not(.ant-dropdown-hidden), ' +
          '.ant-select-dropdown:not(.ant-select-dropdown-hidden), .tippy-box';
        const ITEM_SEL =
          'a, button, [role="menuitem"], [role="option"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="button"], input, textarea, select, [tabindex]:not([tabindex="-1"])';

        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const seen = new Set<Element>();
        const overlayRoots: HTMLElement[] = [];

        const matched = document.querySelectorAll(PORTAL_SEL);
        for (let i = 0; i < matched.length; i++) {
          const el = matched[i] as HTMLElement;
          if (!el || seen.has(el)) continue;
          seen.add(el);
          overlayRoots.push(el);
        }

        // Also inspect trailing high-z floating portals appended directly to document.body
        if (document.body && document.body.children) {
          const kids = document.body.children;
          for (let k = Math.max(0, kids.length - 16); k < kids.length; k++) {
            const child = kids[k] as HTMLElement;
            if (!child || seen.has(child)) continue;
            const cTag = child.tagName;
            if (cTag === 'SCRIPT' || cTag === 'STYLE' || cTag === 'LINK' || cTag === 'MAIN' || cTag === 'HEADER' || cTag === 'NAV' || cTag === 'FOOTER') {
              continue;
            }
            if (child.id === 'root' || child.id === 'app' || child.id === '__next') continue;
            const cs = window.getComputedStyle(child);
            if (!cs || cs.display === 'none') continue;
            const pos = cs.position;
            const z = Number.parseInt(cs.zIndex || '0', 10) || 0;
            if ((pos === 'fixed' || pos === 'absolute') && z >= 50) {
              seen.add(child);
              overlayRoots.push(child);
            } else if (z >= 200) {
              seen.add(child);
              overlayRoots.push(child);
            }
          }
        }

        let activeOverlayCount = 0;
        let totalOverlayItems = 0;
        let hasPendingAnimation = false;
        let hasEmptyVisibleOverlay = false;

        const ovFn: any = {};
        ovFn.hasRunningFiniteFade = (node: HTMLElement): boolean => {
          try {
            if (typeof node.getAnimations === 'function') {
              const anims = node.getAnimations();
              for (let a = 0; a < anims.length; a++) {
                const anim: any = anims[a];
                if (anim && anim.playState === 'running') {
                  const timing = anim.effect && typeof anim.effect.getTiming === 'function' ? anim.effect.getTiming() : null;
                  const iterations = timing ? timing.iterations : 1;
                  if (iterations !== Infinity) {
                    return true;
                  }
                }
              }
            }
          } catch {}
          return false;
        };

        for (let i = 0; i < overlayRoots.length; i++) {
          const root = overlayRoots[i];
          if (!root.isConnected) continue;
          if (root.closest && root.closest('[aria-hidden="true"], [inert]')) continue;
          const cs = window.getComputedStyle(root);
          if (!cs || cs.display === 'none') continue;

          // Check outer root and first wrapper (for full-screen portal wrappers like .atlaskit-portal)
          let panel: HTMLElement = root;
          const rRect = root.getBoundingClientRect();
          if (rRect.width >= vw * 0.9 && rRect.height >= vh * 0.9 && root.firstElementChild) {
            const inner = root.firstElementChild as HTMLElement;
            const ir = inner.getBoundingClientRect();
            if (ir.width >= 16 && ir.height >= 12) {
              panel = inner;
            }
          }

          const pcs = panel === root ? cs : window.getComputedStyle(panel);
          if (!pcs || pcs.display === 'none') continue;
          const pr = panel.getBoundingClientRect();
          const hasSize = pr.width >= 16 && pr.height >= 12;
          if (!hasSize) continue;

          const op = Number(pcs.opacity);
          const visHidden = pcs.visibility === 'hidden' || cs.visibility === 'hidden';
          const textLen = (panel.textContent || '').trim().length;
          const items = panel.querySelectorAll(ITEM_SEL);

          let visibleItemsInOverlay = 0;
          for (let j = 0; j < items.length && j < 40; j++) {
            const it = items[j] as HTMLElement;
            const ics = window.getComputedStyle(it);
            if (!ics || ics.display === 'none') continue;
            const ir = it.getBoundingClientRect();
            if (ir.width >= 6 && ir.height >= 6) {
              visibleItemsInOverlay++;
            }
          }

          // Ignore completely dormant invisible backdrops with no content or animation
          if ((Number.isNaN(op) ? 1 : op) <= 0 && !ovFn.hasRunningFiniteFade(root) && !ovFn.hasRunningFiniteFade(panel)) {
            continue;
          }

          activeOverlayCount++;
          totalOverlayItems += visibleItemsInOverlay;

          if ((Number.isFinite(op) && op < 0.92) || visHidden || ovFn.hasRunningFiniteFade(root) || ovFn.hasRunningFiniteFade(panel)) {
            hasPendingAnimation = true;
          }

          const isDedicatedMenuOrPortal =
            panel.matches('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-popper-placement], .MuiMenu-root > .MuiPaper-root, .ant-dropdown, .ant-select-dropdown') ||
            root.matches('.atlaskit-portal, .atlaskit-portal-container, [data-ds--portal]');
          if (isDedicatedMenuOrPortal && visibleItemsInOverlay === 0 && textLen < 4) {
            hasEmptyVisibleOverlay = true;
          }
        }

        // Also check expanded popup triggers that haven't populated items yet
        let hasEmptyExpandedPopupTrigger = false;
        const expandedTriggers = document.querySelectorAll(
          '[aria-expanded="true"][aria-haspopup], [role="combobox"][aria-expanded="true"], [aria-expanded="true"][aria-controls]'
        );
        for (let t = 0; t < expandedTriggers.length && t < 12; t++) {
          const trig = expandedTriggers[t] as HTMLElement;
          if (!trig || trig.closest('[aria-hidden="true"], [inert]')) continue;
          const tr = trig.getBoundingClientRect();
          if (tr.width < 4 || tr.height < 4 || tr.bottom <= 0 || tr.top >= vh) continue;

          const hasPopup = Boolean(trig.getAttribute('aria-haspopup')) || (trig.getAttribute('role') || '').toLowerCase() === 'combobox';
          const ctrlId = (trig.getAttribute('aria-controls') || '').trim();
          const ctrlEl = ctrlId ? document.getElementById(ctrlId.split(/\s+/)[0]) : null;
          if (ctrlEl) {
            const ctrlRole = (ctrlEl.getAttribute('role') || '').toLowerCase();
            if (hasPopup || ctrlRole === 'menu' || ctrlRole === 'listbox' || ctrlRole === 'dialog') {
              const ctrlCs = window.getComputedStyle(ctrlEl);
              const ctrlOp = Number(ctrlCs?.opacity);
              if (ctrlCs && ctrlCs.display !== 'none' && ((Number.isFinite(ctrlOp) && ctrlOp < 0.92) || ovFn.hasRunningFiniteFade(ctrlEl))) {
                hasPendingAnimation = true;
              }
              const ctrlItems = ctrlEl.querySelectorAll(ITEM_SEL).length;
              if (ctrlItems === 0 && (ctrlEl.textContent || '').trim().length < 4) {
                hasEmptyExpandedPopupTrigger = true;
              }
            }
          } else if (hasPopup && totalOverlayItems === 0) {
            hasEmptyExpandedPopupTrigger = true;
          }
        }

        return {
          hasPendingOverlay: hasPendingAnimation || hasEmptyVisibleOverlay || hasEmptyExpandedPopupTrigger,
          activeOverlayCount,
          totalOverlayItems,
        };
      })
      .catch(() => ({ hasPendingOverlay: false, activeOverlayCount: 0, totalOverlayItems: 0 }));

  const mainProbe = await probeInDoc(page);
  if (mainProbe.hasPendingOverlay) return mainProbe;
  if (targetFrame && targetFrame !== page.mainFrame()) {
    const frameProbe = await probeInDoc(targetFrame);
    if (frameProbe.hasPendingOverlay) return frameProbe;
    return {
      hasPendingOverlay: false,
      activeOverlayCount: mainProbe.activeOverlayCount + frameProbe.activeOverlayCount,
      totalOverlayItems: mainProbe.totalOverlayItems + frameProbe.totalOverlayItems,
    };
  }
  return mainProbe;
}

export async function waitConditionSpecificOverlaySettle(
  runtime: ChromiumRuntime,
  page: Page,
  preUrl: string,
  targetFrame?: any,
  maxWaitMs: number = 400
): Promise<{ waitedMs: number; settledOverlay: boolean }> {
  return timeExecSettle(async () => {
    const initialProbe = await probeOverlayAnimationState(page, targetFrame);
    if (!initialProbe.hasPendingOverlay) {
      return { waitedMs: 0, settledOverlay: false };
    }

    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 25));
      if (
        page.isClosed() ||
        page.url() !== preUrl ||
        hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1200)
      ) {
        return { waitedMs: Date.now() - start, settledOverlay: true };
      }
      const probe = await probeOverlayAnimationState(page, targetFrame);
      if (!probe.hasPendingOverlay) {
        return { waitedMs: Date.now() - start, settledOverlay: true };
      }
    }
    return { waitedMs: Date.now() - start, settledOverlay: false };
  });
}

export async function verifyTargetAtPoint(
  page: Page,
  x: number,
  y: number,
  expectedName: string
): Promise<{ ok: boolean; reason?: string }> {
  return page
    .evaluate(
      ({ px, py, expName }) => {
        let hit = document.elementFromPoint(px, py) as HTMLElement | null;
        let sdDepth = 0;
        while (hit && (hit as HTMLElement).shadowRoot && sdDepth < 6) {
          sdDepth++;
          const innerHit = (hit as HTMLElement).shadowRoot!.elementFromPoint(px, py) as HTMLElement | null;
          if (!innerHit || innerHit === hit) break;
          hit = innerHit;
        }
        if (!hit) return { ok: false, reason: 'No element at target coordinates' };
        if (hit.tagName === 'CANVAS' || hit.tagName === 'IFRAME') return { ok: true };
        const interactive =
          (hit.closest(
            'button, a, input, textarea, select, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="combobox"], [role="checkbox"], [role="radio"], [contenteditable="true"], [onclick]'
          ) as HTMLElement | null) || hit;

        let labelText = '';
        if (interactive.id) {
          try {
            const extLabels = document.querySelectorAll(`label[for="${CSS.escape(interactive.id)}"]`);
            for (let i = 0; i < extLabels.length; i++) {
              const lt = ((extLabels[i] as HTMLElement).innerText || extLabels[i].textContent || '').trim();
              if (lt) labelText += ` ${lt}`;
            }
          } catch {}
        }
        const parentLabel = interactive.closest('label') as HTMLElement | null;
        if (parentLabel) {
          const plt = (parentLabel.innerText || parentLabel.textContent || '').trim();
          if (plt) labelText += ` ${plt}`;
        }
        const labelledByIds = (interactive.getAttribute('aria-labelledby') || '').trim();
        if (labelledByIds) {
          for (const lid of labelledByIds.split(/\s+/)) {
            const lEl = document.getElementById(lid);
            if (lEl) {
              const lt = (lEl.innerText || lEl.textContent || '').trim();
              if (lt) labelText += ` ${lt}`;
            }
          }
        }

        const actualLabel = [
          interactive.getAttribute('aria-label') || '',
          labelText,
          interactive.getAttribute('title') || '',
          interactive.getAttribute('placeholder') || '',
          interactive.getAttribute('name') || '',
          interactive.id || '',
          interactive.innerText || interactive.textContent || '',
        ]
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

        const expNorm = String(expName || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const actNorm = actualLabel.toLowerCase();
        if (expNorm && actNorm && expNorm.length >= 2) {
          if (actNorm.includes(expNorm) || expNorm.includes(actNorm)) return { ok: true };
          const expTokens = expNorm.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
          if (expTokens.length > 0 && expTokens.some((tok) => actNorm.includes(tok))) {
            return { ok: true };
          }
          if (
            interactive.tagName === 'INPUT' &&
            (interactive.getAttribute('role') === 'searchbox' ||
              (interactive as HTMLInputElement).type === 'search' ||
              /\bsearch\b/.test(expNorm)) &&
            /\bsearch\b/.test(actNorm)
          ) {
            return { ok: true };
          }
          return { ok: false, reason: `Expected "${expName}" at (${px}, ${py}) but found "${actualLabel.slice(0, 60)}"` };
        }
        return { ok: true };
      },
      { px: x, py: y, expName: expectedName }
    )
    .catch(() => ({ ok: true }));
}
