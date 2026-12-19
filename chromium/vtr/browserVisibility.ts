export function registerBrowserVisibility(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.hasOpaquePaintSurface = (el: Element): boolean => {
    const ctx = fn._ctx;
    if (ctx && ctx.opaqueCache.has(el)) return ctx.opaqueCache.get(el);
    const cs = ctx ? fn.getCs(el) : window.getComputedStyle(el);
    let opaque = false;
    if (cs && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05) {
      const ptrNone = cs.pointerEvents === 'none';
      const bg = (cs.backgroundColor || '').trim().toLowerCase();
      if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
        const m = bg.match(/rgba\([^)]*,\s*([0-9.]+)\s*\)/);
        const alpha = m ? parseFloat(m[1]) : 1;
        if (ptrNone ? alpha >= 0.75 : alpha > 0.12) opaque = true;
      }
      if (!opaque && !ptrNone && cs.backdropFilter && cs.backdropFilter !== 'none') opaque = true;
      if (!opaque && !ptrNone && cs.backgroundImage && cs.backgroundImage !== 'none') opaque = true;
    }
    if (ctx) ctx.opaqueCache.set(el, opaque);
    return opaque;
  };

  fn.isElementUnoccluded = (
    el: HTMLElement,
    r: DOMRect,
    cT: number,
    cB: number,
    cL: number,
    cR: number,
    allowHoverFallthrough = false,
    inOverlayCtx = false,
    docVw = 1280,
    docVh = 800,
    isMain = true,
    fOffX = 0,
    fOffY = 0,
    vw = 1280,
    vh = 800,
    body: HTMLElement | null = document.body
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
    const probePts: Array<[number, number]> =
      visW < 24 && visH < 24
        ? [[lcX, lcY]]
        : [
            [lcX, lcY],
            [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))), lcY],
            [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))), lcY],
            [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.25)))],
            [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.75)))],
          ];
    const rootNode = el.getRootNode ? (el.getRootNode() as Document | ShadowRoot) : document;
    const shadowHost: Element | null =
      rootNode && (rootNode as ShadowRoot).host ? (rootNode as ShadowRoot).host : null;
    const elArea = Math.max(1, r.width * r.height);
    const UNIFIED_OVERLAY_SEL =
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], ' +
      '.notion-overlay-container, [data-radix-popper-content-wrapper], [data-radix-menu-content], ' +
      '[data-floating-ui-portal], [data-popper-placement], .atlaskit-portal, .atlaskit-portal-container, [data-ds--portal], ' +
      '.MuiPopover-root, .MuiMenu-root, .ant-popover, .ant-dropdown, .ant-select-dropdown, .tippy-box';

    const ctx = fn._ctx;
    for (let s = 0; s < probePts.length; s++) {
      const sx = probePts[s][0];
      const sy = probePts[s][1];

      // Inspect Blink's exact front-to-back paint stack when available (memoized per coordinate per walk)
      let paintStack: Element[] | null = null;
      const useDocStack = !(rootNode && (rootNode as ShadowRoot).host && typeof (rootNode as ShadowRoot).elementsFromPoint === 'function');
      const ptKey = useDocStack && ctx ? `${sx},${sy}` : '';
      if (ptKey && ctx.pointStackCache.has(ptKey)) {
        paintStack = ctx.pointStackCache.get(ptKey);
      } else {
        try {
          if (ctx) ctx.hitTests++;
          paintStack = useDocStack
            ? document.elementsFromPoint(sx, sy)
            : (rootNode as ShadowRoot).elementsFromPoint(sx, sy);
          if (ptKey && paintStack) ctx.pointStackCache.set(ptKey, paintStack);
        } catch {}
      }

      let hit: Element | null = paintStack && paintStack.length > 0 ? paintStack[0] : null;
      if (!hit) {
        try {
          if (ctx) ctx.hitTests++;
          hit =
            (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
              ? (rootNode as ShadowRoot).elementFromPoint(sx, sy)
              : null) || document.elementFromPoint(sx, sy);
        } catch {}
      }
      if (!hit) continue;

      // Reject if an opaque painted layer (fixed navbar, backdrop, sticky bar) sits strictly above `el`
      let blockedByUpperPaintLayer = false;
      if (paintStack && paintStack.length > 1 && !allowHoverFallthrough) {
        for (let pi = 0; pi < paintStack.length; pi++) {
          const pEl = paintStack[pi];
          if (
            pEl === el ||
            el.contains(pEl) ||
            pEl.contains(el) ||
            (shadowHost && (pEl === shadowHost || pEl.contains(shadowHost)))
          ) {
            break;
          }
          if (pEl === body || pEl === document.documentElement) continue;
          const pLbl = pEl.tagName === 'LABEL' ? (pEl as HTMLLabelElement) : null;
          if (pLbl && (pLbl.control === el || (el.id && pLbl.getAttribute('for') === el.id))) break;
          if (el.parentElement && el.parentElement.contains(pEl)) {
            const pCs = ctx ? fn.getCs(pEl) : window.getComputedStyle(pEl);
            if (pCs.position !== 'fixed' && pCs.position !== 'sticky') continue;
          }
          if (fn.hasOpaquePaintSurface(pEl)) {
            blockedByUpperPaintLayer = true;
            break;
          }
        }
      }
      if (blockedByUpperPaintLayer) continue;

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
          const hr = ctx ? fn.getRect(hit) : hit.getBoundingClientRect();
          ok =
            (hr.width * hr.height <= elArea * 2.8 && hr.width <= r.width * 2.0 + 28 && hr.height <= r.height * 2.0 + 28) ||
            (inOverlayCtx && hr.height <= 90 && hr.width <= 560);
        }
      } else if (el.parentElement && el.parentElement.contains(hit)) {
        if (allowHoverFallthrough) {
          ok = true;
        } else {
          const pr = ctx ? fn.getRect(el.parentElement) : el.parentElement.getBoundingClientRect();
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
              const ar = ctx ? fn.getRect(anc) : anc.getBoundingClientRect();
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

  fn.isTextOrHeadingVisibleOnScreen = (
    el: HTMLElement,
    r: DOMRect,
    cT: number,
    cB: number,
    cL: number,
    cR: number,
    docVw: number,
    docVh: number,
    body: HTMLElement | null
  ): boolean => {
    const visL = Math.max(0, cL, r.left);
    const visR = Math.min(docVw, cR, r.right);
    const visT = Math.max(0, cT, r.top);
    const visB = Math.min(docVh, cB, r.bottom);
    if (visR - visL < 4 || visB - visT < 4) return false;

    const ctx = fn._ctx;
    if (ctx && ctx.textVisCache.has(el)) return ctx.textVisCache.get(el);

    const rootNode = el.getRootNode ? el.getRootNode() : document;
    const shadowHost: Element | null =
      rootNode && (rootNode as ShadowRoot).host ? (rootNode as ShadowRoot).host : null;

    // Fast paint-stack check against fixed bars / overlays covering this text box (1 point for compact text)
    const cx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
    const cy = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
    const pts: Array<[number, number]> =
      visR - visL < 180 && visB - visT < 60
        ? [[cx, cy]]
        : [
            [cx, cy],
            [Math.max(1, Math.min(docVw - 1, Math.round(visL + Math.min(24, (visR - visL) * 0.25)))), Math.max(1, Math.min(docVh - 1, Math.round(visT + (visB - visT) * 0.5)))],
            [Math.max(1, Math.min(docVw - 1, Math.round(visR - Math.min(24, (visR - visL) * 0.25)))), Math.max(1, Math.min(docVh - 1, Math.round(visT + (visB - visT) * 0.5)))],
          ];
    for (let pi = 0; pi < pts.length; pi++) {
      let stack: Element[] | null = null;
      const ptKey = ctx ? `${pts[pi][0]},${pts[pi][1]}` : '';
      if (ptKey && ctx.pointStackCache.has(ptKey)) {
        stack = ctx.pointStackCache.get(ptKey);
      } else {
        try {
          if (ctx) ctx.hitTests++;
          stack = document.elementsFromPoint(pts[pi][0], pts[pi][1]);
          if (ptKey && stack) ctx.pointStackCache.set(ptKey, stack);
        } catch {}
      }
      if (!stack || stack.length === 0) {
        if (ctx) ctx.textVisCache.set(el, true);
        return true;
      }
      let blocked = false;
      for (let si = 0; si < stack.length; si++) {
        const sEl = stack[si];
        if (
          sEl === el ||
          el.contains(sEl) ||
          sEl.contains(el) ||
          (shadowHost && (sEl === shadowHost || sEl.contains(shadowHost)))
        ) {
          if (ctx) ctx.textVisCache.set(el, true);
          return true;
        }
        if (sEl === body || sEl === document.documentElement) continue;
        if (fn.hasOpaquePaintSurface(sEl)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        if (ctx) ctx.textVisCache.set(el, true);
        return true;
      }
    }
    if (ctx) ctx.textVisCache.set(el, false);
    return false;
  };

  fn.probeScrollablePane = (
    el: HTMLElement,
    r: DOMRect,
    nInModal: boolean,
    docVw: number,
    docVh: number,
    isMain: boolean,
    fOffX: number,
    fOffY: number
  ) => {
    const PANE_LOC_OFFSETS = [
      [0.5, 0.5],
      [0.5, 0.3],
      [0.5, 0.72],
      [0.28, 0.5],
      [0.72, 0.5],
    ];
    if (r.width < 110 || r.height < 75) return null;
    const visL = Math.max(0, r.left);
    const visR = Math.min(docVw, r.right);
    const visT = Math.max(0, r.top);
    const visB = Math.min(docVh, r.bottom);
    if (visR - visL < 100 || visB - visT < 60) return null;

    let safeX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
    let safeY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
    let foundUnoccluded = false;
    const elRoot = el.getRootNode ? el.getRootNode() : document;
    const ctx = fn._ctx;
    for (let c = 0; c < PANE_LOC_OFFSETS.length; c++) {
      const tx = Math.max(1, Math.min(docVw - 1, Math.round(visL + (visR - visL) * PANE_LOC_OFFSETS[c][0])));
      const ty = Math.max(1, Math.min(docVh - 1, Math.round(visT + (visB - visT) * PANE_LOC_OFFSETS[c][1])));
      const ptKey = ctx ? `${tx},${ty}` : '';
      let hit: Element | null = null;
      if (ptKey && ctx.pointStackCache.has(ptKey)) {
        const cachedStack = ctx.pointStackCache.get(ptKey);
        hit = cachedStack && cachedStack.length > 0 ? cachedStack[0] : null;
      } else {
        if (ctx) ctx.hitTests++;
        hit = document.elementFromPoint(tx, ty);
      }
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
      const sKey = ctx ? `${safeX},${safeY}` : '';
      let topHit: Element | null = null;
      if (sKey && ctx.pointStackCache.has(sKey)) {
        const cachedStack = ctx.pointStackCache.get(sKey);
        topHit = cachedStack && cachedStack.length > 0 ? cachedStack[0] : null;
      } else {
        if (ctx) ctx.hitTests++;
        topHit = document.elementFromPoint(safeX, safeY);
      }
      foundUnoccluded = Boolean(!topHit || el.contains(topHit) || topHit === el);
    }
    if (!foundUnoccluded) return null;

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

    return {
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
  };
}
