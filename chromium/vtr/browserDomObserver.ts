export function registerBrowserDomObserver(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.sanitize = (raw: any, maxLen: number): string => {
    if (raw === undefined || raw === null) return '';
    const cleaned = String(raw)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/"/g, "'")
      .trim();
    if (cleaned.length <= maxLen) return cleaned;
    const sliced = cleaned.slice(0, maxLen);
    if (maxLen >= 180 && !/\s/.test(cleaned.charAt(maxLen))) {
      const lastSpace = sliced.lastIndexOf(' ');
      if (lastSpace >= Math.floor(maxLen * 0.65)) {
        return sliced.slice(0, lastSpace).trimEnd();
      }
    }
    return sliced.trimEnd();
  };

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
          const elTarget = t.nodeType === 1 ? t : t.parentElement;
          const tTag = elTarget && elTarget.tagName ? String(elTarget.tagName).toUpperCase() : '';
          if (elTarget && (elTarget.ownerSVGElement || NOISE_TAGS[tTag])) continue;
          const isAriaHiddenFlip = rec.type === 'attributes' && rec.attributeName === 'aria-hidden';
          if (!isAriaHiddenFlip && elTarget && elTarget.closest && elTarget.closest('[aria-hidden="true"], [inert]')) {
            continue;
          }
          if (rec.type === 'attributes') {
            const attr = rec.attributeName;
            if (attr === 'class') {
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
}
