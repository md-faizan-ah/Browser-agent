import type { BrowserContext, Page } from 'patchright';
import type { SearchCatalogItem, UiProfile } from '../src/types/browser.ts';

export interface RealTabInfo {
  id: string;
  title: string;
  url: string;
  isLoading: boolean;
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

export interface ProxyTunnelConfig {
  enabled: boolean;
  server: string;
  username?: string;
  password?: string;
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

export interface RealBrowserState {
  activeTabId: string;
  tabs: RealTabInfo[];
  url: string;
  title: string;
  screenshotBase64: string;
  cleanedHtml?: string;
  accessibilityTree: string;
  scrollProgress?: {
    scrollY: number;
    maxScrollY: number;
    viewportHeight: number;
    percent: number;
    atBottom: boolean;
    scrollableTarget?: 'page' | 'inner_pane' | 'none';
    canScrollUp?: boolean;
    canScrollDown?: boolean;
  };
  scrollablePanes?: ScrollablePaneInfo[];
  lastScrollResult?: {
    moved: boolean;
    deltaY: number;
    targetType: 'page' | 'inner_pane' | 'iframe' | 'wheel' | 'none';
    targetLabel?: string;
    x?: number;
    y?: number;
    error?: string;
  };
  offscreenElements?: {
    aboveCount: number;
    belowCount: number;
    aboveSamples?: string[];
    belowSamples?: string[];
  };
  hasCanvas?: boolean;
  hasWorkspaceCanvas?: boolean;
  uiProfile?: UiProfile;
  searchCatalog?: SearchCatalogItem[];
  elementLinks?: Record<string, string>;
  elementCount: number;
  rawHtmlLength?: number;
  cleanedHtmlLength?: number;
  focusedElement?: FocusedElementInfo | null;
  lastNavigationHttpStatus?: number;
}

export interface AxTargetEntry {
  frame?: any;
  refKey?: string;
  backendDOMNodeId?: number;
  role: string;
  name: string;
  value?: string;
  url?: string;
  frameOffX?: number;
  frameOffY?: number;
  inOverlay?: boolean;
  fallbackPoint?: { x: number; y: number };
  treePath?: string[];
}

export interface StateSnapshotCache {
  state: RealBrowserState;
  capturedAt: number;
  page: Page;
  url: string;
  scrollY: number;
  domSig: string;
  majorEpoch: number;
  elCount: number;
  focusSig: string;
  tabCount: number;
  activeTabId: string;
}

export interface ActiveControlSnapshot {
  value: string;
  isCombobox: boolean;
  isSearchbox: boolean;
  hasOpenListbox: boolean;
  hasActiveOption: boolean;
  optionCount: number;
  optionsSig?: string;
}

export interface ChromiumRuntime {
  context: BrowserContext | null;
  readonly pages: Map<string, Page>;
  activePageId: string;
  isInitializing: boolean;
  tabCounter: number;
  readonly linkMap: Map<string, string>;
  readonly observedUrls: Set<string>;
  readonly lastNavStatusByPage: WeakMap<Page, { url: string; status: number }>;
  readonly axTargetMap: Map<string, AxTargetEntry>;
  readonly cdpSessions: WeakMap<Page, any>;
  readonly pageTitleCache: WeakMap<Page, { url: string; title: string }>;
  readonly pageInFlightRequests: WeakMap<Page, Map<any, number>>;
  readonly stealthAppliedPages: WeakSet<Page>;
  readonly userDataDir: string;
  proxyConfig: ProxyTunnelConfig;
  activeTimezoneId: string;
  readonly resolvedTimezoneCache: Map<string, string>;
  lastStateSnapshot: StateSnapshotCache | null;
  lastPreviewShotAt: number;

  init(): Promise<void>;
  enqueueBrowserOp<T>(fn: () => Promise<T>): Promise<T>;
  invalidateStateCache(): void;
  getActivePage(): Promise<Page>;
  getTabs(activeTitleOverride?: string): Promise<RealTabInfo[]>;
  registerPage(page: Page): string;
  setupPageListeners(page: Page, id: string): void;
  syncPages(): Promise<void>;
  getCDPSession(page: Page, forceNew?: boolean): Promise<any>;
  recordObservedUrl(rawUrl: string): void;
  getStateUnsafe(options?: { skipScreenshot?: boolean }): Promise<RealBrowserState>;
  captureScreenshotPreview(): Promise<{ screenshotBase64: string; url: string; activeTabId: string } | null>;
  ensurePageStealth(page: Page): Promise<void>;
  syncScreencastTarget(): Promise<void>;
  emitScreencastSnapshot(page: Page): Promise<void>;
  broadcastMetaNow(): Promise<void>;
  scheduleBroadcastMeta(): void;
  clearScreencastBuffer(): void;
  resetScreencastState(): void;
  emitAgentPointer?(event: AgentPointerEvent): void;
  fastGotoAndReady(
    page: Page,
    url: string,
    commitTimeoutMs?: number,
    readyWaitCapMs?: number
  ): Promise<void>;
}

export type AgentPointerAction =
  | 'move'
  | 'click'
  | 'dblclick'
  | 'right_click'
  | 'hover'
  | 'drag_start'
  | 'drag_move'
  | 'drag_end';

export interface AgentPointerEvent {
  x: number;
  y: number;
  action: AgentPointerAction;
  ts: number;
}
