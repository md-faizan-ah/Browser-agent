import type { Frame } from 'patchright';
import type { SearchCatalogItem, UiProfile } from '../../src/types/browser.ts';
import type { UiClassifierSignals } from '../uiClassifier.ts';
import type { FocusedElementInfo, RealBrowserState, ScrollablePaneInfo } from '../types.ts';

export interface VtrRenderResult {
  title: string;
  accessibilityTree: string;
  searchCatalog?: SearchCatalogItem[];
  elementCount: number;
  offscreenElements: {
    aboveCount: number;
    belowCount: number;
    aboveSamples: string[];
    belowSamples: string[];
  };
  hasCanvas: boolean;
  hasWorkspaceCanvas: boolean;
  uiProfile: UiProfile;
  focusedElement: FocusedElementInfo | null;
  quickDomSig: string;
  pageScrollYVal: number;
  scrollProgress: NonNullable<RealBrowserState['scrollProgress']>;
  scrollablePanes: ScrollablePaneInfo[];
  suspectedClosedShadow: boolean;
  timing?: {
    mainMs: number;
    jsMs?: number;
    ipcMs?: number;
    preMs?: number;
    postMs?: number;
    coldInit?: boolean;
    cacheMissReason?: string;
    framesMs: number;
    iconsMs: number;
    composeMs: number;
    iconCount: number;
    childFrameCount: number;
    visited?: number;
    hitTests?: number;
    styleReads?: number;
    rectReads?: number;
  };
}

export interface VtrCacheCheckInput {
  majorEpoch: number;
  scrollY: number;
  elCount: number;
  elDriftLimit: number;
  focusSig: string;
}

export interface VtrCacheHitResult {
  cacheHit: true;
  chkMs: number;
  jsMs?: number;
  preMs?: number;
  postMs?: number;
}

export interface VtrGroupTag {
  id: number;
  kind: string;
  label: string;
  rawTitle?: string;
  collapsible?: boolean;
  baseDepth: number;
}

export interface IconProbeRef {
  hash: string;
  mode: 'name' | 'trailing' | 'badge' | 'input';
}

export interface VtrElEntry {
  kind: 'el';
  depth: number;
  refKey: string;
  role: string;
  name: string;
  value?: string;
  url?: string;
  x: number;
  y: number;
  priority: number;
  isCanvas?: boolean;
  area: number;
  inModal?: boolean;
  inSidebar?: boolean;
  extras: string[];
  iconProbe?: IconProbeRef;
  groupStack?: VtrGroupTag[];
  groupIds?: number[];
  expandedMeta?: {
    controlsIds?: string[];
    rect: { x: number; y: number; w: number; h: number };
  };
}

export interface VtrLineEntry {
  kind: 'line';
  text: string;
  depth?: number;
  isTextLine?: boolean;
  textLen?: number;
  keepGroupAlive?: boolean;
  isHeadingLine?: boolean;
  headingText?: string;
  inlineGroupId?: number;
  rawText?: string;
  groupStack?: VtrGroupTag[];
  groupIds?: number[];
}

export type VtrEntry = VtrElEntry | VtrLineEntry;

export interface RawPaneInfo {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scrollY: number;
  maxScrollY: number;
  scrollHeight: number;
  clientHeight: number;
  percent: number;
  canScrollUp: boolean;
  canScrollDown: boolean;
  inModal: boolean;
  inIframe: boolean;
  area: number;
}

export interface VtrFrameEvalParams {
  offX: number;
  offY: number;
  vw: number;
  vh: number;
  isMain: boolean;
  includeProse: boolean;
  iconCacheEpoch?: number;
  includeAllIconSvgs?: boolean;
}

export interface VtrFrameEvalResult {
  title: string;
  entries: VtrEntry[];
  groupTable?: VtrGroupTag[];
  emittedInteractive: number;
  offscreenAboveCount: number;
  offscreenBelowCount: number;
  offscreenAboveSamples: string[];
  offscreenBelowSamples: string[];
  hasCanvas: boolean;
  hasWorkspaceCanvas: boolean;
  uiSignals: UiClassifierSignals;
  collectedHrefs: string[];
  rawSearchCatalog?: Array<{
    title: string;
    price?: string;
    rating?: string;
    sponsored?: boolean;
    url: string;
    rawHref?: string;
  }>;
  visibleIframeCount: number;
  focusedElement: FocusedElementInfo | null;
  quickDomSig: string;
  pageScrollY: number;
  emittedProseChars: number;
  aboveTextChars: number;
  belowTextChars: number;
  belowHeadingSamples: string[];
  scrollProgress: NonNullable<RealBrowserState['scrollProgress']>;
  scrollablePanes: ScrollablePaneInfo[];
  suspectedClosedShadow: boolean;
  uniqueIconSvgs: Array<{ hash: string; svg: string }>;
  stats?: {
    jsMs?: number;
    preMs?: number;
    postMs?: number;
    cacheMissReason?: string;
    coldInit?: boolean;
    visited: number;
    hitTests: number;
    styleReads: number;
    rectReads: number;
  };
}

export interface VtrChildFrameBox {
  x: number;
  y: number;
  width: number;
  height: number;
  visW: number;
  visH: number;
  title: string;
  id?: string;
  name?: string;
  ariaLabel?: string;
  ancestorIds?: string[];
  isFloating?: boolean;
}

export interface VtrChildFrameProbeResult {
  frame: Frame;
  box: VtrChildFrameBox;
  frameRes: VtrFrameEvalResult;
}
