export type UiRenderingMode =
  | 'STANDARD_DOM'
  | 'GRID_SPREADSHEET'
  | 'RICH_TEXT_EDITOR'
  | 'SAAS_WORKSPACE'
  | 'SPATIAL_CANVAS_WORKSPACE'
  | 'DATA_VIZ_CANVAS';

export type UiCapability =
  | 'VTR_ENGINE'
  | 'BLOCK_EDITOR'
  | 'PORTAL_OVERLAY'
  | 'GRID_CLIPBOARD'
  | 'DOC_CLIPBOARD'
  | 'SVG_CLIPBOARD'
  | 'CANVAS_VISUAL'
  | 'MACRO';

export interface UiProfile {
  mode: UiRenderingMode;
  confidence: 'high' | 'medium';
  signals: string[];
  capabilities: UiCapability[];
  activeOverlayCount?: number;
  anchors: {
    nameBoxEl?: string;
    formulaBarEl?: string;
    editorEl?: string;
    sidebarEl?: string;
    activeOverlayEl?: string;
    mainCanvasEl?: string;
    mainCanvasRect?: { x: number; y: number; width: number; height: number };
  };
}

export interface UiClassifierSignals {
  canvasCount?: number;
  maxCanvasArea?: number;
  maxCanvasRect?: { x: number; y: number; width: number; height: number } | null;
  canvasCursor?: string;
  largeSvgChartCount?: number;
  gridRoleCount?: number;
  formulaNameHints?: number;
  largestContentEditableArea?: number;
  contentEditableCount?: number;
  blockEditorHints?: number;
  saasViewHints?: number;
  portalOverlayHints?: number;
  sidebarSplitDetected?: boolean;
  richToolbarHints?: number;
  drawingToolHints?: number;
  zoomPercentHints?: number;
  filterControlHints?: number;
}

export interface FocusedElementInfo {
  tagName: string;
  type?: string;
  role?: string;
  ariaExpanded?: string;
  hasPopup?: string;
  placeholder?: string;
  name?: string;
  value?: string;
  isInput: boolean;
}

export interface ScrollProgress {
  scrollY: number;
  maxScrollY: number;
  viewportHeight: number;
  percent: number;
  atBottom: boolean;
  scrollableTarget?: 'page' | 'inner_pane' | 'none';
  canScrollUp?: boolean;
  canScrollDown?: boolean;
}

export interface ScrollablePaneInfo {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scrollY: number;
  maxScrollY: number;
  percent: number;
  canScrollUp: boolean;
  canScrollDown: boolean;
  inModal: boolean;
  inIframe: boolean;
}

export interface SearchCatalogItem {
  index: number;
  title: string;
  price?: string;
  rating?: string;
  sponsored?: boolean;
  url: string;
  elId?: string;
}

// Structural adapter interfaces compatible with Playwright, Patchright, and Puppeteer.
export interface VtrElementHandleLike {
  evaluate<R, Arg = unknown>(pageFunction: (el: any, arg: Arg) => R, arg?: Arg): Promise<R>;
}

export interface VtrFrameLike {
  url(): string;
  isDetached?(): boolean;
  detached?: boolean;
  frameElement(): Promise<VtrElementHandleLike | null>;
  evaluate<R>(pageFunction: string): Promise<R>;
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R, arg: Arg): Promise<R>;
}

export interface VtrPageLike {
  viewportSize?(): { width: number; height: number } | null;
  viewport?(): { width: number; height: number } | null;
  mainFrame(): VtrFrameLike;
  frames(): VtrFrameLike[];
  isClosed(): boolean;
  evaluate?<R, Arg = unknown>(pageFunction: (arg?: Arg) => R, arg?: Arg): Promise<R>;
}

export interface VtrIconInput {
  hash: string;
  svg: string;
}

export interface VtrIconClassification {
  label: string;
  score: number;
  source?: string;
  directional?: boolean;
  isDropdownTrigger?: boolean;
}

export interface VtrIconResolver {
  resolveIcons: (
    svgs: VtrIconInput[],
    options?: { includeAllIcons?: boolean }
  ) => Promise<ReadonlyMap<string, VtrIconClassification>>;
  getCachedIcons?: (hashes: ReadonlySet<string>) => ReadonlyMap<string, VtrIconClassification>;
  getCacheEpoch?: () => number;
}

export interface VtrTarget {
  frame: VtrFrameLike;
  refKey: string;
  role: string;
  name: string;
  value?: string;
  url?: string;
  frameOffX: number;
  frameOffY: number;
  inOverlay: boolean;
  fallbackPoint: { x: number; y: number };
  treePath?: string[];
}

export interface VtrBudgets {
  maxInteractive?: number;
  maxLines?: number;
  maxChars?: number;
}

export interface VtrRenderOptions {
  /** Override viewport dimensions if the page adapter does not expose viewportSize()/viewport(). */
  viewport?: { width: number; height: number };
  /** Optional incremental cache check token from a previous render. */
  cacheCheck?: VtrCacheCheckInput;
  /** Optional SVG icon resolver plugin (keeps heavy SVG/ML libraries out of core). */
  iconResolver?: VtrIconResolver;
  /** When true, forwards all unique inline SVGs to iconResolver (bypassing cache shortcuts). */
  includeAllIcons?: boolean;
  /** Override default VTR output budgets. */
  budgets?: VtrBudgets;
}

export interface VtrRenderResult {
  title: string;
  /** Rendered viewport representation as compact indented text with [el-X] handles. */
  text: string;
  /** Map from [el-X] handle ID to target metadata (frame, refKey, coords, role, name, url). */
  targets: Map<string, VtrTarget>;
  /** Map from [el-X] handle ID to resolved absolute HTTP(S) URL. */
  links: Map<string, string>;
  /** Deduplicated normalized URLs observed in this viewport (useful for URL provenance checks). */
  observedUrls: string[];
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
  scrollY: number;
  scrollProgress: ScrollProgress;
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
  checkMs: number;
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
  scrollProgress: ScrollProgress;
  scrollablePanes: ScrollablePaneInfo[];
  suspectedClosedShadow: boolean;
  uniqueIconSvgs: VtrIconInput[];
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
  frame: VtrFrameLike;
  box: VtrChildFrameBox;
  frameRes: VtrFrameEvalResult;
}
