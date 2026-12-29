import type { VtrPageLike } from './types';

export function isNoisyAdFrameUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  if (/^(?:chrome|chrome-error|devtools|javascript):/i.test(rawUrl)) return true;
  return /doubleclick\.net|googlesyndication\.com|amazon-adsystem\.com|criteo\.|taboola\.|outbrain\.|adnxs\.com|adsafeprotected\.com|scorecardresearch\.com|googletagmanager\.com|google-analytics\.com|facebook\.com\/tr|bat\.bing\.com|rubiconproject\.com|pubmatic\.com|casalemedia\.com|openx\.net/i.test(
    rawUrl
  );
}

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'gad_source',
  'msclkid',
  'yclid',
  'ttclid',
  'mc_cid',
  'mc_eid',
  'srsltid',
  '_ga',
  '_gl',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
  'oly_enc_id',
  'oly_anon_id',
  'igshid',
  'igsh',
  'si',
  'trk',
  'trackingid',
  'ref_src',
  'ref_url',
  'ref_',
  'dib',
  'dib_tag',
  'qid',
  'sr',
  'crid',
  'sprefix',
  'content-id',
  'rnid',
  'pd_rd_r',
  'pd_rd_w',
  'pd_rd_wg',
  'pf_rd_p',
  'pf_rd_r',
  'pf_rd_s',
  'pf_rd_t',
  'pf_rd_i',
  'sca_esv',
  'ei',
  'ved',
  'uact',
  'sxsrf',
  'oq',
  'gs_lcrp',
  'gs_lp',
  'sourceid',
  'ie',
  'bih',
  'biw',
  'dpr',
  'rlz',
  'aqs',
  'sei',
  'fbs',
  'aid',
  'label',
  'sid',
  'sb_price_type',
  'from_sf',
  'hpos',
  'hapos',
  'sr_order',
  'srpvid',
  'srepoch',
  'ucfs',
  'arphpl',
  'atlas_src',
]);

function isTrackingQueryParam(key: string): boolean {
  const low = String(key || '').toLowerCase();
  if (!low) return false;
  if (TRACKING_QUERY_PARAMS.has(low)) return true;
  return (
    low.startsWith('utm_') ||
    low.startsWith('pd_rd_') ||
    low.startsWith('pf_rd_') ||
    low.startsWith('hsa_') ||
    low.startsWith('__mk_')
  );
}

function stripAmazonRefSegment(pathname: string): string {
  return String(pathname || '/').replace(/\/ref=[^/]+$/i, '') || '/';
}

export function formatPromptUrl(rawUrl: string, maxLen: number = 180): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s;
  }
  try {
    const u = new URL(s);
    const cleanedPath = stripAmazonRefSegment(u.pathname);
    let search = '';
    if (u.search) {
      const sp = new URLSearchParams(u.search);
      for (const k of Array.from(sp.keys())) {
        if (isTrackingQueryParam(k)) sp.delete(k);
      }
      const next = sp.toString();
      search = next ? `?${next}` : '';
    }
    const clean = `${u.origin}${cleanedPath}${search}${u.hash || ''}`;
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
  } catch {
    return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s;
  }
}

export function normalizeUrlForProvenance(rawUrl: string, stripTracking: boolean = false): string | null {
  const s = String(rawUrl || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const port = u.port ? `:${u.port}` : '';
    let pathname = u.pathname || '/';
    if (stripTracking) {
      pathname = stripAmazonRefSegment(pathname);
    }
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    let search = u.search || '';
    if (stripTracking && search) {
      const sp = new URLSearchParams(search);
      for (const k of Array.from(sp.keys())) {
        if (isTrackingQueryParam(k)) sp.delete(k);
      }
      const next = sp.toString();
      search = next ? `?${next}` : '';
    }
    return `${u.protocol}//${host}${port}${pathname}${search}`;
  } catch {
    return null;
  }
}

export function normalizeObservedUrl(rawUrl: string): string | null {
  const raw = String(rawUrl || '').trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const port = u.port ? `:${u.port}` : '';
    let pathname = u.pathname || '/';
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    return `${u.protocol}//${host}${port}${pathname}${u.search}`;
  } catch {
    return null;
  }
}

export function recordObservedUrl(set: Set<string>, rawUrl: string): void {
  const norm = normalizeObservedUrl(rawUrl);
  if (!norm) return;
  if (set.has(norm)) {
    set.delete(norm);
  } else if (set.size >= 2500) {
    const first = set.values().next().value;
    if (first) set.delete(first);
  }
  set.add(norm);
}

export async function waitForDomReady(page: VtrPageLike, maxWaitMs: number = 650): Promise<void> {
  const evalFn = page.evaluate?.bind(page);
  if (!evalFn) return;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (page.isClosed()) return;
    const status = await evalFn(() => {
      const rs = document.readyState;
      const body = document.body;
      if (!body) return 'wait';
      const hasMainContent = Boolean(
        document.querySelector('main a[href], [role="main"] a[href], #search a[href], #rso a[href], article p, article h1, article h2')
      );
      if (hasMainContent) return 'ready';
      if (rs === 'loading') return 'wait';
      const interactiveLen = document.querySelectorAll(
        'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="searchbox"]'
      ).length;
      if (interactiveLen >= 3) return 'ready';
      const contentLen = document.querySelectorAll('h1, h2, h3, p, article, main, li').length;
      if (contentLen >= 3) return 'ready';
      if (rs === 'complete') {
        const hasEmptySpaRoot = interactiveLen === 0 && Boolean(document.querySelector('#root, #app, #__next'));
        if (!hasEmptySpaRoot) return 'ready';
      }
      return 'wait';
    }).catch((err: unknown) => {
      const msg = String((err as { message?: string })?.message || '');
      return msg.includes('Target closed') || msg.includes('Session closed') ? 'done' : 'wait';
    });
    if (status === 'ready' || status === 'done') return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await new Promise((r) => setTimeout(r, Math.min(40, remaining)));
  }
}
