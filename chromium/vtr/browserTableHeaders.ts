export function registerBrowserTableHeaders(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.collectTableColumnHeaders = (isMain: boolean, docVw: number, docVh: number, body: HTMLElement | null) => {
    const tableCols: Array<{ left: number; right: number; bottom: number; label: string; tableRoot: HTMLElement | null }> = [];
    if (!isMain) return tableCols;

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

    return tableCols;
  };

  fn.resolveTableCellLabel = (
    el: HTMLElement,
    initialName: string,
    r: DOMRect,
    occCx: number,
    isGridCellControl: boolean,
    tableCols: Array<{ left: number; right: number; bottom: number; label: string; tableRoot: HTMLElement | null }>,
    body: HTMLElement | null
  ): { safeName: string; suppressEmptyPropNoise: boolean } => {
    let safeName = initialName;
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
          if ((!col.tableRoot || col.tableRoot.contains(el)) && r.top >= col.bottom - 8 && occCx >= col.left - 8 && occCx <= col.right + 8) {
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

    return { safeName, suppressEmptyPropNoise };
  };
}
