import type {
  VtrBudgets,
  VtrEntry,
  VtrFrameLike,
  VtrGroupTag,
  VtrIconClassification,
  VtrTarget,
} from './types';
import { recordObservedUrl } from './utils';

export const VTR_BUDGETS = {
  MAX_INTERACTIVE: 320,
  MAX_LINES: 450,
  MAX_CHARS: 28000,
} as const;

export interface ResolvedVtrBudgets {
  MAX_INTERACTIVE: number;
  MAX_LINES: number;
  MAX_CHARS: number;
}

export function resolveVtrBudgets(overrides?: VtrBudgets): ResolvedVtrBudgets {
  return {
    MAX_INTERACTIVE: overrides?.maxInteractive ?? VTR_BUDGETS.MAX_INTERACTIVE,
    MAX_LINES: overrides?.maxLines ?? VTR_BUDGETS.MAX_LINES,
    MAX_CHARS: overrides?.maxChars ?? VTR_BUDGETS.MAX_CHARS,
  };
}

export interface VtrComposerState {
  lines: string[];
  totalChars: number;
  interactiveCounter: number;
  hasCanvas: boolean;
  hasWorkspaceCanvas: boolean;
  totalEmittedProseChars: number;
  droppedProseChars: number;
  droppedHeadingSamples: string[];
  firstModalElId?: string;
  firstSidebarElId?: string;
  targets: Map<string, VtrTarget>;
  links: Map<string, string>;
  observedUrlSet: Set<string>;
}

export function createVtrComposerState(
  hasCanvas: boolean,
  hasWorkspaceCanvas: boolean
): VtrComposerState {
  return {
    lines: [],
    totalChars: 0,
    interactiveCounter: 0,
    hasCanvas,
    hasWorkspaceCanvas,
    totalEmittedProseChars: 0,
    droppedProseChars: 0,
    droppedHeadingSamples: [],
    targets: new Map<string, VtrTarget>(),
    links: new Map<string, string>(),
    observedUrlSet: new Set<string>(),
  };
}

export interface VtrSplicedChildFrame {
  frame: VtrFrameLike;
  offX: number;
  offY: number;
  header: string;
  entries: VtrEntry[];
}

export function appendVtrFrameEntries(params: {
  state: VtrComposerState;
  budgets: ResolvedVtrBudgets;
  iconMatches: ReadonlyMap<string, VtrIconClassification>;
  frame: VtrFrameLike;
  offX: number;
  offY: number;
  rawEntries: VtrEntry[];
  baseIndent?: number;
  splicedChildrenByTriggerRef?: ReadonlyMap<string, VtrSplicedChildFrame[]>;
}): void {
  const {
    state,
    budgets,
    iconMatches,
    frame,
    offX,
    offY,
    rawEntries,
    baseIndent = 0,
    splicedChildrenByTriggerRef,
  } = params;
  const { MAX_INTERACTIVE, MAX_LINES, MAX_CHARS } = budgets;

  const flatEntries: Array<{ entry: VtrEntry; frame: VtrFrameLike; offX: number; offY: number }> = [];
  let childNamespaceIdx = 0;
  for (const item of rawEntries) {
    flatEntries.push({ entry: item, frame, offX, offY });
    if (item.kind === 'el' && splicedChildrenByTriggerRef && splicedChildrenByTriggerRef.has(item.refKey)) {
      const childBlocks = splicedChildrenByTriggerRef.get(item.refKey)!;
      const trigDepth = Number(item.depth || 0);
      const trigStack = Array.isArray(item.groupStack) ? item.groupStack : [];
      for (const blk of childBlocks) {
        childNamespaceIdx++;
        const groupIdOffset = childNamespaceIdx * 100000;
        if (blk.header) {
          flatEntries.push({
            entry: {
              kind: 'line',
              text: blk.header,
              depth: Math.min(5, trigDepth + 1),
              keepGroupAlive: true,
              ...(trigStack.length > 0 ? { groupStack: trigStack } : {}),
            },
            frame: blk.frame,
            offX: blk.offX,
            offY: blk.offY,
          });
        }
        const childBaseDepth = Math.min(5, trigDepth + (blk.header ? 2 : 1));
        for (const ce of blk.entries) {
          if (ce.kind === 'line' && String(ce.text || '').startsWith('open_overlay')) continue;
          const ceGroups: VtrGroupTag[] = Array.isArray(ce.groupStack)
            ? ce.groupStack.map((g) => ({
                ...g,
                id: Number(g.id) + groupIdOffset,
                baseDepth: Math.min(5, Number(g.baseDepth || 0) + childBaseDepth),
              }))
            : [];
          const mergedStack = [...trigStack, ...ceGroups];
          flatEntries.push({
            entry: {
              ...ce,
              depth: Math.min(6, Number(ce.depth || 0) + childBaseDepth),
              ...(mergedStack.length > 0 ? { groupStack: mergedStack } : {}),
            },
            frame: blk.frame,
            offX: blk.offX,
            offY: blk.offY,
          });
        }
      }
    }
  }

  let frameElCount = 0;
  for (const wrapped of flatEntries) {
    if (wrapped.entry.kind === 'el') frameElCount++;
  }
  const remainingInteractiveSlots = Math.max(0, MAX_INTERACTIVE - state.interactiveCounter);
  const expectedEls = Math.min(remainingInteractiveSlots, frameElCount);
  const reservedElChars = expectedEls * 115;
  const reservedElLines = expectedEls + 12;
  const proseCharBudget = Math.max(2500, Math.min(12500, MAX_CHARS - state.totalChars - reservedElChars - 600));
  const proseLineBudget = Math.max(30, Math.min(240, MAX_LINES - state.lines.length - reservedElLines - 12));

  let usedProseChars = 0;
  let usedProseLines = 0;
  let proseBudgetExhausted = false;
  let prevTextKey = '';
  const staged: Array<{ entry: VtrEntry; frame: VtrFrameLike; offX: number; offY: number; droppedProse: boolean }> = [];
  for (const wrapped of flatEntries) {
    const item = wrapped.entry;
    if (item.kind === 'line' && item.isTextLine) {
      const tLen = Number(item.textLen || String(item.text || '').length);
      const topGid = Array.isArray(item.groupStack) && item.groupStack.length > 0 ? item.groupStack[item.groupStack.length - 1].id : 0;
      const textKey = `${topGid}:${String(item.text || '').toLowerCase()}`;
      if (textKey === prevTextKey) continue;
      if (
        proseBudgetExhausted ||
        usedProseChars + String(item.text || '').length + 6 > proseCharBudget ||
        usedProseLines >= proseLineBudget
      ) {
        proseBudgetExhausted = true;
        state.droppedProseChars += tLen;
        staged.push({ entry: item, frame: wrapped.frame, offX: wrapped.offX, offY: wrapped.offY, droppedProse: true });
        continue;
      }
      prevTextKey = textKey;
      usedProseChars += String(item.text || '').length + 6;
      usedProseLines++;
      staged.push({ entry: item, frame: wrapped.frame, offX: wrapped.offX, offY: wrapped.offY, droppedProse: false });
    } else {
      if (item.kind === 'line') prevTextKey = '';
      staged.push({ entry: item, frame: wrapped.frame, offX: wrapped.offX, offY: wrapped.offY, droppedProse: false });
    }
  }

  const dropMask = staged.map((s) => s.droppedProse);
  if (state.droppedProseChars > 0) {
    const droppedHeadingsRev: string[] = [];
    for (let i = staged.length - 1; i >= 0; i--) {
      const sEntry = staged[i].entry;
      if (dropMask[i] || sEntry.kind !== 'line' || !sEntry.isHeadingLine) continue;
      let sawDroppedInSection = false;
      let hasLiveBody = false;
      for (let k = i + 1; k < staged.length; k++) {
        if (dropMask[k]) {
          sawDroppedInSection = true;
          continue;
        }
        const nextEnt = staged[k].entry;
        if (nextEnt.kind === 'el' || (nextEnt.kind === 'line' && nextEnt.isTextLine)) {
          hasLiveBody = true;
          break;
        }
        if (nextEnt.kind === 'line' && nextEnt.isHeadingLine) {
          break;
        }
      }
      if (sawDroppedInSection && !hasLiveBody) {
        dropMask[i] = true;
        const hSample = String(sEntry.headingText || '').trim().slice(0, 55);
        if (hSample) droppedHeadingsRev.push(hSample);
      }
    }
    for (let ri = droppedHeadingsRev.length - 1; ri >= 0 && state.droppedHeadingSamples.length < 5; ri--) {
      const hs = droppedHeadingsRev[ri];
      if (!state.droppedHeadingSamples.includes(hs)) {
        state.droppedHeadingSamples.push(hs);
      }
    }
  }

  const wrappedEntries: Array<{ entry: VtrEntry; frame: VtrFrameLike; offX: number; offY: number }> = [];
  for (let si = 0; si < staged.length; si++) {
    if (!dropMask[si]) {
      wrappedEntries.push({
        entry: staged[si].entry,
        frame: staged[si].frame,
        offX: staged[si].offX,
        offY: staged[si].offY,
      });
    }
  }

  const groupsWithContent = new Set<number>();
  const directItemCount = new Map<number, number>();
  const childGroupMap = new Map<number, Set<number>>();
  for (const wrapped of wrappedEntries) {
    const item = wrapped.entry;
    const isAliveLine = item.kind === 'line' && (item.keepGroupAlive || item.isTextLine);
    if ((item.kind !== 'el' && !isAliveLine) || !Array.isArray(item.groupStack) || item.groupStack.length === 0) {
      continue;
    }
    const gs = item.groupStack;
    const topId = gs[gs.length - 1].id;
    if (item.kind === 'el' || (item.kind === 'line' && item.isTextLine)) {
      directItemCount.set(topId, (directItemCount.get(topId) || 0) + 1);
    }
    for (let gi = 0; gi < gs.length; gi++) {
      groupsWithContent.add(gs[gi].id);
      if (gi > 0) {
        let kids = childGroupMap.get(gs[gi - 1].id);
        if (!kids) {
          kids = new Set<number>();
          childGroupMap.set(gs[gi - 1].id, kids);
        }
        kids.add(gs[gi].id);
      }
    }
  }

  const collapsedGroupIds = new Set<number>();
  for (const wrapped of wrappedEntries) {
    const item = wrapped.entry;
    if (!Array.isArray(item.groupStack)) continue;
    for (const g of item.groupStack) {
      if (
        g.collapsible &&
        (directItemCount.get(g.id) || 0) === 0 &&
        (childGroupMap.get(g.id)?.size || 0) <= 1
      ) {
        collapsedGroupIds.add(g.id);
      }
    }
  }

  const getEffectiveStack = (rawStack: VtrGroupTag[] | undefined): VtrGroupTag[] => {
    if (!Array.isArray(rawStack) || rawStack.length === 0) return [];
    const filtered = rawStack.filter((g) => groupsWithContent.has(g.id) && !collapsedGroupIds.has(g.id));
    if (filtered.length <= 5) return filtered;
    return [filtered[0], ...filtered.slice(-4)];
  };

  let activeStack: VtrGroupTag[] = [];

  const pushGroupLine = (line: string) => {
    if (state.lines.length >= MAX_LINES || state.totalChars + line.length + 1 > MAX_CHARS) return false;
    state.lines.push(line);
    state.totalChars += line.length + 1;
    return true;
  };

  const syncGroupStack = (nextStack: VtrGroupTag[]) => {
    let lca = 0;
    while (lca < activeStack.length && lca < nextStack.length && activeStack[lca].id === nextStack[lca].id) {
      lca++;
    }
    for (let k = lca; k < nextStack.length; k++) {
      const g = nextStack[k];
      const gIndent = '  '.repeat(Math.min(baseIndent + Number(g.baseDepth || 0) + k, 6));
      pushGroupLine(`${gIndent}${g.label}`);
    }
    activeStack = nextStack;
  };

  for (const wrapped of wrappedEntries) {
    const item = wrapped.entry;
    const itemFrame = wrapped.frame;
    const itemOffX = wrapped.offX;
    const itemOffY = wrapped.offY;
    if (state.lines.length >= MAX_LINES || state.totalChars >= MAX_CHARS) break;
    const effStack = getEffectiveStack(item.groupStack);

    if (item.kind === 'line') {
      syncGroupStack(effStack);
      const lineDepth = Math.min(baseIndent + Number(item.depth || 0) + effStack.length, 6);
      const line = `${'  '.repeat(lineDepth)}${item.text}`;
      if (state.totalChars + line.length + 1 > MAX_CHARS) break;
      state.lines.push(line);
      state.totalChars += line.length + 1;
      if (item.isTextLine) {
        state.totalEmittedProseChars += Number(item.textLen || String(item.text || '').length);
      }
      continue;
    }
    if (state.interactiveCounter >= MAX_INTERACTIVE) continue;
    syncGroupStack(effStack);

    const id = `el-${++state.interactiveCounter}`;
    if (!state.firstModalElId && item.inModal) state.firstModalElId = id;
    if (!state.firstSidebarElId && item.inSidebar) state.firstSidebarElId = id;

    let resolvedRole: string = item.role;
    let resolvedName: string = item.name;
    const resolvedExtras: string[] = Array.isArray(item.extras) ? [...item.extras] : [];
    if (item.iconProbe?.hash) {
      const iconMatch = iconMatches.get(item.iconProbe.hash);
      if (iconMatch && iconMatch.label) {
        if (item.iconProbe.mode === 'name') {
          resolvedName = iconMatch.label;
        } else if (item.iconProbe.mode === 'trailing' && iconMatch.isDropdownTrigger) {
          if (!resolvedExtras.includes('dropdown')) {
            resolvedExtras.push('dropdown');
          }
        } else if (
          (item.iconProbe.mode === 'trailing' || item.iconProbe.mode === 'badge') &&
          !iconMatch.directional
        ) {
          const lblLow = iconMatch.label.toLowerCase();
          const nameLow = resolvedName.toLowerCase();
          const isNumericOrTiny = /^\d/.test(resolvedName) || resolvedName.length <= 3;
          const isHighConf = iconMatch.score >= 0.94;
          const isShortOrNumeric = isNumericOrTiny || (resolvedName.length <= 16 && isHighConf);
          if (isShortOrNumeric && !nameLow.includes(lblLow)) {
            resolvedExtras.push(`icon: ${iconMatch.label}`);
          }
        } else if (item.iconProbe.mode === 'input' && !iconMatch.directional) {
          const lblLow = iconMatch.label.toLowerCase();
          if (lblLow === 'search' && resolvedRole === 'textbox') {
            resolvedRole = 'searchbox';
          }
          if (!resolvedName.toLowerCase().includes(lblLow)) {
            resolvedExtras.push(`icon: ${iconMatch.label}`);
          }
        }
      }
    }

    const treePath = effStack.length > 0 ? effStack.map((g) => String(g.label)) : undefined;
    state.targets.set(id, {
      frame: itemFrame,
      refKey: item.refKey,
      role: resolvedRole,
      name: resolvedName,
      value: item.value,
      url: item.url,
      frameOffX: itemOffX,
      frameOffY: itemOffY,
      inOverlay: Boolean(item.inModal),
      fallbackPoint: { x: item.x, y: item.y },
      ...(treePath ? { treePath } : {}),
    });
    if (typeof item.url === 'string' && item.url.startsWith('http')) {
      state.links.set(id, item.url);
      recordObservedUrl(state.observedUrlSet, item.url);
    }
    if (item.isCanvas && Number(item.area) >= 1600) state.hasCanvas = true;
    if (item.isCanvas && Number(item.area) >= 90000) state.hasWorkspaceCanvas = true;

    const indent = '  '.repeat(Math.min(baseIndent + Number(item.depth || 0) + effStack.length, 6));
    let line = `${indent}- [${id}] ${resolvedRole} "${resolvedName}"`;
    if (resolvedRole === 'link' && typeof item.url === 'string' && item.url.startsWith('http')) {
      try {
        const host = new URL(item.url).hostname.replace(/^www\./, '');
        if (host) line += ` (-> ${host})`;
      } catch {}
    }
    if (item.value && item.value !== resolvedName) {
      line += ` (value: "${item.value}")`;
    }
    if (resolvedExtras.length > 0) {
      line += ` [${resolvedExtras.join(', ')}]`;
    }
    line += ` @ (${item.x}, ${item.y})`;
    if (state.totalChars + line.length + 1 > MAX_CHARS) break;
    state.lines.push(line);
    state.totalChars += line.length + 1;
  }
}
