import type { VtrEntry, VtrGroupTag } from '../types.ts';

export function registerBrowserPaintGapPass(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.runPaintGapPass = (ctx: {
    entries: VtrEntry[];
    refMap: Map<string, Element>;
    refSeq: number;
    emittedInteractive: number;
    maxViewportEls: number;
    maxFrameEntries: number;
    body: HTMLElement;
    activeModalEl: HTMLElement | null;
    isBlockingModal: boolean;
    docVw: number;
    docVh: number;
    vw: number;
    vh: number;
    fOffX: number;
    fOffY: number;
    isMain: boolean;
    includeProse: boolean;
  }): { refSeq: number; emittedInteractive: number; addedCount: number } => {
    const {
      entries,
      refMap,
      body,
      activeModalEl,
      isBlockingModal,
      docVw,
      docVh,
      vw,
      vh,
      fOffX,
      fOffY,
      isMain,
      includeProse,
      maxViewportEls,
      maxFrameEntries,
    } = ctx;
    let refSeq = ctx.refSeq;
    let emittedInteractive = ctx.emittedInteractive;
    let addedCount = 0;

    const scanRoot = isBlockingModal && activeModalEl ? activeModalEl : body;
    if (!scanRoot || !document.createTreeWalker || !document.createRange) {
      return { refSeq, emittedInteractive, addedCount };
    }

    const MAX_NODES = 12000;
    const MAX_GAP_EMITS = 64;
    const SKIP_TEXT_TAGS: Record<string, 1> = {
      SCRIPT: 1,
      STYLE: 1,
      NOSCRIPT: 1,
      TEMPLATE: 1,
      OPTION: 1,
      OPTGROUP: 1,
      TITLE: 1,
      HEAD: 1,
      TEXTAREA: 1,
      SVG: 1,
      MATH: 1,
      DEFS: 1,
      SYMBOL: 1,
      PATH: 1,
      G: 1,
      CIRCLE: 1,
      RECT: 1,
      LINE: 1,
      POLYGON: 1,
      POLYLINE: 1,
      TEXT: 1,
      TSPAN: 1,
      USE: 1,
      SELECT: 1,
      INPUT: 1,
    };

    const BLOCK_BREAK_TAGS: Record<string, 1> = {
      BODY: 1,
      HTML: 1,
      MAIN: 1,
      FORM: 1,
      TABLE: 1,
      TBODY: 1,
      THEAD: 1,
      TFOOT: 1,
      TR: 1,
      UL: 1,
      OL: 1,
      LI: 1,
      P: 1,
      H1: 1,
      H2: 1,
      H3: 1,
      H4: 1,
      H5: 1,
      H6: 1,
      ARTICLE: 1,
      SECTION: 1,
      HEADER: 1,
      FOOTER: 1,
      NAV: 1,
      ASIDE: 1,
      DIALOG: 1,
      FIELDSET: 1,
    };

    const PRICE_RE =
      /^(?:[A-Z]{1,3}\s?)?[$£€¥₹฿₫₱₩]\s?\d[\d,.]*(?:\s?[-–]\s?(?:[A-Z]{1,3}\s?)?[$£€¥₹฿₫₱₩]?\s?\d[\d,.]*)?$|^\d[\d,.]*\s?(?:USD|EUR|GBP|SGD|JPY|CAD|AUD|INR|MYR|PHP|THB)$/i;
    const ICON_FONT_RE = /\b(?:icon|awesome|material|glyph|symbol|icomoon|octicon|codicon|dashicon|bootstrap-icons|lucide|feather|fontello|a-icon)\b/i;

    const CONTROL_TEXT_RECOVER_ROLES: Record<string, 1> = {
      link: 1,
      button: 1,
      menuitem: 1,
      tab: 1,
      menuitemcheckbox: 1,
      menuitemradio: 1,
    };

    // Build fast Pass 1 coverage indexes (DOM nodes, painted boxes, normalized text)
    const emittedDomSet = new Set<Element>();
    const emittedBoxes: Array<{
      l: number;
      t: number;
      r: number;
      b: number;
      ownerEl: Element;
      isOverlayControl: boolean;
    }> = [];
    const emittedEntryByEl = new Map<Element, { entryIdx: number; ent: any }>();
    const emittedElAnchors: Array<{ entryIdx: number; el: Element; depth: number; inModal: boolean; groupStack?: VtrGroupTag[]; x: number; y: number }> = [];
    const emittedLineNorms = new Set<string>();
    const emittedTextParts: string[] = [];

    for (let ei = 0; ei < entries.length; ei++) {
      const ent = entries[ei] as any;
      if (ent.kind === 'el') {
        const refEl = refMap.get(ent.refKey);
        if (refEl) {
          emittedDomSet.add(refEl);
          emittedEntryByEl.set(refEl, { entryIdx: ei, ent });
          emittedElAnchors.push({
            entryIdx: ei,
            el: refEl,
            depth: ent.depth || 0,
            inModal: Boolean(ent.inModal),
            groupStack: ent.groupStack,
            x: ent.x || 0,
            y: ent.y || 0,
          });
          const er = fn.getRect(refEl);
          const ownerTag = refEl.tagName;
          const isFormWidget = ownerTag === 'INPUT' || ownerTag === 'SELECT' || ownerTag === 'TEXTAREA';
          const isOpaqueOwner = typeof fn.hasOpaquePaintSurface === 'function' ? fn.hasOpaquePaintSurface(refEl) : false;
          const ownerArea = er ? er.width * er.height : 0;
          const isOverlayControl =
            !isFormWidget &&
            !isOpaqueOwner &&
            ownerArea > 12000 &&
            Boolean(CONTROL_TEXT_RECOVER_ROLES[ent.role]);
          if (er && er.width >= 4 && er.height >= 4) {
            emittedBoxes.push({ l: er.left - 2, t: er.top - 2, r: er.right + 2, b: er.bottom + 2, ownerEl: refEl, isOverlayControl });
          } else {
            const px = (ent.x || 0) - fOffX;
            const py = (ent.y || 0) - fOffY;
            emittedBoxes.push({ l: px - 18, t: py - 12, r: px + 18, b: py + 12, ownerEl: refEl, isOverlayControl: false });
          }
        }
        const nLow = String(ent.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (nLow) {
          emittedLineNorms.add(nLow);
          emittedTextParts.push(nLow);
        }
        const vLow = String(ent.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (vLow) {
          emittedLineNorms.add(vLow);
          emittedTextParts.push(vLow);
        }
      } else if (ent.kind === 'line') {
        const rawL = String(ent.rawText || ent.headingText || ent.text || '')
          .replace(/^text\s+"|"$/g, '')
          .replace(/^heading\s+\[\d+\]\s+"|"$/g, '')
          .replace(/\s*\[strikethrough\]\s*$/i, '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        if (rawL) {
          emittedLineNorms.add(rawL);
          emittedTextParts.push(rawL);
          if (rawL.includes('|')) {
            const cells = rawL.split('|');
            for (let ci = 0; ci < cells.length; ci++) {
              const ct = cells[ci].trim();
              if (ct) emittedLineNorms.add(ct);
            }
          }
        }
      }
      if (Array.isArray(ent.groupStack)) {
        for (let gi = 0; gi < ent.groupStack.length; gi++) {
          const gl = String(ent.groupStack[gi]?.label || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (gl) {
            emittedLineNorms.add(gl);
            emittedTextParts.push(gl);
          }
        }
      }
    }
    const emittedTextBlob = emittedTextParts.join('\n');

    const visCache = new Map<Element, boolean>();
    const ahCache = new Map<Element, boolean>();
    const range = document.createRange();

    interface GapGroup {
      host: HTMLElement;
      anchorTextEl: HTMLElement;
      ownerControlEl: Element | null;
      texts: string[];
      textNodes: Node[];
      textFontSizes: number[];
      left: number;
      top: number;
      right: number;
      bottom: number;
      inAriaHidden: boolean;
      isStrike: boolean;
      hasIconFont: boolean;
    }

    const groups: GapGroup[] = [];
    const groupByHost = new Map<HTMLElement, GapGroup>();

    const walker = document.createTreeWalker(scanRoot, NodeFilter.SHOW_TEXT);
    let visited = 0;
    let node: Node | null;
    while ((node = walker.nextNode()) !== null && visited < MAX_NODES) {
      visited++;
      const rawVal = node.nodeValue || '';
      const trimmed = rawVal.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      if (!trimmed) continue;
      const parentEl = node.parentElement as HTMLElement | null;
      if (!parentEl || parentEl.nodeType !== 1) continue;
      const pTag = parentEl.tagName;
      if (!pTag || SKIP_TEXT_TAGS[pTag]) continue;

      // Fast skip for non-summary descendants inside collapsed <details>
      if (parentEl.closest) {
        const closedDet = parentEl.closest('details:not([open])');
        if (closedDet) {
          const sumEl = closedDet.querySelector('summary');
          if (!sumEl || !sumEl.contains(parentEl) || sumEl.parentElement !== closedDet) continue;
        }
      }

      // Fast ancestor visibility + sr-only check (cached per element)
      let anc: HTMLElement | null = parentEl;
      let isVis = true;
      let isAh = false;
      const visTrail: HTMLElement[] = [];
      const ahTrail: HTMLElement[] = [];
      while (anc && anc !== document.documentElement) {
        if (visCache.has(anc)) {
          isVis = visCache.get(anc)!;
          if (ahCache.has(anc) && ahCache.get(anc)!) isAh = true;
          break;
        }
        visTrail.push(anc);
        ahTrail.push(anc);
        if ((anc as any).hidden === true || anc.hasAttribute('inert')) {
          isVis = false;
          break;
        }
        if (anc.getAttribute('aria-hidden') === 'true') {
          isAh = true;
        }
        const acs = fn.getCs(anc);
        if (!acs || acs.display === 'none' || acs.visibility === 'hidden' || acs.visibility === 'collapse') {
          isVis = false;
          break;
        }
        const opVal = acs.opacity;
        if (opVal !== '' && Number(opVal) <= 0.05) {
          isVis = false;
          break;
        }
        const clipNorm = (acs.clip || '').replace(/\s+/g, '');
        const clipPathNorm = (acs.clipPath || '').replace(/\s+/g, '');
        const ov = (acs.overflow || '').toLowerCase();
        const isClippedSr =
          clipNorm === 'rect(0px,0px,0px,0px)' ||
          clipNorm === 'rect(1px,1px,1px,1px)' ||
          clipNorm === 'rect(0,0,0,0)' ||
          /inset\((?:50|100)%\)/.test(clipPathNorm);
        if (isClippedSr) {
          isVis = false;
          break;
        }
        const ar = fn.getRect(anc);
        if (
          (ar.right < -10 || ar.bottom < -10) ||
          (ar.width <= 2 && ar.height <= 2 && (ov === 'hidden' || acs.overflowX === 'hidden' || acs.overflowY === 'hidden'))
        ) {
          isVis = false;
          break;
        }
        if (anc === body) break;
        anc = anc.parentElement;
      }
      for (let ti = 0; ti < visTrail.length; ti++) {
        visCache.set(visTrail[ti], isVis);
      }
      for (let ti = 0; ti < ahTrail.length; ti++) {
        if (isAh) ahCache.set(ahTrail[ti], true);
        else if (!ahCache.has(ahTrail[ti])) ahCache.set(ahTrail[ti], false);
      }
      if (!isVis) continue;

      // Skip zero/tiny-font or transparent text (checked on parentEl only, since wrappers often use font-size:0 to collapse inline whitespace)
      const pcs = fn.getCs(parentEl);
      if (!pcs) continue;
      const pFontSize = parseFloat(pcs.fontSize || '16');
      if (pcs.fontSize !== '' && pFontSize <= 1) continue;
      const pColor = (pcs.color || '').trim().toLowerCase();
      if (pColor === 'transparent' || /rgba\([^)]*,\s*0(?:\.0+)?\s*\)/.test(pColor)) continue;

      // Measure exact painted text rect
      let tr: DOMRect;
      try {
        range.selectNodeContents(node);
        tr = range.getBoundingClientRect();
      } catch {
        continue;
      }
      if (!tr || tr.width < 2 || tr.height < 6) continue;
      if (tr.bottom <= 2 || tr.top >= docVh - 2 || tr.right <= 2 || tr.left >= docVw - 2) continue;

      // Skip if parent sits inside an element Pass 1 already emitted (except compact controls whose aria-label may omit painted counters/labels)
      let insideEmitted = false;
      let ownerControlEl: Element | null = null;
      let chkEl: Element | null = parentEl;
      for (let up = 0; up < 8 && chkEl && chkEl !== body; up++) {
        if (emittedDomSet.has(chkEl)) {
          const eInfo = emittedEntryByEl.get(chkEl);
          if (
            eInfo &&
            eInfo.ent.kind === 'el' &&
            CONTROL_TEXT_RECOVER_ROLES[eInfo.ent.role] &&
            (eInfo.ent.area || 0) <= 45000
          ) {
            ownerControlEl = chkEl;
          } else {
            insideEmitted = true;
          }
          break;
        }
        if (chkEl.tagName === 'LABEL') {
          const lblCtrl = (chkEl as HTMLLabelElement).control;
          if (lblCtrl && emittedDomSet.has(lblCtrl)) {
            insideEmitted = true;
            break;
          }
        }
        chkEl = chkEl.parentElement;
      }
      if (insideEmitted) continue;

      // Native paint-stack verification: reject if occluded by an opaque layer above it
      const visL = Math.max(0, tr.left);
      const visR = Math.min(docVw, tr.right);
      const visT = Math.max(0, tr.top);
      const visB = Math.min(docVh, tr.bottom);
      if (visR - visL < 2 || visB - visT < 4) continue;
      const sx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
      const sy = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));

      let stack: Element[] | null = null;
      const pCtx = fn._ctx;
      const ptKey = pCtx ? `${sx},${sy}` : '';
      if (ptKey && pCtx.pointStackCache.has(ptKey)) {
        stack = pCtx.pointStackCache.get(ptKey);
      } else {
        try {
          if (pCtx) pCtx.hitTests++;
          stack = document.elementsFromPoint(sx, sy);
          if (ptKey && stack) pCtx.pointStackCache.set(ptKey, stack);
        } catch {}
      }
      if (stack && stack.length > 0) {
        let occluded = false;
        for (let si = 0; si < stack.length; si++) {
          const sEl = stack[si];
          if (sEl === parentEl || parentEl.contains(sEl) || sEl.contains(parentEl)) {
            break;
          }
          if (sEl === body || sEl === document.documentElement) continue;
          if (fn.hasOpaquePaintSurface(sEl)) {
            occluded = true;
            break;
          }
        }
        if (occluded) continue;
      }

      // Skip if the painted center is already covered by an unrelated Pass 1 emitted control box
      let boxCovered = false;
      for (let bi = 0; bi < emittedBoxes.length; bi++) {
        const bx = emittedBoxes[bi];
        if (
          ownerControlEl &&
          (bx.ownerEl === ownerControlEl || bx.ownerEl.contains(ownerControlEl) || ownerControlEl.contains(bx.ownerEl))
        ) {
          continue;
        }
        // Transparent stretched-link card overlays span sibling text without painting an opaque surface or containing it
        if (bx.isOverlayControl && !bx.ownerEl.contains(parentEl)) {
          continue;
        }
        if (sx >= bx.l && sx <= bx.r && sy >= bx.t && sy <= bx.b) {
          boxCovered = true;
          break;
        }
      }
      if (boxCovered) continue;

      // Group split inline spans (e.g., S$ + 803 + . + 64, or Quantity: + 1) by their compact visual host
      let hostEl: HTMLElement = parentEl;
      let curH: HTMLElement | null = parentEl.parentElement;
      for (let hu = 0; hu < 4 && curH && curH !== body && curH !== ownerControlEl; hu++) {
        if (hostEl.getAttribute('aria-hidden') === 'true' && curH.getAttribute('aria-hidden') !== 'true') break;
        const hTag = curH.tagName;
        if (!hTag || BLOCK_BREAK_TAGS[hTag]) break;
        const hcs = fn.getCs(curH);
        if (!hcs) break;
        if (hcs.display === 'none' || hcs.visibility === 'hidden' || (hcs.opacity !== '' && Number(hcs.opacity) <= 0.05)) break;
        const hr = fn.getRect(curH);
        if (hr.width > 380 || hr.height > 64) break;
        if (curH.querySelector('h1, h2, h3, h4, p, ul, ol, li, table, form, a[href], button:not([aria-hidden="true"]), input:not([type="hidden"])')) {
          break;
        }
        // Only merge up through inline/compact flex/span-like wrappers
        const isInlineWrap =
          hcs.display === 'inline' ||
          hcs.display === 'inline-block' ||
          hcs.display === 'inline-flex' ||
          hcs.display === 'inline-grid' ||
          hcs.display === 'contents' ||
          (hcs.display === 'flex' && hr.height <= 48 && curH.childElementCount <= 5) ||
          ((hTag === 'SPAN' || hTag === 'B' || hTag === 'STRONG' || hTag === 'EM' || hTag === 'SMALL' || hTag === 'S' || hTag === 'DEL') && hr.height <= 48);
        if (!isInlineWrap) break;
        hostEl = curH;
        curH = curH.parentElement;
      }

      const isStrikeNode =
        (pcs.textDecorationLine || '').includes('line-through') ||
        Boolean(parentEl.closest && parentEl.closest('s, del, [data-a-strike="true"]'));
      const hasIconF = ICON_FONT_RE.test(pcs.fontFamily || '') || /^[\uE000-\uF8FF]+$/.test(trimmed);

      let grp = groupByHost.get(hostEl);
      if (!grp || grp.ownerControlEl !== ownerControlEl) {
        if (grp && grp.ownerControlEl !== ownerControlEl) {
          grp = undefined;
        }
      }
      if (!grp) {
        grp = {
          host: hostEl,
          anchorTextEl: parentEl,
          ownerControlEl,
          texts: [],
          textNodes: [],
          textFontSizes: [],
          left: tr.left,
          top: tr.top,
          right: tr.right,
          bottom: tr.bottom,
          inAriaHidden: isAh,
          isStrike: isStrikeNode,
          hasIconFont: hasIconF,
        };
        if (!groupByHost.has(hostEl)) {
          groupByHost.set(hostEl, grp);
        }
        groups.push(grp);
      } else {
        if (tr.left < grp.left) grp.left = tr.left;
        if (tr.top < grp.top) grp.top = tr.top;
        if (tr.right > grp.right) grp.right = tr.right;
        if (tr.bottom > grp.bottom) grp.bottom = tr.bottom;
        if (isAh) grp.inAriaHidden = true;
        if (isStrikeNode) grp.isStrike = true;
        if (hasIconF && !/[a-z0-9]/i.test(trimmed)) grp.hasIconFont = true;
      }
      grp.texts.push(trimmed);
      grp.textNodes.push(node);
      grp.textFontSizes.push(Number.isFinite(pFontSize) ? pFontSize : 0);
    }

    if (groups.length === 0) {
      return { refSeq, emittedInteractive, addedCount };
    }

    const pass2SeenSelects = new Set<Element>();
    const pass2SeenKeys = new Set<string>();
    const pendingInserts: Array<{ insertIdx: number; order: number; entry: VtrEntry }> = [];

    for (let gi = 0; gi < groups.length && pendingInserts.length < MAX_GAP_EMITS; gi++) {
      const grp = groups[gi];
      if (grp.hasIconFont && grp.texts.length === 1 && !/[a-z0-9$£€¥₹฿₫₱₩]/i.test(grp.texts[0])) continue;

      let joined = grp.texts.join(' ').replace(/\s+/g, ' ').trim();
      // Tighten split currency prices ("S$ 803 . 64" -> "S$803.64")
      let compactPrice = joined
        .replace(/([$£€¥₹฿₫₱₩])\s+(\d)/g, '$1$2')
        .replace(/(\d)\s+([.,])/g, '$1$2')
        .replace(/([.,])\s+(\d)/g, '$1$2')
        .trim();
      let isPrice = PRICE_RE.test(compactPrice);
      // Generic recovery for split superscript prices whose decimal separator node is visually collapsed (0px / hidden)
      if (!isPrice && grp.textNodes.length >= 2) {
        const splitMatch = /^((?:[A-Z]{1,3}\s?)?[$£€¥₹฿₫₱₩]\s?\d[\d,]*)\s+(\d{2})$/i.exec(compactPrice);
        if (splitMatch) {
          const fracIdx = grp.texts.length - 1;
          const wholeIdx = fracIdx - 1;
          if (wholeIdx >= 0 && /^\d{2}$/.test(grp.texts[fracIdx]) && /\d$/.test(grp.texts[wholeIdx])) {
            let sep = '';
            try {
              range.setStartAfter(grp.textNodes[wholeIdx]);
              range.setEndBefore(grp.textNodes[fracIdx]);
              const between = range.toString().replace(/\s+/g, '');
              if (between === '.' || between === ',') sep = between;
            } catch {}
            if (
              !sep &&
              grp.textFontSizes[fracIdx] > 0 &&
              grp.textFontSizes[wholeIdx] > 0 &&
              grp.textFontSizes[fracIdx] < grp.textFontSizes[wholeIdx] * 0.85
            ) {
              sep = '.';
            }
            if (sep) {
              const reconstructed = `${splitMatch[1]}${sep}${splitMatch[2]}`;
              if (PRICE_RE.test(reconstructed)) {
                compactPrice = reconstructed;
                isPrice = true;
              }
            }
          }
        }
      }
      if (isPrice) joined = compactPrice;
      else joined = joined.replace(/\s+([.,;:!?])/g, '$1').trim();

      if (!joined || joined.length > 140) continue;
      if (!/[a-z0-9$£€¥₹฿₫₱₩]/i.test(joined)) continue;
      if (joined.length === 1 && !/^\d$/.test(joined)) continue;

      const cx = Math.max(1, Math.min(isMain ? vw - 1 : Math.round(docVw + fOffX - 1), Math.round((grp.left + grp.right) / 2 + fOffX)));
      const cy = Math.max(1, Math.min(isMain ? vh - 1 : Math.round(docVh + fOffY - 1), Math.round((grp.top + grp.bottom) / 2 + fOffY)));
      const norm = joined.toLowerCase();

      // Signal A: Paired hidden native <select> in a compact ancestor wrapper (works regardless of wrapper depth/ARIA/CSS)
      let matchedSelect: HTMLSelectElement | null = null;
      let walkAnc: HTMLElement | null = grp.host;
      for (let up = 0; up < 6 && walkAnc && walkAnc !== body; up++) {
        const wTag = walkAnc.tagName;
        if (
          wTag === 'BODY' ||
          wTag === 'MAIN' ||
          wTag === 'FORM' ||
          wTag === 'TABLE' ||
          wTag === 'UL' ||
          wTag === 'OL' ||
          wTag === 'DIALOG'
        ) {
          break;
        }
        const wcs = fn.getCs(walkAnc);
        const wr = fn.getRect(walkAnc);
        if (wcs && wcs.display !== 'inline' && wcs.display !== 'contents') {
          if (wr.height > 140 || wr.width > 420) break;
        }
        if (walkAnc.querySelector('h1, h2, h3, h4, p, ul, ol, table, form')) break;
        const sels = walkAnc.querySelectorAll('select');
        if (sels.length > 1) break;
        if (sels.length === 1) {
          const otherVisInt = walkAnc.querySelector(
            'a[href], button:not([aria-hidden="true"]), input:not([type="hidden"]), textarea, [role="link"]:not([aria-hidden="true"])'
          );
          if (!otherVisInt) {
            matchedSelect = sels[0] as HTMLSelectElement;
          }
          break;
        }
        walkAnc = walkAnc.parentElement;
      }

      if (matchedSelect) {
        if (emittedDomSet.has(matchedSelect) || pass2SeenSelects.has(matchedSelect)) continue;
        if (emittedInteractive >= maxViewportEls || entries.length + pendingInserts.length >= maxFrameEntries) continue;

        pass2SeenSelects.add(matchedSelect);
        emittedDomSet.add(matchedSelect);
        let selName = fn.getAccessibleName(matchedSelect, 'combobox', false);
        if (!selName || selName === 'Select') {
          selName = fn.sanitize(joined, 60);
        }
        const selOpt = matchedSelect.selectedOptions && matchedSelect.selectedOptions[0];
        const selVal = fn.sanitize(selOpt ? selOpt.textContent || matchedSelect.value : matchedSelect.value || '', 90);
        const extras: string[] = [];
        if (matchedSelect.disabled || matchedSelect.getAttribute('aria-disabled') === 'true') {
          extras.push('disabled: true');
        }
        const refKey = `r${++refSeq}`;
        refMap.set(refKey, matchedSelect);
        emittedInteractive++;

        // Compute DOM insertion point relative to Pass 1 emitted elements
        let prevAnchorIdx = -1;
        let nextAnchorIdx = -1;
        let insertIdx = entries.length;
        for (let ai = 0; ai < emittedElAnchors.length; ai++) {
          const pos = emittedElAnchors[ai].el.compareDocumentPosition(grp.host);
          if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
            prevAnchorIdx = ai;
          } else if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
            nextAnchorIdx = ai;
            break;
          }
        }
        let inheritDepth = 0;
        let inheritGroupStack: VtrGroupTag[] | undefined;
        let inheritInModal = isBlockingModal;
        if (nextAnchorIdx !== -1) {
          insertIdx = emittedElAnchors[nextAnchorIdx].entryIdx;
        } else if (prevAnchorIdx !== -1) {
          insertIdx = emittedElAnchors[prevAnchorIdx].entryIdx + 1;
        }
        if (prevAnchorIdx !== -1 && nextAnchorIdx !== -1) {
          const pA = emittedElAnchors[prevAnchorIdx];
          const nA = emittedElAnchors[nextAnchorIdx];
          const pGs = pA.groupStack || [];
          const nGs = nA.groupStack || [];
          const commonLen = Math.min(pGs.length, nGs.length);
          const shared: VtrGroupTag[] = [];
          for (let s = 0; s < commonLen; s++) {
            if (pGs[s].id === nGs[s].id) shared.push(pGs[s]);
            else break;
          }
          if (shared.length > 0) inheritGroupStack = shared;
          inheritDepth = Math.min(pA.depth, nA.depth);
          inheritInModal = Boolean(pA.inModal && nA.inModal);
        } else if (prevAnchorIdx !== -1) {
          const pA = emittedElAnchors[prevAnchorIdx];
          inheritDepth = pA.depth;
          inheritInModal = pA.inModal;
        }

        const pr = fn.getRect(grp.host);
        pendingInserts.push({
          insertIdx,
          order: pendingInserts.length,
          entry: {
            kind: 'el',
            depth: inheritDepth,
            refKey,
            role: 'combobox',
            name: selName,
            value: selVal || undefined,
            x: cx,
            y: cy,
            priority: 3,
            area: Math.round(Math.max(1, pr.width) * Math.max(1, pr.height)),
            inModal: inheritInModal,
            extras,
            ...(inheritGroupStack ? { groupStack: inheritGroupStack } : {}),
          },
        });
        addedCount++;
        continue;
      }

      if (!includeProse) continue;
      if (entries.length + pendingInserts.length >= maxFrameEntries) continue;

      // Signal B: aria-hidden painted currency price / compact metric inside emitted control OR aria-hidden text with matching sr-only sibling
      let allowHiddenText = false;
      if (grp.inAriaHidden) {
        if (isPrice || (grp.ownerControlEl !== null && /^\d[\d,.]*(?:[kmb%]|\+)?$/i.test(joined))) {
          allowHiddenText = true;
        } else {
          let sibHost: HTMLElement | null = grp.host;
          for (let su = 0; su < 5 && sibHost && sibHost.parentElement && sibHost !== body; su++) {
            const sibPar: HTMLElement = sibHost.parentElement;
            const sibParTag = sibPar.tagName;
            if (BLOCK_BREAK_TAGS[sibParTag]) break;
            const spr = fn.getRect(sibPar);
            if (spr.height > 140) break;
            const pKids = sibPar.children;
            if (pKids.length <= 8) {
              for (let pk = 0; pk < pKids.length; pk++) {
                const sib = pKids[pk] as HTMLElement;
                if (sib === sibHost || sib.nodeType !== 1 || sib.getAttribute('aria-hidden') === 'true') continue;
                const scs = fn.getCs(sib);
                if (!scs || scs.display === 'none' || scs.visibility === 'hidden') continue;
                const sClip = (scs.clip || '').replace(/\s+/g, '');
                const sClipP = (scs.clipPath || '').replace(/\s+/g, '');
                const sOv = (scs.overflow || '').toLowerCase();
                const sFont = parseFloat(scs.fontSize || '16');
                const sr = fn.getRect(sib);
                const isSrSib =
                  sClip === 'rect(0px,0px,0px,0px)' ||
                  sClip === 'rect(1px,1px,1px,1px)' ||
                  sClip === 'rect(0,0,0,0)' ||
                  /inset\((?:50|100)%\)/.test(sClipP) ||
                  (scs.opacity !== '' && Number(scs.opacity) <= 0.05) ||
                  (sFont <= 1 && scs.fontSize !== '') ||
                  sr.right < -10 ||
                  sr.bottom < -10 ||
                  ((sr.width <= 2 && sr.height <= 2) && (sOv === 'hidden' || scs.overflowX === 'hidden' || scs.overflowY === 'hidden')) ||
                  ((sr.width <= 1 || sr.height <= 1) && (sOv === 'hidden' || (scs.overflowX === 'hidden' && scs.overflowY === 'hidden')));
                if (!isSrSib) continue;
                const sRaw = String(sib.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
                const sNorm = sRaw.replace(/\s+/g, '');
                const gNorm = norm.replace(/\s+/g, '');
                if (
                  sNorm.length >= 2 &&
                  gNorm.length >= 2 &&
                  (sNorm === gNorm || sNorm.includes(gNorm) || gNorm.includes(sNorm))
                ) {
                  allowHiddenText = true;
                  break;
                }
                if (sRaw.length >= 2 && sRaw.length <= 240) {
                  const gTokens = norm
                    .split(/\s+/)
                    .map((tk) => tk.replace(/^[^a-z0-9%$£€¥₹฿₫₱₩]+|[^a-z0-9%$£€¥₹฿₫₱₩]+$/gi, ''))
                    .filter(Boolean);
                  const isSingleNumericCounter =
                    gTokens.length === 1 && /^\d[\d,.]*(?:[kmb%+]|\+)?$/i.test(gTokens[0]);
                  if (gTokens.length >= 2 || isSingleNumericCounter) {
                    let matchedAll = true;
                    for (let giTok = 0; giTok < gTokens.length; giTok++) {
                      const tok = gTokens[giTok];
                      if (isSingleNumericCounter) {
                        const escTok = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        if (!new RegExp(`(^|[^a-z0-9])${escTok}($|[^a-z0-9])`, 'i').test(sRaw)) {
                          matchedAll = false;
                          break;
                        }
                      } else if (!sRaw.includes(tok)) {
                        matchedAll = false;
                        break;
                      }
                    }
                    if (matchedAll) {
                      allowHiddenText = true;
                      break;
                    }
                  }
                }
              }
            }
            if (allowHiddenText) break;
            sibHost = sibPar;
          }
        }
        if (!allowHiddenText) continue;
      }

      // If this painted text sits inside an emitted control (e.g. GitHub fork button with aria-label),
      // enrich the control's name with any visibly painted tokens/counters omitted by aria-label.
      if (grp.ownerControlEl) {
        const ownerInfo = emittedEntryByEl.get(grp.ownerControlEl);
        if (ownerInfo && ownerInfo.ent && ownerInfo.ent.kind === 'el') {
          const curName = String(ownerInfo.ent.name || '').trim();
          const curLow = curName.toLowerCase();
          const rawParts = joined.split(/\s+/);
          const missingParts: string[] = [];
          for (let rpi = 0; rpi < rawParts.length; rpi++) {
            const rawTok = rawParts[rpi];
            const cleanTok = rawTok.replace(/^[^a-z0-9%$£€¥₹฿₫₱₩+]+|[^a-z0-9%$£€¥₹฿₫₱₩+]+$/gi, '');
            const cleanLow = cleanTok.toLowerCase();
            if (!cleanLow) continue;
            if (cleanLow.length < 2 && !/\d/.test(cleanLow)) continue;
            const escTok = cleanLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const isPureWord = /^[a-z]{3,}$/i.test(cleanLow);
            const tokenPresent = isPureWord
              ? new RegExp(`(^|[^a-z])${escTok}($|[^a-z])`, 'i').test(curLow)
              : new RegExp(`(^|[^a-z0-9])${escTok}($|[^a-z0-9])`, 'i').test(curLow);
            if (!tokenPresent) {
              missingParts.push(rawTok);
            }
          }
          if (missingParts.length > 0 && curName.length < 130) {
            const safeMissing = fn.sanitize(missingParts.join(' '), 50);
            if (safeMissing) {
              const updatedName = fn.sanitize(`${curName} (${safeMissing})`, 140);
              if (updatedName && updatedName !== curName) {
                ownerInfo.ent.name = updatedName;
                const upLow = updatedName.toLowerCase();
                emittedLineNorms.add(upLow);
                emittedTextParts.push(upLow);
                addedCount++;
              }
            }
          }
        }
        continue;
      }

      // Dedupe against Pass 1 emitted text (exact for prices/hidden, substring + word-coverage for general Signal C prose)
      if (emittedLineNorms.has(norm)) continue;
      if (!isPrice && norm.length >= 3 && emittedTextBlob.includes(norm)) continue;
      if (!isPrice && !grp.inAriaHidden) {
        const words = norm.replace(/[^a-z0-9\s]+/gi, ' ').split(/\s+/).filter((wd) => wd.length >= 3);
        if (words.length >= 2) {
          let coveredByOneLine = false;
          for (let li = 0; li < emittedTextParts.length; li++) {
            const lineTxt = emittedTextParts[li];
            if (lineTxt.length < norm.length) continue;
            let allFound = true;
            for (let wi = 0; wi < words.length; wi++) {
              if (!lineTxt.includes(words[wi])) {
                allFound = false;
                break;
              }
            }
            if (allFound) {
              coveredByOneLine = true;
              break;
            }
          }
          if (coveredByOneLine) continue;
        }
      }
      if (!isPrice && grp.inAriaHidden === false && norm.length < 2) continue;

      const dedupeKey = `${norm}@${Math.round(cx / 280)},${Math.round(cy / 160)}`;
      if (pass2SeenKeys.has(dedupeKey)) continue;
      pass2SeenKeys.add(dedupeKey);

      const safeTxt = fn.sanitize(joined, 120);
      if (!safeTxt) continue;
      const emittedTxt = grp.isStrike ? `${safeTxt} [strikethrough]` : safeTxt;

      // Insert in exact DOM order relative to Pass 1 emitted elements
      let prevAnchorIdx = -1;
      let nextAnchorIdx = -1;
      let insertIdx = entries.length;
      for (let ai = 0; ai < emittedElAnchors.length; ai++) {
        const pos = emittedElAnchors[ai].el.compareDocumentPosition(grp.host);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
          prevAnchorIdx = ai;
        } else if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
          nextAnchorIdx = ai;
          break;
        }
      }
      let inheritDepth = 0;
      let inheritGroupStack: VtrGroupTag[] | undefined;
      if (nextAnchorIdx !== -1) {
        insertIdx = emittedElAnchors[nextAnchorIdx].entryIdx;
      } else if (prevAnchorIdx !== -1) {
        insertIdx = emittedElAnchors[prevAnchorIdx].entryIdx + 1;
      }
      const prevEntryAny = insertIdx > 0 ? (entries[insertIdx - 1] as any) : null;
      const nextEntryAny = insertIdx < entries.length ? (entries[insertIdx] as any) : null;
      const pGs: VtrGroupTag[] = (prevEntryAny && prevEntryAny.groupStack) || (prevAnchorIdx !== -1 ? emittedElAnchors[prevAnchorIdx].groupStack : undefined) || [];
      const nGs: VtrGroupTag[] = (nextEntryAny && nextEntryAny.groupStack) || (nextAnchorIdx !== -1 ? emittedElAnchors[nextAnchorIdx].groupStack : undefined) || [];
      if (pGs.length > 0 && nGs.length > 0) {
        const commonLen = Math.min(pGs.length, nGs.length);
        const shared: VtrGroupTag[] = [];
        for (let s = 0; s < commonLen; s++) {
          if (pGs[s].id === nGs[s].id) shared.push(pGs[s]);
          else break;
        }
        if (shared.length > 0) inheritGroupStack = shared;
      }
      if (!inheritGroupStack && (pGs.length > 0 || nGs.length > 0) && grp.host.closest) {
        const candidates = pGs.length > 0 && nGs.length > 0 ? [pGs, nGs] : pGs.length > 0 ? [pGs] : [nGs];
        for (let ci = 0; ci < candidates.length; ci++) {
          const candGs = candidates[ci];
          const topG = candGs[candGs.length - 1];
          const landmarkSel =
            topG.kind === 'header'
              ? 'header, [role="banner"]'
              : topG.kind === 'navigation'
                ? 'nav, [role="navigation"]'
                : topG.kind === 'aside'
                  ? 'aside, [role="complementary"]'
                  : topG.kind === 'footer'
                    ? 'footer, [role="contentinfo"]'
                    : topG.kind === 'dialog'
                      ? 'dialog, [role="dialog"], [role="alertdialog"]'
                      : '';
          if (landmarkSel && grp.host.closest(landmarkSel)) {
            inheritGroupStack = candGs;
            break;
          }
          if (candGs === pGs && prevAnchorIdx !== -1 && (topG.kind === 'card' || topG.kind === 'article')) {
            const cardBox = grp.host.closest('article, [data-testid*="card" i], [class*="card" i], [role="listitem"]');
            if (
              cardBox &&
              cardBox.contains(emittedElAnchors[prevAnchorIdx].el) &&
              (nextAnchorIdx === -1 || !cardBox.contains(emittedElAnchors[nextAnchorIdx].el))
            ) {
              inheritGroupStack = candGs;
              break;
            }
          }
        }
      }
      if (inheritGroupStack && inheritGroupStack.length > 0) {
        const topShared = inheritGroupStack[inheritGroupStack.length - 1];
        inheritDepth = Math.min(6, (topShared.baseDepth || 0) + 1);
      } else if (prevAnchorIdx !== -1 && nextAnchorIdx !== -1) {
        inheritDepth = Math.min(emittedElAnchors[prevAnchorIdx].depth, emittedElAnchors[nextAnchorIdx].depth);
      } else if (prevAnchorIdx !== -1) {
        inheritDepth = emittedElAnchors[prevAnchorIdx].depth;
      }

      pendingInserts.push({
        insertIdx,
        order: pendingInserts.length,
        entry: {
          kind: 'line',
          text: `text "${emittedTxt}"`,
          depth: inheritDepth,
          isTextLine: true,
          textLen: emittedTxt.length,
          keepGroupAlive: true,
          rawText: emittedTxt,
          ...(inheritGroupStack ? { groupStack: inheritGroupStack } : {}),
        },
      });
      addedCount++;
    }

    // Splice pending inserts from highest index (and reverse tie order) to lowest so indices and relative DOM order stay valid
    if (pendingInserts.length > 0) {
      pendingInserts.sort((a, b) => b.insertIdx - a.insertIdx || b.order - a.order);
      for (let pi = 0; pi < pendingInserts.length; pi++) {
        const ins = pendingInserts[pi];
        const clamped = Math.max(0, Math.min(entries.length, ins.insertIdx));
        entries.splice(clamped, 0, ins.entry);
      }
    }

    return { refSeq, emittedInteractive, addedCount };
  };
}
