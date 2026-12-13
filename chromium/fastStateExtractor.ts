import type { Page } from 'patchright';
import type { UiProfile } from '../src/types/browser.ts';
import type {
  ChromiumRuntime,
  FocusedElementInfo,
  RealBrowserState,
  ScrollablePaneInfo,
} from './types.ts';
import { isNoisyAdFrameUrl } from './runtimeUtils.ts';
import { classifyUiProfile } from './uiClassifier.ts';
import { waitForDomReady } from './cdpHelpers.ts';
import {
  classifyAxtIcons,
  type AxtIconClassification,
  type AxtIconInput,
} from './axtIcons/index.ts';

export interface FastStateExtractResult {
  title: string;
  accessibilityTree: string;
  elementCount: number;
  offscreenElements: {
    aboveCount: number;
    belowCount: number;
    aboveSamples: string[];
    belowSamples: string[];
  };
  hasCanvas: boolean;
  hasWorkspaceCanvas: boolean;
  uiProfile: UiProfile;
  focusedElement: FocusedElementInfo | null;
  quickDomSig: string;
  pageScrollYVal: number;
  pageText: string;
  pageTextMeta: NonNullable<RealBrowserState['pageTextMeta']>;
  scrollProgress: NonNullable<RealBrowserState['scrollProgress']>;
  scrollablePanes: ScrollablePaneInfo[];
  suspectedClosedShadow: boolean;
}

export async function extractFastState(
  runtime: ChromiumRuntime,
  page: Page,
  options?: { waitForIconClip?: boolean }
): Promise<FastStateExtractResult> {
  runtime.axTargetMap.clear();
  runtime.linkMap.clear();

  const vp = page.viewportSize() || { width: 1280, height: 800 };

  const evalFastFrame = (
    frame: any,
    offX: number,
    offY: number,
    frameVw: number,
    frameVh: number,
    isMainFrame: boolean,
    extractText: boolean
  ) => {
    return frame.evaluate(
      ({
        offX: fOffX,
        offY: fOffY,
        vw,
        vh,
        isMain,
        wantText,
      }: {
        offX: number;
        offY: number;
        vw: number;
        vh: number;
        isMain: boolean;
        wantText: boolean;
      }) => {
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
                if (rec.type === 'attributes') {
                  const attr = rec.attributeName;
                  if (attr === 'class') {
                    anyMeaningful = true;
                    const role = t.getAttribute ? String(t.getAttribute('role') || '').toLowerCase() : '';
                    if (
                      tTag === 'DIALOG' ||
                      tTag === 'BUTTON' ||
                      tTag === 'A' ||
                      tTag === 'INPUT' ||
                      tTag === 'SELECT' ||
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
                } else if (rec.type === 'childList') {
                  let hasNonTrivial = false;
                  const added = rec.addedNodes;
                  const removed = rec.removedNodes;
                  if (added) {
                    for (let a = 0; a < added.length; a++) {
                      const an = added[a] as any;
                      if (an.nodeType === 3) {
                        if (an.nodeValue && an.nodeValue.trim()) {
                          hasNonTrivial = true;
                          break;
                        }
                      } else if (an.nodeType === 1) {
                        const at = String(an.tagName || '').toUpperCase();
                        if (!NOISE_TAGS[at]) {
                          hasNonTrivial = true;
                          break;
                        }
                      }
                    }
                  }
                  if (!hasNonTrivial && removed) {
                    for (let r = 0; r < removed.length; r++) {
                      const rn = removed[r] as any;
                      if (rn.nodeType === 3) {
                        if (rn.nodeValue && rn.nodeValue.trim()) {
                          hasNonTrivial = true;
                          break;
                        }
                      } else if (rn.nodeType === 1) {
                        const rt = String(rn.tagName || '').toUpperCase();
                        if (!NOISE_TAGS[rt]) {
                          hasNonTrivial = true;
                          break;
                        }
                      }
                    }
                  }
                  if (hasNonTrivial) {
                    anyMeaningful = true;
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

        const refMap = new Map<string, Element>();
        w.__aiRefs = refMap;
        let refSeq = 0;

        const docEl = document.scrollingElement || document.documentElement;
        const body = document.body;
        const docVw = window.innerWidth || vw || 1280;
        const docVh = window.innerHeight || vh || 800;

        const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
        const pageScrollHeight = Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0, docVh);
        const pageMaxScrollY = Math.max(0, pageScrollHeight - docVh);

        fn.sanitize = (raw: any, maxLen: number): string => {
          if (raw === undefined || raw === null) return '';
          return String(raw)
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(/"/g, "'")
            .trim()
            .slice(0, maxLen);
        };

        // Detect active visible modal (if any) and determine whether it actually blocks the main page
        let activeModalEl: HTMLElement | null = null;
        let activeModalArea = 0;
        let activeModalRect: DOMRect | null = null;
        let isBlockingModal = false;
        const modalCandidates = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
        for (let m = 0; m < modalCandidates.length; m++) {
          const mel = modalCandidates[m] as HTMLElement;
          if (mel.closest && mel.closest('[aria-hidden="true"], [inert]')) continue;
          const mcs = window.getComputedStyle(mel);
          if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0 || mcs.pointerEvents === 'none') continue;
          const hasModalContent =
            ((mel.textContent || '').trim().length > 0) ||
            Boolean(mel.querySelector('a, button, input, select, textarea, [role], [contenteditable]'));
          if (!hasModalContent) continue;
          const mr = mel.getBoundingClientRect();
          const mVisW = Math.min(docVw, mr.right) - Math.max(0, mr.left);
          const mVisH = Math.min(docVh, mr.bottom) - Math.max(0, mr.top);
          if (mVisW >= 60 && mVisH >= 40) {
            const area = mVisW * mVisH;
            if (area >= activeModalArea) {
              activeModalArea = area;
              activeModalEl = mel;
              activeModalRect = mr;
            }
          }
        }

        if (activeModalEl && activeModalRect) {
          const vpArea = Math.max(1, docVw * docVh);
          const centerHit = document.elementFromPoint(Math.round(docVw / 2), Math.round(docVh / 2));
          const centerBlocked = Boolean(centerHit && (centerHit === activeModalEl || activeModalEl.contains(centerHit)));
          const mr = activeModalRect;
          const outsidePts: Array<[number, number]> = [];
          if (mr.right < docVw - 40) outsidePts.push([Math.round((mr.right + docVw) / 2), Math.round(docVh / 2)]);
          if (mr.left > 40) outsidePts.push([Math.round(mr.left / 2), Math.round(docVh / 2)]);
          if (mr.bottom < docVh - 40) outsidePts.push([Math.round(docVw / 2), Math.round((mr.bottom + docVh) / 2)]);
          if (mr.top > 40) outsidePts.push([Math.round(docVw / 2), Math.round(mr.top / 2)]);
          let outsidePageHits = 0;
          let outsideBackdropHits = 0;
          for (let op = 0; op < outsidePts.length; op++) {
            const hit = document.elementFromPoint(outsidePts[op][0], outsidePts[op][1]) as HTMLElement | null;
            if (!hit) continue;
            if (hit === activeModalEl || activeModalEl.contains(hit) || hit.tagName === 'DIALOG') {
              outsideBackdropHits++;
              continue;
            }
            const hr = hit.getBoundingClientRect();
            const hcs = window.getComputedStyle(hit);
            const looksLikeFullBackdrop =
              hit !== body &&
              hit !== document.documentElement &&
              hr.width >= docVw * 0.78 &&
              hr.height >= docVh * 0.78 &&
              (hcs.position === 'fixed' || hcs.position === 'absolute') &&
              hit.childElementCount <= 1;
            if (looksLikeFullBackdrop) {
              outsideBackdropHits++;
            } else {
              outsidePageHits++;
            }
          }
          if (outsidePageHits > 0 && activeModalArea < vpArea * 0.85) {
            // Side-peek drawers / non-blocking overlays leave the rest of the workspace interactive
            isBlockingModal = false;
          } else if (activeModalArea >= vpArea * 0.55) {
            isBlockingModal = true;
          } else {
            isBlockingModal = centerBlocked || outsideBackdropHits > 0 || activeModalEl.tagName === 'DIALOG' || activeModalEl.getAttribute('aria-modal') === 'true';
          }
          if (!isBlockingModal) {
            activeModalEl = null;
          }
        }

        // Active element (piercing open shadow roots)
        let deepActiveEl: Element | null = document.activeElement;
        {
          let d = 0;
          while (
            deepActiveEl &&
            (deepActiveEl as HTMLElement).shadowRoot &&
            (deepActiveEl as HTMLElement).shadowRoot!.activeElement &&
            d < 8
          ) {
            d++;
            deepActiveEl = (deepActiveEl as HTMLElement).shadowRoot!.activeElement;
          }
        }

        // Pick primary readable text root before the single-pass DFS (only lock to modal when it truly blocks the viewport)
        let textRoot: HTMLElement | null = isBlockingModal ? activeModalEl : null;
        if (!textRoot && wantText) {
          if (isMain) {
            const mainSelectors = document.querySelectorAll('main, [role="main"], #mw-content-text, .markdown-body, article');
            let bestMain: HTMLElement | null = null;
            let bestScore = -1;
            const bodyTextLen = typeof body?.textContent === 'string' ? body.textContent.trim().length : 0;
            for (let mi = 0; mi < mainSelectors.length; mi++) {
              const cand = mainSelectors[mi] as HTMLElement;
              if (activeModalEl && !isBlockingModal && (cand === activeModalEl || activeModalEl.contains(cand))) continue;
              const ccs = window.getComputedStyle(cand);
              if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden' || Number(ccs.opacity) <= 0) continue;
              const cr = cand.getBoundingClientRect();
              if (cr.width < Math.min(260, docVw * 0.35) || cr.height < 60) continue;
              const tLen = typeof cand.textContent === 'string' ? cand.textContent.trim().length : 0;
              if (tLen < 160) continue;
              // Avoid locking textRoot onto a single small <article> product/news card
              if (cand.tagName === 'ARTICLE' && cr.width < docVw * 0.48 && cr.height < docVh * 0.65) continue;
              const isPrimaryLandmark = cand.tagName === 'MAIN' || cand.getAttribute('role') === 'main' || cand.id === 'mw-content-text';
              const areaScore = Math.min(docVw * docVh * 4, Math.max(1, cr.width * cr.height)) / 1000;
              const score = (isPrimaryLandmark ? 50000 : 0) + tLen + areaScore;
              if (score > bestScore) {
                bestScore = score;
                bestMain = cand;
              }
            }
            if (bestMain && bodyTextLen > 600) {
              const bestLen = typeof bestMain.textContent === 'string' ? bestMain.textContent.trim().length : 0;
              if (bestLen < bodyTextLen * 0.28) {
                bestMain = null;
              }
            }
            if (bestMain && pageMaxScrollY <= 25) {
              const centerEl = document.elementFromPoint(Math.round(docVw / 2), Math.round(docVh / 2));
              if (centerEl && !bestMain.contains(centerEl)) {
                const centerPane = centerEl.closest ? (centerEl.closest('div, section, aside, main') as HTMLElement | null) : null;
                if (centerPane && centerPane.scrollHeight > centerPane.clientHeight + 25) {
                  bestMain = null;
                }
              }
            }
            textRoot = bestMain || body || (document.documentElement as HTMLElement);
          } else {
            textRoot =
              (document.querySelector('main, [role="main"], article') as HTMLElement | null) ||
              body ||
              (document.documentElement as HTMLElement);
          }
        }

        // Collect walk roots cleanly
        type GroupTag = {
          id: number;
          kind: string;
          label: string;
          rawTitle?: string;
          collapsible?: boolean;
          baseDepth: number;
        };
        const walkRoots: Array<{
          node: Node;
          depth: number;
          cT: number;
          cB: number;
          cL: number;
          cR: number;
          pT: number;
          pB: number;
          pL: number;
          pR: number;
          inModal: boolean;
          suppressed: string;
          inTextRoot: boolean;
          skipUi: boolean;
          inChrome: boolean;
          inHoverReveal: boolean;
          hasInteractiveAncestor: boolean;
          groupStack?: GroupTag[];
        }> = [];
        const portalRootSet = new Set<Element>();
        if (activeModalEl) portalRootSet.add(activeModalEl);

        const PORTAL_OVERLAY_SEL =
          '[role="menu"], [role="listbox"], dialog[open], [role="dialog"], [aria-modal="true"], ' +
          '.notion-overlay-container > div, [data-radix-popper-content-wrapper], [data-radix-menu-content], ' +
          '[data-floating-ui-portal] > div, [data-popper-placement], ' +
          '.atlaskit-portal, .atlaskit-portal-container, [data-ds--portal], ' +
          '.MuiPopover-root > .MuiPaper-root, .MuiMenu-root > .MuiPaper-root, ' +
          '.ant-popover:not(.ant-popover-hidden), .ant-dropdown:not(.ant-dropdown-hidden), .ant-select-dropdown:not(.ant-select-dropdown-hidden), ' +
          '.tippy-box';
        const INTERACTIVE_PORTAL_CHILD_SEL =
          'a[href], button, input:not([type="hidden"]), select, textarea, ' +
          '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], ' +
          '[role="button"], [role="treeitem"], [role="tab"], [role="checkbox"], [role="switch"]';
        const candidatePortalEls: Array<{ el: HTMLElement; z: number }> = [];
        const seenPortalCandidate = new Set<Element>();

        fn.tryQueuePortalCandidate = (pel: HTMLElement, requireInteractive: boolean) => {
          if (!pel || seenPortalCandidate.has(pel)) return;
          if (activeModalEl && (pel === activeModalEl || activeModalEl.contains(pel))) return;
          if (pel.closest && pel.closest('[aria-hidden="true"], [inert]')) return;
          const pcs = window.getComputedStyle(pel);
          if (!pcs || pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) <= 0 || pcs.pointerEvents === 'none') return;
          const pr = pel.getBoundingClientRect();
          const isRoleMenu = pel.getAttribute('role') === 'menu' || pel.getAttribute('role') === 'listbox';
          const minW = isRoleMenu ? 20 : 60;
          const minH = isRoleMenu ? 16 : 28;
          if (pr.width < minW || pr.height < minH || pr.bottom <= 0 || pr.top >= docVh || pr.right <= 0 || pr.left >= docVw) return;
          if (requireInteractive && pr.width >= docVw * 0.94 && pr.height >= docVh * 0.9) return;
          const hasContent = requireInteractive
            ? Boolean(pel.querySelector(INTERACTIVE_PORTAL_CHILD_SEL))
            : ((pel.textContent || '').trim().length > 0 || Boolean(pel.querySelector('a, button, input, textarea, [role], [contenteditable]')));
          if (!hasContent) return;
          const parsedZ = parseInt(pcs.zIndex || '0', 10);
          seenPortalCandidate.add(pel);
          candidatePortalEls.push({ el: pel, z: Number.isFinite(parsedZ) ? parsedZ : 0 });
        };

        const portalNodes = document.querySelectorAll(PORTAL_OVERLAY_SEL);
        for (let p = portalNodes.length - 1; p >= 0; p--) {
          fn.tryQueuePortalCandidate(portalNodes[p] as HTMLElement, false);
        }

        // Generic fallback: catch React/Vue/custom portals mounted directly under <body> (or high-z fixed popovers) lacking standard ARIA/library selectors
        if (isMain && body && body.children) {
          const SHELL_IGNORE_ID = /^(?:root|app|__next|__nuxt|main|header|nav|footer|aside|portal-announcer)$/i;
          for (let bi = body.children.length - 1; bi >= 0 && bi >= body.children.length - 28; bi--) {
            const child = body.children[bi] as HTMLElement;
            const cTag = child.tagName;
            if (!cTag || cTag === 'SCRIPT' || cTag === 'STYLE' || cTag === 'NOSCRIPT' || cTag === 'MAIN' || cTag === 'HEADER' || cTag === 'NAV' || cTag === 'FOOTER' || cTag === 'ASIDE') {
              continue;
            }
            if (child.id && SHELL_IGNORE_ID.test(child.id)) continue;
            if (seenPortalCandidate.has(child)) continue;
            const ccs = window.getComputedStyle(child);
            const zNum = parseInt(ccs.zIndex || '0', 10);
            const isFloatingLayer =
              ccs.position === 'fixed' ||
              (ccs.position === 'absolute' && Number.isFinite(zNum) && zNum >= 50) ||
              (Number.isFinite(zNum) && zNum >= 200);
            if (!isFloatingLayer) continue;
            // Check whether child wraps a narrower floating popup child inside a transparent full-screen container
            let targetOverlay = child;
            const cr = child.getBoundingClientRect();
            if (cr.width >= docVw * 0.94 && cr.height >= docVh * 0.9 && child.children.length <= 3) {
              for (let k = 0; k < child.children.length; k++) {
                const sub = child.children[k] as HTMLElement;
                const sr = sub.getBoundingClientRect();
                if (sr.width >= 60 && sr.height >= 28 && (sr.width < docVw * 0.92 || sr.height < docVh * 0.88)) {
                  fn.tryQueuePortalCandidate(sub, true);
                }
              }
              continue;
            }
            fn.tryQueuePortalCandidate(targetOverlay, true);
          }
        }

        // Sort ascending by z-index so dfsStack.pop() walks highest-z floating overlays VERY FIRST
        candidatePortalEls.sort((a, b) => a.z - b.z);
        const extraPortalRoots: HTMLElement[] = [];
        let portalOverlayHints = 0;
        for (let ci = candidatePortalEls.length - 1; ci >= 0; ci--) {
          const pel = candidatePortalEls[ci].el;
          let nestedWithQueued = false;
          for (let q = 0; q < extraPortalRoots.length; q++) {
            if (extraPortalRoots[q].contains(pel) || pel.contains(extraPortalRoots[q])) {
              nestedWithQueued = true;
              break;
            }
          }
          if (nestedWithQueued) continue;
          extraPortalRoots.unshift(pel);
          portalRootSet.add(pel);
          portalOverlayHints++;
        }
        if (activeModalEl && !isBlockingModal) portalOverlayHints++;

        if (body && (!activeModalEl || !isBlockingModal)) {
          walkRoots.push({
            node: body,
            depth: 0,
            cT: 0,
            cB: docVh,
            cL: 0,
            cR: docVw,
            pT: 0,
            pB: docVh,
            pL: 0,
            pR: docVw,
            inModal: false,
            suppressed: '',
            inTextRoot: Boolean(wantText && (!textRoot || textRoot === body || textRoot === document.documentElement)),
            skipUi: false,
            inChrome: false,
            inHoverReveal: false,
            hasInteractiveAncestor: false,
          });
        }

        for (let ep = 0; ep < extraPortalRoots.length; ep++) {
          walkRoots.push({
            node: extraPortalRoots[ep],
            depth: 1,
            cT: 0,
            cB: docVh,
            cL: 0,
            cR: docVw,
            pT: 0,
            pB: docVh,
            pL: 0,
            pR: docVw,
            inModal: true,
            suppressed: '',
            inTextRoot: false,
            skipUi: false,
            inChrome: false,
            inHoverReveal: false,
            hasInteractiveAncestor: false,
          });
        }

        if (activeModalEl) {
          walkRoots.push({
            node: activeModalEl,
            depth: 0,
            cT: 0,
            cB: docVh,
            cL: 0,
            cR: docVw,
            pT: 0,
            pB: docVh,
            pL: 0,
            pR: docVw,
            inModal: true,
            suppressed: '',
            inTextRoot: Boolean(wantText && isBlockingModal),
            skipUi: false,
            inChrome: false,
            inHoverReveal: false,
            hasInteractiveAncestor: false,
          });
        }

        const SKIP_TAGS: Record<string, number> = {
          HEAD: 1,
          SCRIPT: 1,
          STYLE: 1,
          NOSCRIPT: 1,
          TEMPLATE: 1,
          META: 1,
          LINK: 1,
          BR: 1,
          HR: 1,
          TITLE: 1,
          DESC: 1,
          OPTION: 1,
          OPTGROUP: 1,
          COLGROUP: 1,
          COL: 1,
          DEFS: 1,
          CLIPPATH: 1,
          LINEARGRADIENT: 1,
          RADIALGRADIENT: 1,
          STOP: 1,
          MASK: 1,
          SYMBOL: 1,
        };

        const SVG_INNER: Record<string, number> = {
          PATH: 1,
          CIRCLE: 1,
          RECT: 1,
          LINE: 1,
          POLYGON: 1,
          POLYLINE: 1,
          ELLIPSE: 1,
          USE: 1,
          G: 1,
          TSPAN: 1,
        };

        const CONTAINER_SCROLL_TAGS: Record<string, number> = {
          DIV: 1,
          SECTION: 1,
          MAIN: 1,
          ASIDE: 1,
          NAV: 1,
          UL: 1,
          OL: 1,
          ARTICLE: 1,
          DIALOG: 1,
          FORM: 1,
        };

        const NATIVE_INTERACTIVE_ROLES: Record<string, string> = {
          button: 'button',
          link: 'link',
          textbox: 'textbox',
          searchbox: 'searchbox',
          combobox: 'combobox',
          listbox: 'listbox',
          option: 'option',
          checkbox: 'checkbox',
          radio: 'radio',
          switch: 'switch',
          tab: 'tab',
          menuitem: 'menuitem',
          menuitemcheckbox: 'menuitemcheckbox',
          menuitemradio: 'menuitemradio',
          treeitem: 'treeitem',
          slider: 'slider',
          spinbutton: 'spinbutton',
        };

        const LEAF_INTERACTIVE_ROLES: Record<string, number> = {
          button: 1,
          link: 1,
          searchbox: 1,
          checkbox: 1,
          radio: 1,
          switch: 1,
          tab: 1,
          menuitem: 1,
          menuitemcheckbox: 1,
          menuitemradio: 1,
          option: 1,
          slider: 1,
          spinbutton: 1,
          treeitem: 1,
          canvas: 1,
        };

        const PANE_LOC_OFFSETS = [
          [0.5, 0.5],
          [0.5, 0.3],
          [0.5, 0.72],
          [0.28, 0.5],
          [0.72, 0.5],
        ];

        const rawPanes: Array<{
          label: string;
          x: number;
          y: number;
          width: number;
          height: number;
          scrollY: number;
          maxScrollY: number;
          scrollHeight: number;
          clientHeight: number;
          percent: number;
          canScrollUp: boolean;
          canScrollDown: boolean;
          inModal: boolean;
          inIframe: boolean;
          area: number;
        }> = [];
        let modalPane: (typeof rawPanes)[number] | null = null;
        let largestInnerPane: (typeof rawPanes)[number] | null = null;

        const entries: Array<
          | {
              kind: 'el';
              depth: number;
              refKey: string;
              role: string;
              name: string;
              value?: string;
              url?: string;
              x: number;
              y: number;
              priority: number;
              isCanvas?: boolean;
              area: number;
              inModal?: boolean;
              inSidebar?: boolean;
              extras: string[];
              iconProbe?: { hash: string; mode: 'name' | 'trailing' | 'badge' | 'input' };
              groupStack?: GroupTag[];
            }
          | {
              kind: 'line';
              text: string;
              depth?: number;
              isTextLine?: boolean;
              groupStack?: GroupTag[];
            }
        > = [];
        let groupSeq = 0;
        const uniqueIconSvgs: Array<{ hash: string; svg: string }> = [];
        const seenIconHashes = new Set<string>();

        const seenCenters: Array<{ x: number; y: number; el: Element; nameLower: string; priority: number; entryIdx: number }> = [];
        const MAX_VIEWPORT_ELS = isMain ? 320 : 90;
        const RESERVED_WORKSPACE_SLOTS = isMain ? 30 : 0;
        const GENERAL_VIEWPORT_CAP = MAX_VIEWPORT_ELS - RESERVED_WORKSPACE_SLOTS;
        const MAX_CHROME_INTERACTIVE = isMain ? 120 : 90;
        const MAX_FRAME_ENTRIES = isMain ? 520 : 140;
        let emittedInteractive = 0;
        let hoverRevealEmitted = 0;
        const MAX_HOVER_REVEAL = isMain ? 60 : 20;
        let chromeInteractive = 0;
        const overflowChromeEntries: typeof entries = [];
        let textLineCount = 0;
        let offscreenAboveCount = 0;
        let offscreenBelowCount = 0;
        const offscreenAboveSamples: string[] = [];
        const offscreenBelowSamples: string[] = [];
        const seenOffAbove = new Set<string>();
        const seenOffBelow = new Set<string>();
        let hasCanvas = false;
        let hasWorkspaceCanvas = false;
        let canvasCount = 0;
        let maxCanvasArea = 0;
        let maxCanvasRect: { x: number; y: number; width: number; height: number } | null = null;
        let canvasCursor = '';
        let largeSvgChartCount = 0;
        let gridRoleCount = 0;
        let formulaNameHints = 0;
        let largestContentEditableArea = 0;
        let contentEditableCount = 0;
        let blockEditorHints = 0;
        if (document.querySelectorAll('[data-block-id]').length >= 3) blockEditorHints += 2;
        if (document.querySelector('.ProseMirror, [data-slate-editor="true"], [data-lexical-editor="true"], .notion-page-content, .bn-editor')) {
          blockEditorHints += 2;
        }
        let saasViewHints = 0;
        let sidebarSplitDetected = false;
        if (isMain && docVw >= 900) {
          const sideNodes = document.querySelectorAll('aside, nav, [role="tree"], [class*="sidebar" i], [id*="sidebar" i], .notion-sidebar');
          for (let si = 0; si < sideNodes.length && si < 12; si++) {
            const sEl = sideNodes[si] as HTMLElement;
            const sr = sEl.getBoundingClientRect();
            if (sr.width >= 120 && sr.width <= 370 && sr.height >= 260 && sr.left <= 60 && sEl.querySelectorAll('a, button, [role="treeitem"], [role="button"]').length >= 3) {
              sidebarSplitDetected = true;
              break;
            }
          }
        }
        const tableCols: Array<{ left: number; right: number; bottom: number; label: string; tableRoot: HTMLElement | null }> = [];
        if (isMain) {
          const colNodes = document.querySelectorAll('[role="columnheader"], thead th, .notion-table-view-header-cell');
          for (let ci = 0; ci < colNodes.length && ci < 40; ci++) {
            const cel = colNodes[ci] as HTMLElement;
            const cr = cel.getBoundingClientRect();
            if (cr.width >= 20 && cr.height >= 12 && cr.bottom > 0 && cr.top < docVh) {
              const clbl = fn.sanitize(cel.getAttribute('aria-label') || cel.textContent || '', 36);
              if (clbl && !/^(?:property|column|header|select\s+all)$/i.test(clbl)) {
                const tRoot = cel.closest('[role="grid"], [role="table"], table, .notion-table-view, .notion-collection-view-body') as HTMLElement | null;
                tableCols.push({ left: cr.left, right: cr.right, bottom: cr.bottom, label: clbl, tableRoot: tRoot });
              }
            }
          }
          if (tableCols.length === 0) {
            const samplePropCells = document.querySelectorAll('[aria-label="property value"]');
            for (let pi = 0; pi < samplePropCells.length && pi < 12; pi++) {
              const pEl = samplePropCells[pi] as HTMLElement;
              const pr = pEl.getBoundingClientRect();
              if (pr.width < 20 || pr.height < 10 || pr.top < 30 || pr.bottom > docVh) continue;
              const probeX = Math.max(1, Math.min(docVw - 1, Math.round(pr.left + Math.min(pr.width * 0.5, 40))));
              for (const dy of [18, 34, 52]) {
                const probeY = Math.round(pr.top - dy);
                if (probeY < 2) continue;
                const hit = document.elementFromPoint(probeX, probeY) as HTMLElement | null;
                if (!hit) continue;
                let rowCand: HTMLElement | null = hit;
                for (let up = 0; up < 5 && rowCand && rowCand !== body; up++) {
                  if (rowCand.childElementCount >= 2) {
                    const rr = rowCand.getBoundingClientRect();
                    if (rr.width >= 240 && rr.height >= 18 && rr.height <= 64 && rr.bottom <= pr.top + 8) {
                      let tRoot: HTMLElement | null =
                        (rowCand.closest('[role="grid"], [role="table"], table, .notion-table-view, .notion-collection-view, .notion-collection-view-body') as HTMLElement | null) ||
                        (rowCand.parentElement && rowCand.parentElement !== body ? rowCand.parentElement : null);
                      while (tRoot && tRoot !== body && !tRoot.contains(pEl)) {
                        tRoot = tRoot.parentElement;
                      }
                      if (tRoot === body) tRoot = null;
                      for (let kc = 0; kc < rowCand.children.length && kc < 30; kc++) {
                        const hc = rowCand.children[kc] as HTMLElement;
                        const hr = hc.getBoundingClientRect();
                        if (hr.width >= 24 && hr.height >= 12) {
                          const hlbl = fn.sanitize(hc.getAttribute('aria-label') || hc.textContent || '', 36);
                          if (hlbl && !/^(?:property|property\s+value|column|header|select\s+all|\+|new)$/i.test(hlbl)) {
                            tableCols.push({ left: hr.left, right: hr.right, bottom: hr.bottom, label: hlbl, tableRoot: tRoot });
                          }
                        }
                      }
                      break;
                    }
                  }
                  rowCand = rowCand.parentElement;
                }
                if (tableCols.length > 0) break;
              }
              if (tableCols.length > 0) break;
            }
          }
        }
        let richToolbarHints = 0;
        let drawingToolHints = 0;
        let zoomPercentHints = 0;
        let filterControlHints = 0;
        let visibleIframeCount = 0;
        let visitedElements = 0;
        const collectedHrefs: string[] = [];

        fn.getLabelledByText = (el: HTMLElement): string => {
          const ids = (el.getAttribute('aria-labelledby') || '').trim();
          if (!ids) return '';
          const root = el.getRootNode ? (el.getRootNode() as Document | ShadowRoot) : document;
          const parts: string[] = [];
          for (const id of ids.split(/\s+/)) {
            const target =
              (root && typeof (root as ShadowRoot).getElementById === 'function'
                ? (root as ShadowRoot).getElementById(id)
                : null) || document.getElementById(id);
            if (target) {
              const t = (target.textContent || '').trim();
              if (t) parts.push(t);
            }
          }
          return parts.join(' ').trim();
        };

        fn.getAccessibleName = (el: HTMLElement, role: string, isSubmitBtn: boolean): string => {
          const rawAria = (el.getAttribute('aria-label') || '').trim();
          const isGenericPlaceholderAria = /^(?:property\s+value|cell|checkbox|radio|switch|button|icon(?:\s+button)?|empty|value)$/i.test(rawAria);
          if (rawAria && !isGenericPlaceholderAria) return fn.sanitize(rawAria, 100);

          const labelledBy = fn.getLabelledByText(el);
          if (labelledBy) return fn.sanitize(labelledBy, 100);

          const tag = el.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            const labels = (el as HTMLInputElement).labels;
            if (labels && labels.length > 0) {
              const lParts: string[] = [];
              for (let i = 0; i < labels.length; i++) {
                const lt = (labels[i].textContent || '').trim();
                if (lt) lParts.push(lt);
              }
              const joined = lParts.join(' ').trim();
              if (joined) return fn.sanitize(joined, 100);
            }
            if (isSubmitBtn) {
              const v = (el as HTMLInputElement).value || el.getAttribute('value');
              if (v && v.trim()) return fn.sanitize(v, 100);
            }
            const ph = el.getAttribute('placeholder');
            if (ph && ph.trim()) return fn.sanitize(ph, 100);
            const ti = el.getAttribute('title');
            if (ti && ti.trim()) return fn.sanitize(ti, 100);
            const nm = el.getAttribute('name');
            if (nm && nm.trim()) return fn.sanitize(nm, 100);
            if (tag === 'INPUT') {
              const it = String((el as HTMLInputElement).type || 'text').toLowerCase();
              return fn.sanitize(it || 'text input', 60);
            }
            return tag === 'SELECT' ? 'Select' : 'Text input';
          }

          if (role === 'canvas') {
            return fn.sanitize(el.getAttribute('title') || el.id || 'Drawing Canvas', 80);
          }

          const title = el.getAttribute('title');
          const ph = el.getAttribute('placeholder');
          let txt = '';
          if (role === 'treeitem' && el.childElementCount > 0 && el.querySelector?.('[role="group"], [role="tree"], [role="treeitem"]')) {
            const tParts: string[] = [];
            for (let ci = 0; ci < el.childNodes.length; ci++) {
              const cn = el.childNodes[ci];
              if (cn.nodeType === 3) {
                const nt = (cn.nodeValue || '').trim();
                if (nt) tParts.push(nt);
              } else if (cn.nodeType === 1) {
                const ce = cn as HTMLElement;
                const cRole = (ce.getAttribute('role') || '').toLowerCase();
                if (cRole === 'group' || cRole === 'tree' || cRole === 'treeitem' || ce.querySelector?.('[role="treeitem"], [role="group"]')) continue;
                const ct = (ce.textContent || '').trim();
                if (ct) tParts.push(ct);
              }
            }
            txt = tParts.join(' ').trim();
          }
          if (!txt) {
            txt = el.textContent || '';
          }
          if ((!txt || !txt.trim()) && el.childElementCount > 0) {
            const altImg = el.querySelector('img[alt], [aria-label], [title]');
            if (altImg) {
              txt = altImg.getAttribute('alt') || altImg.getAttribute('aria-label') || altImg.getAttribute('title') || '';
            } else {
              const svgTitle = el.querySelector('svg title');
              if (svgTitle && svgTitle.textContent) txt = svgTitle.textContent;
            }
          }
          if (txt && txt.trim()) return fn.sanitize(txt, 100);
          if (ph && ph.trim()) return fn.sanitize(ph, 100);
          if (title && title.trim()) return fn.sanitize(title, 100);
          const dataTooltip =
            el.getAttribute('data-tooltip') ||
            el.getAttribute('data-original-title') ||
            el.getAttribute('data-tooltip-content') ||
            el.getAttribute('data-tip') ||
            el.getAttribute('data-label') ||
            el.getAttribute('aria-description');
          if (dataTooltip && dataTooltip.trim()) return fn.sanitize(dataTooltip, 100);
          const descIds = (el.getAttribute('aria-describedby') || '').trim();
          if (descIds) {
            const root = el.getRootNode ? (el.getRootNode() as Document | ShadowRoot) : document;
            for (const did of descIds.split(/\s+/)) {
              const dEl = (root && typeof (root as ShadowRoot).getElementById === 'function' ? (root as ShadowRoot).getElementById(did) : null) || document.getElementById(did);
              if (dEl && dEl.textContent && dEl.textContent.trim()) {
                return fn.sanitize(dEl.textContent, 100);
              }
            }
          }
          if (el.parentElement && el.parentElement.childElementCount <= 2) {
            const pTip = el.parentElement.getAttribute('title') || el.parentElement.getAttribute('data-tooltip') || el.parentElement.getAttribute('aria-label');
            if (pTip && pTip.trim() && !/^(?:property\s+value|cell|checkbox|button|icon)$/i.test(pTip.trim())) {
              return fn.sanitize(pTip, 100);
            }
          }
          const svgEl = el.querySelector?.('svg');
          const svgClassRaw = typeof svgEl?.getAttribute('class') === 'string' ? svgEl.getAttribute('class') || '' : '';
          const iconLibMatch = svgClassRaw.match(/\b(?:lucide|tabler-icon|bi|mdi|ri|hi|fa)-([a-z0-9-]+)\b/i);
          const iconHintSrc =
            el.getAttribute('data-testid') ||
            el.getAttribute('data-icon') ||
            el.getAttribute('name') ||
            svgEl?.getAttribute('data-icon') ||
            svgEl?.getAttribute('aria-label') ||
            svgEl?.getAttribute('name') ||
            (iconLibMatch ? iconLibMatch[1] : '') ||
            '';
          if (iconHintSrc) {
            const cleanedHint = iconHintSrc
              .replace(/\b(?:lucide|icon|svg|btn|button|notion|inline|flex|block|w-\d+|h-\d+|text-\w+)\b/gi, ' ')
              .replace(/[-_]+/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
            if (cleanedHint && cleanedHint.length >= 2 && cleanedHint.length <= 45 && !/^[0-9a-f]{6,}$/i.test(cleanedHint)) {
              return fn.sanitize(cleanedHint, 60);
            }
          }
          return rawAria ? fn.sanitize(rawAria, 100) : '';
        };

        fn.classifyContainerGroup = (
          el: HTMLElement,
          tag: string,
          roleAttr: string,
          curStack: GroupTag[],
          curDepth: number,
          inModal: boolean,
          nT: number,
          nB: number
        ): GroupTag | null => {
          if (curStack.length >= 7) return null;

          const top = curStack.length > 0 ? curStack[curStack.length - 1] : null;
          const insideEntity = curStack.some((g) => g.kind === 'card' || g.kind === 'row' || g.kind === 'item' || g.kind === 'comment' || g.kind === 'reply');

          // 1. Semantic landmark regions (header, footer, aside, navigation)
          const isRegionTag =
            tag === 'HEADER' ||
            tag === 'FOOTER' ||
            tag === 'ASIDE' ||
            tag === 'NAV' ||
            roleAttr === 'banner' ||
            roleAttr === 'contentinfo' ||
            roleAttr === 'complementary' ||
            roleAttr === 'navigation';
          if (isRegionTag && !inModal) {
            if ((tag === 'HEADER' || tag === 'FOOTER' || roleAttr === 'banner' || roleAttr === 'contentinfo') && insideEntity) {
              return null;
            }
            const rRole =
              roleAttr === 'banner'
                ? 'header'
                : roleAttr === 'contentinfo'
                  ? 'footer'
                  : roleAttr === 'complementary'
                    ? 'aside'
                    : roleAttr || (tag === 'NAV' ? 'navigation' : tag.toLowerCase());
            if (curStack.some((g) => g.kind === rRole)) return null;
            const rr = el.getBoundingClientRect();
            if (rr.bottom <= nT + 2 || rr.top >= nB - 2) return null;
            if (rRole === 'header' && (rr.height < 24 || rr.height > 320 || Boolean(el.querySelector('main, [role="main"]')))) return null;
            if (rRole === 'footer' && rr.height < 20) return null;
            if (rRole === 'aside' && (rr.width < 80 || rr.height < 80)) return null;
            if (rRole === 'navigation' && (rr.width < 30 || rr.height < 12)) return null;
            const rName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 60);
            return {
              id: ++groupSeq,
              kind: rRole,
              label: rName ? `${rRole} "${rName}"` : rRole,
              rawTitle: rName || undefined,
              collapsible: false,
              baseDepth: curDepth,
            };
          }

          // 2. Collections & explicit ARIA groups (toolbar, tablist, tree, group)
          if (roleAttr === 'toolbar' || roleAttr === 'tablist' || roleAttr === 'tree' || roleAttr === 'group') {
            if (top && top.kind === roleAttr) return null;
            const rr = el.getBoundingClientRect();
            if (rr.width < 24 || rr.height < 16 || rr.bottom <= nT + 2 || rr.top >= nB - 2) return null;
            const gName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 55);
            if (roleAttr === 'group') {
              const ctrlCount = el.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="checkbox"], [role="switch"]').length;
              if (!gName && (ctrlCount < 2 || curStack.length === 0 || rr.height > 420)) return null;
            }
            return {
              id: ++groupSeq,
              kind: roleAttr,
              label: gName ? `${roleAttr} "${gName}"` : roleAttr,
              rawTitle: gName || undefined,
              collapsible: roleAttr === 'group' && !gName,
              baseDepth: curDepth,
            };
          }

          // 3. Sections, fieldsets, expanded <details>, and titled accordion/filter panels
          const isDetailsOpen = tag === 'DETAILS' && el.hasAttribute('open');
          const isFieldset = tag === 'FIELDSET';
          const isSectionRole = tag === 'SECTION' || roleAttr === 'region';
          const secClsId = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''} ${el.getAttribute('data-testid') || ''}`;
          const isEntityHint = /\b(?:card|product|tile|sku|item|listing|result|widget|post|message|notification|todo|task|comment|reply|thread)\b/i.test(secClsId);
          const insideSidebarOrNav = curStack.some((g) => g.kind === 'aside' || g.kind === 'navigation');
          let isFilterAccordionDiv = false;
          if (tag === 'DIV' && !roleAttr && el.childElementCount >= 2 && !insideEntity && !isEntityHint) {
            const firstChild = el.firstElementChild as HTMLElement | null;
            if (firstChild) {
              const fTag = firstChild.tagName;
              const hasExpHead = firstChild.getAttribute('aria-expanded') === 'true';
              const hasHeadingTop = /^H[1-6]$/.test(fTag) || firstChild.getAttribute('role') === 'heading';
              if (hasExpHead || (insideSidebarOrNav && hasHeadingTop)) {
                isFilterAccordionDiv = true;
              }
            }
          }

          if ((isDetailsOpen || isFieldset || isSectionRole || isFilterAccordionDiv) && !insideEntity) {
            const rr = el.getBoundingClientRect();
            if (rr.width >= 80 && rr.height >= 32 && rr.bottom > nT + 2 && rr.top < nB - 2 && !el.querySelector('main, header, footer, [role="main"]')) {
              const intControls = el.querySelectorAll(
                'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"]'
              );
              if (intControls.length >= 1 && intControls.length <= 45) {
                let sTitle = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 55);
                if (!sTitle && isDetailsOpen) {
                  const sumEl = el.querySelector(':scope > summary') as HTMLElement | null;
                  if (sumEl) sTitle = fn.sanitize(sumEl.textContent || '', 55);
                }
                if (!sTitle && isFieldset) {
                  const legEl = el.querySelector(':scope > legend') as HTMLElement | null;
                  if (legEl) sTitle = fn.sanitize(legEl.textContent || '', 55);
                }
                if (!sTitle) {
                  const headCand = el.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > [role="heading"], :scope > [aria-expanded="true"], :scope > div > h2, :scope > div > h3, :scope > div > h4') as HTMLElement | null;
                  if (headCand) {
                    const hr = headCand.getBoundingClientRect();
                    if (hr.top <= rr.top + 64) {
                      sTitle = fn.sanitize(headCand.getAttribute('aria-label') || headCand.textContent || '', 55);
                    }
                  }
                }
                if (sTitle && top && top.rawTitle && top.rawTitle.toLowerCase() === sTitle.toLowerCase()) {
                  return null;
                }
                if (sTitle || (isSectionRole && intControls.length >= 2 && rr.height <= 720)) {
                  return {
                    id: ++groupSeq,
                    kind: 'section',
                    label: sTitle ? `section "${sTitle}"` : 'section',
                    rawTitle: sTitle || undefined,
                    collapsible: !sTitle,
                    baseDepth: curDepth,
                  };
                }
              }
            }
          }

          // 4. Repeating or nested entities (card, row, item, comment, reply)
          const isRowTag = tag === 'TR' || roleAttr === 'row';
          const isArticleTag = tag === 'ARTICLE' || roleAttr === 'article';
          const isListItemTag = tag === 'LI' || roleAttr === 'listitem';
          const isCommentRole = roleAttr === 'comment';
          const isCandidateDiv = (tag === 'DIV' || tag === 'SECTION') && !roleAttr && el.childElementCount >= 2;
          if (!isRowTag && !isArticleTag && !isListItemTag && !isCommentRole && !isCandidateDiv) return null;
          if (isRowTag && el.closest && el.closest('thead')) return null;

          const rr = el.getBoundingClientRect();
          if (rr.bottom <= nT + 2 || rr.top >= nB - 2) return null;
          if (isRowTag) {
            if (rr.height < 20 || rr.height > 420 || rr.width < 80) return null;
          } else {
            if (rr.width < 90 || rr.width > docVw * 0.88 || rr.height < 36 || rr.height > 680) return null;
          }

          if (el.querySelector('main, header, footer, nav, aside, [role="main"]')) return null;
          const intControls = el.querySelectorAll(
            'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="switch"]'
          );
          const ctrlCount = intControls.length;
          if (ctrlCount === 0 || ctrlCount > 16) return null;

          if (ctrlCount === 1 && !isRowTag) {
            const c0 = intControls[0] as HTMLElement;
            const c0Txt = fn.sanitize(c0.getAttribute('aria-label') || c0.textContent || '', 80).toLowerCase();
            const boxTxt = fn.sanitize(el.textContent || '', 120).toLowerCase();
            const hasIconOnlyCtrl = !c0Txt || Boolean(c0.querySelector('svg') && !(c0.textContent || '').trim());
            if (!hasIconOnlyCtrl && (!boxTxt || boxTxt === c0Txt || boxTxt.length <= c0Txt.length + 4)) {
              return null;
            }
          }

          const clsId = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''} ${el.getAttribute('data-testid') || ''}`;
          const hasCommentHint = isCommentRole || /\b(?:comment|reply|thread)\b/i.test(clsId);

          if (isCandidateDiv) {
            const checkInputs = el.querySelectorAll('input[type="checkbox"], input[type="radio"]').length;
            if (checkInputs >= 2 && checkInputs === ctrlCount) return null;

            const hasCardHint = hasCommentHint || /\b(?:card|product|tile|sku|item|listing|result|widget|post|message|notification|todo|task)\b/i.test(clsId);
            let sameTagSiblings = 0;
            if (!hasCardHint && el.parentElement && el.parentElement.children.length >= 2) {
              const pKids = el.parentElement.children;
              for (let sk = 0; sk < pKids.length && sk < 24; sk++) {
                const sib = pKids[sk] as HTMLElement;
                if (sib === el || sib.tagName !== el.tagName) continue;
                const sr = sib.getBoundingClientRect();
                if (sr.width >= 90 && sr.height >= 36) {
                  sameTagSiblings++;
                  if (sameTagSiblings >= 1) break;
                }
              }
            }
            if (!hasCardHint && sameTagSiblings === 0) return null;
            if (!hasCardHint && ctrlCount === 1) {
              const c0 = intControls[0] as HTMLElement;
              const hasIconOnlyCtrl = Boolean(c0.querySelector('svg') && !(c0.textContent || '').trim());
              if (!hasIconOnlyCtrl) return null;
            }
          }

          const hasParentComment = curStack.some((g) => g.kind === 'comment' || g.kind === 'reply');
          const kind = isRowTag
            ? 'row'
            : hasCommentHint
              ? (hasParentComment ? 'reply' : 'comment')
              : isListItemTag
                ? 'item'
                : 'card';

          let lbl = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 55);
          if (!lbl) {
            const headingEl = el.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]') as HTMLElement | null;
            if (headingEl && headingEl.textContent) {
              lbl = fn.sanitize(headingEl.textContent, 55);
            }
          }
          if (!lbl) {
            const titleCands = el.querySelectorAll('a[href], strong, b, [class*="title" i], [class*="name" i], [class*="author" i]');
            for (let ti = 0; ti < titleCands.length; ti++) {
              const tc = titleCands[ti] as HTMLElement;
              if (tc.closest && tc.closest('button')) continue;
              const tt = fn.sanitize(tc.textContent || '', 55);
              if (tt && tt.length >= 2) {
                lbl = tt;
                break;
              }
            }
          }
          if (!lbl) {
            const rawLines = (el.innerText || el.textContent || '')
              .split(/\n+/)
              .map((s: string) => fn.sanitize(s, 55))
              .filter((s: string) => s.length >= 2);
            if (rawLines.length > 0) {
              lbl = rawLines[0];
            }
          }

          if (top && top.rawTitle && lbl && top.rawTitle.toLowerCase() === lbl.toLowerCase() && top.kind === kind) {
            return null;
          }

          return {
            id: ++groupSeq,
            kind,
            label: lbl ? `${kind} "${lbl}"` : kind,
            rawTitle: lbl || undefined,
            collapsible: false,
            baseDepth: curDepth,
          };
        };

        fn.collectIconProbe = (
          el: HTMLElement,
          mode: 'name' | 'trailing' | 'badge' | 'input'
        ): { hash: string; mode: 'name' | 'trailing' | 'badge' | 'input' } | undefined => {
          if (uniqueIconSvgs.length >= 56) return undefined;

          let targetSvg: SVGSVGElement | null = null;
          if (mode === 'name') {
            if (el.tagName && el.tagName.toUpperCase() === 'SVG') {
              const sr = el.getBoundingClientRect();
              if (sr.width >= 8 && sr.height >= 8 && sr.width <= 64 && sr.height <= 64) {
                targetSvg = el as unknown as SVGSVGElement;
              }
            } else {
              const svgs = el.querySelectorAll('svg');
              for (let si = 0; si < svgs.length; si++) {
                const cand = svgs[si] as SVGSVGElement;
                const scs = window.getComputedStyle(cand);
                if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
                const sr = cand.getBoundingClientRect();
                if (sr.width >= 8 && sr.height >= 8 && sr.width <= 64 && sr.height <= 64) {
                  targetSvg = cand;
                  break;
                }
              }
            }
          } else if (mode === 'input') {
            let wrap: HTMLElement | null = el.parentElement;
            for (let up = 0; up < 2 && wrap && wrap !== body; up++) {
              const wr = wrap.getBoundingClientRect();
              if (wr.height > 72 || wr.width > 760) break;
              if (wrap.querySelectorAll('input:not([type="hidden"]), textarea, select').length !== 1) break;
              const svgs = wrap.querySelectorAll('svg');
              for (let si = 0; si < svgs.length; si++) {
                const cand = svgs[si] as SVGSVGElement;
                if (cand.closest && cand.closest('button, a, [role="button"], [role="link"]')) continue;
                const scs = window.getComputedStyle(cand);
                if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
                const sr = cand.getBoundingClientRect();
                if (sr.width >= 8 && sr.height >= 8 && sr.width <= 32 && sr.height <= 32) {
                  targetSvg = cand;
                  break;
                }
              }
              if (targetSvg) break;
              wrap = wrap.parentElement;
            }
          } else if (mode === 'badge') {
            const svgs = el.querySelectorAll('svg');
            if (svgs.length === 0 || svgs.length > 2) return undefined;
            for (let si = 0; si < svgs.length; si++) {
              const cand = svgs[si] as SVGSVGElement;
              const scs = window.getComputedStyle(cand);
              if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
              const sr = cand.getBoundingClientRect();
              if (sr.width >= 8 && sr.height >= 8 && sr.width <= 36 && sr.height <= 36) {
                targetSvg = cand;
                break;
              }
            }
          } else {
            const svgs = el.querySelectorAll('svg');
            if (svgs.length === 0 || svgs.length > 2) return undefined;
            const btnRect = el.getBoundingClientRect();
            let bestRight = -Infinity;
            for (let si = 0; si < svgs.length; si++) {
              const cand = svgs[si] as SVGSVGElement;
              const scs = window.getComputedStyle(cand);
              if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
              const sr = cand.getBoundingClientRect();
              if (sr.width < 6 || sr.height < 6 || sr.width > 28 || sr.height > 28) continue;
              // Skip leading icon on multi-icon buttons unless this SVG is right-of-center
              if (svgs.length > 1 && sr.left + sr.width * 0.5 < btnRect.left + btnRect.width * 0.45) continue;
              if (sr.right >= bestRight) {
                bestRight = sr.right;
                targetSvg = cand;
              }
            }
          }

          if (!targetSvg) return undefined;

          try {
            const clone = targetSvg.cloneNode(true) as SVGSVGElement;
            const noiseNodes = clone.querySelectorAll('title, desc, script, style, animate, animateTransform, animateMotion');
            for (let ni = noiseNodes.length - 1; ni >= 0; ni--) {
              noiseNodes[ni].parentNode?.removeChild(noiseNodes[ni]);
            }

            // Resolve <use href="#id" /> symbol references against DOM/ShadowRoot
            const rootNode = targetSvg.getRootNode ? (targetSvg.getRootNode() as Document | ShadowRoot) : document;
            const useNodes = clone.querySelectorAll('use');
            for (let ui = useNodes.length - 1; ui >= 0; ui--) {
              const useEl = useNodes[ui];
              const rawRef = useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '';
              const hashIdx = rawRef.indexOf('#');
              if (hashIdx === -1) continue;
              const symId = rawRef.slice(hashIdx + 1).trim();
              if (!symId) continue;
              const symEl =
                (rootNode && typeof (rootNode as ShadowRoot).getElementById === 'function'
                  ? (rootNode as ShadowRoot).getElementById(symId)
                  : null) || document.getElementById(symId);
              if (!symEl) continue;
              if (!clone.getAttribute('viewBox') && symEl.getAttribute('viewBox')) {
                clone.setAttribute('viewBox', symEl.getAttribute('viewBox')!);
              }
              const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
              for (const attr of ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'transform', 'x', 'y']) {
                const av = useEl.getAttribute(attr);
                if (av) g.setAttribute(attr, av);
              }
              const symKids = symEl.childNodes;
              for (let sk = 0; sk < symKids.length; sk++) {
                g.appendChild(symKids[sk].cloneNode(true));
              }
              useEl.parentNode?.replaceChild(g, useEl);
            }

            // Preserve CSS-driven stroke/fill styling (e.g. Tailwind fill-none stroke-current)
            const shapeSel = 'path, circle, rect, line, polygon, polyline, ellipse';
            const origShapes = targetSvg.querySelectorAll(shapeSel);
            const cloneShapes = clone.querySelectorAll(shapeSel);
            if (origShapes.length === cloneShapes.length) {
              for (let pi = 0; pi < cloneShapes.length; pi++) {
                const oShape = origShapes[pi];
                const cShape = cloneShapes[pi];
                const pcs = window.getComputedStyle(oShape);
                if (pcs.display === 'none' || pcs.visibility === 'hidden') {
                  cShape.setAttribute('display', 'none');
                  continue;
                }
                const fillVal = (pcs.fill || '').trim().toLowerCase();
                if (fillVal === 'none' || fillVal === 'transparent' || fillVal === 'rgba(0, 0, 0, 0)') {
                  cShape.setAttribute('fill', 'none');
                } else if (fillVal && !fillVal.startsWith('url(')) {
                  cShape.setAttribute('fill', 'currentColor');
                }
                const strokeVal = (pcs.stroke || '').trim().toLowerCase();
                const swPx = parseFloat(pcs.strokeWidth || '0');
                if (!strokeVal || strokeVal === 'none' || strokeVal === 'transparent' || strokeVal === 'rgba(0, 0, 0, 0)' || !(swPx > 0)) {
                  cShape.setAttribute('stroke', 'none');
                } else {
                  cShape.setAttribute('stroke', 'currentColor');
                  cShape.setAttribute('stroke-width', String(Number(swPx.toFixed(2))));
                  if (pcs.strokeLinecap) cShape.setAttribute('stroke-linecap', pcs.strokeLinecap);
                  if (pcs.strokeLinejoin) cShape.setAttribute('stroke-linejoin', pcs.strokeLinejoin);
                }
                if (pcs.fillRule && pcs.fillRule !== 'nonzero') cShape.setAttribute('fill-rule', pcs.fillRule);
                if (pcs.clipRule && pcs.clipRule !== 'nonzero') cShape.setAttribute('clip-rule', pcs.clipRule);
                cShape.removeAttribute('class');
                cShape.removeAttribute('style');
                cShape.removeAttribute('id');
              }
            }

            const svgCs = window.getComputedStyle(targetSvg);
            let vb = (clone.getAttribute('viewBox') || '').trim();
            if (!vb) {
              const baseVal = targetSvg.viewBox?.baseVal;
              if (baseVal && baseVal.width > 0 && baseVal.height > 0) {
                vb = `${baseVal.x} ${baseVal.y} ${baseVal.width} ${baseVal.height}`;
              } else {
                const sr = targetSvg.getBoundingClientRect();
                const vwAttr = parseFloat(clone.getAttribute('width') || '0');
                const vhAttr = parseFloat(clone.getAttribute('height') || '0');
                const vbW = vwAttr > 0 ? vwAttr : Math.max(16, Math.round(sr.width || 24));
                const vbH = vhAttr > 0 ? vhAttr : Math.max(16, Math.round(sr.height || 24));
                vb = `0 0 ${vbW} ${vbH}`;
              }
              clone.setAttribute('viewBox', vb);
            }

            // Bake CSS 2D transform (e.g. rotate(180deg) / rotate(90deg) chevrons) into SVG coordinates
            const cssTf = (svgCs.transform || '').trim();
            if (cssTf && cssTf !== 'none' && cssTf.startsWith('matrix(')) {
              const parts = cssTf
                .slice(7, -1)
                .split(',')
                .map((v) => parseFloat(v.trim()));
              if (
                parts.length === 6 &&
                parts.every((n) => Number.isFinite(n)) &&
                (Math.abs(parts[0] - 1) > 0.02 ||
                  Math.abs(parts[1]) > 0.02 ||
                  Math.abs(parts[2]) > 0.02 ||
                  Math.abs(parts[3] - 1) > 0.02)
              ) {
                const vbNums = vb.split(/[\s,]+/).map(Number);
                const cx = vbNums.length === 4 && vbNums.every(Number.isFinite) ? vbNums[0] + vbNums[2] / 2 : 12;
                const cy = vbNums.length === 4 && vbNums.every(Number.isFinite) ? vbNums[1] + vbNums[3] / 2 : 12;
                const gRot = document.createElementNS('http://www.w3.org/2000/svg', 'g');
                gRot.setAttribute(
                  'transform',
                  `translate(${cx} ${cy}) matrix(${parts[0]} ${parts[1]} ${parts[2]} ${parts[3]} 0 0) translate(${-cx} ${-cy})`
                );
                while (clone.firstChild) {
                  gRot.appendChild(clone.firstChild);
                }
                clone.appendChild(gRot);
              }
            }

            clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
            clone.removeAttribute('class');
            clone.removeAttribute('style');
            clone.removeAttribute('id');
            clone.removeAttribute('width');
            clone.removeAttribute('height');
            for (let ai = clone.attributes.length - 1; ai >= 0; ai--) {
              const aName = clone.attributes[ai].name;
              if (aName.startsWith('data-') || aName.startsWith('aria-') || aName === 'focusable') {
                clone.removeAttribute(aName);
              }
            }

            const markup = new XMLSerializer().serializeToString(clone).replace(/\s+/g, ' ').trim();
            if (!markup || markup.length > 12000 || !/<(?:path|circle|rect|line|polygon|polyline|ellipse)\b/i.test(markup)) {
              return undefined;
            }

            let h = 2166136261;
            for (let hi = 0; hi < markup.length; hi++) {
              h ^= markup.charCodeAt(hi);
              h = Math.imul(h, 16777619);
            }
            const hash = (h >>> 0).toString(36);
            if (!seenIconHashes.has(hash)) {
              seenIconHashes.add(hash);
              uniqueIconSvgs.push({ hash, svg: markup });
            }
            return { hash, mode };
          } catch {
            return undefined;
          }
        };

        fn.isElementUnoccluded = (
          el: HTMLElement,
          r: DOMRect,
          cT: number,
          cB: number,
          cL: number,
          cR: number,
          allowHoverFallthrough = false,
          inOverlayCtx = false
        ): { ok: boolean; cx: number; cy: number } => {
          const visL = Math.max(0, cL, r.left);
          const visR = Math.min(docVw, cR, r.right);
          const visT = Math.max(0, cT, r.top);
          const visB = Math.min(docVh, cB, r.bottom);
          if (visR - visL < 4 || visB - visT < 4) return { ok: false, cx: 0, cy: 0 };

          const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
          const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
          const visW = visR - visL;
          const visH = visB - visT;
          const probePts: Array<[number, number]> = [
            [lcX, lcY],
            [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))), lcY],
            [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))), lcY],
            [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.25)))],
            [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.75)))],
          ];
          const rootNode = el.getRootNode ? (el.getRootNode() as Document | ShadowRoot) : document;
          const elArea = Math.max(1, r.width * r.height);
          const UNIFIED_OVERLAY_SEL =
            '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], ' +
            '.notion-overlay-container, [data-radix-popper-content-wrapper], [data-radix-menu-content], ' +
            '[data-floating-ui-portal], [data-popper-placement], .atlaskit-portal, .atlaskit-portal-container, [data-ds--portal], ' +
            '.MuiPopover-root, .MuiMenu-root, .ant-popover, .ant-dropdown, .ant-select-dropdown, .tippy-box';

          for (let s = 0; s < probePts.length; s++) {
            const sx = probePts[s][0];
            const sy = probePts[s][1];
            let hit: Element | null = null;
            try {
              hit =
                (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
                  ? (rootNode as ShadowRoot).elementFromPoint(sx, sy)
                  : null) || document.elementFromPoint(sx, sy);
            } catch {}
            if (!hit) continue;

            let ok = false;
            const hitLabel = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest ? (hit.closest('label') as HTMLLabelElement | null) : null);
            if (hit === el || el.contains(hit)) {
              ok = true;
            } else if (hitLabel && (hitLabel.control === el || (el.id && hitLabel.getAttribute('for') === el.id))) {
              ok = true;
            } else if (hit.contains(el)) {
              if (allowHoverFallthrough) {
                ok = true;
              } else {
                const hr = hit.getBoundingClientRect();
                ok =
                  (hr.width * hr.height <= elArea * 2.8 && hr.width <= r.width * 2.0 + 28 && hr.height <= r.height * 2.0 + 28) ||
                  (inOverlayCtx && hr.height <= 90 && hr.width <= 560);
              }
            } else if (el.parentElement && el.parentElement.contains(hit)) {
              if (allowHoverFallthrough) {
                ok = true;
              } else {
                const pr = el.parentElement.getBoundingClientRect();
                ok =
                  (pr.width <= r.width * 2.0 + 28 && pr.height <= r.height * 2.0 + 28) ||
                  (inOverlayCtx && pr.height <= 90 && pr.width <= 560);
              }
            } else if (allowHoverFallthrough) {
              const hitOverlay: Element | null =
                typeof hit.closest === 'function' ? hit.closest(UNIFIED_OVERLAY_SEL) : null;
              if (!hitOverlay || hitOverlay.contains(el)) {
                let anc: HTMLElement | null = el.parentElement;
                for (let up = 0; up < 4 && anc && anc !== body && anc !== document.documentElement; up++) {
                  if (anc.contains(hit)) {
                    const ar = anc.getBoundingClientRect();
                    if (ar.height <= 260 && ar.width <= docVw * 0.96) {
                      ok = true;
                    }
                    break;
                  }
                  anc = anc.parentElement;
                }
              }
            }

            if (ok) {
              const maxW = isMain ? 1279 : Math.max(1, Math.round(docVw + fOffX - 1));
              const maxH = isMain ? 799 : Math.max(1, Math.round(docVh + fOffY - 1));
              return {
                ok: true,
                cx: Math.max(1, Math.min(isMain ? vw - 1 : maxW, Math.round(sx + fOffX))),
                cy: Math.max(1, Math.min(isMain ? vh - 1 : maxH, Math.round(sy + fOffY))),
              };
            }
          }
          return { ok: false, cx: 0, cy: 0 };
        };

        // Single-pass DFS across active roots (pierces open Shadow DOMs & collects scroll-anchored pageText)
        const MAX_WINDOW_CHARS = 4200;
        const TEXT_SKIP: Record<string, number> = {
          SCRIPT: 1,
          STYLE: 1,
          NOSCRIPT: 1,
          TEMPLATE: 1,
          SVG: 1,
          CANVAS: 1,
          TEXTAREA: 1,
          SELECT: 1,
          OPTION: 1,
          HEAD: 1,
        };
        const BLOCK_SEL =
          'p, div, li, h1, h2, h3, h4, h5, h6, tr, section, article, header, footer, blockquote, pre, dd, dt, summary, figcaption, main, aside';
        const INTERACTIVE_DESC_SEL =
          'a, button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="menuitem"], [role="treeitem"], [contenteditable="true"], [contenteditable="plaintext-only"], [tabindex="0"]';

        let aboveChars = 0;
        let inViewportText = '';
        let belowViewportText = '';
        let remainingBelowChars = 0;
        let lastInViewBlock: Element | null = null;
        let lastBelowBlock: Element | null = null;
        let visitedTextNodes = 0;
        const textRange = wantText ? document.createRange() : null;
        const parentZoneCache = new WeakMap<Element, number>();
        const PRUNE_CONTAINER_TAGS: Record<string, number> = {
          DIV: 1,
          SECTION: 1,
          ARTICLE: 1,
          LI: 1,
          UL: 1,
          OL: 1,
          TR: 1,
          ASIDE: 1,
          FOOTER: 1,
        };
        const OFFSCREEN_INT_SEL = 'a[href],button,input:not([type="hidden"]),select,textarea,[role="button"],[role="link"]';

        const dfsStack = [...walkRoots];
        const openOverlayRootSet = new Set<Element>(extraPortalRoots);
        while (dfsStack.length > 0 && visitedElements < 45000) {
          const cur = dfsStack.pop()!;
          const node = cur.node;

          if (node.nodeType === 11) {
            const sKids = node.childNodes;
            for (let k = sKids.length - 1; k >= 0; k--) {
              dfsStack.push({
                node: sKids[k],
                depth: cur.depth,
                cT: cur.cT,
                cB: cur.cB,
                cL: cur.cL,
                cR: cur.cR,
                pT: cur.pT,
                pB: cur.pB,
                pL: cur.pL,
                pR: cur.pR,
                inModal: cur.inModal,
                suppressed: cur.suppressed,
                inTextRoot: cur.inTextRoot,
                skipUi: cur.skipUi,
                inChrome: cur.inChrome,
                inHoverReveal: cur.inHoverReveal,
                hasInteractiveAncestor: cur.hasInteractiveAncestor,
                groupStack: cur.groupStack,
              });
            }
            continue;
          }

          if (node.nodeType === 3) {
            if (wantText && cur.inTextRoot && textRange && remainingBelowChars < 4000 && visitedTextNodes < 9000) {
              const rawVal = node.nodeValue;
              if (rawVal) {
                const txt = rawVal.replace(/\s+/g, ' ').trim();
                if (txt) {
                  visitedTextNodes++;
                  const parentEl = node.parentElement;
                  if (parentEl && !TEXT_SKIP[parentEl.tagName]) {
                    let zone = parentZoneCache.get(parentEl) || 0;
                    if (zone === 0) {
                      const pr = parentEl.getBoundingClientRect();
                      if (pr.width < 2 && pr.height < 2) {
                        zone = 5;
                      } else if (pr.right <= cur.cL + 1 || pr.left >= cur.cR - 1) {
                        zone = 4;
                      } else if (pr.bottom <= cur.cT + 2) {
                        zone = 1;
                      } else if (pr.top >= cur.cB - 2) {
                        zone = 3;
                      } else if (pr.top >= cur.cT && pr.bottom <= cur.cB - 2) {
                        zone = 2;
                      } else {
                        zone = 5;
                      }
                      parentZoneCache.set(parentEl, zone);
                    }

                    if (zone === 4) {
                      // horizontally clipped
                    } else if (zone === 1) {
                      aboveChars += txt.length + 1;
                    } else if (zone === 2 || zone === 3) {
                      const blockEl = (parentEl.closest ? parentEl.closest(BLOCK_SEL) : null) || parentEl;
                      const totalCollected = inViewportText.length + belowViewportText.length;
                      if (zone === 2) {
                        if (inViewportText.length < MAX_WINDOW_CHARS) {
                          const sep = !inViewportText
                            ? ''
                            : blockEl !== lastInViewBlock
                              ? '\n'
                              : /^[,.;:!?)\]}]/.test(txt)
                                ? ''
                                : ' ';
                          inViewportText += sep + txt;
                          lastInViewBlock = blockEl;
                        } else {
                          remainingBelowChars += txt.length + 1;
                        }
                      } else {
                        if (totalCollected < MAX_WINDOW_CHARS) {
                          const sep = !belowViewportText
                            ? ''
                            : blockEl !== lastBelowBlock
                              ? '\n'
                              : /^[,.;:!?)\]}]/.test(txt)
                                ? ''
                                : ' ';
                          belowViewportText += sep + txt;
                          lastBelowBlock = blockEl;
                        } else {
                          remainingBelowChars += txt.length + 1;
                        }
                      }
                    } else {
                      textRange.selectNodeContents(node);
                      const tr = textRange.getBoundingClientRect();
                      if (tr.width >= 2 || tr.height >= 2) {
                        if (tr.right > cur.cL + 1 && tr.left < cur.cR - 1) {
                          if (tr.bottom <= cur.cT + 2) {
                            aboveChars += txt.length + 1;
                          } else {
                            const blockEl = (parentEl.closest ? parentEl.closest(BLOCK_SEL) : null) || parentEl;
                            const totalCollected = inViewportText.length + belowViewportText.length;
                            if (tr.top < cur.cB - 2) {
                              if (inViewportText.length < MAX_WINDOW_CHARS) {
                                const sep = !inViewportText
                                  ? ''
                                  : blockEl !== lastInViewBlock
                                    ? '\n'
                                    : /^[,.;:!?)\]}]/.test(txt)
                                      ? ''
                                      : ' ';
                                inViewportText += sep + txt;
                                lastInViewBlock = blockEl;
                              } else {
                                remainingBelowChars += txt.length + 1;
                              }
                            } else {
                              if (totalCollected < MAX_WINDOW_CHARS) {
                                const sep = !belowViewportText
                                  ? ''
                                  : blockEl !== lastBelowBlock
                                    ? '\n'
                                    : /^[,.;:!?)\]}]/.test(txt)
                                      ? ''
                                      : ' ';
                                belowViewportText += sep + txt;
                                lastBelowBlock = blockEl;
                              } else {
                                remainingBelowChars += txt.length + 1;
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
            continue;
          }

          if (node.nodeType !== 1) continue;
          const el = node as HTMLElement;
          if (!cur.inModal && portalRootSet.has(el)) continue;
          if (cur.inModal && openOverlayRootSet.has(el)) {
            const ovLbl = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
            const ovRole = (el.getAttribute('role') || '').toLowerCase();
            if (ovRole !== 'listbox' && ovRole !== 'dialog' && ovRole !== 'alertdialog' && entries.length < MAX_FRAME_ENTRIES) {
              entries.push({
                kind: 'line',
                text: `open_overlay${ovLbl ? ` "${ovLbl}"` : ''}`,
              });
            }
          }
          const tag = el.tagName;
          if (!tag || SKIP_TAGS[tag] || SVG_INNER[tag]) continue;

          visitedElements++;

          if ((el as any).hidden === true || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) continue;
          if (el.style && el.style.display === 'none') continue;

          const isCanvas = tag === 'CANVAS';
          const tagLower = tag.toLowerCase();
          const roleAttr = (el.getAttribute('role') || '').toLowerCase();
          const isInputTag = tag === 'INPUT';
          const inputType = isInputTag ? String((el as HTMLInputElement).type || 'text').toLowerCase() : '';
          if (isInputTag && inputType === 'hidden') continue;

          const cs = window.getComputedStyle(el);
          if (!cs || cs.display === 'none') continue;
          const selfOpacityZero = Number(cs.opacity) <= 0;
          const selfVisHidden = cs.visibility === 'hidden' || cs.visibility === 'collapse';

          let rectCache: DOMRect | null = null;
          const isHoverHiddenNode = cur.inHoverReveal || ((selfOpacityZero || selfVisHidden) && !isInputTag);
          if ((selfOpacityZero || selfVisHidden) && !isInputTag) {
            const hidStateClosed =
              el.getAttribute('data-state') === 'closed' ||
              el.getAttribute('data-open') === 'false' ||
              tag === 'DIALOG' ||
              roleAttr === 'menu' ||
              roleAttr === 'listbox' ||
              roleAttr === 'dialog' ||
              roleAttr === 'alertdialog' ||
              roleAttr === 'tooltip' ||
              roleAttr === 'tabpanel' ||
              el.getAttribute('aria-modal') === 'true';
            if (hidStateClosed) continue;

            const hidClsId = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''}`;
            if (/\b(?:tooltip|popover|dropdown-?menu|context-?menu|modal|dialog|drawer|backdrop|toast|snackbar|tippy)\b/i.test(hidClsId)) {
              continue;
            }
            if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || (cs.clipPath && cs.clipPath.includes('inset(50%)'))) {
              continue;
            }
            if (cs.display !== 'contents') {
              const hr = (rectCache = el.getBoundingClientRect());
              const isCompactBarOrRail = hr.height <= 260 || (hr.width <= 140 && hr.height <= docVh * 0.85);
              if (
                hr.width < 6 ||
                hr.height < 6 ||
                hr.width > docVw * 0.8 ||
                !isCompactBarOrRail ||
                hr.bottom <= Math.min(cur.cT, cur.pT) + 1 ||
                hr.top >= Math.max(cur.cB, cur.pB) - 1 ||
                hr.right <= Math.min(cur.cL, cur.pL) + 1 ||
                hr.left >= Math.max(cur.cR, cur.pR) - 1
              ) {
                continue;
              }
            }
          }
          if (
            PRUNE_CONTAINER_TAGS[tag] &&
            !cur.inModal &&
            !el.shadowRoot &&
            el.childElementCount >= 2 &&
            cs.position !== 'fixed' &&
            cs.position !== 'sticky' &&
            !roleAttr
          ) {
            const pr = (rectCache = el.getBoundingClientRect());
            if (pr.height >= 24 && pr.width > 0) {
              if (pr.bottom <= cur.cT - 120) {
                offscreenAboveCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
                if (wantText && cur.inTextRoot) {
                  aboveChars += Math.min(2500, (el.textContent || '').trim().length);
                }
                continue;
              }
              if (
                pr.top >= cur.cB + 120 &&
                offscreenBelowSamples.length >= 6 &&
                (!wantText || !cur.inTextRoot || remainingBelowChars >= 4000 || inViewportText.length + belowViewportText.length >= MAX_WINDOW_CHARS)
              ) {
                offscreenBelowCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
                if (wantText && cur.inTextRoot) {
                  remainingBelowChars += Math.min(2500, (el.textContent || '').trim().length);
                }
                continue;
              }
            }
          }

          if (isMain && tag === 'IFRAME' && !selfVisHidden && !isHoverHiddenNode && cs.pointerEvents !== 'none') {
            const er = rectCache || (rectCache = el.getBoundingClientRect());
            if (
              er.width >= 50 &&
              er.height >= 30 &&
              er.bottom > 4 &&
              er.top < docVh - 4 &&
              er.right > 4 &&
              er.left < docVw - 4
            ) {
              visibleIframeCount++;
            }
          }

          // Update overflow clip bounds top-down
          let nT = cur.cT;
          let nB = cur.cB;
          let nL = cur.cL;
          let nR = cur.cR;
          let npT = cur.pT;
          let npB = cur.pB;
          let npL = cur.pL;
          let npR = cur.pR;
          const nInModal = cur.inModal || tag === 'DIALOG' || roleAttr === 'dialog' || roleAttr === 'alertdialog' || el.getAttribute('aria-modal') === 'true';

          if (cs.position === 'fixed') {
            nT = 0;
            nB = docVh;
            nL = 0;
            nR = docVw;
            npT = 0;
            npB = docVh;
            npL = 0;
            npR = docVw;
          }

          if (el !== document.documentElement && el !== body) {
            const oy = (cs.overflowY || '').toLowerCase();
            const ox = (cs.overflowX || '').toLowerCase();
            const clipsY = oy === 'auto' || oy === 'scroll' || oy === 'overlay' || oy === 'hidden' || oy === 'clip';
            const clipsX = ox === 'auto' || ox === 'scroll' || ox === 'overlay' || ox === 'hidden' || ox === 'clip';
            if (clipsY || clipsX) {
              const er = rectCache || (rectCache = el.getBoundingClientRect());
              if (er.width <= 0 || er.height <= 0) continue;
              if (clipsY) {
                nT = Math.max(nT, er.top);
                nB = Math.min(nB, er.bottom);
                if (cs.position !== 'static' || oy === 'clip') {
                  npT = Math.max(npT, er.top);
                  npB = Math.min(npB, er.bottom);
                }
              }
              if (clipsX) {
                nL = Math.max(nL, er.left);
                nR = Math.min(nR, er.right);
                if (cs.position !== 'static' || ox === 'clip') {
                  npL = Math.max(npL, er.left);
                  npR = Math.min(npR, er.right);
                }
              }
            }

            // Scrollable inner pane discovery
            if (
              !cur.skipUi &&
              !selfVisHidden &&
              !isHoverHiddenNode &&
              rawPanes.length < 16 &&
              (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
              (CONTAINER_SCROLL_TAGS[tag] || el.clientHeight >= 60) &&
              el.clientHeight >= 60 &&
              el.scrollHeight > el.clientHeight + 20
            ) {
              const r = rectCache || (rectCache = el.getBoundingClientRect());
              if (r.width >= 110 && r.height >= 75) {
                const visL = Math.max(0, r.left);
                const visR = Math.min(docVw, r.right);
                const visT = Math.max(0, r.top);
                const visB = Math.min(docVh, r.bottom);
                if (visR - visL >= 100 && visB - visT >= 60) {
                  let safeX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                  let safeY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                  let foundUnoccluded = false;
                  const elRoot = el.getRootNode ? el.getRootNode() : document;
                  for (let c = 0; c < PANE_LOC_OFFSETS.length; c++) {
                    const tx = Math.max(1, Math.min(docVw - 1, Math.round(visL + (visR - visL) * PANE_LOC_OFFSETS[c][0])));
                    const ty = Math.max(1, Math.min(docVh - 1, Math.round(visT + (visB - visT) * PANE_LOC_OFFSETS[c][1])));
                    const hit = document.elementFromPoint(tx, ty);
                    if (
                      hit &&
                      (hit === el ||
                        el.contains(hit) ||
                        (elRoot instanceof ShadowRoot && elRoot.host && (hit === elRoot.host || elRoot.host.contains(hit))))
                    ) {
                      safeX = tx;
                      safeY = ty;
                      foundUnoccluded = true;
                      break;
                    }
                  }
                  if (!foundUnoccluded) {
                    const topHit = document.elementFromPoint(safeX, safeY);
                    foundUnoccluded = Boolean(!topHit || el.contains(topHit) || topHit === el);
                  }
                  if (foundUnoccluded) {
                    const paneViewH = Math.round(el.clientHeight) || Math.round(visB - visT);
                    const paneMax = Math.max(0, Math.round(el.scrollHeight - el.clientHeight));
                    const paneTop = Math.round(el.scrollTop);
                    const panePercent = paneMax > 0 ? Math.min(100, Math.round(((paneTop + paneViewH) / el.scrollHeight) * 100)) : 100;
                    let pLabel =
                      el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('data-testid') || '';
                    if (!pLabel && el.childElementCount > 0) {
                      const heading = el.querySelector('h1, h2, h3, h4, [role="heading"]');
                      if (heading && heading.textContent) pLabel = heading.textContent;
                    }
                    if (!pLabel && el.id) pLabel = el.id;
                    if (!pLabel && el.textContent) pLabel = el.textContent.slice(0, 60);
                    pLabel = fn.sanitize(pLabel || (nInModal ? 'Modal pane' : 'Scrollable pane'), 42) || (nInModal ? 'Modal pane' : 'Scrollable pane');

                    const info = {
                      label: pLabel,
                      x: Math.round(safeX + fOffX),
                      y: Math.round(safeY + fOffY),
                      width: Math.round(visR - visL),
                      height: Math.round(visB - visT),
                      scrollY: paneTop,
                      maxScrollY: paneMax,
                      scrollHeight: Math.round(el.scrollHeight),
                      clientHeight: paneViewH,
                      percent: panePercent,
                      canScrollUp: paneTop > 4,
                      canScrollDown: paneMax > 15 && paneTop < paneMax - 6,
                      inModal: nInModal,
                      inIframe: !isMain,
                      area: Math.round((visR - visL) * (visB - visT)),
                    };
                    rawPanes.push(info);
                    if (nInModal && (!modalPane || info.area > modalPane.area)) modalPane = info;
                    if (!largestInnerPane || info.area > largestInnerPane.area) largestInnerPane = info;
                  }
                }
              }
            }
          }

          let nextDepth = cur.depth;
          let nextSuppressed = cur.suppressed;
          let skipDescendants = false;
          const nextInHoverReveal = cur.inHoverReveal || ((selfOpacityZero || selfVisHidden) && !isInputTag);
          const nextInTextRoot = !nextInHoverReveal && (cur.inTextRoot || el === textRoot) && !TEXT_SKIP[tag];
          const isSvgRoot = tag === 'SVG';
          let nextHasInteractiveAncestor = cur.hasInteractiveAncestor;
          let nextGroupStack: GroupTag[] = cur.groupStack || [];

          let nextInChrome = cur.inChrome;
          if (tag === 'MAIN' || roleAttr === 'main') {
            nextInChrome = false;
            nextGroupStack = [];
          } else if (
            tag === 'HEADER' ||
            tag === 'NAV' ||
            tag === 'ASIDE' ||
            tag === 'FOOTER' ||
            roleAttr === 'navigation' ||
            roleAttr === 'complementary' ||
            roleAttr === 'banner' ||
            roleAttr === 'contentinfo'
          ) {
            nextInChrome = true;
          } else if (!nextInChrome && isMain && docVw >= 900 && (tag === 'DIV' || tag === 'SECTION') && el.childElementCount >= 3) {
            const clsIdHint = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`;
            if (/(?:sidebar|side-?rail|left-?rail|right-?rail|refinement|filter|drawer|facet|nav-bar|navbar|topbar|header)/i.test(clsIdHint)) {
              const sr = rectCache || (rectCache = el.getBoundingClientRect());
              if (
                ((sr.width >= 120 && sr.width <= 370 && sr.height >= 220 && (sr.left <= 40 || sr.right >= docVw - 40)) ||
                  (sr.height >= 40 && sr.height <= 190 && sr.top <= 20 && sr.width >= docVw * 0.7)) &&
                !el.querySelector('main, [role="main"]')
              ) {
                nextInChrome = true;
              }
            }
          }

          const isSubmitBtn = isInputTag && (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image');
          const isNativeLink = tag === 'A' && (el.hasAttribute('href') || roleAttr === 'link');
          if (isNativeLink && !isHoverHiddenNode && collectedHrefs.length < 240) {
            const rawAnchorHref = (el as HTMLAnchorElement).href || '';
            if (rawAnchorHref && rawAnchorHref.startsWith('http')) {
              collectedHrefs.push(rawAnchorHref);
            }
          }
          const isNativeControl =
            tag === 'BUTTON' ||
            tag === 'SELECT' ||
            tag === 'TEXTAREA' ||
            tag === 'SUMMARY' ||
            isInputTag ||
            isNativeLink ||
            ((tag === 'AUDIO' || tag === 'VIDEO') && el.hasAttribute('controls'));

          if (!cur.skipUi) {
            const rawCeAttr = el.getAttribute('contenteditable');
            const hasExplicitCe = rawCeAttr !== null && rawCeAttr.toLowerCase() !== 'false';
            const isContentEditable =
              hasExplicitCe ||
              (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable));

            const hasAriaRole = Boolean(NATIVE_INTERACTIVE_ROLES[roleAttr]);
            const isGridCellControl =
              roleAttr === 'gridcell' || roleAttr === 'cell' || roleAttr === 'columnheader' || roleAttr === 'rowheader';
            const tabIdxAttr = el.getAttribute('tabindex');
            const hasPositiveOrZeroTab = tabIdxAttr !== null && tabIdxAttr !== '' && Number(tabIdxAttr) >= 0;
            const cls = typeof el.className === 'string' ? el.className : '';
            const hasClickAttr = el.hasAttribute('onclick');
            const hasAriaTrigger =
              el.hasAttribute('aria-haspopup') ||
              el.hasAttribute('aria-expanded') ||
              (el.hasAttribute('aria-controls') && el.childElementCount <= 8);
            const isInteractiveRowRole =
              roleAttr === 'row' && (hasPositiveOrZeroTab || hasClickAttr || cs.cursor === 'pointer' || el.hasAttribute('aria-selected'));
            const isCustomBtnTag = tagLower.includes('button') || tagLower.endsWith('-btn');
            const hasBtnClass = /(?:^|\s|[-_])(?:button|btn|cta|apply|submit)(?:\s|$|[-_])/i.test(cls);
            const isPointerSkipTag =
              tag === 'BODY' ||
              tag === 'HTML' ||
              tag === 'MAIN' ||
              tag === 'FORM' ||
              tag === 'LABEL' ||
              tag === 'UL' ||
              tag === 'OL' ||
              tag === 'TABLE' ||
              tag === 'TBODY';
            const isOverlayContainerRoot =
              openOverlayRootSet.has(el) ||
              el === activeModalEl ||
              roleAttr === 'dialog' ||
              roleAttr === 'alertdialog' ||
              roleAttr === 'menu' ||
              roleAttr === 'listbox';
            const hasFormDesc =
              !isInputTag &&
              tag !== 'TEXTAREA' &&
              tag !== 'SELECT' &&
              !isContentEditable &&
              el.childElementCount > 0 &&
              Boolean(
                el.querySelector(
                  'input:not([type="hidden"]), textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable="true"], [contenteditable="plaintext-only"]'
                )
              );
            const isCompositeControlHost =
              !isInputTag &&
              tag !== 'TEXTAREA' &&
              tag !== 'SELECT' &&
              !isContentEditable &&
              ((isOverlayContainerRoot && (el.childElementCount > 0 || tag === 'DIALOG' || roleAttr === 'dialog' || roleAttr === 'alertdialog')) ||
                (!isNativeControl && hasFormDesc));

            let isPointerMultiItemContainer = false;
            if (
              (cs.cursor === 'pointer' || hasAriaTrigger || hasBtnClass || hasPositiveOrZeroTab || roleAttr === 'button') &&
              !isPointerSkipTag &&
              !isNativeControl &&
              !isSvgRoot &&
              !isCompositeControlHost &&
              el.childElementCount >= 2
            ) {
              const explicitDescCount = el.querySelectorAll ? el.querySelectorAll(INTERACTIVE_DESC_SEL).length : 0;
              if (explicitDescCount >= 2) {
                isPointerMultiItemContainer = true;
              } else if (
                tag === 'DIV' ||
                tag === 'SECTION' ||
                tag === 'ARTICLE' ||
                tag === 'ASIDE' ||
                tag === 'NAV' ||
                tag === 'HEADER' ||
                tag === 'FOOTER'
              ) {
                const oySelf = (cs.overflowY || '').toLowerCase();
                if ((oySelf === 'auto' || oySelf === 'scroll' || oySelf === 'overlay') && el.scrollHeight > el.clientHeight + 8) {
                  isPointerMultiItemContainer = true;
                } else {
                  const rrCheck = rectCache || (rectCache = el.getBoundingClientRect());
                  const rawContainerTextLen = (el.textContent || '').trim().length;
                  if (rrCheck.height >= 85 && rawContainerTextLen > 90) {
                    let pointerItemCount = 0;
                    let nestedBlockChildren = 0;
                    const kidsCheck = el.children;
                    const maxKidsCheck = Math.min(kidsCheck.length, 12);
                    for (let kc = 0; kc < maxKidsCheck; kc++) {
                      const kEl = kidsCheck[kc] as HTMLElement;
                      const kTag = kEl.tagName;
                      if (!kTag || kTag === 'SVG' || kTag === 'IMG' || kTag === 'PICTURE' || kTag === 'HR' || kTag === 'BR') continue;
                      const kTxt = (kEl.textContent || '').trim();
                      if (!kTxt) continue;
                      const kr = kEl.getBoundingClientRect();
                      if (kr.width < 20 || kr.height < 16) continue;
                      const kCs = window.getComputedStyle(kEl);
                      if (!kCs || kCs.display === 'none' || kCs.visibility === 'hidden') continue;
                      if (kTag === 'LI' || kTag === 'A' || kTag === 'BUTTON' || kCs.cursor === 'pointer') {
                        pointerItemCount++;
                        if (kEl.childElementCount > 0) nestedBlockChildren++;
                      }
                    }
                    if (pointerItemCount >= 3 || (pointerItemCount >= 2 && nestedBlockChildren >= 1)) {
                      isPointerMultiItemContainer = true;
                    }
                  }
                }
              }
            }

            const allowModalPointerChild =
              cur.inModal &&
              !isPointerMultiItemContainer &&
              cs.display !== 'inline' &&
              tag !== 'SPAN';
            const hasPointer =
              cs.cursor === 'pointer' &&
              (!cur.hasInteractiveAncestor || allowModalPointerChild) &&
              !isPointerSkipTag &&
              !isPointerMultiItemContainer;

            const isLabelEl = tag === 'LABEL' && Boolean((el as HTMLLabelElement).control);

            let effectiveRole = '';
            let priority = 1;

            const allowInteractiveNode = isHoverHiddenNode ? !isLabelEl : !selfVisHidden && !isLabelEl && cs.pointerEvents !== 'none';
            if (isCompositeControlHost || isPointerMultiItemContainer) {
              // Keep overlay/form/multi-item wrappers structural so nested inputs and pointer options are extracted cleanly
            } else if (allowInteractiveNode && isHoverHiddenNode) {
              if (
                roleAttr === 'button' ||
                roleAttr === 'menuitem' ||
                roleAttr === 'menuitemcheckbox' ||
                roleAttr === 'menuitemradio' ||
                roleAttr === 'switch' ||
                roleAttr === 'tab' ||
                tag === 'BUTTON' ||
                isSubmitBtn ||
                isCustomBtnTag ||
                hasClickAttr ||
                hasAriaTrigger
              ) {
                effectiveRole =
                  roleAttr === 'menuitem' || roleAttr === 'menuitemcheckbox' || roleAttr === 'menuitemradio' || roleAttr === 'switch' || roleAttr === 'tab'
                    ? roleAttr
                    : 'button';
                priority = 2;
              } else if (isNativeLink) {
                effectiveRole = 'link';
                priority = 2;
              } else if (isInputTag && (inputType === 'checkbox' || inputType === 'radio')) {
                effectiveRole = inputType === 'radio' ? 'radio' : 'checkbox';
                priority = 2;
              }
            } else if (allowInteractiveNode) {
              if (isCanvas) {
                const cr = rectCache || (rectCache = el.getBoundingClientRect());
                if (cr.width >= 40 && cr.height >= 40) {
                  effectiveRole = 'canvas';
                  priority = 0;
                }
              } else if (
                NATIVE_INTERACTIVE_ROLES[roleAttr] &&
                !(roleAttr === 'listbox' && el.childElementCount > 0)
              ) {
                effectiveRole = NATIVE_INTERACTIVE_ROLES[roleAttr];
                if (isInputTag && !isSubmitBtn && (effectiveRole === 'combobox' || effectiveRole === 'searchbox')) {
                  const roleHint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase();
                  const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(roleHint);
                  const isGeneralSearch =
                    effectiveRole === 'searchbox' ||
                    inputType === 'search' ||
                    /\b(?:search|query|keyword|find|lookup|q)\b/i.test(roleHint) ||
                    /twotabsearch|searchbox/i.test(roleHint);
                  if (isGeneralSearch && !isStructuredPicker && !(el as HTMLInputElement).readOnly) {
                    effectiveRole = 'searchbox';
                  }
                }
                priority = effectiveRole === 'link' ? 2 : 3;
              } else if (isInputTag) {
                if (isSubmitBtn) effectiveRole = 'button';
                else if (inputType === 'checkbox') effectiveRole = 'checkbox';
                else if (inputType === 'radio') effectiveRole = 'radio';
                else if (inputType === 'range') effectiveRole = 'slider';
                else if (inputType === 'number') effectiveRole = 'spinbutton';
                else {
                  const inpHint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase();
                  const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(inpHint);
                  const isGeneralSearch =
                    inputType === 'search' ||
                    /\b(?:search|query|keyword|find|lookup|q)\b/i.test(inpHint) ||
                    /twotabsearch|searchbox/i.test(inpHint);
                  if (isGeneralSearch && !isStructuredPicker) {
                    effectiveRole = 'searchbox';
                  } else if (el.getAttribute('list') || el.getAttribute('aria-autocomplete') || el.getAttribute('aria-haspopup') === 'listbox') {
                    effectiveRole = 'combobox';
                  } else {
                    effectiveRole = 'textbox';
                  }
                }
                priority = 3;
              } else if (tag === 'SELECT') {
                effectiveRole = 'combobox';
                priority = 3;
              } else if (tag === 'TEXTAREA') {
                effectiveRole = 'textbox';
                priority = 3;
              } else if (tag === 'BUTTON' || tag === 'SUMMARY') {
                effectiveRole = 'button';
                priority = 3;
              } else if (isNativeLink) {
                effectiveRole = 'link';
                priority = 2;
              } else if (isContentEditable) {
                effectiveRole = 'textbox';
                priority = 3;
              } else if (isGridCellControl) {
                effectiveRole = roleAttr === 'cell' ? 'gridcell' : roleAttr;
                priority = 2;
              } else if (isInteractiveRowRole) {
                effectiveRole = 'button';
                priority = 2;
              } else if (hasAriaTrigger) {
                effectiveRole = el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('aria-autocomplete') ? 'combobox' : 'button';
                priority = 2;
              } else if (hasClickAttr || isCustomBtnTag || hasBtnClass) {
                effectiveRole = 'button';
                priority = 2;
              } else if ((hasPointer || hasPositiveOrZeroTab) && !isSvgRoot) {
                const rr = rectCache || (rectCache = el.getBoundingClientRect());
                const isHugeWrapper = rr.width > docVw * 0.85 && rr.height > docVh * 0.7;
                if (!isHugeWrapper) {
                  effectiveRole = 'button';
                  priority = hasPositiveOrZeroTab ? 2 : 1;
                }
              } else if (isSvgRoot && (hasClickAttr || hasAriaRole || cs.cursor === 'pointer')) {
                effectiveRole = hasAriaRole ? NATIVE_INTERACTIVE_ROLES[roleAttr] : 'button';
                priority = 1;
              }
            }

            // Emit interactive element or track offscreen
            if (effectiveRole) {
              let r = rectCache || (rectCache = el.getBoundingClientRect());
              let hitTargetEl: HTMLElement = el;
              if (isInputTag && (r.width < 4 || r.height < 4 || selfOpacityZero)) {
                const lbls = (el as HTMLInputElement).labels;
                if (lbls && lbls.length > 0) {
                  const lr = lbls[0].getBoundingClientRect();
                  if (lr.width >= 8 && lr.height >= 8) {
                    r = lr;
                    hitTargetEl = lbls[0];
                  }
                }
              }

              const isHoverRevealEl = isHoverHiddenNode && hitTargetEl === el;
              const useClipT = cs.position === 'absolute' ? npT : nT;
              const useClipB = cs.position === 'absolute' ? npB : nB;
              const useClipL = cs.position === 'absolute' ? npL : nL;
              const useClipR = cs.position === 'absolute' ? npR : nR;
              const hasValidSize = isHoverRevealEl
                ? r.width >= 6 && r.height >= 6 && r.width <= 360 && r.height <= 120
                : (r.width >= 4 && r.height >= 4 && !selfOpacityZero) || (hitTargetEl !== el && r.width >= 8 && r.height >= 8);
              if (hasValidSize) {
                const gx = r.left + fOffX;
                const gy = r.top + fOffY;
                const clippedAbove = r.bottom <= useClipT + 2 || (isMain && gy + r.height <= 2);
                const clippedBelow = r.top >= useClipB - 2 || (isMain && gy >= docVh - 2);
                const clippedSide = r.right <= useClipL + 2 || r.left >= useClipR - 2 || (isMain && (gx + r.width <= 2 || gx >= docVw - 2));

                if (clippedAbove) {
                  if (!isHoverRevealEl) {
                    offscreenAboveCount++;
                    if (offscreenAboveSamples.length < 4) {
                      const quickLbl = fn.sanitize(
                        el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('value') || el.textContent || '',
                        36
                      );
                      const sample = quickLbl ? `${effectiveRole} "${quickLbl}"` : '';
                      if (sample && !seenOffAbove.has(sample)) {
                        seenOffAbove.add(sample);
                        offscreenAboveSamples.push(sample);
                      }
                    }
                    if (!isContentEditable && isNativeControl && !el.querySelector(INTERACTIVE_DESC_SEL)) {
                      skipDescendants = true;
                    }
                  }
                } else if (clippedBelow) {
                  if (!isHoverRevealEl) {
                    offscreenBelowCount++;
                    if (offscreenBelowSamples.length < 6) {
                      const quickLbl = fn.sanitize(
                        el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('value') || el.textContent || '',
                        36
                      );
                      const sample = quickLbl ? `${effectiveRole} "${quickLbl}"` : '';
                      if (sample && !seenOffBelow.has(sample)) {
                        seenOffBelow.add(sample);
                        offscreenBelowSamples.push(sample);
                      }
                    }
                    if (!isContentEditable && isNativeControl && !el.querySelector(INTERACTIVE_DESC_SEL)) {
                      skipDescendants = true;
                    }
                  }
                } else if (
                  !clippedSide &&
                  (!isHoverRevealEl || hoverRevealEmitted < MAX_HOVER_REVEAL) &&
                  emittedInteractive < MAX_VIEWPORT_ELS &&
                  entries.length < MAX_FRAME_ENTRIES &&
                  (cur.inModal ||
                    emittedInteractive < GENERAL_VIEWPORT_CAP ||
                    isCanvas ||
                    isGridCellControl ||
                    effectiveRole === 'textbox' ||
                    effectiveRole === 'searchbox' ||
                    effectiveRole === 'combobox')
                ) {
                  const occ = fn.isElementUnoccluded(hitTargetEl, r, useClipT, useClipB, useClipL, useClipR, isHoverRevealEl, Boolean(cur.inModal));
                  if (occ.ok) {
                    let safeName = fn.getAccessibleName(el, effectiveRole, isSubmitBtn);
                    const rawAriaLbl = (el.getAttribute('aria-label') || '').trim().toLowerCase();
                    const initialNameLow = safeName.toLowerCase();
                    const hasNestedPropVal = tableCols.length > 0 && rawAriaLbl !== 'property value' && Boolean(el.querySelector?.('[aria-label="property value"]'));
                    let suppressEmptyPropNoise = false;
                    if (
                      rawAriaLbl === 'property value' ||
                      initialNameLow === 'property value' ||
                      hasNestedPropVal ||
                      rawAriaLbl === 'checkbox' ||
                      initialNameLow === 'checkbox' ||
                      isGridCellControl
                    ) {
                      let matchedLabel = '';
                      if (tableCols.length > 0) {
                        for (let ci = 0; ci < tableCols.length; ci++) {
                          const col = tableCols[ci];
                          if ((!col.tableRoot || col.tableRoot.contains(el)) && r.top >= col.bottom - 8 && occ.cx >= col.left - 8 && occ.cx <= col.right + 8) {
                            matchedLabel = col.label;
                            break;
                          }
                        }
                      }
                      if (!matchedLabel && (rawAriaLbl === 'property value' || initialNameLow === 'property value')) {
                        let probeNode: HTMLElement | null = el;
                        for (let up = 0; up < 3 && probeNode && probeNode !== body; up++) {
                          const prevSib = probeNode.previousElementSibling as HTMLElement | null;
                          if (prevSib) {
                            const pr = prevSib.getBoundingClientRect();
                            if (pr.width >= 16 && pr.right <= r.left + 8 && Math.abs(pr.top - r.top) <= 14) {
                              const plbl = fn.sanitize(prevSib.textContent || '', 36);
                              if (plbl && !/^(?:property\s+value|empty)$/i.test(plbl)) {
                                matchedLabel = plbl;
                                break;
                              }
                            }
                          }
                          probeNode = probeNode.parentElement;
                        }
                      }
                      if (matchedLabel) {
                        if (!safeName || initialNameLow === 'property value' || initialNameLow === 'checkbox') {
                          safeName = `${matchedLabel} (empty)`;
                        } else if (!initialNameLow.startsWith(matchedLabel.toLowerCase())) {
                          safeName = fn.sanitize(`${matchedLabel}: ${safeName}`, 100);
                        }
                      } else if (initialNameLow === 'property value') {
                        safeName = '';
                        suppressEmptyPropNoise = true;
                      }
                    }
                    let safeValue = '';
                    if (tag === 'INPUT' && !isSubmitBtn && inputType !== 'checkbox' && inputType !== 'radio') {
                      const rawV = (el as HTMLInputElement).value || '';
                      safeValue = inputType === 'password' ? (rawV ? '••••' : '') : fn.sanitize(rawV, 90);
                    } else if (tag === 'TEXTAREA') {
                      safeValue = fn.sanitize((el as HTMLTextAreaElement).value || '', 90);
                    } else if (tag === 'SELECT') {
                      const selEl = el as HTMLSelectElement;
                      const selOpt = selEl.selectedOptions && selEl.selectedOptions[0];
                      safeValue = fn.sanitize(selOpt ? selOpt.textContent || selEl.value : selEl.value || '', 90);
                    } else if (isContentEditable) {
                      safeValue = fn.sanitize(el.textContent || '', 90);
                    }

                    const isExplicitIconControl =
                      tag === 'BUTTON' ||
                      tag === 'SUMMARY' ||
                      isSubmitBtn ||
                      isNativeLink ||
                      hasAriaTrigger ||
                      isCustomBtnTag ||
                      isHoverRevealEl;
                    if (!suppressEmptyPropNoise && !safeName && !safeValue && isExplicitIconControl) {
                      safeName = effectiveRole === 'link' ? 'link' : 'icon button';
                    }

                    const isAlwaysInput =
                      effectiveRole === 'textbox' ||
                      effectiveRole === 'searchbox' ||
                      effectiveRole === 'combobox' ||
                      effectiveRole === 'checkbox' ||
                      effectiveRole === 'radio' ||
                      effectiveRole === 'switch' ||
                      effectiveRole === 'slider' ||
                      effectiveRole === 'spinbutton' ||
                      effectiveRole === 'canvas';

                    const nameLow = safeName.toLowerCase();
                    if (
                      (isHoverRevealEl
                        ? safeName.length > 0 && safeName.length <= 80
                        : safeName.length > 0 || safeValue.length > 0 || isAlwaysInput) &&
                      !(priority <= 1 && (safeName.length > 120 || nameLow === 'div' || nameLow === 'span' || nameLow === 'section'))
                    ) {
                      let dupIdx = -1;
                      if (!isCanvas) {
                        for (let s = 0; s < seenCenters.length; s++) {
                          const sc = seenCenters[s];
                          if (effectiveRole === 'treeitem' && sc.el !== el && (sc.el.getAttribute('role') || '').toLowerCase() === 'treeitem') {
                            continue;
                          }
                          const dx = Math.abs(sc.x - occ.cx);
                          const dy = Math.abs(sc.y - occ.cy);
                          if ((dx <= 4 && dy <= 4) || (dx <= 12 && dy <= 12 && (sc.el.contains(el) || el.contains(sc.el) || (nameLow.length > 0 && sc.nameLower === nameLow)))) {
                            dupIdx = s;
                            break;
                          }
                        }
                      }

                      if (
                        dupIdx === -1 ||
                        priority > seenCenters[dupIdx].priority ||
                        (priority === seenCenters[dupIdx].priority && nameLow.length > 0 && seenCenters[dupIdx].nameLower.length === 0)
                      ) {
                        const deferChromeEntry =
                          nextInChrome &&
                          chromeInteractive >= MAX_CHROME_INTERACTIVE &&
                          effectiveRole !== 'searchbox' &&
                          effectiveRole !== 'textbox' &&
                          effectiveRole !== 'combobox';

                        const refKey = `r${++refSeq}`;
                        refMap.set(refKey, el);

                        const extras: string[] = [];
                        const hasPopupAttr = (el.getAttribute('aria-haspopup') || '').trim().toLowerCase();
                        if (hasPopupAttr && hasPopupAttr !== 'false') {
                          extras.push(hasPopupAttr === 'true' ? 'haspopup: true' : `haspopup: ${hasPopupAttr}`);
                        }
                        const expAttr = (el.getAttribute('aria-expanded') || '').trim().toLowerCase();
                        if (expAttr === 'true') extras.push('expanded: true');
                        else if (expAttr === 'false') extras.push('expanded: false');
                        if (el.getAttribute('aria-selected') === 'true') extras.push('selected: true');
                        const chkAttr = el.getAttribute('aria-checked');
                        if (inputType === 'checkbox' || inputType === 'radio') {
                          if ((el as HTMLInputElement).checked) extras.push('checked: true');
                        } else if (chkAttr && chkAttr !== 'false') {
                          extras.push(`checked: ${chkAttr}`);
                        }
                        if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
                          extras.push('disabled: true');
                        }
                        if (el === deepActiveEl) extras.push('focused: true');
                        const isSidebarEl =
                          !nInModal &&
                          nextInChrome &&
                          occ.cx <= 340 &&
                          (roleAttr === 'treeitem' ||
                            Boolean(el.closest && el.closest('aside, [role="tree"], [class*="sidebar" i], [id*="sidebar" i], .notion-sidebar')));
                        const activeDescId = el.getAttribute('aria-activedescendant');
                        if (activeDescId) {
                          const activeDescNode = document.getElementById(activeDescId);
                          if (activeDescNode && activeDescNode.textContent) {
                            const optTxt = fn.sanitize(activeDescNode.textContent, 50);
                            if (optTxt) extras.push(`active_option: "${optTxt}"`);
                          }
                        }

                        let hrefUrl: string | undefined;
                        if (effectiveRole === 'link') {
                          const rawHref = (el as HTMLAnchorElement).href || el.getAttribute('href') || '';
                          if (rawHref && rawHref.startsWith('http')) hrefUrl = rawHref;
                        }

                        if (isCanvas) {
                          hasCanvas = true;
                          const area = Math.round(r.width * r.height);
                          canvasCount++;
                          if (area >= 90000) hasWorkspaceCanvas = true;
                          if (area > maxCanvasArea) {
                            maxCanvasArea = area;
                            maxCanvasRect = {
                              x: Math.round(r.left + fOffX),
                              y: Math.round(r.top + fOffY),
                              width: Math.round(r.width),
                              height: Math.round(r.height),
                            };
                            canvasCursor = cs.cursor || '';
                          }
                        } else {
                          if (effectiveRole === 'gridcell' || effectiveRole === 'columnheader' || effectiveRole === 'rowheader') {
                            gridRoleCount++;
                          }
                          if (isContentEditable) {
                            contentEditableCount++;
                            const ceArea = Math.round(r.width * r.height);
                            if (ceArea > largestContentEditableArea) largestContentEditableArea = ceArea;
                            if (el.hasAttribute('data-block-id') || (el.parentElement && el.parentElement.hasAttribute('data-block-id'))) {
                              blockEditorHints++;
                            }
                          }
                          if (
                            (effectiveRole === 'textbox' ||
                              effectiveRole === 'combobox' ||
                              effectiveRole === 'spinbutton') &&
                            tag !== 'select'
                          ) {
                            const fieldMeta = `${safeName} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('id') || ''}`.toLowerCase();
                            const explicitCellField = /\b(?:name\s*box|formula\s*bar|formula\s*input|cell\s*ref|cell\s*name|go\s*to\s*cell|\bfx\b)\b/i.test(fieldMeta);
                            const isNonQuarterA1 =
                              /^[A-Z]{1,3}[1-9][0-9]{0,4}(?::[A-Z]{1,3}[1-9][0-9]{0,4})?$/.test(safeValue) &&
                              !/^(?:Q[1-4]|H[12]|S[1-4]|V[1-9]|M[1-9]|FY\d+)$/i.test(safeValue) &&
                              !/\b(?:filter|quarter|period|version|search|year|date)\b/i.test(fieldMeta) &&
                              r.width <= 180;
                            if (explicitCellField || isNonQuarterA1) {
                              formulaNameHints++;
                            }
                            if (el.getAttribute('aria-multiline') === 'true') {
                              const mlArea = Math.round(r.width * r.height);
                              if (mlArea > largestContentEditableArea) largestContentEditableArea = mlArea;
                            }
                          }
                          if (effectiveRole === 'button' || effectiveRole === 'menuitem' || effectiveRole === 'tab' || effectiveRole === 'combobox' || effectiveRole === 'treeitem') {
                            const btnLow = safeName.toLowerCase();
                            if (
                              /^(?:bold|italic|underline|strikethrough|font\s*size|font\s*family|heading|styles|align|bulleted\s*list|numbered\s*list|line\s*spacing|text\s*color|highlight\s*color)\b/i.test(btnLow) ||
                              /\b(?:bold|italic|underline|bulleted\s*list|numbered\s*list|insert\s*link|text\s*color|normal\s*text)\b/i.test(btnLow)
                            ) {
                              richToolbarHints++;
                            }
                            if (
                              /\b(?:rectangle|ellipse|circle|diamond|arrow|pencil|pen\s*tool|brush|eraser|sticky\s*note|connector|frame\s*tool|hand\s*tool|select\s*tool|freehand|draw|lasso|shape)\b/i.test(btnLow)
                            ) {
                              drawingToolHints++;
                            }
                            if (/^\d{2,3}%$/.test(safeValue || safeName) || /\b(?:zoom\s*in|zoom\s*out|zoom\s*level)\b/i.test(btnLow)) {
                              zoomPercentHints++;
                            }
                            if (/\b(?:filter|slicer|date\s*range|granularity|segment|metric|dimension)\b/i.test(btnLow)) {
                              filterControlHints++;
                            }
                            if (
                              effectiveRole === 'treeitem' ||
                              /\b(?:board|kanban|timeline|gallery|backlog|roadmap|sprint|properties|add\s*a?\s*property|new\s*page|add\s*page|create\s*issue|new\s*issue|quick\s*find|search\s*or\s*jump|assignee|priority|due\s*date|database)\b/i.test(btnLow)
                            ) {
                              saasViewHints++;
                            }
                          }
                        }

                        let iconProbe: { hash: string; mode: 'name' | 'trailing' | 'badge' | 'input' } | undefined;
                        if (safeName === 'icon button' || safeName === 'link') {
                          iconProbe = fn.collectIconProbe(el, 'name');
                        } else if (
                          effectiveRole === 'button' &&
                          safeName.length > 0 &&
                          safeName.length <= 45 &&
                          !hasPopupAttr &&
                          !expAttr
                        ) {
                          iconProbe = fn.collectIconProbe(el, 'trailing');
                        } else if (
                          (effectiveRole === 'link' || effectiveRole === 'button') &&
                          safeName.length > 0 &&
                          safeName.length <= 24
                        ) {
                          iconProbe = fn.collectIconProbe(el, 'badge');
                        } else if (
                          effectiveRole === 'textbox' ||
                          effectiveRole === 'searchbox' ||
                          effectiveRole === 'combobox'
                        ) {
                          iconProbe = fn.collectIconProbe(el, 'input');
                        }

                        const elEntry = {
                          kind: 'el' as const,
                          depth: cur.depth,
                          refKey,
                          role: effectiveRole,
                          name: safeName,
                          value: safeValue || undefined,
                          url: hrefUrl,
                          x: occ.cx,
                          y: occ.cy,
                          priority,
                          isCanvas,
                          area: Math.round(r.width * r.height),
                          inModal: nInModal,
                          inSidebar: isSidebarEl,
                          extras,
                          ...(iconProbe ? { iconProbe } : {}),
                          ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                        };

                        if (dupIdx !== -1) {
                          const replacePos = seenCenters[dupIdx].entryIdx;
                          entries[replacePos] = elEntry;
                          seenCenters[dupIdx] = { x: occ.cx, y: occ.cy, el, nameLower: nameLow, priority, entryIdx: replacePos };
                          if (isHoverRevealEl) hoverRevealEmitted++;
                        } else if (deferChromeEntry) {
                          if (overflowChromeEntries.length < 80) {
                            overflowChromeEntries.push(elEntry);
                          }
                        } else {
                          seenCenters.push({ x: occ.cx, y: occ.cy, el, nameLower: nameLow, priority, entryIdx: entries.length });
                          entries.push(elEntry);
                          emittedInteractive++;
                          if (isHoverRevealEl) hoverRevealEmitted++;
                          if (nextInChrome) chromeInteractive++;
                        }

                        if (!isContentEditable && !hasFormDesc && !isOverlayContainerRoot) nextHasInteractiveAncestor = true;
                        if (safeName) nextSuppressed = nameLow;
                        if (roleAttr === 'combobox' || roleAttr === 'listbox' || roleAttr === 'menu' || roleAttr === 'treeitem' || nInModal) {
                          nextDepth = Math.min(6, cur.depth + 1);
                        }
                      }
                      if (
                        !isContentEditable &&
                        (isInputTag ||
                          tag === 'TEXTAREA' ||
                          tag === 'SELECT' ||
                          isCanvas ||
                          (LEAF_INTERACTIVE_ROLES[effectiveRole] &&
                            !el.querySelector(INTERACTIVE_DESC_SEL) &&
                            !isPointerMultiItemContainer &&
                            !isOverlayContainerRoot))
                      ) {
                        skipDescendants = true;
                      }
                    }
                  }
                }
              }
            } else if (!selfVisHidden && !isHoverHiddenNode) {
              const isHeading = /^H[1-6]$/.test(tag) || roleAttr === 'heading';
              const isListboxContainer = roleAttr === 'listbox' && el.childElementCount > 0;
              const isModalContainer =
                (tag === 'DIALOG' && el.hasAttribute('open')) ||
                roleAttr === 'dialog' ||
                roleAttr === 'alertdialog' ||
                el.getAttribute('aria-modal') === 'true';
              const isLandmark =
                roleAttr === 'main' ||
                roleAttr === 'alert' ||
                roleAttr === 'status' ||
                roleAttr === 'form' ||
                tag === 'MAIN';

              if (isListboxContainer) {
                const lbr = rectCache || (rectCache = el.getBoundingClientRect());
                if (lbr.width >= 6 && lbr.height >= 6 && lbr.bottom > nT + 2 && lbr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
                  const lbName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
                  entries.push({
                    kind: 'line',
                    text: `listbox${lbName ? ` "${lbName}"` : ''}`,
                    depth: cur.depth,
                    ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                  });
                  nextDepth = Math.min(6, cur.depth + 1);
                }
              } else if (
                isModalContainer &&
                el !== activeModalEl &&
                cs.pointerEvents !== 'none' &&
                (el.childElementCount > 0 || (el.textContent || '').trim().length > 0)
              ) {
                const mr = rectCache || (rectCache = el.getBoundingClientRect());
                if (mr.bottom > nT + 2 && mr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
                  const mName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 80);
                  entries.push({
                    kind: 'line',
                    text: `${roleAttr || 'dialog'}${mName ? ` "${mName}"` : ''} [modal]`,
                    depth: cur.depth,
                  });
                  nextDepth = Math.min(6, cur.depth + 1);
                  nextGroupStack = [];
                }
              } else if (isHeading) {
                const hr = rectCache || (rectCache = el.getBoundingClientRect());
                if (hr.width >= 4 && hr.height >= 4 && hr.bottom > nT + 2 && hr.top < nB - 2 && hr.right > nL + 2 && hr.left < nR - 2) {
                  const hasInnerInteractive = el.childElementCount > 0 && Boolean(el.querySelector('a, button, input, select, textarea, [role="button"], [role="link"]'));
                  const hText = fn.sanitize(el.textContent || '', 100);
                  if (hText && !hasInnerInteractive && entries.length < MAX_FRAME_ENTRIES) {
                    const stackTopTitle = nextGroupStack.length > 0 ? nextGroupStack[nextGroupStack.length - 1].rawTitle : '';
                    if (!stackTopTitle || stackTopTitle.toLowerCase() !== hText.toLowerCase()) {
                      const lvl = el.getAttribute('aria-level') || (/^H([1-6])$/.test(tag) ? tag.slice(1) : '');
                      entries.push({
                        kind: 'line',
                        text: `heading${lvl ? ` [${lvl}]` : ''} "${hText}"`,
                        depth: cur.depth,
                        ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                      });
                    }
                    nextSuppressed = hText.toLowerCase();
                    skipDescendants = true;
                  }
                }
              } else if (isLandmark) {
                const lName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
                if (lName || roleAttr === 'alert' || roleAttr === 'status') {
                  const lr = rectCache || (rectCache = el.getBoundingClientRect());
                  if (lr.bottom > nT + 2 && lr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
                    const lRole = roleAttr || 'main';
                    entries.push({
                      kind: 'line',
                      text: `${lRole}${lName ? ` "${lName}"` : ''}`,
                      depth: cur.depth,
                      ...(nextGroupStack.length > 0 ? { groupStack: nextGroupStack } : {}),
                    });
                    nextDepth = Math.min(6, cur.depth + 1);
                    if (lName) nextSuppressed = lName.toLowerCase();
                  }
                }
              } else {
                const pushedGroup = fn.classifyContainerGroup(
                  el,
                  tag,
                  roleAttr,
                  nextGroupStack,
                  cur.depth,
                  nInModal,
                  nT,
                  nB
                );
                if (pushedGroup) {
                  nextGroupStack = [...nextGroupStack, pushedGroup];
                  if (pushedGroup.rawTitle) nextSuppressed = pushedGroup.rawTitle.toLowerCase();
                } else if (
                  !nextInChrome &&
                  textLineCount < 20 &&
                  entries.length < MAX_FRAME_ENTRIES - 60 &&
                  el.childElementCount === 0 &&
                  !isSvgRoot
                ) {
                  const rawTxt = fn.sanitize(el.textContent || '', 180);
                  const norm = rawTxt.toLowerCase();
                  if (
                    rawTxt.length > 0 &&
                    !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(rawTxt) &&
                    !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm)))
                  ) {
                    const tr = rectCache || (rectCache = el.getBoundingClientRect());
                    if (tr.width >= 4 && tr.height >= 4 && tr.bottom > nT + 2 && tr.top < nB - 2 && tr.right > nL + 2 && tr.left < nR - 2) {
                      textLineCount++;
                      entries.push({
                        kind: 'line',
                        text: `text "${rawTxt}"`,
                        depth: cur.depth,
                        isTextLine: true,
                        ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                      });
                    }
                  }
                }
              }
            }
          }

          if (isSvgRoot) {
            if (!selfVisHidden && !isHoverHiddenNode && !cur.skipUi && el.childElementCount >= 5) {
              const sr = rectCache || (rectCache = el.getBoundingClientRect());
              if (sr.width >= 180 && sr.height >= 120 && sr.bottom > nT + 4 && sr.top < nB - 4) {
                largeSvgChartCount++;
              }
            }
            continue;
          }
          const nextSkipUi = cur.skipUi || skipDescendants;
          if (nextSkipUi && (!wantText || !nextInTextRoot || remainingBelowChars >= 4000 || (isNativeControl && tag !== 'A'))) {
            continue;
          }

          // Open ShadowRoot + Light DOM children
          if (el.shadowRoot && el.shadowRoot.childNodes.length > 0) {
            const sKids = el.shadowRoot.childNodes;
            for (let k = sKids.length - 1; k >= 0; k--) {
              dfsStack.push({
                node: sKids[k],
                depth: nextDepth,
                cT: nT,
                cB: nB,
                cL: nL,
                cR: nR,
                pT: npT,
                pB: npB,
                pL: npL,
                pR: npR,
                inModal: nInModal,
                suppressed: nextSuppressed,
                inTextRoot: nextInTextRoot,
                skipUi: nextSkipUi,
                inChrome: nextInChrome,
                inHoverReveal: nextInHoverReveal,
                hasInteractiveAncestor: nextHasInteractiveAncestor,
                groupStack: nextGroupStack,
              });
            }
          }
          const kids = el.childNodes;
          for (let k = kids.length - 1; k >= 0; k--) {
            dfsStack.push({
              node: kids[k],
              depth: nextDepth,
              cT: nT,
              cB: nB,
              cL: nL,
              cR: nR,
              pT: npT,
              pB: npB,
              pL: npL,
              pR: npR,
              inModal: nInModal,
              suppressed: nextSuppressed,
              inTextRoot: nextInTextRoot,
              skipUi: nextSkipUi,
              inChrome: nextInChrome,
              inHoverReveal: nextInHoverReveal,
              hasInteractiveAncestor: nextHasInteractiveAncestor,
              groupStack: nextGroupStack,
            });
          }
        }

        // Reclaim deferred chrome/sidebar controls only if main viewport left unused interactive budget
        if (overflowChromeEntries.length > 0 && emittedInteractive < MAX_VIEWPORT_ELS - 15) {
          for (let oc = 0; oc < overflowChromeEntries.length && emittedInteractive < MAX_VIEWPORT_ELS && entries.length < MAX_FRAME_ENTRIES; oc++) {
            entries.push(overflowChromeEntries[oc]);
            emittedInteractive++;
          }
        }

        rawPanes.sort((a, b) => (isBlockingModal && b.inModal ? 1 : 0) - (isBlockingModal && a.inModal ? 1 : 0) || b.area - a.area);
        const cleanPanes = rawPanes.slice(0, 6).map((rp) => ({
          label: rp.label,
          x: rp.x,
          y: rp.y,
          width: rp.width,
          height: rp.height,
          scrollY: rp.scrollY,
          maxScrollY: rp.maxScrollY,
          percent: rp.percent,
          canScrollUp: rp.canScrollUp,
          canScrollDown: rp.canScrollDown,
          inModal: rp.inModal,
          inIframe: rp.inIframe,
        }));

        let chosenY = pageScrollY;
        let chosenHeight = pageScrollHeight;
        let chosenViewH = docVh;
        let chosenMax = pageMaxScrollY;
        let scrollableTarget: 'page' | 'inner_pane' | 'none' = pageMaxScrollY > 25 ? 'page' : 'none';
        if (modalPane && isBlockingModal) {
          chosenY = modalPane.scrollY;
          chosenHeight = modalPane.scrollHeight;
          chosenViewH = modalPane.clientHeight;
          chosenMax = modalPane.maxScrollY;
          scrollableTarget = chosenMax > 15 ? 'inner_pane' : 'none';
        } else if (
          largestInnerPane &&
          largestInnerPane.area >= docVw * docVh * 0.35 &&
          (pageMaxScrollY <= 25 || (pageMaxScrollY <= 100 && largestInnerPane.maxScrollY > Math.max(120, pageMaxScrollY * 1.5)))
        ) {
          chosenY = largestInnerPane.scrollY;
          chosenHeight = largestInnerPane.scrollHeight;
          chosenViewH = largestInnerPane.clientHeight;
          chosenMax = largestInnerPane.maxScrollY;
          scrollableTarget = chosenMax > 15 ? 'inner_pane' : 'none';
        }
        const percent = chosenMax > 0 ? Math.min(100, Math.round(((chosenY + chosenViewH) / chosenHeight) * 100)) : 100;
        const atBottom = chosenMax <= 20 || chosenY >= chosenMax - 20;
        const canScrollUp = chosenY > 8;
        const canScrollDown = chosenMax > 20 && chosenY < chosenMax - 10;

        let pageText = '';
        const pageTextMeta = {
          totalChars: 0,
          aboveChars: 0,
          inViewportChars: 0,
          belowViewportChars: 0,
          remainingBelowChars: 0,
          source: (isBlockingModal ? 'modal' : isMain ? 'page' : 'iframe') as 'modal' | 'page' | 'iframe',
        };

        if (wantText) {
          const cleanInView = inViewportText
            .replace(/\r/g, '')
            .replace(/[ \t]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim()
            .slice(0, MAX_WINDOW_CHARS);
          const remainingBudget = Math.max(0, MAX_WINDOW_CHARS - cleanInView.length);
          const cleanBelow =
            remainingBudget > 120
              ? belowViewportText
                  .replace(/\r/g, '')
                  .replace(/[ \t]+/g, ' ')
                  .replace(/\n{3,}/g, '\n\n')
                  .trim()
                  .slice(0, remainingBudget)
              : '';
          if (belowViewportText.length > cleanBelow.length) {
            remainingBelowChars += belowViewportText.length - cleanBelow.length;
          }
          pageText = cleanBelow
            ? cleanInView
              ? `${cleanInView}\n\n--- [BELOW VIEWPORT — scroll down to interact] ---\n${cleanBelow}`
              : `--- [BELOW VIEWPORT — scroll down to interact] ---\n${cleanBelow}`
            : cleanInView;
          pageTextMeta.totalChars = aboveChars + cleanInView.length + cleanBelow.length + remainingBelowChars;
          pageTextMeta.aboveChars = aboveChars;
          pageTextMeta.inViewportChars = cleanInView.length;
          pageTextMeta.belowViewportChars = cleanBelow.length;
          pageTextMeta.remainingBelowChars = remainingBelowChars;
        }

        let focusedElement: {
          tagName: string;
          type?: string;
          role?: string;
          ariaExpanded?: string;
          hasPopup?: string;
          placeholder?: string;
          name?: string;
          value?: string;
          isInput: boolean;
        } | null = null;
        if (deepActiveEl && deepActiveEl !== body && deepActiveEl !== document.documentElement) {
          const fTag = deepActiveEl.tagName.toLowerCase();
          const fRole = (deepActiveEl.getAttribute('role') || '').toLowerCase();
          const fExp = deepActiveEl.getAttribute('aria-expanded') || '';
          const fHasPopup = deepActiveEl.getAttribute('aria-haspopup') || (deepActiveEl.getAttribute('aria-autocomplete') ? 'listbox' : '');
          const fIsInput =
            fTag === 'input' ||
            fTag === 'textarea' ||
            (deepActiveEl as HTMLElement).isContentEditable ||
            fRole === 'textbox' ||
            fRole === 'searchbox' ||
            fRole === 'combobox';
          focusedElement = {
            tagName: fTag,
            type: (deepActiveEl as HTMLInputElement).type || '',
            ...(fRole ? { role: fRole } : {}),
            ...(fExp ? { ariaExpanded: fExp } : {}),
            ...(fHasPopup ? { hasPopup: fHasPopup } : {}),
            placeholder: (deepActiveEl as HTMLInputElement).placeholder || '',
            name: (deepActiveEl as HTMLInputElement).name || '',
            value: fIsInput ? ((deepActiveEl as HTMLInputElement).value || (deepActiveEl as HTMLElement).textContent || '').slice(0, 80) : '',
            isInput: fIsInput,
          };
        }

        const sigElCount = document.getElementsByTagName('*').length;
        const sigFocus = focusedElement ? `${focusedElement.tagName}:${focusedElement.value || ''}` : '';
        const quickDomSig = isMain ? `${w.__aiMajorDomEpoch || 0}:${sigElCount}:${pageScrollY}:${sigFocus}` : '';

        const suspectedClosedShadow =
          isMain &&
          document.readyState === 'complete' &&
          emittedInteractive === 0 &&
          pageText.length < 40 &&
          sigElCount > 20 &&
          !isBlockingModal &&
          extraPortalRoots.length === 0;

        const gridContainerCount = document.querySelectorAll('[role="grid"], [role="treegrid"]').length;
        gridRoleCount += gridContainerCount * 2;

        // Order same-row horizontal sibling controls strictly left-to-right (fixes Notion flexbox/cell DOM inversion)
        let iSort = 0;
        while (iSort < entries.length) {
          const first = entries[iSort];
          if (first.kind !== 'el' || first.area > 40000) {
            iSort++;
            continue;
          }
          let jSort = iSort + 1;
          let minY = first.y;
          let maxY = first.y;
          const firstStack = first.groupStack || [];
          const firstTopId = firstStack.length > 0 ? firstStack[firstStack.length - 1].id : 0;
          const firstStackLen = firstStack.length;
          while (jSort < entries.length) {
            const cand = entries[jSort];
            if (cand.kind !== 'el') break;
            const candStack = cand.groupStack || [];
            const candTopId = candStack.length > 0 ? candStack[candStack.length - 1].id : 0;
            if (
              cand.area > 40000 ||
              cand.depth !== first.depth ||
              Boolean(cand.inModal) !== Boolean(first.inModal) ||
              candStack.length !== firstStackLen ||
              candTopId !== firstTopId ||
              Math.max(maxY, cand.y) - Math.min(minY, cand.y) > 10
            ) {
              break;
            }
            if (cand.y < minY) minY = cand.y;
            if (cand.y > maxY) maxY = cand.y;
            jSort++;
          }
          if (jSort - iSort > 1) {
            const rowSlice = entries.slice(iSort, jSort).sort((a, b) => (a.kind === 'el' && b.kind === 'el' ? a.x - b.x : 0));
            for (let k = 0; k < rowSlice.length; k++) {
              entries[iSort + k] = rowSlice[k];
            }
          }
          iSort = jSort;
        }

        return {
          title: fn.sanitize(document.title || '', 70),
          entries,
          emittedInteractive,
          offscreenAboveCount,
          offscreenBelowCount,
          offscreenAboveSamples,
          offscreenBelowSamples,
          hasCanvas,
          hasWorkspaceCanvas,
          uiSignals: {
            canvasCount,
            maxCanvasArea,
            maxCanvasRect,
            canvasCursor,
            largeSvgChartCount,
            gridRoleCount,
            formulaNameHints,
            largestContentEditableArea,
            contentEditableCount,
            blockEditorHints,
            saasViewHints,
            portalOverlayHints,
            sidebarSplitDetected,
            richToolbarHints,
            drawingToolHints,
            zoomPercentHints,
            filterControlHints,
          },
          collectedHrefs,
          visibleIframeCount,
          focusedElement,
          quickDomSig,
          pageScrollY,
          pageText,
          pageTextMeta,
          scrollProgress: {
            scrollY: chosenY,
            maxScrollY: chosenMax,
            viewportHeight: chosenViewH,
            percent,
            atBottom,
            scrollableTarget,
            canScrollUp,
            canScrollDown,
          },
          scrollablePanes: cleanPanes,
          suspectedClosedShadow,
          uniqueIconSvgs,
        };
      },
      { offX, offY, vw: frameVw, vh: frameVh, isMain: isMainFrame, wantText: extractText }
    );
  };

  let mainRes: any = null;
  try {
    mainRes = await evalFastFrame(page.mainFrame(), 0, 0, vp.width, vp.height, true, true);
  } catch (err: any) {
    const errMsg = String(err?.message || err || '');
    if (/Execution context was destroyed|Cannot find context|frame was detached/i.test(errMsg) && !page.isClosed()) {
      await waitForDomReady(page, 300).catch(() => {});
      try {
        mainRes = await evalFastFrame(page.mainFrame(), 0, 0, vp.width, vp.height, true, true);
      } catch (retryErr: any) {
        console.warn('[Chromium FastAX] evalFastFrame retry failed:', retryErr?.message || retryErr);
      }
    } else {
      console.warn('[Chromium FastAX] evalFastFrame error:', errMsg);
    }
  }

  if (!mainRes) {
    return {
      title: '',
      accessibilityTree: '',
      elementCount: 0,
      offscreenElements: { aboveCount: 0, belowCount: 0, aboveSamples: [], belowSamples: [] },
      hasCanvas: false,
      hasWorkspaceCanvas: false,
      uiProfile: {
        mode: 'STANDARD_DOM',
        confidence: 'medium',
        signals: [],
        capabilities: ['DOM_AXT'],
        anchors: {},
      },
      focusedElement: null,
      quickDomSig: '',
      pageScrollYVal: 0,
      pageText: '',
      pageTextMeta: { totalChars: 0, aboveChars: 0, inViewportChars: 0, belowViewportChars: 0, remainingBelowChars: 0, source: 'page' },
      scrollProgress: { scrollY: 0, maxScrollY: 0, viewportHeight: vp.height, percent: 100, atBottom: true, scrollableTarget: 'none', canScrollUp: false, canScrollDown: false },
      scrollablePanes: [],
      suspectedClosedShadow: true,
    };
  }

  const lines: string[] = [];
  let totalChars = 0;
  let interactiveCounter = 0;
  const MAX_INTERACTIVE = 320;
  const MAX_LINES = 450;
  const MAX_CHARS = 28000;
  let hasCanvas = Boolean(mainRes.hasCanvas);
  let hasWorkspaceCanvas = Boolean(mainRes.hasWorkspaceCanvas);
  let offscreenAboveCount = Number(mainRes.offscreenAboveCount || 0);
  let offscreenBelowCount = Number(mainRes.offscreenBelowCount || 0);
  const offscreenAboveSamples: string[] = Array.isArray(mainRes.offscreenAboveSamples) ? [...mainRes.offscreenAboveSamples] : [];
  const offscreenBelowSamples: string[] = Array.isArray(mainRes.offscreenBelowSamples) ? [...mainRes.offscreenBelowSamples] : [];
  let firstModalElId: string | undefined;
  let firstSidebarElId: string | undefined;

  const scrollablePanes: ScrollablePaneInfo[] = Array.isArray(mainRes.scrollablePanes) ? [...mainRes.scrollablePanes] : [];
  let pageText: string = mainRes.pageText || '';
  let pageTextMeta: NonNullable<RealBrowserState['pageTextMeta']> = mainRes.pageTextMeta;
  let scrollProgress: NonNullable<RealBrowserState['scrollProgress']> = mainRes.scrollProgress;

  // Probe child frames before assembling AXT lines so all unique SVGs can be classified in a single batch
  let childResults: Array<{ frame: any; box: any; frameRes: any } | null> = [];
  if (Number(mainRes.visibleIframeCount || 0) > 0) {
    const childFrames = page
      .frames()
      .filter((f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url()))
      .slice(0, 6);
    if (childFrames.length > 0) {
      const needIframeText = pageTextMeta.inViewportChars < 120;
      childResults = await Promise.all(
        childFrames.map((frame) => {
          const inspectFrame = async () => {
            try {
              const fEl = await frame.frameElement();
              const box = await fEl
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
                    return {
                      x: Math.round(r.left),
                      y: Math.round(r.top),
                      width: Math.round(r.width),
                      height: Math.round(r.height),
                      visW: Math.round(visR - visL),
                      visH: Math.round(visB - visT),
                      title: elem.getAttribute('title') || elem.getAttribute('aria-label') || '',
                    };
                  },
                  { vw: vp.width, vh: vp.height }
                )
                .catch(() => null);
              if (!box) return null;

              const frameRes = await evalFastFrame(
                frame,
                box.x,
                box.y,
                box.visW,
                box.visH,
                false,
                needIframeText && box.width >= 180 && box.height >= 120
              ).catch(() => null);
              if (!frameRes) return null;
              return { frame, box, frameRes };
            } catch {
              return null;
            }
          };

          return Promise.race([
            inspectFrame(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 65)),
          ]);
        })
      );
    }
  }

  // Hybrid 3-stage SVG icon classification (cache -> Material/Lucide/Tabler bitmaps -> CLIP ONNX)
  const allIconSvgs: AxtIconInput[] = [];
  if (Array.isArray(mainRes.uniqueIconSvgs)) {
    for (const ic of mainRes.uniqueIconSvgs) allIconSvgs.push(ic);
  }
  for (const item of childResults) {
    if (item && Array.isArray(item.frameRes?.uniqueIconSvgs)) {
      for (const ic of item.frameRes.uniqueIconSvgs) allIconSvgs.push(ic);
    }
  }
  const iconMatches: Map<string, AxtIconClassification> =
    allIconSvgs.length > 0
      ? await classifyAxtIcons(allIconSvgs, {
          waitForClip: Boolean(options?.waitForIconClip),
          maxClipWaitMs: options?.waitForIconClip ? 15000 : 0,
        })
      : new Map();

  const appendFrameEntries = (frame: any, offX: number, offY: number, entries: any[], baseIndent = 0) => {
    // 1. Pre-scan interactive entries for liveness & single-child unlabeled wrapper collapsing
    const groupsWithInteractive = new Set<number>();
    const directElCount = new Map<number, number>();
    const childGroupMap = new Map<number, Set<number>>();
    for (const item of entries) {
      if (item.kind !== 'el' || !Array.isArray(item.groupStack) || item.groupStack.length === 0) continue;
      const gs = item.groupStack;
      const topId = gs[gs.length - 1].id;
      directElCount.set(topId, (directElCount.get(topId) || 0) + 1);
      for (let gi = 0; gi < gs.length; gi++) {
        groupsWithInteractive.add(gs[gi].id);
        if (gi > 0) {
          let kids = childGroupMap.get(gs[gi - 1].id);
          if (!kids) {
            kids = new Set<number>();
            childGroupMap.set(gs[gi - 1].id, kids);
          }
          kids.add(gs[gi].id);
        }
      }
    }

    const collapsedGroupIds = new Set<number>();
    for (const item of entries) {
      if (!Array.isArray(item.groupStack)) continue;
      for (const g of item.groupStack) {
        if (
          g.collapsible &&
          (directElCount.get(g.id) || 0) === 0 &&
          (childGroupMap.get(g.id)?.size || 0) <= 1
        ) {
          collapsedGroupIds.add(g.id);
        }
      }
    }

    const getEffectiveStack = (rawStack: any): any[] => {
      if (!Array.isArray(rawStack) || rawStack.length === 0) return [];
      const filtered = rawStack.filter((g: any) => groupsWithInteractive.has(g.id) && !collapsedGroupIds.has(g.id));
      if (filtered.length <= 5) return filtered;
      // Preserve outermost region + innermost 4 nested semantic groups when unusually deep
      return [filtered[0], ...filtered.slice(-4)];
    };

    let activeStack: any[] = [];

    const pushGroupLine = (line: string) => {
      if (lines.length >= MAX_LINES || totalChars + line.length + 1 > MAX_CHARS) return false;
      lines.push(line);
      totalChars += line.length + 1;
      return true;
    };

    const syncGroupStack = (nextStack: any[]) => {
      let lca = 0;
      while (lca < activeStack.length && lca < nextStack.length && activeStack[lca].id === nextStack[lca].id) {
        lca++;
      }
      for (let k = lca; k < nextStack.length; k++) {
        const g = nextStack[k];
        const gIndent = '  '.repeat(Math.min(baseIndent + Number(g.baseDepth || 0) + k, 6));
        pushGroupLine(`${gIndent}${g.label}`);
      }
      activeStack = nextStack;
    };

    for (const item of entries) {
      if (lines.length >= MAX_LINES || totalChars >= MAX_CHARS) break;
      const effStack = getEffectiveStack(item.groupStack);

      if (item.kind === 'line') {
        if (item.isTextLine && Array.isArray(item.groupStack) && item.groupStack.length > 0 && effStack.length === 0) {
          continue;
        }
        syncGroupStack(effStack);
        const lineDepth = Math.min(baseIndent + Number(item.depth || 0) + effStack.length, 6);
        const line = `${'  '.repeat(lineDepth)}${item.text}`;
        if (totalChars + line.length + 1 > MAX_CHARS) break;
        lines.push(line);
        totalChars += line.length + 1;
        continue;
      }
      if (interactiveCounter >= MAX_INTERACTIVE) continue;
      syncGroupStack(effStack);

      const id = `el-${++interactiveCounter}`;
      if (!firstModalElId && item.inModal) firstModalElId = id;
      if (!firstSidebarElId && item.inSidebar) firstSidebarElId = id;

      let resolvedRole: string = item.role;
      let resolvedName: string = item.name;
      const resolvedExtras: string[] = Array.isArray(item.extras) ? [...item.extras] : [];
      if (item.iconProbe?.hash) {
        const iconMatch = iconMatches.get(item.iconProbe.hash);
        if (iconMatch && iconMatch.label) {
          if (item.iconProbe.mode === 'name') {
            resolvedName = iconMatch.label;
          } else if (item.iconProbe.mode === 'trailing' && iconMatch.isDropdownTrigger) {
            if (!resolvedExtras.includes('dropdown')) {
              resolvedExtras.push('dropdown');
            }
          } else if (
            (item.iconProbe.mode === 'trailing' || item.iconProbe.mode === 'badge') &&
            !iconMatch.directional
          ) {
            const lblLow = iconMatch.label.toLowerCase();
            const nameLow = resolvedName.toLowerCase();
            const isShortOrNumeric = /^\d/.test(resolvedName) || resolvedName.length <= 16;
            if (isShortOrNumeric && !nameLow.includes(lblLow)) {
              resolvedExtras.push(`icon: ${iconMatch.label}`);
            }
          } else if (item.iconProbe.mode === 'input' && !iconMatch.directional) {
            const lblLow = iconMatch.label.toLowerCase();
            if (lblLow === 'search' && resolvedRole === 'textbox') {
              resolvedRole = 'searchbox';
            }
            if (!resolvedName.toLowerCase().includes(lblLow)) {
              resolvedExtras.push(`icon: ${iconMatch.label}`);
            }
          }
        }
      }

      const treePath = effStack.length > 0 ? effStack.map((g: any) => String(g.label)) : undefined;
      runtime.axTargetMap.set(id, {
        frame,
        refKey: item.refKey,
        role: resolvedRole,
        name: resolvedName,
        value: item.value,
        url: item.url,
        frameOffX: offX,
        frameOffY: offY,
        inOverlay: Boolean(item.inModal),
        fallbackPoint: { x: item.x, y: item.y },
        ...(treePath ? { treePath } : {}),
      });
      if (typeof item.url === 'string' && item.url.startsWith('http')) {
        runtime.linkMap.set(id, item.url);
        runtime.recordObservedUrl(item.url);
      }
      if (item.isCanvas && Number(item.area) >= 1600) hasCanvas = true;
      if (item.isCanvas && Number(item.area) >= 90000) hasWorkspaceCanvas = true;

      const indent = '  '.repeat(Math.min(baseIndent + Number(item.depth || 0) + effStack.length, 6));
      let line = `${indent}- [${id}] ${resolvedRole} "${resolvedName}"`;
      if (resolvedRole === 'link' && typeof item.url === 'string' && item.url.startsWith('http')) {
        try {
          const host = new URL(item.url).hostname.replace(/^www\./, '');
          if (host) line += ` (-> ${host})`;
        } catch {}
      }
      if (item.value && item.value !== resolvedName) {
        line += ` (value: "${item.value}")`;
      }
      if (resolvedExtras.length > 0) {
        line += ` [${resolvedExtras.join(', ')}]`;
      }
      line += ` @ (${item.x}, ${item.y})`;
      if (totalChars + line.length + 1 > MAX_CHARS) break;
      lines.push(line);
      totalChars += line.length + 1;
    }
  };

  appendFrameEntries(page.mainFrame(), 0, 0, mainRes.entries || [], 0);
  if (Array.isArray((mainRes as any).collectedHrefs)) {
    for (const h of (mainRes as any).collectedHrefs) runtime.recordObservedUrl(h);
  }

  for (const item of childResults) {
    if (!item) continue;
    const { frame, box, frameRes } = item;
    const hasInteractive = Array.isArray(frameRes.entries) && frameRes.entries.some((e: any) => e.kind === 'el');
    if (hasInteractive && interactiveCounter < MAX_INTERACTIVE && lines.length < MAX_LINES && totalChars < MAX_CHARS) {
      const fTitle = (box.title || frameRes.title || '').replace(/"/g, "'").trim().slice(0, 70);
      const header = `iframe${fTitle ? ` "${fTitle}"` : ''}`;
      if (totalChars + header.length + 1 <= MAX_CHARS) {
        lines.push(header);
        totalChars += header.length + 1;
        appendFrameEntries(frame, box.x, box.y, frameRes.entries, 1);
      }
    }
    if (frameRes.hasCanvas) hasCanvas = true;
    if (frameRes.hasWorkspaceCanvas) hasWorkspaceCanvas = true;
    if (Array.isArray((frameRes as any).collectedHrefs)) {
      for (const h of (frameRes as any).collectedHrefs) runtime.recordObservedUrl(h);
    }
    offscreenAboveCount += Number(frameRes.offscreenAboveCount || 0);
    offscreenBelowCount += Number(frameRes.offscreenBelowCount || 0);
    if (Array.isArray(frameRes.scrollablePanes)) {
      for (const fp of frameRes.scrollablePanes) {
        if (scrollablePanes.length < 8) scrollablePanes.push(fp);
      }
    }
    if (scrollablePanes.length < 8 && box.width >= 110 && box.height >= 75) {
      const alreadyHasIframePane = scrollablePanes.some((p) => p.inIframe && Math.abs(p.x - (box.x + box.width / 2)) < 40);
      if (!alreadyHasIframePane && frameRes.scrollProgress?.maxScrollY > 15) {
        const sp = frameRes.scrollProgress;
        scrollablePanes.push({
          label: (box.title || frameRes.title || 'Iframe pane').slice(0, 42),
          x: Math.round(box.x + box.width / 2),
          y: Math.round(box.y + box.height / 2),
          width: box.width,
          height: box.height,
          scrollY: sp.scrollY,
          maxScrollY: sp.maxScrollY,
          percent: sp.percent,
          canScrollUp: sp.canScrollUp,
          canScrollDown: sp.canScrollDown,
          inModal: false,
          inIframe: true,
        });
      }
    }
    if (frameRes.pageText && frameRes.pageText.length > pageText.length) {
      pageText = frameRes.pageText;
      pageTextMeta = frameRes.pageTextMeta;
    }
  }

  if (scrollProgress.scrollableTarget === 'none' && scrollablePanes.length > 0) {
    const firstScrollable = scrollablePanes.find((p) => p.maxScrollY > 15);
    if (firstScrollable) {
      scrollProgress = {
        scrollY: firstScrollable.scrollY,
        maxScrollY: firstScrollable.maxScrollY,
        viewportHeight: firstScrollable.height,
        percent: firstScrollable.percent,
        atBottom: !firstScrollable.canScrollDown,
        scrollableTarget: 'inner_pane',
        canScrollUp: firstScrollable.canScrollUp,
        canScrollDown: firstScrollable.canScrollDown,
      };
    }
  }

  const suspectedClosedShadow =
    Boolean(mainRes.suspectedClosedShadow) && interactiveCounter === 0 && pageText.length < 40;

  const uiProfile = classifyUiProfile({
    signals: { ...(mainRes.uiSignals || {}) },
    viewport: vp,
    hasCanvas,
    hasWorkspaceCanvas,
    axTargetMap: runtime.axTargetMap,
    firstModalElId,
    firstSidebarElId,
  });

  return {
    title: String(mainRes.title || ''),
    accessibilityTree: lines.join('\n'),
    elementCount: interactiveCounter,
    offscreenElements: {
      aboveCount: offscreenAboveCount,
      belowCount: offscreenBelowCount,
      aboveSamples: offscreenAboveSamples,
      belowSamples: offscreenBelowSamples,
    },
    hasCanvas,
    hasWorkspaceCanvas,
    uiProfile,
    focusedElement: mainRes.focusedElement || null,
    quickDomSig: mainRes.quickDomSig || '',
    pageScrollYVal: Number(mainRes.pageScrollY || 0),
    pageText,
    pageTextMeta,
    scrollProgress,
    scrollablePanes,
    suspectedClosedShadow,
  };
}
