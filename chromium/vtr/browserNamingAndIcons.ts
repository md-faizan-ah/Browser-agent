export function registerBrowserNamingAndIcons(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.getCleanText = (el: HTMLElement | null | undefined): string => {
    if (!el) return '';
    if (el.querySelector && el.querySelector('noscript, script, style, template')) {
      const clone = el.cloneNode(true) as HTMLElement;
      const junk = clone.querySelectorAll('noscript, script, style, template');
      for (let ji = 0; ji < junk.length; ji++) {
        junk[ji].remove();
      }
      return clone.textContent || '';
    }
    return el.textContent || '';
  };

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
        const t = fn.getCleanText(target).trim();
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
          const lEl = labels[i];
          const lAria = (lEl.getAttribute('aria-label') || '').trim();
          if (lAria) {
            lParts.push(lAria);
            continue;
          }
          let lt = '';
          if (lEl.contains(el) && lEl.querySelector('select, option')) {
            const lClone = lEl.cloneNode(true) as HTMLElement;
            const nested = lClone.querySelectorAll('select, option, textarea, input, script, style, noscript, template');
            for (let nc = 0; nc < nested.length; nc++) {
              nested[nc].remove();
            }
            lt = (lClone.textContent || '').trim();
          } else {
            lt = fn.getCleanText(lEl).trim();
          }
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
          const ct = fn.getCleanText(ce).trim();
          if (ct) tParts.push(ct);
        }
      }
      txt = tParts.join(' ').trim();
    }
    if (!txt) {
      txt = fn.getCleanText(el);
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
        const dTxt = fn.getCleanText(dEl).trim();
        if (dTxt) {
          return fn.sanitize(dTxt, 100);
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

  fn.collectIconProbe = (
    el: HTMLElement,
    mode: 'name' | 'trailing' | 'badge' | 'input',
    uniqueIconSvgs: Array<{ hash: string; svg: string }>,
    seenIconHashes: Set<string>,
    body: HTMLElement | null
  ): { hash: string; mode: 'name' | 'trailing' | 'badge' | 'input' } | undefined => {
    if (uniqueIconSvgs.length >= 56) return undefined;

    const ctx = fn._ctx;
    const includeAllIconSvgs = Boolean(ctx && ctx.includeAllIconSvgs);
    const sentIconHashes: Set<string> | null = ctx && ctx.sentIconHashes ? ctx.sentIconHashes : null;
    const svgHashCache: WeakMap<Element, { sig: string; hash: string }> =
      w.__aiSvgHashCache || (w.__aiSvgHashCache = new WeakMap());

    let targetSvg: SVGSVGElement | null = null;
    if (mode === 'name') {
      if (el.tagName && el.tagName.toUpperCase() === 'SVG') {
        const sr = ctx ? fn.getRect(el) : el.getBoundingClientRect();
        if (sr.width >= 8 && sr.height >= 8 && sr.width <= 64 && sr.height <= 64) {
          targetSvg = el as unknown as SVGSVGElement;
        }
      } else {
        const svgs = el.querySelectorAll('svg');
        for (let si = 0; si < svgs.length; si++) {
          const cand = svgs[si] as SVGSVGElement;
          const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
          if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
          const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
          if (sr.width >= 8 && sr.height >= 8 && sr.width <= 64 && sr.height <= 64) {
            targetSvg = cand;
            break;
          }
        }
      }
    } else if (mode === 'input') {
      let wrap: HTMLElement | null = el.parentElement;
      for (let up = 0; up < 2 && wrap && wrap !== body; up++) {
        const wr = ctx ? fn.getRect(wrap) : wrap.getBoundingClientRect();
        if (wr.height > 72 || wr.width > 760) break;
        if (wrap.querySelectorAll('input:not([type="hidden"]), textarea, select').length !== 1) break;
        const svgs = wrap.querySelectorAll('svg');
        for (let si = 0; si < svgs.length; si++) {
          const cand = svgs[si] as SVGSVGElement;
          if (cand.closest && cand.closest('button, a, [role="button"], [role="link"]')) continue;
          const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
          if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
          const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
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
        const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
        if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
        const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
        if (sr.width >= 8 && sr.height >= 8 && sr.width <= 36 && sr.height <= 36) {
          targetSvg = cand;
          break;
        }
      }
    } else {
      const svgs = el.querySelectorAll('svg');
      if (svgs.length === 0 || svgs.length > 2) return undefined;
      const btnRect = ctx ? fn.getRect(el) : el.getBoundingClientRect();
      let bestRight = -Infinity;
      for (let si = 0; si < svgs.length; si++) {
        const cand = svgs[si] as SVGSVGElement;
        const scs = ctx ? fn.getCs(cand) : window.getComputedStyle(cand);
        if (!scs || scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0) continue;
        const sr = ctx ? fn.getRect(cand) : cand.getBoundingClientRect();
        if (sr.width < 6 || sr.height < 6 || sr.width > 28 || sr.height > 28) continue;
        if (svgs.length > 1 && sr.left + sr.width * 0.5 < btnRect.left + btnRect.width * 0.45) continue;
        if (sr.right >= bestRight) {
          bestRight = sr.right;
          targetSvg = cand;
        }
      }
    }

    if (!targetSvg) return undefined;

    try {
      const svgCs: CSSStyleDeclaration = ctx ? fn.getCs(targetSvg) : window.getComputedStyle(targetSvg);
      const cssTf = (svgCs.transform || '').trim();
      const firstChildEl = targetSvg.firstElementChild;
      const quickSig =
        `${targetSvg.getAttribute('class') || ''}|${cssTf}|${targetSvg.childElementCount}|` +
        `${targetSvg.getAttribute('viewBox') || ''}|${firstChildEl?.getAttribute('d')?.slice(0, 28) || ''}|` +
        `${firstChildEl?.getAttribute('href') || firstChildEl?.getAttribute('xlink:href') || ''}`;
      if (!includeAllIconSvgs && sentIconHashes) {
        const cachedSvg = svgHashCache.get(targetSvg);
        if (cachedSvg && cachedSvg.sig === quickSig && sentIconHashes.has(cachedSvg.hash)) {
          return { hash: cachedSvg.hash, mode };
        }
      }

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
          const pcs = ctx ? fn.getCs(oShape) : window.getComputedStyle(oShape);
          if (pcs.display === 'none' || pcs.visibility === 'hidden') {
            cShape.setAttribute('display', 'none');
            continue;
          }
          const fillVal = (pcs.fill || '').trim().toLowerCase();
          if (fillVal === 'none' || fillVal === 'transparent' || fillVal === 'rgba(0, 0, 0, 0)') {
            cShape.setAttribute('fill', 'none');
          } else if (fillVal && !fillVal.startsWith('url(')) {
            const fM = fillVal.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
            const fWhite = Boolean(fM && (fM[4] === undefined || Number(fM[4]) > 0.1) && Number(fM[1]) >= 245 && Number(fM[2]) >= 245 && Number(fM[3]) >= 245);
            cShape.setAttribute('fill', fWhite ? 'white' : 'currentColor');
          }
          const strokeVal = (pcs.stroke || '').trim().toLowerCase();
          const swPx = parseFloat(pcs.strokeWidth || '0');
          if (!strokeVal || strokeVal === 'none' || strokeVal === 'transparent' || strokeVal === 'rgba(0, 0, 0, 0)' || !(swPx > 0)) {
            cShape.setAttribute('stroke', 'none');
          } else {
            const sM = strokeVal.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
            const sWhite = Boolean(sM && (sM[4] === undefined || Number(sM[4]) > 0.1) && Number(sM[1]) >= 245 && Number(sM[2]) >= 245 && Number(sM[3]) >= 245);
            cShape.setAttribute('stroke', sWhite ? 'white' : 'currentColor');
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

      let vb = (clone.getAttribute('viewBox') || '').trim();
      if (!vb) {
        const baseVal = targetSvg.viewBox?.baseVal;
        if (baseVal && baseVal.width > 0 && baseVal.height > 0) {
          vb = `${baseVal.x} ${baseVal.y} ${baseVal.width} ${baseVal.height}`;
        } else {
          const sr = ctx ? fn.getRect(targetSvg) : targetSvg.getBoundingClientRect();
          const vwAttr = parseFloat(clone.getAttribute('width') || '0');
          const vhAttr = parseFloat(clone.getAttribute('height') || '0');
          const vbW = vwAttr > 0 ? vwAttr : Math.max(16, Math.round(sr.width || 24));
          const vbH = vhAttr > 0 ? vhAttr : Math.max(16, Math.round(sr.height || 24));
          vb = `0 0 ${vbW} ${vbH}`;
        }
        clone.setAttribute('viewBox', vb);
      }

      // Bake CSS 2D transform (e.g. rotate(180deg) / rotate(90deg) chevrons) into SVG coordinates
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
      return undefined;
    }
  };
}
