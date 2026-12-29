import { VTR_BROWSER_SCRIPT } from './generated/browserRuntime';
import { classifyUiProfile } from './uiClassifier';
import { formatPromptUrl, normalizeUrlForProvenance, recordObservedUrl, waitForDomReady } from './utils';
import {
  appendVtrFrameEntries,
  createVtrComposerState,
  resolveVtrBudgets,
  VTR_BUDGETS,
} from './vtrComposer';
import {
  evalVtrFrame,
  evalVtrMainOrCacheHit,
  markVtrFrameCold,
  probeVtrChildFrames,
  VTR_HELPERS_VERSION,
} from './vtrFrameProber';
import type {
  ScrollablePaneInfo,
  ScrollProgress,
  SearchCatalogItem,
  VtrCacheHitResult,
  VtrFrameEvalResult,
  VtrIconClassification,
  VtrIconInput,
  VtrPageLike,
  VtrRenderOptions,
  VtrRenderResult,
} from './types';

export {
  classifyUiProfile,
  markVtrFrameCold,
  VTR_BUDGETS,
  VTR_HELPERS_VERSION,
  VTR_BROWSER_SCRIPT,
};

export function getVtrBrowserScript(): string {
  return VTR_BROWSER_SCRIPT;
}

export type {
  FocusedElementInfo,
  ScrollablePaneInfo,
  ScrollProgress,
  SearchCatalogItem,
  UiCapability,
  UiClassifierSignals,
  UiProfile,
  UiRenderingMode,
  VtrBudgets,
  VtrCacheCheckInput,
  VtrCacheHitResult,
  VtrElementHandleLike,
  VtrFrameLike,
  VtrIconClassification,
  VtrIconInput,
  VtrIconResolver,
  VtrPageLike,
  VtrRenderOptions,
  VtrRenderResult,
  VtrTarget,
} from './types';

function resolveViewport(page: VtrPageLike, override?: { width: number; height: number }): { width: number; height: number } {
  if (override && override.width > 0 && override.height > 0) {
    return override;
  }
  const vp = typeof page.viewportSize === 'function'
    ? page.viewportSize()
    : typeof page.viewport === 'function'
      ? page.viewport()
      : null;
  if (vp && vp.width > 0 && vp.height > 0) {
    return vp;
  }
  return { width: 1280, height: 800 };
}

async function renderVtrImpl(
  page: VtrPageLike,
  options?: VtrRenderOptions
): Promise<VtrRenderResult | VtrCacheHitResult> {
  const vp = resolveViewport(page, options?.viewport);
  const budgets = resolveVtrBudgets(options?.budgets);
  const iconResolver = options?.iconResolver;
  const iconOpts = {
    ...(typeof iconResolver?.getCacheEpoch === 'function' ? { iconCacheEpoch: iconResolver.getCacheEpoch() } : {}),
    ...(options?.waitForIconClip ? { includeAllIconSvgs: true } : {}),
  };

  const mainFrame = page.mainFrame();
  const tMainStart = performance.now();
  let mainRes: VtrFrameEvalResult | null = null;
  try {
    const evalOut = await evalVtrMainOrCacheHit(mainFrame, vp.width, vp.height, options?.cacheCheck, iconOpts);
    if (evalOut && 'cacheHit' in evalOut && evalOut.cacheHit) {
      return evalOut;
    }
    mainRes = evalOut as VtrFrameEvalResult;
  } catch (err: unknown) {
    const errMsg = String((err as { message?: string })?.message || err || '');
    if (/Execution context was destroyed|Cannot find context|frame was detached/i.test(errMsg) && !page.isClosed()) {
      await waitForDomReady(page, 300).catch(() => {});
      try {
        mainRes = await evalVtrFrame(page.mainFrame(), 0, 0, vp.width, vp.height, true, true, iconOpts);
      } catch {}
    }
  }

  if (
    mainRes &&
    (!Array.isArray(mainRes.entries) || mainRes.entries.length === 0) &&
    /^loading https?:\/\//i.test(String(mainRes.title || '').trim()) &&
    !page.isClosed()
  ) {
    await waitForDomReady(page, 1200).catch(() => {});
    await new Promise((r) => setTimeout(r, 350));
    try {
      const retryRes = await evalVtrFrame(page.mainFrame(), 0, 0, vp.width, vp.height, true, true, iconOpts);
      if (retryRes) mainRes = retryRes;
    } catch {}
  }

  const mainMs = Math.round(performance.now() - tMainStart);

  if (!mainRes) {
    return {
      title: '',
      accessibilityTree: '',
      targets: new Map(),
      links: new Map(),
      observedUrls: [],
      elementCount: 0,
      offscreenElements: { aboveCount: 0, belowCount: 0, aboveSamples: [], belowSamples: [] },
      hasCanvas: false,
      hasWorkspaceCanvas: false,
      uiProfile: {
        mode: 'STANDARD_DOM',
        confidence: 'medium',
        signals: [],
        capabilities: ['VTR_ENGINE'],
        anchors: {},
      },
      focusedElement: null,
      quickDomSig: '',
      pageScrollYVal: 0,
      scrollProgress: {
        scrollY: 0,
        maxScrollY: 0,
        viewportHeight: vp.height,
        percent: 100,
        atBottom: true,
        scrollableTarget: 'none',
        canScrollUp: false,
        canScrollDown: false,
      },
      scrollablePanes: [],
      suspectedClosedShadow: true,
    };
  }

  const treeState = createVtrComposerState(
    Boolean(mainRes.hasCanvas),
    Boolean(mainRes.hasWorkspaceCanvas)
  );

  let offscreenAboveCount = Number(mainRes.offscreenAboveCount || 0);
  let offscreenBelowCount = Number(mainRes.offscreenBelowCount || 0);
  const offscreenAboveSamples: string[] = Array.isArray(mainRes.offscreenAboveSamples)
    ? [...mainRes.offscreenAboveSamples]
    : [];
  const offscreenBelowSamples: string[] = Array.isArray(mainRes.offscreenBelowSamples)
    ? [...mainRes.offscreenBelowSamples]
    : [];
  let aboveTextChars = Number(mainRes.aboveTextChars || 0);
  let belowTextChars = Number(mainRes.belowTextChars || 0);
  const belowHeadingSamples: string[] = Array.isArray(mainRes.belowHeadingSamples)
    ? [...mainRes.belowHeadingSamples]
    : [];

  const scrollablePanes: ScrollablePaneInfo[] = Array.isArray(mainRes.scrollablePanes)
    ? [...mainRes.scrollablePanes]
    : [];
  let scrollProgress: ScrollProgress = mainRes.scrollProgress;

  const tFramesStart = performance.now();
  const childResults = Number(mainRes.visibleIframeCount || 0) > 0
    ? await probeVtrChildFrames(page, vp, iconOpts)
    : [];
  const framesMs = Math.round(performance.now() - tFramesStart);

  const hydrateFrameGroups = (frameRes: VtrFrameEvalResult | null | undefined) => {
    const table = frameRes?.groupTable;
    if (!frameRes || !Array.isArray(table) || table.length === 0 || !Array.isArray(frameRes.entries)) return;
    for (const ent of frameRes.entries) {
      if (Array.isArray(ent.groupIds) && ent.groupIds.length > 0 && !ent.groupStack) {
        ent.groupStack = ent.groupIds.map((idx) => table[idx]).filter(Boolean);
      }
    }
  };
  hydrateFrameGroups(mainRes);
  for (const item of childResults) {
    if (item) hydrateFrameGroups(item.frameRes);
  }

  const tIconsStart = performance.now();
  const allIconSvgs: VtrIconInput[] = [];
  const allEntryIconHashes = new Set<string>();
  const collectFrameIconHashes = (frameRes: VtrFrameEvalResult | null | undefined) => {
    if (!frameRes || !Array.isArray(frameRes.entries)) return;
    for (const ent of frameRes.entries) {
      if (ent.kind === 'el' && ent.iconProbe?.hash) {
        allEntryIconHashes.add(ent.iconProbe.hash);
      }
    }
  };
  collectFrameIconHashes(mainRes);
  if (Array.isArray(mainRes.uniqueIconSvgs)) {
    for (const ic of mainRes.uniqueIconSvgs) allIconSvgs.push(ic);
  }
  for (const item of childResults) {
    if (item) {
      collectFrameIconHashes(item.frameRes);
      if (Array.isArray(item.frameRes?.uniqueIconSvgs)) {
        for (const ic of item.frameRes.uniqueIconSvgs) allIconSvgs.push(ic);
      }
    }
  }

  const iconMatches = new Map<string, VtrIconClassification>();
  if (iconResolver) {
    if (allEntryIconHashes.size > 0 && typeof iconResolver.getCachedIcons === 'function') {
      const cached = iconResolver.getCachedIcons(allEntryIconHashes);
      for (const [k, v] of cached.entries()) {
        iconMatches.set(k, v);
      }
    }
    if (allIconSvgs.length > 0) {
      const freshMatches = await iconResolver.resolveIcons(allIconSvgs, {
        waitForIconClip: Boolean(options?.waitForIconClip),
      });
      for (const [k, v] of freshMatches.entries()) {
        iconMatches.set(k, v);
      }
    }
  }
  const iconsMs = Math.round(performance.now() - tIconsStart);
  const tComposeStart = performance.now();

  const expandedTriggers = (mainRes.entries || []).filter(
    (e): e is Extract<(typeof mainRes.entries)[number], { kind: 'el' }> => e.kind === 'el' && Boolean(e.expandedMeta)
  );
  const splicedChildrenByTriggerRef = new Map<
    string,
    Array<{
      frame: typeof mainFrame;
      offX: number;
      offY: number;
      header: string;
      entries: NonNullable<typeof mainRes.entries>;
    }>
  >();
  const remainingChildResults: typeof childResults = [];

  for (const item of childResults) {
    if (!item) continue;
    const { frame, box, frameRes } = item;
    const hasContent =
      Array.isArray(frameRes.entries) &&
      frameRes.entries.some(
        (e) =>
          e.kind === 'el' ||
          e.isTextLine ||
          (e.kind === 'line' && !String(e.text || '').startsWith('open_overlay'))
      );

    let matchedTriggerRef: string | null = null;
    if (hasContent && expandedTriggers.length > 0) {
      const frameIds = new Set<string>(
        [box.id || '', box.name || '', ...(Array.isArray(box.ancestorIds) ? box.ancestorIds : [])].filter(Boolean)
      );
      const normFrameLabel = String(box.title || box.ariaLabel || frameRes.title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      const normFrameName = String(box.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      let bestScore = 0;

      for (const trig of expandedTriggers) {
        const meta = trig.expandedMeta!;
        let score = 0;
        if (meta.controlsIds && meta.controlsIds.some((cid) => frameIds.has(cid))) {
          score = 1000;
        } else {
          const normTrigName = String(trig.name || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
          if (normTrigName.length >= 3 && normFrameLabel.length >= 3) {
            if (normTrigName === normFrameLabel) score = 600;
            else if (normFrameLabel.includes(normTrigName) || normTrigName.includes(normFrameLabel)) score = 450;
          }
          if (score === 0 && normFrameName.length >= 4 && normTrigName.length >= 4) {
            const trigTokens = normTrigName.split(' ');
            if (trigTokens.includes(normFrameName)) score = 420;
          }
        }
        const isFullViewportFrame = box.width >= vp.width * 0.88 && box.height >= vp.height * 0.88;
        if (score === 0 && box.isFloating && !isFullViewportFrame) {
          if (expandedTriggers.length === 1) {
            score = 300;
          } else {
            const tr = meta.rect;
            const dx = Math.max(0, tr.x - (box.x + box.width), box.x - (tr.x + tr.w));
            const dy = Math.max(0, box.y - (tr.y + tr.h), tr.y - (box.y + box.height));
            if (dx <= 260 && dy <= 160) {
              score = Math.max(100, 260 - Math.round((dx + dy) / 3));
            }
          }
        }
        if (score > bestScore) {
          bestScore = score;
          matchedTriggerRef = trig.refKey;
        }
      }
    }

    if (matchedTriggerRef && hasContent) {
      const fTitle = (box.title || frameRes.title || '').replace(/"/g, "'").trim().slice(0, 70);
      const header = `iframe${fTitle ? ` "${fTitle}"` : ''}`;
      const existingList = splicedChildrenByTriggerRef.get(matchedTriggerRef) || [];
      existingList.push({
        frame,
        offX: box.x,
        offY: box.y,
        header,
        entries: frameRes.entries,
      });
      splicedChildrenByTriggerRef.set(matchedTriggerRef, existingList);
    } else {
      remainingChildResults.push(item);
    }
  }

  appendVtrFrameEntries({
    state: treeState,
    budgets,
    iconMatches,
    frame: mainFrame,
    offX: 0,
    offY: 0,
    rawEntries: mainRes.entries || [],
    baseIndent: 0,
    splicedChildrenByTriggerRef,
  });
  if (Array.isArray(mainRes.collectedHrefs)) {
    for (const h of mainRes.collectedHrefs) recordObservedUrl(treeState.observedUrlSet, h);
  }

  for (const item of remainingChildResults) {
    if (!item) continue;
    const { frame, box, frameRes } = item;
    const hasContent =
      Array.isArray(frameRes.entries) &&
      frameRes.entries.some(
        (e) =>
          e.kind === 'el' ||
          e.isTextLine ||
          (e.kind === 'line' && !String(e.text || '').startsWith('open_overlay'))
      );
    if (hasContent && treeState.lines.length < budgets.MAX_LINES && treeState.totalChars < budgets.MAX_CHARS) {
      const fTitle = (box.title || frameRes.title || '').replace(/"/g, "'").trim().slice(0, 70);
      const header = `iframe${fTitle ? ` "${fTitle}"` : ''}`;
      if (treeState.totalChars + header.length + 1 <= budgets.MAX_CHARS) {
        treeState.lines.push(header);
        treeState.totalChars += header.length + 1;
        appendVtrFrameEntries({
          state: treeState,
          budgets,
          iconMatches,
          frame,
          offX: box.x,
          offY: box.y,
          rawEntries: frameRes.entries,
          baseIndent: 1,
        });
      }
    }
  }

  for (const item of childResults) {
    if (!item) continue;
    const { box, frameRes } = item;
    if (frameRes.hasCanvas) treeState.hasCanvas = true;
    if (frameRes.hasWorkspaceCanvas) treeState.hasWorkspaceCanvas = true;
    if (Array.isArray(frameRes.collectedHrefs)) {
      for (const h of frameRes.collectedHrefs) recordObservedUrl(treeState.observedUrlSet, h);
    }
    offscreenAboveCount += Number(frameRes.offscreenAboveCount || 0);
    offscreenBelowCount += Number(frameRes.offscreenBelowCount || 0);
    aboveTextChars += Number(frameRes.aboveTextChars || 0);
    belowTextChars += Number(frameRes.belowTextChars || 0);
    if (Array.isArray(frameRes.belowHeadingSamples)) {
      for (const bh of frameRes.belowHeadingSamples) {
        if (belowHeadingSamples.length < 5 && !belowHeadingSamples.includes(bh)) {
          belowHeadingSamples.push(bh);
        }
      }
    }
    if (Array.isArray(frameRes.scrollablePanes)) {
      for (const fp of frameRes.scrollablePanes) {
        if (scrollablePanes.length < 8) scrollablePanes.push(fp);
      }
    }
    if (scrollablePanes.length < 8 && box.width >= 110 && box.height >= 75) {
      const alreadyHasIframePane = scrollablePanes.some(
        (p) => p.inIframe && Math.abs(p.x - (box.x + box.width / 2)) < 40
      );
      if (!alreadyHasIframePane && frameRes.scrollProgress?.maxScrollY > 15) {
        const sp = frameRes.scrollProgress;
        scrollablePanes.push({
          label: (box.title || frameRes.title || 'Iframe pane').slice(0, 42),
          x: Math.round(box.x + box.width / 2),
          y: Math.round(box.y + box.height / 2),
          width: box.width,
          height: box.height,
          scrollY: sp.scrollY,
          maxScrollY: sp.maxScrollY,
          percent: sp.percent,
          canScrollUp: Boolean(sp.canScrollUp),
          canScrollDown: Boolean(sp.canScrollDown),
          inModal: false,
          inIframe: true,
        });
      }
    }
  }

  if (scrollProgress.scrollableTarget === 'none' && scrollablePanes.length > 0) {
    const firstScrollable = scrollablePanes.find((p) => p.maxScrollY > 15);
    if (firstScrollable) {
      scrollProgress = {
        scrollY: firstScrollable.scrollY,
        maxScrollY: firstScrollable.maxScrollY,
        viewportHeight: firstScrollable.height,
        percent: firstScrollable.percent,
        atBottom: !firstScrollable.canScrollDown,
        scrollableTarget: 'inner_pane',
        canScrollUp: firstScrollable.canScrollUp,
        canScrollDown: firstScrollable.canScrollDown,
      };
    }
  }

  for (const dh of treeState.droppedHeadingSamples) {
    if (belowHeadingSamples.length >= 5) break;
    if (dh && !belowHeadingSamples.includes(dh)) {
      belowHeadingSamples.push(dh);
    }
  }
  const totalBelowTextChars = belowTextChars + treeState.droppedProseChars;
  if (aboveTextChars >= 120 && treeState.totalChars + 70 <= budgets.MAX_CHARS) {
    const aboveMarker = `[above viewport: ~${aboveTextChars} chars scrolled past]`;
    treeState.lines.unshift(aboveMarker);
    treeState.totalChars += aboveMarker.length + 1;
  }
  if ((totalBelowTextChars >= 120 || belowHeadingSamples.length > 0) && treeState.totalChars + 220 <= budgets.MAX_CHARS) {
    const headingNote = belowHeadingSamples.length > 0 ? ` | upcoming headings: ${belowHeadingSamples.join(' | ')}` : '';
    const charNote = totalBelowTextChars > 0 ? `~${totalBelowTextChars} more chars` : 'more content below';
    const belowMarker = `[below viewport: ${charNote}${headingNote} — scroll down to read]`;
    treeState.lines.push(belowMarker);
    treeState.totalChars += belowMarker.length + 1;
  }

  const suspectedClosedShadow =
    Boolean(mainRes.suspectedClosedShadow) &&
    treeState.interactiveCounter === 0 &&
    treeState.totalEmittedProseChars < 40;

  const uiProfile = classifyUiProfile({
    signals: { ...(mainRes.uiSignals || {}) },
    viewport: vp,
    hasCanvas: treeState.hasCanvas,
    hasWorkspaceCanvas: treeState.hasWorkspaceCanvas,
    targets: treeState.targets,
    firstModalElId: treeState.firstModalElId,
    firstSidebarElId: treeState.firstSidebarElId,
  });

  let searchCatalog: SearchCatalogItem[] | undefined;
  if (Array.isArray(mainRes.rawSearchCatalog) && mainRes.rawSearchCatalog.length >= 3) {
    const linkByNormUrl = new Map<string, string>();
    for (const [elId, href] of treeState.links.entries()) {
      const n1 = normalizeUrlForProvenance(href, false);
      const n2 = normalizeUrlForProvenance(href, true);
      if (n1 && !linkByNormUrl.has(n1)) linkByNormUrl.set(n1, elId);
      if (n2 && !linkByNormUrl.has(n2)) linkByNormUrl.set(n2, elId);
    }
    searchCatalog = mainRes.rawSearchCatalog.map((item, idx) => {
      const cleanUrl = formatPromptUrl(item.url, 180);
      recordObservedUrl(treeState.observedUrlSet, item.url);
      if (cleanUrl && cleanUrl !== item.url) recordObservedUrl(treeState.observedUrlSet, cleanUrl);
      if (item.rawHref) recordObservedUrl(treeState.observedUrlSet, item.rawHref);
      const nUrl = normalizeUrlForProvenance(item.url, true);
      const nRaw = item.rawHref ? normalizeUrlForProvenance(item.rawHref, true) : null;
      const matchedElId = (nUrl && linkByNormUrl.get(nUrl)) || (nRaw && linkByNormUrl.get(nRaw)) || undefined;
      return {
        index: idx + 1,
        title: item.title,
        ...(item.price ? { price: item.price } : {}),
        ...(item.rating ? { rating: item.rating } : {}),
        ...(item.sponsored ? { sponsored: true } : {}),
        url: cleanUrl || item.url,
        ...(matchedElId ? { elId: matchedElId } : {}),
      };
    });
  }

  return {
    title: String(mainRes.title || ''),
    accessibilityTree: treeState.lines.join('\n'),
    targets: treeState.targets,
    links: treeState.links,
    observedUrls: Array.from(treeState.observedUrlSet),
    ...(searchCatalog && searchCatalog.length > 0 ? { searchCatalog } : {}),
    elementCount: treeState.interactiveCounter,
    offscreenElements: {
      aboveCount: offscreenAboveCount,
      belowCount: offscreenBelowCount,
      aboveSamples: offscreenAboveSamples,
      belowSamples: offscreenBelowSamples,
    },
    hasCanvas: treeState.hasCanvas,
    hasWorkspaceCanvas: treeState.hasWorkspaceCanvas,
    uiProfile,
    focusedElement: mainRes.focusedElement || null,
    quickDomSig: mainRes.quickDomSig || '',
    pageScrollYVal: Number(mainRes.pageScrollY || 0),
    scrollProgress,
    scrollablePanes,
    suspectedClosedShadow,
    timing: {
      mainMs,
      ...(typeof mainRes.stats?.jsMs === 'number'
        ? {
            jsMs: mainRes.stats.jsMs,
            ipcMs: Math.max(0, mainMs - mainRes.stats.jsMs),
          }
        : {}),
      ...(typeof mainRes.stats?.preMs === 'number' ? { preMs: mainRes.stats.preMs } : {}),
      ...(typeof mainRes.stats?.postMs === 'number' ? { postMs: mainRes.stats.postMs } : {}),
      ...(mainRes.stats?.cacheMissReason ? { cacheMissReason: mainRes.stats.cacheMissReason } : {}),
      ...(mainRes.stats?.coldInit ? { coldInit: true } : {}),
      framesMs,
      iconsMs,
      composeMs: Math.round(performance.now() - tComposeStart),
      iconCount: allIconSvgs.length,
      childFrameCount: childResults.length,
      ...(mainRes.stats
        ? {
            visited: mainRes.stats.visited,
            hitTests: mainRes.stats.hitTests,
            styleReads: mainRes.stats.styleReads,
            rectReads: mainRes.stats.rectReads,
          }
        : {}),
    },
  };
}

export async function renderVtr(
  page: VtrPageLike,
  options?: Omit<VtrRenderOptions, 'cacheCheck'>
): Promise<VtrRenderResult> {
  return (await renderVtrImpl(page, options)) as VtrRenderResult;
}

export async function renderVtrOrCacheHit(
  page: VtrPageLike,
  options?: VtrRenderOptions
): Promise<VtrRenderResult | VtrCacheHitResult> {
  return renderVtrImpl(page, options);
}
