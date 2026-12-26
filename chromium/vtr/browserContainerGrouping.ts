export function registerBrowserContainerGrouping(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.getVisibleLayoutKids = (el: HTMLElement): HTMLElement[] => {
    const ctx = fn._ctx;
    if (ctx && ctx.visibleKidsCache.has(el)) return ctx.visibleKidsCache.get(el);
    const out: HTMLElement[] = [];
    const kids = el.children;
    for (let i = 0; i < kids.length && i < 24; i++) {
      const k = kids[i] as HTMLElement;
      const kt = k.tagName;
      if (!kt || kt === 'SCRIPT' || kt === 'STYLE' || kt === 'NOSCRIPT' || kt === 'BR' || kt === 'HR') continue;
      const kcs = ctx ? fn.getCs(k) : window.getComputedStyle(k);
      if (!kcs || kcs.display === 'none' || kcs.visibility === 'hidden' || Number(kcs.opacity) <= 0) continue;
      const kr = ctx ? fn.getRect(k) : k.getBoundingClientRect();
      if (kr.width < 2 || kr.height < 2) continue;
      out.push(k);
    }
    if (ctx) ctx.visibleKidsCache.set(el, out);
    return out;
  };

  fn.isHorizontalRowLayout = (el: HTMLElement, rr: DOMRect): boolean => {
    if (rr.height > 125) return false;
    const ctx = fn._ctx;
    const kids = fn.getVisibleLayoutKids(el);
    if (kids.length < 2) return false;
    let minTop = Infinity;
    let maxTop = -Infinity;
    let maxBottom = -Infinity;
    let minLeft = Infinity;
    let maxRight = -Infinity;
    let prevRight = -Infinity;
    let sideBySideCount = 0;
    const rects: DOMRect[] = [];
    for (let i = 0; i < kids.length; i++) {
      const kr = ctx ? fn.getRect(kids[i]) : kids[i].getBoundingClientRect();
      rects.push(kr);
      if (kr.top < minTop) minTop = kr.top;
      if (kr.top > maxTop) maxTop = kr.top;
      if (kr.bottom > maxBottom) maxBottom = kr.bottom;
      if (kr.left < minLeft) minLeft = kr.left;
      if (kr.right > maxRight) maxRight = kr.right;
    }
    rects.sort((a, b) => a.left - b.left);
    for (let i = 0; i < rects.length; i++) {
      if (i === 0 || rects[i].left >= prevRight - 10) {
        sideBySideCount++;
      }
      if (rects[i].right > prevRight) prevRight = rects[i].right;
    }
    return (
      sideBySideCount >= 2 &&
      maxTop - minTop <= 28 &&
      maxBottom - minTop <= Math.max(96, rr.height + 6) &&
      maxRight - minLeft > (maxBottom - minTop) * 1.15
    );
  };

  fn.hasVisualCardSurface = (el: HTMLElement, rr: DOMRect, docVw: number): boolean => {
    const ctx = fn._ctx;
    if (ctx && ctx.cardSurfaceCache.has(el)) return ctx.cardSurfaceCache.get(el);
    const cs = ctx ? fn.getCs(el) : window.getComputedStyle(el);
    let result = false;
    if (cs) {
      const bt = parseFloat(cs.borderTopWidth || '0') || 0;
      const br = parseFloat(cs.borderRightWidth || '0') || 0;
      const bb = parseFloat(cs.borderBottomWidth || '0') || 0;
      const bl = parseFloat(cs.borderLeftWidth || '0') || 0;
      const hasAllSidesBorder = bt >= 1 && br >= 1 && bb >= 1 && bl >= 1 && cs.borderTopColor !== 'rgba(0, 0, 0, 0)' && cs.borderTopColor !== 'transparent';
      if (hasAllSidesBorder || (cs.boxShadow && cs.boxShadow !== 'none')) {
        result = true;
      } else if (rr.width < docVw * 0.82 && rr.height >= 64) {
        const bg = (cs.backgroundColor || '').trim().toLowerCase();
        if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
          const pCs = el.parentElement ? (ctx ? fn.getCs(el.parentElement) : window.getComputedStyle(el.parentElement)) : null;
          const pBg = pCs ? (pCs.backgroundColor || '').trim().toLowerCase() : '';
          if (bg !== pBg) result = true;
        }
      }
    }
    if (ctx) ctx.cardSurfaceCache.set(el, result);
    return result;
  };

  fn.getControlTextRatio = (el: HTMLElement): { totalLen: number; ctrlLen: number; ratio: number } => {
    const totalLen = (el.textContent || '').replace(/\s+/g, ' ').trim().length;
    if (totalLen === 0) return { totalLen: 0, ctrlLen: 0, ratio: 1 };
    const ctrls = el.querySelectorAll(
      'a, button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="tab"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"]'
    );
    let ctrlLen = 0;
    const counted: HTMLElement[] = [];
    for (let i = 0; i < ctrls.length && i < 40; i++) {
      const c = ctrls[i] as HTMLElement;
      let nested = false;
      for (let j = 0; j < counted.length; j++) {
        if (counted[j].contains(c)) {
          nested = true;
          break;
        }
      }
      if (nested) continue;
      counted.push(c);
      ctrlLen += (c.textContent || '').replace(/\s+/g, ' ').trim().length;
    }
    return { totalLen, ctrlLen, ratio: Math.min(1, ctrlLen / totalLen) };
  };

  fn.extractStaticContainerTitle = (el: HTMLElement, kind: string): string => {
    const rawAria = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 85);
    if (rawAria && !/^(?:card|item|section|container|widget|list|group|panel)$/i.test(rawAria)) {
      return rawAria;
    }

    const rr = el.getBoundingClientRect();
    const headings = el.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]');
    for (let hi = 0; hi < headings.length && hi < 6; hi++) {
      const hEl = headings[hi] as HTMLElement;
      if (hEl.closest && hEl.closest('button, [role="button"], [role="tab"], [role="option"], [role="menuitem"]')) continue;
      const hr = hEl.getBoundingClientRect();
      if (hr.width < 4 || hr.height < 4) continue;
      if (rr.height > 180 && hr.top > rr.top + Math.max(140, rr.height * 0.55)) continue;
      const ht = fn.sanitize(hEl.textContent || '', 85);
      if (ht && ht.length >= 2) return ht;
    }

    const titleCands = el.querySelectorAll('[class*="title" i], [class*="name" i], [class*="author" i], [class*="heading" i], strong, b, a[href]');
    const ctrlTotal = el.querySelectorAll('a[href], button, [role="button"], [role="tab"]').length;
    for (let ti = 0; ti < titleCands.length && ti < 16; ti++) {
      const tc = titleCands[ti] as HTMLElement;
      if (tc.closest && tc.closest('button, input, select, textarea, [role="button"], [role="tab"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"]')) {
        continue;
      }
      if (tc.closest && tc.closest('label')?.querySelector('input[type="checkbox"], input[type="radio"]')) {
        continue;
      }
      if (tc.tagName === 'A') {
        if (kind === 'comment' || kind === 'reply') {
          const aTxt = fn.sanitize(tc.textContent || '', 85);
          if (aTxt && aTxt.length >= 2) return aTxt;
        }
        const tr = tc.getBoundingClientRect();
        const isNearTop = tr.top <= rr.top + 80;
        const looksLikeTitleLink = ctrlTotal <= 2 || Boolean(tc.querySelector('h1, h2, h3, h4, strong, b')) || tr.height >= 22;
        if (!isNearTop || !looksLikeTitleLink) continue;
      }
      const tt = fn.sanitize(tc.textContent || '', 85);
      if (
        tt &&
        tt.length >= 2 &&
        !/^(?:[₹$€£+\-\d.,%\s]+|new|hot|sale|save|save\s+more|off|beta|pro|free|ad|sponsored|popular)$/i.test(tt) &&
        !(tt === tt.toUpperCase() && tt.length <= 16 && /[A-Z]/.test(tt) && !/\s/.test(tt))
      ) {
        return tt;
      }
    }

    // Iterative static text fallback: never steal text inside interactive controls, badges, or long disclaimer sentences
    const stack: Node[] = [];
    for (let c = el.childNodes.length - 1; c >= 0; c--) {
      stack.push(el.childNodes[c]);
    }
    let steps = 0;
    while (stack.length > 0 && steps < 180) {
      steps++;
      const n = stack.pop()!;
      if (n.nodeType === 3) {
        const st = fn.sanitize(n.nodeValue || '', 85);
        if (
          st.length >= 2 &&
          st.length <= 64 &&
          !/^[\s|/\-•·›»<>:;,.()\[\]{}—–₹$€£%0-9]+$/.test(st) &&
          !/^(?:new|hot|sale|save|save\s+more|off|beta|pro|free|ad|sponsored|popular|select\s+to\s+avail\s+benefits)$/i.test(st) &&
          !(st === st.toUpperCase() && st.length <= 16 && /[A-Z]/.test(st))
        ) {
          const wordCount = st.split(/\s+/).length;
          if (wordCount <= 8 && !/[.!?]$/.test(st)) {
            return st;
          }
        }
        continue;
      }
      if (n.nodeType !== 1) continue;
      const ce = n as HTMLElement;
      const ct = ce.tagName;
      if (!ct || ct === 'SCRIPT' || ct === 'STYLE' || ct === 'NOSCRIPT' || ct === 'SVG' || ct === 'BUTTON' || ct === 'INPUT' || ct === 'SELECT' || ct === 'TEXTAREA') {
        continue;
      }
      if (ct === 'A' && ce.hasAttribute('href')) continue;
      const cr = (ce.getAttribute('role') || '').toLowerCase();
      if (
        cr === 'button' ||
        cr === 'link' ||
        cr === 'tab' ||
        cr === 'menuitem' ||
        cr === 'option' ||
        cr === 'combobox' ||
        cr === 'spinbutton' ||
        cr === 'switch' ||
        cr === 'checkbox' ||
        cr === 'radio'
      ) {
        continue;
      }
      if (ct === 'LABEL' && ce.querySelector && ce.querySelector('input[type="radio"], input[type="checkbox"]')) {
        continue;
      }
      const ccs = window.getComputedStyle(ce);
      if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden') continue;
      if (ccs.cursor === 'pointer' && ce.childElementCount <= 2 && (ce.textContent || '').trim().length <= 45) continue;
      for (let k = ce.childNodes.length - 1; k >= 0; k--) {
        stack.push(ce.childNodes[k]);
      }
    }
    return '';
  };

  fn.extractReadableBlockText = (el: HTMLElement, maxLen: number, skipButtons = false): string => {
    const INLINE_SKIP_TAGS: Record<string, number> = {
      SCRIPT: 1,
      STYLE: 1,
      NOSCRIPT: 1,
      TEMPLATE: 1,
      SVG: 1,
      CANVAS: 1,
      INPUT: 1,
      SELECT: 1,
      TEXTAREA: 1,
      OPTION: 1,
      AUDIO: 1,
      VIDEO: 1,
    };
    let out = '';
    const stack: Node[] = [];
    for (let c = el.childNodes.length - 1; c >= 0; c--) {
      stack.push(el.childNodes[c]);
    }
    let steps = 0;
    while (stack.length > 0 && steps < 1200 && out.length < maxLen + 60) {
      steps++;
      const n = stack.pop()!;
      if (n.nodeType === 3) {
        const raw = (n.nodeValue || '').replace(/\s+/g, ' ');
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (!out) {
          out = trimmed;
        } else {
          const needSpace =
            !/\s$/.test(out) &&
            !/^[,.;:!?)\]}'"]/.test(trimmed) &&
            !/[([{'"]$/.test(out);
          out += (needSpace ? ' ' : '') + trimmed;
        }
        continue;
      }
      if (n.nodeType !== 1) continue;
      const ce = n as HTMLElement;
      const ct = ce.tagName;
      if (!ct || INLINE_SKIP_TAGS[ct]) continue;
      if (ct === 'BR') {
        if (out && !/\s$/.test(out)) out += ' ';
        continue;
      }
      if ((ce as any).hidden === true || ce.getAttribute('aria-hidden') === 'true' || ce.hasAttribute('inert')) continue;
      if (skipButtons) {
        const cRole = (ce.getAttribute('role') || '').toLowerCase();
        if (ct === 'BUTTON' || cRole === 'button' || cRole === 'switch' || cRole === 'checkbox' || cRole === 'radio') continue;
      }
      const ccs = window.getComputedStyle(ce);
      if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden' || Number(ccs.opacity) <= 0) continue;
      if (ccs.clip === 'rect(0px, 0px, 0px, 0px)' || (ccs.clipPath && ccs.clipPath.includes('inset(50%)'))) continue;
      for (let k = ce.childNodes.length - 1; k >= 0; k--) {
        stack.push(ce.childNodes[k]);
      }
    }
    return fn.sanitize(out, maxLen);
  };

  fn.isInlineVisualParagraph = (el: HTMLElement): boolean => {
    const tag = el.tagName;
    if (tag !== 'DIV' && tag !== 'SECTION' && tag !== 'ARTICLE' && tag !== 'SPAN' && tag !== 'LABEL') return false;
    if (el.querySelector('p, section, article, ul, ol, li, dl, h1, h2, h3, h4, h5, h6, table, form, blockquote, aside, nav, header, footer, pre, details, figure, input:not([type="hidden"]), textarea, select, [aria-expanded], [aria-haspopup], [aria-controls], label[aria-label]')) {
      return false;
    }
    let hasText = false;
    let inlineChildCount = 0;
    let blockChildCount = 0;
    const kids = el.childNodes;
    for (let i = 0; i < kids.length && i < 64; i++) {
      const k = kids[i];
      if (k.nodeType === 3) {
        if (k.nodeValue && k.nodeValue.trim().length > 0) hasText = true;
        continue;
      }
      if (k.nodeType !== 1) continue;
      const ke = k as HTMLElement;
      const kt = ke.tagName;
      if (!kt || kt === 'SCRIPT' || kt === 'STYLE' || kt === 'NOSCRIPT' || kt === 'SVG' || kt === 'BR') continue;
      const kcs = window.getComputedStyle(ke);
      if (!kcs || kcs.display === 'none' || kcs.visibility === 'hidden' || Number(kcs.opacity) <= 0) continue;
      if ((ke.textContent || '').trim().length > 0) hasText = true;
      const disp = (kcs.display || '').toLowerCase();
      if (disp.startsWith('inline') || disp === 'contents') {
        inlineChildCount++;
      } else {
        blockChildCount++;
      }
    }
    if (!hasText) return false;
    if (blockChildCount === 0) return true;
    // Allow inline-block/flex wrapper div only if it has no block-level sub-boxes containing nested structure
    return blockChildCount === 0 || (inlineChildCount >= 2 && blockChildCount <= 1 && !el.querySelector('div div'));
  };

  fn.extractTableRowCells = (trEl: HTMLElement, onlyNonInteractive = false): string[] => {
    const cells: string[] = [];
    const kids = trEl.children;
    for (let i = 0; i < kids.length && i < 18; i++) {
      const cell = kids[i] as HTMLElement;
      const ct = cell.tagName;
      const cRole = (cell.getAttribute('role') || '').toLowerCase();
      if (ct !== 'TD' && ct !== 'TH' && cRole !== 'cell' && cRole !== 'gridcell' && cRole !== 'columnheader' && cRole !== 'rowheader') {
        continue;
      }
      if ((cell as any).hidden === true || cell.getAttribute('aria-hidden') === 'true') continue;
      const ccs = window.getComputedStyle(cell);
      if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden' || Number(ccs.opacity) <= 0) continue;
      if (
        onlyNonInteractive &&
        cell.querySelector(
          'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="switch"]'
        )
      ) {
        continue;
      }
      const txt = fn.extractReadableBlockText(cell, 320, false);
      if (txt) cells.push(txt);
    }
    return cells;
  };

  fn.hasMatchingCardSibling = (el: HTMLElement, rr: DOMRect): boolean => {
    if (!el.parentElement || el.parentElement.children.length < 2) return false;
    const pKids = el.parentElement.children;
    for (let sk = 0; sk < pKids.length && sk < 24; sk++) {
      const sib = pKids[sk] as HTMLElement;
      if (sib === el || sib.tagName !== el.tagName) continue;
      const sr = sib.getBoundingClientRect();
      if (sr.width < 90 || sr.height < 44) continue;
      const widthMatch = Math.abs(sr.width - rr.width) <= Math.max(48, rr.width * 0.35);
      const heightMatch = Math.abs(sr.height - rr.height) <= Math.max(64, rr.height * 0.45);
      const sameRow = Math.abs(sr.top - rr.top) <= 24;
      const sameCol = Math.abs(sr.left - rr.left) <= 28;
      const sibHasCtrl = Boolean(sib.querySelector('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"]'));
      if (!sibHasCtrl) continue;
      if ((sameRow && widthMatch && heightMatch) || (!sameRow && sameCol && widthMatch)) {
        return true;
      }
    }
    return false;
  };

  fn.classifyContainerGroup = (
    el: HTMLElement,
    tag: string,
    roleAttr: string,
    curStack: Array<any>,
    curDepth: number,
    inModal: boolean,
    nT: number,
    nB: number,
    docVw: number,
    docVh: number,
    isMain: boolean,
    groupCounter: { val: number }
  ) => {
    if (curStack.length >= 7) return null;

    const top = curStack.length > 0 ? curStack[curStack.length - 1] : null;
    const insideEntity = curStack.some((g) => g.kind === 'card' || g.kind === 'row' || g.kind === 'item' || g.kind === 'comment' || g.kind === 'reply');

    // 1. Semantic landmark regions (header, footer, aside, navigation) + CSS-in-JS structural top/nav bars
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
        id: ++groupCounter.val,
        kind: rRole,
        label: rName ? `${rRole} "${rName}"` : rRole,
        rawTitle: rName || undefined,
        collapsible: false,
        baseDepth: curDepth,
      };
    }

    if (!inModal && !insideEntity && !roleAttr && (tag === 'DIV' || tag === 'UL')) {
      const rr = el.getBoundingClientRect();
      if (rr.bottom > nT + 2 && rr.top < nB - 2) {
        const insideHeader = curStack.some((g) => g.kind === 'header');
        const insideMainAnc = Boolean(el.closest && el.closest('main, [role="main"], article, dialog, form'));
        const hdrH1 = el.querySelector('h1') as HTMLElement | null;
        const hasLargeHeroH1 = Boolean(hdrH1 && (hdrH1.getBoundingClientRect().height > 44 || (hdrH1.textContent || '').trim().length > 32));
        if (
          tag === 'DIV' &&
          isMain &&
          !insideMainAnc &&
          !insideHeader &&
          !curStack.some((g) => g.kind === 'navigation' || g.kind === 'tablist' || g.kind === 'footer' || g.kind === 'aside') &&
          rr.top >= -4 &&
          rr.top <= 56 &&
          rr.bottom <= 170 &&
          rr.height >= 36 &&
          rr.height <= 125 &&
          rr.width >= docVw * 0.72 &&
          !hasLargeHeroH1 &&
          !el.querySelector('main, header, footer, nav, [role="main"]')
        ) {
          const hdrCtrls = el.querySelectorAll('a, button, input:not([type="hidden"]), [role="button"], [role="link"], [role="tab"]').length;
          if (hdrCtrls >= 2 && hdrCtrls <= 32) {
            return {
              id: ++groupCounter.val,
              kind: 'header',
              label: 'header',
              collapsible: false,
              baseDepth: curDepth,
            };
          }
        }

        if (
          !curStack.some((g) => g.kind === 'navigation' || g.kind === 'tablist') &&
          rr.width >= Math.min(220, docVw * 0.2) &&
          rr.height >= 28 &&
          rr.height <= 115 &&
          !el.querySelector('main, header, footer, [role="main"], h1, input:not([type="hidden"]), textarea, select') &&
          fn.isHorizontalRowLayout(el, rr)
        ) {
          const kids = fn.getVisibleLayoutKids(el);
          if (kids.length >= 3 && kids.length <= 16) {
            let linkItemCount = 0;
            let anchorTagCount = 0;
            let btnTabCount = 0;
            for (let ki = 0; ki < kids.length; ki++) {
              const k = kids[ki];
              const kt = (k.textContent || '').replace(/\s+/g, ' ').trim();
              if (!kt || kt.length > 36) continue;
              const kTag = k.tagName;
              const kRole = (k.getAttribute('role') || '').toLowerCase();
              if (kTag === 'A' || Boolean(k.querySelector && k.querySelector('a'))) {
                anchorTagCount++;
                linkItemCount++;
              } else if (kRole === 'tab' || kRole === 'link' || Boolean(k.querySelector && k.querySelector('[role="tab"], [role="link"]'))) {
                linkItemCount++;
              } else if (
                kTag === 'BUTTON' ||
                (k.querySelectorAll && k.querySelectorAll('button, [role="button"]').length === 1 && !k.querySelector('input, select'))
              ) {
                btnTabCount++;
              }
            }
            const totalNavItems = linkItemCount + btnTabCount;
            const isAnchorNav = anchorTagCount >= 3 || (linkItemCount >= 3 && rr.top <= 260);
            const isButtonTabStrip = !isAnchorNav && totalNavItems >= 3 && totalNavItems >= kids.length - 1 && rr.top <= 280;
            if (isAnchorNav || isButtonTabStrip) {
              const nKind = anchorTagCount >= 2 || linkItemCount > btnTabCount ? 'navigation' : 'tablist';
              const nName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 60);
              return {
                id: ++groupCounter.val,
                kind: nKind,
                label: nName ? `${nKind} "${nName}"` : nKind,
                rawTitle: nName || undefined,
                collapsible: false,
                baseDepth: curDepth,
              };
            }
          }
        }
      }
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
        id: ++groupCounter.val,
        kind: roleAttr,
        label: gName ? `${roleAttr} "${gName}"` : roleAttr,
        rawTitle: gName || undefined,
        collapsible: roleAttr === 'group' && !gName,
        baseDepth: curDepth,
      };
    }

    // 3. Sections, fieldsets, expanded <details>, and titled accordion/filter/carousel panels
    const isDetailsOpen = tag === 'DETAILS' && el.hasAttribute('open');
    const isFieldset = tag === 'FIELDSET';
    const isSectionRole = tag === 'SECTION' || roleAttr === 'region';
    const secClsId = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''} ${el.getAttribute('data-testid') || ''}`;
    const isEntityHint = /\b(?:card|product|tile|sku|item|listing|result|widget|post|message|notification|todo|task|comment|reply|thread)\b/i.test(secClsId);
    const insideSidebarOrNav = curStack.some((g) => g.kind === 'aside' || g.kind === 'navigation');
    let isTitledDivPanel = false;
    if (tag === 'DIV' && !roleAttr && el.childElementCount >= 2 && !insideEntity && !isEntityHint) {
      const firstChild = el.firstElementChild as HTMLElement | null;
      if (firstChild) {
        const fTag = firstChild.tagName;
        const hasExpHead = firstChild.getAttribute('aria-expanded') === 'true';
        const hasHeadingTop = /^H[1-6]$/.test(fTag) || firstChild.getAttribute('role') === 'heading';
        if (hasExpHead || (insideSidebarOrNav && hasHeadingTop)) {
          isTitledDivPanel = true;
        } else {
          const rrCheck = el.getBoundingClientRect();
          const directHead = el.querySelector(
            ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > [role="heading"], :scope > div > h1, :scope > div > h2, :scope > div > h3, :scope > div > h4'
          ) as HTMLElement | null;
          const headingCount = el.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]').length;
          if (
            directHead &&
            rrCheck.width >= 160 &&
            rrCheck.width <= docVw * 0.92 &&
            rrCheck.height >= 64 &&
            rrCheck.height <= Math.max(1200, docVh * 1.4) &&
            (headingCount === 1 || (headingCount === 2 && directHead.tagName === 'H1')) &&
            !el.querySelector('main, header, footer, [role="main"]') &&
            !fn.hasMatchingCardSibling(el, rrCheck) &&
            (fn.hasVisualCardSurface(el, rrCheck, docVw) || rrCheck.width <= 760 || directHead.tagName === 'H1' || directHead.tagName === 'H2')
          ) {
            const hr = directHead.getBoundingClientRect();
            if (hr.top <= rrCheck.top + 64) {
              isTitledDivPanel = true;
            }
          }
        }
      }
    }

    if ((isDetailsOpen || isFieldset || isSectionRole || isTitledDivPanel) && !insideEntity) {
      const rr = el.getBoundingClientRect();
      if (rr.width >= 80 && rr.height >= 32 && rr.bottom > nT + 2 && rr.top < nB - 2 && !el.querySelector('main, header, footer, [role="main"]')) {
        const intControls = el.querySelectorAll(
          'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"]'
        );
        const elTextLen = (el.textContent || '').trim().length;
        if (intControls.length <= 45 && (intControls.length >= 1 || elTextLen >= 18)) {
          let sTitle = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 85);
          if (!sTitle && isDetailsOpen) {
            const sumEl = el.querySelector(':scope > summary') as HTMLElement | null;
            if (sumEl) sTitle = fn.sanitize(sumEl.textContent || '', 85);
          }
          if (!sTitle && isFieldset) {
            const legEl = el.querySelector(':scope > legend') as HTMLElement | null;
            if (legEl) sTitle = fn.sanitize(legEl.textContent || '', 85);
          }
          if (!sTitle) {
            const headCand = el.querySelector(
              ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > [role="heading"], :scope > [aria-expanded="true"], :scope > div > h1, :scope > div > h2, :scope > div > h3, :scope > div > h4'
            ) as HTMLElement | null;
            if (headCand) {
              const hr = headCand.getBoundingClientRect();
              if (hr.top <= rr.top + 64) {
                sTitle = fn.sanitize(headCand.getAttribute('aria-label') || headCand.textContent || '', 85);
              }
            }
          }
          if (sTitle && curStack.some((g) => g.rawTitle && g.rawTitle.toLowerCase() === sTitle.toLowerCase())) {
            return null;
          }
          if (sTitle || (isSectionRole && (intControls.length >= 2 || elTextLen >= 40) && rr.height <= 960)) {
            return {
              id: ++groupCounter.val,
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
    if (isCandidateDiv && el.childElementCount > 40) return null;
    if (isRowTag && el.closest && el.closest('thead')) return null;

    const rr = fn._ctx ? fn.getRect(el) : el.getBoundingClientRect();
    if (rr.bottom <= nT + 2 || rr.top >= nB - 2) return null;
    if (isRowTag) {
      if (rr.height < 20 || rr.height > 420 || rr.width < 80) return null;
    } else if (isArticleTag) {
      if (rr.width < 120 || rr.width > docVw * 0.94 || rr.height < 48 || rr.height > 2400) return null;
    } else {
      if (rr.width < 90 || rr.width > docVw * 0.88 || rr.height < 36 || rr.height > 860) return null;
    }

    if (el.querySelector('main, header, footer, nav, aside, [role="main"]')) return null;
    const intControls = el.querySelectorAll(
      'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="switch"]'
    );
    const ctrlCount = intControls.length;
    if (ctrlCount > 16) return null;

    if (ctrlCount === 0) {
      if (isRowTag) return null;
      if (isListItemTag) {
        if (!el.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]')) return null;
      }
      const rawLen = (el.textContent || '').trim().length;
      if (rawLen < 24) return null;
    }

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
    let promoteWideHeadingToSection = false;

    if (isCandidateDiv) {
      const checkInputs = el.querySelectorAll('input[type="checkbox"], input[type="radio"]').length;
      if (checkInputs >= 2 && checkInputs === ctrlCount) return null;

      const hasCardHint = hasCommentHint || /\b(?:card|product|tile|sku|item|listing|result|widget|post|message|notification|todo|task)\b/i.test(clsId);
      const hasHeading = Boolean(el.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]'));
      const isHorizRow = !hasCardHint && !hasHeading ? fn.isHorizontalRowLayout(el, rr) : false;
      const hasSurface = !hasCardHint ? fn.hasVisualCardSurface(el, rr, docVw) : false;
      const ctrlStats = !hasCardHint ? fn.getControlTextRatio(el) : { totalLen: 0, ctrlLen: 0, ratio: 0 };

      if (!hasCardHint && isHorizRow && rr.height <= 96 && !hasHeading && (ctrlStats.ratio >= 0.8 || !hasSurface)) {
        return null;
      }

      const hasCardSibling = !hasCardHint ? fn.hasMatchingCardSibling(el, rr) : false;
      const standaloneVisualCard =
        !hasCardHint &&
        hasSurface &&
        !isHorizRow &&
        rr.height >= 72 &&
        rr.width <= Math.min(920, docVw * 0.78) &&
        ((ctrlCount >= 2 && (hasHeading || ctrlStats.totalLen > ctrlStats.ctrlLen + 10)) ||
          (ctrlCount === 0 && hasHeading && ctrlStats.totalLen >= 28));

      if (!hasCardHint && !hasCardSibling && !standaloneVisualCard) return null;
      if (!hasCardHint && ctrlCount === 1) {
        const c0 = intControls[0] as HTMLElement;
        const hasIconOnlyCtrl = Boolean(c0.querySelector('svg') && !(c0.textContent || '').trim());
        if (!hasIconOnlyCtrl) return null;
      }
      if (!hasCardHint && !hasCardSibling && hasHeading && rr.width > Math.max(620, docVw * 0.48)) {
        promoteWideHeadingToSection = true;
      }
    }

    const hasParentComment = curStack.some((g) => g.kind === 'comment' || g.kind === 'reply');
    const kind = isRowTag
      ? 'row'
      : hasCommentHint
        ? (hasParentComment ? 'reply' : 'comment')
        : isListItemTag
          ? 'item'
          : promoteWideHeadingToSection
            ? 'section'
            : 'card';

    const lbl = fn.extractStaticContainerTitle(el, kind);

    if (lbl && curStack.some((g) => g.rawTitle && g.rawTitle.toLowerCase() === lbl.toLowerCase())) {
      return null;
    }

    return {
      id: ++groupCounter.val,
      kind,
      label: lbl ? `${kind} "${lbl}"` : kind,
      rawTitle: lbl || undefined,
      collapsible: (kind === 'card' || kind === 'section') && !lbl,
      baseDepth: curDepth,
    };
  };
}
