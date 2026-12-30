(() => {
  // src/browser/browserContainerGrouping.ts
  function registerBrowserContainerGrouping() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.getVisibleLayoutKids = (el) => {
      const ctx = fn._ctx;
      if (ctx && ctx.visibleKidsCache.has(el)) return ctx.visibleKidsCache.get(el);
      const out = [];
      const kids = el.children;
      for (let i = 0; i < kids.length && i < 24; i++) {
        const k = kids[i];
        const kt = k.tagName;
        if (!kt || kt === "SCRIPT" || kt === "STYLE" || kt === "NOSCRIPT" || kt === "BR" || kt === "HR") continue;
        const kcs = ctx ? fn.getCs(k) : window.getComputedStyle(k);
        if (!kcs || kcs.display === "none" || kcs.visibility === "hidden" || Number(kcs.opacity) <= 0) continue;
        const kr = ctx ? fn.getRect(k) : k.getBoundingClientRect();
        if (kr.width < 2 || kr.height < 2) continue;
        out.push(k);
      }
      if (ctx) ctx.visibleKidsCache.set(el, out);
      return out;
    };
    fn.isHorizontalRowLayout = (el, rr) => {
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
      const rects = [];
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
      return sideBySideCount >= 2 && maxTop - minTop <= 28 && maxBottom - minTop <= Math.max(96, rr.height + 6) && maxRight - minLeft > (maxBottom - minTop) * 1.15;
    };
    fn.hasVisualCardSurface = (el, rr, docVw) => {
      const ctx = fn._ctx;
      if (ctx && ctx.cardSurfaceCache.has(el)) return ctx.cardSurfaceCache.get(el);
      const cs = ctx ? fn.getCs(el) : window.getComputedStyle(el);
      let result = false;
      if (cs) {
        const bt = parseFloat(cs.borderTopWidth || "0") || 0;
        const br = parseFloat(cs.borderRightWidth || "0") || 0;
        const bb = parseFloat(cs.borderBottomWidth || "0") || 0;
        const bl = parseFloat(cs.borderLeftWidth || "0") || 0;
        const hasAllSidesBorder = bt >= 1 && br >= 1 && bb >= 1 && bl >= 1 && cs.borderTopColor !== "rgba(0, 0, 0, 0)" && cs.borderTopColor !== "transparent";
        if (hasAllSidesBorder || cs.boxShadow && cs.boxShadow !== "none") {
          result = true;
        } else if (rr.width < docVw * 0.82 && rr.height >= 64) {
          const bg = (cs.backgroundColor || "").trim().toLowerCase();
          if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
            const pCs = el.parentElement ? ctx ? fn.getCs(el.parentElement) : window.getComputedStyle(el.parentElement) : null;
            const pBg = pCs ? (pCs.backgroundColor || "").trim().toLowerCase() : "";
            if (bg !== pBg) result = true;
          }
        }
      }
      if (ctx) ctx.cardSurfaceCache.set(el, result);
      return result;
    };
    fn.getControlTextRatio = (el) => {
      const totalLen = (el.textContent || "").replace(/\s+/g, " ").trim().length;
      if (totalLen === 0) return { totalLen: 0, ctrlLen: 0, ratio: 1 };
      const ctrls = el.querySelectorAll(
        'a, button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="tab"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"]'
      );
      let ctrlLen = 0;
      const counted = [];
      for (let i = 0; i < ctrls.length && i < 40; i++) {
        const c = ctrls[i];
        let nested = false;
        for (let j = 0; j < counted.length; j++) {
          if (counted[j].contains(c)) {
            nested = true;
            break;
          }
        }
        if (nested) continue;
        counted.push(c);
        ctrlLen += (c.textContent || "").replace(/\s+/g, " ").trim().length;
      }
      return { totalLen, ctrlLen, ratio: Math.min(1, ctrlLen / totalLen) };
    };
    fn.extractStaticContainerTitle = (el, kind) => {
      const rawAria = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 85);
      if (rawAria && !/^(?:card|item|section|container|widget|list|group|panel)$/i.test(rawAria)) {
        return rawAria;
      }
      const rr = el.getBoundingClientRect();
      const headings = el.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]');
      for (let hi = 0; hi < headings.length && hi < 6; hi++) {
        const hEl = headings[hi];
        if (hEl.closest && hEl.closest('button, [role="button"], [role="tab"], [role="option"], [role="menuitem"]')) continue;
        const hr = hEl.getBoundingClientRect();
        if (hr.width < 4 || hr.height < 4) continue;
        if (rr.height > 180 && hr.top > rr.top + Math.max(140, rr.height * 0.55)) continue;
        const ht = fn.sanitize(hEl.textContent || "", 85);
        if (ht && ht.length >= 2) return ht;
      }
      const titleCands = el.querySelectorAll('[class*="title" i], [class*="name" i], [class*="author" i], [class*="heading" i], strong, b, a[href]');
      const ctrlTotal = el.querySelectorAll('a[href], button, [role="button"], [role="tab"]').length;
      for (let ti = 0; ti < titleCands.length && ti < 16; ti++) {
        const tc = titleCands[ti];
        if (tc.closest && tc.closest('button, input, select, textarea, [role="button"], [role="tab"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"]')) {
          continue;
        }
        if (tc.closest && tc.closest("label")?.querySelector('input[type="checkbox"], input[type="radio"]')) {
          continue;
        }
        if (tc.tagName === "A") {
          if (kind === "comment" || kind === "reply") {
            const aTxt = fn.sanitize(tc.textContent || "", 85);
            if (aTxt && aTxt.length >= 2) return aTxt;
          }
          const tr = tc.getBoundingClientRect();
          const isNearTop = tr.top <= rr.top + 80;
          const looksLikeTitleLink = ctrlTotal <= 2 || Boolean(tc.querySelector("h1, h2, h3, h4, strong, b")) || tr.height >= 22;
          if (!isNearTop || !looksLikeTitleLink) continue;
        }
        const tt = fn.sanitize(tc.textContent || "", 85);
        if (tt && tt.length >= 2 && !/^(?:[₹$€£+\-\d.,%\s]+|new|hot|sale|save|save\s+more|off|beta|pro|free|ad|sponsored|popular)$/i.test(tt) && !(tt === tt.toUpperCase() && tt.length <= 16 && /[A-Z]/.test(tt) && !/\s/.test(tt))) {
          return tt;
        }
      }
      const stack = [];
      for (let c = el.childNodes.length - 1; c >= 0; c--) {
        stack.push(el.childNodes[c]);
      }
      let steps = 0;
      while (stack.length > 0 && steps < 180) {
        steps++;
        const n = stack.pop();
        if (n.nodeType === 3) {
          const st = fn.sanitize(n.nodeValue || "", 85);
          if (st.length >= 2 && st.length <= 64 && !/^[\s|/\-•·›»<>:;,.()\[\]{}—–₹$€£%0-9]+$/.test(st) && !/^(?:new|hot|sale|save|save\s+more|off|beta|pro|free|ad|sponsored|popular|select\s+to\s+avail\s+benefits)$/i.test(st) && !(st === st.toUpperCase() && st.length <= 16 && /[A-Z]/.test(st))) {
            const wordCount = st.split(/\s+/).length;
            if (wordCount <= 8 && !/[.!?]$/.test(st)) {
              return st;
            }
          }
          continue;
        }
        if (n.nodeType !== 1) continue;
        const ce = n;
        const ct = ce.tagName;
        if (!ct || ct === "SCRIPT" || ct === "STYLE" || ct === "NOSCRIPT" || ct === "SVG" || ct === "BUTTON" || ct === "INPUT" || ct === "SELECT" || ct === "TEXTAREA") {
          continue;
        }
        if (ct === "A" && ce.hasAttribute("href")) continue;
        const cr = (ce.getAttribute("role") || "").toLowerCase();
        if (cr === "button" || cr === "link" || cr === "tab" || cr === "menuitem" || cr === "option" || cr === "combobox" || cr === "spinbutton" || cr === "switch" || cr === "checkbox" || cr === "radio") {
          continue;
        }
        if (ct === "LABEL" && ce.querySelector && ce.querySelector('input[type="radio"], input[type="checkbox"]')) {
          continue;
        }
        const ccs = window.getComputedStyle(ce);
        if (!ccs || ccs.display === "none" || ccs.visibility === "hidden") continue;
        if (ccs.cursor === "pointer" && ce.childElementCount <= 2 && (ce.textContent || "").trim().length <= 45) continue;
        for (let k = ce.childNodes.length - 1; k >= 0; k--) {
          stack.push(ce.childNodes[k]);
        }
      }
      return "";
    };
    fn.extractReadableBlockText = (el, maxLen, skipButtons = false) => {
      const INLINE_SKIP_TAGS = {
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
        VIDEO: 1
      };
      let out = "";
      const stack = [];
      for (let c = el.childNodes.length - 1; c >= 0; c--) {
        stack.push(el.childNodes[c]);
      }
      let steps = 0;
      while (stack.length > 0 && steps < 1200 && out.length < maxLen + 60) {
        steps++;
        const n = stack.pop();
        if (n.nodeType === 3) {
          const raw = (n.nodeValue || "").replace(/\s+/g, " ");
          const trimmed = raw.trim();
          if (!trimmed) continue;
          if (!out) {
            out = trimmed;
          } else {
            const needSpace = !/\s$/.test(out) && !/^[,.;:!?)\]}'"]/.test(trimmed) && !/[([{'"]$/.test(out);
            out += (needSpace ? " " : "") + trimmed;
          }
          continue;
        }
        if (n.nodeType !== 1) continue;
        const ce = n;
        const ct = ce.tagName;
        if (!ct || INLINE_SKIP_TAGS[ct]) continue;
        if (ct === "BR") {
          if (out && !/\s$/.test(out)) out += " ";
          continue;
        }
        if (ce.hidden === true || ce.getAttribute("aria-hidden") === "true" || ce.hasAttribute("inert")) continue;
        if (skipButtons) {
          const cRole = (ce.getAttribute("role") || "").toLowerCase();
          if (ct === "BUTTON" || cRole === "button" || cRole === "switch" || cRole === "checkbox" || cRole === "radio") continue;
        }
        const ccs = window.getComputedStyle(ce);
        if (!ccs || ccs.display === "none" || ccs.visibility === "hidden" || Number(ccs.opacity) <= 0) continue;
        if (ccs.clip === "rect(0px, 0px, 0px, 0px)" || ccs.clipPath && ccs.clipPath.includes("inset(50%)")) continue;
        for (let k = ce.childNodes.length - 1; k >= 0; k--) {
          stack.push(ce.childNodes[k]);
        }
      }
      return fn.sanitize(out, maxLen);
    };
    fn.isInlineVisualParagraph = (el) => {
      const tag = el.tagName;
      if (tag !== "DIV" && tag !== "SECTION" && tag !== "ARTICLE" && tag !== "SPAN" && tag !== "LABEL") return false;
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
        const ke = k;
        const kt = ke.tagName;
        if (!kt || kt === "SCRIPT" || kt === "STYLE" || kt === "NOSCRIPT" || kt === "SVG" || kt === "BR") continue;
        const kcs = window.getComputedStyle(ke);
        if (!kcs || kcs.display === "none" || kcs.visibility === "hidden" || Number(kcs.opacity) <= 0) continue;
        if ((ke.textContent || "").trim().length > 0) hasText = true;
        const disp = (kcs.display || "").toLowerCase();
        if (disp.startsWith("inline") || disp === "contents") {
          inlineChildCount++;
        } else {
          blockChildCount++;
        }
      }
      if (!hasText) return false;
      if (blockChildCount === 0) return true;
      return blockChildCount === 0 || inlineChildCount >= 2 && blockChildCount <= 1 && !el.querySelector("div div");
    };
    fn.extractTableRowCells = (trEl, onlyNonInteractive = false) => {
      const cells = [];
      const kids = trEl.children;
      for (let i = 0; i < kids.length && i < 18; i++) {
        const cell = kids[i];
        const ct = cell.tagName;
        const cRole = (cell.getAttribute("role") || "").toLowerCase();
        if (ct !== "TD" && ct !== "TH" && cRole !== "cell" && cRole !== "gridcell" && cRole !== "columnheader" && cRole !== "rowheader") {
          continue;
        }
        if (cell.hidden === true || cell.getAttribute("aria-hidden") === "true") continue;
        const ccs = window.getComputedStyle(cell);
        if (!ccs || ccs.display === "none" || ccs.visibility === "hidden" || Number(ccs.opacity) <= 0) continue;
        if (onlyNonInteractive && cell.querySelector(
          'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="switch"]'
        )) {
          continue;
        }
        const txt = fn.extractReadableBlockText(cell, 320, false);
        if (txt) cells.push(txt);
      }
      return cells;
    };
    fn.hasMatchingCardSibling = (el, rr) => {
      if (!el.parentElement || el.parentElement.children.length < 2) return false;
      const pKids = el.parentElement.children;
      for (let sk = 0; sk < pKids.length && sk < 24; sk++) {
        const sib = pKids[sk];
        if (sib === el || sib.tagName !== el.tagName) continue;
        const sr = sib.getBoundingClientRect();
        if (sr.width < 90 || sr.height < 44) continue;
        const widthMatch = Math.abs(sr.width - rr.width) <= Math.max(48, rr.width * 0.35);
        const heightMatch = Math.abs(sr.height - rr.height) <= Math.max(64, rr.height * 0.45);
        const sameRow = Math.abs(sr.top - rr.top) <= 24;
        const sameCol = Math.abs(sr.left - rr.left) <= 28;
        const sibHasCtrl = Boolean(sib.querySelector('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"]'));
        if (!sibHasCtrl) continue;
        if (sameRow && widthMatch && heightMatch || !sameRow && sameCol && widthMatch) {
          return true;
        }
      }
      return false;
    };
    fn.classifyContainerGroup = (el, tag, roleAttr, curStack, curDepth, inModal, nT, nB, docVw, docVh, isMain, groupCounter) => {
      if (curStack.length >= 7) return null;
      const top = curStack.length > 0 ? curStack[curStack.length - 1] : null;
      const insideEntity = curStack.some((g) => g.kind === "card" || g.kind === "row" || g.kind === "item" || g.kind === "comment" || g.kind === "reply");
      const isRegionTag = tag === "HEADER" || tag === "FOOTER" || tag === "ASIDE" || tag === "NAV" || roleAttr === "banner" || roleAttr === "contentinfo" || roleAttr === "complementary" || roleAttr === "navigation";
      if (isRegionTag && !inModal) {
        if ((tag === "HEADER" || tag === "FOOTER" || roleAttr === "banner" || roleAttr === "contentinfo") && insideEntity) {
          return null;
        }
        const rRole = roleAttr === "banner" ? "header" : roleAttr === "contentinfo" ? "footer" : roleAttr === "complementary" ? "aside" : roleAttr || (tag === "NAV" ? "navigation" : tag.toLowerCase());
        if (curStack.some((g) => g.kind === rRole)) return null;
        const rr2 = el.getBoundingClientRect();
        if (rr2.bottom <= nT + 2 || rr2.top >= nB - 2) return null;
        if (rRole === "header" && (rr2.height < 24 || rr2.height > 320 || Boolean(el.querySelector('main, [role="main"]')))) return null;
        if (rRole === "footer" && rr2.height < 20) return null;
        if (rRole === "aside" && (rr2.width < 80 || rr2.height < 80)) return null;
        if (rRole === "navigation" && (rr2.width < 30 || rr2.height < 12)) return null;
        const rName = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 60);
        return {
          id: ++groupCounter.val,
          kind: rRole,
          label: rName ? `${rRole} "${rName}"` : rRole,
          rawTitle: rName || void 0,
          collapsible: false,
          baseDepth: curDepth
        };
      }
      if (!inModal && !insideEntity && !roleAttr && (tag === "DIV" || tag === "UL")) {
        const rr2 = el.getBoundingClientRect();
        if (rr2.bottom > nT + 2 && rr2.top < nB - 2) {
          const insideHeader = curStack.some((g) => g.kind === "header");
          const insideMainAnc = Boolean(el.closest && el.closest('main, [role="main"], article, dialog, form'));
          const hdrH1 = el.querySelector("h1");
          const hasLargeHeroH1 = Boolean(hdrH1 && (hdrH1.getBoundingClientRect().height > 44 || (hdrH1.textContent || "").trim().length > 32));
          if (tag === "DIV" && isMain && !insideMainAnc && !insideHeader && !curStack.some((g) => g.kind === "navigation" || g.kind === "tablist" || g.kind === "footer" || g.kind === "aside") && rr2.top >= -4 && rr2.top <= 56 && rr2.bottom <= 170 && rr2.height >= 36 && rr2.height <= 125 && rr2.width >= docVw * 0.72 && !hasLargeHeroH1 && !el.querySelector('main, header, footer, nav, [role="main"]')) {
            const hdrCtrls = el.querySelectorAll('a, button, input:not([type="hidden"]), [role="button"], [role="link"], [role="tab"]').length;
            if (hdrCtrls >= 2 && hdrCtrls <= 32) {
              return {
                id: ++groupCounter.val,
                kind: "header",
                label: "header",
                collapsible: false,
                baseDepth: curDepth
              };
            }
          }
          if (!curStack.some((g) => g.kind === "navigation" || g.kind === "tablist") && rr2.width >= Math.min(220, docVw * 0.2) && rr2.height >= 28 && rr2.height <= 115 && !el.querySelector('main, header, footer, [role="main"], h1, input:not([type="hidden"]), textarea, select') && fn.isHorizontalRowLayout(el, rr2)) {
            const kids = fn.getVisibleLayoutKids(el);
            if (kids.length >= 3 && kids.length <= 16) {
              let linkItemCount = 0;
              let anchorTagCount = 0;
              let btnTabCount = 0;
              for (let ki = 0; ki < kids.length; ki++) {
                const k = kids[ki];
                const kt = (k.textContent || "").replace(/\s+/g, " ").trim();
                if (!kt || kt.length > 36) continue;
                const kTag = k.tagName;
                const kRole = (k.getAttribute("role") || "").toLowerCase();
                if (kTag === "A" || Boolean(k.querySelector && k.querySelector("a"))) {
                  anchorTagCount++;
                  linkItemCount++;
                } else if (kRole === "tab" || kRole === "link" || Boolean(k.querySelector && k.querySelector('[role="tab"], [role="link"]'))) {
                  linkItemCount++;
                } else if (kTag === "BUTTON" || k.querySelectorAll && k.querySelectorAll('button, [role="button"]').length === 1 && !k.querySelector("input, select")) {
                  btnTabCount++;
                }
              }
              const totalNavItems = linkItemCount + btnTabCount;
              const isAnchorNav = anchorTagCount >= 3 || linkItemCount >= 3 && rr2.top <= 260;
              const isButtonTabStrip = !isAnchorNav && totalNavItems >= 3 && totalNavItems >= kids.length - 1 && rr2.top <= 280;
              if (isAnchorNav || isButtonTabStrip) {
                const nKind = anchorTagCount >= 2 || linkItemCount > btnTabCount ? "navigation" : "tablist";
                const nName = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 60);
                return {
                  id: ++groupCounter.val,
                  kind: nKind,
                  label: nName ? `${nKind} "${nName}"` : nKind,
                  rawTitle: nName || void 0,
                  collapsible: false,
                  baseDepth: curDepth
                };
              }
            }
          }
        }
      }
      if (roleAttr === "toolbar" || roleAttr === "tablist" || roleAttr === "tree" || roleAttr === "group") {
        if (top && top.kind === roleAttr) return null;
        const rr2 = el.getBoundingClientRect();
        if (rr2.width < 24 || rr2.height < 16 || rr2.bottom <= nT + 2 || rr2.top >= nB - 2) return null;
        const gName = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 55);
        if (roleAttr === "group") {
          const ctrlCount2 = el.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="checkbox"], [role="switch"]').length;
          if (!gName && (ctrlCount2 < 2 || curStack.length === 0 || rr2.height > 420)) return null;
        }
        return {
          id: ++groupCounter.val,
          kind: roleAttr,
          label: gName ? `${roleAttr} "${gName}"` : roleAttr,
          rawTitle: gName || void 0,
          collapsible: roleAttr === "group" && !gName,
          baseDepth: curDepth
        };
      }
      const isDetailsOpen = tag === "DETAILS" && el.hasAttribute("open");
      const isFieldset = tag === "FIELDSET";
      const isSectionRole = tag === "SECTION" || roleAttr === "region";
      const secClsId = `${typeof el.className === "string" ? el.className : ""} ${el.id || ""} ${el.getAttribute("data-testid") || ""}`;
      const isEntityHint = /\b(?:card|product|tile|sku|item|listing|result|widget|post|message|notification|todo|task|comment|reply|thread)\b/i.test(secClsId);
      const insideSidebarOrNav = curStack.some((g) => g.kind === "aside" || g.kind === "navigation");
      let isTitledDivPanel = false;
      if (tag === "DIV" && !roleAttr && el.childElementCount >= 2 && !insideEntity && !isEntityHint) {
        const firstChild = el.firstElementChild;
        if (firstChild) {
          const fTag = firstChild.tagName;
          const hasExpHead = firstChild.getAttribute("aria-expanded") === "true";
          const hasHeadingTop = /^H[1-6]$/.test(fTag) || firstChild.getAttribute("role") === "heading";
          if (hasExpHead || insideSidebarOrNav && hasHeadingTop) {
            isTitledDivPanel = true;
          } else {
            const rrCheck = el.getBoundingClientRect();
            const directHead = el.querySelector(
              ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > [role="heading"], :scope > div > h1, :scope > div > h2, :scope > div > h3, :scope > div > h4'
            );
            const headingCount = el.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]').length;
            if (directHead && rrCheck.width >= 160 && rrCheck.width <= docVw * 0.92 && rrCheck.height >= 64 && rrCheck.height <= Math.max(1200, docVh * 1.4) && (headingCount === 1 || headingCount === 2 && directHead.tagName === "H1") && !el.querySelector('main, header, footer, [role="main"]') && !fn.hasMatchingCardSibling(el, rrCheck) && (fn.hasVisualCardSurface(el, rrCheck, docVw) || rrCheck.width <= 760 || directHead.tagName === "H1" || directHead.tagName === "H2")) {
              const hr = directHead.getBoundingClientRect();
              if (hr.top <= rrCheck.top + 64) {
                isTitledDivPanel = true;
              }
            }
          }
        }
      }
      if ((isDetailsOpen || isFieldset || isSectionRole || isTitledDivPanel) && !insideEntity) {
        const rr2 = el.getBoundingClientRect();
        if (rr2.width >= 80 && rr2.height >= 32 && rr2.bottom > nT + 2 && rr2.top < nB - 2 && !el.querySelector('main, header, footer, [role="main"]')) {
          const intControls2 = el.querySelectorAll(
            'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"]'
          );
          const elTextLen = (el.textContent || "").trim().length;
          if (intControls2.length <= 45 && (intControls2.length >= 1 || elTextLen >= 18)) {
            let sTitle = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 85);
            if (!sTitle && isDetailsOpen) {
              const sumEl = el.querySelector(":scope > summary");
              if (sumEl) sTitle = fn.sanitize(sumEl.textContent || "", 85);
            }
            if (!sTitle && isFieldset) {
              const legEl = el.querySelector(":scope > legend");
              if (legEl) sTitle = fn.sanitize(legEl.textContent || "", 85);
            }
            if (!sTitle) {
              const headCand = el.querySelector(
                ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > [role="heading"], :scope > [aria-expanded="true"], :scope > div > h1, :scope > div > h2, :scope > div > h3, :scope > div > h4'
              );
              if (headCand) {
                const hr = headCand.getBoundingClientRect();
                if (hr.top <= rr2.top + 64) {
                  sTitle = fn.sanitize(headCand.getAttribute("aria-label") || headCand.textContent || "", 85);
                }
              }
            }
            if (sTitle && curStack.some((g) => g.rawTitle && g.rawTitle.toLowerCase() === sTitle.toLowerCase())) {
              return null;
            }
            if (sTitle || isSectionRole && (intControls2.length >= 2 || elTextLen >= 40) && rr2.height <= 960) {
              return {
                id: ++groupCounter.val,
                kind: "section",
                label: sTitle ? `section "${sTitle}"` : "section",
                rawTitle: sTitle || void 0,
                collapsible: !sTitle,
                baseDepth: curDepth
              };
            }
          }
        }
      }
      const isRowTag = tag === "TR" || roleAttr === "row";
      const isArticleTag = tag === "ARTICLE" || roleAttr === "article";
      const isListItemTag = tag === "LI" || roleAttr === "listitem";
      const isCommentRole = roleAttr === "comment";
      const isCandidateDiv = (tag === "DIV" || tag === "SECTION") && !roleAttr && el.childElementCount >= 2;
      if (!isRowTag && !isArticleTag && !isListItemTag && !isCommentRole && !isCandidateDiv) return null;
      if (isCandidateDiv && el.childElementCount > 40) return null;
      if (isRowTag && el.closest && el.closest("thead")) return null;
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
        const rawLen = (el.textContent || "").trim().length;
        if (rawLen < 24) return null;
      }
      if (ctrlCount === 1 && !isRowTag) {
        const c0 = intControls[0];
        const c0Txt = fn.sanitize(c0.getAttribute("aria-label") || c0.textContent || "", 80).toLowerCase();
        const boxTxt = fn.sanitize(el.textContent || "", 120).toLowerCase();
        const hasIconOnlyCtrl = !c0Txt || Boolean(c0.querySelector("svg") && !(c0.textContent || "").trim());
        if (!hasIconOnlyCtrl && (!boxTxt || boxTxt === c0Txt || boxTxt.length <= c0Txt.length + 4)) {
          return null;
        }
      }
      const clsId = `${typeof el.className === "string" ? el.className : ""} ${el.id || ""} ${el.getAttribute("data-testid") || ""}`;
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
        const standaloneVisualCard = !hasCardHint && hasSurface && !isHorizRow && rr.height >= 72 && rr.width <= Math.min(920, docVw * 0.78) && (ctrlCount >= 2 && (hasHeading || ctrlStats.totalLen > ctrlStats.ctrlLen + 10) || ctrlCount === 0 && hasHeading && ctrlStats.totalLen >= 28);
        if (!hasCardHint && !hasCardSibling && !standaloneVisualCard) return null;
        if (!hasCardHint && ctrlCount === 1) {
          const c0 = intControls[0];
          const hasIconOnlyCtrl = Boolean(c0.querySelector("svg") && !(c0.textContent || "").trim());
          if (!hasIconOnlyCtrl) return null;
        }
        if (!hasCardHint && !hasCardSibling && hasHeading && rr.width > Math.max(620, docVw * 0.48)) {
          promoteWideHeadingToSection = true;
        }
      }
      const hasParentComment = curStack.some((g) => g.kind === "comment" || g.kind === "reply");
      const kind = isRowTag ? "row" : hasCommentHint ? hasParentComment ? "reply" : "comment" : isListItemTag ? "item" : promoteWideHeadingToSection ? "section" : "card";
      const lbl = fn.extractStaticContainerTitle(el, kind);
      if (lbl && curStack.some((g) => g.rawTitle && g.rawTitle.toLowerCase() === lbl.toLowerCase())) {
        return null;
      }
      return {
        id: ++groupCounter.val,
        kind,
        label: lbl ? `${kind} "${lbl}"` : kind,
        rawTitle: lbl || void 0,
        collapsible: (kind === "card" || kind === "section") && !lbl,
        baseDepth: curDepth
      };
    };
  }

  // src/browser/browserDomObserver.ts
  function registerBrowserDomObserver() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.sanitize = (raw, maxLen) => {
      if (raw === void 0 || raw === null) return "";
      const cleaned = String(raw).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").replace(/"/g, "'").trim();
      if (cleaned.length <= maxLen) return cleaned;
      const sliced = cleaned.slice(0, maxLen);
      if (maxLen >= 180 && !/\s/.test(cleaned.charAt(maxLen))) {
        const lastSpace = sliced.lastIndexOf(" ");
        if (lastSpace >= Math.floor(maxLen * 0.65)) {
          return sliced.slice(0, lastSpace).trimEnd();
        }
      }
      return sliced.trimEnd();
    };
    if (!w2.__aiObsInstalled && document.documentElement) {
      w2.__aiObsInstalled = true;
      w2.__aiDomEpoch = (w2.__aiDomEpoch || 0) + 1;
      w2.__aiMajorDomEpoch = (w2.__aiMajorDomEpoch || 0) + 1;
      const NOISE_TAGS = {
        SVG: 1,
        IMG: 1,
        PICTURE: 1,
        SOURCE: 1,
        VIDEO: 1,
        SCRIPT: 1,
        STYLE: 1,
        LINK: 1,
        META: 1,
        NOSCRIPT: 1
      };
      fn.bump = (records) => {
        let anyMeaningful = false;
        let anyMajor = false;
        if (Array.isArray(records) && records.length > 0) {
          for (let ri = 0; ri < records.length; ri++) {
            const rec = records[ri];
            const t = rec?.target;
            if (!t) {
              anyMeaningful = true;
              anyMajor = true;
              break;
            }
            const elTarget = t.nodeType === 1 ? t : t.parentElement;
            const tTag = elTarget && elTarget.tagName ? String(elTarget.tagName).toUpperCase() : "";
            if (elTarget && (elTarget.ownerSVGElement || NOISE_TAGS[tTag])) continue;
            const isAriaHiddenFlip = rec.type === "attributes" && rec.attributeName === "aria-hidden";
            if (!isAriaHiddenFlip && elTarget && elTarget.closest && elTarget.closest('[aria-hidden="true"], [inert]')) {
              continue;
            }
            if (rec.type === "attributes") {
              const attr = rec.attributeName;
              if (attr === "class") {
                anyMeaningful = true;
                const role = t.getAttribute ? String(t.getAttribute("role") || "").toLowerCase() : "";
                if (tTag === "DIALOG" || role === "dialog" || role === "menu" || role === "listbox" || role === "option" || role === "combobox" || role === "tab" || role === "alert") {
                  anyMajor = true;
                }
              } else {
                anyMeaningful = true;
                anyMajor = true;
              }
            } else if (rec.type === "childList") {
              let hasNonTrivial = false;
              const added = rec.addedNodes;
              const removed = rec.removedNodes;
              if (added) {
                for (let a = 0; a < added.length; a++) {
                  const an = added[a];
                  if (an.nodeType === 3) {
                    if (an.nodeValue && an.nodeValue.trim()) {
                      hasNonTrivial = true;
                      break;
                    }
                  } else if (an.nodeType === 1) {
                    const at = String(an.tagName || "").toUpperCase();
                    if (!NOISE_TAGS[at]) {
                      hasNonTrivial = true;
                      break;
                    }
                  }
                }
              }
              if (!hasNonTrivial && removed) {
                for (let r = 0; r < removed.length; r++) {
                  const rn = removed[r];
                  if (rn.nodeType === 3) {
                    if (rn.nodeValue && rn.nodeValue.trim()) {
                      hasNonTrivial = true;
                      break;
                    }
                  } else if (rn.nodeType === 1) {
                    const rt = String(rn.tagName || "").toUpperCase();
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
        if (anyMeaningful) w2.__aiDomEpoch = (w2.__aiDomEpoch || 0) + 1;
        if (anyMajor) w2.__aiMajorDomEpoch = (w2.__aiMajorDomEpoch || 0) + 1;
      };
      try {
        const obs = new MutationObserver(fn.bump);
        obs.observe(document.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: [
            "class",
            "hidden",
            "disabled",
            "aria-expanded",
            "aria-selected",
            "aria-checked",
            "aria-hidden",
            "inert",
            "open",
            "value"
          ]
        });
        w2.__aiObs = obs;
      } catch {
      }
      document.addEventListener("input", fn.bump, true);
      document.addEventListener("change", fn.bump, true);
      document.addEventListener("toggle", fn.bump, true);
    }
  }

  // src/browser/browserDomWalker.ts
  function runBrowserVtrRender({
    offX: fOffX,
    offY: fOffY,
    vw,
    vh,
    isMain,
    includeProse,
    iconCacheEpoch = 0,
    includeAllIconSvgs = false
  }) {
    const w2 = window;
    const fn = w2.__aiVtr;
    if (w2.__aiSentIconEpoch !== iconCacheEpoch || !w2.__aiSentIconHashes) {
      w2.__aiSentIconEpoch = iconCacheEpoch;
      w2.__aiSentIconHashes = /* @__PURE__ */ new Set();
    }
    const tWalkStart = performance.now();
    const walkCtx = {
      csCache: /* @__PURE__ */ new WeakMap(),
      rectCache: /* @__PURE__ */ new WeakMap(),
      opaqueCache: /* @__PURE__ */ new WeakMap(),
      pointStackCache: /* @__PURE__ */ new Map(),
      textVisCache: /* @__PURE__ */ new WeakMap(),
      visibleKidsCache: /* @__PURE__ */ new WeakMap(),
      cardSurfaceCache: /* @__PURE__ */ new WeakMap(),
      sentIconHashes: w2.__aiSentIconHashes,
      includeAllIconSvgs: Boolean(includeAllIconSvgs),
      hitTests: 0,
      styleReads: 0,
      rectReads: 0
    };
    fn._ctx = walkCtx;
    fn.getCs = (el) => {
      const cached = walkCtx.csCache.get(el);
      if (cached) return cached;
      walkCtx.styleReads++;
      const cs = window.getComputedStyle(el);
      walkCtx.csCache.set(el, cs);
      return cs;
    };
    fn.getRect = (el) => {
      const cached = walkCtx.rectCache.get(el);
      if (cached) return cached;
      walkCtx.rectReads++;
      const r = el.getBoundingClientRect();
      walkCtx.rectCache.set(el, r);
      return r;
    };
    const refMap = /* @__PURE__ */ new Map();
    w2.__aiRefs = refMap;
    let refSeq = 0;
    const docEl = document.scrollingElement || document.documentElement;
    const body = document.body;
    const docVw = window.innerWidth || vw || 1280;
    const docVh = window.innerHeight || vh || 800;
    const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
    const pageScrollHeight = Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0, docVh);
    const pageMaxScrollY = Math.max(0, pageScrollHeight - docVh);
    const discovery = fn.discoverModalsAndPortals(docVw, docVh, isMain, body);
    const activeModalEl = discovery.activeModalEl;
    const isBlockingModal = discovery.isBlockingModal;
    const deepActiveEl = discovery.deepActiveEl;
    const walkRoots = discovery.walkRoots;
    const portalRootSet = discovery.portalRootSet;
    const floatingPortalSet = discovery.floatingPortalSet || /* @__PURE__ */ new Set();
    const inlineFieldPopupSet = discovery.inlineFieldPopupSet;
    const extraPortalRoots = discovery.extraPortalRoots;
    const attachedPortalsByOwner = discovery.attachedPortalsByOwner;
    const portalOverlayHints = discovery.portalOverlayHints;
    const SKIP_TAGS = {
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
      SYMBOL: 1
    };
    const SVG_INNER = {
      PATH: 1,
      CIRCLE: 1,
      RECT: 1,
      LINE: 1,
      POLYGON: 1,
      POLYLINE: 1,
      ELLIPSE: 1,
      USE: 1,
      G: 1,
      TSPAN: 1
    };
    const CONTAINER_SCROLL_TAGS = {
      DIV: 1,
      SECTION: 1,
      MAIN: 1,
      ASIDE: 1,
      NAV: 1,
      UL: 1,
      OL: 1,
      ARTICLE: 1,
      DIALOG: 1,
      FORM: 1
    };
    const NATIVE_INTERACTIVE_ROLES = {
      button: "button",
      link: "link",
      textbox: "textbox",
      searchbox: "searchbox",
      combobox: "combobox",
      listbox: "listbox",
      option: "option",
      checkbox: "checkbox",
      radio: "radio",
      switch: "switch",
      tab: "tab",
      menuitem: "menuitem",
      menuitemcheckbox: "menuitemcheckbox",
      menuitemradio: "menuitemradio",
      treeitem: "treeitem",
      slider: "slider",
      spinbutton: "spinbutton"
    };
    const LEAF_INTERACTIVE_ROLES = {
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
      canvas: 1
    };
    const rawPanes = [];
    let modalPane = null;
    let largestInnerPane = null;
    const entries = [];
    const groupCounter = { val: 0 };
    const uniqueIconSvgs = [];
    const seenIconHashes = /* @__PURE__ */ new Set();
    const inlineBlockSeqMap = /* @__PURE__ */ new WeakMap();
    let inlineBlockSeq = 0;
    const seenCenters = [];
    const MAX_VIEWPORT_ELS = isMain ? 320 : 90;
    const RESERVED_WORKSPACE_SLOTS = isMain ? 30 : 0;
    const GENERAL_VIEWPORT_CAP = MAX_VIEWPORT_ELS - RESERVED_WORKSPACE_SLOTS;
    const MAX_CHROME_INTERACTIVE = isMain ? 120 : 90;
    const MAX_FRAME_ENTRIES = isMain ? 680 : 180;
    let emittedInteractive = 0;
    let hoverRevealEmitted = 0;
    const MAX_HOVER_REVEAL = isMain ? 60 : 20;
    let chromeInteractive = 0;
    const overflowChromeEntries = [];
    let emittedProseChars = 0;
    let aboveTextChars = 0;
    let belowTextChars = 0;
    const belowHeadingSamples = [];
    const seenBelowHeadings = /* @__PURE__ */ new Set();
    let offscreenAboveCount = 0;
    let offscreenBelowCount = 0;
    const offscreenAboveSamples = [];
    const offscreenBelowSamples = [];
    const seenOffAbove = /* @__PURE__ */ new Set();
    const seenOffBelow = /* @__PURE__ */ new Set();
    let hasCanvas = false;
    let hasWorkspaceCanvas = false;
    let canvasCount = 0;
    let maxCanvasArea = 0;
    let maxCanvasRect = null;
    let canvasCursor = "";
    let largeSvgChartCount = 0;
    let gridRoleCount = 0;
    let formulaNameHints = 0;
    let largestContentEditableArea = 0;
    let contentEditableCount = 0;
    let blockEditorHints = 0;
    if (document.querySelectorAll("[data-block-id]").length >= 3) blockEditorHints += 2;
    if (document.querySelector('.ProseMirror, [data-slate-editor="true"], [data-lexical-editor="true"], .notion-page-content, .bn-editor')) {
      blockEditorHints += 2;
    }
    let saasViewHints = 0;
    let sidebarSplitDetected = false;
    if (isMain && docVw >= 900) {
      const sideNodes = document.querySelectorAll('aside, nav, [role="tree"], [class*="sidebar" i], [id*="sidebar" i], .notion-sidebar');
      for (let si = 0; si < sideNodes.length && si < 12; si++) {
        const sEl = sideNodes[si];
        const sr = sEl.getBoundingClientRect();
        if (sr.width >= 120 && sr.width <= 370 && sr.height >= 260 && sr.left <= 60 && sEl.querySelectorAll('a, button, [role="treeitem"], [role="button"]').length >= 3) {
          sidebarSplitDetected = true;
          break;
        }
      }
    }
    const tableCols = fn.collectTableColumnHeaders(isMain, docVw, docVh, body);
    let richToolbarHints = 0;
    let drawingToolHints = 0;
    let zoomPercentHints = 0;
    let filterControlHints = 0;
    let visibleIframeCount = 0;
    let visitedElements = 0;
    const collectedHrefs = [];
    const seenCollectedHrefs = /* @__PURE__ */ new Set();
    const TEXT_SKIP = {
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
      INPUT: 1
    };
    const INTERACTIVE_DESC_SEL = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="treeitem"], [role="slider"], [role="spinbutton"], [role="gridcell"], [contenteditable="true"], [contenteditable="plaintext-only"], [tabindex="0"]';
    const PRUNE_CONTAINER_TAGS = {
      DIV: 1,
      SECTION: 1,
      ARTICLE: 1,
      LI: 1,
      UL: 1,
      OL: 1,
      TR: 1,
      ASIDE: 1,
      FOOTER: 1
    };
    const OFFSCREEN_INT_SEL = 'a[href],button,input:not([type="hidden"]),select,textarea,[role="button"],[role="link"]';
    const dfsStack = [...walkRoots];
    const openOverlayRootSet = new Set(extraPortalRoots);
    while (dfsStack.length > 0 && visitedElements < 18e3) {
      if (visitedElements > 0 && (visitedElements & 127) === 0 && entries.length >= 25 && performance.now() - tWalkStart > 900) {
        break;
      }
      const cur = dfsStack.pop();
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
            inTextBlock: cur.inTextBlock,
            inNavChrome: cur.inNavChrome,
            skipUi: cur.skipUi,
            inChrome: cur.inChrome,
            inHoverReveal: cur.inHoverReveal,
            inPopover: Boolean(cur.inPopover),
            hasInteractiveAncestor: cur.hasInteractiveAncestor,
            inAriaHiddenStepper: Boolean(cur.inAriaHiddenStepper),
            popupListRole: cur.popupListRole,
            groupStack: cur.groupStack
          });
        }
        continue;
      }
      if (node.nodeType === 3) {
        if (includeProse && !cur.inTextBlock && !cur.inNavChrome && !cur.hasInteractiveAncestor && !cur.skipUi && !cur.inHoverReveal && entries.length < MAX_FRAME_ENTRIES - 40) {
          const parentEl = node.parentElement;
          if (parentEl && !TEXT_SKIP[parentEl.tagName]) {
            const rawVal = node.nodeValue;
            if (rawVal) {
              const cleanTxt = fn.sanitize(rawVal, 4e3);
              const norm = cleanTxt.toLowerCase();
              if (cleanTxt.length >= 2 && !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(cleanTxt) && !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm)))) {
                const pr = fn.getRect(parentEl);
                if (pr.width >= 4 && pr.height >= 4) {
                  if (pr.bottom <= cur.cT + 2) {
                    aboveTextChars += cleanTxt.length + 1;
                  } else if (pr.top >= cur.cB - 2) {
                    belowTextChars += cleanTxt.length + 1;
                  } else if (pr.right > cur.cL + 2 && pr.left < cur.cR - 2) {
                    const textVis = fn.isTextOrHeadingVisibleOnScreen(
                      parentEl,
                      pr,
                      cur.cT,
                      cur.cB,
                      cur.cL,
                      cur.cR,
                      docVw,
                      docVh,
                      body
                    );
                    if (!textVis) {
                      if (pr.top < Math.max(120, cur.cT + 90)) {
                        aboveTextChars += cleanTxt.length + 1;
                      }
                    } else {
                      const blockHost = (parentEl.closest ? parentEl.closest("p, div, li, section, article, blockquote, td, th, figcaption, dd") : null) || parentEl;
                      const bhCs = fn.getCs(blockHost);
                      let inlineGid = 0;
                      if (!bhCs || !bhCs.display.includes("flex") && !bhCs.display.includes("grid")) {
                        inlineGid = inlineBlockSeqMap.get(blockHost) || 0;
                        if (!inlineGid) {
                          inlineGid = ++inlineBlockSeq;
                          inlineBlockSeqMap.set(blockHost, inlineGid);
                        }
                      }
                      emittedProseChars += cleanTxt.length;
                      entries.push({
                        kind: "line",
                        text: `text "${cleanTxt}"`,
                        depth: cur.depth,
                        isTextLine: true,
                        textLen: cleanTxt.length,
                        keepGroupAlive: true,
                        ...inlineGid ? { inlineGroupId: inlineGid, rawText: cleanTxt } : {},
                        ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
                      });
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
      const el = node;
      if (!cur.inModal && !cur.inAttachedRoot && portalRootSet.has(el)) continue;
      if (cur.inModal && !cur.inAttachedRoot && el !== activeModalEl && openOverlayRootSet.has(el)) {
        const ovLbl = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 70);
        const ovRole = (el.getAttribute("role") || "").toLowerCase();
        if (ovRole !== "listbox" && ovRole !== "dialog" && ovRole !== "alertdialog" && entries.length < MAX_FRAME_ENTRIES) {
          entries.push({
            kind: "line",
            text: `open_overlay${ovLbl ? ` "${ovLbl}"` : ""}`
          });
        }
      }
      const tag = el.tagName;
      if (!tag || SKIP_TAGS[tag] || SVG_INNER[tag]) continue;
      visitedElements++;
      if (el.hidden === true || el.hasAttribute("inert")) continue;
      const isAriaHiddenSelf = el.getAttribute("aria-hidden") === "true";
      if (isAriaHiddenSelf) {
        const earlyTag = el.tagName;
        const earlyRole = (el.getAttribute("role") || "").toLowerCase();
        const allowStepperLeaf = Boolean(cur.inAriaHiddenStepper) && (earlyTag === "BUTTON" || earlyRole === "button" || earlyTag === "SPAN" && el.childElementCount === 0 && (el.textContent || "").trim().length > 0 && (el.textContent || "").trim().length <= 16);
        if (!allowStepperLeaf) continue;
      }
      if (el.style && el.style.display === "none") continue;
      const isCanvas = tag === "CANVAS";
      const tagLower = tag.toLowerCase();
      const roleAttr = (el.getAttribute("role") || "").toLowerCase();
      const isInputTag = tag === "INPUT";
      const inputType = isInputTag ? String(el.type || "text").toLowerCase() : "";
      if (isInputTag && inputType === "hidden") continue;
      const cs = fn.getCs(el);
      if (!cs || cs.display === "none") continue;
      const selfOpacityZero = Number(cs.opacity) <= 0;
      const selfVisHidden = cs.visibility === "hidden" || cs.visibility === "collapse";
      let rectCache = null;
      const isHoverHiddenNode = cur.inHoverReveal || (selfOpacityZero || selfVisHidden) && !isInputTag;
      if ((selfOpacityZero || selfVisHidden) && !isInputTag) {
        const hidStateClosed = el.getAttribute("data-state") === "closed" || el.getAttribute("data-open") === "false" || tag === "DIALOG" || roleAttr === "menu" || roleAttr === "listbox" || roleAttr === "dialog" || roleAttr === "alertdialog" || roleAttr === "tooltip" || roleAttr === "tabpanel" || el.getAttribute("aria-modal") === "true";
        if (hidStateClosed) continue;
        const hidClsId = `${typeof el.className === "string" ? el.className : ""} ${el.id || ""}`;
        if (/\b(?:tooltip|popover|dropdown-?menu|context-?menu|modal|dialog|drawer|backdrop|toast|snackbar|tippy)\b/i.test(hidClsId)) {
          continue;
        }
        if (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath && cs.clipPath.includes("inset(50%)")) {
          continue;
        }
        if (cs.display !== "contents") {
          const hr = rectCache = fn.getRect(el);
          const isCompactBarOrRail = hr.height <= 260 || hr.width <= 140 && hr.height <= docVh * 0.85;
          if (hr.width < 6 || hr.height < 6 || hr.width > docVw * 0.8 || !isCompactBarOrRail || hr.bottom <= Math.min(cur.cT, cur.pT) + 1 || hr.top >= Math.max(cur.cB, cur.pB) - 1 || hr.right <= Math.min(cur.cL, cur.pL) + 1 || hr.left >= Math.max(cur.cR, cur.pR) - 1) {
            continue;
          }
        }
      }
      if (PRUNE_CONTAINER_TAGS[tag] && !cur.inModal && !el.shadowRoot && el.childElementCount >= 2 && el.parentElement !== body && cs.position !== "fixed" && cs.position !== "sticky" && !roleAttr) {
        const pr = rectCache = fn.getRect(el);
        if (pr.height >= 24 && pr.width > 0) {
          const oyPrune = (cs.overflowY || "").toLowerCase();
          const clipsVert = oyPrune === "hidden" || oyPrune === "clip" || oyPrune === "auto" || oyPrune === "scroll" || oyPrune === "overlay";
          const effectiveBottom = clipsVert ? pr.bottom : Math.max(pr.bottom, pr.top + el.scrollHeight);
          if (effectiveBottom <= cur.cT - 120) {
            offscreenAboveCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
            if (includeProse && !cur.inNavChrome) {
              aboveTextChars += Math.min(3e3, (el.textContent || "").trim().length);
            }
            continue;
          }
          if ((clipsVert || el.scrollHeight <= pr.height + 16) && pr.top >= cur.cB + 120 && offscreenBelowSamples.length >= 6) {
            offscreenBelowCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
            if (includeProse && !cur.inNavChrome) {
              belowTextChars += Math.min(3e3, (el.textContent || "").trim().length);
              if (belowHeadingSamples.length < 5) {
                const offHeads = el.querySelectorAll('h1, h2, h3, h4, [role="heading"]');
                for (let oh = 0; oh < offHeads.length && belowHeadingSamples.length < 5; oh++) {
                  const ht = fn.sanitize(offHeads[oh].textContent || "", 55);
                  if (ht && !seenBelowHeadings.has(ht.toLowerCase())) {
                    seenBelowHeadings.add(ht.toLowerCase());
                    belowHeadingSamples.push(ht);
                  }
                }
              }
            }
            continue;
          }
        }
      }
      if (isMain && tag === "IFRAME" && !selfVisHidden && !isHoverHiddenNode && cs.pointerEvents !== "none") {
        const er = rectCache || (rectCache = fn.getRect(el));
        if (er.width >= 50 && er.height >= 30 && er.bottom > 4 && er.top < docVh - 4 && er.right > 4 && er.left < docVw - 4) {
          visibleIframeCount++;
        }
      }
      let nT = cur.cT;
      let nB = cur.cB;
      let nL = cur.cL;
      let nR = cur.cR;
      let npT = cur.pT;
      let npB = cur.pB;
      let npL = cur.pL;
      let npR = cur.pR;
      const nInModal = cur.inModal || inlineFieldPopupSet.has(el) || tag === "DIALOG" && el.hasAttribute("open") || roleAttr === "alertdialog" || el.getAttribute("aria-modal") === "true" || el === activeModalEl || roleAttr === "dialog" && floatingPortalSet.has(el);
      if (cs.position === "fixed") {
        nT = 0;
        nB = docVh;
        nL = 0;
        nR = docVw;
        npT = 0;
        npB = docVh;
        npL = 0;
        npR = docVw;
      } else if (cs.position === "absolute") {
        nT = npT;
        nB = npB;
        nL = npL;
        nR = npR;
      }
      if (el !== document.documentElement && el !== body) {
        const oy = (cs.overflowY || "").toLowerCase();
        const ox = (cs.overflowX || "").toLowerCase();
        const clipsY = oy === "auto" || oy === "scroll" || oy === "overlay" || oy === "hidden" || oy === "clip";
        const clipsX = ox === "auto" || ox === "scroll" || ox === "overlay" || ox === "hidden" || ox === "clip";
        if (clipsY || clipsX) {
          const er = rectCache || (rectCache = fn.getRect(el));
          if (er.width <= 0 || er.height <= 0) continue;
          if (clipsY) {
            nT = Math.max(nT, er.top);
            nB = Math.min(nB, er.bottom);
            if (cs.position !== "static" || oy === "clip") {
              npT = Math.max(npT, er.top);
              npB = Math.min(npB, er.bottom);
            }
          }
          if (clipsX) {
            nL = Math.max(nL, er.left);
            nR = Math.min(nR, er.right);
            if (cs.position !== "static" || ox === "clip") {
              npL = Math.max(npL, er.left);
              npR = Math.min(npR, er.right);
            }
          }
        }
        if (!cur.skipUi && !selfVisHidden && !isHoverHiddenNode && rawPanes.length < 16 && (oy === "auto" || oy === "scroll" || oy === "overlay") && (CONTAINER_SCROLL_TAGS[tag] || el.clientHeight >= 60) && el.clientHeight >= 60 && el.scrollHeight > el.clientHeight + 20) {
          const r = rectCache || (rectCache = el.getBoundingClientRect());
          const paneInfo = fn.probeScrollablePane(el, r, nInModal, docVw, docVh, isMain, fOffX, fOffY);
          if (paneInfo) {
            rawPanes.push(paneInfo);
            if (nInModal && (!modalPane || paneInfo.area > modalPane.area)) modalPane = paneInfo;
            if (!largestInnerPane || paneInfo.area > largestInnerPane.area) largestInnerPane = paneInfo;
          }
        }
      }
      let nextDepth = cur.depth;
      let nextSuppressed = cur.suppressed;
      let skipDescendants = false;
      const nextInHoverReveal = cur.inHoverReveal || (selfOpacityZero || selfVisHidden) && !isInputTag;
      let nextInPopover = Boolean(cur.inPopover);
      let nextInTextBlock = cur.inTextBlock;
      const isSvgRoot = tag === "SVG";
      let nextHasInteractiveAncestor = cur.hasInteractiveAncestor;
      let nextInAriaHiddenStepper = Boolean(cur.inAriaHiddenStepper);
      if (!nextInAriaHiddenStepper && !cur.skipUi && !selfVisHidden && !isHoverHiddenNode && !isAriaHiddenSelf && (tag === "DIV" || tag === "SPAN" || tag === "SECTION" || tag === "FIELDSET") && el.childElementCount >= 2 && el.childElementCount <= 6) {
        const stepperInputs = el.querySelectorAll('input[type="range"], input[type="number"]');
        if (stepperInputs.length === 1) {
          const si = stepperInputs[0];
          const siCs = fn.getCs(si);
          const siR = fn.getRect(si);
          const inputVisHidden = !siCs || Number(siCs.opacity) <= 0.05 || siCs.pointerEvents === "none" || siR.width <= 4 || siR.height <= 4;
          if (inputVisHidden) {
            const srStep = rectCache || (rectCache = fn.getRect(el));
            if (srStep.width >= 40 && srStep.width <= 320 && srStep.height >= 20 && srStep.height <= 80) {
              const hiddenBtns = el.querySelectorAll('button[aria-hidden="true"], [role="button"][aria-hidden="true"]');
              if (hiddenBtns.length >= 1 && hiddenBtns.length <= 4) {
                let hasVisibleStepperBtn = false;
                for (let hb = 0; hb < hiddenBtns.length; hb++) {
                  const hbEl = hiddenBtns[hb];
                  const hbCs = fn.getCs(hbEl);
                  const hbR = fn.getRect(hbEl);
                  if (hbCs && hbCs.display !== "none" && hbCs.visibility !== "hidden" && Number(hbCs.opacity) > 0.05 && hbCs.pointerEvents !== "none" && hbR.width >= 12 && hbR.height >= 12) {
                    hasVisibleStepperBtn = true;
                    break;
                  }
                }
                if (hasVisibleStepperBtn) {
                  nextInAriaHiddenStepper = true;
                }
              }
            }
          }
        }
      }
      let nextPopupListRole = cur.popupListRole || "";
      if (roleAttr === "listbox") {
        nextPopupListRole = "listbox";
      } else if (roleAttr === "menu" || roleAttr === "menubar") {
        nextPopupListRole = "menu";
      } else if (tag === "DIALOG" || roleAttr === "dialog" || roleAttr === "alertdialog" || isInputTag || tag === "TEXTAREA" || tag === "SELECT") {
        nextPopupListRole = "";
      }
      let nextGroupStack = cur.groupStack || [];
      let nextInChrome = cur.inChrome;
      let nextInNavChrome = cur.inNavChrome;
      if (tag === "MAIN" || roleAttr === "main" || tag === "DIALOG" || roleAttr === "dialog" || roleAttr === "alertdialog") {
        nextInChrome = false;
        nextInNavChrome = false;
        if (tag === "MAIN" || roleAttr === "main") {
          nextGroupStack = [];
        }
      } else if (tag === "HEADER" || tag === "NAV" || roleAttr === "navigation" || roleAttr === "banner" || roleAttr === "tablist" || roleAttr === "toolbar" || roleAttr === "menu" || roleAttr === "menubar") {
        nextInChrome = true;
        nextInNavChrome = true;
      } else if (tag === "ASIDE" || tag === "FOOTER" || roleAttr === "complementary" || roleAttr === "contentinfo") {
        nextInChrome = true;
      } else if (!nextInChrome && isMain && docVw >= 900 && (tag === "DIV" || tag === "SECTION") && el.childElementCount >= 2 && !el.querySelector('main, [role="main"], h1')) {
        const clsIdHint = `${typeof el.className === "string" ? el.className : ""} ${el.id || ""} ${el.getAttribute("aria-label") || ""}`;
        const sr = rectCache || (rectCache = el.getBoundingClientRect());
        if (/(?:sidebar|side-?rail|left-?rail|right-?rail|refinement|filter|drawer|facet|nav-bar|navbar|topbar|header)/i.test(clsIdHint)) {
          if (sr.width >= 120 && sr.width <= 370 && sr.height >= 220 && (sr.left <= 40 || sr.right >= docVw - 40)) {
            nextInChrome = true;
          } else if (sr.height >= 40 && sr.height <= 190 && sr.top <= 20 && sr.width >= docVw * 0.7) {
            nextInChrome = true;
            nextInNavChrome = true;
          }
        } else if ((cs.position === "fixed" || cs.position === "sticky" || pageScrollY <= 20) && sr.height >= 32 && sr.height <= 115 && sr.top >= -4 && sr.top <= 48 && sr.width >= docVw * 0.72 && !el.querySelector("p, h2, h3, article")) {
          nextInChrome = true;
          nextInNavChrome = true;
        }
      }
      const isSubmitBtn = isInputTag && (inputType === "submit" || inputType === "button" || inputType === "reset" || inputType === "image");
      const isNativeLink = tag === "A" && (el.hasAttribute("href") || roleAttr === "link");
      if (isNativeLink && !isHoverHiddenNode && collectedHrefs.length < 240) {
        const rawAnchorHref = el.href || "";
        if (rawAnchorHref && rawAnchorHref.startsWith("http") && !seenCollectedHrefs.has(rawAnchorHref)) {
          seenCollectedHrefs.add(rawAnchorHref);
          collectedHrefs.push(rawAnchorHref);
        }
      }
      const isNativeControl = tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY" || isInputTag || isNativeLink || (tag === "AUDIO" || tag === "VIDEO") && el.hasAttribute("controls");
      if (!cur.skipUi) {
        const resolved = fn.resolveInteractiveElementRole({
          el,
          tag,
          tagLower,
          roleAttr,
          isInputTag,
          inputType,
          isSubmitBtn,
          isNativeLink,
          isNativeControl,
          isCanvas,
          isSvgRoot,
          cs,
          selfVisHidden,
          isHoverHiddenNode,
          inModal: Boolean(cur.inModal),
          hasInteractiveAncestor: Boolean(cur.hasInteractiveAncestor),
          inAriaHiddenStepper: Boolean(cur.inAriaHiddenStepper),
          popupListRole: cur.popupListRole || "",
          docVw,
          docVh,
          activeModalEl,
          openOverlayRootSet,
          INTERACTIVE_DESC_SEL,
          NATIVE_INTERACTIVE_ROLES,
          rectCache
        });
        rectCache = resolved.rectCache;
        const effectiveRole = resolved.effectiveRole;
        const priority = resolved.priority;
        const isContentEditable = resolved.isContentEditable;
        const isGridCellControl = resolved.isGridCellControl;
        const hasAriaTrigger = resolved.hasAriaTrigger;
        const isCustomBtnTag = resolved.isCustomBtnTag;
        const hiddenToggleCardInput = resolved.hiddenToggleCardInput;
        const hiddenSelectLabelControl = resolved.hiddenSelectLabelControl || null;
        const hasFormDesc = resolved.hasFormDesc;
        const isOverlayContainerRoot = resolved.isOverlayContainerRoot;
        const isPointerMultiItemContainer = resolved.isPointerMultiItemContainer;
        const hasNestedInteractive = Boolean(effectiveRole && el.querySelector(INTERACTIVE_DESC_SEL));
        const isAtomicControlOwner = Boolean(effectiveRole) && !isContentEditable && !hasFormDesc && !isOverlayContainerRoot && !isPointerMultiItemContainer && !hasNestedInteractive;
        if (effectiveRole) {
          let r = rectCache || (rectCache = el.getBoundingClientRect());
          let hitTargetEl = el;
          if (isInputTag && (r.width < 4 || r.height < 4 || selfOpacityZero)) {
            const lbls = el.labels;
            if (lbls && lbls.length > 0) {
              const lr = lbls[0].getBoundingClientRect();
              if (lr.width >= 8 && lr.height >= 8) {
                r = lr;
                hitTargetEl = lbls[0];
              }
            }
          }
          const isHoverRevealEl = isHoverHiddenNode && hitTargetEl === el;
          const useClipT = hitTargetEl !== el ? cs.position === "absolute" ? cur.pT : cur.cT : cs.position === "absolute" ? npT : nT;
          const useClipB = hitTargetEl !== el ? cs.position === "absolute" ? cur.pB : cur.cB : cs.position === "absolute" ? npB : nB;
          const useClipL = hitTargetEl !== el ? cs.position === "absolute" ? cur.pL : cur.cL : cs.position === "absolute" ? npL : nL;
          const useClipR = hitTargetEl !== el ? cs.position === "absolute" ? cur.pR : cur.cR : cs.position === "absolute" ? npR : nR;
          const hasValidSize = isHoverRevealEl ? r.width >= 6 && r.height >= 6 && r.width <= 360 && r.height <= 120 : r.width >= 4 && r.height >= 4 && !selfOpacityZero || hitTargetEl !== el && r.width >= 8 && r.height >= 8;
          if (!hasValidSize) {
            if (!isHoverRevealEl && isAtomicControlOwner && cs.display !== "contents") {
              skipDescendants = true;
            }
          } else {
            const gx = r.left + fOffX;
            const gy = r.top + fOffY;
            const clippedAbove = r.bottom <= useClipT + 2 || isMain && gy + r.height <= 2;
            const clippedBelow = r.top >= useClipB - 2 || isMain && gy >= docVh - 2;
            const clippedSide = r.right <= useClipL + 2 || r.left >= useClipR - 2 || isMain && (gx + r.width <= 2 || gx >= docVw - 2);
            if (clippedAbove) {
              if (!isHoverRevealEl) {
                offscreenAboveCount++;
                if (offscreenAboveSamples.length < 4) {
                  const quickLbl = fn.sanitize(
                    el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("value") || el.textContent || "",
                    36
                  );
                  const sample = quickLbl ? `${effectiveRole} "${quickLbl}"` : "";
                  if (sample && !seenOffAbove.has(sample)) {
                    seenOffAbove.add(sample);
                    offscreenAboveSamples.push(sample);
                  }
                }
                if (isAtomicControlOwner) {
                  skipDescendants = true;
                }
              }
            } else if (clippedBelow) {
              if (!isHoverRevealEl) {
                offscreenBelowCount++;
                if (offscreenBelowSamples.length < 6) {
                  const quickLbl = fn.sanitize(
                    el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("value") || el.textContent || "",
                    36
                  );
                  const sample = quickLbl ? `${effectiveRole} "${quickLbl}"` : "";
                  if (sample && !seenOffBelow.has(sample)) {
                    seenOffBelow.add(sample);
                    offscreenBelowSamples.push(sample);
                  }
                }
                if (isAtomicControlOwner) {
                  skipDescendants = true;
                }
              }
            } else if (!clippedSide && (!isHoverRevealEl || hoverRevealEmitted < MAX_HOVER_REVEAL) && emittedInteractive < MAX_VIEWPORT_ELS && entries.length < MAX_FRAME_ENTRIES && (cur.inModal || emittedInteractive < GENERAL_VIEWPORT_CAP || isCanvas || isGridCellControl || effectiveRole === "textbox" || effectiveRole === "searchbox" || effectiveRole === "combobox")) {
              const occ = fn.isElementUnoccluded(
                hitTargetEl,
                r,
                useClipT,
                useClipB,
                useClipL,
                useClipR,
                isHoverRevealEl,
                Boolean(cur.inModal),
                docVw,
                docVh,
                isMain,
                fOffX,
                fOffY,
                vw,
                vh,
                body
              );
              if (occ.ok) {
                const initialName = fn.getAccessibleName(el, effectiveRole, isSubmitBtn);
                const cellLabelRes = fn.resolveTableCellLabel(
                  el,
                  initialName,
                  r,
                  occ.cx,
                  isGridCellControl,
                  tableCols,
                  body
                );
                let safeName = cellLabelRes.safeName;
                const suppressEmptyPropNoise = cellLabelRes.suppressEmptyPropNoise;
                let safeValue = "";
                if (tag === "INPUT" && !isSubmitBtn && inputType !== "checkbox" && inputType !== "radio") {
                  const rawV = el.value || "";
                  safeValue = inputType === "password" ? rawV ? "\u2022\u2022\u2022\u2022" : "" : fn.sanitize(rawV, 90);
                } else if (tag === "TEXTAREA") {
                  safeValue = fn.sanitize(el.value || "", 90);
                } else if (tag === "SELECT" || hiddenSelectLabelControl) {
                  const selEl = hiddenSelectLabelControl || el;
                  const selOpt = selEl.selectedOptions && selEl.selectedOptions[0];
                  safeValue = fn.sanitize(selOpt ? selOpt.textContent || selEl.value : selEl.value || "", 90);
                } else if (isContentEditable) {
                  safeValue = fn.sanitize(el.textContent || "", 90);
                }
                const isPointerSvgIconControl = effectiveRole === "button" && cs.cursor === "pointer" && !hasNestedInteractive && r.width >= 12 && r.height >= 12 && r.width <= 64 && r.height <= 64 && (isSvgRoot || Boolean(el.querySelector("svg")));
                const isExplicitIconControl = tag === "BUTTON" || tag === "SUMMARY" || isSubmitBtn || isNativeLink || hasAriaTrigger || isCustomBtnTag || isHoverRevealEl || isPointerSvgIconControl;
                if (!suppressEmptyPropNoise && !safeName && !safeValue && isExplicitIconControl) {
                  safeName = effectiveRole === "link" ? "link" : "icon button";
                }
                const isAlwaysInput = effectiveRole === "textbox" || effectiveRole === "searchbox" || effectiveRole === "combobox" || effectiveRole === "checkbox" || effectiveRole === "radio" || effectiveRole === "switch" || effectiveRole === "slider" || effectiveRole === "spinbutton" || effectiveRole === "canvas";
                const nameLow = safeName.toLowerCase();
                if ((isHoverRevealEl ? safeName.length > 0 && safeName.length <= 80 : safeName.length > 0 || safeValue.length > 0 || isAlwaysInput) && !(priority <= 1 && (safeName.length > 120 || nameLow === "div" || nameLow === "span" || nameLow === "section"))) {
                  let dupIdx = -1;
                  if (!isCanvas) {
                    for (let s = 0; s < seenCenters.length; s++) {
                      const sc = seenCenters[s];
                      if (effectiveRole === "treeitem" && sc.el !== el && (sc.el.getAttribute("role") || "").toLowerCase() === "treeitem") {
                        continue;
                      }
                      const dx = Math.abs(sc.x - occ.cx);
                      const dy = Math.abs(sc.y - occ.cy);
                      const sameHiddenLabelControl = hiddenToggleCardInput && sc.el === hiddenToggleCardInput || hiddenSelectLabelControl && sc.el === hiddenSelectLabelControl || sc.el.tagName === "LABEL" && sc.el.control === el;
                      if (sameHiddenLabelControl || dx <= 4 && dy <= 4 || dx <= 12 && dy <= 12 && (sc.el.contains(el) || el.contains(sc.el) || nameLow.length > 0 && sc.nameLower === nameLow)) {
                        dupIdx = s;
                        break;
                      }
                    }
                  }
                  if (dupIdx === -1 || priority > seenCenters[dupIdx].priority || priority === seenCenters[dupIdx].priority && nameLow.length > 0 && seenCenters[dupIdx].nameLower.length === 0) {
                    const expAttr = (el.getAttribute("aria-expanded") || "").trim().toLowerCase();
                    const deferChromeEntry = nextInChrome && chromeInteractive >= MAX_CHROME_INTERACTIVE && effectiveRole !== "searchbox" && effectiveRole !== "textbox" && effectiveRole !== "combobox" && expAttr !== "true" && !attachedPortalsByOwner.has(el);
                    const refKey = `r${++refSeq}`;
                    refMap.set(refKey, hiddenSelectLabelControl || el);
                    const extras = [];
                    const hasPopupAttr = (el.getAttribute("aria-haspopup") || "").trim().toLowerCase();
                    if (hasPopupAttr && hasPopupAttr !== "false") {
                      extras.push(hasPopupAttr === "true" ? "haspopup: true" : `haspopup: ${hasPopupAttr}`);
                    }
                    if (expAttr === "true") {
                      extras.push("expanded: true");
                    } else if (expAttr === "false") {
                      extras.push("expanded: false");
                    } else if (tag === "SUMMARY" && el.parentElement && el.parentElement.tagName === "DETAILS") {
                      extras.push(el.parentElement.hasAttribute("open") ? "expanded: true" : "expanded: false");
                    }
                    if (el.getAttribute("aria-selected") === "true") extras.push("selected: true");
                    const chkAttr = el.getAttribute("aria-checked");
                    if (inputType === "checkbox" || inputType === "radio") {
                      if (el.checked) extras.push("checked: true");
                    } else if (hiddenToggleCardInput) {
                      if (hiddenToggleCardInput.checked) extras.push("checked: true");
                    } else if (chkAttr && chkAttr !== "false") {
                      extras.push(`checked: ${chkAttr}`);
                    }
                    if (el.disabled || el.getAttribute("aria-disabled") === "true" || hiddenToggleCardInput && hiddenToggleCardInput.disabled || hiddenSelectLabelControl && hiddenSelectLabelControl.disabled) {
                      extras.push("disabled: true");
                    }
                    if (el === deepActiveEl || hiddenToggleCardInput && hiddenToggleCardInput === deepActiveEl || hiddenSelectLabelControl && hiddenSelectLabelControl === deepActiveEl) {
                      extras.push("focused: true");
                    }
                    const isSidebarEl = !nInModal && nextInChrome && occ.cx <= 340 && (roleAttr === "treeitem" || Boolean(el.closest && el.closest('aside, [role="tree"], [class*="sidebar" i], [id*="sidebar" i], .notion-sidebar')));
                    const activeDescId = el.getAttribute("aria-activedescendant");
                    if (activeDescId) {
                      const activeDescNode = document.getElementById(activeDescId);
                      if (activeDescNode && activeDescNode.textContent) {
                        const optTxt = fn.sanitize(activeDescNode.textContent, 50);
                        if (optTxt) extras.push(`active_option: "${optTxt}"`);
                      }
                    }
                    let hrefUrl;
                    if (effectiveRole === "link") {
                      const rawHref = el.href || el.getAttribute("href") || "";
                      if (rawHref && rawHref.startsWith("http")) hrefUrl = rawHref;
                    }
                    if (isCanvas) {
                      hasCanvas = true;
                      const area = Math.round(r.width * r.height);
                      canvasCount++;
                      if (area >= 9e4) hasWorkspaceCanvas = true;
                      if (area > maxCanvasArea) {
                        maxCanvasArea = area;
                        maxCanvasRect = {
                          x: Math.round(r.left + fOffX),
                          y: Math.round(r.top + fOffY),
                          width: Math.round(r.width),
                          height: Math.round(r.height)
                        };
                        canvasCursor = cs.cursor || "";
                      }
                    } else {
                      if (effectiveRole === "gridcell" || effectiveRole === "columnheader" || effectiveRole === "rowheader") {
                        gridRoleCount++;
                      }
                      if (isContentEditable) {
                        contentEditableCount++;
                        const ceArea = Math.round(r.width * r.height);
                        if (ceArea > largestContentEditableArea) largestContentEditableArea = ceArea;
                        if (el.hasAttribute("data-block-id") || el.parentElement && el.parentElement.hasAttribute("data-block-id")) {
                          blockEditorHints++;
                        }
                      }
                      if ((effectiveRole === "textbox" || effectiveRole === "combobox" || effectiveRole === "spinbutton") && tag !== "select") {
                        const fieldMeta = `${safeName} ${el.getAttribute("placeholder") || ""} ${el.getAttribute("id") || ""}`.toLowerCase();
                        const explicitCellField = /\b(?:name\s*box|formula\s*bar|formula\s*input|cell\s*ref|cell\s*name|go\s*to\s*cell|\bfx\b)\b/i.test(fieldMeta);
                        const isNonQuarterA1 = /^[A-Z]{1,3}[1-9][0-9]{0,4}(?::[A-Z]{1,3}[1-9][0-9]{0,4})?$/.test(safeValue) && !/^(?:Q[1-4]|H[12]|S[1-4]|V[1-9]|M[1-9]|FY\d+)$/i.test(safeValue) && !/\b(?:filter|quarter|period|version|search|year|date)\b/i.test(fieldMeta) && r.width <= 180;
                        if (explicitCellField || isNonQuarterA1) {
                          formulaNameHints++;
                        }
                        if (el.getAttribute("aria-multiline") === "true") {
                          const mlArea = Math.round(r.width * r.height);
                          if (mlArea > largestContentEditableArea) largestContentEditableArea = mlArea;
                        }
                      }
                      if (effectiveRole === "button" || effectiveRole === "menuitem" || effectiveRole === "tab" || effectiveRole === "combobox" || effectiveRole === "treeitem") {
                        const btnLow = safeName.toLowerCase();
                        if (/^(?:bold|italic|underline|strikethrough|font\s*size|font\s*family|heading|styles|align|bulleted\s*list|numbered\s*list|line\s*spacing|text\s*color|highlight\s*color)\b/i.test(btnLow) || /\b(?:bold|italic|underline|bulleted\s*list|numbered\s*list|insert\s*link|text\s*color|normal\s*text)\b/i.test(btnLow)) {
                          richToolbarHints++;
                        }
                        if (/\b(?:rectangle|ellipse|circle|diamond|arrow|pencil|pen\s*tool|brush|eraser|sticky\s*note|connector|frame\s*tool|hand\s*tool|select\s*tool|freehand|draw|lasso|shape)\b/i.test(btnLow)) {
                          drawingToolHints++;
                        }
                        if (/^\d{2,3}%$/.test(safeValue || safeName) || /\b(?:zoom\s*in|zoom\s*out|zoom\s*level)\b/i.test(btnLow)) {
                          zoomPercentHints++;
                        }
                        if (/\b(?:filter|slicer|date\s*range|granularity|segment|metric|dimension)\b/i.test(btnLow)) {
                          filterControlHints++;
                        }
                        if (effectiveRole === "treeitem" || /\b(?:board|kanban|timeline|gallery|backlog|roadmap|sprint|properties|add\s*a?\s*property|new\s*page|add\s*page|create\s*issue|new\s*issue|quick\s*find|search\s*or\s*jump|assignee|priority|due\s*date|database)\b/i.test(btnLow)) {
                          saasViewHints++;
                        }
                      }
                    }
                    let iconProbe;
                    if (safeName === "icon button" || safeName === "link") {
                      iconProbe = fn.collectIconProbe(el, "name", uniqueIconSvgs, seenIconHashes, body);
                    } else if (effectiveRole === "button" && safeName.length > 0 && safeName.length <= 45 && !hasPopupAttr && !expAttr) {
                      iconProbe = fn.collectIconProbe(el, "trailing", uniqueIconSvgs, seenIconHashes, body);
                    } else if ((effectiveRole === "link" || effectiveRole === "button") && safeName.length > 0 && safeName.length <= 24) {
                      iconProbe = fn.collectIconProbe(el, "badge", uniqueIconSvgs, seenIconHashes, body);
                    } else if (effectiveRole === "textbox" || effectiveRole === "searchbox" || effectiveRole === "combobox") {
                      iconProbe = fn.collectIconProbe(el, "input", uniqueIconSvgs, seenIconHashes, body);
                    }
                    const expandedCtrlRaw = expAttr === "true" ? `${el.getAttribute("aria-controls") || ""} ${el.getAttribute("aria-owns") || ""}`.trim() : "";
                    const expandedControlsIds = expandedCtrlRaw ? expandedCtrlRaw.split(/\s+/).filter(Boolean) : [];
                    const elEntry = {
                      kind: "el",
                      depth: cur.depth,
                      refKey,
                      role: effectiveRole,
                      name: safeName,
                      value: safeValue || void 0,
                      url: hrefUrl,
                      x: occ.cx,
                      y: occ.cy,
                      priority,
                      isCanvas,
                      area: Math.round(r.width * r.height),
                      inModal: nInModal,
                      inSidebar: isSidebarEl,
                      extras,
                      ...expAttr === "true" ? {
                        expandedMeta: {
                          ...expandedControlsIds.length > 0 ? { controlsIds: expandedControlsIds } : {},
                          rect: {
                            x: Math.round(r.left + fOffX),
                            y: Math.round(r.top + fOffY),
                            w: Math.round(r.width),
                            h: Math.round(r.height)
                          }
                        }
                      } : {},
                      ...iconProbe ? { iconProbe } : {},
                      ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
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
                    if (roleAttr === "combobox" || roleAttr === "listbox" || roleAttr === "menu" || roleAttr === "treeitem" || nInModal || expAttr === "true") {
                      nextDepth = Math.min(6, cur.depth + 1);
                    }
                  }
                  if (!isContentEditable && (isInputTag || tag === "TEXTAREA" || tag === "SELECT" || isCanvas || Boolean(hiddenToggleCardInput) || Boolean(hiddenSelectLabelControl) || isAtomicControlOwner && (LEAF_INTERACTIVE_ROLES[effectiveRole] || effectiveRole === "combobox" && !el.querySelector('[role="listbox"], [role="option"]')))) {
                    skipDescendants = true;
                  }
                }
              } else if (!isHoverRevealEl && isAtomicControlOwner) {
                skipDescendants = true;
              }
            } else if (!isHoverRevealEl && isAtomicControlOwner) {
              skipDescendants = true;
            }
          }
        } else if (!selfVisHidden && !isHoverHiddenNode) {
          const isHeading = /^H[1-6]$/.test(tag) || roleAttr === "heading";
          const isPopupListContainer = el.childElementCount > 0 && (roleAttr === "listbox" || roleAttr === "menu" && (inlineFieldPopupSet.has(el) || Boolean(cur.inAttachedRoot)));
          const isModalContainer = tag === "DIALOG" && el.hasAttribute("open") || roleAttr === "dialog" || roleAttr === "alertdialog" || el.getAttribute("aria-modal") === "true";
          const isLandmark = roleAttr === "main" || roleAttr === "alert" || roleAttr === "status" || roleAttr === "form" || tag === "MAIN";
          if (isPopupListContainer) {
            const lbr = rectCache || (rectCache = el.getBoundingClientRect());
            if (lbr.width >= 6 && lbr.height >= 6 && lbr.bottom > nT + 2 && lbr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
              const lbName = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 70);
              const lbDepth = inlineFieldPopupSet.has(el) ? Math.min(5, cur.depth + 1) : cur.depth;
              const listLabel = roleAttr === "menu" ? "menu" : "listbox";
              entries.push({
                kind: "line",
                text: `${listLabel}${lbName ? ` "${lbName}"` : ""}`,
                depth: lbDepth,
                keepGroupAlive: true,
                ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
              });
              nextDepth = Math.min(6, lbDepth + 1);
            }
          } else if ((isModalContainer && el !== activeModalEl || el === activeModalEl && isBlockingModal) && cs.pointerEvents !== "none" && (el.childElementCount > 0 || (el.textContent || "").trim().length > 0)) {
            const mr = rectCache || (rectCache = el.getBoundingClientRect());
            if (mr.bottom > nT + 2 && mr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
              const mName = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 80);
              const mRole = roleAttr === "alertdialog" ? "alertdialog" : "dialog";
              const isTrueModal = el === activeModalEl && isBlockingModal || el.getAttribute("aria-modal") === "true" || tag === "DIALOG" && el.hasAttribute("open") || roleAttr === "alertdialog";
              const isFloatingDialog = floatingPortalSet.has(el);
              if (isTrueModal) {
                entries.push({
                  kind: "line",
                  text: `${mRole}${mName ? ` "${mName}"` : ""} [modal]`,
                  depth: cur.depth
                });
                nextDepth = Math.min(6, cur.depth + 1);
                nextGroupStack = [];
              } else if (mName || isFloatingDialog) {
                entries.push({
                  kind: "line",
                  text: `${mRole}${mName ? ` "${mName}"` : ""}`,
                  depth: cur.depth,
                  keepGroupAlive: true,
                  ...nextGroupStack.length > 0 ? { groupStack: nextGroupStack } : {}
                });
                nextDepth = Math.min(6, cur.depth + 1);
              }
            }
          } else if (isHeading) {
            const hr = rectCache || (rectCache = el.getBoundingClientRect());
            const hText = fn.sanitize(el.textContent || "", 110);
            if (hr.width >= 4 && hr.height >= 4 && hText) {
              if (hr.bottom <= nT + 2) {
                if (includeProse && !nextInNavChrome) aboveTextChars += hText.length;
              } else if (hr.top >= nB - 2) {
                if (includeProse && !nextInNavChrome) {
                  belowTextChars += hText.length;
                  if (belowHeadingSamples.length < 5) {
                    const sHead = fn.sanitize(hText, 55);
                    if (sHead && !seenBelowHeadings.has(sHead.toLowerCase())) {
                      seenBelowHeadings.add(sHead.toLowerCase());
                      belowHeadingSamples.push(sHead);
                    }
                  }
                }
              } else if (hr.right > nL + 2 && hr.left < nR - 2 && entries.length < MAX_FRAME_ENTRIES) {
                const innerCtrls = el.childElementCount > 0 ? el.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"]') : null;
                const hasInnerInteractive = Boolean(innerCtrls && innerCtrls.length > 0);
                const insideControlBtn = !hasInnerInteractive && (Boolean(cur.hasInteractiveAncestor) || Boolean(el.closest && el.closest('button, [role="button"], [role="combobox"], [role="option"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"]')));
                let firstCtrlLen = 0;
                if (innerCtrls && innerCtrls.length === 1) {
                  firstCtrlLen = fn.sanitize(innerCtrls[0].textContent || "", 110).length;
                }
                const allowMixedHeading = !hasInnerInteractive || innerCtrls && innerCtrls.length === 1 && hText.length > firstCtrlLen + 10;
                if (allowMixedHeading && !insideControlBtn) {
                  const hVisible = fn.isTextOrHeadingVisibleOnScreen(
                    el,
                    hr,
                    nT,
                    nB,
                    nL,
                    nR,
                    docVw,
                    docVh,
                    body
                  );
                  if (!hVisible) {
                    if (includeProse && !nextInNavChrome && hr.top < Math.max(120, nT + 90)) {
                      aboveTextChars += hText.length;
                    }
                  } else {
                    const inNavStack = nextGroupStack.some((g) => g.kind === "navigation" || g.kind === "tablist");
                    const navAnchor = el.closest ? el.closest('a, [role="tab"], [role="menuitem"]') : null;
                    let isNavTabHeading = false;
                    if (navAnchor && navAnchor.parentElement) {
                      const np = navAnchor.parentElement;
                      const navSibs = np.querySelectorAll(':scope > a, :scope > [role="tab"], :scope > [role="menuitem"]').length;
                      if (navSibs >= 2 || inNavStack) {
                        isNavTabHeading = true;
                      }
                    } else if (inNavStack && hr.height <= 64 && hText.length <= 40) {
                      isNavTabHeading = true;
                    } else if (hText.length <= 40 && hr.height <= 56) {
                      let tabWrap = el.parentElement;
                      for (let up = 0; up < 3 && tabWrap && tabWrap !== body; up++) {
                        if (tabWrap.parentElement) {
                          const twp = tabWrap.parentElement;
                          const sibTabs = twp.querySelectorAll(':scope > a, :scope > button, :scope > [role="tab"], :scope > [role="menuitem"]');
                          if (sibTabs.length >= 2 && fn.isHorizontalRowLayout(twp, twp.getBoundingClientRect())) {
                            isNavTabHeading = true;
                            break;
                          }
                        }
                        tabWrap = tabWrap.parentElement;
                      }
                    }
                    if (isNavTabHeading) {
                      entries.push({
                        kind: "line",
                        text: `item "${hText}" [current]`,
                        depth: cur.depth,
                        keepGroupAlive: true,
                        ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
                      });
                    } else {
                      const stackTopTitle = nextGroupStack.length > 0 ? nextGroupStack[nextGroupStack.length - 1].rawTitle || "" : "";
                      const topLow = stackTopTitle.toLowerCase();
                      const hLow = hText.toLowerCase();
                      const isPrimaryH1 = tag === "H1" || el.getAttribute("aria-level") === "1";
                      const isDupTitle = !isPrimaryH1 && Boolean(topLow) && (topLow === hLow || topLow.length >= 25 && hLow.startsWith(topLow));
                      if (!isDupTitle) {
                        const lvl = el.getAttribute("aria-level") || (/^H([1-6])$/.test(tag) ? tag.slice(1) : "");
                        entries.push({
                          kind: "line",
                          text: `heading${lvl ? ` [${lvl}]` : ""} "${hText}"`,
                          depth: cur.depth,
                          keepGroupAlive: true,
                          isHeadingLine: true,
                          headingText: hText,
                          ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
                        });
                      }
                    }
                    nextSuppressed = hText.toLowerCase();
                    if (!hasInnerInteractive) skipDescendants = true;
                  }
                }
              }
            }
          } else if (isLandmark) {
            const lName = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 70);
            if (lName || roleAttr === "alert" || roleAttr === "status") {
              const lr = rectCache || (rectCache = el.getBoundingClientRect());
              if (lr.bottom > nT + 2 && lr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
                const lRole = roleAttr || "main";
                entries.push({
                  kind: "line",
                  text: `${lRole}${lName ? ` "${lName}"` : ""}`,
                  depth: cur.depth,
                  keepGroupAlive: true,
                  ...nextGroupStack.length > 0 ? { groupStack: nextGroupStack } : {}
                });
                nextDepth = Math.min(6, cur.depth + 1);
                if (lName) nextSuppressed = lName.toLowerCase();
              }
            }
          } else {
            let isFloatingPopover = false;
            let isTriggerSiblingPopover = false;
            if (!isModalContainer && !isPopupListContainer && !isLandmark && el !== activeModalEl && !cur.inModal && !cur.inPopover && !cur.inHoverReveal && !openOverlayRootSet.has(el) && !inlineFieldPopupSet.has(el) && tag !== "HEADER" && tag !== "NAV" && tag !== "FOOTER" && tag !== "ASIDE" && tag !== "MAIN" && tag !== "FORM" && roleAttr !== "banner" && roleAttr !== "navigation" && roleAttr !== "contentinfo" && roleAttr !== "complementary" && roleAttr !== "region" && roleAttr !== "toolbar" && roleAttr !== "tablist" && roleAttr !== "tooltip" && el.childElementCount > 0 && el.parentElement && el.parentElement !== body && el.parentElement !== document.documentElement && (cs.position === "fixed" || cs.position === "absolute") && cs.pointerEvents !== "none" && Number(cs.opacity) > 0) {
              const zNumPop = parseInt(cs.zIndex || "0", 10);
              if (Number.isFinite(zNumPop) && zNumPop >= 10) {
                const prPop = rectCache || (rectCache = el.getBoundingClientRect());
                if (prPop.width >= 120 && prPop.height >= 60 && prPop.width < docVw * 0.85 && prPop.height < docVh * 0.85 && !(prPop.height <= 90 && prPop.width >= docVw * 0.5) && prPop.bottom > nT + 2 && prPop.top < nB - 2 && prPop.right > nL + 2 && prPop.left < nR - 2) {
                  const insideChromeBar = Boolean(cur.inChrome) || Boolean(cur.inNavChrome) || Boolean(cur.groupStack && cur.groupStack.some((g) => g.kind === "header" || g.kind === "navigation"));
                  const parentRPop = el.parentElement.getBoundingClientRect();
                  const insideTightTrigger = parentRPop.width <= Math.max(260, prPop.width * 1.25) && parentRPop.height <= 120 && parentRPop.height < prPop.height * 0.75;
                  const bgPop = (cs.backgroundColor || "").replace(/\s+/g, "").toLowerCase();
                  const bgMatchPop = bgPop.match(/rgba\(\d+,\d+,\d+,([0-9.]+)\)/);
                  const bgAlphaPop = bgMatchPop ? parseFloat(bgMatchPop[1]) : bgPop && bgPop !== "transparent" ? 1 : 0;
                  const hasPopSurface = bgAlphaPop >= 0.5 || Boolean(cs.boxShadow && cs.boxShadow !== "none") || parseFloat(cs.borderTopWidth || "0") >= 1 && parseFloat(cs.borderRightWidth || "0") >= 1 && parseFloat(cs.borderBottomWidth || "0") >= 1 && parseFloat(cs.borderLeftWidth || "0") >= 1;
                  const qualifiesZ = insideChromeBar && zNumPop >= 100 || insideTightTrigger && (zNumPop >= 100 || zNumPop >= 10 && hasPopSurface);
                  if (qualifiesZ && el.querySelector(
                    'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="menuitem"], h1, h2, h3, h4'
                  )) {
                    isFloatingPopover = true;
                    isTriggerSiblingPopover = insideTightTrigger;
                  }
                }
              }
            }
            if (isFloatingPopover && entries.length < MAX_FRAME_ENTRIES) {
              const popName = fn.sanitize(el.getAttribute("aria-label") || fn.getLabelledByText(el), 70);
              let popDepth = cur.depth;
              if (isTriggerSiblingPopover && entries.length > 0) {
                const prevEntry = entries[entries.length - 1];
                if (prevEntry && prevEntry.kind === "el" && prevEntry.depth === cur.depth && !prevEntry.inModal) {
                  popDepth = Math.min(5, cur.depth + 1);
                }
              }
              entries.push({
                kind: "line",
                text: `popover${popName ? ` "${popName}"` : ""}`,
                depth: popDepth,
                keepGroupAlive: true,
                ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
              });
              nextDepth = Math.min(6, popDepth + 1);
              nextInPopover = true;
            } else {
              const pushedGroup = fn.classifyContainerGroup(
                el,
                tag,
                roleAttr,
                nextGroupStack,
                cur.depth,
                nInModal,
                nT,
                nB,
                docVw,
                docVh,
                isMain,
                groupCounter
              );
              const isTableRow = tag === "TR" || roleAttr === "row" && Boolean(el.closest && el.closest('table, [role="table"], [role="grid"]'));
              if (pushedGroup) {
                nextGroupStack = [...nextGroupStack, pushedGroup];
                if (pushedGroup.rawTitle) nextSuppressed = pushedGroup.rawTitle.toLowerCase();
                if (pushedGroup.kind === "row" && isTableRow && includeProse && !nextInTextBlock && !nextInNavChrome && entries.length < MAX_FRAME_ENTRIES - 40) {
                  const staticCells = fn.extractTableRowCells(el, true);
                  if (staticCells.length >= 1) {
                    const rowSummary = fn.sanitize(staticCells.join(" | "), 1200);
                    if (rowSummary && (!pushedGroup.rawTitle || rowSummary.toLowerCase() !== pushedGroup.rawTitle.toLowerCase())) {
                      emittedProseChars += rowSummary.length;
                      entries.push({
                        kind: "line",
                        text: `text "${rowSummary}"`,
                        depth: cur.depth,
                        isTextLine: true,
                        textLen: rowSummary.length,
                        keepGroupAlive: true,
                        groupStack: nextGroupStack
                      });
                      nextInTextBlock = true;
                    }
                  }
                }
              } else if (includeProse && !nextInTextBlock && !nextInNavChrome && !cur.hasInteractiveAncestor && !isSvgRoot && entries.length < MAX_FRAME_ENTRIES - 40) {
                if (isTableRow) {
                  const tr = rectCache || (rectCache = el.getBoundingClientRect());
                  if (tr.height >= 8 && tr.width >= 20) {
                    if (tr.bottom <= nT + 2) {
                      aboveTextChars += Math.min(800, (el.textContent || "").trim().length);
                    } else if (tr.top >= nB - 2) {
                      belowTextChars += Math.min(800, (el.textContent || "").trim().length);
                    } else {
                      const cells = fn.extractTableRowCells(el, false);
                      const hasCtrlDesc = Boolean(el.querySelector(INTERACTIVE_DESC_SEL));
                      if (cells.length >= 2 || cells.length === 1 && cells[0].length >= 6 && !hasCtrlDesc) {
                        const isTheadRow = Boolean(el.closest && el.closest("thead")) || el.children.length > 0 && Array.from(el.children).every((c) => c.tagName === "TH" || c.tagName === "SCRIPT" || c.tagName === "STYLE");
                        const joined = fn.sanitize(cells.join(" | "), 1200);
                        if (joined && !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(joined)) {
                          const rowText = isTheadRow ? `Columns: ${joined}` : joined;
                          emittedProseChars += rowText.length;
                          entries.push({
                            kind: "line",
                            text: `text "${rowText}"`,
                            depth: cur.depth,
                            isTextLine: true,
                            textLen: rowText.length,
                            keepGroupAlive: true,
                            ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
                          });
                          nextInTextBlock = true;
                          if (!hasCtrlDesc) skipDescendants = true;
                        }
                      }
                    }
                  }
                } else if (tag === "LI") {
                  if (!el.querySelector("ul, ol, table, blockquote, h1, h2, h3, h4, h5, h6")) {
                    const tr = rectCache || (rectCache = el.getBoundingClientRect());
                    if (tr.width >= 4 && tr.height >= 4) {
                      if (tr.bottom <= nT + 2) {
                        aboveTextChars += Math.min(600, (el.textContent || "").trim().length);
                      } else if (tr.top >= nB - 2) {
                        belowTextChars += Math.min(600, (el.textContent || "").trim().length);
                      } else if (tr.right > nL + 2 && tr.left < nR - 2) {
                        const liVis = fn.isTextOrHeadingVisibleOnScreen(el, tr, nT, nB, nL, nR, docVw, docVh, body);
                        if (!liVis) {
                          if (tr.top < Math.max(120, nT + 90)) {
                            aboveTextChars += Math.min(600, (el.textContent || "").trim().length);
                          }
                        } else {
                          const hasCtrlDesc = Boolean(el.querySelector(INTERACTIVE_DESC_SEL));
                          const rawTxt = fn.extractReadableBlockText(el, 4e3, true);
                          const norm = rawTxt.toLowerCase();
                          if (rawTxt.length > 0 && !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(rawTxt) && !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm))) && (!hasCtrlDesc || rawTxt.length > fn.getControlTextRatio(el).ctrlLen + 5)) {
                            const bulletLine = `\u2022 ${rawTxt}`;
                            emittedProseChars += bulletLine.length;
                            entries.push({
                              kind: "line",
                              text: `text "${bulletLine}"`,
                              depth: cur.depth,
                              isTextLine: true,
                              textLen: bulletLine.length,
                              keepGroupAlive: true,
                              ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
                            });
                            nextInTextBlock = true;
                            if (!hasCtrlDesc) skipDescendants = true;
                          }
                        }
                      }
                    }
                  }
                } else {
                  const isSemanticProseTag = tag === "P" || tag === "BLOCKQUOTE" || tag === "DT" || tag === "DD" || tag === "FIGCAPTION" || tag === "PRE" || tag === "ADDRESS";
                  const isInlineVisualPara = !isSemanticProseTag && fn.isInlineVisualParagraph(el);
                  const isLeafTextContainer = isSemanticProseTag || isInlineVisualPara || (tag === "DIV" || tag === "SPAN" || tag === "TD" || tag === "TH" || tag === "LABEL" || tag === "SECTION" || tag === "ARTICLE" || tag === "STRONG" || tag === "EM" || tag === "SMALL") && !((tag === "TD" || tag === "TH") && el.closest && el.closest("tr") && !el.querySelector("p, ul, ol, h1, h2, h3, h4")) && !(tag === "LABEL" && (el.control || el.querySelector("input, select, textarea"))) && !el.querySelector("div, p, section, article, ul, ol, li, dl, h1, h2, h3, h4, h5, h6, table, form, blockquote, aside, nav, header, footer, pre, details, figure");
                  if (isLeafTextContainer && !(isSemanticProseTag && el.querySelector("main, nav, header, footer, table, ul, ol"))) {
                    const tr = rectCache || (rectCache = el.getBoundingClientRect());
                    if (tr.width >= 4 && tr.height >= 4) {
                      if (tr.bottom <= nT + 2) {
                        aboveTextChars += Math.min(800, (el.textContent || "").trim().length);
                      } else if (tr.top >= nB - 2) {
                        belowTextChars += Math.min(800, (el.textContent || "").trim().length);
                      } else if (tr.right > nL + 2 && tr.left < nR - 2) {
                        const txtVis = fn.isTextOrHeadingVisibleOnScreen(el, tr, nT, nB, nL, nR, docVw, docVh, body);
                        if (!txtVis) {
                          if (tr.top < Math.max(120, nT + 90)) {
                            aboveTextChars += Math.min(800, (el.textContent || "").trim().length);
                          }
                        } else {
                          const hasCtrlDesc = Boolean(el.querySelector(INTERACTIVE_DESC_SEL));
                          const maxBlockLen = 4e3;
                          const rawTxt = fn.extractReadableBlockText(el, maxBlockLen, tag !== "PRE");
                          const norm = rawTxt.toLowerCase();
                          if (rawTxt.length > 0 && !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(rawTxt) && !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm))) && (!hasCtrlDesc || rawTxt.length > fn.getControlTextRatio(el).ctrlLen + 5)) {
                            let inlineGid = 0;
                            if (!hasCtrlDesc && (tag === "SPAN" || tag === "STRONG" || tag === "EM" || tag === "SMALL") && (cs.display || "").toLowerCase().startsWith("inline")) {
                              const blockHost = (el.closest ? el.closest("p, div, li, section, article, blockquote, td, th, figcaption, dd") : null) || el;
                              const bhCs = window.getComputedStyle(blockHost);
                              if (!bhCs || !bhCs.display.includes("flex") && !bhCs.display.includes("grid")) {
                                inlineGid = inlineBlockSeqMap.get(blockHost) || 0;
                                if (!inlineGid) {
                                  inlineGid = ++inlineBlockSeq;
                                  inlineBlockSeqMap.set(blockHost, inlineGid);
                                }
                              }
                            }
                            emittedProseChars += rawTxt.length;
                            entries.push({
                              kind: "line",
                              text: `text "${rawTxt}"`,
                              depth: cur.depth,
                              isTextLine: true,
                              textLen: rawTxt.length,
                              keepGroupAlive: true,
                              ...inlineGid ? { inlineGroupId: inlineGid, rawText: rawTxt } : {},
                              ...cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}
                            });
                            nextInTextBlock = true;
                            if (!hasCtrlDesc && !el.querySelector("svg")) skipDescendants = true;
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
      const attachedPortals = attachedPortalsByOwner.get(el);
      if (attachedPortals && attachedPortals.length > 0) {
        const attachedDepth = Math.min(5, nextDepth > cur.depth ? nextDepth : cur.depth + 1);
        for (let ap = attachedPortals.length - 1; ap >= 0; ap--) {
          const apNode = attachedPortals[ap];
          dfsStack.push({
            node: apNode,
            depth: attachedDepth,
            cT: 0,
            cB: docVh,
            cL: 0,
            cR: docVw,
            pT: 0,
            pB: docVh,
            pL: 0,
            pR: docVw,
            inModal: floatingPortalSet.has(apNode) || cur.inModal,
            inAttachedRoot: true,
            suppressed: "",
            inTextBlock: false,
            inNavChrome: false,
            skipUi: false,
            inChrome: false,
            inHoverReveal: false,
            hasInteractiveAncestor: false,
            popupListRole: "",
            groupStack: nextGroupStack
          });
        }
      }
      const nextSkipUi = cur.skipUi || skipDescendants;
      if (nextSkipUi) {
        continue;
      }
      const onlyClosedSummary = tag === "DETAILS" && !el.hasAttribute("open");
      if (!onlyClosedSummary && el.shadowRoot && el.shadowRoot.childNodes.length > 0) {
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
            inTextBlock: nextInTextBlock,
            inNavChrome: nextInNavChrome,
            skipUi: nextSkipUi,
            inChrome: nextInChrome,
            inHoverReveal: nextInHoverReveal,
            inPopover: nextInPopover,
            hasInteractiveAncestor: nextHasInteractiveAncestor,
            inAriaHiddenStepper: nextInAriaHiddenStepper,
            popupListRole: nextPopupListRole,
            groupStack: nextGroupStack
          });
        }
      }
      const kids = el.childNodes;
      for (let k = kids.length - 1; k >= 0; k--) {
        if (onlyClosedSummary) {
          const kn = kids[k];
          if (kn.nodeType !== 1 || kn.tagName !== "SUMMARY") continue;
        }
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
          inTextBlock: nextInTextBlock,
          inNavChrome: nextInNavChrome,
          skipUi: nextSkipUi,
          inChrome: nextInChrome,
          inHoverReveal: nextInHoverReveal,
          inPopover: nextInPopover,
          hasInteractiveAncestor: nextHasInteractiveAncestor,
          inAriaHiddenStepper: nextInAriaHiddenStepper,
          popupListRole: nextPopupListRole,
          groupStack: nextGroupStack
        });
      }
    }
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
      inIframe: rp.inIframe
    }));
    let chosenY = pageScrollY;
    let chosenHeight = pageScrollHeight;
    let chosenViewH = docVh;
    let chosenMax = pageMaxScrollY;
    let scrollableTarget = pageMaxScrollY > 25 ? "page" : "none";
    if (modalPane && isBlockingModal) {
      chosenY = modalPane.scrollY;
      chosenHeight = modalPane.scrollHeight;
      chosenViewH = modalPane.clientHeight;
      chosenMax = modalPane.maxScrollY;
      scrollableTarget = chosenMax > 15 ? "inner_pane" : "none";
    } else if (largestInnerPane && largestInnerPane.area >= docVw * docVh * 0.35 && (pageMaxScrollY <= 25 || pageMaxScrollY <= 100 && largestInnerPane.maxScrollY > Math.max(120, pageMaxScrollY * 1.5))) {
      chosenY = largestInnerPane.scrollY;
      chosenHeight = largestInnerPane.scrollHeight;
      chosenViewH = largestInnerPane.clientHeight;
      chosenMax = largestInnerPane.maxScrollY;
      scrollableTarget = chosenMax > 15 ? "inner_pane" : "none";
    }
    const percent = chosenMax > 0 ? Math.min(100, Math.round((chosenY + chosenViewH) / chosenHeight * 100)) : 100;
    const atBottom = chosenMax <= 20 || chosenY >= chosenMax - 20;
    const canScrollUp = chosenY > 8;
    const canScrollDown = chosenMax > 20 && chosenY < chosenMax - 10;
    let focusedElement = null;
    if (deepActiveEl && deepActiveEl !== body && deepActiveEl !== document.documentElement) {
      const fTag = deepActiveEl.tagName.toLowerCase();
      const fRole = (deepActiveEl.getAttribute("role") || "").toLowerCase();
      const fExp = deepActiveEl.getAttribute("aria-expanded") || "";
      const fHasPopup = deepActiveEl.getAttribute("aria-haspopup") || (deepActiveEl.getAttribute("aria-autocomplete") ? "listbox" : "");
      const fIsInput = fTag === "input" || fTag === "textarea" || deepActiveEl.isContentEditable || fRole === "textbox" || fRole === "searchbox" || fRole === "combobox";
      focusedElement = {
        tagName: fTag,
        type: deepActiveEl.type || "",
        ...fRole ? { role: fRole } : {},
        ...fExp ? { ariaExpanded: fExp } : {},
        ...fHasPopup ? { hasPopup: fHasPopup } : {},
        placeholder: deepActiveEl.placeholder || "",
        name: deepActiveEl.name || "",
        value: fIsInput ? (deepActiveEl.value || deepActiveEl.textContent || "").slice(0, 80) : "",
        isInput: fIsInput
      };
    }
    const sigElCount = document.getElementsByTagName("*").length;
    const sigFocus = focusedElement ? `${focusedElement.tagName}:${focusedElement.value || ""}` : "";
    const quickDomSig = isMain ? `${w2.__aiMajorDomEpoch || 0}:${sigElCount}:${pageScrollY}:${sigFocus}` : "";
    const suspectedClosedShadow = isMain && document.readyState === "complete" && emittedInteractive === 0 && emittedProseChars < 40 && sigElCount > 20 && !isBlockingModal && extraPortalRoots.length === 0;
    const gridContainerCount = document.querySelectorAll('[role="grid"], [role="treegrid"]').length;
    gridRoleCount += gridContainerCount * 2;
    if (entries.length > 1) {
      const mergedEntries = [];
      for (let mi = 0; mi < entries.length; mi++) {
        const curEnt = entries[mi];
        const prevEnt = mergedEntries.length > 0 ? mergedEntries[mergedEntries.length - 1] : null;
        if (curEnt.kind === "line" && curEnt.inlineGroupId && curEnt.rawText && prevEnt && prevEnt.kind === "line" && prevEnt.inlineGroupId === curEnt.inlineGroupId && prevEnt.rawText) {
          const pTop = prevEnt.groupStack && prevEnt.groupStack.length > 0 ? prevEnt.groupStack[prevEnt.groupStack.length - 1].id : 0;
          const cTop = curEnt.groupStack && curEnt.groupStack.length > 0 ? curEnt.groupStack[curEnt.groupStack.length - 1].id : 0;
          if (pTop === cTop && prevEnt.rawText.length + curEnt.rawText.length < 4e3) {
            const needSpace = !/\s$/.test(prevEnt.rawText) && !/^[,.;:!?)\]}'"]/.test(curEnt.rawText) && !/[([{'"]$/.test(prevEnt.rawText);
            const combined = prevEnt.rawText + (needSpace ? " " : "") + curEnt.rawText;
            prevEnt.rawText = combined;
            prevEnt.text = `text "${combined}"`;
            prevEnt.textLen = combined.length;
            continue;
          }
        }
        mergedEntries.push(curEnt);
      }
      entries.length = 0;
      for (let mi = 0; mi < mergedEntries.length; mi++) {
        entries.push(mergedEntries[mi]);
      }
    }
    if (typeof fn.runPaintGapPass === "function" && body) {
      const gapRes = fn.runPaintGapPass({
        entries,
        refMap,
        refSeq,
        emittedInteractive,
        maxViewportEls: MAX_VIEWPORT_ELS,
        maxFrameEntries: MAX_FRAME_ENTRIES,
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
        includeProse
      });
      if (gapRes) {
        refSeq = gapRes.refSeq;
        emittedInteractive = gapRes.emittedInteractive;
      }
    }
    let iSort = 0;
    while (iSort < entries.length) {
      const first = entries[iSort];
      if (first.kind !== "el" || first.area > 4e4) {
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
        if (cand.kind !== "el") break;
        const candStack = cand.groupStack || [];
        const candTopId = candStack.length > 0 ? candStack[candStack.length - 1].id : 0;
        if (cand.area > 4e4 || cand.depth !== first.depth || Boolean(cand.inModal) !== Boolean(first.inModal) || candStack.length !== firstStackLen || candTopId !== firstTopId || Math.max(maxY, cand.y) - Math.min(minY, cand.y) > 10) {
          break;
        }
        if (cand.y < minY) minY = cand.y;
        if (cand.y > maxY) maxY = cand.y;
        jSort++;
      }
      if (jSort - iSort > 1) {
        const rowSlice = entries.slice(iSort, jSort).sort((a, b) => a.kind === "el" && b.kind === "el" ? a.x - b.x : 0);
        for (let k = 0; k < rowSlice.length; k++) {
          entries[iSort + k] = rowSlice[k];
        }
      }
      iSort = jSort;
    }
    const groupTable = [];
    const groupIdxById = /* @__PURE__ */ new Map();
    const emittedUrls = /* @__PURE__ */ new Set();
    for (let ei = 0; ei < entries.length; ei++) {
      const ent = entries[ei];
      if (ent.kind === "el" && ent.url) {
        emittedUrls.add(ent.url);
      }
      const gs = ent.groupStack;
      if (Array.isArray(gs) && gs.length > 0) {
        const gids = [];
        for (let gi = 0; gi < gs.length; gi++) {
          const g = gs[gi];
          let gIdx = groupIdxById.get(g.id);
          if (gIdx === void 0) {
            gIdx = groupTable.length;
            groupIdxById.set(g.id, gIdx);
            groupTable.push(g);
          }
          gids.push(gIdx);
        }
        ent.groupIds = gids;
        delete ent.groupStack;
      }
    }
    const rawSearchCatalog = [];
    if (isMain && !isBlockingModal) {
      const locHref = String(window.location?.href || "");
      const isProductDetailPage = /\/(?:dp|gp\/product)\/[A-Z0-9]{10}(?:[/?#]|$)/i.test(locHref);
      if (!isProductDetailPage) {
        const amzCards = Array.from(
          document.querySelectorAll('[data-component-type="s-search-result"][data-asin]')
        ).filter((n) => /^[A-Z0-9]{10}$/i.test((n.getAttribute("data-asin") || "").trim()));
        const looksLikeSearchPage = amzCards.length >= 3 || /[/?](?:s\b|search|sch\b)|[?&](?:k|q|query|_nkw|search_query)=/i.test(locHref);
        let cardEls = amzCards;
        if (cardEls.length < 3 && looksLikeSearchPage) {
          const fallbackCandidates = Array.from(
            document.querySelectorAll(
              'li.s-item, [data-testid*="result" i], [data-testid*="product" i], article, [role="listitem"], div[class*="product-card" i], div[class*="search-result" i], li[class*="product" i]'
            )
          );
          const filteredCards = [];
          for (let fi = 0; fi < fallbackCandidates.length && filteredCards.length < 40; fi++) {
            const cand = fallbackCandidates[fi];
            if (cand.closest('header, nav, footer, aside, [id*="carousel"], [class*="carousel" i]')) continue;
            const cr = fn.getRect(cand);
            if (cr.width < 120 || cr.height < 60 || cr.width > docVw * 0.94 || cr.height > 980) continue;
            if (cand.querySelector("a[href]")) filteredCards.push(cand);
          }
          cardEls = filteredCards;
        }
        if (cardEls.length >= 3) {
          const seenCatKeys = /* @__PURE__ */ new Set();
          for (let ci = 0; ci < cardEls.length && rawSearchCatalog.length < 18; ci++) {
            const card = cardEls[ci];
            const ccs = fn.getCs(card);
            if (!ccs || ccs.display === "none" || ccs.visibility === "hidden" || Number(ccs.opacity) <= 0) continue;
            const cardAsin = (card.getAttribute("data-asin") || "").trim();
            const hasAmzSponsoredAttr = card.getAttribute("data-component-type") === "sp-sponsored-result" || card.classList.contains("AdHolder") || Boolean(card.closest('[data-component-type="sp-sponsored-result"], .AdHolder'));
            const spBadgeEl = card.querySelector(
              '.puis-sponsored-label-text, .s-sponsored-label-text, [aria-label*="Sponsored" i], [data-cy*="sponsored" i]'
            );
            let isSponsored = Boolean(hasAmzSponsoredAttr || spBadgeEl);
            if (!isSponsored) {
              const spans = card.querySelectorAll("span, div, a");
              for (let si = 0; si < spans.length && si < 24; si++) {
                const sTxt = (spans[si].textContent || "").trim();
                if (/^(?:sponsored|ad)$/i.test(sTxt)) {
                  isSponsored = true;
                  break;
                }
              }
            }
            let bestAnchor = card.querySelector(
              'h2 a[href], h3 a[href], [data-cy="title-recipe"] a[href], a[href*="/dp/"], a[href*="/gp/product/"]'
            );
            if (!bestAnchor) {
              const anchors = card.querySelectorAll("a[href]");
              let bestLen = 0;
              for (let ai = 0; ai < anchors.length && ai < 16; ai++) {
                const a = anchors[ai];
                const ah = a.href || "";
                if (!ah || !ah.startsWith("http") || /(?:#customerReviews|\/product-reviews\/|\/gp\/help\/|javascript:)/i.test(ah)) {
                  continue;
                }
                const at = fn.sanitize(a.textContent || "", 120);
                if (at.length > bestLen && !/^\d[\d,.]*\s*(?:out of|ratings|reviews|stars)?$/i.test(at)) {
                  bestLen = at.length;
                  bestAnchor = a;
                }
              }
            }
            const rawHref = bestAnchor?.href || "";
            let catUrl = rawHref;
            if (cardAsin && /^[A-Z0-9]{10}$/i.test(cardAsin) && /amazon\./i.test(window.location.hostname || "")) {
              catUrl = `${window.location.origin}/dp/${cardAsin.toUpperCase()}`;
            }
            if (!catUrl || !catUrl.startsWith("http")) continue;
            const dedupKey = cardAsin && /^[A-Z0-9]{10}$/i.test(cardAsin) ? `asin:${cardAsin.toUpperCase()}` : catUrl.split("#")[0];
            if (seenCatKeys.has(dedupKey)) continue;
            const headEl = card.querySelector('h2, h3, h4, [data-cy="title-recipe"] span, [role="heading"]');
            let titleTxt = fn.sanitize(headEl?.textContent || bestAnchor?.textContent || "", 125);
            if (!titleTxt || titleTxt.length < 6) {
              titleTxt = fn.sanitize(card.getAttribute("aria-label") || "", 125);
            }
            if (!titleTxt || titleTxt.length < 6) continue;
            let priceTxt = "";
            const priceSelectors = [
              '.a-price:not([data-a-strike="true"]) .a-offscreen',
              '[data-a-color="price"] .a-offscreen',
              ".a-price .a-offscreen",
              ".s-item__price",
              '[data-testid*="price" i]',
              '[class*="price" i]'
            ];
            for (let pi = 0; pi < priceSelectors.length && !priceTxt; pi++) {
              const pEls = card.querySelectorAll(priceSelectors[pi]);
              for (let pj = 0; pj < pEls.length && pj < 6; pj++) {
                const pEl = pEls[pj];
                if (pEl.getAttribute("data-a-strike") === "true" || pEl.closest('[data-a-strike="true"], .a-text-price')) continue;
                const pMatch = (pEl.textContent || "").replace(/\s+/g, " ").match(/[$£€₹]\s?\d[\d,]*(?:\.\d{2})?/);
                if (pMatch) {
                  priceTxt = pMatch[0].replace(/\s+/g, "");
                  break;
                }
              }
            }
            if (!priceTxt) {
              const cardPriceMatch = (card.textContent || "").replace(/\s+/g, " ").match(/[$£€₹]\s?\d[\d,]*(?:\.\d{2})?/);
              if (cardPriceMatch) priceTxt = cardPriceMatch[0].replace(/\s+/g, "");
            }
            let ratingTxt = "";
            const starEl = card.querySelector('[aria-label*="out of 5" i], [aria-label*="stars" i], .a-icon-alt');
            const starSource = (starEl?.getAttribute("aria-label") || starEl?.textContent || card.textContent || "").replace(/\s+/g, " ");
            const starMatch = starSource.match(/\b(\d(?:\.\d)?)\s*out of\s*5(?:\s*stars?)?\b/i) || starSource.match(/\b(\d\.\d)\s*(?:★|stars?)\b/i);
            if (starMatch) {
              ratingTxt = `${starMatch[1]}\u2605`;
              const revEl = card.querySelector('a[href*="customerReviews"], [aria-label*="ratings" i], .s-underline-text');
              const revSource = revEl ? revEl.getAttribute("aria-label") || revEl.textContent || "" : "";
              const revMatch = revSource.replace(/\s+/g, " ").match(/\(?([\d,]{1,8}(?:\.\d+)?[kKmM]?)\)?/);
              if (revMatch) {
                ratingTxt += ` (${revMatch[1]})`;
              }
            }
            if (!priceTxt && !ratingTxt && amzCards.length === 0) continue;
            seenCatKeys.add(dedupKey);
            if (catUrl.startsWith("http") && !seenCollectedHrefs.has(catUrl)) {
              seenCollectedHrefs.add(catUrl);
              collectedHrefs.push(catUrl);
            }
            if (rawHref && rawHref.startsWith("http") && !seenCollectedHrefs.has(rawHref)) {
              seenCollectedHrefs.add(rawHref);
              collectedHrefs.push(rawHref);
            }
            rawSearchCatalog.push({
              title: titleTxt,
              ...priceTxt ? { price: priceTxt } : {},
              ...ratingTxt ? { rating: ratingTxt } : {},
              ...isSponsored ? { sponsored: true } : {},
              url: catUrl,
              ...rawHref && rawHref !== catUrl ? { rawHref } : {}
            });
          }
        }
      }
    }
    const extraHrefs = [];
    for (let hi = 0; hi < collectedHrefs.length; hi++) {
      const href = collectedHrefs[hi];
      if (!emittedUrls.has(href)) {
        extraHrefs.push(href);
      }
    }
    const walkStats = {
      jsMs: Math.round(performance.now() - tWalkStart),
      visited: visitedElements,
      hitTests: walkCtx.hitTests,
      styleReads: walkCtx.styleReads,
      rectReads: walkCtx.rectReads
    };
    fn._ctx = null;
    return {
      title: fn.sanitize(document.title || "", 70),
      entries,
      ...groupTable.length > 0 ? { groupTable } : {},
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
        filterControlHints
      },
      collectedHrefs: extraHrefs,
      ...rawSearchCatalog.length >= 3 ? { rawSearchCatalog } : {},
      visibleIframeCount,
      focusedElement,
      quickDomSig,
      pageScrollY,
      emittedProseChars,
      aboveTextChars,
      belowTextChars,
      belowHeadingSamples,
      scrollProgress: {
        scrollY: chosenY,
        maxScrollY: chosenMax,
        viewportHeight: chosenViewH,
        percent,
        atBottom,
        scrollableTarget,
        canScrollUp,
        canScrollDown
      },
      scrollablePanes: cleanPanes,
      suspectedClosedShadow,
      uniqueIconSvgs,
      stats: walkStats
    };
  }

  // src/browser/browserNamingAndIcons.ts
  function registerBrowserNamingAndIcons() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.getCleanText = (el) => {
      if (!el) return "";
      if (el.querySelector && el.querySelector("noscript, script, style, template")) {
        const clone = el.cloneNode(true);
        const junk = clone.querySelectorAll("noscript, script, style, template");
        for (let ji = 0; ji < junk.length; ji++) {
          junk[ji].remove();
        }
        return clone.textContent || "";
      }
      return el.textContent || "";
    };
    fn.getLabelledByText = (el) => {
      const ids = (el.getAttribute("aria-labelledby") || "").trim();
      if (!ids) return "";
      const root = el.getRootNode ? el.getRootNode() : document;
      const parts = [];
      for (const id of ids.split(/\s+/)) {
        const target = (root && typeof root.getElementById === "function" ? root.getElementById(id) : null) || document.getElementById(id);
        if (target) {
          const t = fn.getCleanText(target).trim();
          if (t) parts.push(t);
        }
      }
      return parts.join(" ").trim();
    };
    fn.getAccessibleName = (el, role, isSubmitBtn) => {
      const rawAria = (el.getAttribute("aria-label") || "").trim();
      const isGenericPlaceholderAria = /^(?:property\s+value|cell|checkbox|radio|switch|button|icon(?:\s+button)?|empty|value)$/i.test(rawAria);
      if (rawAria && !isGenericPlaceholderAria) return fn.sanitize(rawAria, 100);
      const labelledBy = fn.getLabelledByText(el);
      if (labelledBy) return fn.sanitize(labelledBy, 100);
      const tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        const labels = el.labels;
        if (labels && labels.length > 0) {
          const lParts = [];
          for (let i = 0; i < labels.length; i++) {
            const lEl = labels[i];
            const lAria = (lEl.getAttribute("aria-label") || "").trim();
            if (lAria) {
              lParts.push(lAria);
              continue;
            }
            let lt = "";
            if (lEl.contains(el) && lEl.querySelector("select, option")) {
              const lClone = lEl.cloneNode(true);
              const nested = lClone.querySelectorAll("select, option, textarea, input, script, style, noscript, template");
              for (let nc = 0; nc < nested.length; nc++) {
                nested[nc].remove();
              }
              lt = (lClone.textContent || "").trim();
            } else {
              lt = fn.getCleanText(lEl).trim();
            }
            if (lt) lParts.push(lt);
          }
          const joined = lParts.join(" ").trim();
          if (joined) return fn.sanitize(joined, 100);
        }
        if (isSubmitBtn) {
          const v = el.value || el.getAttribute("value");
          if (v && v.trim()) return fn.sanitize(v, 100);
        }
        const ph2 = el.getAttribute("placeholder");
        if (ph2 && ph2.trim()) return fn.sanitize(ph2, 100);
        const ti = el.getAttribute("title");
        if (ti && ti.trim()) return fn.sanitize(ti, 100);
        const nm = el.getAttribute("name");
        if (nm && nm.trim()) return fn.sanitize(nm, 100);
        if (tag === "INPUT") {
          const it = String(el.type || "text").toLowerCase();
          return fn.sanitize(it || "text input", 60);
        }
        return tag === "SELECT" ? "Select" : "Text input";
      }
      if (role === "canvas") {
        return fn.sanitize(el.getAttribute("title") || el.id || "Drawing Canvas", 80);
      }
      const title = el.getAttribute("title");
      const ph = el.getAttribute("placeholder");
      let txt = "";
      if (role === "treeitem" && el.childElementCount > 0 && el.querySelector?.('[role="group"], [role="tree"], [role="treeitem"]')) {
        const tParts = [];
        for (let ci = 0; ci < el.childNodes.length; ci++) {
          const cn = el.childNodes[ci];
          if (cn.nodeType === 3) {
            const nt = (cn.nodeValue || "").trim();
            if (nt) tParts.push(nt);
          } else if (cn.nodeType === 1) {
            const ce = cn;
            const cRole = (ce.getAttribute("role") || "").toLowerCase();
            if (cRole === "group" || cRole === "tree" || cRole === "treeitem" || ce.querySelector?.('[role="treeitem"], [role="group"]')) continue;
            const ct = fn.getCleanText(ce).trim();
            if (ct) tParts.push(ct);
          }
        }
        txt = tParts.join(" ").trim();
      }
      if (!txt) {
        txt = fn.getCleanText(el);
      }
      if ((!txt || !txt.trim()) && el.childElementCount > 0) {
        const altImg = el.querySelector("img[alt], [aria-label], [title]");
        if (altImg) {
          txt = altImg.getAttribute("alt") || altImg.getAttribute("aria-label") || altImg.getAttribute("title") || "";
        } else {
          const svgTitle = el.querySelector("svg title");
          if (svgTitle && svgTitle.textContent) txt = svgTitle.textContent;
        }
      }
      if (txt && txt.trim()) return fn.sanitize(txt, 100);
      if (ph && ph.trim()) return fn.sanitize(ph, 100);
      if (title && title.trim()) return fn.sanitize(title, 100);
      const dataTooltip = el.getAttribute("data-tooltip") || el.getAttribute("data-original-title") || el.getAttribute("data-tooltip-content") || el.getAttribute("data-tip") || el.getAttribute("data-label") || el.getAttribute("aria-description");
      if (dataTooltip && dataTooltip.trim()) return fn.sanitize(dataTooltip, 100);
      const descIds = (el.getAttribute("aria-describedby") || "").trim();
      if (descIds) {
        const root = el.getRootNode ? el.getRootNode() : document;
        for (const did of descIds.split(/\s+/)) {
          const dEl = (root && typeof root.getElementById === "function" ? root.getElementById(did) : null) || document.getElementById(did);
          const dTxt = fn.getCleanText(dEl).trim();
          if (dTxt) {
            return fn.sanitize(dTxt, 100);
          }
        }
      }
      if (el.parentElement && el.parentElement.childElementCount <= 2) {
        const pTip = el.parentElement.getAttribute("title") || el.parentElement.getAttribute("data-tooltip") || el.parentElement.getAttribute("aria-label");
        if (pTip && pTip.trim() && !/^(?:property\s+value|cell|checkbox|button|icon)$/i.test(pTip.trim())) {
          return fn.sanitize(pTip, 100);
        }
      }
      const svgEl = el.querySelector?.("svg");
      const svgClassRaw = typeof svgEl?.getAttribute("class") === "string" ? svgEl.getAttribute("class") || "" : "";
      const iconLibMatch = svgClassRaw.match(/\b(?:lucide|tabler-icon|bi|mdi|ri|hi|fa)-([a-z0-9-]+)\b/i);
      const iconHintSrc = el.getAttribute("data-testid") || el.getAttribute("data-icon") || el.getAttribute("name") || svgEl?.getAttribute("data-icon") || svgEl?.getAttribute("aria-label") || svgEl?.getAttribute("name") || (iconLibMatch ? iconLibMatch[1] : "") || "";
      if (iconHintSrc) {
        const cleanedHint = iconHintSrc.replace(/\b(?:lucide|icon|svg|btn|button|notion|inline|flex|block|w-\d+|h-\d+|text-\w+)\b/gi, " ").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
        if (cleanedHint && cleanedHint.length >= 2 && cleanedHint.length <= 45 && !/^[0-9a-f]{6,}$/i.test(cleanedHint)) {
          return fn.sanitize(cleanedHint, 60);
        }
      }
      return rawAria ? fn.sanitize(rawAria, 100) : "";
    };
    fn.collectIconProbe = (el, mode, uniqueIconSvgs, seenIconHashes, body) => {
      if (uniqueIconSvgs.length >= 56) return void 0;
      const ctx = fn._ctx;
      const includeAllIconSvgs = Boolean(ctx && ctx.includeAllIconSvgs);
      const sentIconHashes = ctx && ctx.sentIconHashes ? ctx.sentIconHashes : null;
      const svgHashCache = w2.__aiSvgHashCache || (w2.__aiSvgHashCache = /* @__PURE__ */ new WeakMap());
      let targetSvg = null;
      if (mode === "name") {
        if (el.tagName && el.tagName.toUpperCase() === "SVG") {
          const sr = ctx ? fn.getRect(el) : el.getBoundingClientRect();
          if (sr.width >= 8 && sr.height >= 8 && sr.width <= 64 && sr.height <= 64) {
            targetSvg = el;
          }
        } else {
          const svgs = el.querySelectorAll("svg");
          for (let si = 0; si < svgs.length; si++) {
            const cand = svgs[si];
            const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
            if (!scs || scs.display === "none" || scs.visibility === "hidden" || Number(scs.opacity) <= 0) continue;
            const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
            if (sr.width >= 8 && sr.height >= 8 && sr.width <= 64 && sr.height <= 64) {
              targetSvg = cand;
              break;
            }
          }
        }
      } else if (mode === "input") {
        let wrap = el.parentElement;
        for (let up = 0; up < 2 && wrap && wrap !== body; up++) {
          const wr = ctx ? fn.getRect(wrap) : wrap.getBoundingClientRect();
          if (wr.height > 72 || wr.width > 760) break;
          if (wrap.querySelectorAll('input:not([type="hidden"]), textarea, select').length !== 1) break;
          const svgs = wrap.querySelectorAll("svg");
          for (let si = 0; si < svgs.length; si++) {
            const cand = svgs[si];
            if (cand.closest && cand.closest('button, a, [role="button"], [role="link"]')) continue;
            const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
            if (!scs || scs.display === "none" || scs.visibility === "hidden" || Number(scs.opacity) <= 0) continue;
            const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
            if (sr.width >= 8 && sr.height >= 8 && sr.width <= 32 && sr.height <= 32) {
              targetSvg = cand;
              break;
            }
          }
          if (targetSvg) break;
          wrap = wrap.parentElement;
        }
      } else if (mode === "badge") {
        const svgs = el.querySelectorAll("svg");
        if (svgs.length === 0 || svgs.length > 2) return void 0;
        for (let si = 0; si < svgs.length; si++) {
          const cand = svgs[si];
          const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
          if (!scs || scs.display === "none" || scs.visibility === "hidden" || Number(scs.opacity) <= 0) continue;
          const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
          if (sr.width >= 8 && sr.height >= 8 && sr.width <= 36 && sr.height <= 36) {
            targetSvg = cand;
            break;
          }
        }
      } else {
        const svgs = el.querySelectorAll("svg");
        if (svgs.length === 0 || svgs.length > 2) return void 0;
        const btnRect = ctx ? fn.getRect(el) : el.getBoundingClientRect();
        let bestRight = -Infinity;
        for (let si = 0; si < svgs.length; si++) {
          const cand = svgs[si];
          const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
          if (!scs || scs.display === "none" || scs.visibility === "hidden" || Number(scs.opacity) <= 0) continue;
          const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
          if (sr.width < 6 || sr.height < 6 || sr.width > 28 || sr.height > 28) continue;
          if (svgs.length > 1 && sr.left + sr.width * 0.5 < btnRect.left + btnRect.width * 0.45) continue;
          if (sr.right >= bestRight) {
            bestRight = sr.right;
            targetSvg = cand;
          }
        }
      }
      if (!targetSvg) return void 0;
      try {
        const svgCs = ctx ? fn.getCs(targetSvg) : window.getComputedStyle(targetSvg);
        const cssTf = (svgCs.transform || "").trim();
        const firstChildEl = targetSvg.firstElementChild;
        const quickSig = `${targetSvg.getAttribute("class") || ""}|${cssTf}|${targetSvg.childElementCount}|${targetSvg.getAttribute("viewBox") || ""}|${firstChildEl?.getAttribute("d")?.slice(0, 28) || ""}|${firstChildEl?.getAttribute("href") || firstChildEl?.getAttribute("xlink:href") || ""}`;
        if (!includeAllIconSvgs && sentIconHashes) {
          const cachedSvg = svgHashCache.get(targetSvg);
          if (cachedSvg && cachedSvg.sig === quickSig && sentIconHashes.has(cachedSvg.hash)) {
            return { hash: cachedSvg.hash, mode };
          }
        }
        const clone = targetSvg.cloneNode(true);
        const noiseNodes = clone.querySelectorAll("title, desc, script, style, animate, animateTransform, animateMotion");
        for (let ni = noiseNodes.length - 1; ni >= 0; ni--) {
          noiseNodes[ni].parentNode?.removeChild(noiseNodes[ni]);
        }
        const rootNode = targetSvg.getRootNode ? targetSvg.getRootNode() : document;
        const useNodes = clone.querySelectorAll("use");
        for (let ui = useNodes.length - 1; ui >= 0; ui--) {
          const useEl = useNodes[ui];
          const rawRef = useEl.getAttribute("href") || useEl.getAttribute("xlink:href") || "";
          const hashIdx = rawRef.indexOf("#");
          if (hashIdx === -1) continue;
          const symId = rawRef.slice(hashIdx + 1).trim();
          if (!symId) continue;
          const symEl = (rootNode && typeof rootNode.getElementById === "function" ? rootNode.getElementById(symId) : null) || document.getElementById(symId);
          if (!symEl) continue;
          if (!clone.getAttribute("viewBox") && symEl.getAttribute("viewBox")) {
            clone.setAttribute("viewBox", symEl.getAttribute("viewBox"));
          }
          const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
          for (const attr of ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "transform", "x", "y"]) {
            const av = useEl.getAttribute(attr);
            if (av) g.setAttribute(attr, av);
          }
          const symKids = symEl.childNodes;
          for (let sk = 0; sk < symKids.length; sk++) {
            g.appendChild(symKids[sk].cloneNode(true));
          }
          useEl.parentNode?.replaceChild(g, useEl);
        }
        const shapeSel = "path, circle, rect, line, polygon, polyline, ellipse";
        const origShapes = targetSvg.querySelectorAll(shapeSel);
        const cloneShapes = clone.querySelectorAll(shapeSel);
        if (origShapes.length === cloneShapes.length) {
          for (let pi = 0; pi < cloneShapes.length; pi++) {
            const oShape = origShapes[pi];
            const cShape = cloneShapes[pi];
            const pcs = ctx ? fn.getCs(oShape) : window.getComputedStyle(oShape);
            if (pcs.display === "none" || pcs.visibility === "hidden") {
              cShape.setAttribute("display", "none");
              continue;
            }
            const fillVal = (pcs.fill || "").trim().toLowerCase();
            if (fillVal === "none" || fillVal === "transparent" || fillVal === "rgba(0, 0, 0, 0)") {
              cShape.setAttribute("fill", "none");
            } else if (fillVal && !fillVal.startsWith("url(")) {
              const fM = fillVal.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
              const fWhite = Boolean(fM && (fM[4] === void 0 || Number(fM[4]) > 0.1) && Number(fM[1]) >= 245 && Number(fM[2]) >= 245 && Number(fM[3]) >= 245);
              cShape.setAttribute("fill", fWhite ? "white" : "currentColor");
            }
            const strokeVal = (pcs.stroke || "").trim().toLowerCase();
            const swPx = parseFloat(pcs.strokeWidth || "0");
            if (!strokeVal || strokeVal === "none" || strokeVal === "transparent" || strokeVal === "rgba(0, 0, 0, 0)" || !(swPx > 0)) {
              cShape.setAttribute("stroke", "none");
            } else {
              const sM = strokeVal.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
              const sWhite = Boolean(sM && (sM[4] === void 0 || Number(sM[4]) > 0.1) && Number(sM[1]) >= 245 && Number(sM[2]) >= 245 && Number(sM[3]) >= 245);
              cShape.setAttribute("stroke", sWhite ? "white" : "currentColor");
              cShape.setAttribute("stroke-width", String(Number(swPx.toFixed(2))));
              if (pcs.strokeLinecap) cShape.setAttribute("stroke-linecap", pcs.strokeLinecap);
              if (pcs.strokeLinejoin) cShape.setAttribute("stroke-linejoin", pcs.strokeLinejoin);
            }
            if (pcs.fillRule && pcs.fillRule !== "nonzero") cShape.setAttribute("fill-rule", pcs.fillRule);
            if (pcs.clipRule && pcs.clipRule !== "nonzero") cShape.setAttribute("clip-rule", pcs.clipRule);
            cShape.removeAttribute("class");
            cShape.removeAttribute("style");
            cShape.removeAttribute("id");
          }
        }
        let vb = (clone.getAttribute("viewBox") || "").trim();
        if (!vb) {
          const baseVal = targetSvg.viewBox?.baseVal;
          if (baseVal && baseVal.width > 0 && baseVal.height > 0) {
            vb = `${baseVal.x} ${baseVal.y} ${baseVal.width} ${baseVal.height}`;
          } else {
            const sr = ctx ? fn.getRect(targetSvg) : targetSvg.getBoundingClientRect();
            const vwAttr = parseFloat(clone.getAttribute("width") || "0");
            const vhAttr = parseFloat(clone.getAttribute("height") || "0");
            const vbW = vwAttr > 0 ? vwAttr : Math.max(16, Math.round(sr.width || 24));
            const vbH = vhAttr > 0 ? vhAttr : Math.max(16, Math.round(sr.height || 24));
            vb = `0 0 ${vbW} ${vbH}`;
          }
          clone.setAttribute("viewBox", vb);
        }
        if (cssTf && cssTf !== "none" && cssTf.startsWith("matrix(")) {
          const parts = cssTf.slice(7, -1).split(",").map((v) => parseFloat(v.trim()));
          if (parts.length === 6 && parts.every((n) => Number.isFinite(n)) && (Math.abs(parts[0] - 1) > 0.02 || Math.abs(parts[1]) > 0.02 || Math.abs(parts[2]) > 0.02 || Math.abs(parts[3] - 1) > 0.02)) {
            const vbNums = vb.split(/[\s,]+/).map(Number);
            const cx = vbNums.length === 4 && vbNums.every(Number.isFinite) ? vbNums[0] + vbNums[2] / 2 : 12;
            const cy = vbNums.length === 4 && vbNums.every(Number.isFinite) ? vbNums[1] + vbNums[3] / 2 : 12;
            const gRot = document.createElementNS("http://www.w3.org/2000/svg", "g");
            gRot.setAttribute(
              "transform",
              `translate(${cx} ${cy}) matrix(${parts[0]} ${parts[1]} ${parts[2]} ${parts[3]} 0 0) translate(${-cx} ${-cy})`
            );
            while (clone.firstChild) {
              gRot.appendChild(clone.firstChild);
            }
            clone.appendChild(gRot);
          }
        }
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.removeAttribute("class");
        clone.removeAttribute("style");
        clone.removeAttribute("id");
        clone.removeAttribute("width");
        clone.removeAttribute("height");
        for (let ai = clone.attributes.length - 1; ai >= 0; ai--) {
          const aName = clone.attributes[ai].name;
          if (aName.startsWith("data-") || aName.startsWith("aria-") || aName === "focusable") {
            clone.removeAttribute(aName);
          }
        }
        const markup = new XMLSerializer().serializeToString(clone).replace(/\s+/g, " ").trim();
        if (!markup || markup.length > 12e3 || !/<(?:path|circle|rect|line|polygon|polyline|ellipse)\b/i.test(markup)) {
          return void 0;
        }
        let h = 2166136261;
        for (let hi = 0; hi < markup.length; hi++) {
          h ^= markup.charCodeAt(hi);
          h = Math.imul(h, 16777619);
        }
        const hash = (h >>> 0).toString(36);
        svgHashCache.set(targetSvg, { sig: quickSig, hash });
        const alreadySent = !includeAllIconSvgs && Boolean(sentIconHashes && sentIconHashes.has(hash));
        if (!alreadySent && !seenIconHashes.has(hash)) {
          seenIconHashes.add(hash);
          uniqueIconSvgs.push({ hash, svg: markup });
          if (sentIconHashes && sentIconHashes.size < 600) {
            sentIconHashes.add(hash);
          }
        }
        return { hash, mode };
      } catch {
        return void 0;
      }
    };
  }

  // src/browser/browserPaintGapPass.ts
  function registerBrowserPaintGapPass() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.runPaintGapPass = (ctx) => {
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
        maxFrameEntries
      } = ctx;
      let refSeq = ctx.refSeq;
      let emittedInteractive = ctx.emittedInteractive;
      let addedCount = 0;
      const scanRoot = isBlockingModal && activeModalEl ? activeModalEl : body;
      if (!scanRoot || !document.createTreeWalker || !document.createRange) {
        return { refSeq, emittedInteractive, addedCount };
      }
      const MAX_NODES = 12e3;
      const MAX_GAP_EMITS = 64;
      const SKIP_TEXT_TAGS = {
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
        INPUT: 1
      };
      const BLOCK_BREAK_TAGS = {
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
        FIELDSET: 1
      };
      const PRICE_RE = /^(?:[A-Z]{1,3}\s?)?[$£€¥₹฿₫₱₩]\s?\d[\d,.]*(?:\s?[-–]\s?(?:[A-Z]{1,3}\s?)?[$£€¥₹฿₫₱₩]?\s?\d[\d,.]*)?$|^\d[\d,.]*\s?(?:USD|EUR|GBP|SGD|JPY|CAD|AUD|INR|MYR|PHP|THB)$/i;
      const ICON_FONT_RE = /\b(?:icon|awesome|material|glyph|symbol|icomoon|octicon|codicon|dashicon|bootstrap-icons|lucide|feather|fontello|a-icon)\b/i;
      const CONTROL_TEXT_RECOVER_ROLES = {
        link: 1,
        button: 1,
        menuitem: 1,
        tab: 1,
        menuitemcheckbox: 1,
        menuitemradio: 1
      };
      const emittedDomSet = /* @__PURE__ */ new Set();
      const emittedBoxes = [];
      const emittedEntryByEl = /* @__PURE__ */ new Map();
      const emittedElAnchors = [];
      const emittedLineNorms = /* @__PURE__ */ new Set();
      const emittedTextParts = [];
      for (let ei = 0; ei < entries.length; ei++) {
        const ent = entries[ei];
        if (ent.kind === "el") {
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
              y: ent.y || 0
            });
            const er = fn.getRect(refEl);
            const ownerTag = refEl.tagName;
            const isFormWidget = ownerTag === "INPUT" || ownerTag === "SELECT" || ownerTag === "TEXTAREA";
            const isOpaqueOwner = typeof fn.hasOpaquePaintSurface === "function" ? fn.hasOpaquePaintSurface(refEl) : false;
            const ownerArea = er ? er.width * er.height : 0;
            const isOverlayControl = !isFormWidget && !isOpaqueOwner && ownerArea > 12e3 && Boolean(CONTROL_TEXT_RECOVER_ROLES[ent.role]);
            if (er && er.width >= 4 && er.height >= 4) {
              emittedBoxes.push({ l: er.left - 2, t: er.top - 2, r: er.right + 2, b: er.bottom + 2, ownerEl: refEl, isOverlayControl });
            } else {
              const px = (ent.x || 0) - fOffX;
              const py = (ent.y || 0) - fOffY;
              emittedBoxes.push({ l: px - 18, t: py - 12, r: px + 18, b: py + 12, ownerEl: refEl, isOverlayControl: false });
            }
          }
          const nLow = String(ent.name || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (nLow) {
            emittedLineNorms.add(nLow);
            emittedTextParts.push(nLow);
          }
          const vLow = String(ent.value || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (vLow) {
            emittedLineNorms.add(vLow);
            emittedTextParts.push(vLow);
          }
        } else if (ent.kind === "line") {
          const rawL = String(ent.rawText || ent.headingText || ent.text || "").replace(/^text\s+"|"$/g, "").replace(/^heading\s+\[\d+\]\s+"|"$/g, "").replace(/\s*\[strikethrough\]\s*$/i, "").replace(/\s+/g, " ").trim().toLowerCase();
          if (rawL) {
            emittedLineNorms.add(rawL);
            emittedTextParts.push(rawL);
            if (rawL.includes("|")) {
              const cells = rawL.split("|");
              for (let ci = 0; ci < cells.length; ci++) {
                const ct = cells[ci].trim();
                if (ct) emittedLineNorms.add(ct);
              }
            }
          }
        }
        if (Array.isArray(ent.groupStack)) {
          for (let gi = 0; gi < ent.groupStack.length; gi++) {
            const gl = String(ent.groupStack[gi]?.label || "").replace(/\s+/g, " ").trim().toLowerCase();
            if (gl) {
              emittedLineNorms.add(gl);
              emittedTextParts.push(gl);
            }
          }
        }
      }
      const emittedTextBlob = emittedTextParts.join("\n");
      const visCache = /* @__PURE__ */ new Map();
      const ahCache = /* @__PURE__ */ new Map();
      const range = document.createRange();
      const groups = [];
      const groupByHost = /* @__PURE__ */ new Map();
      const walker = document.createTreeWalker(scanRoot, NodeFilter.SHOW_TEXT);
      let visited = 0;
      let node;
      while ((node = walker.nextNode()) !== null && visited < MAX_NODES) {
        visited++;
        const rawVal = node.nodeValue || "";
        const trimmed = rawVal.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
        if (!trimmed) continue;
        const parentEl = node.parentElement;
        if (!parentEl || parentEl.nodeType !== 1) continue;
        const pTag = parentEl.tagName;
        if (!pTag || SKIP_TEXT_TAGS[pTag]) continue;
        if (parentEl.closest) {
          const closedDet = parentEl.closest("details:not([open])");
          if (closedDet) {
            const sumEl = closedDet.querySelector("summary");
            if (!sumEl || !sumEl.contains(parentEl) || sumEl.parentElement !== closedDet) continue;
          }
        }
        let anc = parentEl;
        let isVis = true;
        let isAh = false;
        const visTrail = [];
        const ahTrail = [];
        while (anc && anc !== document.documentElement) {
          if (visCache.has(anc)) {
            isVis = visCache.get(anc);
            if (ahCache.has(anc) && ahCache.get(anc)) isAh = true;
            break;
          }
          visTrail.push(anc);
          ahTrail.push(anc);
          if (anc.hidden === true || anc.hasAttribute("inert")) {
            isVis = false;
            break;
          }
          if (anc.getAttribute("aria-hidden") === "true") {
            isAh = true;
          }
          const acs = fn.getCs(anc);
          if (!acs || acs.display === "none" || acs.visibility === "hidden" || acs.visibility === "collapse") {
            isVis = false;
            break;
          }
          const opVal = acs.opacity;
          if (opVal !== "" && Number(opVal) <= 0.05) {
            isVis = false;
            break;
          }
          const clipNorm = (acs.clip || "").replace(/\s+/g, "");
          const clipPathNorm = (acs.clipPath || "").replace(/\s+/g, "");
          const ov = (acs.overflow || "").toLowerCase();
          const isClippedSr = clipNorm === "rect(0px,0px,0px,0px)" || clipNorm === "rect(1px,1px,1px,1px)" || clipNorm === "rect(0,0,0,0)" || /inset\((?:50|100)%\)/.test(clipPathNorm);
          if (isClippedSr) {
            isVis = false;
            break;
          }
          const ar = fn.getRect(anc);
          if (ar.right < -10 || ar.bottom < -10 || ar.width <= 2 && ar.height <= 2 && (ov === "hidden" || acs.overflowX === "hidden" || acs.overflowY === "hidden")) {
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
        const pcs = fn.getCs(parentEl);
        if (!pcs) continue;
        const pFontSize = parseFloat(pcs.fontSize || "16");
        if (pcs.fontSize !== "" && pFontSize <= 1) continue;
        const pColor = (pcs.color || "").trim().toLowerCase();
        if (pColor === "transparent" || /rgba\([^)]*,\s*0(?:\.0+)?\s*\)/.test(pColor)) continue;
        let tr;
        try {
          range.selectNodeContents(node);
          tr = range.getBoundingClientRect();
        } catch {
          continue;
        }
        if (!tr || tr.width < 2 || tr.height < 6) continue;
        if (tr.bottom <= 2 || tr.top >= docVh - 2 || tr.right <= 2 || tr.left >= docVw - 2) continue;
        let insideEmitted = false;
        let ownerControlEl = null;
        let chkEl = parentEl;
        for (let up = 0; up < 8 && chkEl && chkEl !== body; up++) {
          if (emittedDomSet.has(chkEl)) {
            const eInfo = emittedEntryByEl.get(chkEl);
            if (eInfo && eInfo.ent.kind === "el" && CONTROL_TEXT_RECOVER_ROLES[eInfo.ent.role] && (eInfo.ent.area || 0) <= 45e3) {
              ownerControlEl = chkEl;
            } else {
              insideEmitted = true;
            }
            break;
          }
          if (chkEl.tagName === "LABEL") {
            const lblCtrl = chkEl.control;
            if (lblCtrl && emittedDomSet.has(lblCtrl)) {
              insideEmitted = true;
              break;
            }
          }
          chkEl = chkEl.parentElement;
        }
        if (insideEmitted) continue;
        const visL = Math.max(0, tr.left);
        const visR = Math.min(docVw, tr.right);
        const visT = Math.max(0, tr.top);
        const visB = Math.min(docVh, tr.bottom);
        if (visR - visL < 2 || visB - visT < 4) continue;
        const sx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
        const sy = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
        let stack = null;
        const pCtx = fn._ctx;
        const ptKey = pCtx ? `${sx},${sy}` : "";
        if (ptKey && pCtx.pointStackCache.has(ptKey)) {
          stack = pCtx.pointStackCache.get(ptKey);
        } else {
          try {
            if (pCtx) pCtx.hitTests++;
            stack = document.elementsFromPoint(sx, sy);
            if (ptKey && stack) pCtx.pointStackCache.set(ptKey, stack);
          } catch {
          }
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
        let boxCovered = false;
        for (let bi = 0; bi < emittedBoxes.length; bi++) {
          const bx = emittedBoxes[bi];
          if (ownerControlEl && (bx.ownerEl === ownerControlEl || bx.ownerEl.contains(ownerControlEl) || ownerControlEl.contains(bx.ownerEl))) {
            continue;
          }
          if (bx.isOverlayControl && !bx.ownerEl.contains(parentEl)) {
            continue;
          }
          if (sx >= bx.l && sx <= bx.r && sy >= bx.t && sy <= bx.b) {
            boxCovered = true;
            break;
          }
        }
        if (boxCovered) continue;
        let hostEl = parentEl;
        let curH = parentEl.parentElement;
        for (let hu = 0; hu < 4 && curH && curH !== body && curH !== ownerControlEl; hu++) {
          if (hostEl.getAttribute("aria-hidden") === "true" && curH.getAttribute("aria-hidden") !== "true") break;
          const hTag = curH.tagName;
          if (!hTag || BLOCK_BREAK_TAGS[hTag]) break;
          const hcs = fn.getCs(curH);
          if (!hcs) break;
          if (hcs.display === "none" || hcs.visibility === "hidden" || hcs.opacity !== "" && Number(hcs.opacity) <= 0.05) break;
          const hr = fn.getRect(curH);
          if (hr.width > 380 || hr.height > 64) break;
          if (curH.querySelector('h1, h2, h3, h4, p, ul, ol, li, table, form, a[href], button:not([aria-hidden="true"]), input:not([type="hidden"])')) {
            break;
          }
          const isInlineWrap = hcs.display === "inline" || hcs.display === "inline-block" || hcs.display === "inline-flex" || hcs.display === "inline-grid" || hcs.display === "contents" || hcs.display === "flex" && hr.height <= 48 && curH.childElementCount <= 5 || (hTag === "SPAN" || hTag === "B" || hTag === "STRONG" || hTag === "EM" || hTag === "SMALL" || hTag === "S" || hTag === "DEL") && hr.height <= 48;
          if (!isInlineWrap) break;
          hostEl = curH;
          curH = curH.parentElement;
        }
        const isStrikeNode = (pcs.textDecorationLine || "").includes("line-through") || Boolean(parentEl.closest && parentEl.closest('s, del, [data-a-strike="true"]'));
        const hasIconF = ICON_FONT_RE.test(pcs.fontFamily || "") || /^[\uE000-\uF8FF]+$/.test(trimmed);
        let grp = groupByHost.get(hostEl);
        if (!grp || grp.ownerControlEl !== ownerControlEl) {
          if (grp && grp.ownerControlEl !== ownerControlEl) {
            grp = void 0;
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
            hasIconFont: hasIconF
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
      const pass2SeenSelects = /* @__PURE__ */ new Set();
      const pass2SeenKeys = /* @__PURE__ */ new Set();
      const pendingInserts = [];
      for (let gi = 0; gi < groups.length && pendingInserts.length < MAX_GAP_EMITS; gi++) {
        const grp = groups[gi];
        if (grp.hasIconFont && grp.texts.length === 1 && !/[a-z0-9$£€¥₹฿₫₱₩]/i.test(grp.texts[0])) continue;
        let joined = grp.texts.join(" ").replace(/\s+/g, " ").trim();
        let compactPrice = joined.replace(/([$£€¥₹฿₫₱₩])\s+(\d)/g, "$1$2").replace(/(\d)\s+([.,])/g, "$1$2").replace(/([.,])\s+(\d)/g, "$1$2").trim();
        let isPrice = PRICE_RE.test(compactPrice);
        if (!isPrice && grp.textNodes.length >= 2) {
          const splitMatch = /^((?:[A-Z]{1,3}\s?)?[$£€¥₹฿₫₱₩]\s?\d[\d,]*)\s+(\d{2})$/i.exec(compactPrice);
          if (splitMatch) {
            const fracIdx = grp.texts.length - 1;
            const wholeIdx = fracIdx - 1;
            if (wholeIdx >= 0 && /^\d{2}$/.test(grp.texts[fracIdx]) && /\d$/.test(grp.texts[wholeIdx])) {
              let sep = "";
              try {
                range.setStartAfter(grp.textNodes[wholeIdx]);
                range.setEndBefore(grp.textNodes[fracIdx]);
                const between = range.toString().replace(/\s+/g, "");
                if (between === "." || between === ",") sep = between;
              } catch {
              }
              if (!sep && grp.textFontSizes[fracIdx] > 0 && grp.textFontSizes[wholeIdx] > 0 && grp.textFontSizes[fracIdx] < grp.textFontSizes[wholeIdx] * 0.85) {
                sep = ".";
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
        else joined = joined.replace(/\s+([.,;:!?])/g, "$1").trim();
        if (!joined || joined.length > 140) continue;
        if (!/[a-z0-9$£€¥₹฿₫₱₩]/i.test(joined)) continue;
        if (joined.length === 1 && !/^\d$/.test(joined)) continue;
        const cx = Math.max(1, Math.min(isMain ? vw - 1 : Math.round(docVw + fOffX - 1), Math.round((grp.left + grp.right) / 2 + fOffX)));
        const cy = Math.max(1, Math.min(isMain ? vh - 1 : Math.round(docVh + fOffY - 1), Math.round((grp.top + grp.bottom) / 2 + fOffY)));
        const norm = joined.toLowerCase();
        let matchedSelect = null;
        let walkAnc = grp.host;
        for (let up = 0; up < 6 && walkAnc && walkAnc !== body; up++) {
          const wTag = walkAnc.tagName;
          if (wTag === "BODY" || wTag === "MAIN" || wTag === "FORM" || wTag === "TABLE" || wTag === "UL" || wTag === "OL" || wTag === "DIALOG") {
            break;
          }
          const wcs = fn.getCs(walkAnc);
          const wr = fn.getRect(walkAnc);
          if (wcs && wcs.display !== "inline" && wcs.display !== "contents") {
            if (wr.height > 140 || wr.width > 420) break;
          }
          if (walkAnc.querySelector("h1, h2, h3, h4, p, ul, ol, table, form")) break;
          const sels = walkAnc.querySelectorAll("select");
          if (sels.length > 1) break;
          if (sels.length === 1) {
            const otherVisInt = walkAnc.querySelector(
              'a[href], button:not([aria-hidden="true"]), input:not([type="hidden"]), textarea, [role="link"]:not([aria-hidden="true"])'
            );
            if (!otherVisInt) {
              matchedSelect = sels[0];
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
          let selName = fn.getAccessibleName(matchedSelect, "combobox", false);
          if (!selName || selName === "Select") {
            selName = fn.sanitize(joined, 60);
          }
          const selOpt = matchedSelect.selectedOptions && matchedSelect.selectedOptions[0];
          const selVal = fn.sanitize(selOpt ? selOpt.textContent || matchedSelect.value : matchedSelect.value || "", 90);
          const extras = [];
          if (matchedSelect.disabled || matchedSelect.getAttribute("aria-disabled") === "true") {
            extras.push("disabled: true");
          }
          const refKey = `r${++refSeq}`;
          refMap.set(refKey, matchedSelect);
          emittedInteractive++;
          let prevAnchorIdx2 = -1;
          let nextAnchorIdx2 = -1;
          let insertIdx2 = entries.length;
          for (let ai = 0; ai < emittedElAnchors.length; ai++) {
            const pos = emittedElAnchors[ai].el.compareDocumentPosition(grp.host);
            if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
              prevAnchorIdx2 = ai;
            } else if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
              nextAnchorIdx2 = ai;
              break;
            }
          }
          let inheritDepth2 = 0;
          let inheritGroupStack2;
          let inheritInModal = isBlockingModal;
          if (nextAnchorIdx2 !== -1) {
            insertIdx2 = emittedElAnchors[nextAnchorIdx2].entryIdx;
          } else if (prevAnchorIdx2 !== -1) {
            insertIdx2 = emittedElAnchors[prevAnchorIdx2].entryIdx + 1;
          }
          if (prevAnchorIdx2 !== -1 && nextAnchorIdx2 !== -1) {
            const pA = emittedElAnchors[prevAnchorIdx2];
            const nA = emittedElAnchors[nextAnchorIdx2];
            const pGs2 = pA.groupStack || [];
            const nGs2 = nA.groupStack || [];
            const commonLen = Math.min(pGs2.length, nGs2.length);
            const shared = [];
            for (let s = 0; s < commonLen; s++) {
              if (pGs2[s].id === nGs2[s].id) shared.push(pGs2[s]);
              else break;
            }
            if (shared.length > 0) inheritGroupStack2 = shared;
            inheritDepth2 = Math.min(pA.depth, nA.depth);
            inheritInModal = Boolean(pA.inModal && nA.inModal);
          } else if (prevAnchorIdx2 !== -1) {
            const pA = emittedElAnchors[prevAnchorIdx2];
            inheritDepth2 = pA.depth;
            inheritInModal = pA.inModal;
          }
          const pr = fn.getRect(grp.host);
          pendingInserts.push({
            insertIdx: insertIdx2,
            order: pendingInserts.length,
            entry: {
              kind: "el",
              depth: inheritDepth2,
              refKey,
              role: "combobox",
              name: selName,
              value: selVal || void 0,
              x: cx,
              y: cy,
              priority: 3,
              area: Math.round(Math.max(1, pr.width) * Math.max(1, pr.height)),
              inModal: inheritInModal,
              extras,
              ...inheritGroupStack2 ? { groupStack: inheritGroupStack2 } : {}
            }
          });
          addedCount++;
          continue;
        }
        if (!includeProse) continue;
        if (entries.length + pendingInserts.length >= maxFrameEntries) continue;
        let allowHiddenText = false;
        if (grp.inAriaHidden) {
          if (isPrice || grp.ownerControlEl !== null && /^\d[\d,.]*(?:[kmb%]|\+)?$/i.test(joined)) {
            allowHiddenText = true;
          } else {
            let sibHost = grp.host;
            for (let su = 0; su < 5 && sibHost && sibHost.parentElement && sibHost !== body; su++) {
              const sibPar = sibHost.parentElement;
              const sibParTag = sibPar.tagName;
              if (BLOCK_BREAK_TAGS[sibParTag]) break;
              const spr = fn.getRect(sibPar);
              if (spr.height > 140) break;
              const pKids = sibPar.children;
              if (pKids.length <= 8) {
                for (let pk = 0; pk < pKids.length; pk++) {
                  const sib = pKids[pk];
                  if (sib === sibHost || sib.nodeType !== 1 || sib.getAttribute("aria-hidden") === "true") continue;
                  const scs = fn.getCs(sib);
                  if (!scs || scs.display === "none" || scs.visibility === "hidden") continue;
                  const sClip = (scs.clip || "").replace(/\s+/g, "");
                  const sClipP = (scs.clipPath || "").replace(/\s+/g, "");
                  const sOv = (scs.overflow || "").toLowerCase();
                  const sFont = parseFloat(scs.fontSize || "16");
                  const sr = fn.getRect(sib);
                  const isSrSib = sClip === "rect(0px,0px,0px,0px)" || sClip === "rect(1px,1px,1px,1px)" || sClip === "rect(0,0,0,0)" || /inset\((?:50|100)%\)/.test(sClipP) || scs.opacity !== "" && Number(scs.opacity) <= 0.05 || sFont <= 1 && scs.fontSize !== "" || sr.right < -10 || sr.bottom < -10 || sr.width <= 2 && sr.height <= 2 && (sOv === "hidden" || scs.overflowX === "hidden" || scs.overflowY === "hidden") || (sr.width <= 1 || sr.height <= 1) && (sOv === "hidden" || scs.overflowX === "hidden" && scs.overflowY === "hidden");
                  if (!isSrSib) continue;
                  const sRaw = String(sib.textContent || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
                  const sNorm = sRaw.replace(/\s+/g, "");
                  const gNorm = norm.replace(/\s+/g, "");
                  if (sNorm.length >= 2 && gNorm.length >= 2 && (sNorm === gNorm || sNorm.includes(gNorm) || gNorm.includes(sNorm))) {
                    allowHiddenText = true;
                    break;
                  }
                  if (sRaw.length >= 2 && sRaw.length <= 240) {
                    const gTokens = norm.split(/\s+/).map((tk) => tk.replace(/^[^a-z0-9%$£€¥₹฿₫₱₩]+|[^a-z0-9%$£€¥₹฿₫₱₩]+$/gi, "")).filter(Boolean);
                    const isSingleNumericCounter = gTokens.length === 1 && /^\d[\d,.]*(?:[kmb%+]|\+)?$/i.test(gTokens[0]);
                    if (gTokens.length >= 2 || isSingleNumericCounter) {
                      let matchedAll = true;
                      for (let giTok = 0; giTok < gTokens.length; giTok++) {
                        const tok = gTokens[giTok];
                        if (isSingleNumericCounter) {
                          const escTok = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                          if (!new RegExp(`(^|[^a-z0-9])${escTok}($|[^a-z0-9])`, "i").test(sRaw)) {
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
        if (grp.ownerControlEl) {
          const ownerInfo = emittedEntryByEl.get(grp.ownerControlEl);
          if (ownerInfo && ownerInfo.ent && ownerInfo.ent.kind === "el") {
            const curName = String(ownerInfo.ent.name || "").trim();
            const curLow = curName.toLowerCase();
            const rawParts = joined.split(/\s+/);
            const missingParts = [];
            for (let rpi = 0; rpi < rawParts.length; rpi++) {
              const rawTok = rawParts[rpi];
              const cleanTok = rawTok.replace(/^[^a-z0-9%$£€¥₹฿₫₱₩+]+|[^a-z0-9%$£€¥₹฿₫₱₩+]+$/gi, "");
              const cleanLow = cleanTok.toLowerCase();
              if (!cleanLow) continue;
              if (cleanLow.length < 2 && !/\d/.test(cleanLow)) continue;
              const escTok = cleanLow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const isPureWord = /^[a-z]{3,}$/i.test(cleanLow);
              const tokenPresent = isPureWord ? new RegExp(`(^|[^a-z])${escTok}($|[^a-z])`, "i").test(curLow) : new RegExp(`(^|[^a-z0-9])${escTok}($|[^a-z0-9])`, "i").test(curLow);
              if (!tokenPresent) {
                missingParts.push(rawTok);
              }
            }
            if (missingParts.length > 0 && curName.length < 130) {
              const safeMissing = fn.sanitize(missingParts.join(" "), 50);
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
        if (emittedLineNorms.has(norm)) continue;
        if (!isPrice && norm.length >= 3 && emittedTextBlob.includes(norm)) continue;
        if (!isPrice && !grp.inAriaHidden) {
          const words = norm.replace(/[^a-z0-9\s]+/gi, " ").split(/\s+/).filter((wd) => wd.length >= 3);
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
        let inheritGroupStack;
        if (nextAnchorIdx !== -1) {
          insertIdx = emittedElAnchors[nextAnchorIdx].entryIdx;
        } else if (prevAnchorIdx !== -1) {
          insertIdx = emittedElAnchors[prevAnchorIdx].entryIdx + 1;
        }
        const prevEntryAny = insertIdx > 0 ? entries[insertIdx - 1] : null;
        const nextEntryAny = insertIdx < entries.length ? entries[insertIdx] : null;
        const pGs = prevEntryAny && prevEntryAny.groupStack || (prevAnchorIdx !== -1 ? emittedElAnchors[prevAnchorIdx].groupStack : void 0) || [];
        const nGs = nextEntryAny && nextEntryAny.groupStack || (nextAnchorIdx !== -1 ? emittedElAnchors[nextAnchorIdx].groupStack : void 0) || [];
        if (pGs.length > 0 && nGs.length > 0) {
          const commonLen = Math.min(pGs.length, nGs.length);
          const shared = [];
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
            const landmarkSel = topG.kind === "header" ? 'header, [role="banner"]' : topG.kind === "navigation" ? 'nav, [role="navigation"]' : topG.kind === "aside" ? 'aside, [role="complementary"]' : topG.kind === "footer" ? 'footer, [role="contentinfo"]' : topG.kind === "dialog" ? 'dialog, [role="dialog"], [role="alertdialog"]' : "";
            if (landmarkSel && grp.host.closest(landmarkSel)) {
              inheritGroupStack = candGs;
              break;
            }
            if (candGs === pGs && prevAnchorIdx !== -1 && (topG.kind === "card" || topG.kind === "article")) {
              const cardBox = grp.host.closest('article, [data-testid*="card" i], [class*="card" i], [role="listitem"]');
              if (cardBox && cardBox.contains(emittedElAnchors[prevAnchorIdx].el) && (nextAnchorIdx === -1 || !cardBox.contains(emittedElAnchors[nextAnchorIdx].el))) {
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
            kind: "line",
            text: `text "${emittedTxt}"`,
            depth: inheritDepth,
            isTextLine: true,
            textLen: emittedTxt.length,
            keepGroupAlive: true,
            rawText: emittedTxt,
            ...inheritGroupStack ? { groupStack: inheritGroupStack } : {}
          }
        });
        addedCount++;
      }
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

  // src/browser/browserPortalDiscovery.ts
  function registerBrowserPortalDiscovery() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.discoverModalsAndPortals = (docVw, docVh, isMain, body) => {
      let activeModalEl = null;
      let activeModalArea = 0;
      let activeModalRect = null;
      let isBlockingModal = false;
      const modalCandidates = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
      for (let m = 0; m < modalCandidates.length; m++) {
        const mel = modalCandidates[m];
        if (mel.closest && mel.closest('[aria-hidden="true"], [inert]')) continue;
        const mcs = window.getComputedStyle(mel);
        if (!mcs || mcs.display === "none" || mcs.visibility === "hidden" || Number(mcs.opacity) <= 0 || mcs.pointerEvents === "none") continue;
        const hasModalContent = (mel.textContent || "").trim().length > 0 || Boolean(mel.querySelector("a, button, input, select, textarea, [role], [contenteditable]"));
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
        const outsidePts = [];
        if (mr.right < docVw - 40) outsidePts.push([Math.round((mr.right + docVw) / 2), Math.round(docVh / 2)]);
        if (mr.left > 40) outsidePts.push([Math.round(mr.left / 2), Math.round(docVh / 2)]);
        if (mr.bottom < docVh - 40) outsidePts.push([Math.round(docVw / 2), Math.round((mr.bottom + docVh) / 2)]);
        if (mr.top > 40) outsidePts.push([Math.round(docVw / 2), Math.round(mr.top / 2)]);
        let outsidePageHits = 0;
        let outsideBackdropHits = 0;
        for (let op = 0; op < outsidePts.length; op++) {
          const hit = document.elementFromPoint(outsidePts[op][0], outsidePts[op][1]);
          if (!hit) continue;
          if (hit === activeModalEl || activeModalEl.contains(hit) || hit.tagName === "DIALOG") {
            outsideBackdropHits++;
            continue;
          }
          const hr = hit.getBoundingClientRect();
          const hcs = window.getComputedStyle(hit);
          const looksLikeFullBackdrop = hit !== body && hit !== document.documentElement && hr.width >= docVw * 0.78 && hr.height >= docVh * 0.78 && (hcs.position === "fixed" || hcs.position === "absolute") && hit.childElementCount <= 1;
          if (looksLikeFullBackdrop) {
            outsideBackdropHits++;
          } else {
            outsidePageHits++;
          }
        }
        if (outsidePageHits > 0 && activeModalArea < vpArea * 0.85) {
          isBlockingModal = false;
        } else if (activeModalArea >= vpArea * 0.55) {
          isBlockingModal = true;
        } else {
          isBlockingModal = centerBlocked || outsideBackdropHits > 0 || activeModalEl.tagName === "DIALOG" || activeModalEl.getAttribute("aria-modal") === "true";
        }
        if (!isBlockingModal) {
          activeModalEl = null;
        }
      }
      if (isMain && !activeModalEl && body) {
        const modalProbeRoots = [];
        const bodyKids = body.children;
        const visualBodyKids = [];
        for (let bi = bodyKids.length - 1; bi >= 0 && visualBodyKids.length < 28; bi--) {
          const bk = bodyKids[bi];
          if (!bk || bk.nodeType !== 1) continue;
          const bTag = bk.tagName;
          if (bTag === "SCRIPT" || bTag === "STYLE" || bTag === "NOSCRIPT" || bTag === "LINK" || bTag === "META" || bTag === "TEMPLATE") {
            continue;
          }
          visualBodyKids.push(bk);
        }
        visualBodyKids.reverse();
        for (let vi = 0; vi < visualBodyKids.length; vi++) {
          const bk = visualBodyKids[vi];
          modalProbeRoots.push(bk);
          if (/^(?:root|app|__next|__nuxt)$/i.test(bk.id || "") || bk.children.length <= 4) {
            for (let si = 0; si < bk.children.length && si < 12; si++) {
              const sk = bk.children[si];
              if (sk && sk.nodeType === 1) modalProbeRoots.push(sk);
            }
          }
        }
        const seenModalProbe = /* @__PURE__ */ new Set();
        for (let mi = modalProbeRoots.length - 1; mi >= 0; mi--) {
          const cand = modalProbeRoots[mi];
          if (seenModalProbe.has(cand)) continue;
          seenModalProbe.add(cand);
          const cTag = cand.tagName;
          if (!cTag || cTag === "SCRIPT" || cTag === "STYLE" || cTag === "NOSCRIPT" || cTag === "HEADER" || cTag === "NAV" || cTag === "MAIN" || cTag === "FOOTER") {
            continue;
          }
          if (cand.closest && cand.closest('[aria-hidden="true"], [inert]')) continue;
          const ccs = window.getComputedStyle(cand);
          if (!ccs || ccs.display === "none" || ccs.visibility === "hidden" || Number(ccs.opacity) <= 0 || ccs.pointerEvents === "none") continue;
          const zNum = parseInt(ccs.zIndex || "0", 10);
          if (ccs.position !== "fixed" && !(ccs.position === "absolute" && Number.isFinite(zNum) && zNum >= 500)) continue;
          const cr = cand.getBoundingClientRect();
          const isFullViewportLayer = cr.width >= docVw * 0.85 && cr.height >= docVh * 0.85 && cr.left <= docVw * 0.1 && cr.top <= docVh * 0.1;
          let dialogBox = null;
          if (isFullViewportLayer) {
            const bgStr = (ccs.backgroundColor || "").replace(/\s+/g, "");
            const bgMatch = bgStr.match(/rgba\(\d+,\d+,\d+,([0-9.]+)\)/);
            const bgAlpha = bgMatch ? parseFloat(bgMatch[1]) : bgStr && bgStr !== "transparent" ? 1 : 0;
            const looksDimmed = bgAlpha >= 0.12 && bgAlpha <= 0.96 || Boolean(ccs.backdropFilter && ccs.backdropFilter !== "none");
            const subList = cand.querySelectorAll(":scope > div, :scope > section, :scope > div > div");
            for (let si = 0; si < subList.length && si < 16; si++) {
              const sub = subList[si];
              const scs = window.getComputedStyle(sub);
              if (!scs || scs.display === "none" || scs.visibility === "hidden" || Number(scs.opacity) <= 0) continue;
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
          } else if (Number.isFinite(zNum) && zNum >= 500 && cr.width >= 240 && cr.width <= docVw * 0.88 && cr.height >= 160 && cr.height <= docVh * 0.92 && cr.top >= 24 && cr.left < docVw * 0.65 && cr.right > docVw * 0.35 && cr.top < docVh * 0.65 && cr.bottom > docVh * 0.35) {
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
      let deepActiveEl = document.activeElement;
      {
        let d = 0;
        while (deepActiveEl && deepActiveEl.shadowRoot && deepActiveEl.shadowRoot.activeElement && d < 8) {
          d++;
          deepActiveEl = deepActiveEl.shadowRoot.activeElement;
        }
      }
      const walkRoots = [];
      const portalRootSet = /* @__PURE__ */ new Set();
      if (activeModalEl) portalRootSet.add(activeModalEl);
      const PORTAL_OVERLAY_SEL = '[role="menu"], [role="listbox"], dialog[open], [role="dialog"], [aria-modal="true"], .notion-overlay-container > div, [data-radix-popper-content-wrapper], [data-radix-menu-content], [data-floating-ui-portal] > div, [data-popper-placement], .atlaskit-portal, .atlaskit-portal-container, [data-ds--portal], .MuiPopover-root > .MuiPaper-root, .MuiMenu-root > .MuiPaper-root, .ant-popover:not(.ant-popover-hidden), .ant-dropdown:not(.ant-dropdown-hidden), .ant-select-dropdown:not(.ant-select-dropdown-hidden), .tippy-box';
      const INTERACTIVE_PORTAL_CHILD_SEL = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="button"], [role="treeitem"], [role="tab"], [role="checkbox"], [role="switch"]';
      const candidatePortalEls = [];
      const seenPortalCandidate = /* @__PURE__ */ new Set();
      const inlineFieldPopupSet = /* @__PURE__ */ new Set();
      let inlinePopupHints = 0;
      fn.isInlineFieldPopup = (pel) => {
        const role = (pel.getAttribute("role") || "").toLowerCase();
        if (role !== "listbox" && role !== "menu") return false;
        const FIELD_OWNER_SEL = 'input:not([type="hidden"]), textarea, select, [role="combobox"], [role="searchbox"], [role="textbox"], [aria-haspopup], [aria-expanded], [aria-controls], [aria-owns]';
        let anc = pel.parentElement;
        for (let up = 0; up < 4 && anc && anc !== body && anc !== document.documentElement; up++, anc = anc.parentElement) {
          const aTag = anc.tagName;
          if (aTag === "MAIN" || aTag === "HEADER" || aTag === "NAV" || aTag === "FOOTER" || aTag === "ASIDE" || aTag === "SECTION") {
            break;
          }
          const ar = anc.getBoundingClientRect();
          const ctrls = anc.querySelectorAll(FIELD_OWNER_SEL);
          const extCtrls = [];
          for (let ci = 0; ci < ctrls.length; ci++) {
            const c = ctrls[ci];
            if (!pel.contains(c)) extCtrls.push(c);
          }
          if (extCtrls.length === 0) continue;
          const pelId = pel.id || "";
          const hasDirectMatch = extCtrls.some(
            (c) => c === deepActiveEl || c.getAttribute("aria-expanded") === "true" || pelId && ((c.getAttribute("aria-controls") || "").split(/\s+/).includes(pelId) || (c.getAttribute("aria-owns") || "").split(/\s+/).includes(pelId))
          );
          if (up === 0 || hasDirectMatch || extCtrls.length <= 2 && ar.width <= docVw * 0.85 && ar.height <= Math.max(520, docVh * 0.72)) {
            return true;
          }
        }
        return false;
      };
      fn.tryQueuePortalCandidate = (pel, requireInteractive) => {
        if (!pel || seenPortalCandidate.has(pel)) return;
        if (activeModalEl && (pel === activeModalEl || activeModalEl.contains(pel))) return;
        if (pel.closest && pel.closest('[aria-hidden="true"], [inert]')) return;
        const pcs = window.getComputedStyle(pel);
        if (!pcs || pcs.display === "none" || pcs.visibility === "hidden" || Number(pcs.opacity) <= 0 || pcs.pointerEvents === "none") return;
        const pr = pel.getBoundingClientRect();
        const isRoleMenu = pel.getAttribute("role") === "menu" || pel.getAttribute("role") === "listbox";
        const minW = isRoleMenu ? 20 : 60;
        const minH = isRoleMenu ? 16 : 28;
        if (pr.width < minW || pr.height < minH || pr.bottom <= 0 || pr.top >= docVh || pr.right <= 0 || pr.left >= docVw) return;
        if (requireInteractive && pr.width >= docVw * 0.94 && pr.height >= docVh * 0.9) return;
        const hasContent = requireInteractive ? Boolean(pel.querySelector(INTERACTIVE_PORTAL_CHILD_SEL)) : (pel.textContent || "").trim().length > 0 || Boolean(pel.querySelector("a, button, input, textarea, [role], [contenteditable]"));
        if (!hasContent) return;
        if (isRoleMenu && fn.isInlineFieldPopup(pel)) {
          seenPortalCandidate.add(pel);
          inlineFieldPopupSet.add(pel);
          inlinePopupHints++;
          return;
        }
        const pelRole = (pel.getAttribute("role") || "").toLowerCase();
        if (pelRole === "dialog" && pel.tagName !== "DIALOG" && pel.getAttribute("aria-modal") !== "true") {
          const ownZ = parseInt(pcs.zIndex || "0", 10);
          let isFloatingDialogLayer = pcs.position === "fixed" || pcs.position === "absolute" && (pel.parentElement === body || Number.isFinite(ownZ) && ownZ >= 10);
          if (!isFloatingDialogLayer) {
            let pAnc = pel.parentElement;
            for (let up = 0; up < 3 && pAnc && pAnc !== body && pAnc !== document.documentElement; up++, pAnc = pAnc.parentElement) {
              const pAncCs = window.getComputedStyle(pAnc);
              if (!pAncCs) continue;
              const pAncZ = parseInt(pAncCs.zIndex || "0", 10);
              if (pAncCs.position === "fixed" || pAncCs.position === "absolute" && Number.isFinite(pAncZ) && pAncZ >= 10) {
                isFloatingDialogLayer = true;
                break;
              }
            }
          }
          if (!isFloatingDialogLayer) return;
        }
        const parsedZ = parseInt(pcs.zIndex || "0", 10);
        seenPortalCandidate.add(pel);
        candidatePortalEls.push({ el: pel, z: Number.isFinite(parsedZ) ? parsedZ : 0 });
      };
      const portalNodes = document.querySelectorAll(PORTAL_OVERLAY_SEL);
      for (let p = portalNodes.length - 1; p >= 0; p--) {
        fn.tryQueuePortalCandidate(portalNodes[p], false);
      }
      if (isMain && body && body.children) {
        const SHELL_IGNORE_ID = /^(?:root|app|__next|__nuxt|main|header|nav|footer|aside|portal-announcer)$/i;
        for (let bi = body.children.length - 1; bi >= 0 && bi >= body.children.length - 28; bi--) {
          const child = body.children[bi];
          const cTag = child.tagName;
          if (!cTag || cTag === "SCRIPT" || cTag === "STYLE" || cTag === "NOSCRIPT" || cTag === "MAIN" || cTag === "HEADER" || cTag === "NAV" || cTag === "FOOTER" || cTag === "ASIDE") {
            continue;
          }
          if (child.id && SHELL_IGNORE_ID.test(child.id)) continue;
          if (seenPortalCandidate.has(child)) continue;
          const ccs = window.getComputedStyle(child);
          const zNum = parseInt(ccs.zIndex || "0", 10);
          const isFloatingLayer = ccs.position === "fixed" || ccs.position === "absolute" && Number.isFinite(zNum) && zNum >= 50 || Number.isFinite(zNum) && zNum >= 200;
          if (!isFloatingLayer) continue;
          const cr = child.getBoundingClientRect();
          if (cr.width >= docVw * 0.94 && cr.height >= docVh * 0.9 && child.children.length <= 3) {
            for (let k = 0; k < child.children.length; k++) {
              const sub = child.children[k];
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
      candidatePortalEls.sort((a, b) => a.z - b.z);
      const extraPortalRoots = [];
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
      const attachedPortalsByOwner = /* @__PURE__ */ new Map();
      fn.isValidDetachedOwner = (pel, cand) => {
        if (!cand || cand === body || cand === document.documentElement) return false;
        if (!body || !body.contains(cand) || pel.contains(cand)) return false;
        if (activeModalEl && activeModalEl.contains(cand)) return false;
        if (cand.closest && cand.closest('[aria-hidden="true"], [inert]')) return false;
        const cr = cand.getBoundingClientRect();
        return cr.width >= 8 && cr.height >= 8 && cr.bottom > 0 && cr.top < docVh && cr.right > 0 && cr.left < docVw;
      };
      fn.findDetachedPortalOwner = (pel) => {
        if (!body || isBlockingModal) return null;
        const pelRole = (pel.getAttribute("role") || "").toLowerCase();
        if (pel.tagName === "DIALOG" || pelRole === "dialog" || pelRole === "alertdialog" || pel.getAttribute("aria-modal") === "true") {
          return null;
        }
        const pr = pel.getBoundingClientRect();
        if (pr.width >= docVw * 0.85 && pr.height >= docVh * 0.85) return null;
        const ids = [];
        if (pel.id) ids.push(pel.id);
        const innerPopup = pel.querySelector('[role="listbox"][id], [role="menu"][id]');
        if (innerPopup?.id && !ids.includes(innerPopup.id)) ids.push(innerPopup.id);
        for (const pid of ids) {
          try {
            const escId = CSS.escape(pid);
            const linked = document.querySelectorAll(`[aria-controls~="${escId}"], [aria-owns~="${escId}"]`);
            for (let li = 0; li < linked.length; li++) {
              const cand = linked[li];
              if (fn.isValidDetachedOwner(pel, cand)) return cand;
            }
          } catch {
          }
        }
        const isPopupControlHost = pelRole === "listbox" || pelRole === "menu" || Boolean(pel.querySelector('[role="listbox"], [role="menu"]'));
        const hasInteractivePortalKids = Boolean(pel.querySelector(INTERACTIVE_PORTAL_CHILD_SEL));
        if (deepActiveEl && fn.isValidDetachedOwner(pel, deepActiveEl)) {
          const activeHtml = deepActiveEl;
          const dTag = activeHtml.tagName;
          const dRole = (activeHtml.getAttribute("role") || "").toLowerCase();
          const activeExpanded = activeHtml.getAttribute("aria-expanded") === "true";
          if (activeExpanded || isPopupControlHost && (dTag === "INPUT" || dTag === "TEXTAREA" || dTag === "SELECT" || dRole === "combobox" || dRole === "textbox" || dRole === "searchbox" || activeHtml.isContentEditable)) {
            return activeHtml;
          }
        }
        if (!isPopupControlHost && !hasInteractivePortalKids) return null;
        const expanded = document.querySelectorAll('[aria-expanded="true"], [role="combobox"][aria-expanded="true"]');
        const validExpanded = [];
        for (let ei = 0; ei < expanded.length; ei++) {
          const cand = expanded[ei];
          if (fn.isValidDetachedOwner(pel, cand)) validExpanded.push(cand);
        }
        const pelLabelNorm = (pel.getAttribute("aria-label") || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (isPopupControlHost && validExpanded.length === 1) {
          return validExpanded[0];
        }
        if (validExpanded.length >= 1) {
          let bestCand = null;
          let bestScore = -1;
          for (let vi = 0; vi < validExpanded.length; vi++) {
            const cand = validExpanded[vi];
            const cr = cand.getBoundingClientRect();
            const vertAligned = pr.top >= cr.top - 48 && pr.top <= cr.bottom + 140;
            const horizOverlap = Math.min(pr.right, cr.right + 280) - Math.max(pr.left, cr.left - 280) >= -20;
            const trigLbl = (cand.getAttribute("aria-label") || cand.textContent || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
            const labelMatches = pelLabelNorm.length >= 3 && trigLbl.length >= 3 && (pelLabelNorm === trigLbl || pelLabelNorm.includes(trigLbl) || trigLbl.includes(pelLabelNorm));
            if (!labelMatches && (!vertAligned || !horizOverlap)) continue;
            if (!isPopupControlHost && pelRole === "button" && !labelMatches) continue;
            const dx = Math.max(0, cr.left - pr.right, pr.left - cr.right);
            const dy = Math.max(0, cr.top - cr.bottom, cr.top - pr.bottom);
            const score = (labelMatches ? 1e3 : 0) + Math.max(0, 500 - (dx + dy));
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
          suppressed: "",
          inTextBlock: false,
          inNavChrome: false,
          skipUi: false,
          inChrome: false,
          inHoverReveal: false,
          hasInteractiveAncestor: false
        });
      }
      const floatingPortalSet = /* @__PURE__ */ new Set();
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
          suppressed: "",
          inTextBlock: false,
          inNavChrome: false,
          skipUi: false,
          inChrome: false,
          inHoverReveal: false,
          hasInteractiveAncestor: false
        });
      }
      if (body && (!activeModalEl || !isBlockingModal)) {
        const expTriggers = document.querySelectorAll('[aria-expanded="true"][aria-controls], [aria-expanded="true"][aria-owns]');
        for (let ei = 0; ei < expTriggers.length; ei++) {
          const ownerEl = expTriggers[ei];
          if (!body.contains(ownerEl)) continue;
          if (activeModalEl && activeModalEl.contains(ownerEl)) continue;
          if (ownerEl.closest && ownerEl.closest('[aria-hidden="true"], [inert]')) continue;
          const or = ownerEl.getBoundingClientRect();
          if (or.width < 8 || or.height < 8 || or.bottom <= 0 || or.top >= docVh || or.right <= 0 || or.left >= docVw) continue;
          const idRaw = `${ownerEl.getAttribute("aria-controls") || ""} ${ownerEl.getAttribute("aria-owns") || ""}`.trim();
          if (!idRaw) continue;
          const targetIds = idRaw.split(/\s+/);
          for (let ti = 0; ti < targetIds.length; ti++) {
            const tid = targetIds[ti];
            if (!tid) continue;
            const targetEl = document.getElementById(tid);
            if (!targetEl || targetEl === ownerEl || targetEl.tagName === "IFRAME") continue;
            if (!body.contains(targetEl) || ownerEl.contains(targetEl) || targetEl.contains(ownerEl)) continue;
            if (portalRootSet.has(targetEl)) continue;
            if (targetEl.closest && targetEl.closest('[aria-hidden="true"], [inert]')) continue;
            const tcs = window.getComputedStyle(targetEl);
            if (!tcs || tcs.display === "none" || tcs.visibility === "hidden" || Number(tcs.opacity) <= 0) continue;
            const tr = targetEl.getBoundingClientRect();
            if (tr.width < 16 || tr.height < 12 || tr.bottom <= 0 || tr.top >= docVh || tr.right <= 0 || tr.left >= docVw) continue;
            if (tr.width >= docVw * 0.92 && tr.height >= docVh * 0.92) continue;
            const hasPanelContent = (targetEl.textContent || "").trim().length > 0 || Boolean(targetEl.querySelector("a[href], button, input, select, textarea, [role]"));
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
          suppressed: "",
          inTextBlock: false,
          inNavChrome: false,
          skipUi: false,
          inChrome: false,
          inHoverReveal: false,
          hasInteractiveAncestor: false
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
        portalOverlayHints
      };
    };
  }

  // src/browser/browserRoleResolver.ts
  function registerBrowserRoleResolver() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.resolveInteractiveElementRole = (ctx) => {
      const {
        el,
        tag,
        tagLower,
        roleAttr,
        isInputTag,
        inputType,
        isSubmitBtn,
        isNativeLink,
        isNativeControl,
        isCanvas,
        isSvgRoot,
        cs,
        selfVisHidden,
        isHoverHiddenNode,
        inModal,
        hasInteractiveAncestor,
        inAriaHiddenStepper = false,
        popupListRole,
        docVw,
        docVh,
        activeModalEl,
        openOverlayRootSet,
        INTERACTIVE_DESC_SEL,
        NATIVE_INTERACTIVE_ROLES,
        rectCache: initRectCache
      } = ctx;
      let rectCache = initRectCache;
      const rawCeAttr = el.getAttribute("contenteditable");
      const hasExplicitCe = rawCeAttr !== null && rawCeAttr.toLowerCase() !== "false";
      const isContentEditable = hasExplicitCe || el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable);
      const hasAriaRole = Boolean(NATIVE_INTERACTIVE_ROLES[roleAttr]);
      const isGridCellControl = roleAttr === "gridcell" || roleAttr === "cell" || roleAttr === "columnheader" || roleAttr === "rowheader";
      const tabIdxAttr = el.getAttribute("tabindex");
      const hasPositiveOrZeroTab = tabIdxAttr !== null && tabIdxAttr !== "" && Number(tabIdxAttr) >= 0;
      const cls = typeof el.className === "string" ? el.className : "";
      const hasClickAttr = el.hasAttribute("onclick");
      const hasAriaTrigger = el.hasAttribute("aria-haspopup") || el.hasAttribute("aria-expanded") || el.hasAttribute("aria-controls") && el.childElementCount <= 8;
      const isInteractiveRowRole = roleAttr === "row" && (hasPositiveOrZeroTab || hasClickAttr || cs.cursor === "pointer" || el.hasAttribute("aria-selected"));
      const isCustomBtnTag = tagLower.includes("button") || tagLower.endsWith("-btn");
      const hasBtnClass = /(?:^|\s|[-_])(?:button|btn|cta|apply|submit)(?:\s|$|[-_])/i.test(cls);
      const isPointerSkipTag = tag === "BODY" || tag === "HTML" || tag === "MAIN" || tag === "FORM" || tag === "LABEL" || tag === "UL" || tag === "OL" || tag === "TABLE" || tag === "TBODY";
      const isOverlayContainerRoot = openOverlayRootSet.has(el) || el === activeModalEl || roleAttr === "dialog" || roleAttr === "alertdialog" || roleAttr === "menu" || roleAttr === "listbox";
      let hiddenToggleCardInput = null;
      let hiddenSelectLabelControl = null;
      if (tag === "LABEL") {
        const lblCtrl = el.control;
        if (lblCtrl && lblCtrl.tagName === "INPUT") {
          const lType = String(lblCtrl.type || "").toLowerCase();
          if (lType === "checkbox" || lType === "radio") {
            const tr = lblCtrl.getBoundingClientRect();
            const tcs = window.getComputedStyle(lblCtrl);
            if (!tcs || tcs.display === "none" || tcs.visibility === "hidden" || Number(tcs.opacity) <= 0.05 || tr.width <= 4 || tr.height <= 4) {
              hiddenToggleCardInput = lblCtrl;
            }
          }
        } else if (lblCtrl && lblCtrl.tagName === "SELECT") {
          const sr = lblCtrl.getBoundingClientRect();
          const scs = window.getComputedStyle(lblCtrl);
          if (scs && scs.pointerEvents !== "none" && (scs.display === "none" || scs.visibility === "hidden" || Number(scs.opacity) <= 0.05) && sr.width >= 24 && sr.height >= 16) {
            hiddenSelectLabelControl = lblCtrl;
          }
        }
      }
      if (!hiddenToggleCardInput && !isInputTag && !isNativeControl && !isContentEditable && !isSvgRoot && !isPointerSkipTag && cs.cursor === "pointer" && !hasInteractiveAncestor && el.childElementCount >= 1) {
        const otherControls = el.querySelectorAll(
          'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable="true"], [contenteditable="plaintext-only"], a[href], button, [role="button"], [role="link"]'
        );
        const toggleInputs = el.querySelectorAll('input[type="checkbox"], input[type="radio"]');
        if (otherControls.length === 0 && toggleInputs.length === 1) {
          const tog = toggleInputs[0];
          const tr = tog.getBoundingClientRect();
          const tcs = window.getComputedStyle(tog);
          const rrTogCard = rectCache || (rectCache = el.getBoundingClientRect());
          if (rrTogCard.height >= 24 && rrTogCard.height <= 120 && rrTogCard.width <= 540 && (!tcs || Number(tcs.opacity) <= 0.05 || tr.width <= 4 || tr.height <= 4)) {
            hiddenToggleCardInput = tog;
          }
        }
      }
      const hasFormDesc = !isInputTag && tag !== "TEXTAREA" && tag !== "SELECT" && !isContentEditable && !hiddenToggleCardInput && !hiddenSelectLabelControl && el.childElementCount > 0 && Boolean(
        el.querySelector(
          'input:not([type="hidden"]), textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable="true"], [contenteditable="plaintext-only"]'
        )
      );
      const isCompositeControlHost = !isInputTag && tag !== "TEXTAREA" && tag !== "SELECT" && !isContentEditable && (isOverlayContainerRoot && (el.childElementCount > 0 || tag === "DIALOG" || roleAttr === "dialog" || roleAttr === "alertdialog") || !isNativeControl && hasFormDesc);
      let isPointerMultiItemContainer = false;
      if ((cs.cursor === "pointer" || hasAriaTrigger || hasBtnClass || hasPositiveOrZeroTab || roleAttr === "button") && !isPointerSkipTag && !isNativeControl && !isSvgRoot && !isCompositeControlHost && el.childElementCount >= 2) {
        const explicitDescCount = el.querySelectorAll ? el.querySelectorAll(INTERACTIVE_DESC_SEL).length : 0;
        if (explicitDescCount >= 2) {
          isPointerMultiItemContainer = true;
        } else if (tag === "DIV" || tag === "SECTION" || tag === "ARTICLE" || tag === "ASIDE" || tag === "NAV" || tag === "HEADER" || tag === "FOOTER") {
          const oySelf = (cs.overflowY || "").toLowerCase();
          if ((oySelf === "auto" || oySelf === "scroll" || oySelf === "overlay") && el.scrollHeight > el.clientHeight + 8) {
            isPointerMultiItemContainer = true;
          } else {
            const rrCheck = rectCache || (rectCache = el.getBoundingClientRect());
            const rawContainerTextLen = (el.textContent || "").trim().length;
            if (rrCheck.height >= 85 && rawContainerTextLen > 90) {
              let pointerItemCount = 0;
              let nestedBlockChildren = 0;
              const kidsCheck = el.children;
              const maxKidsCheck = Math.min(kidsCheck.length, 12);
              for (let kc = 0; kc < maxKidsCheck; kc++) {
                const kEl = kidsCheck[kc];
                const kTag = kEl.tagName;
                if (!kTag || kTag === "SVG" || kTag === "IMG" || kTag === "PICTURE" || kTag === "HR" || kTag === "BR") continue;
                const kTxt = (kEl.textContent || "").trim();
                if (!kTxt) continue;
                const kr = kEl.getBoundingClientRect();
                if (kr.width < 20 || kr.height < 16) continue;
                const kCs = window.getComputedStyle(kEl);
                if (!kCs || kCs.display === "none" || kCs.visibility === "hidden") continue;
                if (kTag === "LI" || kTag === "A" || kTag === "BUTTON" || kCs.cursor === "pointer") {
                  pointerItemCount++;
                  if (kEl.childElementCount > 0) nestedBlockChildren++;
                }
              }
              if (pointerItemCount >= 3 || pointerItemCount >= 2 && nestedBlockChildren >= 1) {
                isPointerMultiItemContainer = true;
              }
            }
            if (!isPointerMultiItemContainer && el.childElementCount >= 2) {
              const kidsOpt = el.children;
              const maxKidsOpt = Math.min(kidsOpt.length, 20);
              let optCount = 0;
              let firstTag = "";
              let firstFontSize = NaN;
              let firstFontWeight = "";
              let minH = Infinity;
              let maxH = -Infinity;
              let prevBottom = -Infinity;
              let uniformOk = true;
              const wrapperHasPointer = cs.cursor === "pointer";
              for (let ko = 0; ko < maxKidsOpt; ko++) {
                const kEl = kidsOpt[ko];
                const kTag = kEl.tagName;
                if (!kTag || kTag === "SCRIPT" || kTag === "STYLE" || kTag === "NOSCRIPT" || kTag === "HR" || kTag === "BR") continue;
                const kCs = window.getComputedStyle(kEl);
                if (!kCs || kCs.display === "none" || kCs.visibility === "hidden" || Number(kCs.opacity) <= 0.05) continue;
                const kr = kEl.getBoundingClientRect();
                if (kr.width < 24 || kr.height < 16) continue;
                const kTxt = (kEl.textContent || "").replace(/\s+/g, " ").trim();
                if (!kTxt || kTxt.length > 64) {
                  uniformOk = false;
                  break;
                }
                if (kTag === "IMG" || kTag === "PICTURE" || kTag === "SVG" || /^H[1-6]$/.test(kTag)) {
                  uniformOk = false;
                  break;
                }
                if (kEl.querySelector && kEl.querySelector("h1, h2, h3, h4, h5, h6, img, picture")) {
                  uniformOk = false;
                  break;
                }
                if (kr.height > 68) {
                  uniformOk = false;
                  break;
                }
                if (kCs.cursor !== "pointer" && kTag !== "LI" && kTag !== "A" && kTag !== "BUTTON") {
                  uniformOk = false;
                  break;
                }
                if (optCount > 0 && kr.top < prevBottom - 4) {
                  uniformOk = false;
                  break;
                }
                const kFs = parseFloat(kCs.fontSize || "14");
                const kFw = String(kCs.fontWeight || "400");
                if (optCount === 0) {
                  firstTag = kTag;
                  firstFontSize = kFs;
                  firstFontWeight = kFw;
                } else if (kTag !== firstTag || Math.abs(kFs - firstFontSize) > 1 || kFw !== firstFontWeight) {
                  uniformOk = false;
                  break;
                }
                minH = Math.min(minH, kr.height);
                maxH = Math.max(maxH, kr.height);
                prevBottom = Math.max(prevBottom, kr.bottom);
                optCount++;
              }
              const minRequired = !wrapperHasPointer ? 2 : 3;
              if (uniformOk && optCount >= minRequired && maxH - minH <= 8) {
                isPointerMultiItemContainer = true;
              }
            }
          }
        }
      }
      const allowModalPointerChild = inModal && !isPointerMultiItemContainer && cs.display !== "inline" && tag !== "SPAN";
      let isLabelWrapperEl = false;
      if (!isNativeControl && !hasAriaRole && !hasClickAttr && !hasAriaTrigger && !hasPositiveOrZeroTab && !isCustomBtnTag && !hasBtnClass && !hiddenToggleCardInput && !el.getAttribute("aria-label") && (tag === "DIV" || tag === "SPAN" || tag === "P") && el.childElementCount === 1) {
        let singleChild = el.firstElementChild;
        let unwrapDepth = 0;
        while (singleChild && unwrapDepth < 3) {
          const scTag = singleChild.tagName;
          const isTriggerLabel = scTag === "LABEL" && Boolean(
            singleChild.control || singleChild.hasAttribute("aria-haspopup") || singleChild.hasAttribute("aria-expanded") || singleChild.hasAttribute("aria-controls") || singleChild.getAttribute("aria-label")
          );
          const isAriaTriggerChild = singleChild.hasAttribute("aria-haspopup") || singleChild.hasAttribute("aria-expanded") || singleChild.hasAttribute("aria-controls");
          if (isTriggerLabel || isAriaTriggerChild) {
            const scCs = window.getComputedStyle(singleChild);
            if (scCs && scCs.display !== "none" && scCs.visibility !== "hidden" && scCs.pointerEvents !== "none") {
              isLabelWrapperEl = true;
            }
            break;
          }
          if ((scTag === "DIV" || scTag === "SPAN" || scTag === "P") && singleChild.childElementCount === 1) {
            singleChild = singleChild.firstElementChild;
            unwrapDepth++;
          } else {
            break;
          }
        }
      }
      const hasPointer = cs.cursor === "pointer" && (!hasInteractiveAncestor || allowModalPointerChild) && !isPointerSkipTag && !isLabelWrapperEl && !isPointerMultiItemContainer && !(inAriaHiddenStepper && !isNativeControl && !hasAriaRole && !hasClickAttr && !hasAriaTrigger && !hasPositiveOrZeroTab);
      const isLabelEl = tag === "LABEL" && Boolean(el.control) && !hiddenToggleCardInput && !hiddenSelectLabelControl;
      let effectiveRole = "";
      let priority = 1;
      const allowInteractiveNode = isHoverHiddenNode ? !isLabelEl : !selfVisHidden && !isLabelEl && cs.pointerEvents !== "none";
      if (isCompositeControlHost || isPointerMultiItemContainer) {
      } else if (allowInteractiveNode && isHoverHiddenNode) {
        if (roleAttr === "button" || roleAttr === "menuitem" || roleAttr === "menuitemcheckbox" || roleAttr === "menuitemradio" || roleAttr === "switch" || roleAttr === "tab" || tag === "BUTTON" || isSubmitBtn || isCustomBtnTag || hasClickAttr || hasAriaTrigger) {
          effectiveRole = roleAttr === "menuitem" || roleAttr === "menuitemcheckbox" || roleAttr === "menuitemradio" || roleAttr === "switch" || roleAttr === "tab" ? roleAttr : "button";
          priority = 2;
        } else if (isNativeLink) {
          effectiveRole = "link";
          priority = 2;
        } else if (isInputTag && (inputType === "checkbox" || inputType === "radio")) {
          effectiveRole = inputType === "radio" ? "radio" : "checkbox";
          priority = 2;
        }
      } else if (allowInteractiveNode) {
        if (isCanvas) {
          const cr = rectCache || (rectCache = el.getBoundingClientRect());
          if (cr.width >= 40 && cr.height >= 40) {
            effectiveRole = "canvas";
            priority = 0;
          }
        } else if (NATIVE_INTERACTIVE_ROLES[roleAttr] && !(roleAttr === "listbox" && el.childElementCount > 0)) {
          effectiveRole = NATIVE_INTERACTIVE_ROLES[roleAttr];
          if (isInputTag && !isSubmitBtn && (effectiveRole === "combobox" || effectiveRole === "searchbox")) {
            const roleHint = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("placeholder") || ""} ${el.getAttribute("name") || ""} ${el.id || ""}`.toLowerCase();
            const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(roleHint);
            const isGeneralSearch = effectiveRole === "searchbox" || inputType === "search" || /\b(?:search|query|keyword|find|lookup|q)\b/i.test(roleHint) || /twotabsearch|searchbox/i.test(roleHint);
            if (isGeneralSearch && !isStructuredPicker && !el.readOnly) {
              effectiveRole = "searchbox";
            }
          }
          priority = effectiveRole === "link" ? 2 : 3;
        } else if (isInputTag) {
          if (isSubmitBtn) effectiveRole = "button";
          else if (inputType === "checkbox") effectiveRole = "checkbox";
          else if (inputType === "radio") effectiveRole = "radio";
          else if (inputType === "range") effectiveRole = "slider";
          else if (inputType === "number") effectiveRole = "spinbutton";
          else {
            const inpHint = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("placeholder") || ""} ${el.getAttribute("name") || ""} ${el.id || ""}`.toLowerCase();
            const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(inpHint);
            const isGeneralSearch = inputType === "search" || /\b(?:search|query|keyword|find|lookup|q)\b/i.test(inpHint) || /twotabsearch|searchbox/i.test(inpHint);
            if (isGeneralSearch && !isStructuredPicker) {
              effectiveRole = "searchbox";
            } else if (el.getAttribute("list") || el.getAttribute("aria-autocomplete") || el.getAttribute("aria-haspopup") === "listbox") {
              effectiveRole = "combobox";
            } else {
              effectiveRole = "textbox";
            }
          }
          priority = 3;
        } else if (tag === "SELECT") {
          effectiveRole = "combobox";
          priority = 3;
        } else if (tag === "TEXTAREA") {
          effectiveRole = "textbox";
          priority = 3;
        } else if (tag === "BUTTON" || tag === "SUMMARY") {
          effectiveRole = "button";
          priority = 3;
        } else if (isNativeLink) {
          effectiveRole = "link";
          priority = 2;
        } else if (isContentEditable) {
          effectiveRole = "textbox";
          priority = 3;
        } else if (isGridCellControl) {
          effectiveRole = roleAttr === "cell" ? "gridcell" : roleAttr;
          priority = 2;
        } else if (isInteractiveRowRole) {
          effectiveRole = "button";
          priority = 2;
        } else if (hasAriaTrigger) {
          effectiveRole = el.getAttribute("aria-haspopup") === "listbox" || el.getAttribute("aria-autocomplete") ? "combobox" : "button";
          priority = 2;
        } else if (hiddenSelectLabelControl) {
          effectiveRole = "combobox";
          priority = 3;
        } else if (hiddenToggleCardInput) {
          effectiveRole = hiddenToggleCardInput.type === "radio" ? "radio" : "checkbox";
          priority = 2;
        } else if (hasClickAttr || isCustomBtnTag || hasBtnClass) {
          effectiveRole = "button";
          priority = 2;
        } else if ((hasPointer || hasPositiveOrZeroTab) && !isSvgRoot) {
          const rr = rectCache || (rectCache = el.getBoundingClientRect());
          const isHugeWrapper = rr.width > docVw * 0.85 && rr.height > docVh * 0.7;
          if (!isHugeWrapper) {
            effectiveRole = popupListRole === "listbox" ? "option" : popupListRole === "menu" ? "menuitem" : "button";
            priority = popupListRole || hasPositiveOrZeroTab ? 2 : 1;
          }
        } else if (isSvgRoot && (hasClickAttr || hasAriaRole || cs.cursor === "pointer")) {
          effectiveRole = hasAriaRole ? NATIVE_INTERACTIVE_ROLES[roleAttr] : "button";
          priority = 1;
        } else if ((popupListRole === "listbox" || popupListRole === "menu") && !hasInteractiveAncestor && !isPointerSkipTag && tag !== "MENU" && tag !== "HEADER" && tag !== "FOOTER" && tag !== "NAV" && tag !== "ASIDE" && tag !== "SECTION" && tag !== "MAIN" && !/^H[1-6]$/.test(tag) && roleAttr !== "group" && roleAttr !== "presentation" && roleAttr !== "none" && roleAttr !== "separator") {
          const isRowCandidateTag = tag === "LI" || tag === "DIV" || tag === "P" || tag === "SPAN";
          if (isRowCandidateTag && !el.querySelector(`${INTERACTIVE_DESC_SEL}, ul, ol, [role="listbox"], [role="menu"], [role="option"], [role="menuitem"], [role="group"]`)) {
            const rr = rectCache || (rectCache = el.getBoundingClientRect());
            const rawOptTxt = (el.textContent || "").trim();
            if (rawOptTxt.length >= 1 && rawOptTxt.length <= 200 && rr.width >= 24 && rr.height >= 16 && rr.height <= 140) {
              let isMultiRowContainer = false;
              if (tag !== "LI" && el.childElementCount >= 2) {
                const oySelf = (cs.overflowY || "").toLowerCase();
                if ((oySelf === "auto" || oySelf === "scroll" || oySelf === "overlay") && el.scrollHeight > el.clientHeight + 8) {
                  isMultiRowContainer = true;
                } else {
                  let nestedRowKids = 0;
                  let verticalFlatKids = 0;
                  let prevBottom = -Infinity;
                  const kids = el.children;
                  for (let kc = 0; kc < kids.length && kc < 12; kc++) {
                    const kEl = kids[kc];
                    if (!(kEl.textContent || "").trim()) continue;
                    const kr = kEl.getBoundingClientRect();
                    if (kr.height >= 18 && kr.width >= 24) {
                      if (kEl.childElementCount >= 1) nestedRowKids++;
                      if (kr.top >= prevBottom - 2) verticalFlatKids++;
                      prevBottom = Math.max(prevBottom, kr.bottom);
                    }
                  }
                  if (nestedRowKids >= 2 || verticalFlatKids >= 2 && rr.height > 76) {
                    isMultiRowContainer = true;
                  }
                }
              }
              if (!isMultiRowContainer) {
                effectiveRole = popupListRole === "listbox" ? "option" : "menuitem";
                priority = 2;
              }
            }
          }
        }
      }
      return {
        effectiveRole,
        priority,
        isContentEditable,
        isGridCellControl,
        hasAriaTrigger,
        isCustomBtnTag,
        hiddenToggleCardInput,
        hiddenSelectLabelControl,
        hasFormDesc,
        isOverlayContainerRoot,
        isPointerMultiItemContainer,
        rectCache
      };
    };
  }

  // src/browser/browserTableHeaders.ts
  function registerBrowserTableHeaders() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.collectTableColumnHeaders = (isMain, docVw, docVh, body) => {
      const tableCols = [];
      if (!isMain) return tableCols;
      const colNodes = document.querySelectorAll('[role="columnheader"], thead th, .notion-table-view-header-cell');
      for (let ci = 0; ci < colNodes.length && ci < 40; ci++) {
        const cel = colNodes[ci];
        const cr = cel.getBoundingClientRect();
        if (cr.width >= 20 && cr.height >= 12 && cr.bottom > 0 && cr.top < docVh) {
          const clbl = fn.sanitize(cel.getAttribute("aria-label") || cel.textContent || "", 36);
          if (clbl && !/^(?:property|column|header|select\s+all)$/i.test(clbl)) {
            const tRoot = cel.closest('[role="grid"], [role="table"], table, .notion-table-view, .notion-collection-view-body');
            tableCols.push({ left: cr.left, right: cr.right, bottom: cr.bottom, label: clbl, tableRoot: tRoot });
          }
        }
      }
      if (tableCols.length === 0) {
        const samplePropCells = document.querySelectorAll('[aria-label="property value"]');
        for (let pi = 0; pi < samplePropCells.length && pi < 12; pi++) {
          const pEl = samplePropCells[pi];
          const pr = pEl.getBoundingClientRect();
          if (pr.width < 20 || pr.height < 10 || pr.top < 30 || pr.bottom > docVh) continue;
          const probeX = Math.max(1, Math.min(docVw - 1, Math.round(pr.left + Math.min(pr.width * 0.5, 40))));
          for (const dy of [18, 34, 52]) {
            const probeY = Math.round(pr.top - dy);
            if (probeY < 2) continue;
            const hit = document.elementFromPoint(probeX, probeY);
            if (!hit) continue;
            let rowCand = hit;
            for (let up = 0; up < 5 && rowCand && rowCand !== body; up++) {
              if (rowCand.childElementCount >= 2) {
                const rr = rowCand.getBoundingClientRect();
                if (rr.width >= 240 && rr.height >= 18 && rr.height <= 64 && rr.bottom <= pr.top + 8) {
                  let tRoot = rowCand.closest('[role="grid"], [role="table"], table, .notion-table-view, .notion-collection-view, .notion-collection-view-body') || (rowCand.parentElement && rowCand.parentElement !== body ? rowCand.parentElement : null);
                  while (tRoot && tRoot !== body && !tRoot.contains(pEl)) {
                    tRoot = tRoot.parentElement;
                  }
                  if (tRoot === body) tRoot = null;
                  for (let kc = 0; kc < rowCand.children.length && kc < 30; kc++) {
                    const hc = rowCand.children[kc];
                    const hr = hc.getBoundingClientRect();
                    if (hr.width >= 24 && hr.height >= 12) {
                      const hlbl = fn.sanitize(hc.getAttribute("aria-label") || hc.textContent || "", 36);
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
      return tableCols;
    };
    fn.resolveTableCellLabel = (el, initialName, r, occCx, isGridCellControl, tableCols, body) => {
      let safeName = initialName;
      const rawAriaLbl = (el.getAttribute("aria-label") || "").trim().toLowerCase();
      const initialNameLow = safeName.toLowerCase();
      const hasNestedPropVal = tableCols.length > 0 && rawAriaLbl !== "property value" && Boolean(el.querySelector?.('[aria-label="property value"]'));
      let suppressEmptyPropNoise = false;
      if (rawAriaLbl === "property value" || initialNameLow === "property value" || hasNestedPropVal || rawAriaLbl === "checkbox" || initialNameLow === "checkbox" || isGridCellControl) {
        let matchedLabel = "";
        if (tableCols.length > 0) {
          for (let ci = 0; ci < tableCols.length; ci++) {
            const col = tableCols[ci];
            if ((!col.tableRoot || col.tableRoot.contains(el)) && r.top >= col.bottom - 8 && occCx >= col.left - 8 && occCx <= col.right + 8) {
              matchedLabel = col.label;
              break;
            }
          }
        }
        if (!matchedLabel && (rawAriaLbl === "property value" || initialNameLow === "property value")) {
          let probeNode = el;
          for (let up = 0; up < 3 && probeNode && probeNode !== body; up++) {
            const prevSib = probeNode.previousElementSibling;
            if (prevSib) {
              const pr = prevSib.getBoundingClientRect();
              if (pr.width >= 16 && pr.right <= r.left + 8 && Math.abs(pr.top - r.top) <= 14) {
                const plbl = fn.sanitize(prevSib.textContent || "", 36);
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
          if (!safeName || initialNameLow === "property value" || initialNameLow === "checkbox") {
            safeName = `${matchedLabel} (empty)`;
          } else if (!initialNameLow.startsWith(matchedLabel.toLowerCase())) {
            safeName = fn.sanitize(`${matchedLabel}: ${safeName}`, 100);
          }
        } else if (initialNameLow === "property value") {
          safeName = "";
          suppressEmptyPropNoise = true;
        }
      }
      return { safeName, suppressEmptyPropNoise };
    };
  }

  // src/browser/browserVisibility.ts
  function registerBrowserVisibility() {
    const w2 = window;
    const fn = w2.__aiVtr || (w2.__aiVtr = {});
    fn.hasOpaquePaintSurface = (el) => {
      const ctx = fn._ctx;
      if (ctx && ctx.opaqueCache.has(el)) return ctx.opaqueCache.get(el);
      const cs = ctx ? fn.getCs(el) : window.getComputedStyle(el);
      let opaque = false;
      if (cs && cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) > 0.05) {
        const ptrNone = cs.pointerEvents === "none";
        const bg = (cs.backgroundColor || "").trim().toLowerCase();
        if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
          const m = bg.match(/rgba\([^)]*,\s*([0-9.]+)\s*\)/);
          const alpha = m ? parseFloat(m[1]) : 1;
          if (ptrNone ? alpha >= 0.75 : alpha > 0.12) opaque = true;
        }
        if (!opaque && !ptrNone && cs.backdropFilter && cs.backdropFilter !== "none") opaque = true;
        if (!opaque && !ptrNone && cs.backgroundImage && cs.backgroundImage !== "none") opaque = true;
      }
      if (ctx) ctx.opaqueCache.set(el, opaque);
      return opaque;
    };
    fn.isElementUnoccluded = (el, r, cT, cB, cL, cR, allowHoverFallthrough = false, inOverlayCtx = false, docVw = 1280, docVh = 800, isMain = true, fOffX = 0, fOffY = 0, vw = 1280, vh = 800, body = document.body) => {
      const visL = Math.max(0, cL, r.left);
      const visR = Math.min(docVw, cR, r.right);
      const visT = Math.max(0, cT, r.top);
      const visB = Math.min(docVh, cB, r.bottom);
      if (visR - visL < 4 || visB - visT < 4) return { ok: false, cx: 0, cy: 0 };
      const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
      const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
      const visW = visR - visL;
      const visH = visB - visT;
      const probePts = visW < 24 && visH < 24 ? [[lcX, lcY]] : [
        [lcX, lcY],
        [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))), lcY],
        [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))), lcY],
        [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.25)))],
        [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.75)))]
      ];
      const rootNode = el.getRootNode ? el.getRootNode() : document;
      const shadowHost = rootNode && rootNode.host ? rootNode.host : null;
      const elArea = Math.max(1, r.width * r.height);
      const UNIFIED_OVERLAY_SEL = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], .notion-overlay-container, [data-radix-popper-content-wrapper], [data-radix-menu-content], [data-floating-ui-portal], [data-popper-placement], .atlaskit-portal, .atlaskit-portal-container, [data-ds--portal], .MuiPopover-root, .MuiMenu-root, .ant-popover, .ant-dropdown, .ant-select-dropdown, .tippy-box';
      const ctx = fn._ctx;
      for (let s = 0; s < probePts.length; s++) {
        const sx = probePts[s][0];
        const sy = probePts[s][1];
        let paintStack = null;
        const useDocStack = !(rootNode && rootNode.host && typeof rootNode.elementsFromPoint === "function");
        const ptKey = useDocStack && ctx ? `${sx},${sy}` : "";
        if (ptKey && ctx.pointStackCache.has(ptKey)) {
          paintStack = ctx.pointStackCache.get(ptKey);
        } else {
          try {
            if (ctx) ctx.hitTests++;
            paintStack = useDocStack ? document.elementsFromPoint(sx, sy) : rootNode.elementsFromPoint(sx, sy);
            if (ptKey && paintStack) ctx.pointStackCache.set(ptKey, paintStack);
          } catch {
          }
        }
        let hit = paintStack && paintStack.length > 0 ? paintStack[0] : null;
        if (!hit) {
          try {
            if (ctx) ctx.hitTests++;
            hit = (rootNode && typeof rootNode.elementFromPoint === "function" ? rootNode.elementFromPoint(sx, sy) : null) || document.elementFromPoint(sx, sy);
          } catch {
          }
        }
        if (!hit) continue;
        let blockedByUpperPaintLayer = false;
        if (paintStack && paintStack.length > 1 && !allowHoverFallthrough) {
          for (let pi = 0; pi < paintStack.length; pi++) {
            const pEl = paintStack[pi];
            if (pEl === el || el.contains(pEl) || pEl.contains(el) || shadowHost && (pEl === shadowHost || pEl.contains(shadowHost))) {
              break;
            }
            if (pEl === body || pEl === document.documentElement) continue;
            const pLbl = pEl.tagName === "LABEL" ? pEl : null;
            if (pLbl && (pLbl.control === el || el.id && pLbl.getAttribute("for") === el.id)) break;
            if (el.parentElement && el.parentElement.contains(pEl)) {
              const pCs = ctx ? fn.getCs(pEl) : window.getComputedStyle(pEl);
              if (pCs.position !== "fixed" && pCs.position !== "sticky") continue;
            }
            if (fn.hasOpaquePaintSurface(pEl)) {
              blockedByUpperPaintLayer = true;
              break;
            }
          }
        }
        if (blockedByUpperPaintLayer) continue;
        let ok = false;
        const hitLabel = hit.tagName === "LABEL" ? hit : hit.closest ? hit.closest("label") : null;
        if (hit === el || el.contains(hit)) {
          ok = true;
        } else if (hitLabel && (hitLabel.control === el || el.id && hitLabel.getAttribute("for") === el.id)) {
          ok = true;
        } else if (hit.contains(el)) {
          if (allowHoverFallthrough) {
            ok = true;
          } else {
            const hr = ctx ? fn.getRect(hit) : hit.getBoundingClientRect();
            ok = hr.width * hr.height <= elArea * 2.8 && hr.width <= r.width * 2 + 28 && hr.height <= r.height * 2 + 28 || inOverlayCtx && hr.height <= 90 && hr.width <= 560;
          }
        } else if (el.parentElement && el.parentElement.contains(hit)) {
          if (allowHoverFallthrough) {
            ok = true;
          } else {
            const pr = ctx ? fn.getRect(el.parentElement) : el.parentElement.getBoundingClientRect();
            ok = pr.width <= r.width * 2 + 28 && pr.height <= r.height * 2 + 28 || inOverlayCtx && pr.height <= 90 && pr.width <= 560;
          }
        } else if (allowHoverFallthrough) {
          const hitOverlay = typeof hit.closest === "function" ? hit.closest(UNIFIED_OVERLAY_SEL) : null;
          if (!hitOverlay || hitOverlay.contains(el)) {
            let anc = el.parentElement;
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
            cy: Math.max(1, Math.min(isMain ? vh - 1 : maxH, Math.round(sy + fOffY)))
          };
        }
      }
      return { ok: false, cx: 0, cy: 0 };
    };
    fn.isTextOrHeadingVisibleOnScreen = (el, r, cT, cB, cL, cR, docVw, docVh, body) => {
      const visL = Math.max(0, cL, r.left);
      const visR = Math.min(docVw, cR, r.right);
      const visT = Math.max(0, cT, r.top);
      const visB = Math.min(docVh, cB, r.bottom);
      if (visR - visL < 4 || visB - visT < 4) return false;
      const ctx = fn._ctx;
      if (ctx && ctx.textVisCache.has(el)) return ctx.textVisCache.get(el);
      const rootNode = el.getRootNode ? el.getRootNode() : document;
      const shadowHost = rootNode && rootNode.host ? rootNode.host : null;
      const cx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
      const cy = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
      const pts = visR - visL < 180 && visB - visT < 60 ? [[cx, cy]] : [
        [cx, cy],
        [Math.max(1, Math.min(docVw - 1, Math.round(visL + Math.min(24, (visR - visL) * 0.25)))), Math.max(1, Math.min(docVh - 1, Math.round(visT + (visB - visT) * 0.5)))],
        [Math.max(1, Math.min(docVw - 1, Math.round(visR - Math.min(24, (visR - visL) * 0.25)))), Math.max(1, Math.min(docVh - 1, Math.round(visT + (visB - visT) * 0.5)))]
      ];
      for (let pi = 0; pi < pts.length; pi++) {
        let stack = null;
        const ptKey = ctx ? `${pts[pi][0]},${pts[pi][1]}` : "";
        if (ptKey && ctx.pointStackCache.has(ptKey)) {
          stack = ctx.pointStackCache.get(ptKey);
        } else {
          try {
            if (ctx) ctx.hitTests++;
            stack = document.elementsFromPoint(pts[pi][0], pts[pi][1]);
            if (ptKey && stack) ctx.pointStackCache.set(ptKey, stack);
          } catch {
          }
        }
        if (!stack || stack.length === 0) {
          if (ctx) ctx.textVisCache.set(el, true);
          return true;
        }
        let blocked = false;
        for (let si = 0; si < stack.length; si++) {
          const sEl = stack[si];
          if (sEl === el || el.contains(sEl) || sEl.contains(el) || shadowHost && (sEl === shadowHost || sEl.contains(shadowHost))) {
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
    fn.probeScrollablePane = (el, r, nInModal, docVw, docVh, isMain, fOffX, fOffY) => {
      const PANE_LOC_OFFSETS = [
        [0.5, 0.5],
        [0.5, 0.3],
        [0.5, 0.72],
        [0.28, 0.5],
        [0.72, 0.5]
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
        const ptKey = ctx ? `${tx},${ty}` : "";
        let hit = null;
        if (ptKey && ctx.pointStackCache.has(ptKey)) {
          const cachedStack = ctx.pointStackCache.get(ptKey);
          hit = cachedStack && cachedStack.length > 0 ? cachedStack[0] : null;
        } else {
          if (ctx) ctx.hitTests++;
          hit = document.elementFromPoint(tx, ty);
        }
        if (hit && (hit === el || el.contains(hit) || elRoot instanceof ShadowRoot && elRoot.host && (hit === elRoot.host || elRoot.host.contains(hit)))) {
          safeX = tx;
          safeY = ty;
          foundUnoccluded = true;
          break;
        }
      }
      if (!foundUnoccluded) {
        const sKey = ctx ? `${safeX},${safeY}` : "";
        let topHit = null;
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
      const panePercent = paneMax > 0 ? Math.min(100, Math.round((paneTop + paneViewH) / el.scrollHeight * 100)) : 100;
      let pLabel = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("data-testid") || "";
      if (!pLabel && el.childElementCount > 0) {
        const heading = el.querySelector('h1, h2, h3, h4, [role="heading"]');
        if (heading && heading.textContent) pLabel = heading.textContent;
      }
      if (!pLabel && el.id) pLabel = el.id;
      if (!pLabel && el.textContent) pLabel = el.textContent.slice(0, 60);
      pLabel = fn.sanitize(pLabel || (nInModal ? "Modal pane" : "Scrollable pane"), 42) || (nInModal ? "Modal pane" : "Scrollable pane");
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
        area: Math.round((visR - visL) * (visB - visT))
      };
    };
  }

  // src/browser/entry.ts
  var VTR_HELPERS_VERSION = 23;
  var w = window;
  registerBrowserDomObserver();
  registerBrowserPortalDiscovery();
  registerBrowserNamingAndIcons();
  registerBrowserContainerGrouping();
  registerBrowserVisibility();
  registerBrowserTableHeaders();
  registerBrowserRoleResolver();
  registerBrowserPaintGapPass();
  w.__aiVtrRun = runBrowserVtrRender;
  w.__aiVtrReady = VTR_HELPERS_VERSION;
})();
