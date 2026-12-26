import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'patchright';
import { renderViewportText } from '../chromium/vtrEngine.ts';
import { resolveChromiumExecutablePath } from '../chromium/runtimeUtils.ts';
import type { ChromiumRuntime } from '../chromium/types.ts';

interface AuditTarget {
  id: string;
  category: string;
  name: string;
  url: string;
}

interface MissedControl {
  tag: string;
  role: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  reason: string;
  ariaHidden: boolean;
  disabled: boolean;
  opacity: number;
  pointerEvents: string;
  cursor: string;
  hasSvg: boolean;
}

interface AuditPageResult {
  id: string;
  category: string;
  name: string;
  requestedUrl: string;
  finalUrl: string;
  title: string;
  status: 'OK' | 'BOT_BLOCKED' | 'LOGIN_WALL' | 'BLANK' | 'TIMEOUT' | 'ERROR';
  error?: string;
  httpStatus?: number;
  loadMs: number;
  vtrMs: number;
  jsMs: number;
  visited: number;
  emittedCount: number;
  vtrChars: number;
  vtrLines: number;
  truncated: boolean;
  hasCanvas: boolean;
  hasModal: boolean;
  popoverCount: number;
  suspectedClosedShadow: boolean;
  genericIconCount: number;
  fakeLabelWrapperCount: number;
  duplicateCenterCount: number;
  explicitPaintedTotal: number;
  explicitMatched: number;
  explicitCoveragePct: number | null;
  implicitPointerTotal: number;
  implicitPointerMatched: number;
  dropReasons: Record<string, number>;
  missedControls: MissedControl[];
  screenshotFile?: string;
  vtrText: string;
  timestamp: string;
}

const DEFAULT_TARGETS: AuditTarget[] = [
  // E-commerce (dense grids, filters, sticky navs, icon buttons, modals)
  { id: 'amazon-search-laptop', category: 'E-commerce', name: 'Amazon Search (laptop)', url: 'https://www.amazon.com/s?k=laptop' },
  { id: 'amazon-search-headphones', category: 'E-commerce', name: 'Amazon Search (headphones)', url: 'https://www.amazon.com/s?k=wireless+headphones' },
  { id: 'amazon-deals', category: 'E-commerce', name: 'Amazon Today Deals', url: 'https://www.amazon.com/gp/goldbox' },
  { id: 'amazon-home', category: 'E-commerce', name: 'Amazon Home', url: 'https://www.amazon.com/' },
  { id: 'ebay-search', category: 'E-commerce', name: 'eBay Search (mechanical keyboard)', url: 'https://www.ebay.com/sch/i.html?_nkw=mechanical+keyboard' },
  { id: 'ebay-home', category: 'E-commerce', name: 'eBay Home', url: 'https://www.ebay.com/' },
  { id: 'walmart-search', category: 'E-commerce', name: 'Walmart Search (coffee maker)', url: 'https://www.walmart.com/search?q=coffee+maker' },
  { id: 'target-search', category: 'E-commerce', name: 'Target Search (desk lamp)', url: 'https://www.target.com/s?searchTerm=desk+lamp' },
  { id: 'bestbuy-search', category: 'E-commerce', name: 'BestBuy Search (monitor)', url: 'https://www.bestbuy.com/site/searchpage.jsp?st=monitor' },
  { id: 'etsy-search', category: 'E-commerce', name: 'Etsy Search (ceramic mug)', url: 'https://www.etsy.com/search?q=ceramic+mug' },
  { id: 'ikea-search', category: 'E-commerce', name: 'IKEA Search (bookshelf)', url: 'https://www.ikea.com/us/en/search/?q=bookshelf' },
  { id: 'apple-iphone', category: 'E-commerce', name: 'Apple iPhone Store', url: 'https://www.apple.com/iphone/' },
  { id: 'nike-shoes', category: 'E-commerce', name: 'Nike Running Shoes', url: 'https://www.nike.com/w/mens-running-shoes-37v7jznik1zy7ok' },

  // Travel & Booking (calendars, popovers, steppers, maps, complex search forms)
  { id: 'booking-home', category: 'Travel', name: 'Booking.com Home', url: 'https://www.booking.com/' },
  { id: 'booking-tokyo', category: 'Travel', name: 'Booking.com Tokyo Results', url: 'https://www.booking.com/searchresults.html?ss=Tokyo&group_adults=2&no_rooms=1' },
  { id: 'hotels-home', category: 'Travel', name: 'Hotels.com Home', url: 'https://www.hotels.com/' },
  { id: 'tripadvisor-tokyo', category: 'Travel', name: 'TripAdvisor Tokyo', url: 'https://www.tripadvisor.com/Tourism-g298184-Tokyo_Tokyo_Prefecture_Kanto-Vacations.html' },
  { id: 'airbnb-home', category: 'Travel', name: 'Airbnb Home', url: 'https://www.airbnb.com/' },
  { id: 'kayak-home', category: 'Travel', name: 'Kayak Home', url: 'https://www.kayak.com/' },
  { id: 'expedia-home', category: 'Travel', name: 'Expedia Home', url: 'https://www.expedia.com/' },
  { id: 'rome2rio-home', category: 'Travel', name: 'Rome2Rio Home', url: 'https://www.rome2rio.com/' },

  // Dev, Code & SaaS (nested toolbars, tabs, tables, dropdowns, SVGs)
  { id: 'github-repo', category: 'Dev/SaaS', name: 'GitHub Repo (microsoft/playwright)', url: 'https://github.com/microsoft/playwright' },
  { id: 'github-issues', category: 'Dev/SaaS', name: 'GitHub Issues (facebook/react)', url: 'https://github.com/facebook/react/issues' },
  { id: 'github-prs', category: 'Dev/SaaS', name: 'GitHub PRs (vercel/next.js)', url: 'https://github.com/vercel/next.js/pulls' },
  { id: 'huggingface-models', category: 'Dev/SaaS', name: 'Hugging Face Models', url: 'https://huggingface.co/models' },
  { id: 'huggingface-spaces', category: 'Dev/SaaS', name: 'Hugging Face Spaces', url: 'https://huggingface.co/spaces' },
  { id: 'stackoverflow-q', category: 'Dev/SaaS', name: 'Stack Overflow Question', url: 'https://stackoverflow.com/questions/11227809/why-is-processing-a-sorted-array-faster-than-processing-an-unsorted-array' },
  { id: 'mdn-fetch', category: 'Dev/SaaS', name: 'MDN Fetch API Docs', url: 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API' },
  { id: 'npm-react', category: 'Dev/SaaS', name: 'npm Package (react)', url: 'https://www.npmjs.com/package/react' },
  { id: 'pypi-requests', category: 'Dev/SaaS', name: 'PyPI Package (requests)', url: 'https://pypi.org/project/requests/' },
  { id: 'react-docs', category: 'Dev/SaaS', name: 'React Docs (useEffect)', url: 'https://react.dev/reference/react/useEffect' },
  { id: 'stripe-pricing', category: 'Dev/SaaS', name: 'Stripe Pricing', url: 'https://stripe.com/pricing' },
  { id: 'linear-home', category: 'Dev/SaaS', name: 'Linear Home', url: 'https://linear.app/' },
  { id: 'notion-home', category: 'Dev/SaaS', name: 'Notion Home', url: 'https://www.notion.so/' },
  { id: 'vercel-home', category: 'Dev/SaaS', name: 'Vercel Home', url: 'https://vercel.com/' },

  // News, Media & Sports (heavy ad/card layouts, video grids, tickers, tables)
  { id: 'bbc-news', category: 'Media/News', name: 'BBC News', url: 'https://www.bbc.com/news' },
  { id: 'guardian-world', category: 'Media/News', name: 'The Guardian World', url: 'https://www.theguardian.com/world' },
  { id: 'npr-news', category: 'Media/News', name: 'NPR Home', url: 'https://www.npr.org/' },
  { id: 'espn-home', category: 'Media/News', name: 'ESPN Home', url: 'https://www.espn.com/' },
  { id: 'theverge-home', category: 'Media/News', name: 'The Verge', url: 'https://www.theverge.com/' },
  { id: 'arstechnica-home', category: 'Media/News', name: 'Ars Technica', url: 'https://arstechnica.com/' },
  { id: 'techcrunch-home', category: 'Media/News', name: 'TechCrunch', url: 'https://techcrunch.com/' },
  { id: 'youtube-results', category: 'Media/News', name: 'YouTube Search (rust tutorial)', url: 'https://www.youtube.com/results?search_query=rust+tutorial' },
  { id: 'imdb-top', category: 'Media/News', name: 'IMDb Top 250', url: 'https://www.imdb.com/chart/top/' },

  // Community & Forums (nested replies, vote buttons, infinite feeds)
  { id: 'hn-front', category: 'Community', name: 'Hacker News Front', url: 'https://news.ycombinator.com/' },
  { id: 'hn-comments', category: 'Community', name: 'Hacker News Item', url: 'https://news.ycombinator.com/item?id=8863' },
  { id: 'reddit-prog', category: 'Community', name: 'Reddit r/programming', url: 'https://www.reddit.com/r/programming/' },
  { id: 'old-reddit', category: 'Community', name: 'Old Reddit r/webdev', url: 'https://old.reddit.com/r/webdev/' },
  { id: 'lobsters-home', category: 'Community', name: 'Lobsters', url: 'https://lobste.rs/' },
  { id: 'devto-home', category: 'Community', name: 'Dev.to', url: 'https://dev.to/' },
  { id: 'producthunt-home', category: 'Community', name: 'Product Hunt', url: 'https://www.producthunt.com/' },

  // Reference, Food, Learning & Search (long prose, tables, structured data)
  { id: 'wikipedia-ai', category: 'Reference', name: 'Wikipedia (Artificial Intelligence)', url: 'https://en.wikipedia.org/wiki/Artificial_intelligence' },
  { id: 'arxiv-csai', category: 'Reference', name: 'arXiv cs.AI Recent', url: 'https://arxiv.org/list/cs.AI/recent' },
  { id: 'coursera-browse', category: 'Reference', name: 'Coursera Search (machine learning)', url: 'https://www.coursera.org/search?query=machine+learning' },
  { id: 'allrecipes-pasta', category: 'Reference', name: 'AllRecipes Search (pasta)', url: 'https://www.allrecipes.com/search?q=pasta' },
  { id: 'seriouseats-home', category: 'Reference', name: 'Serious Eats', url: 'https://www.seriouseats.com/' },
  { id: 'cambridge-dict', category: 'Reference', name: 'Cambridge Dict (ephemeral)', url: 'https://dictionary.cambridge.org/dictionary/english/ephemeral' },
  { id: 'merriam-dict', category: 'Reference', name: 'Merriam-Webster (pragmatic)', url: 'https://www.merriam-webster.com/dictionary/pragmatic' },
  { id: 'wolfram-home', category: 'Reference', name: 'WolframAlpha Home', url: 'https://www.wolframalpha.com/' },
  { id: 'yahoo-finance', category: 'Reference', name: 'Yahoo Finance AAPL', url: 'https://finance.yahoo.com/quote/AAPL/' },
  { id: 'goodreads-home', category: 'Reference', name: 'Goodreads Popular', url: 'https://www.goodreads.com/shelf/show/popular' },
];

function parseArgs(argv: string[]) {
  let limit = 0;
  let outDir = 'reports/vtr-audit';
  let urlsFile = '';
  let saveScreenshots = true;
  let resume = false;
  let rebuild = false;
  for (const arg of argv) {
    if (arg.startsWith('--limit=')) limit = Math.max(0, parseInt(arg.slice(8), 10) || 0);
    else if (arg.startsWith('--out=')) outDir = arg.slice(6).trim() || outDir;
    else if (arg.startsWith('--urls=')) urlsFile = arg.slice(7).trim();
    else if (arg === '--no-screenshots') saveScreenshots = false;
    else if (arg === '--resume') resume = true;
    else if (arg === '--rebuild') rebuild = true;
  }
  return { limit, outDir, urlsFile, saveScreenshots, resume, rebuild };
}

function createMockRuntime(page: Page, context: BrowserContext): ChromiumRuntime {
  const axTargetMap = new Map<string, any>();
  const linkMap = new Map<string, string>();
  const cdpSessions = new WeakMap<any, any>();
  return {
    context,
    pages: new Map([['tab-1', page]]),
    activePageId: 'tab-1',
    isInitializing: false,
    tabCounter: 1,
    linkMap,
    observedUrls: new Set<string>(),
    lastNavStatusByPage: new WeakMap(),
    axTargetMap,
    cdpSessions,
    pageTitleCache: new WeakMap(),
    pageInFlightRequests: new WeakMap(),
    stealthAppliedPages: new WeakSet(),
    userDataDir: '',
    proxyConfig: { enabled: false, server: '' },
    activeTimezoneId: 'UTC',
    resolvedTimezoneCache: new Map(),
    lastStateSnapshot: null,
    lastPreviewShotAt: 0,
    init: async () => {},
    enqueueBrowserOp: async <T>(fn: () => Promise<T>) => fn(),
    invalidateStateCache: () => {},
    getActivePage: async () => page,
    getTabs: async () => [{ id: 'tab-1', title: '', url: page.url(), isLoading: false }],
    getCDPSession: async (p: any) => {
      if (!cdpSessions.has(p)) cdpSessions.set(p, await context.newCDPSession(p));
      return cdpSessions.get(p);
    },
    recordObservedUrl: () => {},
    getStateUnsafe: async () => {
      throw new Error('not used');
    },
  } as unknown as ChromiumRuntime;
}

function classifyPageStatus(params: {
  finalUrl: string;
  title: string;
  httpStatus?: number;
  bodyTextLen: number;
  bodyTextSample: string;
  emittedCount: number;
  hasPasswordInput: boolean;
  explicitPaintedTotal: number;
}): AuditPageResult['status'] {
  const titleLow = params.title.toLowerCase();
  const sampleLow = params.bodyTextSample.toLowerCase();
  const urlLow = params.finalUrl.toLowerCase();

  const botPatterns = [
    /robot check/i,
    /enter the characters you see below/i,
    /sorry, we just need to make sure you're not a robot/i,
    /sorry!\s*something went wrong/i,
    /click the button below to continue shopping/i,
    /verify you are human/i,
    /checking your browser/i,
    /just a moment\.\.\./i,
    /attention required!?\s*\|\s*cloudflare/i,
    /pardon our interruption/i,
    /press\s*&\s*hold/i,
    /are you a robot/i,
    /robot or human\?/i,
    /activate and hold the button/i,
    /let's confirm you are human/i,
    /complete the security check/i,
    /access denied/i,
    /bot protection/i,
    /unusual traffic from your computer/i,
    /perimeterx|px-captcha|datadome|captcha-delivery/i,
  ];
  if (
    botPatterns.some((re) => re.test(params.title) || re.test(params.bodyTextSample)) &&
    params.explicitPaintedTotal <= 12
  ) {
    return 'BOT_BLOCKED';
  }
  if (/just a moment/i.test(titleLow) && /cloudflare|ray id/i.test(sampleLow)) {
    return 'BOT_BLOCKED';
  }
  if (/^loading https?:\/\//i.test(titleLow) && params.emittedCount === 0) {
    return 'ERROR';
  }
  if (typeof params.httpStatus === 'number' && params.httpStatus >= 400 && params.explicitPaintedTotal <= 12) {
    return params.httpStatus === 403 || params.httpStatus === 405 || params.httpStatus === 429 || params.httpStatus === 503
      ? 'BOT_BLOCKED'
      : 'ERROR';
  }
  if (
    /(?:\/login|\/signin|\/sign-in|accounts\.google\.com|auth\/)/i.test(urlLow) &&
    params.hasPasswordInput
  ) {
    return 'LOGIN_WALL';
  }
  if (params.emittedCount === 0 && params.explicitPaintedTotal === 0) {
    return 'BLANK';
  }
  if (params.bodyTextLen < 40 && params.emittedCount === 0) {
    return 'BLANK';
  }
  return 'OK';
}

async function auditPageInBrowser(
  page: Page,
  emittedRefKeys: string[],
  hasBlockingModal: boolean,
  truncated: boolean,
  emittedCount: number
) {
  const script = `(({ refKeys, hasModal, isTruncated, vtrCount }) => {
    const w = window;
    const refMap = w.__aiRefs instanceof Map ? w.__aiRefs : new Map();
    const emittedSet = new Set();
    const emittedCenters = [];
    let fakeLabelWrapperCount = 0;

    for (let i = 0; i < refKeys.length; i++) {
      const el = refMap.get(refKeys[i]);
      if (!el) continue;
      emittedSet.add(el);
      const r = el.getBoundingClientRect();
      emittedCenters.push({ x: r.left + r.width / 2, y: r.top + r.height / 2, el });
      const tag = el.tagName;
      if (
        (tag === 'DIV' || tag === 'SPAN' || tag === 'P') &&
        el.childElementCount === 1 &&
        el.firstElementChild &&
        el.firstElementChild.tagName === 'LABEL' &&
        Boolean(el.firstElementChild.control)
      ) {
        fakeLabelWrapperCount++;
      }
    }

    let duplicateCenterCount = 0;
    for (let i = 0; i < emittedCenters.length; i++) {
      for (let j = i + 1; j < emittedCenters.length; j++) {
        if (
          Math.abs(emittedCenters[i].x - emittedCenters[j].x) <= 3 &&
          Math.abs(emittedCenters[i].y - emittedCenters[j].y) <= 3
        ) {
          duplicateCenterCount++;
          break;
        }
      }
    }

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const EXPLICIT_SEL =
      'a[href], button, input:not([type="hidden"]), select, textarea, summary, ' +
      '[role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], ' +
      '[role="tab"], [role="combobox"], [role="menuitem"], [role="menuitemcheckbox"], ' +
      '[role="menuitemradio"], [role="option"], [role="slider"], [role="spinbutton"], ' +
      '[role="textbox"], [role="searchbox"], [contenteditable="true"]';

    function isMatched(el, cx, cy) {
      if (emittedSet.has(el)) return true;
      if (el.tagName === 'INPUT' && el.labels) {
        for (let li = 0; li < el.labels.length; li++) {
          if (emittedSet.has(el.labels[li])) return true;
        }
      }
      for (const em of emittedSet) {
        if (em.contains(el) || el.contains(em)) {
          const er = em.getBoundingClientRect();
          if (Math.abs(er.left + er.width / 2 - cx) <= 24 && Math.abs(er.top + er.height / 2 - cy) <= 24) {
            return true;
          }
          if (em.contains(el)) return true;
        }
      }
      for (let i = 0; i < emittedCenters.length; i++) {
        const ec = emittedCenters[i];
        if (Math.abs(ec.x - cx) <= 6 && Math.abs(ec.y - cy) <= 6) return true;
      }
      return false;
    }

    function getName(el) {
      const raw =
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        (el.tagName === 'INPUT' ? el.value : '') ||
        el.textContent ||
        '';
      const clean = String(raw || '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean.slice(0, 60);
      const img = el.querySelector('img[alt]');
      if (img && img.getAttribute('alt')) return img.getAttribute('alt').trim().slice(0, 60);
      return '';
    }

    function isHiddenByAncestorOrClip(el, r) {
      let cL = 0;
      let cT = 0;
      let cR = vw;
      let cB = vh;
      let p = el.parentElement;
      while (p && p !== document.documentElement) {
        const pcs = getComputedStyle(p);
        if (pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) <= 0.05) return true;
        if (pcs.clip && /^rect\\(\\s*0(px)?\\s*,\\s*0(px)?\\s*,\\s*0(px)?\\s*,\\s*0(px)?\\s*\\)$/i.test(pcs.clip)) return true;
        if (pcs.clipPath && /^inset\\(\\s*(?:50|100)%/i.test(pcs.clipPath)) return true;
        if (pcs.transform && /scale\\(\\s*0(?:\\s*\\)|,|\\s*0\\s*\\))|scale[XY]\\(\\s*0\\s*\\)/i.test(pcs.transform)) return true;
        const ox = (pcs.overflowX || '').toLowerCase();
        const oy = (pcs.overflowY || '').toLowerCase();
        if (ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll' || oy === 'hidden' || oy === 'clip' || oy === 'auto' || oy === 'scroll') {
          const pr = p.getBoundingClientRect();
          if (ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll') {
            if (pr.width < 2) return true;
            cL = Math.max(cL, pr.left);
            cR = Math.min(cR, pr.right);
          }
          if (oy === 'hidden' || oy === 'clip' || oy === 'auto' || oy === 'scroll') {
            if (pr.height < 2) return true;
            cT = Math.max(cT, pr.top);
            cB = Math.min(cB, pr.bottom);
          }
        }
        p = p.parentElement;
      }
      const visL = Math.max(cL, r.left);
      const visR = Math.min(cR, r.right);
      const visT = Math.max(cT, r.top);
      const visB = Math.min(cB, r.bottom);
      return visR - visL < 6 || visB - visT < 6 ? true : { visL, visR, visT, visB };
    }

    function isUnoccluded(el, r) {
      const vis = isHiddenByAncestorOrClip(el, r);
      if (vis === true) return false;
      const { visL, visR, visT, visB } = vis;
      const cx = Math.max(1, Math.min(vw - 1, Math.round((visL + visR) / 2)));
      const cy = Math.max(1, Math.min(vh - 1, Math.round((visT + visB) / 2)));
      const stack = document.elementsFromPoint(cx, cy);
      if (!stack || stack.length === 0) return false;
      for (let i = 0; i < stack.length; i++) {
        const s = stack[i];
        if (s === el || el.contains(s) || s.contains(el)) return true;
        if (s === document.body || s === document.documentElement) continue;
        if (s.tagName === 'LABEL' && s.control === el) return true;
        if (s.tagName === 'IFRAME') return false;
        const scs = getComputedStyle(s);
        if (scs.pointerEvents === 'none' || Number(scs.opacity) <= 0.05) continue;
        if (s.tagName === 'RELATIVE-TIME' || s.tagName === 'TIME') return false;
        const bg = (scs.backgroundColor || '').toLowerCase();
        const m = bg.match(/rgba\\([^)]*,\\s*([0-9.]+)\\s*\\)/);
        const alpha = bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)' ? 0 : m ? parseFloat(m[1]) : 1;
        if (alpha > 0.25 || (scs.backgroundImage && scs.backgroundImage !== 'none')) return false;
      }
      return false;
    }

    let explicitPaintedTotal = 0;
    let explicitMatched = 0;
    const dropReasons = {};
    const missedControls = [];
    const countedExplicit = new Set();

    const explicitNodes = document.querySelectorAll(EXPLICIT_SEL);
    for (let i = 0; i < explicitNodes.length; i++) {
      const el = explicitNodes[i];
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) continue;
      if (cs.pointerEvents === 'none') continue;
      if (el.hidden === true) continue;
      if (cs.clip && /^rect\\(\\s*0(px)?\\s*,\\s*0(px)?\\s*,\\s*0(px)?\\s*,\\s*0(px)?\\s*\\)$/i.test(cs.clip)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) continue;
      if (r.bottom <= 2 || r.top >= vh - 2 || r.right <= 2 || r.left >= vw - 2) continue;
      if (hasModal && !el.closest('dialog[open], [role="dialog"], [aria-modal="true"]')) continue;
      if (el.closest('[inert]')) continue;
      if (!isUnoccluded(el, r)) continue;

      let dupParent = false;
      let p = el.parentElement;
      while (p && p !== document.body) {
        if (countedExplicit.has(p) && p.tagName !== 'DIV' && p.tagName !== 'SECTION') {
          dupParent = true;
          break;
        }
        p = p.parentElement;
      }
      if (dupParent) continue;
      countedExplicit.add(el);

      explicitPaintedTotal++;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (isMatched(el, cx, cy)) {
        explicitMatched++;
        continue;
      }

      const ariaHidden = Boolean(el.closest('[aria-hidden="true"]'));
      const inert = Boolean(el.closest('[inert]'));
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const name = getName(el);
      const hasSvg = Boolean(el.querySelector('svg'));
      let hasEmittedAnc = false;
      for (const em of emittedSet) {
        if (em.contains(el)) {
          hasEmittedAnc = true;
          break;
        }
      }

      let reason = 'heuristic_skip';
      if (hasEmittedAnc) reason = 'nested_in_emitted';
      else if (inert) reason = 'inert_attr';
      else if (ariaHidden) reason = 'aria_hidden_attr';
      else if (isTruncated || vtrCount >= 320) reason = 'cap_reached';
      else if (!name && !hasSvg && el.tagName !== 'INPUT' && el.tagName !== 'SELECT' && el.tagName !== 'TEXTAREA') reason = 'empty_name';
      else if (disabled && !name) reason = 'disabled_unlabeled';

      dropReasons[reason] = (dropReasons[reason] || 0) + 1;
      if (missedControls.length < 40) {
        missedControls.push({
          tag: el.tagName.toLowerCase(),
          role: (el.getAttribute('role') || '').toLowerCase(),
          name: name || (hasSvg ? '[svg icon]' : ''),
          x: Math.round(cx),
          y: Math.round(cy),
          w: Math.round(r.width),
          h: Math.round(r.height),
          reason,
          ariaHidden,
          disabled,
          opacity: Number(parseFloat(cs.opacity || '1').toFixed(2)),
          pointerEvents: cs.pointerEvents,
          cursor: cs.cursor,
          hasSvg,
        });
      }
    }

    let implicitPointerTotal = 0;
    let implicitPointerMatched = 0;
    const allCand = document.querySelectorAll('div, span, li, i, img, svg');
    const limitCand = Math.min(allCand.length, 3000);
    for (let i = 0; i < limitCand; i++) {
      const el = allCand[i];
      if (el.childElementCount > 2) continue;
      if (el.closest(EXPLICIT_SEL)) continue;
      const cs = getComputedStyle(el);
      if (cs.cursor !== 'pointer' || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05 || cs.pointerEvents === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.width > 500 || r.height > 120) continue;
      if (r.bottom <= 2 || r.top >= vh - 2 || r.right <= 2 || r.left >= vw - 2) continue;
      if (el.closest('[aria-hidden="true"], [inert]')) continue;
      const txt = (el.textContent || '').trim();
      if (!txt && el.tagName !== 'SVG' && el.tagName !== 'IMG') continue;
      if (!isUnoccluded(el, r)) continue;
      implicitPointerTotal++;
      if (isMatched(el, r.left + r.width / 2, r.top + r.height / 2)) {
        implicitPointerMatched++;
      }
    }

    const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').trim();
    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    return {
      explicitPaintedTotal,
      explicitMatched,
      implicitPointerTotal,
      implicitPointerMatched,
      dropReasons,
      missedControls,
      fakeLabelWrapperCount,
      duplicateCenterCount,
      bodyTextLen: bodyText.length,
      bodyTextSample: bodyText.slice(0, 800),
      hasPasswordInput,
    };
  })(${JSON.stringify({ refKeys: emittedRefKeys, hasModal: hasBlockingModal, isTruncated: truncated, vtrCount: emittedCount })})`;
  return page.evaluate(script) as Promise<{
    explicitPaintedTotal: number;
    explicitMatched: number;
    implicitPointerTotal: number;
    implicitPointerMatched: number;
    dropReasons: Record<string, number>;
    missedControls: MissedControl[];
    fakeLabelWrapperCount: number;
    duplicateCenterCount: number;
    bodyTextLen: number;
    bodyTextSample: string;
    hasPasswordInput: boolean;
  }>;
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? Math.round(((s[mid - 1] + s[mid]) / 2) * 10) / 10 : Math.round(s[mid] * 10) / 10;
}

function buildSummary(results: AuditPageResult[]) {
  const byStatus: Record<string, number> = {};
  for (const r of results) byStatus[r.status] = (byStatus[r.status] || 0) + 1;

  const okPages = results.filter((r) => r.status === 'OK' && r.explicitCoveragePct !== null);
  const covs = okPages.map((r) => r.explicitCoveragePct!);
  const heuristicOnlyPct = okPages.map((r) => {
    const hDrops = r.dropReasons.heuristic_skip || 0;
    return r.explicitPaintedTotal > 0 ? Math.round(((r.explicitPaintedTotal - hDrops) / r.explicitPaintedTotal) * 1000) / 10 : 100;
  });
  const totalPainted = okPages.reduce((s, r) => s + r.explicitPaintedTotal, 0);
  const totalMatched = okPages.reduce((s, r) => s + r.explicitMatched, 0);

  const dropReasonTotals: Record<string, number> = {};
  for (const r of okPages) {
    for (const [k, v] of Object.entries(r.dropReasons)) {
      dropReasonTotals[k] = (dropReasonTotals[k] || 0) + v;
    }
  }

  const byCategory: Record<string, { ok: number; blocked: number; avgCov: number; avgMs: number; totalHeuristicSkips: number }> = {};
  for (const r of results) {
    const c = byCategory[r.category] || (byCategory[r.category] = { ok: 0, blocked: 0, avgCov: 0, avgMs: 0, totalHeuristicSkips: 0 });
    if (r.status === 'OK' && r.explicitCoveragePct !== null) {
      c.ok++;
      c.avgCov += r.explicitCoveragePct;
      c.avgMs += r.jsMs;
      c.totalHeuristicSkips += r.dropReasons.heuristic_skip || 0;
    } else {
      c.blocked++;
    }
  }
  for (const c of Object.values(byCategory)) {
    if (c.ok > 0) {
      c.avgCov = Math.round((c.avgCov / c.ok) * 10) / 10;
      c.avgMs = Math.round(c.avgMs / c.ok);
    }
  }

  const sortedReasons = Object.entries(dropReasonTotals).sort((a, b) => b[1] - a[1]);
  return {
    generatedAt: new Date().toISOString(),
    totalTargets: results.length,
    byStatus,
    okCount: okPages.length,
    weightedExplicitCoveragePct: totalPainted > 0 ? Math.round((totalMatched / totalPainted) * 1000) / 10 : 0,
    avgExplicitCoveragePct: covs.length > 0 ? Math.round((covs.reduce((a, b) => a + b, 0) / covs.length) * 10) / 10 : 0,
    medianExplicitCoveragePct: median(covs),
    avgNonHeuristicCoveragePct:
      heuristicOnlyPct.length > 0 ? Math.round((heuristicOnlyPct.reduce((a, b) => a + b, 0) / heuristicOnlyPct.length) * 10) / 10 : 0,
    pagesGe95: covs.filter((c) => c >= 95).length,
    pagesGe90: covs.filter((c) => c >= 90).length,
    pagesLt80: covs.filter((c) => c < 80).length,
    medianJsMs: median(okPages.map((r) => r.jsMs)),
    medianVtrMs: median(okPages.map((r) => r.vtrMs)),
    truncatedPages: okPages.filter((r) => r.truncated).length,
    pagesWithFakeLabelButtons: okPages.filter((r) => r.fakeLabelWrapperCount > 0).length,
    totalGenericIcons: okPages.reduce((s, r) => s + r.genericIconCount, 0),
    totalHeuristicSkips: dropReasonTotals.heuristic_skip || 0,
    totalPaintedExplicit: totalPainted,
    totalMatchedExplicit: totalMatched,
    dropReasonTotals: Object.fromEntries(sortedReasons),
    byCategory,
    worstPages: [...okPages]
      .sort((a, b) => (a.explicitCoveragePct ?? 100) - (b.explicitCoveragePct ?? 100))
      .slice(0, 15)
      .map((r) => ({
        id: r.id,
        name: r.name,
        category: r.category,
        url: r.finalUrl,
        coveragePct: r.explicitCoveragePct,
        matched: r.explicitMatched,
        total: r.explicitPaintedTotal,
        heuristicSkips: r.dropReasons.heuristic_skip || 0,
        ariaHiddenDrops: r.dropReasons.aria_hidden_attr || 0,
        capDrops: r.dropReasons.cap_reached || 0,
        genericIcons: r.genericIconCount,
        truncated: r.truncated,
      })),
  };
}

function escapeHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function generateHtmlReport(results: AuditPageResult[], summary: ReturnType<typeof buildSummary>): string {
  const payload = JSON.stringify({ summary, results }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>VTR Reliability Audit Report</title>
<style>
  :root { color-scheme: dark; --bg:#0b0e14; --panel:#131822; --panel2:#1a2130; --line:#263044; --fg:#e5ebf5; --muted:#8c9ab3; --ok:#34d399; --warn:#fbbf24; --bad:#f87171; --accent:#60a5fa; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--fg); }
  header { padding:20px 28px; border-bottom:1px solid var(--line); display:flex; align-items:baseline; justify-content:space-between; gap:16px; flex-wrap:wrap; }
  h1 { margin:0; font-size:20px; font-weight:600; }
  .sub { color:var(--muted); font-size:12px; }
  main { padding:24px 28px; max-width:1440px; margin:0 auto; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:20px; }
  .kpi { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  .kpi .lbl { font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  .kpi .val { font-size:26px; font-weight:700; margin-top:4px; }
  .kpi .hint { font-size:12px; color:var(--muted); margin-top:2px; }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:20px; }
  @media (max-width:960px) { .grid2 { grid-template-columns:1fr; } }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:16px; }
  .card h2 { margin:0 0 12px; font-size:13px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  .bar-row { display:flex; align-items:center; gap:10px; margin:7px 0; font-size:12px; }
  .bar-label { width:160px; color:var(--fg); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .bar-track { flex:1; height:10px; background:var(--panel2); border-radius:99px; overflow:hidden; }
  .bar-fill { height:100%; background:var(--accent); border-radius:99px; }
  .bar-num { width:56px; text-align:right; color:var(--muted); font-variant-numeric:tabular-nums; }
  .toolbar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin:18px 0 12px; }
  .btn { background:var(--panel); border:1px solid var(--line); color:var(--fg); padding:6px 12px; border-radius:6px; cursor:pointer; font-size:12px; }
  .btn.active { background:#1e3a5f; border-color:var(--accent); color:#dbeafe; }
  input[type=search] { background:var(--panel); border:1px solid var(--line); color:var(--fg); padding:6px 10px; border-radius:6px; font-size:12px; min-width:220px; margin-left:auto; }
  table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  th, td { padding:9px 10px; border-bottom:1px solid var(--line); text-align:left; font-size:12px; vertical-align:top; }
  th { background:var(--panel2); color:var(--muted); font-weight:600; font-size:11px; text-transform:uppercase; letter-spacing:.04em; }
  tr.row { cursor:pointer; }
  tr.row:hover { background:#182030; }
  .tag { display:inline-block; padding:2px 6px; border-radius:4px; font-size:11px; font-weight:600; }
  .t-ok { background:#064e3b; color:#6ee7b7; }
  .t-warn { background:#451a03; color:#fcd34d; }
  .t-bad { background:#450a0a; color:#fca5a5; }
  .t-muted { background:#1f2937; color:#9ca3af; }
  .detail { background:#0f141e; padding:16px; }
  .detail-grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
  @media (max-width:1024px) { .detail-grid { grid-template-columns:1fr; } }
  .shot { width:100%; border:1px solid var(--line); border-radius:6px; display:block; }
  pre { margin:0; max-height:460px; overflow:auto; background:#090c11; border:1px solid var(--line); border-radius:6px; padding:10px; font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace; white-space:pre-wrap; color:#cdd9ec; }
  .misses { max-height:260px; overflow:auto; margin-top:10px; border:1px solid var(--line); border-radius:6px; }
  .misses table { border:0; border-radius:0; }
  .num { font-variant-numeric:tabular-nums; text-align:right; }
</style>
</head>
<body>
<header>
  <div>
    <h1>VTR Reliability Audit</h1>
    <div class="sub">Generated ${escapeHtml(summary.generatedAt)} · ${summary.totalTargets} real pages audited (no LLM)</div>
  </div>
  <div class="sub">Click any row to inspect screenshot, VTR output, and exact missed controls</div>
</header>
<main>
  <div class="kpis" id="kpis"></div>
  <div class="grid2">
    <div class="card"><h2>Drop Reasons (Explicit Painted Controls)</h2><div id="reasons"></div></div>
    <div class="card"><h2>Coverage by Category (OK Pages)</h2><div id="cats"></div></div>
  </div>
  <div class="toolbar">
    <button class="btn active" data-f="all">All</button>
    <button class="btn" data-f="ok">OK only</button>
    <button class="btn" data-f="low">&lt; 90% coverage</button>
    <button class="btn" data-f="heuristic">Has heuristic skips</button>
    <button class="btn" data-f="blocked">Blocked / Error</button>
    <input type="search" id="q" placeholder="Filter by site, category, or URL..." />
  </div>
  <table>
    <thead>
      <tr>
        <th>Page</th><th>Category</th><th>Status</th><th class="num">Coverage</th><th class="num">Matched / Painted</th>
        <th class="num">Heuristic Skip</th><th class="num">aria-hidden</th><th class="num">Cap</th><th class="num">Icon Btns</th><th class="num">jsMs</th>
      </tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>
</main>
<script>
const DATA = ${payload};
const S = DATA.summary;
const kpiHtml = [
  ['Clean Pages', S.okCount + ' / ' + S.totalTargets, (S.byStatus.BOT_BLOCKED||0) + ' bot-blocked, ' + ((S.byStatus.ERROR||0)+(S.byStatus.TIMEOUT||0)) + ' errors'],
  ['Weighted Coverage', S.weightedExplicitCoveragePct + '%', S.totalMatchedExplicit + ' / ' + S.totalPaintedExplicit + ' explicit controls'],
  ['Median Coverage', S.medianExplicitCoveragePct + '%', 'avg ' + S.avgExplicitCoveragePct + '%'],
  ['Pages >= 90%', S.pagesGe90 + ' / ' + S.okCount, S.pagesGe95 + ' are >= 95%, ' + S.pagesLt80 + ' are < 80%'],
  ['Heuristic Skips', S.totalHeuristicSkips, 'avg excl. skips: ' + S.avgNonHeuristicCoveragePct + '%'],
  ['Median Walk Time', S.medianJsMs + ' ms', 'full VTR median: ' + S.medianVtrMs + ' ms'],
].map(([l,v,h]) => '<div class="kpi"><div class="lbl">'+l+'</div><div class="val">'+v+'</div><div class="hint">'+h+'</div></div>').join('');
document.getElementById('kpis').innerHTML = kpiHtml;

const reasonEntries = Object.entries(S.dropReasonTotals);
const maxR = Math.max(1, ...reasonEntries.map(e => e[1]));
document.getElementById('reasons').innerHTML = reasonEntries.length
  ? reasonEntries.map(([k,v]) => '<div class="bar-row"><div class="bar-label">'+k+'</div><div class="bar-track"><div class="bar-fill" style="width:'+(v/maxR*100)+'%;background:'+(k==='heuristic_skip'?'#f87171':k==='aria_hidden_attr'?'#fbbf24':'#60a5fa')+'"></div></div><div class="bar-num">'+v+'</div></div>').join('')
  : '<div class="sub">No dropped explicit controls recorded.</div>';

const catEntries = Object.entries(S.byCategory);
document.getElementById('cats').innerHTML = catEntries.map(([k,c]) =>
  '<div class="bar-row"><div class="bar-label">'+k+' ('+c.ok+' ok'+(c.blocked?', '+c.blocked+' skip':'')+')</div><div class="bar-track"><div class="bar-fill" style="width:'+c.avgCov+'%;background:'+(c.avgCov>=90?'#34d399':c.avgCov>=75?'#fbbf24':'#f87171')+'"></div></div><div class="bar-num">'+c.avgCov+'%</div></div>'
).join('');

let filter = 'all';
let query = '';
let openId = null;

function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function statusTag(r) {
  if (r.status === 'OK') {
    const cls = r.explicitCoveragePct >= 90 ? 't-ok' : r.explicitCoveragePct >= 75 ? 't-warn' : 't-bad';
    return '<span class="tag '+cls+'">OK</span>';
  }
  return '<span class="tag t-muted">'+esc(r.status)+'</span>';
}

function render() {
  const list = DATA.results
    .filter(r => {
      if (filter === 'ok' && r.status !== 'OK') return false;
      if (filter === 'low' && !(r.status === 'OK' && (r.explicitCoveragePct ?? 100) < 90)) return false;
      if (filter === 'heuristic' && !(r.dropReasons && r.dropReasons.heuristic_skip > 0)) return false;
      if (filter === 'blocked' && r.status === 'OK') return false;
      if (query) {
        const hay = (r.name+' '+r.category+' '+r.finalUrl+' '+r.title).toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (a.status === 'OK' && b.status !== 'OK') return -1;
      if (a.status !== 'OK' && b.status === 'OK') return 1;
      return (a.explicitCoveragePct ?? 999) - (b.explicitCoveragePct ?? 999);
    });

  const tb = document.getElementById('rows');
  tb.innerHTML = list.map(r => {
    const cov = r.explicitCoveragePct === null ? '—' : r.explicitCoveragePct + '%';
    const flags = (r.truncated ? ' <span class="tag t-warn">TRUNC</span>' : '') +
      (r.hasCanvas ? ' <span class="tag t-muted">CANVAS</span>' : '') +
      (r.hasModal ? ' <span class="tag t-muted">MODAL</span>' : '') +
      (r.fakeLabelWrapperCount > 0 ? ' <span class="tag t-bad">FAKE_LBL:'+r.fakeLabelWrapperCount+'</span>' : '');
    let out = '<tr class="row" data-id="'+esc(r.id)+'">' +
      '<td><b>'+esc(r.name)+'</b>'+flags+'<div class="sub">'+esc(r.finalUrl.slice(0,72))+'</div></td>' +
      '<td>'+esc(r.category)+'</td>' +
      '<td>'+statusTag(r)+'</td>' +
      '<td class="num"><b>'+cov+'</b></td>' +
      '<td class="num">'+r.explicitMatched+' / '+r.explicitPaintedTotal+'</td>' +
      '<td class="num" style="color:'+((r.dropReasons?.heuristic_skip||0)>0?'#fca5a5':'var(--muted)')+'">'+(r.dropReasons?.heuristic_skip||0)+'</td>' +
      '<td class="num">'+(r.dropReasons?.aria_hidden_attr||0)+'</td>' +
      '<td class="num">'+(r.dropReasons?.cap_reached||0)+'</td>' +
      '<td class="num">'+r.genericIconCount+'</td>' +
      '<td class="num">'+r.jsMs+'</td></tr>';
    if (openId === r.id) {
      const misses = (r.missedControls||[]).map(m =>
        '<tr><td>'+esc(m.tag+(m.role?'['+m.role+']':''))+'</td><td>'+esc(m.name)+'</td><td><span class="tag '+(m.reason==='heuristic_skip'?'t-bad':m.reason==='aria_hidden_attr'?'t-warn':'t-muted')+'">'+esc(m.reason)+'</span></td><td class="num">'+m.x+','+m.y+' ('+m.w+'x'+m.h+')</td></tr>'
      ).join('') || '<tr><td colspan="4" class="sub">No missed explicit controls.</td></tr>';
      out += '<tr><td colspan="10" class="detail"><div class="detail-grid">' +
        '<div>' + (r.screenshotFile ? '<img class="shot" src="'+esc(r.screenshotFile)+'" />' : '<div class="sub">No screenshot saved.</div>') +
        (r.error ? '<div class="sub" style="color:#fca5a5;margin-top:8px;">Error: '+esc(r.error)+'</div>' : '') +
        '<div class="misses"><table><thead><tr><th>Tag/Role</th><th>Name</th><th>Drop Reason</th><th class="num">Coords</th></tr></thead><tbody>'+misses+'</tbody></table></div></div>' +
        '<div><div class="sub" style="margin-bottom:6px;">VTR Output ('+r.emittedCount+' els, '+r.vtrLines+' lines, '+r.vtrChars+' chars)</div><pre>'+esc(r.vtrText || '(empty)')+'</pre></div>' +
        '</div></td></tr>';
    }
    return out;
  }).join('');

  tb.querySelectorAll('tr.row').forEach(tr => tr.addEventListener('click', () => {
    const id = tr.getAttribute('data-id');
    openId = openId === id ? null : id;
    render();
  }));
}

document.querySelectorAll('.btn[data-f]').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.btn[data-f]').forEach(x => x.classList.remove('active'));
  b.classList.add('active');
  filter = b.getAttribute('data-f');
  render();
}));
document.getElementById('q').addEventListener('input', e => {
  query = e.target.value.trim().toLowerCase();
  render();
});
render();
</script>
</body>
</html>`;
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(args.outDir);
  const shotDir = path.join(outDir, 'screenshots');
  fs.mkdirSync(outDir, { recursive: true });
  if (args.saveScreenshots) fs.mkdirSync(shotDir, { recursive: true });

  const jsonlPath = path.join(outDir, 'results.jsonl');
  const summaryPath = path.join(outDir, 'summary.json');
  const reportPath = path.join(outDir, 'report.html');

  if (args.rebuild) {
    const rawLines = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean);
    const rebuilt: AuditPageResult[] = rawLines.map((line) => {
      const r = JSON.parse(line) as AuditPageResult;
      if (r.status === 'OK' || r.status === 'ERROR') {
        const reclassified = classifyPageStatus({
          finalUrl: r.finalUrl,
          title: r.title,
          httpStatus: r.httpStatus,
          bodyTextLen: r.vtrChars,
          bodyTextSample: r.vtrText.slice(0, 800),
          emittedCount: r.emittedCount,
          hasPasswordInput: false,
          explicitPaintedTotal: r.explicitPaintedTotal,
        });
        if (reclassified !== 'OK' || r.status === 'OK') {
          r.status = r.error && !r.httpStatus ? r.status : reclassified;
        }
        if (r.status === 'ERROR' && !r.error && /^loading https?:\/\//i.test(r.title)) {
          r.error = 'Page redirected/reloaded mid-VTR walk (HTTP 202 Loading state)';
        }
      }
      return r;
    });
    fs.writeFileSync(jsonlPath, rebuilt.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const summary = buildSummary(rebuilt);
    fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    fs.writeFileSync(reportPath, generateHtmlReport(rebuilt, summary));
    console.log('\n=== REBUILT VTR AUDIT SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));
    console.log(`\nReport saved to: ${reportPath}`);
    return;
  }

  let targets: AuditTarget[] = DEFAULT_TARGETS;
  if (args.urlsFile) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(args.urlsFile), 'utf8'));
    targets = raw.map((item: any, idx: number) =>
      typeof item === 'string'
        ? { id: `custom-${idx + 1}`, category: 'Custom', name: item, url: item }
        : { id: item.id || `custom-${idx + 1}`, category: item.category || 'Custom', name: item.name || item.url, url: item.url }
    );
  }
  if (args.limit > 0) targets = targets.slice(0, args.limit);

  const results: AuditPageResult[] = [];
  const doneIds = new Set<string>();
  if (args.resume && fs.existsSync(jsonlPath)) {
    const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as AuditPageResult;
        results.push(parsed);
        doneIds.add(parsed.id);
      } catch {}
    }
    console.log(`[VTR Audit] Resuming with ${results.length} existing results.`);
  } else {
    fs.writeFileSync(jsonlPath, '');
  }

  const exe = resolveChromiumExecutablePath();
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let pagesInCtx = 0;

  const ensureContext = async () => {
    if (!browser) {
      browser = await chromium.launch({
        ...(exe ? { executablePath: exe } : {}),
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
      });
    }
    if (!context || pagesInCtx >= 12) {
      if (context) await context.close().catch(() => {});
      context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        locale: 'en-US',
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      });
      pagesInCtx = 0;
    }
    return context;
  };

  try {
    const todo = targets.filter((t) => !doneIds.has(t.id));
    console.log(`[VTR Audit] Starting audit of ${todo.length} pages -> ${outDir}`);
    for (let i = 0; i < todo.length; i++) {
      const target = todo[i];
      const ctx = await ensureContext();
      const page = await ctx.newPage();
      pagesInCtx++;

      const tStart = Date.now();
      let rec: AuditPageResult = {
        id: target.id,
        category: target.category,
        name: target.name,
        requestedUrl: target.url,
        finalUrl: target.url,
        title: '',
        status: 'ERROR',
        loadMs: 0,
        vtrMs: 0,
        jsMs: 0,
        visited: 0,
        emittedCount: 0,
        vtrChars: 0,
        vtrLines: 0,
        truncated: false,
        hasCanvas: false,
        hasModal: false,
        popoverCount: 0,
        suspectedClosedShadow: false,
        genericIconCount: 0,
        fakeLabelWrapperCount: 0,
        duplicateCenterCount: 0,
        explicitPaintedTotal: 0,
        explicitMatched: 0,
        explicitCoveragePct: null,
        implicitPointerTotal: 0,
        implicitPointerMatched: 0,
        dropReasons: {},
        missedControls: [],
        vtrText: '',
        timestamp: new Date().toISOString(),
      };

      try {
        const resp = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 22000 });
        rec.httpStatus = resp?.status();
        await page.waitForTimeout(1800);
        rec.loadMs = Date.now() - tStart;
        rec.finalUrl = page.url();
        rec.title = await page.title().catch(() => '');

        const runtime = createMockRuntime(page, ctx);
        const tVtr = Date.now();
        const vtr = await renderViewportText(runtime, page, { waitForIconClip: false });
        rec.vtrMs = Date.now() - tVtr;
        rec.jsMs = vtr.timing?.jsMs ?? rec.vtrMs;
        rec.visited = vtr.timing?.visited ?? 0;
        rec.emittedCount = vtr.elementCount;
        rec.vtrText = vtr.accessibilityTree;
        rec.vtrChars = vtr.accessibilityTree.length;
        rec.vtrLines = vtr.accessibilityTree ? vtr.accessibilityTree.split('\n').length : 0;
        rec.truncated = vtr.elementCount >= 320 || rec.vtrLines >= 450 || rec.vtrChars >= 27500;
        rec.hasCanvas = vtr.hasCanvas;
        rec.hasModal = /\[modal\]/.test(vtr.accessibilityTree);
        rec.popoverCount = (vtr.accessibilityTree.match(/^\s*popover\b/gm) || []).length;
        rec.suspectedClosedShadow = vtr.suspectedClosedShadow;
        rec.genericIconCount = (vtr.accessibilityTree.match(/button "icon button"|link "link"/g) || []).length;

        const emittedRefKeys = Array.from((runtime.axTargetMap as Map<string, any>).values())
          .map((t) => t.refKey)
          .filter(Boolean);
        const cov = await auditPageInBrowser(page, emittedRefKeys, rec.hasModal, rec.truncated, rec.emittedCount);
        rec.explicitPaintedTotal = cov.explicitPaintedTotal;
        rec.explicitMatched = cov.explicitMatched;
        rec.explicitCoveragePct =
          cov.explicitPaintedTotal > 0
            ? Math.round((cov.explicitMatched / cov.explicitPaintedTotal) * 1000) / 10
            : 100;
        rec.implicitPointerTotal = cov.implicitPointerTotal;
        rec.implicitPointerMatched = cov.implicitPointerMatched;
        rec.dropReasons = cov.dropReasons;
        rec.missedControls = cov.missedControls;
        rec.fakeLabelWrapperCount = cov.fakeLabelWrapperCount;
        rec.duplicateCenterCount = cov.duplicateCenterCount;

        rec.status = classifyPageStatus({
          finalUrl: rec.finalUrl,
          title: rec.title,
          httpStatus: rec.httpStatus,
          bodyTextLen: cov.bodyTextLen,
          bodyTextSample: cov.bodyTextSample,
          emittedCount: rec.emittedCount,
          hasPasswordInput: cov.hasPasswordInput,
          explicitPaintedTotal: rec.explicitPaintedTotal,
        });

        if (args.saveScreenshots) {
          const shotName = `${target.id}.jpg`;
          await page.screenshot({ path: path.join(shotDir, shotName), type: 'jpeg', quality: 65 }).catch(() => {});
          rec.screenshotFile = `screenshots/${shotName}`;
        }
      } catch (err: any) {
        const msg = String(err?.message || err || 'Unknown error');
        rec.error = msg.slice(0, 260);
        rec.status = /timeout/i.test(msg) ? 'TIMEOUT' : 'ERROR';
        rec.loadMs = Date.now() - tStart;
      } finally {
        await page.close().catch(() => {});
      }

      results.push(rec);
      fs.appendFileSync(jsonlPath, JSON.stringify(rec) + '\n');
      const covStr = rec.explicitCoveragePct !== null ? `${rec.explicitCoveragePct}% (${rec.explicitMatched}/${rec.explicitPaintedTotal})` : '-';
      console.log(
        `[${i + 1}/${todo.length}] ${rec.status.padEnd(11)} ${target.id.padEnd(26)} cov=${covStr.padEnd(18)} hSkip=${rec.dropReasons.heuristic_skip || 0} js=${rec.jsMs}ms`
      );
    }
  } finally {
    const finalContext = context as BrowserContext | null;
    const finalBrowser = browser as Browser | null;
    if (finalContext) await finalContext.close().catch(() => {});
    if (finalBrowser) await finalBrowser.close().catch(() => {});
  }

  const summary = buildSummary(results);
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  fs.writeFileSync(reportPath, generateHtmlReport(results, summary));
  console.log('\n=== VTR AUDIT SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\nReport saved to: ${reportPath}`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
