import type { ChromiumRuntime, RealBrowserState } from '../types.ts';
import { isNoisyAdFrameUrl, normalizeTargetId } from '../runtimeUtils.ts';
import {
  captureClipPng,
  hasRecentDocNavigation,
  probeOverlayAnimationState,
  readQuickDomSig,
  resolveAxEntryBox,
  resolveCdpTarget,
  verifyTargetAtPoint,
  waitConditionSpecificOverlaySettle,
  waitFastSettle,
  waitForDomReady,
} from '../cdpHelpers.ts';
import { computePngPixelDiff } from '../../pngPixelTools.ts';
import { timeExecSettle } from '../execTiming.ts';

export type SemanticClickRegion = 'overlay' | 'modal' | 'sidebar' | 'main' | 'any';

export interface SemanticClickOptions {
  skipScreenshot?: boolean;
  text?: string;
  role?: string;
  region?: SemanticClickRegion;
  allowCoordFallback?: boolean;
  x?: number;
  y?: number;
}

async function dispatchSafeMouseClick(
  page: any,
  x: number,
  y: number,
  contextLabel: string,
  runtime?: ChromiumRuntime
): Promise<boolean> {
  try {
    runtime?.emitAgentPointer?.({ x, y, action: 'click', ts: Date.now() });
    // Non-zero delay forces Patchright to sequence move -> down -> up instead of Promise.all racing them with 0ms hold
    await page.mouse.click(x, y, { delay: 6 });
    return true;
  } catch (err: any) {
    console.warn(`[PointerActions] mouse.click failed (${contextLabel} @ ${x},${y}):`, err?.message || err);
    return false;
  }
}

export async function clickUnsafe(
  runtime: ChromiumRuntime,
  target: string,
  options?: SemanticClickOptions
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  await runtime.init();
  const page = await runtime.getActivePage();
  const stateOpts = { skipScreenshot: options?.skipScreenshot };

  try {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const selector = String(target || '').trim();
    if (!selector && options?.text) {
      return clickVisualUnsafe(runtime, options.text, undefined, undefined, options);
    }

    // Check if reference points strictly to a mapped link (#L1, L1, [#L1], [L1])
    if (/^(?:#?L\d+|\[#?L\d+\])$/i.test(selector)) {
      const cleanRef = selector.replace(/^[#\[]+/, '').replace(/[\]]+$/, '');
      const realUrl = runtime.linkMap.get(cleanRef) || runtime.linkMap.get(`#${cleanRef}`) || runtime.linkMap.get(`L${cleanRef}`);
      if (realUrl) {
        await runtime.fastGotoAndReady(page, realUrl, 12000, 650).catch(() => {});
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: true, message: `Navigated to ${realUrl}`, state };
      }
    }

    const initialPagesCount = runtime.context?.pages().length || 1;
    const preUrl = page.url();
    const axId = normalizeTargetId(selector);
    const axEntry = runtime.axTargetMap.get(axId);
    if (/^el-\d+$/i.test(axId) && !axEntry) {
      const fallbackLabel = String(options?.text || '').trim();
      const hasFallbackCoords = typeof options?.x === 'number' && typeof options?.y === 'number';
      if (fallbackLabel.length >= 2) {
        const healed = await clickVisualUnsafe(runtime, fallbackLabel, options?.x, options?.y, {
          skipScreenshot: options?.skipScreenshot,
          role: options?.role,
          region: options?.region,
          allowCoordFallback: hasFallbackCoords,
        });
        if (healed.success) {
          return { ...healed, message: `Self-healed missing ${selector}: ${healed.message}` };
        }
      } else if (hasFallbackCoords) {
        return clickAtUnsafe(runtime, options!.x!, options!.y!, options);
      }
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
    }
    let lazyPreDomSig: string | null = null;
    const ensurePreDomSig = async () => {
      if (lazyPreDomSig === null) {
        lazyPreDomSig = await readQuickDomSig(page, axEntry?.frame, true);
      }
      return lazyPreDomSig;
    };
    const isCanvasTarget = axEntry?.role === 'canvas';
    let clicked = false;
    let changed = false;

    const triggerDomClickOnFrame = async (frame: any, refKey: string) => {
      await frame
        .evaluate((rKey: string) => {
          const raw = (window as any).__aiRefs?.get(rKey) as Element | undefined;
          if (!raw || !raw.isConnected) return;
          const doc = raw.ownerDocument || document;
          const win = doc.defaultView || window;
          let targetEl: Element = raw;
          if (raw.tagName === 'INPUT') {
            const tp = String((raw as HTMLInputElement).type || '').toLowerCase();
            if (tp === 'checkbox' || tp === 'radio') {
              const r = raw.getBoundingClientRect ? raw.getBoundingClientRect() : { width: 0, height: 0 };
              const cs = win.getComputedStyle(raw);
              if (r.width < 2 || r.height < 2 || (cs && (cs.pointerEvents === 'none' || Number(cs.opacity) <= 0))) {
                const lbls = (raw as HTMLInputElement).labels;
                let lbl: HTMLElement | null = lbls && lbls.length > 0 ? (lbls[0] as HTMLElement) : null;
                if (!lbl && raw.id) {
                  try {
                    lbl = doc.querySelector(`label[for="${CSS.escape(raw.id)}"]`) as HTMLElement | null;
                  } catch {}
                }
                if (lbl && lbl.getBoundingClientRect) {
                  const lr = lbl.getBoundingClientRect();
                  if (lr.width >= 4 && lr.height >= 4) targetEl = lbl;
                }
              }
            }
          }
          const actEl =
            typeof (targetEl as any).click === 'function'
              ? (targetEl as HTMLElement)
              : ((targetEl.closest?.('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary') as HTMLElement | null) || targetEl);
          if (typeof (actEl as any).focus === 'function') {
            try { (actEl as any).focus(); } catch {}
          }
          const rect = actEl.getBoundingClientRect ? actEl.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
          const clientX = Math.round(rect.left + rect.width / 2);
          const clientY = Math.round(rect.top + rect.height / 2);
          const mOpts = { bubbles: true, cancelable: true, composed: true, view: win, clientX, clientY, button: 0, buttons: 1 };
          const uOpts = { bubbles: true, cancelable: true, composed: true, view: win, clientX, clientY, button: 0, buttons: 0 };
          try {
            if (typeof win.PointerEvent === 'function') {
              actEl.dispatchEvent(new win.PointerEvent('pointerdown', { ...mOpts, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
            }
            actEl.dispatchEvent(new win.MouseEvent('mousedown', mOpts));
            if (typeof win.PointerEvent === 'function') {
              actEl.dispatchEvent(new win.PointerEvent('pointerup', { ...uOpts, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
            }
            actEl.dispatchEvent(new win.MouseEvent('mouseup', uOpts));
          } catch {}
          if (typeof (actEl as any).click === 'function') {
            (actEl as any).click();
          } else {
            try {
              actEl.dispatchEvent(new win.MouseEvent('click', uOpts));
            } catch {}
          }
        }, refKey)
        .catch(() => {});
    };

    if (axEntry) {
      if (axEntry.frame && axEntry.refKey) {
        const refKey = axEntry.refKey;
        const isChildFrame = axEntry.frame !== page.mainFrame();
        let offX = axEntry.frameOffX ?? 0;
        let offY = axEntry.frameOffY ?? 0;
        if (isChildFrame) {
          try {
            const fEl = await axEntry.frame.frameElement();
            const fBox = await fEl.boundingBox();
            if (fBox) {
              offX = fBox.x;
              offY = fBox.y;
            }
          } catch {}
        }

        const hitCheck: {
          stale?: boolean;
          canMouseClick: boolean;
          cx?: number;
          cy?: number;
          isLinkOrCheck?: boolean;
          needsHoverWake?: boolean;
          directMouseHit?: boolean;
          hasPopupIntent?: boolean;
        } = await axEntry.frame
          .evaluate(
            ({ rKey, frameOffX, frameOffY, maxVw, maxVh }: { rKey: string; frameOffX: number; frameOffY: number; maxVw: number; maxVh: number }) => {
              const rawEl = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
              if (!rawEl || !rawEl.isConnected || typeof rawEl.getBoundingClientRect !== 'function') {
                return { stale: true, canMouseClick: false };
              }
              const doc = rawEl.ownerDocument || document;
              const win = doc.defaultView || window;
              const docVw = win.innerWidth || maxVw || 1280;
              const docVh = win.innerHeight || maxVh || 800;
              const tag = rawEl.tagName;
              const inpTp = tag === 'INPUT' ? String((rawEl as HTMLInputElement).type || '').toLowerCase() : '';
              const roleAttr = (rawEl.getAttribute('role') || '').toLowerCase();
              const isLinkOrCheck =
                (tag === 'A' && rawEl.hasAttribute('href')) ||
                (tag === 'INPUT' && (inpTp === 'checkbox' || inpTp === 'radio')) ||
                roleAttr === 'checkbox' ||
                roleAttr === 'radio' ||
                roleAttr === 'switch';
              const hasPopupIntent = Boolean(
                rawEl.getAttribute('aria-haspopup') ||
                  rawEl.getAttribute('aria-controls') ||
                  rawEl.getAttribute('aria-expanded') !== null ||
                  roleAttr === 'combobox' ||
                  roleAttr === 'menuitem' ||
                  tag === 'SELECT'
              );
              let clickTargetEl: HTMLElement = rawEl;
              let r = rawEl.getBoundingClientRect();
              let elCs = win.getComputedStyle(rawEl);
              if (tag === 'INPUT' && (inpTp === 'checkbox' || inpTp === 'radio')) {
                const inpHiddenOrZero =
                  r.width < 4 ||
                  r.height < 4 ||
                  Boolean(elCs && (Number(elCs.opacity) <= 0 || elCs.pointerEvents === 'none' || elCs.visibility === 'hidden'));
                if (inpHiddenOrZero) {
                  const lbls = (rawEl as HTMLInputElement).labels;
                  let lbl: HTMLElement | null = lbls && lbls.length > 0 ? (lbls[0] as HTMLElement) : null;
                  if (!lbl && rawEl.id) {
                    try {
                      lbl = doc.querySelector(`label[for="${CSS.escape(rawEl.id)}"]`) as HTMLElement | null;
                    } catch {}
                  }
                  if (lbl && lbl.getBoundingClientRect) {
                    const lr = lbl.getBoundingClientRect();
                    const lcs = win.getComputedStyle(lbl);
                    if (
                      lr.width >= 6 &&
                      lr.height >= 6 &&
                      lcs &&
                      lcs.display !== 'none' &&
                      lcs.visibility !== 'hidden' &&
                      Number(lcs.opacity) > 0 &&
                      lcs.pointerEvents !== 'none'
                    ) {
                      clickTargetEl = lbl;
                      r = lr;
                      elCs = lcs;
                    }
                  }
                }
              }

              let isHoverHidden = Boolean(
                elCs &&
                  (elCs.pointerEvents === 'none' ||
                    Number(elCs.opacity) <= 0 ||
                    elCs.visibility === 'hidden' ||
                    elCs.visibility === 'collapse')
              );
              if (!isHoverHidden) {
                let ap: HTMLElement | null = clickTargetEl.parentElement;
                for (let d = 0; d < 4 && ap && ap !== doc.body; d++) {
                  const acs = win.getComputedStyle(ap);
                  if (
                    acs &&
                    (acs.pointerEvents === 'none' ||
                      Number(acs.opacity) <= 0 ||
                      acs.visibility === 'hidden' ||
                      acs.visibility === 'collapse')
                  ) {
                    isHoverHidden = true;
                    break;
                  }
                  ap = ap.parentElement;
                }
              }

              let scrolledIntoView = false;
              if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                clickTargetEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                scrolledIntoView = true;
                r = clickTargetEl.getBoundingClientRect();
              }
              if (r.width <= 0 || r.height <= 0) {
                return { canMouseClick: false, isLinkOrCheck, needsHoverWake: isHoverHidden, hasPopupIntent };
              }
              const rootNode = clickTargetEl.getRootNode ? (clickTargetEl.getRootNode() as Document | ShadowRoot) : doc;
              const OVERLAY_SEL =
                '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], .notion-overlay-container, [data-radix-popper-content-wrapper], [data-floating-ui-portal], .MuiPopover-root, .ant-popover, .tippy-box';

              const fn: any = {};
              fn.probeRect = (rect: DOMRect) => {
                const visL = Math.max(0, rect.left);
                const visR = Math.min(docVw, rect.right);
                const visT = Math.max(0, rect.top);
                const visB = Math.min(docVh, rect.bottom);
                if (visR - visL < 2 || visB - visT < 2) return null;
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
                if (rect.width > 100 && typeof clickTargetEl.getClientRects === 'function') {
                  const crs = clickTargetEl.getClientRects();
                  if (crs.length > 1) {
                    const fr = crs[0];
                    if (fr.width >= 6 && fr.height >= 6 && fr.bottom > 2 && fr.top < docVh - 2) {
                      probePts.push([
                        Math.max(1, Math.min(docVw - 1, Math.round(fr.left + fr.width / 2))),
                        Math.max(1, Math.min(docVh - 1, Math.round(fr.top + fr.height / 2))),
                      ]);
                    }
                  }
                }
                const elArea = Math.max(1, rect.width * rect.height);
                let lastHit: Element | null = null;
                for (let s = 0; s < probePts.length; s++) {
                  const sx = probePts[s][0];
                  const sy = probePts[s][1];
                  let hit: Element | null = null;
                  try {
                    hit =
                      (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
                        ? (rootNode as ShadowRoot).elementFromPoint(sx, sy)
                        : null) || doc.elementFromPoint(sx, sy);
                  } catch {}
                  if (!hit) continue;
                  lastHit = hit;
                  let ok = false;
                  let directMouseHit = false;
                  const hitLabel = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest ? (hit.closest('label') as HTMLLabelElement | null) : null);
                  const hitOverlay: Element | null = typeof hit.closest === 'function' ? hit.closest(OVERLAY_SEL) : null;
                  if (hit === clickTargetEl || clickTargetEl.contains(hit) || hit === rawEl || rawEl.contains(hit)) {
                    ok = true;
                    directMouseHit = true;
                  } else if (hitLabel && (hitLabel.control === rawEl || (rawEl.id && hitLabel.getAttribute('for') === rawEl.id))) {
                    ok = true;
                    directMouseHit = true;
                  } else if (isHoverHidden) {
                    if (hit.contains(clickTargetEl) || hit.contains(rawEl)) {
                      ok = true;
                    } else if (clickTargetEl.parentElement && clickTargetEl.parentElement.contains(hit)) {
                      ok = true;
                    } else if (!hitOverlay || hitOverlay.contains(clickTargetEl)) {
                      let anc: HTMLElement | null = clickTargetEl.parentElement;
                      for (let up = 0; up < 4 && anc && anc !== doc.body && anc !== doc.documentElement; up++) {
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
                    const vx = Math.max(1, Math.min(maxVw - 1, Math.round(sx + frameOffX)));
                    const vy = Math.max(1, Math.min(maxVh - 1, Math.round(sy + frameOffY)));
                    return { hit: true as const, vx, vy, directMouseHit, lastHit };
                  }
                }
                return { hit: false as const, lastHit };
              };

              let res = fn.probeRect(r);
              if (res && !res.hit && !scrolledIntoView && !isHoverHidden) {
                const lh = res.lastHit as HTMLElement | null;
                let blockedByChrome = Boolean(lh && lh.closest && lh.closest('header, nav'));
                if (!blockedByChrome && lh) {
                  let p: HTMLElement | null = lh;
                  for (let k = 0; k < 4 && p && p !== doc.body; k++) {
                    const pcs = win.getComputedStyle(p);
                    if (pcs && (pcs.position === 'fixed' || pcs.position === 'sticky')) {
                      blockedByChrome = true;
                      break;
                    }
                    p = p.parentElement;
                  }
                }
                const nearEdge = r.top < 150 || r.bottom > docVh - 100 || r.left < 60 || r.right > docVw - 60;
                if (nearEdge || blockedByChrome) {
                  clickTargetEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                  r = clickTargetEl.getBoundingClientRect();
                  res = fn.probeRect(r);
                }
              }

              if (res && res.hit) {
                return {
                  canMouseClick: true,
                  cx: res.vx,
                  cy: res.vy,
                  isLinkOrCheck,
                  needsHoverWake: isHoverHidden,
                  directMouseHit: res.directMouseHit,
                  hasPopupIntent,
                };
              }
              return { canMouseClick: false, isLinkOrCheck, needsHoverWake: isHoverHidden, hasPopupIntent };
            },
            { rKey: refKey, frameOffX: offX, frameOffY: offY, maxVw: vp.width, maxVh: vp.height }
          )
          .catch(() => ({ stale: true, canMouseClick: false }));

        if (hitCheck.stale) {
          const fallbackLabel = String(options?.text || axEntry.name || '').trim();
          if (!isCanvasTarget && fallbackLabel.length >= 2) {
            const healed = await clickVisualUnsafe(
              runtime,
              fallbackLabel,
              axEntry.fallbackPoint?.x,
              axEntry.fallbackPoint?.y,
              {
                skipScreenshot: options?.skipScreenshot,
                role: options?.role || axEntry.role,
                region: options?.region || (axEntry.inOverlay ? 'overlay' : undefined),
                allowCoordFallback: false,
              }
            );
            if (healed.success) {
              return {
                ...healed,
                message: `Self-healed stale ${selector}: ${healed.message}`,
              };
            }
          }
        }

        if (hitCheck.stale && axEntry.fallbackPoint) {
          if (!isCanvasTarget) {
            const check = await verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
            if (!check.ok) {
              const state = await runtime.getStateUnsafe(stateOpts);
              return {
                success: false,
                message: `Refused click on stale ${selector}: ${check.reason}`,
                state,
              };
            }
          }
          const fbDomSig = await ensurePreDomSig();
          const fbOk = await dispatchSafeMouseClick(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, `stale:${selector}`, runtime);
          clicked = fbOk;
          changed = fbOk
            ? await waitFastSettle(runtime, page, preUrl, initialPagesCount, fbDomSig, 240, undefined, true)
            : false;
          if (fbOk) {
            await waitConditionSpecificOverlaySettle(runtime, page, preUrl, axEntry.frame, 400);
          }
        } else if (!hitCheck.stale) {
          if (hitCheck.canMouseClick && isChildFrame && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
            const topIframeClear = await page
              .evaluate(({ px, py }) => {
                let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
                let d = 0;
                while (topHit && topHit.shadowRoot && d < 6) {
                  d++;
                  const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                  if (!next || next === topHit) break;
                  topHit = next;
                }
                return Boolean(topHit && topHit.tagName === 'IFRAME');
              }, { px: hitCheck.cx, py: hitCheck.cy })
              .catch(() => false);
            if (!topIframeClear) hitCheck.canMouseClick = false;
          }

          let usedMouse = false;
          let clickSettleSig = '';
          if (hitCheck.canMouseClick && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
            let canProceedPointer = true;
            if (hitCheck.needsHoverWake) {
              await page.mouse.move(hitCheck.cx, hitCheck.cy, { steps: 2 }).catch(() => {});
              await timeExecSettle(() => new Promise((r) => setTimeout(r, 40)));
              canProceedPointer = await axEntry.frame
                .evaluate((rKey: string) => {
                  const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                  if (!t || !t.isConnected) return false;
                  const cs = (t.ownerDocument?.defaultView || window).getComputedStyle(t);
                  return Boolean(cs && cs.pointerEvents !== 'none' && cs.visibility !== 'hidden');
                }, refKey)
                .catch(() => false);
            }
            if (canProceedPointer) {
              // Capture baseline DOM epoch before clicking (after any hover wake) so hover highlights do not prematurely end waitFastSettle
              if (page.url() === preUrl && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1200)) {
                const postMoveSig = await readQuickDomSig(page, axEntry.frame, true);
                if (postMoveSig && postMoveSig !== '__NAV__') clickSettleSig = postMoveSig;
              }
              const mouseOk = await dispatchSafeMouseClick(page, hitCheck.cx, hitCheck.cy, selector, runtime);
              if (mouseOk) {
                usedMouse = true;
                clicked = true;
              } else {
                await triggerDomClickOnFrame(axEntry.frame, refKey);
                clicked = true;
              }
            } else {
              clickSettleSig = await ensurePreDomSig();
              await triggerDomClickOnFrame(axEntry.frame, refKey);
              clicked = true;
            }
          } else {
            clickSettleSig = await ensurePreDomSig();
            await triggerDomClickOnFrame(axEntry.frame, refKey);
            clicked = true;
          }

          if (clicked) {
            changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, clickSettleSig, 260, axEntry.frame, true);
            if (changed || hitCheck.hasPopupIntent) {
              const overlaySettle = await waitConditionSpecificOverlaySettle(runtime, page, preUrl, axEntry.frame, 400);
              if (overlaySettle.settledOverlay) changed = true;
            }
            if (!changed && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)) {
              const isTargetFocused = await axEntry.frame
                .evaluate(
                  ({ rKey, allowAnyRoleFocus }: { rKey: string; allowAnyRoleFocus: boolean }) => {
                    const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                    if (!t) return false;
                    const doc = t.ownerDocument || document;
                    let ae: Element | null = doc.activeElement;
                    let d = 0;
                    while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                      d++;
                      ae = (ae as HTMLElement).shadowRoot!.activeElement;
                    }
                    if (!ae || ae === doc.body) return false;
                    const matched =
                      ae === t ||
                      t.contains(ae) ||
                      (t.tagName === 'LABEL' && ((t as HTMLLabelElement).control === ae || (ae.id && t.getAttribute('for') === ae.id)));
                    if (!matched) return false;
                    if (allowAnyRoleFocus) return true;
                    const aeEl = ae as HTMLElement;
                    const role = (aeEl.getAttribute?.('role') || '').toLowerCase();
                    return (
                      aeEl.tagName === 'INPUT' ||
                      aeEl.tagName === 'TEXTAREA' ||
                      aeEl.tagName === 'SELECT' ||
                      aeEl.isContentEditable ||
                      role === 'textbox' ||
                      role === 'searchbox' ||
                      role === 'combobox'
                    );
                  },
                  { rKey: refKey, allowAnyRoleFocus: Boolean(hitCheck.directMouseHit) }
                )
                .catch(() => false);
              if (isTargetFocused) changed = true;
            }
            let alreadyExpandedPopup = false;
            if (!changed && hitCheck.hasPopupIntent) {
              const expNow = await axEntry.frame
                .evaluate((rKey: string) => {
                  const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                  return Boolean(t && t.getAttribute('aria-expanded') === 'true');
                }, refKey)
                .catch(() => false);
              if (expNow) {
                alreadyExpandedPopup = true;
                changed = true;
              }
            }
            if (
              !changed &&
              !alreadyExpandedPopup &&
              !isCanvasTarget &&
              usedMouse &&
              (!hitCheck.directMouseHit || (!hitCheck.isLinkOrCheck && !hitCheck.hasPopupIntent)) &&
              !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)
            ) {
              await triggerDomClickOnFrame(axEntry.frame, refKey);
              changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, clickSettleSig, 150, axEntry.frame, true);
              if (changed || hitCheck.hasPopupIntent) {
                const overlaySettle = await waitConditionSpecificOverlaySettle(runtime, page, preUrl, axEntry.frame, 380);
                if (overlaySettle.settledOverlay) changed = true;
              }
            }
          }
        }
      } else if (axEntry.backendDOMNodeId) {
        const { cdp, box, objectId } = await resolveCdpTarget(runtime, page, axEntry.backendDOMNodeId);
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

        const cdpPreDomSig = await ensurePreDomSig();
        // Tight multi-point hit-test & viewport check before firing pointer events
        let hitCheck: { canMouseClick: boolean; cx?: number; cy?: number; inIframe?: boolean; isLinkOrCheck?: boolean } = {
          canMouseClick: false,
        };
        if (objectId) {
          try {
            const evalHit = await cdp.send('Runtime.callFunctionOn', {
              objectId,
              arguments: [{ value: offX }, { value: offY }, { value: vp.width }, { value: vp.height }],
              functionDeclaration: `function(frameOffX, frameOffY, maxVw, maxVh) {
                const rawEl = this.nodeType === 3 ? this.parentElement : this;
                if (!rawEl || typeof rawEl.getBoundingClientRect !== 'function') return { canMouseClick: false };
                const doc = rawEl.ownerDocument || document;
                const win = doc.defaultView || window;
                const docVw = win.innerWidth || maxVw || 1280;
                const docVh = win.innerHeight || maxVh || 800;
                const inIframe = doc !== document;
                const tag = rawEl.tagName;
                const inpTp = tag === 'INPUT' ? String(rawEl.type || '').toLowerCase() : '';
                const roleAttr = (rawEl.getAttribute && rawEl.getAttribute('role') || '').toLowerCase();
                const isLinkOrCheck =
                  (tag === 'A' && rawEl.hasAttribute('href')) ||
                  (tag === 'INPUT' && (inpTp === 'checkbox' || inpTp === 'radio')) ||
                  roleAttr === 'checkbox' ||
                  roleAttr === 'radio' ||
                  roleAttr === 'switch';
                let clickTargetEl = rawEl;
                let r = rawEl.getBoundingClientRect();
                if (tag === 'INPUT' && (inpTp === 'checkbox' || inpTp === 'radio')) {
                  const initialCs = win.getComputedStyle(rawEl);
                  if (r.width < 4 || r.height < 4 || (initialCs && (Number(initialCs.opacity) <= 0 || initialCs.pointerEvents === 'none' || initialCs.visibility === 'hidden'))) {
                    const lbls = rawEl.labels;
                    let lbl = lbls && lbls.length > 0 ? lbls[0] : null;
                    if (!lbl && rawEl.id) {
                      try { lbl = doc.querySelector('label[for="' + CSS.escape(rawEl.id) + '"]'); } catch {}
                    }
                    if (lbl && lbl.getBoundingClientRect) {
                      const lr = lbl.getBoundingClientRect();
                      const lcs = win.getComputedStyle(lbl);
                      if (lr.width >= 6 && lr.height >= 6 && lcs && lcs.display !== 'none' && lcs.visibility !== 'hidden' && Number(lcs.opacity) > 0 && lcs.pointerEvents !== 'none') {
                        clickTargetEl = lbl;
                        r = lr;
                      }
                    }
                  }
                }
                let scrolledIntoView = false;
                if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                  clickTargetEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                  scrolledIntoView = true;
                  r = clickTargetEl.getBoundingClientRect();
                }
                if (r.width <= 0 || r.height <= 0) return { canMouseClick: false, inIframe, isLinkOrCheck };
                const rootNode = clickTargetEl.getRootNode ? clickTargetEl.getRootNode() : doc;
                const probeRect = function(rect) {
                  const visL = Math.max(0, rect.left);
                  const visR = Math.min(docVw, rect.right);
                  const visT = Math.max(0, rect.top);
                  const visB = Math.min(docVh, rect.bottom);
                  if (visR - visL < 2 || visB - visT < 2) return null;
                  const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                  const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                  const visW = visR - visL;
                  const sampleXs = [
                    lcX,
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
                  ];
                  const elArea = Math.max(1, rect.width * rect.height);
                  let lastHit = null;
                  for (let s = 0; s < sampleXs.length; s++) {
                    const sx = sampleXs[s];
                    const sy = lcY;
                    let hit = null;
                    try {
                      hit =
                        (rootNode && typeof rootNode.elementFromPoint === 'function' ? rootNode.elementFromPoint(sx, sy) : null) ||
                        doc.elementFromPoint(sx, sy);
                    } catch {}
                    if (!hit) continue;
                    lastHit = hit;
                    let ok = false;
                    const hitLabel = hit.tagName === 'LABEL' ? hit : (hit.closest ? hit.closest('label') : null);
                    if (hit === clickTargetEl || clickTargetEl.contains(hit) || hit === rawEl || rawEl.contains(hit)) {
                      ok = true;
                    } else if (hitLabel && (hitLabel.control === rawEl || (rawEl.id && hitLabel.getAttribute('for') === rawEl.id))) {
                      ok = true;
                    }
                    if (ok) {
                      const vx = Math.max(1, Math.min(maxVw - 1, Math.round(sx + frameOffX)));
                      const vy = Math.max(1, Math.min(maxVh - 1, Math.round(sy + frameOffY)));
                      return { hit: true, vx, vy, lastHit };
                    }
                  }
                  return { hit: false, lastHit };
                };
                let res = probeRect(r);
                if (res && !res.hit && !scrolledIntoView) {
                  const lh = res.lastHit;
                  let blockedByChrome = Boolean(lh && lh.closest && lh.closest('header, nav'));
                  if (!blockedByChrome && lh) {
                    let p = lh;
                    for (let k = 0; k < 4 && p && p !== doc.body; k++) {
                      const pcs = win.getComputedStyle(p);
                      if (pcs && (pcs.position === 'fixed' || pcs.position === 'sticky')) {
                        blockedByChrome = true;
                        break;
                      }
                      p = p.parentElement;
                    }
                  }
                  if (blockedByChrome || r.top < 150 || r.bottom > docVh - 100) {
                    clickTargetEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                    r = clickTargetEl.getBoundingClientRect();
                    res = probeRect(r);
                  }
                }
                if (res && res.hit) {
                  return { canMouseClick: true, cx: res.vx, cy: res.vy, inIframe, isLinkOrCheck };
                }
                return { canMouseClick: false, inIframe, isLinkOrCheck };
              }`,
              returnByValue: true,
            });
            hitCheck = evalHit?.result?.value || { canMouseClick: false };
          } catch {}
        }

        // For iframe elements, verify the top-level document (including Shadow DOM hosts) isn't covering the iframe spot
        if (hitCheck.canMouseClick && hitCheck.inIframe && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
          const topIframeClear = await page
            .evaluate(({ px, py }) => {
              let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
              let d = 0;
              while (topHit && topHit.shadowRoot && d < 6) {
                d++;
                const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                if (!next || next === topHit) break;
                topHit = next;
              }
              return Boolean(topHit && topHit.tagName === 'IFRAME');
            }, { px: hitCheck.cx, py: hitCheck.cy })
            .catch(() => false);
          if (!topIframeClear) {
            hitCheck.canMouseClick = false;
          }
        }

        const cdpDomActivateFn = `function() {
          let raw = this.nodeType === 3 ? this.parentElement : this;
          if (!raw) return;
          const doc = raw.ownerDocument || document;
          const win = doc.defaultView || window;
          if (raw.tagName === 'INPUT') {
            const tp = String(raw.type || '').toLowerCase();
            if (tp === 'checkbox' || tp === 'radio') {
              const r0 = raw.getBoundingClientRect ? raw.getBoundingClientRect() : { width: 0, height: 0 };
              const cs0 = win.getComputedStyle(raw);
              if (r0.width < 2 || r0.height < 2 || (cs0 && (cs0.pointerEvents === 'none' || Number(cs0.opacity) <= 0))) {
                const lbls = raw.labels;
                let lbl = lbls && lbls.length > 0 ? lbls[0] : null;
                if (!lbl && raw.id) { try { lbl = doc.querySelector('label[for="' + CSS.escape(raw.id) + '"]'); } catch (e) {} }
                if (lbl && lbl.getBoundingClientRect) {
                  const lr = lbl.getBoundingClientRect();
                  if (lr.width >= 4 && lr.height >= 4) raw = lbl;
                }
              }
            }
          }
          const t = typeof raw.click === 'function' ? raw : ((raw.closest && raw.closest('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary')) || raw);
          if (typeof t.focus === 'function') { try { t.focus(); } catch (e) {} }
          const r = t.getBoundingClientRect ? t.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
          const cx = Math.round(r.left + r.width / 2);
          const cy = Math.round(r.top + r.height / 2);
          try {
            if (typeof win.PointerEvent === 'function') t.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
            t.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy }));
            if (typeof win.PointerEvent === 'function') t.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
            t.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy }));
          } catch (e) {}
          if (typeof t.click === 'function') t.click();
          else { try { t.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy })); } catch (e) {} }
        }`;

        let usedMouse = false;
        if (hitCheck.canMouseClick && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
          const mouseOk = await dispatchSafeMouseClick(page, hitCheck.cx, hitCheck.cy, `cdp:${selector}`, runtime);
          if (mouseOk) {
            usedMouse = true;
            clicked = true;
          } else if (objectId) {
            await cdp
              .send('Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: cdpDomActivateFn,
              })
              .catch(() => {});
            clicked = true;
          }
        } else if (objectId) {
          // Element is covered by an overlay/sticky header or occluded -> trigger real DOM focus+click directly on exact target node
          await cdp
            .send('Runtime.callFunctionOn', {
              objectId,
              functionDeclaration: cdpDomActivateFn,
            })
            .catch(() => {});
          clicked = true;
        } else if (box && offX === 0 && offY === 0) {
          const clickX = Math.max(1, Math.min(vp.width - 1, Math.round(box.x + box.width / 2)));
          const clickY = Math.max(1, Math.min(vp.height - 1, Math.round(box.y + box.height / 2)));
          const mouseOk = await dispatchSafeMouseClick(page, clickX, clickY, `cdp-box:${selector}`, runtime);
          usedMouse = mouseOk;
          clicked = mouseOk;
        }

        if (clicked) {
          changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, cdpPreDomSig, 220);
          await waitConditionSpecificOverlaySettle(runtime, page, preUrl, axEntry.frame, 380);

          // Check if focus landed cleanly on the target (or inside its control/shadow/iframe)
          if (!changed && objectId) {
            const isTargetFocused = await cdp
              .send('Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: `function() {
                  const t = this.nodeType === 3 ? this.parentElement : this;
                  if (!t) return false;
                  const doc = t.ownerDocument || document;
                  let ae = doc.activeElement;
                  let d = 0;
                  while (ae && ae.shadowRoot && ae.shadowRoot.activeElement && d < 6) {
                    d++;
                    ae = ae.shadowRoot.activeElement;
                  }
                  if (!ae || ae === doc.body) return false;
                  if (ae === t || t.contains(ae)) return true;
                  if (t.tagName === 'LABEL' && (t.control === ae || (ae.id && t.getAttribute('for') === ae.id))) return true;
                  return false;
                }`,
                returnByValue: true,
              })
              .then((r: any) => Boolean(r?.result?.value))
              .catch(() => false);
            if (isTargetFocused) {
              changed = true;
            }
          }

          // Instant auto-recovery if pointer click produced zero DOM/URL/tab/focus effect on non-canvas node
          if (!changed && !isCanvasTarget && !hitCheck.isLinkOrCheck && usedMouse && objectId) {
            await cdp
              .send('Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: cdpDomActivateFn,
              })
              .catch(() => {});
            changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, cdpPreDomSig, 180);
          }
        }
      } else if (axEntry.fallbackPoint) {
        // Verify element at fallbackPoint has not shifted or been replaced by a completely different control
        if (!isCanvasTarget) {
          const check = await verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
          if (!check.ok) {
            const state = await runtime.getStateUnsafe(stateOpts);
            return {
              success: false,
              message: `Refused click on stale ${selector}: ${check.reason}`,
              state,
            };
          }
        }
        const fbPreSig = await ensurePreDomSig();
        const fbOk = await dispatchSafeMouseClick(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, `fallback:${selector}`, runtime);
        clicked = fbOk;
        changed = fbOk ? await waitFastSettle(runtime, page, preUrl, initialPagesCount, fbPreSig, 220) : false;
      }
    } else {
      const cssPreDomSig = await ensurePreDomSig();
      const isSelectorSyntax = /^[.#\[]|^(?:xpath|css|text|role)=|>>/.test(selector);
      let el = await page.$(selector).catch(() => null);
      let frameOff = { x: 0, y: 0 };
      if (!el && !isSelectorSyntax) {
        const qLit = JSON.stringify(selector);
        const textCss = `button:has-text(${qLit}), a:has-text(${qLit}), [role="button"]:has-text(${qLit}), [role="menuitem"]:has-text(${qLit}), [role="option"]:has-text(${qLit}), [role="tab"]:has-text(${qLit}), input[type="submit"][value*=${qLit}], input[type="button"][value*=${qLit}], summary:has-text(${qLit})`;
        el = await page.$(textCss).catch(() => null);
      }
      if (!el) {
        for (const frame of page.frames()) {
          if (frame === page.mainFrame() || frame.isDetached() || isNoisyAdFrameUrl(frame.url())) continue;
          el = await frame.$(selector).catch(() => null);
          if (!el && !isSelectorSyntax) {
            const qLit = JSON.stringify(selector);
            const textCss = `button:has-text(${qLit}), a:has-text(${qLit}), [role="button"]:has-text(${qLit}), [role="menuitem"]:has-text(${qLit}), [role="option"]:has-text(${qLit}), [role="tab"]:has-text(${qLit}), summary:has-text(${qLit})`;
            el = await frame.$(textCss).catch(() => null);
          }
          if (el) {
            try {
              const fEl = await frame.frameElement();
              const fb = await fEl.boundingBox();
              if (fb) frameOff = { x: fb.x, y: fb.y };
            } catch {}
            break;
          }
        }
      }

      if (el) {
        const elMeta = await el
          .evaluate((e: any) => {
            const tag = e.tagName ? e.tagName.toLowerCase() : '';
            const inpTp = tag === 'input' ? String(e.type || '').toLowerCase() : '';
            const roleAttr = (e.getAttribute?.('role') || '').toLowerCase();
            const isLinkOrCheck =
              (tag === 'a' && e.hasAttribute?.('href')) ||
              (tag === 'input' && (inpTp === 'checkbox' || inpTp === 'radio')) ||
              roleAttr === 'checkbox' ||
              roleAttr === 'radio' ||
              roleAttr === 'switch';
            return { isLinkOrCheck };
          })
          .catch(() => ({ isLinkOrCheck: false }));
        const box = await el.boundingBox();
        const inView = Boolean(box && box.y >= 4 && box.y + box.height <= vp.height - 4 && box.x >= 4 && box.x + box.width <= vp.width - 4);
        if (!inView) {
          await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        }
        const updatedBox = await el.boundingBox();
        if (updatedBox) {
          const clickX = Math.max(1, Math.min(vp.width - 1, Math.round(updatedBox.x + updatedBox.width / 2 + frameOff.x)));
          const clickY = Math.max(1, Math.min(vp.height - 1, Math.round(updatedBox.y + updatedBox.height / 2 + frameOff.y)));
          const mouseOk = await dispatchSafeMouseClick(page, clickX, clickY, `css:${selector}`, runtime);
          if (!mouseOk) {
            await el.evaluate((e: any) => {
              const doc = e.ownerDocument || document;
              const win = doc.defaultView || window;
              const t = typeof e.click === 'function' ? e : ((e.closest && e.closest('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary')) || e);
              if (typeof t.focus === 'function') t.focus();
              if (typeof t.click === 'function') t.click();
              else t.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win }));
            }).catch(() => {});
          }
        } else {
          await el.click({ timeout: 2000 }).catch(async () => {
            await el!.evaluate((e: any) => {
              const doc = e.ownerDocument || document;
              const win = doc.defaultView || window;
              const t = typeof e.click === 'function' ? e : ((e.closest && e.closest('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary')) || e);
              if (typeof t.focus === 'function') t.focus();
              try {
                if (typeof win.PointerEvent === 'function') t.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
                t.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: win }));
                if (typeof win.PointerEvent === 'function') t.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
                t.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: win }));
              } catch {}
              if (typeof t.click === 'function') t.click();
              else t.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win }));
            }).catch(() => {});
          });
        }
        clicked = true;
        changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, cssPreDomSig, 220);
        if (!changed && !elMeta.isLinkOrCheck && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)) {
          await el.evaluate((e: any) => {
            const doc = e.ownerDocument || document;
            const win = doc.defaultView || window;
            const t = typeof e.click === 'function' ? e : ((e.closest && e.closest('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary')) || e);
            if (typeof t.focus === 'function') t.focus();
            try {
              if (typeof win.PointerEvent === 'function') t.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
              t.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: win }));
              if (typeof win.PointerEvent === 'function') t.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
              t.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: win }));
            } catch {}
            if (typeof t.click === 'function') t.click();
            else t.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win }));
          }).catch(() => {});
          changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, cssPreDomSig, 180);
        }
        await waitConditionSpecificOverlaySettle(runtime, page, preUrl, undefined, 380);
      } else if (options?.text || !isSelectorSyntax) {
        const hasFallbackCoords = typeof options?.x === 'number' && typeof options?.y === 'number';
        return clickVisualUnsafe(runtime, options?.text || selector, options?.x, options?.y, {
          ...options,
          allowCoordFallback: hasFallbackCoords,
        });
      } else if (typeof options?.x === 'number' && typeof options?.y === 'number') {
        return clickAtUnsafe(runtime, options.x, options.y, options);
      }
    }

    if (clicked) {
      const currentPages = runtime.context?.pages() || [];
      if (currentPages.length > initialPagesCount) {
        const newestPage = currentPages[currentPages.length - 1];
        let foundId = Array.from(runtime.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
        if (!foundId) {
          foundId = `tab-${++runtime.tabCounter}`;
          runtime.pages.set(foundId, newestPage);
          runtime.setupPageListeners(newestPage, foundId);
        }
        runtime.activePageId = foundId;
        await newestPage.bringToFront().catch(() => {});
        await waitForDomReady(newestPage, 700);
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: true, message: `Clicked ${selector} and switched to new tab ${foundId}`, state };
      }

      if (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
        await waitForDomReady(page, 650).catch(() => {});
        changed = true;
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      if (!changed && !isCanvasTarget && page.url() === preUrl) {
        return {
          success: false,
          message: `Clicked ${selector} but page did not change (target may be covered, disabled, or non-interactive)`,
          state,
        };
      }
      return { success: true, message: `Clicked element ${selector}`, state };
    }

    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: `Element not found: ${selector}`, state };
  } catch (err: any) {
    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: `Click error: ${err.message}`, state };
  }
}

export function click(
  runtime: ChromiumRuntime,
  target: string,
  options?: SemanticClickOptions
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(() => clickUnsafe(runtime, target, options));
}

export async function clickAtUnsafe(
  runtime: ChromiumRuntime,
  x: number,
  y: number,
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  message: string;
  isCanvas?: boolean;
  changed?: boolean;
  canvasDiffRatio?: number;
  state: RealBrowserState;
}> {
  await runtime.init();
  const page = await runtime.getActivePage();
  const stateOpts = { skipScreenshot: options?.skipScreenshot };

  try {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const rawCx = Math.max(1, Math.min(vp.width - 1, Math.round(x)));
    const rawCy = Math.max(1, Math.min(vp.height - 1, Math.round(y)));
    const initialPagesCount = runtime.context?.pages().length || 1;
    const preUrl = page.url();
    const preDomSig = await readQuickDomSig(page);

    // Magnetic DOM Snap (~2ms): find any clickable control under or tightly adjacent to (rawCx, rawCy)
    const snapInfo = await page
      .evaluate(
        ({ px, py, vw, vh }) => {
          const offsets = [
            [0, 0],
            [-8, 0],
            [8, 0],
            [0, -8],
            [0, 8],
            [-16, 0],
            [16, 0],
            [0, -16],
            [0, 16],
          ];
          let bestX = px;
          let bestY = py;
          let snapped = false;
          let snappedLabel = '';
          let isCanvas = false;
          let isInteractive = false;

          for (let i = 0; i < offsets.length; i++) {
            const sx = Math.max(1, Math.min(vw - 1, px + offsets[i][0]));
            const sy = Math.max(1, Math.min(vh - 1, py + offsets[i][1]));
            const hit = document.elementFromPoint(sx, sy) as HTMLElement | null;
            if (!hit) continue;
            if (hit.tagName === 'CANVAS') {
              isCanvas = true;
              bestX = px;
              bestY = py;
              break;
            }
            // Walk up to interactive ancestor if hit is an inner span/svg/path
            const interactive = hit.closest(
              'button, a, input, textarea, select, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick]'
            ) as HTMLElement | null;
            const target = interactive || hit;
            const tTag = target.tagName ? target.tagName.toLowerCase() : '';
            const cs = window.getComputedStyle(target);
            const tInteractive = Boolean(interactive) || cs.cursor === 'pointer' || tTag === 'iframe';
            if (tInteractive) {
              isInteractive = true;
              if (tTag !== 'iframe') {
                const r = target.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && r.width < vw * 0.7 && r.height < vh * 0.6) {
                  const cx = Math.max(1, Math.min(vw - 1, Math.round(r.left + r.width / 2)));
                  const cy = Math.max(1, Math.min(vh - 1, Math.round(r.top + r.height / 2)));
                  bestX = cx;
                  bestY = cy;
                  snapped = cx !== px || cy !== py;
                } else if (i > 0) {
                  bestX = sx;
                  bestY = sy;
                  snapped = true;
                }
                snappedLabel = String(
                  target.getAttribute('aria-label') || target.innerText || target.textContent || tTag
                )
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 50);
              }
              break;
            }
          }

          return { x: bestX, y: bestY, snapped, snappedLabel, isCanvas, isInteractive };
        },
        { px: rawCx, py: rawCy, vw: vp.width, vh: vp.height }
      )
      .catch(() => ({ x: rawCx, y: rawCy, snapped: false, snappedLabel: '', isCanvas: false, isInteractive: false }));

    const targetX = snapInfo.x;
    const targetY = snapInfo.y;
    const canvasClip = snapInfo.isCanvas
      ? {
          x: Math.max(0, targetX - 110),
          y: Math.max(0, targetY - 110),
          width: 220,
          height: 220,
        }
      : null;
    const preCanvasPng = canvasClip ? await captureClipPng(page, canvasClip) : null;

    const mouseOk = await dispatchSafeMouseClick(page, targetX, targetY, 'clickAt', runtime);

    let changed = mouseOk ? await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 140) : false;
    let canvasDiffRatio: number | undefined;
    if (canvasClip && preCanvasPng) {
      if (!changed) await timeExecSettle(() => page.waitForTimeout(35).catch(() => {}));
      const postCanvasPng = await captureClipPng(page, canvasClip);
      const diff = computePngPixelDiff(preCanvasPng, postCanvasPng);
      canvasDiffRatio = diff.diffRatio;
      if (diff.diffRatio >= 0.0008) changed = true;
    }

    // Auto DOM .click() fallback if mouse click produced zero URL/tab/DOM/focus effect on a non-canvas target
    if (!changed && !snapInfo.isCanvas && page.url() === preUrl && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)) {
      const clickedDom = await page
        .evaluate(
          ({ px, py }) => {
            const raw = document.elementFromPoint(px, py) as HTMLElement | null;
            if (!raw) return false;
            const target =
              (raw.closest(
                'button, a, input, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick]'
              ) as HTMLElement | null) || raw;
            if (typeof target.focus === 'function') target.focus();
            if (typeof target.click === 'function') {
              target.click();
              return true;
            }
            return false;
          },
          { px: targetX, py: targetY }
        )
        .catch(() => false);
      if (clickedDom) {
        changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 110);
      }
    }

    const currentPages = runtime.context?.pages() || [];
    if (currentPages.length > initialPagesCount) {
      const newestPage = currentPages[currentPages.length - 1];
      let foundId = Array.from(runtime.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
      if (!foundId) {
        foundId = `tab-${++runtime.tabCounter}`;
        runtime.pages.set(foundId, newestPage);
        runtime.setupPageListeners(newestPage, foundId);
      }
      runtime.activePageId = foundId;
      await newestPage.bringToFront().catch(() => {});
      await waitForDomReady(newestPage, 700);
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        isCanvas: snapInfo.isCanvas,
        changed: true,
        message: `Clicked coordinates (${targetX}, ${targetY}) and switched to new tab ${foundId}`,
        state,
      };
    }

    if (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
      await waitForDomReady(page, 650).catch(() => {});
      changed = true;
    }

    const state = await runtime.getStateUnsafe(stateOpts);
    const snapNote = snapInfo.snapped && snapInfo.snappedLabel ? ` [snapped to "${snapInfo.snappedLabel}"]` : '';
    if (!changed && !snapInfo.isCanvas && page.url() === preUrl) {
      return {
        success: false,
        isCanvas: false,
        changed: false,
        message: `Clicked coordinates (${targetX}, ${targetY})${snapNote} but page did not change`,
        state,
      };
    }
    return {
      success: true,
      isCanvas: snapInfo.isCanvas,
      changed,
      ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
      message: `Clicked coordinates (${targetX}, ${targetY})${snapNote}${snapInfo.isCanvas ? (changed ? ' [canvas pixels updated]' : ' [canvas 0% pixel diff]') : ''}`,
      state,
    };
  } catch (err: any) {
    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: `Coordinate click error: ${err.message}`, state };
  }
}

export function clickAt(
  runtime: ChromiumRuntime,
  x: number,
  y: number,
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  message: string;
  isCanvas?: boolean;
  changed?: boolean;
  canvasDiffRatio?: number;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(() => clickAtUnsafe(runtime, x, y, options));
}

// Unified Shadow-DOM-safe, Region-scoped Semantic & Visual Clicker across main document, Shadow DOMs, floating portals, and child iframes
export async function clickVisualUnsafe(
  runtime: ChromiumRuntime,
  text: string,
  hintX?: number,
  hintY?: number,
  options?: SemanticClickOptions
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  await runtime.init();
  const page = await runtime.getActivePage();
  const stateOpts = { skipScreenshot: options?.skipScreenshot };
  const query = String(text || '').trim();
  const desiredRole = String(options?.role || '').trim().toLowerCase();
  const desiredRegion: SemanticClickRegion = options?.region || 'any';
  const allowCoordFallback = options?.allowCoordFallback !== false;

  if (!query) {
    if (allowCoordFallback && typeof hintX === 'number' && typeof hintY === 'number') {
      return clickAtUnsafe(runtime, hintX, hintY, options);
    }
    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: 'click_visual requires a visible text label or (x, y) coordinates', state };
  }

  try {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const initialPagesCount = runtime.context?.pages().length || 1;
    const preUrl = page.url();
    const preDomSig = await readQuickDomSig(page);

    type CandidateHit = {
      frameIndex: number;
      candIndex: number;
      label: string;
      vx: number;
      vy: number;
      matchScore: number;
      dist: number;
      inOverlay: boolean;
      inModal: boolean;
      inSidebar: boolean;
      hasPopupIntent: boolean;
    };

    const frames = [
      page.mainFrame(),
      ...page
        .frames()
        .filter((f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url()))
        .slice(0, 6),
    ];

    const scanAllFrames = async (): Promise<CandidateHit[]> => {
      const frameHitGroups = await Promise.all(
        frames.map(async (frame, fIdx) => {
          const scanFrame = async (): Promise<CandidateHit[]> => {
            let offX = 0;
            let offY = 0;
            if (frame !== page.mainFrame()) {
              try {
                const fEl = await frame.frameElement();
                const fBox = await fEl
                  .evaluate((el, dims: { vw: number; vh: number }) => {
                    const elem = el as HTMLElement;
                    if (!elem || elem.closest('[aria-hidden="true"], [inert]')) return null;
                    const cs = window.getComputedStyle(elem);
                    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) return null;
                    const r = elem.getBoundingClientRect();
                    if (r.width < 30 || r.height < 20 || r.bottom <= 4 || r.top >= dims.vh - 4 || r.right <= 4 || r.left >= dims.vw - 4) return null;
                    return { x: r.left, y: r.top };
                  }, { vw: vp.width, vh: vp.height })
                  .catch(() => null);
                if (!fBox) return [];
                offX = fBox.x;
                offY = fBox.y;
              } catch {
                return [];
              }
            }

            const frameHits = await frame
              .evaluate(
                ({ q, ox, oy, hx, hy, wantRole, wantRegion }) => {
                  const normQ = q.toLowerCase().replace(/\s+/g, ' ').trim();
                  const compactQ = normQ.replace(/\s+/g, '');
                  const out: Array<{
                    candIndex: number;
                    label: string;
                    vx: number;
                    vy: number;
                    matchScore: number;
                    dist: number;
                    inOverlay: boolean;
                    inModal: boolean;
                    inSidebar: boolean;
                    hasPopupIntent: boolean;
                  }> = [];
                  const docVw = window.innerWidth || 1280;
                  const docVh = window.innerHeight || 800;

                  const OVERLAY_SEL =
                    'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], ' +
                    '.notion-overlay-container, .atlaskit-portal, .atlaskit-portal-container, [data-ds--portal], ' +
                    '[data-radix-menu-content], [data-radix-popper-content-wrapper], [data-floating-ui-portal], ' +
                    '[data-popper-placement], .MuiPopover-root, .MuiMenu-root > .MuiPaper-root, ' +
                    '.ant-popover:not(.ant-popover-hidden), .ant-dropdown:not(.ant-dropdown-hidden), ' +
                    '.ant-select-dropdown:not(.ant-select-dropdown-hidden), .tippy-box';

                  // Collect trailing high-z direct body portal roots (matches vtrEngine / browserPortalDiscovery)
                  const bodyPortalSet = new Set<Element>();
                  if (document.body && document.body.children) {
                    const kids = document.body.children;
                    for (let k = Math.max(0, kids.length - 16); k < kids.length; k++) {
                      const child = kids[k] as HTMLElement;
                      if (!child) continue;
                      const cTag = child.tagName;
                      if (cTag === 'SCRIPT' || cTag === 'STYLE' || cTag === 'LINK' || cTag === 'MAIN' || cTag === 'HEADER' || cTag === 'NAV' || cTag === 'FOOTER' || cTag === 'ASIDE') continue;
                      if (child.id === 'root' || child.id === 'app' || child.id === '__next') continue;
                      const pcs = window.getComputedStyle(child);
                      if (!pcs || pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) <= 0) continue;
                      const pos = pcs.position;
                      const z = Number.parseInt(pcs.zIndex || '0', 10) || 0;
                      if ((pos === 'fixed' || pos === 'absolute') ? z >= 50 : z >= 200) {
                        bodyPortalSet.add(child);
                      }
                    }
                  }

                  let activeModal: Element | null = null;
                  const modalEls = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
                  for (let m = 0; m < modalEls.length; m++) {
                    const mel = modalEls[m] as HTMLElement;
                    if (mel.closest('[aria-hidden="true"], [inert]')) continue;
                    const mcs = window.getComputedStyle(mel);
                    if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
                    const mr = mel.getBoundingClientRect();
                    if (mr.width >= docVw * 0.55 && mr.height >= docVh * 0.55) {
                      activeModal = mel;
                    }
                  }

                  const visRefMap = new Map<number, HTMLElement>();
                  (window as any).__aiVisualRefs = visRefMap;
                  const cvFn: any = {};

                  cvFn.classifyRegions = (startEl: Element): { inOverlay: boolean; inModal: boolean; inSidebar: boolean } => {
                    let inOverlay = false;
                    let inModal = false;
                    let inSidebar = false;
                    let cur: Element | null = startEl;
                    let hops = 0;
                    while (cur && hops < 24) {
                      hops++;
                      if (bodyPortalSet.has(cur)) inOverlay = true;
                      if (cur.matches && cur.matches(OVERLAY_SEL)) inOverlay = true;
                      const role = (cur.getAttribute?.('role') || '').toLowerCase();
                      if (
                        cur.tagName === 'DIALOG' ||
                        cur.getAttribute?.('aria-modal') === 'true' ||
                        role === 'dialog' ||
                        role === 'alertdialog'
                      ) {
                        inModal = true;
                        inOverlay = true;
                      }
                      const tag = cur.tagName;
                      const hint = `${cur.id || ''} ${typeof (cur as any).className === 'string' ? (cur as any).className : ''} ${cur.getAttribute?.('aria-label') || ''} ${cur.getAttribute?.('data-testid') || ''}`;
                      if (
                        tag === 'ASIDE' ||
                        tag === 'NAV' ||
                        role === 'navigation' ||
                        /sidebar|sidenav|left-nav|nav-rail/i.test(hint)
                      ) {
                        inSidebar = true;
                      }
                      if (cur.parentElement) {
                        cur = cur.parentElement;
                      } else {
                        const rn = cur.getRootNode?.();
                        if (rn && (rn as ShadowRoot).host) {
                          cur = (rn as ShadowRoot).host;
                        } else {
                          break;
                        }
                      }
                    }
                    return { inOverlay, inModal, inSidebar };
                  };

                  cvFn.matchesRole = (el: HTMLElement, tag: string, inputType: string, roleAttr: string, want: string): boolean => {
                    if (!want) return true;
                    if (roleAttr === want) return true;
                    if (want === 'button') return tag === 'button' || roleAttr === 'button' || (tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset'));
                    if (want === 'link') return tag === 'a' || roleAttr === 'link';
                    if (want === 'menuitem') return roleAttr === 'menuitem' || roleAttr === 'menuitemcheckbox' || roleAttr === 'menuitemradio' || roleAttr === 'option';
                    if (want === 'option') return tag === 'option' || roleAttr === 'option' || roleAttr === 'menuitem';
                    if (want === 'textbox' || want === 'input') return tag === 'input' || tag === 'textarea' || el.isContentEditable || roleAttr === 'textbox' || roleAttr === 'searchbox' || roleAttr === 'combobox';
                    if (want === 'checkbox') return roleAttr === 'checkbox' || roleAttr === 'switch' || (tag === 'input' && inputType === 'checkbox');
                    if (want === 'tab') return roleAttr === 'tab';
                    return tag === want;
                  };

                  cvFn.getAriaLabelledText = (el: HTMLElement): string => {
                    let lbl = '';
                    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
                    if (labelledBy) {
                      const ids = labelledBy.split(/\s+/);
                      for (let k = 0; k < ids.length; k++) {
                        const target = document.getElementById(ids[k]);
                        if (target) {
                          const t = (target.textContent || '').trim();
                          if (t) lbl += ` ${t}`;
                        }
                      }
                    }
                    if (el.id && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
                      try {
                        const ext = document.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`);
                        for (let k = 0; k < ext.length; k++) {
                          const t = (ext[k].textContent || '').trim();
                          if (t) lbl += ` ${t}`;
                        }
                      } catch {}
                    }
                    return lbl.trim();
                  };

                  const roots: Array<Document | ShadowRoot> = [];
                  if (document.body) roots.push(document);

                  let domScanIdx = 0;
                  for (let rIdx = 0; rIdx < roots.length; rIdx++) {
                    const root = roots[rIdx];
                    const all = root.querySelectorAll('*');
                    for (let i = 0; i < all.length; i++) {
                      const el = all[i] as HTMLElement;
                      if (el.shadowRoot) roots.push(el.shadowRoot);
                      const tag = el.tagName ? el.tagName.toLowerCase() : '';
                      if (tag === 'html' || tag === 'body' || tag === 'head' || tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg' || tag === 'path') continue;

                      const inputType = tag === 'input' ? String((el as HTMLInputElement).type || '').toLowerCase() : '';
                      const isSubmitBtn = tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset');
                      const roleAttr = (el.getAttribute('role') || '').toLowerCase();
                      const isExplicitInteractive =
                        tag === 'button' ||
                        tag === 'a' ||
                        tag === 'summary' ||
                        tag === 'option' ||
                        isSubmitBtn ||
                        roleAttr === 'button' ||
                        roleAttr === 'link' ||
                        roleAttr === 'tab' ||
                        roleAttr === 'menuitem' ||
                        roleAttr === 'menuitemcheckbox' ||
                        roleAttr === 'menuitemradio' ||
                        roleAttr === 'option' ||
                        roleAttr === 'treeitem' ||
                        roleAttr === 'checkbox' ||
                        roleAttr === 'radio' ||
                        roleAttr === 'switch' ||
                        el.hasAttribute('onclick');

                      const attrLabel =
                        el.getAttribute('aria-label') ||
                        el.getAttribute('title') ||
                        el.getAttribute('alt') ||
                        el.getAttribute('placeholder') ||
                        cvFn.getAriaLabelledText(el) ||
                        (isSubmitBtn ? (el as HTMLInputElement).value : '');

                      // Allow rich interactive items (e.g. Atlaskit/Notion menu buttons with icon wrappers), only bail on huge non-interactive wrappers
                      if (!attrLabel && !isExplicitInteractive && el.childElementCount > 12) continue;

                      const rawInner = attrLabel || el.innerText || '';
                      const rawTextContent = attrLabel ? '' : el.textContent || '';
                      const rawLabel = rawInner || rawTextContent;
                      const maxRawLen = isExplicitInteractive ? 640 : 320;
                      const maxCleanLen = isExplicitInteractive ? 320 : 160;
                      if (!rawLabel || rawLabel.length > maxRawLen) continue;
                      const cleanLabel = rawLabel.replace(/\s+/g, ' ').trim();
                      if (!cleanLabel || cleanLabel.length > maxCleanLen) continue;
                      const normL = cleanLabel.toLowerCase();
                      const normRawText = rawTextContent ? rawTextContent.replace(/\s+/g, ' ').trim().toLowerCase() : '';
                      const compactL = normL.replace(/\s+/g, '');
                      const compactRawText = normRawText ? normRawText.replace(/\s+/g, '') : '';
                      const exactDirect = normL === normQ || (normRawText && normRawText === normQ);
                      const subDirect = normL.includes(normQ) || (normRawText && normRawText.includes(normQ));
                      const subCompact =
                        compactQ.length >= 6 &&
                        (compactL.includes(compactQ) || (compactRawText && compactRawText.includes(compactQ)));
                      if (!subDirect && !subCompact) continue;

                      if (el.closest && el.closest('[aria-hidden="true"], [inert]')) continue;
                      if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) continue;

                      const reg = cvFn.classifyRegions(el);
                      if (wantRegion === 'overlay' && !reg.inOverlay) continue;
                      if (wantRegion === 'modal' && !reg.inModal && !reg.inOverlay) continue;
                      if (wantRegion === 'sidebar' && (!reg.inSidebar || reg.inOverlay)) continue;
                      if (wantRegion === 'main' && (reg.inSidebar || reg.inOverlay)) continue;

                      if (activeModal && !activeModal.contains(el) && !reg.inOverlay) {
                        continue;
                      }

                      const cs = window.getComputedStyle(el);
                      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0 || cs.pointerEvents === 'none') {
                        continue;
                      }
                      const rect = el.getBoundingClientRect();
                      if (rect.width < 6 || rect.height < 6) continue;
                      if (rect.width > 1100 && rect.height > 560) continue;

                      let textMatch = 45;
                      if (exactDirect || (compactQ.length >= 6 && (compactL === compactQ || compactRawText === compactQ))) {
                        textMatch = 100;
                      } else if (
                        normL.startsWith(normQ) ||
                        normL.includes(` ${normQ}`) ||
                        normL.includes(`${normQ} `) ||
                        (normRawText &&
                          (normRawText.startsWith(normQ) ||
                            normRawText.includes(` ${normQ}`) ||
                            normRawText.includes(`${normQ} `)))
                      ) {
                        textMatch = 72;
                      }

                      const isInteractive = isExplicitInteractive || cs.cursor === 'pointer' || tag === 'input' || tag === 'select' || tag === 'textarea' || el.isContentEditable;
                      const interactiveBoost = isInteractive ? 55 : 0;
                      const overlayBoost = reg.inOverlay ? 75 : 0;
                      const roleMatches = cvFn.matchesRole(el, tag, inputType, roleAttr, wantRole);
                      const roleBoost = wantRole ? (roleMatches ? 90 : -85) : 0;
                      const brevityBoost = Math.max(0, 28 - Math.round(Math.max(0, normL.length - normQ.length) / 2));
                      const vx = Math.max(1, Math.min(docVw - 1, Math.round(rect.left + ox + rect.width / 2)));
                      const vy = Math.max(1, Math.min(docVh - 1, Math.round(rect.top + oy + rect.height / 2)));
                      const inViewportBoost = vy >= 0 && vy <= docVh && vx >= 0 && vx <= docVw ? 20 : 0;
                      const dist = typeof hx === 'number' && typeof hy === 'number' ? Math.hypot(vx - hx, vy - hy) : 0;
                      const hasPopupIntent = Boolean(
                        el.getAttribute('aria-haspopup') ||
                          el.getAttribute('aria-controls') ||
                          el.getAttribute('aria-expanded') !== null ||
                          roleAttr === 'combobox' ||
                          roleAttr === 'menuitem' ||
                          tag === 'select'
                      );

                      const idx = domScanIdx++;
                      visRefMap.set(idx, el);
                      out.push({
                        candIndex: idx,
                        label: cleanLabel.slice(0, 60),
                        vx,
                        vy,
                        matchScore: textMatch + interactiveBoost + overlayBoost + roleBoost + brevityBoost + inViewportBoost,
                        dist,
                        inOverlay: reg.inOverlay,
                        inModal: reg.inModal,
                        inSidebar: reg.inSidebar,
                        hasPopupIntent,
                      });
                    }
                  }
                  return out;
                },
                {
                  q: query,
                  ox: offX,
                  oy: offY,
                  hx: hintX ?? null,
                  hy: hintY ?? null,
                  wantRole: desiredRole,
                  wantRegion: desiredRegion,
                }
              )
              .catch(() => []);

            return Array.isArray(frameHits) ? frameHits.map((h) => ({ frameIndex: fIdx, ...h })) : [];
          };

          return frame === page.mainFrame()
            ? scanFrame()
            : Promise.race([scanFrame(), new Promise<CandidateHit[]>((resolve) => setTimeout(() => resolve([]), 90))]);
        })
      );
      return frameHitGroups.flat();
    };

    let candidates = await scanAllFrames();

    // Conditional retry ONLY when an overlay/dropdown is actively fading in or async-mounting
    if (candidates.length === 0) {
      const pending = await probeOverlayAnimationState(page);
      if (pending.hasPendingOverlay) {
        await waitConditionSpecificOverlaySettle(runtime, page, preUrl, undefined, 280);
        candidates = await scanAllFrames();
      }
    }

    if (candidates.length === 0) {
      if (allowCoordFallback && typeof hintX === 'number' && typeof hintY === 'number') {
        return clickAtUnsafe(runtime, hintX, hintY, options);
      }
      const state = await runtime.getStateUnsafe(stateOpts);
      const scopeHint =
        desiredRegion !== 'any' || desiredRole
          ? ` (scope: ${desiredRole ? `role=${desiredRole} ` : ''}region=${desiredRegion})`
          : '';
      return { success: false, message: `No visible element matched "${query}"${scopeHint}`, state };
    }

    candidates.sort((a, b) => {
      if (Math.abs(b.matchScore - a.matchScore) > 15) {
        return b.matchScore - a.matchScore;
      }
      if (typeof hintX === 'number' && typeof hintY === 'number') {
        return a.dist - b.dist;
      }
      return b.matchScore - a.matchScore;
    });

    const winner = candidates[0];
    const winFrame = frames[winner.frameIndex];
    const isChildWinFrame = winFrame !== page.mainFrame();
    let offX = 0;
    let offY = 0;
    if (isChildWinFrame) {
      try {
        const fEl = await winFrame.frameElement();
        const fBox = await fEl.boundingBox();
        if (fBox) {
          offX = fBox.x;
          offY = fBox.y;
        }
      } catch {}
    }

    const execPrep = await winFrame
      .evaluate(
        ({ idx, ox, oy }) => {
          const refMap = (window as any).__aiVisualRefs as Map<number, HTMLElement> | undefined;
          const target = refMap?.get(idx) || null;
          if (!target || !target.isConnected) return { ok: false, usedDom: false, inViewX: 0, inViewY: 0, canMouse: false, directMouseHit: false };

          const doc = target.ownerDocument || document;
          const win = doc.defaultView || window;
          const vw = win.innerWidth || 1280;
          const vh = win.innerHeight || 800;
          let r = target.getBoundingClientRect();
          if (r.top < 4 || r.bottom > vh - 4 || r.left < 4 || r.right > vw - 4) {
            target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
            r = target.getBoundingClientRect();
          }
          const lx = Math.max(1, Math.min(vw - 1, Math.round(r.left + r.width / 2)));
          const ly = Math.max(1, Math.min(vh - 1, Math.round(r.top + r.height / 2)));

          const rootNode = target.getRootNode ? (target.getRootNode() as Document | ShadowRoot) : doc;
          let hit: Element | null = null;
          try {
            hit =
              (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
                ? (rootNode as ShadowRoot).elementFromPoint(lx, ly)
                : null) || doc.elementFromPoint(lx, ly);
          } catch {}

          const directMouseHit = Boolean(hit && (hit === target || target.contains(hit)));
          const hitLabel = hit
            ? (hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest ? (hit.closest('label') as HTMLLabelElement | null) : null))
            : null;
          const matchesLabel = Boolean(hitLabel && (hitLabel.control === target || (target.id && hitLabel.getAttribute('for') === target.id)));
          const canMouse = directMouseHit || matchesLabel;
          if (!canMouse) {
            const actEl = typeof (target as any).click === 'function' ? target : ((target.closest?.('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary') as HTMLElement | null) || target);
            if (typeof actEl.focus === 'function') actEl.focus();
            try {
              if (typeof win.PointerEvent === 'function') actEl.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: win, clientX: lx, clientY: ly, pointerId: 1, isPrimary: true }));
              actEl.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: win, clientX: lx, clientY: ly }));
              if (typeof win.PointerEvent === 'function') actEl.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: win, clientX: lx, clientY: ly, pointerId: 1, isPrimary: true }));
              actEl.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: win, clientX: lx, clientY: ly }));
            } catch {}
            if (typeof actEl.click === 'function') actEl.click();
            else { try { actEl.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win, clientX: lx, clientY: ly })); } catch {} }
            return {
              ok: true,
              usedDom: true,
              inViewX: Math.round(lx + ox),
              inViewY: Math.round(ly + oy),
              canMouse: false,
              directMouseHit: false,
            };
          }
          return {
            ok: true,
            usedDom: false,
            inViewX: Math.round(lx + ox),
            inViewY: Math.round(ly + oy),
            canMouse: true,
            directMouseHit,
          };
        },
        { idx: winner.candIndex, ox: offX, oy: offY }
      )
      .catch(() => ({ ok: false, usedDom: false, inViewX: winner.vx, inViewY: winner.vy, canMouse: false, directMouseHit: false }));

    if (execPrep.ok && execPrep.canMouse && isChildWinFrame) {
      const topIframeClear = await page
        .evaluate(({ px, py }) => {
          let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
          let d = 0;
          while (topHit && topHit.shadowRoot && d < 6) {
            d++;
            const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
            if (!next || next === topHit) break;
            topHit = next;
          }
          return Boolean(topHit && topHit.tagName === 'IFRAME');
        }, { px: execPrep.inViewX, py: execPrep.inViewY })
        .catch(() => false);
      if (!topIframeClear) {
        execPrep.canMouse = false;
        const domClicked = await winFrame
          .evaluate((idx: number) => {
            const refMap = (window as any).__aiVisualRefs as Map<number, HTMLElement> | undefined;
            const target = refMap?.get(idx);
            if (!target) return false;
            const doc = target.ownerDocument || document;
            const win = doc.defaultView || window;
            const actEl = typeof target.click === 'function' ? target : ((target.closest?.('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary') as HTMLElement | null) || target);
            if (typeof actEl.focus === 'function') actEl.focus();
            try {
              if (typeof win.PointerEvent === 'function') actEl.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
              actEl.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: win }));
              if (typeof win.PointerEvent === 'function') actEl.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
              actEl.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: win }));
            } catch {}
            if (typeof actEl.click === 'function') {
              actEl.click();
              return true;
            }
            actEl.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win }));
            return true;
          }, winner.candIndex)
          .catch(() => false);
        execPrep.usedDom = domClicked;
      }
    }

    let usedMouse = false;
    if (execPrep.ok && execPrep.canMouse) {
      const cx = Math.max(1, Math.min(vp.width - 1, execPrep.inViewX));
      const cy = Math.max(1, Math.min(vp.height - 1, execPrep.inViewY));
      usedMouse = await dispatchSafeMouseClick(page, cx, cy, `visual:${query}`, runtime);
      if (!usedMouse) {
        execPrep.usedDom = await winFrame
          .evaluate((idx: number) => {
            const refMap = (window as any).__aiVisualRefs as Map<number, HTMLElement> | undefined;
            const target = refMap?.get(idx);
            if (!target || !target.isConnected) return false;
            const doc = target.ownerDocument || document;
            const win = doc.defaultView || window;
            const actEl = typeof target.click === 'function' ? target : ((target.closest?.('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary') as HTMLElement | null) || target);
            if (typeof actEl.focus === 'function') actEl.focus();
            if (typeof actEl.click === 'function') {
              actEl.click();
              return true;
            }
            actEl.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win }));
            return true;
          }, winner.candIndex)
          .catch(() => false);
      }
    } else if (!execPrep.ok && allowCoordFallback && typeof hintX === 'number' && typeof hintY === 'number') {
      return clickAtUnsafe(runtime, hintX, hintY, options);
    }

    let changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, winner.hasPopupIntent ? 220 : 140, winFrame, true);
    if (changed || winner.hasPopupIntent) {
      const overlaySettle = await waitConditionSpecificOverlaySettle(runtime, page, preUrl, winFrame, 380);
      if (overlaySettle.settledOverlay) changed = true;
    }

    let alreadyExpandedPopup = false;
    if (!changed && winner.hasPopupIntent) {
      alreadyExpandedPopup = await winFrame
        .evaluate((idx: number) => {
          const refMap = (window as any).__aiVisualRefs as Map<number, HTMLElement> | undefined;
          const target = refMap?.get(idx);
          return Boolean(target && target.getAttribute('aria-expanded') === 'true');
        }, winner.candIndex)
        .catch(() => false);
      if (alreadyExpandedPopup) changed = true;
    }

    const isToggleOrLinkControl =
      desiredRole === 'checkbox' || desiredRole === 'radio' || desiredRole === 'switch' || desiredRole === 'link';
    if (
      !changed &&
      !alreadyExpandedPopup &&
      !isToggleOrLinkControl &&
      !winner.hasPopupIntent &&
      usedMouse &&
      page.url() === preUrl &&
      !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)
    ) {
      const didDom = await winFrame
        .evaluate((idx: number) => {
          const refMap = (window as any).__aiVisualRefs as Map<number, HTMLElement> | undefined;
          const target = refMap?.get(idx);
          if (target && target.isConnected) {
            const doc = target.ownerDocument || document;
            const win = doc.defaultView || window;
            const actEl = typeof target.click === 'function' ? target : ((target.closest?.('button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [onclick], label, input, summary') as HTMLElement | null) || target);
            if (typeof actEl.focus === 'function') actEl.focus();
            try {
              if (typeof win.PointerEvent === 'function') actEl.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
              actEl.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: win }));
              if (typeof win.PointerEvent === 'function') actEl.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: win, pointerId: 1, isPrimary: true }));
              actEl.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: win }));
            } catch {}
            if (typeof actEl.click === 'function') {
              actEl.click();
              return true;
            }
            actEl.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: win }));
            return true;
          }
          return false;
        }, winner.candIndex)
        .catch(() => false);
      if (didDom) {
        changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 150, winFrame, true);
        if (changed || winner.hasPopupIntent) {
          const overlaySettle = await waitConditionSpecificOverlaySettle(runtime, page, preUrl, winFrame, 380);
          if (overlaySettle.settledOverlay) changed = true;
        }
      }
    }

    const currentPages = runtime.context?.pages() || [];
    if (currentPages.length > initialPagesCount) {
      const newestPage = currentPages[currentPages.length - 1];
      let foundId = Array.from(runtime.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
      if (!foundId) {
        foundId = `tab-${++runtime.tabCounter}`;
        runtime.pages.set(foundId, newestPage);
        runtime.setupPageListeners(newestPage, foundId);
      }
      runtime.activePageId = foundId;
      await newestPage.bringToFront().catch(() => {});
      await waitForDomReady(newestPage, 700);
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        message: `Visually clicked "${winner.label}" and switched to new tab ${foundId}`,
        state,
      };
    }

    if (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
      await waitForDomReady(page, 650).catch(() => {});
      changed = true;
    }

    const state = await runtime.getStateUnsafe(stateOpts);
    if (!changed && page.url() === preUrl) {
      return {
        success: false,
        message: `Visually clicked "${winner.label}" @ (${execPrep.inViewX}, ${execPrep.inViewY}) but page did not change`,
        state,
      };
    }
    return {
      success: true,
      message: `Visually clicked "${winner.label}" @ (${execPrep.inViewX}, ${execPrep.inViewY})${winner.inOverlay ? ' [overlay]' : ''}`,
      state,
    };
  } catch (err: any) {
    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: `Visual click error: ${err.message}`, state };
  }
}

// Visual Label + Coordinate Clicker across main document, Shadow DOMs, floating portals, and all visible child iframes
export function clickVisual(
  runtime: ChromiumRuntime,
  text: string,
  hintX?: number,
  hintY?: number,
  options?: SemanticClickOptions
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(() => clickVisualUnsafe(runtime, text, hintX, hintY, options));
}

// Realistic human mouse click for user canvas interactions (solves bot check clicks & focuses input fields)
export function mouseClickCoordinates(
  runtime: ChromiumRuntime,
  targetX: number,
  targetY: number
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    try {
      await page.mouse.move(targetX, targetY, { steps: 5 }).catch(() => {});
      await page.mouse.down().catch(() => {});
      await new Promise((r) => setTimeout(r, 60));
      await page.mouse.up().catch(() => {});

      await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y) as HTMLElement | null;
        if (el) {
          if (typeof el.focus === 'function') {
            try { el.focus(); } catch (_) {}
          }
          const input = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el : el.querySelector('input, textarea');
          if (input && typeof (input as HTMLElement).focus === 'function') {
            try { (input as HTMLElement).focus(); } catch (_) {}
          }
        }
      }, { x: targetX, y: targetY }).catch(() => {});

      await timeExecSettle(() => page.waitForTimeout(250).catch(() => {}));
    } catch (e) {
      console.warn('Mouse click error:', e);
    }
    return runtime.getStateUnsafe();
  });
}

export function rightClick(
  runtime: ChromiumRuntime,
  target: string,
  options?: { skipScreenshot?: boolean; x?: number; y?: number; text?: string }
): Promise<{ success: boolean; changed?: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const vp = page.viewportSize() || { width: 1280, height: 800 };

    try {
      const selector = String(target || '').trim();
      const preDomSig = await readQuickDomSig(page);
      let rx: number | undefined;
      let ry: number | undefined;
      let usedEl: any = null;

      if (selector) {
        const axId = normalizeTargetId(selector);
        const axEntry = runtime.axTargetMap.get(axId);
        if (/^el-\d+$/i.test(axId) && !axEntry) {
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
        }

        if (axEntry) {
          const pt = await resolveAxEntryBox(runtime, page, axEntry);
          rx = pt && pt.width > 0 ? pt.x + pt.width / 2 : pt ? pt.x : axEntry.fallbackPoint?.x;
          ry = pt && pt.height > 0 ? pt.y + pt.height / 2 : pt ? pt.y : axEntry.fallbackPoint?.y;
        } else {
          let el = await page.$(selector).catch(() => null);
          let frameOff = { x: 0, y: 0 };
          if (!el && !selector.startsWith('[') && !selector.startsWith('.') && !selector.startsWith('#')) {
            el = await page.$(`button:has-text("${selector}"), a:has-text("${selector}"), [role="button"]:has-text("${selector}")`).catch(() => null);
          }
          if (!el) {
            for (const frame of page.frames()) {
              if (frame === page.mainFrame() || frame.isDetached() || isNoisyAdFrameUrl(frame.url())) continue;
              el = await frame.$(selector).catch(() => null);
              if (el) {
                try {
                  const fEl = await frame.frameElement();
                  const fb = await fEl.boundingBox();
                  if (fb) frameOff = { x: fb.x, y: fb.y };
                } catch {}
                break;
              }
            }
          }
          if (el) {
            usedEl = el;
            await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
            const box = await el.boundingBox().catch(() => null);
            if (box) {
              rx = box.x + box.width / 2 + frameOff.x;
              ry = box.y + box.height / 2 + frameOff.y;
            }
          }
        }
      }

      if ((typeof rx !== 'number' || typeof ry !== 'number') && typeof options?.x === 'number' && typeof options?.y === 'number' && Number.isFinite(options.x) && Number.isFinite(options.y)) {
        rx = options.x;
        ry = options.y;
      }

      if (typeof rx === 'number' && typeof ry === 'number' && Number.isFinite(rx) && Number.isFinite(ry)) {
        const cx = Math.max(1, Math.min(vp.width - 2, Math.round(rx)));
        const cy = Math.max(1, Math.min(vp.height - 2, Math.round(ry)));
        runtime.emitAgentPointer?.({ x: cx, y: cy, action: 'right_click', ts: Date.now() });
        await page.mouse.move(cx, cy, { steps: 3 });
        await page.mouse.click(cx, cy, { button: 'right' });
        await timeExecSettle(() => page.waitForTimeout(45).catch(() => {}));
        const postDomSig = await readQuickDomSig(page);
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: true,
          changed: postDomSig !== preDomSig,
          message: `Right-clicked ${selector || `(${cx}, ${cy})`}`,
          state,
        };
      } else if (usedEl) {
        await usedEl.click({ button: 'right', timeout: 3000 });
        await timeExecSettle(() => page.waitForTimeout(45).catch(() => {}));
        const postDomSig = await readQuickDomSig(page);
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: true,
          changed: postDomSig !== preDomSig,
          message: `Right-clicked ${selector}`,
          state,
        };
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Element not found: ${selector || options?.text || '(missing)'}`, state };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Right-click error: ${err.message}`, state };
    }
  });
}

export function doubleClick(
  runtime: ChromiumRuntime,
  target?: string,
  x?: number,
  y?: number,
  options?: { skipScreenshot?: boolean; text?: string }
): Promise<{
  success: boolean;
  isCanvas?: boolean;
  changed?: boolean;
  canvasDiffRatio?: number;
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const vp = page.viewportSize() || { width: 1280, height: 800 };

    try {
      const preUrl = page.url();
      const initialPagesCount = (runtime.context?.pages() || []).length;
      const preDomSig = await readQuickDomSig(page);

      let dx: number | undefined;
      let dy: number | undefined;
      let desc = '';

      const selector = String(target || '').trim();
      const fallbackText = String(options?.text || '').trim();
      if (selector) {
        const axId = normalizeTargetId(selector);
        const axEntry = runtime.axTargetMap.get(axId);
        const isAxIdSyntax = /^el-\d+$/i.test(axId);

        if (isAxIdSyntax && !axEntry) {
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
        }

        if (axEntry) {
          const pt = await resolveAxEntryBox(runtime, page, axEntry);
          dx = pt && pt.width > 0 ? pt.x + pt.width / 2 : pt ? pt.x : axEntry.fallbackPoint?.x;
          dy = pt && pt.height > 0 ? pt.y + pt.height / 2 : pt ? pt.y : axEntry.fallbackPoint?.y;
          desc = selector;
        } else {
          let el = await page.$(selector).catch(() => null);
          let frameOff = { x: 0, y: 0 };
          if (!el && !selector.startsWith('[') && !selector.startsWith('.') && !selector.startsWith('#')) {
            el = await page.$(`button:has-text("${selector}"), a:has-text("${selector}"), :text-is("${selector}")`).catch(() => null);
          }
          if (!el) {
            for (const frame of page.frames()) {
              if (frame === page.mainFrame() || frame.isDetached() || isNoisyAdFrameUrl(frame.url())) continue;
              el = await frame.$(selector).catch(() => null);
              if (el) {
                try {
                  const fEl = await frame.frameElement();
                  const fb = await fEl.boundingBox();
                  if (fb) frameOff = { x: fb.x, y: fb.y };
                } catch {}
                break;
              }
            }
          }
          if (el) {
            await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
            const box = await el.boundingBox().catch(() => null);
            if (box) {
              dx = box.x + box.width / 2 + frameOff.x;
              dy = box.y + box.height / 2 + frameOff.y;
              desc = selector;
            }
          }
        }
      } else if (fallbackText && (typeof x !== 'number' || typeof y !== 'number')) {
        const textEl = await page.$(`:text-is("${fallbackText}")`).catch(() => null) || await page.$(`:text("${fallbackText}")`).catch(() => null);
        if (textEl) {
          await textEl.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
          const box = await textEl.boundingBox().catch(() => null);
          if (box) {
            dx = box.x + box.width / 2;
            dy = box.y + box.height / 2;
            desc = `"${fallbackText}"`;
          }
        }
      }

      if ((typeof dx !== 'number' || typeof dy !== 'number') && typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
        dx = x;
        dy = y;
        desc = `(${Math.round(x)}, ${Math.round(y)})`;
      }

      if (typeof dx !== 'number' || typeof dy !== 'number') {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: 'double_click requires a valid target ("el-X"), visible text, or (x, y) viewport coordinates.', state };
      }

      const cx = Math.max(1, Math.min(vp.width - 2, Math.round(dx)));
      const cy = Math.max(1, Math.min(vp.height - 2, Math.round(dy)));
      const isCanvasPt = await page
        .evaluate(
          ({ px, py }) => {
            const hit = document.elementFromPoint(px, py) as HTMLElement | null;
            return Boolean(hit && (hit.tagName === 'CANVAS' || hit.closest('canvas')));
          },
          { px: cx, py: cy }
        )
        .catch(() => false);
      const canvasClip = isCanvasPt
        ? { x: Math.max(0, cx - 100), y: Math.max(0, cy - 100), width: 200, height: 200 }
        : null;
      const preCanvasPng = canvasClip ? await captureClipPng(page, canvasClip) : null;

      runtime.emitAgentPointer?.({ x: cx, y: cy, action: 'dblclick', ts: Date.now() });
      await page.mouse.move(cx, cy, { steps: 3 });
      await page.mouse.dblclick(cx, cy, { delay: 45 });
      let changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 160);
      let canvasDiffRatio: number | undefined;
      if (canvasClip && preCanvasPng) {
        const postCanvasPng = await captureClipPng(page, canvasClip);
        const diff = computePngPixelDiff(preCanvasPng, postCanvasPng);
        canvasDiffRatio = diff.diffRatio;
        if (diff.diffRatio >= 0.0008) changed = true;
      }

      if (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
        await waitForDomReady(page, 650).catch(() => {});
        changed = true;
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        isCanvas: isCanvasPt,
        changed,
        ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
        message: `Double-clicked ${desc || `(${cx}, ${cy})`}`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Double-click error: ${err.message}`, state };
    }
  });
}

export function hover(
  runtime: ChromiumRuntime,
  target: string,
  options?: { skipScreenshot?: boolean; text?: string }
): Promise<{ success: boolean; changed?: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const vp = page.viewportSize() || { width: 1280, height: 800 };

    try {
      const selector = String(target || '').trim();
      const preDomSig = await readQuickDomSig(page);
      const axId = normalizeTargetId(selector);
      const axEntry = runtime.axTargetMap.get(axId);
      if (/^el-\d+$/i.test(axId) && !axEntry) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
      }

      if (axEntry) {
        const pt = await resolveAxEntryBox(runtime, page, axEntry);
        const hx = pt && pt.width > 0 ? pt.x + pt.width / 2 : pt ? pt.x : axEntry.fallbackPoint?.x;
        const hy = pt && pt.height > 0 ? pt.y + pt.height / 2 : pt ? pt.y : axEntry.fallbackPoint?.y;
        if (typeof hx === 'number' && typeof hy === 'number' && Number.isFinite(hx) && Number.isFinite(hy)) {
          const cx = Math.max(1, Math.min(vp.width - 2, Math.round(hx)));
          const cy = Math.max(1, Math.min(vp.height - 2, Math.round(hy)));
          runtime.emitAgentPointer?.({ x: cx, y: cy, action: 'hover', ts: Date.now() });
          await page.mouse.move(cx, cy, { steps: 3 });
          await timeExecSettle(() => page.waitForTimeout(105).catch(() => {}));
          const postDomSig = await readQuickDomSig(page);
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: true, changed: postDomSig !== preDomSig, message: `Hovered over ${selector}`, state };
        }
      } else if (selector) {
        let el = await page.$(selector).catch(() => null);
        let frameOff = { x: 0, y: 0 };
        if (!el && !selector.startsWith('[') && !selector.startsWith('.') && !selector.startsWith('#')) {
          el = await page.$(`button:has-text("${selector}"), a:has-text("${selector}"), [role="button"]:has-text("${selector}")`).catch(() => null);
        }
        if (!el) {
          for (const frame of page.frames()) {
            if (frame === page.mainFrame() || frame.isDetached() || isNoisyAdFrameUrl(frame.url())) continue;
            el = await frame.$(selector).catch(() => null);
            if (el) {
              try {
                const fEl = await frame.frameElement();
                const fb = await fEl.boundingBox();
                if (fb) frameOff = { x: fb.x, y: fb.y };
              } catch {}
              break;
            }
          }
        }
        if (el) {
          await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
          const box = await el.boundingBox();
          if (box) {
            const cx = Math.max(1, Math.min(vp.width - 2, Math.round(box.x + box.width / 2 + frameOff.x)));
            const cy = Math.max(1, Math.min(vp.height - 2, Math.round(box.y + box.height / 2 + frameOff.y)));
            runtime.emitAgentPointer?.({ x: cx, y: cy, action: 'hover', ts: Date.now() });
            await page.mouse.move(cx, cy, { steps: 3 });
          } else {
            await el.hover({ timeout: 3000 });
          }
          await timeExecSettle(() => page.waitForTimeout(105).catch(() => {}));
          const postDomSig = await readQuickDomSig(page);
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: true, changed: postDomSig !== preDomSig, message: `Hovered over ${selector}`, state };
        }
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Element not found: ${selector}`, state };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Hover error: ${err.message}`, state };
    }
  });
}

export function hoverAt(
  runtime: ChromiumRuntime,
  x: number,
  y: number,
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  x: number;
  y: number;
  cursor?: string;
  isCanvas?: boolean;
  hitTag?: string;
  hitLabel?: string;
  tooltipAppeared?: boolean;
  canvasDiffRatio?: number;
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const cx = Math.max(1, Math.min(vp.width - 2, Math.round(x)));
    const cy = Math.max(1, Math.min(vp.height - 2, Math.round(y)));

    try {
      const preDomSig = await readQuickDomSig(page);
      const clip = {
        x: Math.max(0, cx - 140),
        y: Math.max(0, cy - 110),
        width: 280,
        height: 220,
      };
      const prePng = await captureClipPng(page, clip);

      runtime.emitAgentPointer?.({ x: cx, y: cy, action: 'hover', ts: Date.now() });
      await page.mouse.move(cx, cy, { steps: 3 }).catch(() => {});
      await timeExecSettle(() => page.waitForTimeout(115).catch(() => {}));

      const [probe, postDomSig, postPng] = await Promise.all([
        page
          .evaluate(
            ({ px, py }) => {
              const hit = document.elementFromPoint(px, py) as HTMLElement | null;
              if (!hit) return { cursor: 'default', isCanvas: false, hitTag: '', hitLabel: '' };
              const cs = window.getComputedStyle(hit);
              const lbl =
                hit.getAttribute('aria-label') ||
                hit.getAttribute('title') ||
                (hit.tagName !== 'CANVAS' && hit.childElementCount <= 3 ? hit.textContent : '') ||
                '';
              return {
                cursor: cs?.cursor || 'default',
                isCanvas: hit.tagName === 'CANVAS' || Boolean(hit.closest('canvas')),
                hitTag: hit.tagName.toLowerCase(),
                hitLabel: String(lbl || '').replace(/\s+/g, ' ').trim().slice(0, 60),
              };
            },
            { px: cx, py: cy }
          )
          .catch(() => ({ cursor: 'default', isCanvas: false, hitTag: '', hitLabel: '' })),
        readQuickDomSig(page),
        captureClipPng(page, clip),
      ]);

      const diff = computePngPixelDiff(prePng, postPng);
      const tooltipAppeared = diff.diffRatio >= 0.0015 || postDomSig !== preDomSig;
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        x: cx,
        y: cy,
        cursor: probe.cursor,
        isCanvas: probe.isCanvas,
        hitTag: probe.hitTag,
        hitLabel: probe.hitLabel,
        tooltipAppeared,
        canvasDiffRatio: diff.diffRatio,
        message: `Hovered at (${cx}, ${cy}): cursor=${probe.cursor}, visualChanged=${tooltipAppeared ? 'YES' : 'no'}${probe.hitLabel ? `, over="${probe.hitLabel}"` : ''}`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, x: cx, y: cy, message: `Hover error: ${err.message}`, state };
    }
  });
}
