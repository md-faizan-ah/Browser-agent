export function registerBrowserPortalDiscovery(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.discoverModalsAndPortals = (
    docVw: number,
    docVh: number,
    isMain: boolean,
    body: HTMLElement | null
  ) => {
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

    // Fallback detection for React/CSS-in-JS blocking modals lacking role="dialog" / aria-modal="true"
    if (isMain && !activeModalEl && body) {
      const modalProbeRoots: HTMLElement[] = [];
      const bodyKids = body.children;
      const visualBodyKids: HTMLElement[] = [];
      for (let bi = bodyKids.length - 1; bi >= 0 && visualBodyKids.length < 28; bi--) {
        const bk = bodyKids[bi] as HTMLElement;
        if (!bk || bk.nodeType !== 1) continue;
        const bTag = bk.tagName;
        if (bTag === 'SCRIPT' || bTag === 'STYLE' || bTag === 'NOSCRIPT' || bTag === 'LINK' || bTag === 'META' || bTag === 'TEMPLATE') {
          continue;
        }
        visualBodyKids.push(bk);
      }
      visualBodyKids.reverse();
      for (let vi = 0; vi < visualBodyKids.length; vi++) {
        const bk = visualBodyKids[vi];
        modalProbeRoots.push(bk);
        if (/^(?:root|app|__next|__nuxt)$/i.test(bk.id || '') || bk.children.length <= 4) {
          for (let si = 0; si < bk.children.length && si < 12; si++) {
            const sk = bk.children[si] as HTMLElement;
            if (sk && sk.nodeType === 1) modalProbeRoots.push(sk);
          }
        }
      }
      const seenModalProbe = new Set<HTMLElement>();
      for (let mi = modalProbeRoots.length - 1; mi >= 0; mi--) {
        const cand = modalProbeRoots[mi];
        if (seenModalProbe.has(cand)) continue;
        seenModalProbe.add(cand);
        const cTag = cand.tagName;
        if (!cTag || cTag === 'SCRIPT' || cTag === 'STYLE' || cTag === 'NOSCRIPT' || cTag === 'HEADER' || cTag === 'NAV' || cTag === 'MAIN' || cTag === 'FOOTER') {
          continue;
        }
        if (cand.closest && cand.closest('[aria-hidden="true"], [inert]')) continue;
        const ccs = window.getComputedStyle(cand);
        if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden' || Number(ccs.opacity) <= 0 || ccs.pointerEvents === 'none') continue;
        const zNum = parseInt(ccs.zIndex || '0', 10);
        if (ccs.position !== 'fixed' && !(ccs.position === 'absolute' && Number.isFinite(zNum) && zNum >= 500)) continue;
        const cr = cand.getBoundingClientRect();
        const isFullViewportLayer = cr.width >= docVw * 0.85 && cr.height >= docVh * 0.85 && cr.left <= docVw * 0.1 && cr.top <= docVh * 0.1;
        let dialogBox: HTMLElement | null = null;
        if (isFullViewportLayer) {
          const bgStr = (ccs.backgroundColor || '').replace(/\s+/g, '');
          const bgMatch = bgStr.match(/rgba\(\d+,\d+,\d+,([0-9.]+)\)/);
          const bgAlpha = bgMatch ? parseFloat(bgMatch[1]) : (bgStr && bgStr !== 'transparent' ? 1 : 0);
          const looksDimmed = (bgAlpha >= 0.12 && bgAlpha <= 0.96) || Boolean(ccs.backdropFilter && ccs.backdropFilter !== 'none');
          const subList = cand.querySelectorAll(':scope > div, :scope > section, :scope > div > div');
          for (let si = 0; si < subList.length && si < 16; si++) {
            const sub = subList[si] as HTMLElement;
            const scs = window.getComputedStyle(sub);
            if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
            const sr = sub.getBoundingClientRect();
            if (sr.width >= 240 && sr.width <= docVw * 0.88 && sr.height >= 140 && sr.height <= docVh * 0.92) {
              const subCtrls = sub.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="textbox"]').length;
              if (subCtrls >= 2 && (looksDimmed || sub.querySelector('input:not([type="hidden"]), textarea'))) {
                dialogBox = sub;
                break;
              }
            }
          }
          if (!dialogBox) continue;
        } else if (
          Number.isFinite(zNum) &&
          zNum >= 500 &&
          cr.width >= 240 &&
          cr.width <= docVw * 0.88 &&
          cr.height >= 160 &&
          cr.height <= docVh * 0.92 &&
          cr.top >= 24 &&
          cr.left < docVw * 0.65 &&
          cr.right > docVw * 0.35 &&
          cr.top < docVh * 0.65 &&
          cr.bottom > docVh * 0.35
        ) {
          const boxCtrls = cand.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="textbox"]').length;
          if (boxCtrls >= 2 && cand.querySelector('input:not([type="hidden"]), textarea, [role="textbox"]')) {
            dialogBox = cand;
          }
        }
        if (dialogBox) {
          const dr = dialogBox.getBoundingClientRect();
          const centerHit = document.elementFromPoint(Math.round(docVw / 2), Math.round(docVh / 2));
          const centerBlocked = Boolean(centerHit && (centerHit === cand || cand.contains(centerHit)));
          if (isFullViewportLayer || centerBlocked) {
            activeModalEl = dialogBox;
            activeModalRect = dr;
            activeModalArea = dr.width * dr.height;
            isBlockingModal = true;
            break;
          }
        }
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

    const walkRoots: Array<any> = [];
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
    const inlineFieldPopupSet = new Set<Element>();
    let inlinePopupHints = 0;

    fn.isInlineFieldPopup = (pel: HTMLElement): boolean => {
      const role = (pel.getAttribute('role') || '').toLowerCase();
      if (role !== 'listbox' && role !== 'menu') return false;
      const FIELD_OWNER_SEL =
        'input:not([type="hidden"]), textarea, select, [role="combobox"], [role="searchbox"], [role="textbox"], [aria-haspopup], [aria-expanded], [aria-controls], [aria-owns]';
      let anc: HTMLElement | null = pel.parentElement;
      for (let up = 0; up < 4 && anc && anc !== body && anc !== document.documentElement; up++, anc = anc.parentElement) {
        const aTag = anc.tagName;
        if (aTag === 'MAIN' || aTag === 'HEADER' || aTag === 'NAV' || aTag === 'FOOTER' || aTag === 'ASIDE' || aTag === 'SECTION') {
          break;
        }
        const ar = anc.getBoundingClientRect();
        const ctrls = anc.querySelectorAll(FIELD_OWNER_SEL);
        const extCtrls: HTMLElement[] = [];
        for (let ci = 0; ci < ctrls.length; ci++) {
          const c = ctrls[ci] as HTMLElement;
          if (!pel.contains(c)) extCtrls.push(c);
        }
        if (extCtrls.length === 0) continue;
        const pelId = pel.id || '';
        const hasDirectMatch = extCtrls.some(
          (c) =>
            c === deepActiveEl ||
            c.getAttribute('aria-expanded') === 'true' ||
            (pelId &&
              ((c.getAttribute('aria-controls') || '').split(/\s+/).includes(pelId) ||
                (c.getAttribute('aria-owns') || '').split(/\s+/).includes(pelId)))
        );
        if (up === 0 || hasDirectMatch || (extCtrls.length <= 2 && ar.width <= docVw * 0.85 && ar.height <= Math.max(520, docVh * 0.72))) {
          return true;
        }
      }
      return false;
    };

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
      if (isRoleMenu && fn.isInlineFieldPopup(pel)) {
        seenPortalCandidate.add(pel);
        inlineFieldPopupSet.add(pel);
        inlinePopupHints++;
        return;
      }
      const pelRole = (pel.getAttribute('role') || '').toLowerCase();
      if (
        pelRole === 'dialog' &&
        pel.tagName !== 'DIALOG' &&
        pel.getAttribute('aria-modal') !== 'true'
      ) {
        const ownZ = parseInt(pcs.zIndex || '0', 10);
        let isFloatingDialogLayer =
          pcs.position === 'fixed' ||
          (pcs.position === 'absolute' && (pel.parentElement === body || (Number.isFinite(ownZ) && ownZ >= 10)));
        if (!isFloatingDialogLayer) {
          let pAnc = pel.parentElement;
          for (let up = 0; up < 3 && pAnc && pAnc !== body && pAnc !== document.documentElement; up++, pAnc = pAnc.parentElement) {
            const pAncCs = window.getComputedStyle(pAnc);
            if (!pAncCs) continue;
            const pAncZ = parseInt(pAncCs.zIndex || '0', 10);
            if (
              pAncCs.position === 'fixed' ||
              (pAncCs.position === 'absolute' && Number.isFinite(pAncZ) && pAncZ >= 10)
            ) {
              isFloatingDialogLayer = true;
              break;
            }
          }
        }
        if (!isFloatingDialogLayer) return;
      }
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
        fn.tryQueuePortalCandidate(child, true);
      }
    }

    // Sort ascending by z-index so dfsStack.pop() walks highest-z floating overlays VERY FIRST
    candidatePortalEls.sort((a, b) => a.z - b.z);
    const extraPortalRoots: HTMLElement[] = [];
    let portalOverlayHints = inlinePopupHints;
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

    // For detached body-level popups (e.g. Radix/FloatingUI/MUI listboxes) that have an unambiguous owning
    // input/combobox/trigger inside body, attach them under that owner instead of hoisting them to line 1.
    const attachedPortalsByOwner = new Map<HTMLElement, HTMLElement[]>();
    fn.isValidDetachedOwner = (pel: HTMLElement, cand: Element | null): boolean => {
      if (!cand || cand === body || cand === document.documentElement) return false;
      if (!body || !body.contains(cand) || pel.contains(cand)) return false;
      if (activeModalEl && activeModalEl.contains(cand)) return false;
      if (cand.closest && cand.closest('[aria-hidden="true"], [inert]')) return false;
      const cr = cand.getBoundingClientRect();
      return cr.width >= 8 && cr.height >= 8 && cr.bottom > 0 && cr.top < docVh && cr.right > 0 && cr.left < docVw;
    };

    fn.findDetachedPortalOwner = (pel: HTMLElement): HTMLElement | null => {
      if (!body || isBlockingModal) return null;
      const pelRole = (pel.getAttribute('role') || '').toLowerCase();
      if (pel.tagName === 'DIALOG' || pelRole === 'dialog' || pelRole === 'alertdialog' || pel.getAttribute('aria-modal') === 'true') {
        return null;
      }
      const pr = pel.getBoundingClientRect();
      if (pr.width >= docVw * 0.85 && pr.height >= docVh * 0.85) return null;

      // 1. Explicit aria-controls / aria-owns linkage
      const ids: string[] = [];
      if (pel.id) ids.push(pel.id);
      const innerPopup = pel.querySelector('[role="listbox"][id], [role="menu"][id]') as HTMLElement | null;
      if (innerPopup?.id && !ids.includes(innerPopup.id)) ids.push(innerPopup.id);
      for (const pid of ids) {
        try {
          const escId = CSS.escape(pid);
          const linked = document.querySelectorAll(`[aria-controls~="${escId}"], [aria-owns~="${escId}"]`);
          for (let li = 0; li < linked.length; li++) {
            const cand = linked[li] as HTMLElement;
            if (fn.isValidDetachedOwner(pel, cand)) return cand;
          }
        } catch {}
      }

      const isPopupControlHost = pelRole === 'listbox' || pelRole === 'menu' || Boolean(pel.querySelector('[role="listbox"], [role="menu"]'));
      const hasInteractivePortalKids = Boolean(pel.querySelector(INTERACTIVE_PORTAL_CHILD_SEL));

      // 2. Focused combobox/input/expanded trigger outside the popup
      if (deepActiveEl && fn.isValidDetachedOwner(pel, deepActiveEl)) {
        const activeHtml = deepActiveEl as HTMLElement;
        const dTag = activeHtml.tagName;
        const dRole = (activeHtml.getAttribute('role') || '').toLowerCase();
        const activeExpanded = activeHtml.getAttribute('aria-expanded') === 'true';
        if (
          activeExpanded ||
          (isPopupControlHost &&
            (dTag === 'INPUT' ||
              dTag === 'TEXTAREA' ||
              dTag === 'SELECT' ||
              dRole === 'combobox' ||
              dRole === 'textbox' ||
              dRole === 'searchbox' ||
              activeHtml.isContentEditable))
        ) {
          return activeHtml;
        }
      }

      if (!isPopupControlHost && !hasInteractivePortalKids) return null;

      // 3. Visible expanded trigger(s) in body (exact ARIA popup hosts can match uniquely; generic popovers require proximity or label match)
      const expanded = document.querySelectorAll('[aria-expanded="true"], [role="combobox"][aria-expanded="true"]');
      const validExpanded: HTMLElement[] = [];
      for (let ei = 0; ei < expanded.length; ei++) {
        const cand = expanded[ei] as HTMLElement;
        if (fn.isValidDetachedOwner(pel, cand)) validExpanded.push(cand);
      }
      const pelLabelNorm = (pel.getAttribute('aria-label') || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      if (isPopupControlHost && validExpanded.length === 1) {
        return validExpanded[0];
      }
      if (validExpanded.length >= 1) {
        let bestCand: HTMLElement | null = null;
        let bestScore = -1;
        for (let vi = 0; vi < validExpanded.length; vi++) {
          const cand = validExpanded[vi];
          const cr = cand.getBoundingClientRect();
          const vertAligned = pr.top >= cr.top - 48 && pr.top <= cr.bottom + 140;
          const horizOverlap = Math.min(pr.right, cr.right + 280) - Math.max(pr.left, cr.left - 280) >= -20;
          const trigLbl = (cand.getAttribute('aria-label') || cand.textContent || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
          const labelMatches =
            pelLabelNorm.length >= 3 &&
            trigLbl.length >= 3 &&
            (pelLabelNorm === trigLbl || pelLabelNorm.includes(trigLbl) || trigLbl.includes(pelLabelNorm));
          if (!labelMatches && (!vertAligned || !horizOverlap)) continue;
          if (!isPopupControlHost && pelRole === 'button' && !labelMatches) continue;
          const dx = Math.max(0, cr.left - pr.right, pr.left - cr.right);
          const dy = Math.max(0, cr.top - cr.bottom, cr.top - pr.bottom);
          const score = (labelMatches ? 1000 : 0) + Math.max(0, 500 - (dx + dy));
          if (score > bestScore) {
            bestScore = score;
            bestCand = cand;
          }
        }
        if (bestCand) return bestCand;
      }
      return null;
    };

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
        inTextBlock: false,
        inNavChrome: false,
        skipUi: false,
        inChrome: false,
        inHoverReveal: false,
        hasInteractiveAncestor: false,
      });
    }

    const floatingPortalSet = new Set<Element>();
    for (let ep = 0; ep < extraPortalRoots.length; ep++) {
      const pel = extraPortalRoots[ep];
      floatingPortalSet.add(pel);
      const ownerEl = fn.findDetachedPortalOwner(pel);
      if (ownerEl) {
        const list = attachedPortalsByOwner.get(ownerEl) || [];
        list.push(pel);
        attachedPortalsByOwner.set(ownerEl, list);
        continue;
      }
      walkRoots.push({
        node: pel,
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
        inTextBlock: false,
        inNavChrome: false,
        skipUi: false,
        inChrome: false,
        inHoverReveal: false,
        hasInteractiveAncestor: false,
      });
    }

    // Attach non-portal same-document aria-controls / aria-owns panels opened by visible [aria-expanded="true"] triggers
    if (body && (!activeModalEl || !isBlockingModal)) {
      const expTriggers = document.querySelectorAll('[aria-expanded="true"][aria-controls], [aria-expanded="true"][aria-owns]');
      for (let ei = 0; ei < expTriggers.length; ei++) {
        const ownerEl = expTriggers[ei] as HTMLElement;
        if (!body.contains(ownerEl)) continue;
        if (activeModalEl && activeModalEl.contains(ownerEl)) continue;
        if (ownerEl.closest && ownerEl.closest('[aria-hidden="true"], [inert]')) continue;
        const or = ownerEl.getBoundingClientRect();
        if (or.width < 8 || or.height < 8 || or.bottom <= 0 || or.top >= docVh || or.right <= 0 || or.left >= docVw) continue;
        const idRaw = `${ownerEl.getAttribute('aria-controls') || ''} ${ownerEl.getAttribute('aria-owns') || ''}`.trim();
        if (!idRaw) continue;
        const targetIds = idRaw.split(/\s+/);
        for (let ti = 0; ti < targetIds.length; ti++) {
          const tid = targetIds[ti];
          if (!tid) continue;
          const targetEl = document.getElementById(tid) as HTMLElement | null;
          if (!targetEl || targetEl === ownerEl || targetEl.tagName === 'IFRAME') continue;
          if (!body.contains(targetEl) || ownerEl.contains(targetEl) || targetEl.contains(ownerEl)) continue;
          if (portalRootSet.has(targetEl)) continue;
          if (targetEl.closest && targetEl.closest('[aria-hidden="true"], [inert]')) continue;
          const tcs = window.getComputedStyle(targetEl);
          if (!tcs || tcs.display === 'none' || tcs.visibility === 'hidden' || Number(tcs.opacity) <= 0) continue;
          const tr = targetEl.getBoundingClientRect();
          if (tr.width < 16 || tr.height < 12 || tr.bottom <= 0 || tr.top >= docVh || tr.right <= 0 || tr.left >= docVw) continue;
          if (tr.width >= docVw * 0.92 && tr.height >= docVh * 0.92) continue;
          const hasPanelContent =
            ((targetEl.textContent || '').trim().length > 0) ||
            Boolean(targetEl.querySelector('a[href], button, input, select, textarea, [role]'));
          if (!hasPanelContent) continue;
          portalRootSet.add(targetEl);
          const list = attachedPortalsByOwner.get(ownerEl) || [];
          list.push(targetEl);
          attachedPortalsByOwner.set(ownerEl, list);
        }
      }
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
        inTextBlock: false,
        inNavChrome: false,
        skipUi: false,
        inChrome: false,
        inHoverReveal: false,
        hasInteractiveAncestor: false,
      });
    }

    return {
      activeModalEl,
      isBlockingModal,
      deepActiveEl,
      walkRoots,
      portalRootSet,
      floatingPortalSet,
      inlineFieldPopupSet,
      extraPortalRoots,
      attachedPortalsByOwner,
      portalOverlayHints,
    };
  };
}
