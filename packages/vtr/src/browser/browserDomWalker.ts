import type { VtrEntry, VtrFrameEvalParams, VtrFrameEvalResult, VtrGroupTag, RawPaneInfo } from '../types.ts';

export function runBrowserVtrRender({
  offX: fOffX,
  offY: fOffY,
  vw,
  vh,
  isMain,
  includeProse,
  iconCacheEpoch = 0,
  includeAllIconSvgs = false,
}: VtrFrameEvalParams): VtrFrameEvalResult {
  const w = window as any;
  const fn = w.__aiVtr;

  if (w.__aiSentIconEpoch !== iconCacheEpoch || !w.__aiSentIconHashes) {
    w.__aiSentIconEpoch = iconCacheEpoch;
    w.__aiSentIconHashes = new Set<string>();
  }

  const tWalkStart = performance.now();
  const walkCtx = {
    csCache: new WeakMap<Element, CSSStyleDeclaration>(),
    rectCache: new WeakMap<Element, DOMRect>(),
    opaqueCache: new WeakMap<Element, boolean>(),
    pointStackCache: new Map<string, Element[]>(),
    textVisCache: new WeakMap<Element, boolean>(),
    visibleKidsCache: new WeakMap<Element, HTMLElement[]>(),
    cardSurfaceCache: new WeakMap<Element, boolean>(),
    sentIconHashes: w.__aiSentIconHashes as Set<string>,
    includeAllIconSvgs: Boolean(includeAllIconSvgs),
    hitTests: 0,
    styleReads: 0,
    rectReads: 0,
  };
  fn._ctx = walkCtx;
  fn.getCs = (el: Element): CSSStyleDeclaration => {
    const cached = walkCtx.csCache.get(el);
    if (cached) return cached;
    walkCtx.styleReads++;
    const cs = window.getComputedStyle(el);
    walkCtx.csCache.set(el, cs);
    return cs;
  };
  fn.getRect = (el: Element): DOMRect => {
    const cached = walkCtx.rectCache.get(el);
    if (cached) return cached;
    walkCtx.rectReads++;
    const r = el.getBoundingClientRect();
    walkCtx.rectCache.set(el, r);
    return r;
  };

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

  const discovery = fn.discoverModalsAndPortals(docVw, docVh, isMain, body);
  const activeModalEl: HTMLElement | null = discovery.activeModalEl;
  const isBlockingModal: boolean = discovery.isBlockingModal;
  const deepActiveEl: Element | null = discovery.deepActiveEl;
  const walkRoots: Array<any> = discovery.walkRoots;
  const portalRootSet: Set<Element> = discovery.portalRootSet;
  const floatingPortalSet: Set<Element> = discovery.floatingPortalSet || new Set<Element>();
  const inlineFieldPopupSet: Set<Element> = discovery.inlineFieldPopupSet;
  const extraPortalRoots: HTMLElement[] = discovery.extraPortalRoots;
  const attachedPortalsByOwner: Map<HTMLElement, HTMLElement[]> = discovery.attachedPortalsByOwner;
  const portalOverlayHints: number = discovery.portalOverlayHints;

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

  const rawPanes: RawPaneInfo[] = [];
  let modalPane: RawPaneInfo | null = null;
  let largestInnerPane: RawPaneInfo | null = null;

  const entries: VtrEntry[] = [];
  const groupCounter = { val: 0 };
  const uniqueIconSvgs: Array<{ hash: string; svg: string }> = [];
  const seenIconHashes = new Set<string>();
  const inlineBlockSeqMap = new WeakMap<Element, number>();
  let inlineBlockSeq = 0;

  const seenCenters: Array<{ x: number; y: number; el: Element; nameLower: string; priority: number; entryIdx: number }> = [];
  const MAX_VIEWPORT_ELS = isMain ? 320 : 90;
  const RESERVED_WORKSPACE_SLOTS = isMain ? 30 : 0;
  const GENERAL_VIEWPORT_CAP = MAX_VIEWPORT_ELS - RESERVED_WORKSPACE_SLOTS;
  const MAX_CHROME_INTERACTIVE = isMain ? 120 : 90;
  const MAX_FRAME_ENTRIES = isMain ? 680 : 180;
  let emittedInteractive = 0;
  let hoverRevealEmitted = 0;
  const MAX_HOVER_REVEAL = isMain ? 60 : 20;
  let chromeInteractive = 0;
  const overflowChromeEntries: VtrEntry[] = [];
  let emittedProseChars = 0;
  let aboveTextChars = 0;
  let belowTextChars = 0;
  const belowHeadingSamples: string[] = [];
  const seenBelowHeadings = new Set<string>();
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
  const tableCols = fn.collectTableColumnHeaders(isMain, docVw, docVh, body);
  let richToolbarHints = 0;
  let drawingToolHints = 0;
  let zoomPercentHints = 0;
  let filterControlHints = 0;
  let visibleIframeCount = 0;
  let visitedElements = 0;
  const collectedHrefs: string[] = [];
  const seenCollectedHrefs = new Set<string>();

  // Single-pass DFS across active roots (pierces open Shadow DOMs & builds unified hierarchical AXT)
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
    INPUT: 1,
  };
  const INTERACTIVE_DESC_SEL =
    'a, button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="treeitem"], [role="slider"], [role="spinbutton"], [role="gridcell"], [contenteditable="true"], [contenteditable="plaintext-only"], [tabindex="0"]';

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
  while (dfsStack.length > 0 && visitedElements < 18000) {
    if (visitedElements > 0 && (visitedElements & 127) === 0 && entries.length >= 25 && performance.now() - tWalkStart > 900) {
      break;
    }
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
          inTextBlock: cur.inTextBlock,
          inNavChrome: cur.inNavChrome,
          skipUi: cur.skipUi,
          inChrome: cur.inChrome,
          inHoverReveal: cur.inHoverReveal,
          inPopover: Boolean(cur.inPopover),
          hasInteractiveAncestor: cur.hasInteractiveAncestor,
          inAriaHiddenStepper: Boolean(cur.inAriaHiddenStepper),
          popupListRole: cur.popupListRole,
          groupStack: cur.groupStack,
        });
      }
      continue;
    }

    if (node.nodeType === 3) {
      if (
        includeProse &&
        !cur.inTextBlock &&
        !cur.inNavChrome &&
        !cur.hasInteractiveAncestor &&
        !cur.skipUi &&
        !cur.inHoverReveal &&
        entries.length < MAX_FRAME_ENTRIES - 40
      ) {
        const parentEl = node.parentElement;
        if (parentEl && !TEXT_SKIP[parentEl.tagName]) {
          const rawVal = node.nodeValue;
          if (rawVal) {
            const cleanTxt = fn.sanitize(rawVal, 4000);
            const norm = cleanTxt.toLowerCase();
            if (
              cleanTxt.length >= 2 &&
              !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(cleanTxt) &&
              !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm)))
            ) {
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
                    const blockHost =
                      (parentEl.closest
                        ? parentEl.closest('p, div, li, section, article, blockquote, td, th, figcaption, dd')
                        : null) || parentEl;
                    const bhCs = fn.getCs(blockHost);
                    let inlineGid = 0;
                    if (!bhCs || (!bhCs.display.includes('flex') && !bhCs.display.includes('grid'))) {
                      inlineGid = inlineBlockSeqMap.get(blockHost) || 0;
                      if (!inlineGid) {
                        inlineGid = ++inlineBlockSeq;
                        inlineBlockSeqMap.set(blockHost, inlineGid);
                      }
                    }
                    emittedProseChars += cleanTxt.length;
                    entries.push({
                      kind: 'line',
                      text: `text "${cleanTxt}"`,
                      depth: cur.depth,
                      isTextLine: true,
                      textLen: cleanTxt.length,
                      keepGroupAlive: true,
                      ...(inlineGid ? { inlineGroupId: inlineGid, rawText: cleanTxt } : {}),
                      ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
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
    const el = node as HTMLElement;
    if (!cur.inModal && !cur.inAttachedRoot && portalRootSet.has(el)) continue;
    if (cur.inModal && !cur.inAttachedRoot && el !== activeModalEl && openOverlayRootSet.has(el)) {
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

    if ((el as any).hidden === true || el.hasAttribute('inert')) continue;
    const isAriaHiddenSelf = el.getAttribute('aria-hidden') === 'true';
    if (isAriaHiddenSelf) {
      const earlyTag = el.tagName;
      const earlyRole = (el.getAttribute('role') || '').toLowerCase();
      const allowStepperLeaf =
        Boolean(cur.inAriaHiddenStepper) &&
        (earlyTag === 'BUTTON' ||
          earlyRole === 'button' ||
          (earlyTag === 'SPAN' &&
            el.childElementCount === 0 &&
            (el.textContent || '').trim().length > 0 &&
            (el.textContent || '').trim().length <= 16));
      if (!allowStepperLeaf) continue;
    }
    if (el.style && el.style.display === 'none') continue;

    const isCanvas = tag === 'CANVAS';
    const tagLower = tag.toLowerCase();
    const roleAttr = (el.getAttribute('role') || '').toLowerCase();
    const isInputTag = tag === 'INPUT';
    const inputType = isInputTag ? String((el as HTMLInputElement).type || 'text').toLowerCase() : '';
    if (isInputTag && inputType === 'hidden') continue;

    const cs = fn.getCs(el);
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
        const hr = (rectCache = fn.getRect(el));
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
      el.parentElement !== body &&
      cs.position !== 'fixed' &&
      cs.position !== 'sticky' &&
      !roleAttr
    ) {
      const pr = (rectCache = fn.getRect(el));
      if (pr.height >= 24 && pr.width > 0) {
        const oyPrune = (cs.overflowY || '').toLowerCase();
        const clipsVert =
          oyPrune === 'hidden' ||
          oyPrune === 'clip' ||
          oyPrune === 'auto' ||
          oyPrune === 'scroll' ||
          oyPrune === 'overlay';
        const effectiveBottom = clipsVert
          ? pr.bottom
          : Math.max(pr.bottom, pr.top + el.scrollHeight);
        if (effectiveBottom <= cur.cT - 120) {
          offscreenAboveCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
          if (includeProse && !cur.inNavChrome) {
            aboveTextChars += Math.min(3000, (el.textContent || '').trim().length);
          }
          continue;
        }
        if ((clipsVert || el.scrollHeight <= pr.height + 16) && pr.top >= cur.cB + 120 && offscreenBelowSamples.length >= 6) {
          offscreenBelowCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
          if (includeProse && !cur.inNavChrome) {
            belowTextChars += Math.min(3000, (el.textContent || '').trim().length);
            if (belowHeadingSamples.length < 5) {
              const offHeads = el.querySelectorAll('h1, h2, h3, h4, [role="heading"]');
              for (let oh = 0; oh < offHeads.length && belowHeadingSamples.length < 5; oh++) {
                const ht = fn.sanitize(offHeads[oh].textContent || '', 55);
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

    if (isMain && tag === 'IFRAME' && !selfVisHidden && !isHoverHiddenNode && cs.pointerEvents !== 'none') {
      const er = rectCache || (rectCache = fn.getRect(el));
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
    const nInModal =
      cur.inModal ||
      inlineFieldPopupSet.has(el) ||
      (tag === 'DIALOG' && el.hasAttribute('open')) ||
      roleAttr === 'alertdialog' ||
      el.getAttribute('aria-modal') === 'true' ||
      el === activeModalEl ||
      (roleAttr === 'dialog' && floatingPortalSet.has(el));

    if (cs.position === 'fixed') {
      nT = 0;
      nB = docVh;
      nL = 0;
      nR = docVw;
      npT = 0;
      npB = docVh;
      npL = 0;
      npR = docVw;
    } else if (cs.position === 'absolute') {
      nT = npT;
      nB = npB;
      nL = npL;
      nR = npR;
    }

    if (el !== document.documentElement && el !== body) {
      const oy = (cs.overflowY || '').toLowerCase();
      const ox = (cs.overflowX || '').toLowerCase();
      const clipsY = oy === 'auto' || oy === 'scroll' || oy === 'overlay' || oy === 'hidden' || oy === 'clip';
      const clipsX = ox === 'auto' || ox === 'scroll' || ox === 'overlay' || ox === 'hidden' || ox === 'clip';
      if (clipsY || clipsX) {
        const er = rectCache || (rectCache = fn.getRect(el));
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
    const nextInHoverReveal = cur.inHoverReveal || ((selfOpacityZero || selfVisHidden) && !isInputTag);
    let nextInPopover = Boolean(cur.inPopover);
    let nextInTextBlock = cur.inTextBlock;
    const isSvgRoot = tag === 'SVG';
    let nextHasInteractiveAncestor = cur.hasInteractiveAncestor;
    let nextInAriaHiddenStepper = Boolean(cur.inAriaHiddenStepper);
    if (
      !nextInAriaHiddenStepper &&
      !cur.skipUi &&
      !selfVisHidden &&
      !isHoverHiddenNode &&
      !isAriaHiddenSelf &&
      (tag === 'DIV' || tag === 'SPAN' || tag === 'SECTION' || tag === 'FIELDSET') &&
      el.childElementCount >= 2 &&
      el.childElementCount <= 6
    ) {
      const stepperInputs = el.querySelectorAll('input[type="range"], input[type="number"]');
      if (stepperInputs.length === 1) {
        const si = stepperInputs[0] as HTMLInputElement;
        const siCs = fn.getCs(si);
        const siR = fn.getRect(si);
        const inputVisHidden =
          !siCs ||
          Number(siCs.opacity) <= 0.05 ||
          siCs.pointerEvents === 'none' ||
          siR.width <= 4 ||
          siR.height <= 4;
        if (inputVisHidden) {
          const srStep = rectCache || (rectCache = fn.getRect(el));
          if (srStep.width >= 40 && srStep.width <= 320 && srStep.height >= 20 && srStep.height <= 80) {
            const hiddenBtns = el.querySelectorAll('button[aria-hidden="true"], [role="button"][aria-hidden="true"]');
            if (hiddenBtns.length >= 1 && hiddenBtns.length <= 4) {
              let hasVisibleStepperBtn = false;
              for (let hb = 0; hb < hiddenBtns.length; hb++) {
                const hbEl = hiddenBtns[hb] as HTMLElement;
                const hbCs = fn.getCs(hbEl);
                const hbR = fn.getRect(hbEl);
                if (
                  hbCs &&
                  hbCs.display !== 'none' &&
                  hbCs.visibility !== 'hidden' &&
                  Number(hbCs.opacity) > 0.05 &&
                  hbCs.pointerEvents !== 'none' &&
                  hbR.width >= 12 &&
                  hbR.height >= 12
                ) {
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
    let nextPopupListRole: 'listbox' | 'menu' | '' = cur.popupListRole || '';
    if (roleAttr === 'listbox') {
      nextPopupListRole = 'listbox';
    } else if (roleAttr === 'menu' || roleAttr === 'menubar') {
      nextPopupListRole = 'menu';
    } else if (
      tag === 'DIALOG' ||
      roleAttr === 'dialog' ||
      roleAttr === 'alertdialog' ||
      isInputTag ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT'
    ) {
      nextPopupListRole = '';
    }
    let nextGroupStack: VtrGroupTag[] = cur.groupStack || [];

    let nextInChrome = cur.inChrome;
    let nextInNavChrome = cur.inNavChrome;
    if (tag === 'MAIN' || roleAttr === 'main' || tag === 'DIALOG' || roleAttr === 'dialog' || roleAttr === 'alertdialog') {
      nextInChrome = false;
      nextInNavChrome = false;
      if (tag === 'MAIN' || roleAttr === 'main') {
        nextGroupStack = [];
      }
    } else if (
      tag === 'HEADER' ||
      tag === 'NAV' ||
      roleAttr === 'navigation' ||
      roleAttr === 'banner' ||
      roleAttr === 'tablist' ||
      roleAttr === 'toolbar' ||
      roleAttr === 'menu' ||
      roleAttr === 'menubar'
    ) {
      nextInChrome = true;
      nextInNavChrome = true;
    } else if (
      tag === 'ASIDE' ||
      tag === 'FOOTER' ||
      roleAttr === 'complementary' ||
      roleAttr === 'contentinfo'
    ) {
      nextInChrome = true;
    } else if (!nextInChrome && isMain && docVw >= 900 && (tag === 'DIV' || tag === 'SECTION') && el.childElementCount >= 2 && !el.querySelector('main, [role="main"], h1')) {
      const clsIdHint = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`;
      const sr = rectCache || (rectCache = el.getBoundingClientRect());
      if (/(?:sidebar|side-?rail|left-?rail|right-?rail|refinement|filter|drawer|facet|nav-bar|navbar|topbar|header)/i.test(clsIdHint)) {
        if (sr.width >= 120 && sr.width <= 370 && sr.height >= 220 && (sr.left <= 40 || sr.right >= docVw - 40)) {
          nextInChrome = true;
        } else if (sr.height >= 40 && sr.height <= 190 && sr.top <= 20 && sr.width >= docVw * 0.7) {
          nextInChrome = true;
          nextInNavChrome = true;
        }
      } else if (
        (cs.position === 'fixed' || cs.position === 'sticky' || pageScrollY <= 20) &&
        sr.height >= 32 &&
        sr.height <= 115 &&
        sr.top >= -4 &&
        sr.top <= 48 &&
        sr.width >= docVw * 0.72 &&
        !el.querySelector('p, h2, h3, article')
      ) {
        nextInChrome = true;
        nextInNavChrome = true;
      }
    }

    const isSubmitBtn = isInputTag && (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image');
    const isNativeLink = tag === 'A' && (el.hasAttribute('href') || roleAttr === 'link');
    if (isNativeLink && !isHoverHiddenNode && collectedHrefs.length < 240) {
      const rawAnchorHref = (el as HTMLAnchorElement).href || '';
      if (rawAnchorHref && rawAnchorHref.startsWith('http') && !seenCollectedHrefs.has(rawAnchorHref)) {
        seenCollectedHrefs.add(rawAnchorHref);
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
        popupListRole: (cur.popupListRole || '') as 'listbox' | 'menu' | '',
        docVw,
        docVh,
        activeModalEl,
        openOverlayRootSet,
        INTERACTIVE_DESC_SEL,
        NATIVE_INTERACTIVE_ROLES,
        rectCache,
      });

      rectCache = resolved.rectCache;
      const effectiveRole: string = resolved.effectiveRole;
      const priority: number = resolved.priority;
      const isContentEditable: boolean = resolved.isContentEditable;
      const isGridCellControl: boolean = resolved.isGridCellControl;
      const hasAriaTrigger: boolean = resolved.hasAriaTrigger;
      const isCustomBtnTag: boolean = resolved.isCustomBtnTag;
      const hiddenToggleCardInput: HTMLInputElement | null = resolved.hiddenToggleCardInput;
      const hiddenSelectLabelControl: HTMLSelectElement | null = resolved.hiddenSelectLabelControl || null;
      const hasFormDesc: boolean = resolved.hasFormDesc;
      const isOverlayContainerRoot: boolean = resolved.isOverlayContainerRoot;
      const isPointerMultiItemContainer: boolean = resolved.isPointerMultiItemContainer;

      const hasNestedInteractive = Boolean(effectiveRole && el.querySelector(INTERACTIVE_DESC_SEL));
      const isAtomicControlOwner =
        Boolean(effectiveRole) &&
        !isContentEditable &&
        !hasFormDesc &&
        !isOverlayContainerRoot &&
        !isPointerMultiItemContainer &&
        !hasNestedInteractive;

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
        const useClipT = hitTargetEl !== el
          ? (cs.position === 'absolute' ? cur.pT : cur.cT)
          : (cs.position === 'absolute' ? npT : nT);
        const useClipB = hitTargetEl !== el
          ? (cs.position === 'absolute' ? cur.pB : cur.cB)
          : (cs.position === 'absolute' ? npB : nB);
        const useClipL = hitTargetEl !== el
          ? (cs.position === 'absolute' ? cur.pL : cur.cL)
          : (cs.position === 'absolute' ? npL : nL);
        const useClipR = hitTargetEl !== el
          ? (cs.position === 'absolute' ? cur.pR : cur.cR)
          : (cs.position === 'absolute' ? npR : nR);
        const hasValidSize = isHoverRevealEl
          ? r.width >= 6 && r.height >= 6 && r.width <= 360 && r.height <= 120
          : (r.width >= 4 && r.height >= 4 && !selfOpacityZero) || (hitTargetEl !== el && r.width >= 8 && r.height >= 8);
        if (!hasValidSize) {
          if (!isHoverRevealEl && isAtomicControlOwner && cs.display !== 'contents') {
            skipDescendants = true;
          }
        } else {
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
              if (isAtomicControlOwner) {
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
              if (isAtomicControlOwner) {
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
              let safeName: string = cellLabelRes.safeName;
              const suppressEmptyPropNoise: boolean = cellLabelRes.suppressEmptyPropNoise;

              let safeValue = '';
              if (tag === 'INPUT' && !isSubmitBtn && inputType !== 'checkbox' && inputType !== 'radio') {
                const rawV = (el as HTMLInputElement).value || '';
                safeValue = inputType === 'password' ? (rawV ? '••••' : '') : fn.sanitize(rawV, 90);
              } else if (tag === 'TEXTAREA') {
                safeValue = fn.sanitize((el as HTMLTextAreaElement).value || '', 90);
              } else if (tag === 'SELECT' || hiddenSelectLabelControl) {
                const selEl = (hiddenSelectLabelControl || el) as HTMLSelectElement;
                const selOpt = selEl.selectedOptions && selEl.selectedOptions[0];
                safeValue = fn.sanitize(selOpt ? selOpt.textContent || selEl.value : selEl.value || '', 90);
              } else if (isContentEditable) {
                safeValue = fn.sanitize(el.textContent || '', 90);
              }

              const isPointerSvgIconControl =
                effectiveRole === 'button' &&
                cs.cursor === 'pointer' &&
                !hasNestedInteractive &&
                r.width >= 12 &&
                r.height >= 12 &&
                r.width <= 64 &&
                r.height <= 64 &&
                (isSvgRoot || Boolean(el.querySelector('svg')));
              const isExplicitIconControl =
                tag === 'BUTTON' ||
                tag === 'SUMMARY' ||
                isSubmitBtn ||
                isNativeLink ||
                hasAriaTrigger ||
                isCustomBtnTag ||
                isHoverRevealEl ||
                isPointerSvgIconControl;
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
                    const sameHiddenLabelControl =
                      (hiddenToggleCardInput && sc.el === hiddenToggleCardInput) ||
                      (hiddenSelectLabelControl && sc.el === hiddenSelectLabelControl) ||
                      (sc.el.tagName === 'LABEL' && (sc.el as HTMLLabelElement).control === el);
                    if (
                      sameHiddenLabelControl ||
                      (dx <= 4 && dy <= 4) ||
                      (dx <= 12 && dy <= 12 && (sc.el.contains(el) || el.contains(sc.el) || (nameLow.length > 0 && sc.nameLower === nameLow)))
                    ) {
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
                  const expAttr = (el.getAttribute('aria-expanded') || '').trim().toLowerCase();
                  const deferChromeEntry =
                    nextInChrome &&
                    chromeInteractive >= MAX_CHROME_INTERACTIVE &&
                    effectiveRole !== 'searchbox' &&
                    effectiveRole !== 'textbox' &&
                    effectiveRole !== 'combobox' &&
                    expAttr !== 'true' &&
                    !attachedPortalsByOwner.has(el);

                  const refKey = `r${++refSeq}`;
                  refMap.set(refKey, hiddenSelectLabelControl || el);

                  const extras: string[] = [];
                  const hasPopupAttr = (el.getAttribute('aria-haspopup') || '').trim().toLowerCase();
                  if (hasPopupAttr && hasPopupAttr !== 'false') {
                    extras.push(hasPopupAttr === 'true' ? 'haspopup: true' : `haspopup: ${hasPopupAttr}`);
                  }
                  if (expAttr === 'true') {
                    extras.push('expanded: true');
                  } else if (expAttr === 'false') {
                    extras.push('expanded: false');
                  } else if (tag === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS') {
                    extras.push(el.parentElement.hasAttribute('open') ? 'expanded: true' : 'expanded: false');
                  }
                  if (el.getAttribute('aria-selected') === 'true') extras.push('selected: true');
                  const chkAttr = el.getAttribute('aria-checked');
                  if (inputType === 'checkbox' || inputType === 'radio') {
                    if ((el as HTMLInputElement).checked) extras.push('checked: true');
                  } else if (hiddenToggleCardInput) {
                    if (hiddenToggleCardInput.checked) extras.push('checked: true');
                  } else if (chkAttr && chkAttr !== 'false') {
                    extras.push(`checked: ${chkAttr}`);
                  }
                  if (
                    (el as HTMLButtonElement).disabled ||
                    el.getAttribute('aria-disabled') === 'true' ||
                    (hiddenToggleCardInput && hiddenToggleCardInput.disabled) ||
                    (hiddenSelectLabelControl && hiddenSelectLabelControl.disabled)
                  ) {
                    extras.push('disabled: true');
                  }
                  if (
                    el === deepActiveEl ||
                    (hiddenToggleCardInput && hiddenToggleCardInput === deepActiveEl) ||
                    (hiddenSelectLabelControl && hiddenSelectLabelControl === deepActiveEl)
                  ) {
                    extras.push('focused: true');
                  }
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
                    iconProbe = fn.collectIconProbe(el, 'name', uniqueIconSvgs, seenIconHashes, body);
                  } else if (
                    effectiveRole === 'button' &&
                    safeName.length > 0 &&
                    safeName.length <= 45 &&
                    !hasPopupAttr &&
                    !expAttr
                  ) {
                    iconProbe = fn.collectIconProbe(el, 'trailing', uniqueIconSvgs, seenIconHashes, body);
                  } else if (
                    (effectiveRole === 'link' || effectiveRole === 'button') &&
                    safeName.length > 0 &&
                    safeName.length <= 24
                  ) {
                    iconProbe = fn.collectIconProbe(el, 'badge', uniqueIconSvgs, seenIconHashes, body);
                  } else if (
                    effectiveRole === 'textbox' ||
                    effectiveRole === 'searchbox' ||
                    effectiveRole === 'combobox'
                  ) {
                    iconProbe = fn.collectIconProbe(el, 'input', uniqueIconSvgs, seenIconHashes, body);
                  }

                  const expandedCtrlRaw =
                    expAttr === 'true'
                      ? `${el.getAttribute('aria-controls') || ''} ${el.getAttribute('aria-owns') || ''}`.trim()
                      : '';
                  const expandedControlsIds = expandedCtrlRaw ? expandedCtrlRaw.split(/\s+/).filter(Boolean) : [];

                  const elEntry: VtrEntry = {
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
                    ...(expAttr === 'true'
                      ? {
                          expandedMeta: {
                            ...(expandedControlsIds.length > 0 ? { controlsIds: expandedControlsIds } : {}),
                            rect: {
                              x: Math.round(r.left + fOffX),
                              y: Math.round(r.top + fOffY),
                              w: Math.round(r.width),
                              h: Math.round(r.height),
                            },
                          },
                        }
                      : {}),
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
                  if (
                    roleAttr === 'combobox' ||
                    roleAttr === 'listbox' ||
                    roleAttr === 'menu' ||
                    roleAttr === 'treeitem' ||
                    nInModal ||
                    expAttr === 'true'
                  ) {
                    nextDepth = Math.min(6, cur.depth + 1);
                  }
                }
                if (
                  !isContentEditable &&
                  (isInputTag ||
                    tag === 'TEXTAREA' ||
                    tag === 'SELECT' ||
                    isCanvas ||
                    Boolean(hiddenToggleCardInput) ||
                    Boolean(hiddenSelectLabelControl) ||
                    (isAtomicControlOwner &&
                      (LEAF_INTERACTIVE_ROLES[effectiveRole] ||
                        (effectiveRole === 'combobox' && !el.querySelector('[role="listbox"], [role="option"]')))))
                ) {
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
        const isHeading = /^H[1-6]$/.test(tag) || roleAttr === 'heading';
        const isPopupListContainer =
          el.childElementCount > 0 &&
          (roleAttr === 'listbox' ||
            (roleAttr === 'menu' && (inlineFieldPopupSet.has(el) || Boolean(cur.inAttachedRoot))));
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

        if (isPopupListContainer) {
          const lbr = rectCache || (rectCache = el.getBoundingClientRect());
          if (lbr.width >= 6 && lbr.height >= 6 && lbr.bottom > nT + 2 && lbr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
            const lbName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
            const lbDepth = inlineFieldPopupSet.has(el) ? Math.min(5, cur.depth + 1) : cur.depth;
            const listLabel = roleAttr === 'menu' ? 'menu' : 'listbox';
            entries.push({
              kind: 'line',
              text: `${listLabel}${lbName ? ` "${lbName}"` : ''}`,
              depth: lbDepth,
              keepGroupAlive: true,
              ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
            });
            nextDepth = Math.min(6, lbDepth + 1);
          }
        } else if (
          ((isModalContainer && el !== activeModalEl) || (el === activeModalEl && isBlockingModal)) &&
          cs.pointerEvents !== 'none' &&
          (el.childElementCount > 0 || (el.textContent || '').trim().length > 0)
        ) {
          const mr = rectCache || (rectCache = el.getBoundingClientRect());
          if (mr.bottom > nT + 2 && mr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
            const mName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 80);
            const mRole = roleAttr === 'alertdialog' ? 'alertdialog' : 'dialog';
            const isTrueModal =
              (el === activeModalEl && isBlockingModal) ||
              el.getAttribute('aria-modal') === 'true' ||
              (tag === 'DIALOG' && el.hasAttribute('open')) ||
              roleAttr === 'alertdialog';
            const isFloatingDialog = floatingPortalSet.has(el);
            if (isTrueModal) {
              entries.push({
                kind: 'line',
                text: `${mRole}${mName ? ` "${mName}"` : ''} [modal]`,
                depth: cur.depth,
              });
              nextDepth = Math.min(6, cur.depth + 1);
              nextGroupStack = [];
            } else if (mName || isFloatingDialog) {
              entries.push({
                kind: 'line',
                text: `${mRole}${mName ? ` "${mName}"` : ''}`,
                depth: cur.depth,
                keepGroupAlive: true,
                ...(nextGroupStack.length > 0 ? { groupStack: nextGroupStack } : {}),
              });
              nextDepth = Math.min(6, cur.depth + 1);
            }
          }
        } else if (isHeading) {
          const hr = rectCache || (rectCache = el.getBoundingClientRect());
          const hText = fn.sanitize(el.textContent || '', 110);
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
              const insideControlBtn =
                !hasInnerInteractive &&
                (Boolean(cur.hasInteractiveAncestor) ||
                  Boolean(el.closest && el.closest('button, [role="button"], [role="combobox"], [role="option"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"]')));
              let firstCtrlLen = 0;
              if (innerCtrls && innerCtrls.length === 1) {
                firstCtrlLen = fn.sanitize(innerCtrls[0].textContent || '', 110).length;
              }
              const allowMixedHeading = !hasInnerInteractive || (innerCtrls && innerCtrls.length === 1 && hText.length > firstCtrlLen + 10);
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
                  const inNavStack = nextGroupStack.some((g) => g.kind === 'navigation' || g.kind === 'tablist');
                  const navAnchor = el.closest ? (el.closest('a, [role="tab"], [role="menuitem"]') as HTMLElement | null) : null;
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
                    let tabWrap: HTMLElement | null = el.parentElement;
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
                      kind: 'line',
                      text: `item "${hText}" [current]`,
                      depth: cur.depth,
                      keepGroupAlive: true,
                      ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                    });
                  } else {
                    const stackTopTitle = nextGroupStack.length > 0 ? (nextGroupStack[nextGroupStack.length - 1].rawTitle || '') : '';
                    const topLow = stackTopTitle.toLowerCase();
                    const hLow = hText.toLowerCase();
                    const isPrimaryH1 = tag === 'H1' || el.getAttribute('aria-level') === '1';
                    const isDupTitle =
                      !isPrimaryH1 &&
                      Boolean(topLow) &&
                      (topLow === hLow || (topLow.length >= 25 && hLow.startsWith(topLow)));
                    if (!isDupTitle) {
                      const lvl = el.getAttribute('aria-level') || (/^H([1-6])$/.test(tag) ? tag.slice(1) : '');
                      entries.push({
                        kind: 'line',
                        text: `heading${lvl ? ` [${lvl}]` : ''} "${hText}"`,
                        depth: cur.depth,
                        keepGroupAlive: true,
                        isHeadingLine: true,
                        headingText: hText,
                        ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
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
          const lName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
          if (lName || roleAttr === 'alert' || roleAttr === 'status') {
            const lr = rectCache || (rectCache = el.getBoundingClientRect());
            if (lr.bottom > nT + 2 && lr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
              const lRole = roleAttr || 'main';
              entries.push({
                kind: 'line',
                text: `${lRole}${lName ? ` "${lName}"` : ''}`,
                depth: cur.depth,
                keepGroupAlive: true,
                ...(nextGroupStack.length > 0 ? { groupStack: nextGroupStack } : {}),
              });
              nextDepth = Math.min(6, cur.depth + 1);
              if (lName) nextSuppressed = lName.toLowerCase();
            }
          }
        } else {
          let isFloatingPopover = false;
          let isTriggerSiblingPopover = false;
          if (
            !isModalContainer &&
            !isPopupListContainer &&
            !isLandmark &&
            el !== activeModalEl &&
            !cur.inModal &&
            !cur.inPopover &&
            !cur.inHoverReveal &&
            !openOverlayRootSet.has(el) &&
            !inlineFieldPopupSet.has(el) &&
            tag !== 'HEADER' &&
            tag !== 'NAV' &&
            tag !== 'FOOTER' &&
            tag !== 'ASIDE' &&
            tag !== 'MAIN' &&
            tag !== 'FORM' &&
            roleAttr !== 'banner' &&
            roleAttr !== 'navigation' &&
            roleAttr !== 'contentinfo' &&
            roleAttr !== 'complementary' &&
            roleAttr !== 'region' &&
            roleAttr !== 'toolbar' &&
            roleAttr !== 'tablist' &&
            roleAttr !== 'tooltip' &&
            el.childElementCount > 0 &&
            el.parentElement &&
            el.parentElement !== body &&
            el.parentElement !== document.documentElement &&
            (cs.position === 'fixed' || cs.position === 'absolute') &&
            cs.pointerEvents !== 'none' &&
            Number(cs.opacity) > 0
          ) {
            const zNumPop = parseInt(cs.zIndex || '0', 10);
            if (Number.isFinite(zNumPop) && zNumPop >= 10) {
              const prPop = rectCache || (rectCache = el.getBoundingClientRect());
              if (
                prPop.width >= 120 &&
                prPop.height >= 60 &&
                prPop.width < docVw * 0.85 &&
                prPop.height < docVh * 0.85 &&
                !(prPop.height <= 90 && prPop.width >= docVw * 0.5) &&
                prPop.bottom > nT + 2 &&
                prPop.top < nB - 2 &&
                prPop.right > nL + 2 &&
                prPop.left < nR - 2
              ) {
                const insideChromeBar =
                  Boolean(cur.inChrome) ||
                  Boolean(cur.inNavChrome) ||
                  Boolean(cur.groupStack && cur.groupStack.some((g: any) => g.kind === 'header' || g.kind === 'navigation'));
                const parentRPop = el.parentElement.getBoundingClientRect();
                const insideTightTrigger =
                  parentRPop.width <= Math.max(260, prPop.width * 1.25) &&
                  parentRPop.height <= 120 &&
                  parentRPop.height < prPop.height * 0.75;
                const bgPop = (cs.backgroundColor || '').replace(/\s+/g, '').toLowerCase();
                const bgMatchPop = bgPop.match(/rgba\(\d+,\d+,\d+,([0-9.]+)\)/);
                const bgAlphaPop = bgMatchPop ? parseFloat(bgMatchPop[1]) : (bgPop && bgPop !== 'transparent' ? 1 : 0);
                const hasPopSurface =
                  bgAlphaPop >= 0.5 ||
                  Boolean(cs.boxShadow && cs.boxShadow !== 'none') ||
                  (parseFloat(cs.borderTopWidth || '0') >= 1 &&
                    parseFloat(cs.borderRightWidth || '0') >= 1 &&
                    parseFloat(cs.borderBottomWidth || '0') >= 1 &&
                    parseFloat(cs.borderLeftWidth || '0') >= 1);
                const qualifiesZ =
                  (insideChromeBar && zNumPop >= 100) ||
                  (insideTightTrigger && (zNumPop >= 100 || (zNumPop >= 10 && hasPopSurface)));
                if (
                  qualifiesZ &&
                  el.querySelector(
                    'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="menuitem"], h1, h2, h3, h4'
                  )
                ) {
                  isFloatingPopover = true;
                  isTriggerSiblingPopover = insideTightTrigger;
                }
              }
            }
          }

          if (isFloatingPopover && entries.length < MAX_FRAME_ENTRIES) {
            const popName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
            let popDepth = cur.depth;
            if (isTriggerSiblingPopover && entries.length > 0) {
              const prevEntry = entries[entries.length - 1];
              if (prevEntry && prevEntry.kind === 'el' && prevEntry.depth === cur.depth && !prevEntry.inModal) {
                popDepth = Math.min(5, cur.depth + 1);
              }
            }
            entries.push({
              kind: 'line',
              text: `popover${popName ? ` "${popName}"` : ''}`,
              depth: popDepth,
              keepGroupAlive: true,
              ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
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
          const isTableRow = tag === 'TR' || (roleAttr === 'row' && Boolean(el.closest && el.closest('table, [role="table"], [role="grid"]')));
          if (pushedGroup) {
            nextGroupStack = [...nextGroupStack, pushedGroup];
            if (pushedGroup.rawTitle) nextSuppressed = pushedGroup.rawTitle.toLowerCase();
            if (
              pushedGroup.kind === 'row' &&
              isTableRow &&
              includeProse &&
              !nextInTextBlock &&
              !nextInNavChrome &&
              entries.length < MAX_FRAME_ENTRIES - 40
            ) {
              const staticCells = fn.extractTableRowCells(el, true);
              if (staticCells.length >= 1) {
                const rowSummary = fn.sanitize(staticCells.join(' | '), 1200);
                if (rowSummary && (!pushedGroup.rawTitle || rowSummary.toLowerCase() !== pushedGroup.rawTitle.toLowerCase())) {
                  emittedProseChars += rowSummary.length;
                  entries.push({
                    kind: 'line',
                    text: `text "${rowSummary}"`,
                    depth: cur.depth,
                    isTextLine: true,
                    textLen: rowSummary.length,
                    keepGroupAlive: true,
                    groupStack: nextGroupStack,
                  });
                  nextInTextBlock = true;
                }
              }
            }
          } else if (
            includeProse &&
            !nextInTextBlock &&
            !nextInNavChrome &&
            !cur.hasInteractiveAncestor &&
            !isSvgRoot &&
            entries.length < MAX_FRAME_ENTRIES - 40
          ) {
            if (isTableRow) {
              const tr = rectCache || (rectCache = el.getBoundingClientRect());
              if (tr.height >= 8 && tr.width >= 20) {
                if (tr.bottom <= nT + 2) {
                  aboveTextChars += Math.min(800, (el.textContent || '').trim().length);
                } else if (tr.top >= nB - 2) {
                  belowTextChars += Math.min(800, (el.textContent || '').trim().length);
                } else {
                  const cells = fn.extractTableRowCells(el, false);
                  const hasCtrlDesc = Boolean(el.querySelector(INTERACTIVE_DESC_SEL));
                  if (cells.length >= 2 || (cells.length === 1 && cells[0].length >= 6 && !hasCtrlDesc)) {
                    const isTheadRow =
                      Boolean(el.closest && el.closest('thead')) ||
                      (el.children.length > 0 && Array.from(el.children).every((c) => c.tagName === 'TH' || c.tagName === 'SCRIPT' || c.tagName === 'STYLE'));
                    const joined = fn.sanitize(cells.join(' | '), 1200);
                    if (joined && !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(joined)) {
                      const rowText = isTheadRow ? `Columns: ${joined}` : joined;
                      emittedProseChars += rowText.length;
                      entries.push({
                        kind: 'line',
                        text: `text "${rowText}"`,
                        depth: cur.depth,
                        isTextLine: true,
                        textLen: rowText.length,
                        keepGroupAlive: true,
                        ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                      });
                      nextInTextBlock = true;
                      if (!hasCtrlDesc) skipDescendants = true;
                    }
                  }
                }
              }
            } else if (tag === 'LI') {
              if (!el.querySelector('ul, ol, table, blockquote, h1, h2, h3, h4, h5, h6')) {
                const tr = rectCache || (rectCache = el.getBoundingClientRect());
                if (tr.width >= 4 && tr.height >= 4) {
                  if (tr.bottom <= nT + 2) {
                    aboveTextChars += Math.min(600, (el.textContent || '').trim().length);
                  } else if (tr.top >= nB - 2) {
                    belowTextChars += Math.min(600, (el.textContent || '').trim().length);
                  } else if (tr.right > nL + 2 && tr.left < nR - 2) {
                    const liVis = fn.isTextOrHeadingVisibleOnScreen(el, tr, nT, nB, nL, nR, docVw, docVh, body);
                    if (!liVis) {
                      if (tr.top < Math.max(120, nT + 90)) {
                        aboveTextChars += Math.min(600, (el.textContent || '').trim().length);
                      }
                    } else {
                      const hasCtrlDesc = Boolean(el.querySelector(INTERACTIVE_DESC_SEL));
                      const rawTxt = fn.extractReadableBlockText(el, 4000, true);
                      const norm = rawTxt.toLowerCase();
                      if (
                        rawTxt.length > 0 &&
                        !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(rawTxt) &&
                        !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm))) &&
                        (!hasCtrlDesc || rawTxt.length > fn.getControlTextRatio(el).ctrlLen + 5)
                      ) {
                        const bulletLine = `• ${rawTxt}`;
                        emittedProseChars += bulletLine.length;
                        entries.push({
                          kind: 'line',
                          text: `text "${bulletLine}"`,
                          depth: cur.depth,
                          isTextLine: true,
                          textLen: bulletLine.length,
                          keepGroupAlive: true,
                          ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                        });
                        nextInTextBlock = true;
                        if (!hasCtrlDesc) skipDescendants = true;
                      }
                    }
                  }
                }
              }
            } else {
              const isSemanticProseTag =
                tag === 'P' ||
                tag === 'BLOCKQUOTE' ||
                tag === 'DT' ||
                tag === 'DD' ||
                tag === 'FIGCAPTION' ||
                tag === 'PRE' ||
                tag === 'ADDRESS';
              const isInlineVisualPara = !isSemanticProseTag && fn.isInlineVisualParagraph(el);
              const isLeafTextContainer =
                isSemanticProseTag ||
                isInlineVisualPara ||
                ((tag === 'DIV' || tag === 'SPAN' || tag === 'TD' || tag === 'TH' || tag === 'LABEL' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'STRONG' || tag === 'EM' || tag === 'SMALL') &&
                  !((tag === 'TD' || tag === 'TH') && el.closest && el.closest('tr') && !el.querySelector('p, ul, ol, h1, h2, h3, h4')) &&
                  !(tag === 'LABEL' && ((el as HTMLLabelElement).control || el.querySelector('input, select, textarea'))) &&
                  !el.querySelector('div, p, section, article, ul, ol, li, dl, h1, h2, h3, h4, h5, h6, table, form, blockquote, aside, nav, header, footer, pre, details, figure'));
              if (
                isLeafTextContainer &&
                !(isSemanticProseTag && el.querySelector('main, nav, header, footer, table, ul, ol'))
              ) {
                const tr = rectCache || (rectCache = el.getBoundingClientRect());
                if (tr.width >= 4 && tr.height >= 4) {
                  if (tr.bottom <= nT + 2) {
                    aboveTextChars += Math.min(800, (el.textContent || '').trim().length);
                  } else if (tr.top >= nB - 2) {
                    belowTextChars += Math.min(800, (el.textContent || '').trim().length);
                  } else if (tr.right > nL + 2 && tr.left < nR - 2) {
                    const txtVis = fn.isTextOrHeadingVisibleOnScreen(el, tr, nT, nB, nL, nR, docVw, docVh, body);
                    if (!txtVis) {
                      if (tr.top < Math.max(120, nT + 90)) {
                        aboveTextChars += Math.min(800, (el.textContent || '').trim().length);
                      }
                    } else {
                      const hasCtrlDesc = Boolean(el.querySelector(INTERACTIVE_DESC_SEL));
                      const maxBlockLen = 4000;
                      const rawTxt = fn.extractReadableBlockText(el, maxBlockLen, tag !== 'PRE');
                      const norm = rawTxt.toLowerCase();
                      if (
                        rawTxt.length > 0 &&
                        !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(rawTxt) &&
                        !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm))) &&
                        (!hasCtrlDesc || rawTxt.length > fn.getControlTextRatio(el).ctrlLen + 5)
                      ) {
                        let inlineGid = 0;
                        if (
                          !hasCtrlDesc &&
                          (tag === 'SPAN' || tag === 'STRONG' || tag === 'EM' || tag === 'SMALL') &&
                          (cs.display || '').toLowerCase().startsWith('inline')
                        ) {
                          const blockHost =
                            (el.closest
                              ? el.closest('p, div, li, section, article, blockquote, td, th, figcaption, dd')
                              : null) || el;
                          const bhCs = window.getComputedStyle(blockHost);
                          if (!bhCs || (!bhCs.display.includes('flex') && !bhCs.display.includes('grid'))) {
                            inlineGid = inlineBlockSeqMap.get(blockHost) || 0;
                            if (!inlineGid) {
                              inlineGid = ++inlineBlockSeq;
                              inlineBlockSeqMap.set(blockHost, inlineGid);
                            }
                          }
                        }
                        emittedProseChars += rawTxt.length;
                        entries.push({
                          kind: 'line',
                          text: `text "${rawTxt}"`,
                          depth: cur.depth,
                          isTextLine: true,
                          textLen: rawTxt.length,
                          keepGroupAlive: true,
                          ...(inlineGid ? { inlineGroupId: inlineGid, rawText: rawTxt } : {}),
                          ...(cur.groupStack && cur.groupStack.length > 0 ? { groupStack: cur.groupStack } : {}),
                        });
                        nextInTextBlock = true;
                        if (!hasCtrlDesc && !el.querySelector('svg')) skipDescendants = true;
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
          suppressed: '',
          inTextBlock: false,
          inNavChrome: false,
          skipUi: false,
          inChrome: false,
          inHoverReveal: false,
          hasInteractiveAncestor: false,
          popupListRole: '',
          groupStack: nextGroupStack,
        });
      }
    }

    const nextSkipUi = cur.skipUi || skipDescendants;
    if (nextSkipUi) {
      continue;
    }

    const onlyClosedSummary = tag === 'DETAILS' && !el.hasAttribute('open');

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
          groupStack: nextGroupStack,
        });
      }
    }
    const kids = el.childNodes;
    for (let k = kids.length - 1; k >= 0; k--) {
      if (onlyClosedSummary) {
        const kn = kids[k];
        if (kn.nodeType !== 1 || (kn as HTMLElement).tagName !== 'SUMMARY') continue;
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
    emittedProseChars < 40 &&
    sigElCount > 20 &&
    !isBlockingModal &&
    extraPortalRoots.length === 0;

  const gridContainerCount = document.querySelectorAll('[role="grid"], [role="treegrid"]').length;
  gridRoleCount += gridContainerCount * 2;

  // Composite consecutive inline #text fragments sharing the same visual block container into one readable line
  if (entries.length > 1) {
    const mergedEntries: VtrEntry[] = [];
    for (let mi = 0; mi < entries.length; mi++) {
      const curEnt = entries[mi];
      const prevEnt = mergedEntries.length > 0 ? mergedEntries[mergedEntries.length - 1] : null;
      if (
        curEnt.kind === 'line' &&
        curEnt.inlineGroupId &&
        curEnt.rawText &&
        prevEnt &&
        prevEnt.kind === 'line' &&
        prevEnt.inlineGroupId === curEnt.inlineGroupId &&
        prevEnt.rawText
      ) {
        const pTop = prevEnt.groupStack && prevEnt.groupStack.length > 0 ? prevEnt.groupStack[prevEnt.groupStack.length - 1].id : 0;
        const cTop = curEnt.groupStack && curEnt.groupStack.length > 0 ? curEnt.groupStack[curEnt.groupStack.length - 1].id : 0;
        if (pTop === cTop && prevEnt.rawText.length + curEnt.rawText.length < 4000) {
          const needSpace =
            !/\s$/.test(prevEnt.rawText) &&
            !/^[,.;:!?)\]}'"]/.test(curEnt.rawText) &&
            !/[([{'"]$/.test(prevEnt.rawText);
          const combined = prevEnt.rawText + (needSpace ? ' ' : '') + curEnt.rawText;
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

  // Pass 2: paint-visibility gap check (catches visible painted prices & hidden-select dropdowns missed by Pass 1)
  if (typeof fn.runPaintGapPass === 'function' && body) {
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
      includeProse,
    });
    if (gapRes) {
      refSeq = gapRes.refSeq;
      emittedInteractive = gapRes.emittedInteractive;
    }
  }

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

  // Compact repeated groupStack objects into a per-frame groupTable + integer indices to cut CDP serialization size
  const groupTable: VtrGroupTag[] = [];
  const groupIdxById = new Map<number, number>();
  const emittedUrls = new Set<string>();
  for (let ei = 0; ei < entries.length; ei++) {
    const ent = entries[ei] as any;
    if (ent.kind === 'el' && ent.url) {
      emittedUrls.add(ent.url);
    }
    const gs = ent.groupStack;
    if (Array.isArray(gs) && gs.length > 0) {
      const gids: number[] = [];
      for (let gi = 0; gi < gs.length; gi++) {
        const g = gs[gi];
        let gIdx = groupIdxById.get(g.id);
        if (gIdx === undefined) {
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
  // Full-page Search/Listing Catalog Digest (eliminates multi-step blind scrolling on listing pages)
  const rawSearchCatalog: Array<{
    title: string;
    price?: string;
    rating?: string;
    sponsored?: boolean;
    url: string;
    rawHref?: string;
  }> = [];
  if (isMain && !isBlockingModal) {
    const locHref = String(window.location?.href || '');
    const isProductDetailPage = /\/(?:dp|gp\/product)\/[A-Z0-9]{10}(?:[/?#]|$)/i.test(locHref);
    if (!isProductDetailPage) {
      const amzCards = Array.from(
        document.querySelectorAll('[data-component-type="s-search-result"][data-asin]')
      ).filter((n) => /^[A-Z0-9]{10}$/i.test((n.getAttribute('data-asin') || '').trim()));
      const looksLikeSearchPage =
        amzCards.length >= 3 ||
        /[/?](?:s\b|search|sch\b)|[?&](?:k|q|query|_nkw|search_query)=/i.test(locHref);

      let cardEls: Element[] = amzCards;
      if (cardEls.length < 3 && looksLikeSearchPage) {
        const fallbackCandidates = Array.from(
          document.querySelectorAll(
            'li.s-item, [data-testid*="result" i], [data-testid*="product" i], article, [role="listitem"], div[class*="product-card" i], div[class*="search-result" i], li[class*="product" i]'
          )
        );
        const filteredCards: Element[] = [];
        for (let fi = 0; fi < fallbackCandidates.length && filteredCards.length < 40; fi++) {
          const cand = fallbackCandidates[fi] as HTMLElement;
          if (cand.closest('header, nav, footer, aside, [id*="carousel"], [class*="carousel" i]')) continue;
          const cr = fn.getRect(cand);
          if (cr.width < 120 || cr.height < 60 || cr.width > docVw * 0.94 || cr.height > 980) continue;
          if (cand.querySelector('a[href]')) filteredCards.push(cand);
        }
        cardEls = filteredCards;
      }

      if (cardEls.length >= 3) {
        const seenCatKeys = new Set<string>();
        for (let ci = 0; ci < cardEls.length && rawSearchCatalog.length < 18; ci++) {
          const card = cardEls[ci] as HTMLElement;
          const ccs = fn.getCs(card);
          if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden' || Number(ccs.opacity) <= 0) continue;

          const cardAsin = (card.getAttribute('data-asin') || '').trim();
          const hasAmzSponsoredAttr =
            card.getAttribute('data-component-type') === 'sp-sponsored-result' ||
            card.classList.contains('AdHolder') ||
            Boolean(card.closest('[data-component-type="sp-sponsored-result"], .AdHolder'));
          const spBadgeEl = card.querySelector(
            '.puis-sponsored-label-text, .s-sponsored-label-text, [aria-label*="Sponsored" i], [data-cy*="sponsored" i]'
          );
          let isSponsored = Boolean(hasAmzSponsoredAttr || spBadgeEl);
          if (!isSponsored) {
            const spans = card.querySelectorAll('span, div, a');
            for (let si = 0; si < spans.length && si < 24; si++) {
              const sTxt = (spans[si].textContent || '').trim();
              if (/^(?:sponsored|ad)$/i.test(sTxt)) {
                isSponsored = true;
                break;
              }
            }
          }

          let bestAnchor = card.querySelector(
            'h2 a[href], h3 a[href], [data-cy="title-recipe"] a[href], a[href*="/dp/"], a[href*="/gp/product/"]'
          ) as HTMLAnchorElement | null;
          if (!bestAnchor) {
            const anchors = card.querySelectorAll('a[href]');
            let bestLen = 0;
            for (let ai = 0; ai < anchors.length && ai < 16; ai++) {
              const a = anchors[ai] as HTMLAnchorElement;
              const ah = a.href || '';
              if (!ah || !ah.startsWith('http') || /(?:#customerReviews|\/product-reviews\/|\/gp\/help\/|javascript:)/i.test(ah)) {
                continue;
              }
              const at = fn.sanitize(a.textContent || '', 120);
              if (at.length > bestLen && !/^\d[\d,.]*\s*(?:out of|ratings|reviews|stars)?$/i.test(at)) {
                bestLen = at.length;
                bestAnchor = a;
              }
            }
          }

          const rawHref = bestAnchor?.href || '';
          let catUrl = rawHref;
          if (cardAsin && /^[A-Z0-9]{10}$/i.test(cardAsin) && /amazon\./i.test(window.location.hostname || '')) {
            catUrl = `${window.location.origin}/dp/${cardAsin.toUpperCase()}`;
          }
          if (!catUrl || !catUrl.startsWith('http')) continue;

          const dedupKey =
            cardAsin && /^[A-Z0-9]{10}$/i.test(cardAsin)
              ? `asin:${cardAsin.toUpperCase()}`
              : catUrl.split('#')[0];
          if (seenCatKeys.has(dedupKey)) continue;

          const headEl = card.querySelector('h2, h3, h4, [data-cy="title-recipe"] span, [role="heading"]') as HTMLElement | null;
          let titleTxt = fn.sanitize(headEl?.textContent || bestAnchor?.textContent || '', 125);
          if (!titleTxt || titleTxt.length < 6) {
            titleTxt = fn.sanitize(card.getAttribute('aria-label') || '', 125);
          }
          if (!titleTxt || titleTxt.length < 6) continue;

          let priceTxt = '';
          const priceSelectors = [
            '.a-price:not([data-a-strike="true"]) .a-offscreen',
            '[data-a-color="price"] .a-offscreen',
            '.a-price .a-offscreen',
            '.s-item__price',
            '[data-testid*="price" i]',
            '[class*="price" i]',
          ];
          for (let pi = 0; pi < priceSelectors.length && !priceTxt; pi++) {
            const pEls = card.querySelectorAll(priceSelectors[pi]);
            for (let pj = 0; pj < pEls.length && pj < 6; pj++) {
              const pEl = pEls[pj] as HTMLElement;
              if (pEl.getAttribute('data-a-strike') === 'true' || pEl.closest('[data-a-strike="true"], .a-text-price')) continue;
              const pMatch = (pEl.textContent || '').replace(/\s+/g, ' ').match(/[$£€₹]\s?\d[\d,]*(?:\.\d{2})?/);
              if (pMatch) {
                priceTxt = pMatch[0].replace(/\s+/g, '');
                break;
              }
            }
          }
          if (!priceTxt) {
            const cardPriceMatch = (card.textContent || '').replace(/\s+/g, ' ').match(/[$£€₹]\s?\d[\d,]*(?:\.\d{2})?/);
            if (cardPriceMatch) priceTxt = cardPriceMatch[0].replace(/\s+/g, '');
          }

          let ratingTxt = '';
          const starEl = card.querySelector('[aria-label*="out of 5" i], [aria-label*="stars" i], .a-icon-alt') as HTMLElement | null;
          const starSource = (starEl?.getAttribute('aria-label') || starEl?.textContent || card.textContent || '').replace(/\s+/g, ' ');
          const starMatch =
            starSource.match(/\b(\d(?:\.\d)?)\s*out of\s*5(?:\s*stars?)?\b/i) ||
            starSource.match(/\b(\d\.\d)\s*(?:★|stars?)\b/i);
          if (starMatch) {
            ratingTxt = `${starMatch[1]}★`;
            const revEl = card.querySelector('a[href*="customerReviews"], [aria-label*="ratings" i], .s-underline-text') as HTMLElement | null;
            const revSource = revEl ? (revEl.getAttribute('aria-label') || revEl.textContent || '') : '';
            const revMatch = revSource.replace(/\s+/g, ' ').match(/\(?([\d,]{1,8}(?:\.\d+)?[kKmM]?)\)?/);
            if (revMatch) {
              ratingTxt += ` (${revMatch[1]})`;
            }
          }

          if (!priceTxt && !ratingTxt && amzCards.length === 0) continue;

          seenCatKeys.add(dedupKey);
          if (catUrl.startsWith('http') && !seenCollectedHrefs.has(catUrl)) {
            seenCollectedHrefs.add(catUrl);
            collectedHrefs.push(catUrl);
          }
          if (rawHref && rawHref.startsWith('http') && !seenCollectedHrefs.has(rawHref)) {
            seenCollectedHrefs.add(rawHref);
            collectedHrefs.push(rawHref);
          }
          rawSearchCatalog.push({
            title: titleTxt,
            ...(priceTxt ? { price: priceTxt } : {}),
            ...(ratingTxt ? { rating: ratingTxt } : {}),
            ...(isSponsored ? { sponsored: true } : {}),
            url: catUrl,
            ...(rawHref && rawHref !== catUrl ? { rawHref } : {}),
          });
        }
      }
    }
  }

  const extraHrefs: string[] = [];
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
    rectReads: walkCtx.rectReads,
  };
  fn._ctx = null;

  return {
    title: fn.sanitize(document.title || '', 70),
    entries,
    ...(groupTable.length > 0 ? { groupTable } : {}),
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
    collectedHrefs: extraHrefs,
    ...(rawSearchCatalog.length >= 3 ? { rawSearchCatalog } : {}),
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
      canScrollDown,
    },
    scrollablePanes: cleanPanes,
    suspectedClosedShadow,
    uniqueIconSvgs,
    stats: walkStats,
  };
}
