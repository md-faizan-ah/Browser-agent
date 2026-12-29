import type { ActionOutcomeTag, ActionReceipt } from './src/types/browser.ts';

const ACTION_TYPE_ALIASES: Record<string, string> = {
  click_element: 'click',
  left_click: 'click',
  click_target: 'click',
  press_button: 'click',
  tap: 'click',
  dblclick: 'double_click',
  doubleclick: 'double_click',
  double_click_at: 'double_click',
  visual_click: 'click_visual',
  click_coordinates: 'click_at',
  click_xy: 'click_at',
  mouse_click: 'click_at',
  context_click: 'right_click',
  right_click_element: 'right_click',
  hover_element: 'hover',
  mouse_hover: 'hover',
  hover_coordinates: 'hover_at',
  input_text: 'type',
  fill: 'type',
  fill_input: 'type',
  enter_text: 'type',
  select: 'select_option',
  choose_option: 'select_option',
  press: 'press_key',
  key_press: 'press_key',
  hotkey: 'press_key',
  shortcut: 'press_key',
  drag: 'drag_and_drop',
  drag_drop: 'drag_and_drop',
  paste: 'paste_data',
  copy: 'copy_read',
  zoom: 'zoom_inspect',
  macro: 'run_macro',
  scroll_page: 'scroll',
  scroll_view: 'scroll',
  read: 'read_page',
  read_chunk: 'read_page',
  read_full_page: 'read_page',
  page_text: 'read_page',
  next_part: 'read_page',
  back: 'go_back',
  navigate_back: 'go_back',
  history_back: 'go_back',
  new_tab: 'open_tab',
  goto: 'navigate',
  go_to: 'navigate',
  open_url: 'navigate',
  open: 'navigate',
  focus_tab: 'switch_tab',
  screenshot: 'request_screenshot',
  replan: 'request_replan',
  wait_for: 'wait',
  sleep: 'wait',
  done: 'finish',
  complete: 'finish',
};

export function normalizeActionType(rawType: unknown): string {
  const token = String(rawType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!token) return '';
  return ACTION_TYPE_ALIASES[token] || token;
}

export function coerceFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function normalizeActionPayload(rawAction: any): any {
  if (!rawAction || typeof rawAction !== 'object') return rawAction;
  const type = normalizeActionType(rawAction.type);
  if (type) rawAction.type = type;

  for (const key of ['x', 'y', 'from_x', 'from_y', 'amount', 'radius'] as const) {
    if (rawAction[key] !== undefined && rawAction[key] !== null) {
      const coerced = coerceFiniteNumber(rawAction[key]);
      if (coerced !== undefined) rawAction[key] = coerced;
    }
  }

  if (type === 'scroll' && rawAction.direction !== undefined) {
    const dir = String(rawAction.direction || '').trim().toLowerCase();
    rawAction.direction = dir === 'up' ? 'up' : 'down';
  }
  if (type === 'type' && rawAction.value === undefined && rawAction.text !== undefined) {
    rawAction.value = String(rawAction.text);
  }
  if (type === 'paste_data' && rawAction.value === undefined && (rawAction.data !== undefined || rawAction.text !== undefined)) {
    rawAction.value = String(rawAction.data ?? rawAction.text ?? '');
  }
  if ((type === 'navigate' || type === 'open_tab') && !rawAction.url && (rawAction.target || rawAction.text)) {
    rawAction.url = String(rawAction.target || rawAction.text).trim();
  }
  if (type === 'press_key' && !rawAction.key && (rawAction.value || rawAction.text)) {
    rawAction.key = String(rawAction.value || rawAction.text).trim();
  }
  if (type === 'click_visual' && !rawAction.text && rawAction.value) {
    rawAction.text = String(rawAction.value).trim();
  }
  if (type === 'click' && typeof rawAction.target === 'string' && !rawAction.target.trim() && rawAction.text) {
    rawAction.target = undefined;
  }
  return rawAction;
}

export function isGenericSearchHost(host: string): boolean {
  if (!host) return false;
  return /^(?:(?:www|search|maps)\.)?(?:google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com|search\.yahoo\.com|baidu\.com|ecosia\.org|startpage\.com|kagi\.com|search\.brave\.com|brave\.com|yandex\.[a-z]+)$/i.test(
    host
  );
}

const WORKSPACE_SHORTCUT_HOSTS = new Set([
  'docs.new',
  'sheets.new',
  'sheet.new',
  'slides.new',
  'slide.new',
  'forms.new',
  'form.new',
  'meet.new',
  'cal.new',
  'keep.new',
  'notes.new',
  'site.new',
  'sites.new',
  'repo.new',
  'gist.new',
]);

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
  // Amazon search/impression clutter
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
  // Google Search viewport/telemetry clutter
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
  // Booking/travel tracking clutter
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

export function isTrackingQueryParam(key: string): boolean {
  const low = String(key || '').toLowerCase();
  if (!low) return false;
  if (TRACKING_QUERY_PARAMS.has(low)) return true;
  if (
    low.startsWith('utm_') ||
    low.startsWith('pd_rd_') ||
    low.startsWith('pf_rd_') ||
    low.startsWith('hsa_') ||
    low.startsWith('__mk_')
  ) {
    return true;
  }
  return false;
}

function stripAmazonRefSegment(pathname: string): string {
  return String(pathname || '/').replace(/\/ref=[^/]+$/i, '') || '/';
}

/**
 * Strips known ad/search/session tracking clutter (Amazon dib/qid/sr/ref, Google sca_esv/ved/ei, utm_*, etc.)
 * and caps overly long URLs for readable, low-token prompt display.
 */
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

export function extractUrlsFromText(text: string): string[] {
  if (!text) return [];
  const matches = String(text).match(/https?:\/\/[^\s"'<>()[\]{}]+/gi);
  return matches ? matches.map((m) => m.replace(/[.,;:!?}]+$/, '')) : [];
}

export function validateNavigationUrlProvenance(
  rawInputUrl: string,
  context: {
    observedUrls?: string[];
    preState?: any;
    agentMemory?: any;
    userPrompt?: string;
    history?: any[];
  }
): { allowed: boolean; reason?: string; suggestedRoot?: string } {
  const raw = String(rawInputUrl || '').trim();
  if (!raw) return { allowed: false, reason: 'Empty URL.' };

  // Link refs (#L1 / el-X) are resolved cleanly by browserManager
  if (/^#?(?:L|el-)\d+$/i.test(raw)) return { allowed: true };

  // Block dangerous/unsupported schemes explicitly
  if (/^(?:javascript|data|vbscript|file):/i.test(raw)) {
    return { allowed: false, reason: `Blocked unsupported URL scheme in "${raw}".` };
  }

  // Plain search queries (no dot or contains whitespace without protocol) are allowed
  if (!/^https?:\/\//i.test(raw) && (!raw.includes('.') || /\s/.test(raw))) {
    return { allowed: true };
  }

  const candidateUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return { allowed: false, reason: `Malformed URL "${raw}".` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: `Blocked non-HTTP(S) URL scheme "${parsed.protocol}".` };
  }

  const cleanHost = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (isGenericSearchHost(cleanHost) || WORKSPACE_SHORTCUT_HOSTS.has(cleanHost)) {
    return { allowed: true };
  }

  const isCleanRoot =
    (parsed.pathname === '/' || parsed.pathname === '') &&
    !parsed.search &&
    (!parsed.hash || parsed.hash === '#');
  if (isCleanRoot) {
    return { allowed: true };
  }

  // Build set of trusted URLs actually observed during this session or explicitly given by user
  const trustedExact = new Set<string>();
  const trustedNoTrack = new Set<string>();
  const addTrusted = (u: string) => {
    const n1 = normalizeUrlForProvenance(u, false);
    const n2 = normalizeUrlForProvenance(u, true);
    if (n1) trustedExact.add(n1);
    if (n2) trustedNoTrack.add(n2);
  };

  if (Array.isArray(context.observedUrls)) {
    for (const u of context.observedUrls) addTrusted(u);
  }
  if (context.preState) {
    if (context.preState.url) addTrusted(context.preState.url);
    if (Array.isArray(context.preState.tabs)) {
      for (const t of context.preState.tabs) {
        if (t?.url) addTrusted(t.url);
      }
    }
    if (context.preState.elementLinks && typeof context.preState.elementLinks === 'object') {
      for (const v of Object.values(context.preState.elementLinks)) {
        if (typeof v === 'string') addTrusted(v);
      }
    }
    if (context.preState.accessibilityTree) {
      for (const u of extractUrlsFromText(context.preState.accessibilityTree)) addTrusted(u);
    }
    if (Array.isArray(context.preState.searchCatalog)) {
      for (const item of context.preState.searchCatalog) {
        if (item?.url) addTrusted(item.url);
      }
    }
  }
  if (context.agentMemory) {
    const memJson = JSON.stringify(context.agentMemory);
    for (const u of extractUrlsFromText(memJson)) addTrusted(u);
  }
  if (context.userPrompt) {
    for (const u of extractUrlsFromText(context.userPrompt)) addTrusted(u);
  }
  if (Array.isArray(context.history)) {
    for (const h of context.history) {
      if (h?.role === 'user' && h?.text) {
        for (const u of extractUrlsFromText(h.text)) addTrusted(u);
      }
      if (h?.action_receipt?.tag && h.action_receipt.tag !== 'FAILED' && h?.action_receipt?.summary) {
        for (const u of extractUrlsFromText(h.action_receipt.summary)) addTrusted(u);
      }
    }
  }

  const candExact = normalizeUrlForProvenance(candidateUrl, false);
  const candNoTrack = normalizeUrlForProvenance(candidateUrl, true);
  if ((candExact && trustedExact.has(candExact)) || (candNoTrack && trustedNoTrack.has(candNoTrack))) {
    return { allowed: true };
  }

  const rootUrl = `${parsed.protocol}//${parsed.host}/`;
  return {
    allowed: false,
    suggestedRoot: rootUrl,
    reason: `Blocked unverified deep URL "${raw}" (never observed in browser links, tabs, memory, or user prompt). Do NOT guess site paths or query params from memory — URLs change constantly. Navigate to the homepage root "${rootUrl}" or run a search query via navigate, then use the real UI/links.`,
  };
}

export interface ParsedAxtNode {
  id: string;
  role: string;
  name: string;
  value: string;
  extras: string;
  focused?: boolean;
  rawLine: string;
}

export function parseAxtSnapshot(tree: string): {
  nodes: ParsedAxtNode[];
  byId: Map<string, ParsedAxtNode>;
  options: ParsedAxtNode[];
  expandedComboboxes: ParsedAxtNode[];
  focusedNodes: ParsedAxtNode[];
} {
  const nodes: ParsedAxtNode[] = [];
  const byId = new Map<string, ParsedAxtNode>();
  const options: ParsedAxtNode[] = [];
  const expandedComboboxes: ParsedAxtNode[] = [];
  const focusedNodes: ParsedAxtNode[] = [];

  for (const line of String(tree || '').split('\n')) {
    let m = line.match(/^\s*-\s*\[(el-\d+)\]\s+([a-z0-9_-]+)\s+"([^"]*)"(.*)$/i);
    if (!m) {
      m = line.match(/^\s*\[(el-\d+)\]\s+([a-z0-9_-]+):\s*"([^"]*)"(.*)$/i);
    }
    if (!m) continue;
    const id = m[1].toLowerCase();
    const role = m[2].toLowerCase();
    const name = m[3];
    const tail = m[4] || '';
    const valMatch = tail.match(/(?:\(value:|\[value=)\s*"([^"]*)"/i);
    const extMatch = tail.match(/\[(.+)\]\s*(?:@\s*\(|$)/);
    const value = valMatch ? valMatch[1] : '';
    const extras = extMatch ? extMatch[1] : '';
    const isFocused = /focused:\s*true/i.test(extras) || /\[FOCUSED\]/i.test(tail);
    const node: ParsedAxtNode = { id, role, name, value, extras, focused: isFocused, rawLine: line.trim() };
    nodes.push(node);
    byId.set(id, node);
    if (role === 'option' || role === 'menuitem') options.push(node);
    if (role === 'combobox' && /expanded:\s*true/i.test(extras)) expandedComboboxes.push(node);
    if (isFocused) focusedNodes.push(node);
  }

  return { nodes, byId, options, expandedComboboxes, focusedNodes };
}

function findCorrespondingPostNode(
  preNode: ParsedAxtNode | undefined,
  postSnap: ReturnType<typeof parseAxtSnapshot>
): ParsedAxtNode | undefined {
  if (!preNode) return undefined;
  const bySameId = postSnap.byId.get(preNode.id);
  if (bySameId && bySameId.role === preNode.role && bySameId.name === preNode.name) {
    return bySameId;
  }
  const bySig = postSnap.nodes.find((n) => n.role === preNode.role && n.name === preNode.name);
  if (bySig) return bySig;
  if (bySameId && bySameId.role === preNode.role) return bySameId;
  return undefined;
}

export function isHttpOrNotFoundErrorState(postState: any): string | null {
  const status = Number(postState?.lastNavigationHttpStatus || 0);
  if (status >= 400) {
    return `HTTP ${status} returned by page`;
  }
  const title = String(postState?.title || '').trim();
  const textHead = String(postState?.accessibilityTree || '').slice(0, 800);
  const elCount = Number(postState?.elementCount || 0);
  if (
    (/\b(404|page not found|cannot be found|403 forbidden|access denied|site can't be reached)\b/i.test(title) ||
      (/^(?:error\s*)?404\b/i.test(textHead) && elCount < 15))
  ) {
    return `Error/Not-Found page detected ("${title || textHead.slice(0, 60)}")`;
  }
  return null;
}

export function buildActionReceipt(
  act: any,
  preState: any,
  execOutcome: { executionResult: any; updatedBrowserState: any; failed: boolean; errorMessage?: string }
): ActionReceipt {
  const type = normalizeActionType(act?.type);
  const postState = execOutcome.updatedBrowserState || preState;
  const preUrl = String(preState?.url || '');
  const postUrl = String(postState?.url || '');
  const urlChanged = Boolean(postUrl && postUrl !== preUrl);
  const tabChanged = String(postState?.activeTabId || '') !== String(preState?.activeTabId || '');
  const preTree = String(preState?.accessibilityTree || '');
  const postTree = String(postState?.accessibilityTree || '');
  const preSnap = parseAxtSnapshot(preTree);
  const postSnap = parseAxtSnapshot(postTree);
  const res = execOutcome.executionResult || {};

  if (execOutcome.failed) {
    return {
      tag: 'FAILED',
      summary: String(execOutcome.errorMessage || res.message || 'Action failed').slice(0, 220),
    };
  }

  if (type === 'request_replan') {
    return {
      tag: 'EXECUTED',
      summary: `Requested replan: ${String(act?.why_failed || act?.summary || 'Revise current plan').slice(0, 160)}`,
    };
  }

  if (type !== 'read_page' && (type === 'navigate' || type === 'open_tab' || type === 'go_back' || urlChanged || tabChanged)) {
    const httpErr = isHttpOrNotFoundErrorState(postState);
    if (httpErr) {
      return {
        tag: 'FAILED',
        summary: `Navigation landed on ${httpErr} (${formatPromptUrl(postUrl, 120)}). Record in failed_routes or go_back / use site homepage search.`,
      };
    }
    return {
      tag: 'NAVIGATED',
      summary: `${tabChanged ? 'Switched/opened tab' : 'Loaded'} "${String(postState?.title || '').slice(0, 60)}" (${formatPromptUrl(postUrl, 120)})`,
    };
  }

  const targetIdNorm = typeof act?.target === 'string' ? act.target.trim().replace(/^\[+|\]+$/g, '').toLowerCase() : '';
  const preTargetNode = targetIdNorm ? preSnap.byId.get(targetIdNorm) : preSnap.focusedNodes[0];
  const postTargetNode = findCorrespondingPostNode(preTargetNode, postSnap) || postSnap.focusedNodes[0];

  if (type === 'type') {
    const typedText = String(act?.value ?? act?.text ?? '').trim();
    const targetLabel = preTargetNode
      ? `${preTargetNode.role} "${preTargetNode.name}"`
      : preState?.focusedElement?.name || preState?.focusedElement?.placeholder || 'focused field';
    const beforeValue =
      typeof res.beforeValue === 'string'
        ? res.beforeValue
        : preTargetNode?.value || preState?.focusedElement?.value || '';
    const afterValue =
      typeof res.afterValue === 'string'
        ? res.afterValue
        : postTargetNode?.value ?? postState?.focusedElement?.value ?? '';

    if (res.reverted) {
      return {
        tag: 'REVERTED_OR_UNCHANGED',
        targetLabel,
        beforeValue,
        afterValue,
        summary: `Typed "${typedText}" into ${targetLabel}, but after pressing Enter the field reverted to "${afterValue || '(empty)'}". Retry with submit=false and click a dropdown option instead.`,
      };
    }

    const isSearchboxTarget =
      preTargetNode?.role === 'searchbox' ||
      postTargetNode?.role === 'searchbox' ||
      Boolean(res.isSearchbox);
    const newPopupOptions = postSnap.options.length > preSnap.options.length;
    const isComboboxPopupOpen =
      !isSearchboxTarget &&
      (Boolean(res.popupOpen) ||
        postSnap.expandedComboboxes.length > 0 ||
        (postSnap.options.length > 0 && (preTargetNode?.role === 'combobox' || newPopupOptions)));

    if (isComboboxPopupOpen && !act?.submit && typedText.length > 0 && !typedText.includes('\t') && !typedText.includes('\n')) {
      const sampleOpts = postSnap.options
        .slice(0, 4)
        .map((o) => `[${o.id}] "${o.name}"`)
        .join(', ');
      return {
        tag: 'POPUP_OPENED_UNCONFIRMED',
        targetLabel,
        beforeValue,
        afterValue,
        popupOptionsCount: postSnap.options.length,
        summary: `Typed "${typedText}" into ${targetLabel} (shows "${afterValue || typedText}"); ${postSnap.options.length} dropdown option(s) appeared${sampleOpts ? ` (${sampleOpts})` : ''}. NOT committed yet — click a matching [el-X] option before leaving this field!`,
      };
    }

    if (isSearchboxTarget && !act?.submit && typedText.length > 0) {
      return {
        tag: 'CONFIRMED_UPDATE',
        targetLabel,
        beforeValue,
        afterValue,
        summary: `Typed "${afterValue || typedText.slice(0, 60)}" into ${targetLabel} — submit the search now (press_key "Enter", click Search button, or type with submit=true).`,
      };
    }

    if (
      typedText.length > 0 &&
      !typedText.includes('\t') &&
      !typedText.includes('\n') &&
      typeof afterValue === 'string' &&
      afterValue.length > 0 &&
      !afterValue.toLowerCase().includes(typedText.toLowerCase()) &&
      afterValue === beforeValue
    ) {
      return {
        tag: 'REVERTED_OR_UNCHANGED',
        targetLabel,
        beforeValue,
        afterValue,
        summary: `Typed "${typedText}" into ${targetLabel}, but field value stayed "${afterValue}" instead of updating.`,
      };
    }

    return {
      tag: 'CONFIRMED_UPDATE',
      targetLabel,
      beforeValue,
      afterValue,
      summary: `Updated ${targetLabel}: "${beforeValue || '(empty)'}" -> "${afterValue || typedText.slice(0, 60)}"`,
    };
  }

  if (type === 'press_key') {
    const keyName = String(act?.key || '');
    const beforeValue = typeof res.beforeValue === 'string' ? res.beforeValue : preState?.focusedElement?.value || '';
    const afterValue = typeof res.afterValue === 'string' ? res.afterValue : postState?.focusedElement?.value || '';
    const preFocused = preSnap.focusedNodes[0];
    const postFocusedSame = findCorrespondingPostNode(preFocused, postSnap);
    const preFocusedVal = preFocused?.value || beforeValue;
    const postFocusedVal = postFocusedSame?.value ?? afterValue;

    const popupCollapsedWithoutCommit =
      /^(Enter|Tab|Return)$/i.test(keyName) &&
      preSnap.options.length > 0 &&
      postSnap.options.length === 0 &&
      preFocusedVal &&
      postFocusedVal !== preFocusedVal;

    if (res.reverted || popupCollapsedWithoutCommit) {
      return {
        tag: 'REVERTED_OR_UNCHANGED',
        beforeValue: preFocusedVal,
        afterValue: postFocusedVal,
        summary: `Pressed "${keyName}" while dropdown had no committed selection — popup closed and field reverted ("${preFocusedVal}" -> "${postFocusedVal || '(empty)'}"). Re-type with submit=false and click an [el-X] option instead!`,
      };
    }

    if (postTree === preTree && preFocusedVal === postFocusedVal) {
      return {
        tag: 'NO_EFFECT',
        summary: `Pressed "${keyName}" but DOM, focus value, and page content remained unchanged.`,
      };
    }

    return {
      tag: 'CONFIRMED_UPDATE',
      beforeValue: preFocusedVal,
      afterValue: postFocusedVal,
      summary:
        preFocusedVal !== postFocusedVal
          ? `Pressed "${keyName}" (field "${preFocusedVal || '(empty)'}" -> "${postFocusedVal || '(empty)'}")`
          : `Pressed "${keyName}" and page/DOM updated`,
    };
  }

  if (type === 'paste_data') {
    if (res.changed) {
      const diffNote =
        typeof res.canvasDiffRatio === 'number' && res.canvasDiffRatio > 0
          ? ` (canvas diff=${(res.canvasDiffRatio * 100).toFixed(2)}%)`
          : '';
      return {
        tag: 'CONFIRMED_UPDATE',
        summary: `${String(res.message || `Pasted ${res.format || 'text'} (${res.rowsCount || 1}x${res.colsCount || 1})`)}${diffNote}`,
      };
    }
    return {
      tag: 'NO_EFFECT',
      summary: `${String(res.message || 'Paste executed')}, but neither DOM nor canvas pixels changed — verify active cell/editor focus before retrying.`,
    };
  }

  if (type === 'copy_read') {
    const hasCopied = Boolean(res.success && Number(res.charCount || 0) > 0);
    return {
      tag: hasCopied ? 'CONFIRMED_UPDATE' : 'NO_EFFECT',
      afterValue: typeof res.copiedText === 'string' ? res.copiedText.slice(0, 200) : undefined,
      summary: String(
        res.message ||
          (hasCopied
            ? `Copied ${res.charCount} chars`
            : 'Copy returned empty (no active selection or empty cell/region).')
      ).slice(0, 260),
    };
  }

  if (type === 'hover') {
    const revealed = Array.isArray(res.revealedControls) && res.revealedControls.length > 0;
    const changed = Boolean(res.changed || revealed || postTree !== preTree);
    return {
      tag: changed ? 'CONFIRMED_UPDATE' : 'NO_EFFECT',
      summary: String(
        res.message ||
          (changed
            ? `Hovered ${targetIdNorm || 'element'} -> new controls appeared`
            : `Hovered ${targetIdNorm || 'element'} — no new hover controls appeared in VTR`)
      ).slice(0, 240),
    };
  }

  if (type === 'hover_at') {
    const tag: ActionOutcomeTag = res.tooltipAppeared || postTree !== preTree
      ? 'CONFIRMED_UPDATE'
      : res.cursor && res.cursor !== 'default' && res.cursor !== 'auto'
        ? 'EXECUTED'
        : 'NO_EFFECT';
    return {
      tag,
      summary: String(res.message || `Hovered at (${act?.x ?? '?'}, ${act?.y ?? '?'})`).slice(0, 220),
    };
  }

  if (type === 'zoom_inspect') {
    return {
      tag: res.success === false ? 'FAILED' : 'EXECUTED',
      summary: String(res.message || '2x zoomed crop captured for visual inspection on next turn.').slice(0, 220),
    };
  }

  if (type === 'run_macro') {
    return {
      tag: res.changed ? 'CONFIRMED_UPDATE' : 'NO_EFFECT',
      summary: String(
        res.changed
          ? res.message || `Macro executed ${res.stepsExecuted || 0} step(s) with visual/DOM updates`
          : `${res.message || `Macro executed ${res.stepsExecuted || 0} step(s)`} — no DOM or canvas pixel change detected`
      ).slice(0, 220),
    };
  }

  if (type === 'click' || type === 'click_visual' || type === 'click_at' || type === 'select_option' || type === 'double_click') {
    if (res.isCanvas && (type === 'click_at' || type === 'double_click')) {
      const coordDesc =
        typeof act?.x === 'number' && typeof act?.y === 'number'
          ? `(${Math.round(act.x)}, ${Math.round(act.y)})`
          : targetIdNorm || 'canvas';
      const verb = type === 'double_click' ? 'Double-clicked' : 'Clicked';
      if (res.changed === false) {
        return {
          tag: 'NO_EFFECT',
          targetLabel: `canvas ${coordDesc}`,
          summary: `${verb} canvas at ${coordDesc} with 0% pixel diff and unchanged DOM — may be empty space or slightly off-target (use zoom_inspect or hover_at for tiny canvas targets).`,
        };
      }
      const diffPct =
        typeof res.canvasDiffRatio === 'number' && res.canvasDiffRatio > 0
          ? ` (pixel diff=${(res.canvasDiffRatio * 100).toFixed(2)}%)`
          : '';
      return {
        tag: 'CONFIRMED_UPDATE',
        targetLabel: `canvas ${coordDesc}`,
        summary: `${verb} canvas at ${coordDesc} -> canvas/DOM updated${diffPct}`,
      };
    }

    if (preTargetNode && (preTargetNode.role === 'option' || preTargetNode.role === 'menuitem')) {
      const optTokens = preTargetNode.name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3);
      const anyControlUpdated = postSnap.nodes.some((pn) => {
        if (pn.role === 'option' || pn.role === 'menuitem') return false;
        const prevMatch = preSnap.byId.get(pn.id) || preSnap.nodes.find((o) => o.role === pn.role && o.name === pn.name);
        const valChanged = Boolean(pn.value && pn.value !== (prevMatch?.value || ''));
        const textChanged = Boolean(
          pn.name &&
          pn.name !== (prevMatch?.name || '') &&
          optTokens.some((tok) => pn.name.toLowerCase().includes(tok))
        );
        return valChanged || textChanged;
      });
      const inputHoldMatched = postSnap.nodes.some((pn) => {
        if (pn.role !== 'combobox' && pn.role !== 'textbox' && pn.role !== 'searchbox') return false;
        const valLow = pn.value.toLowerCase();
        return Boolean(valLow) && optTokens.some((tok) => valLow.includes(tok));
      });
      if (preSnap.options.length > 0 && postSnap.options.length === 0 && !anyControlUpdated && !inputHoldMatched) {
        return {
          tag: 'REVERTED_OR_UNCHANGED',
          targetLabel: `${preTargetNode.role} "${preTargetNode.name}"`,
          summary: `Clicked option "${preTargetNode.name}" and dropdown closed, but no field value updated to reflect "${preTargetNode.name}". Verify target field before moving on!`,
        };
      }
      return {
        tag: 'CONFIRMED_UPDATE',
        targetLabel: `${preTargetNode.role} "${preTargetNode.name}"`,
        summary: `Selected option "${preTargetNode.name}"${postSnap.options.length === 0 ? ' (dropdown committed)' : ''}.`,
      };
    }

    if (type === 'select_option') {
      const afterVal = postTargetNode?.value || String(act?.value ?? act?.text ?? '');
      return {
        tag: 'CONFIRMED_UPDATE',
        targetLabel: preTargetNode ? `${preTargetNode.role} "${preTargetNode.name}"` : targetIdNorm,
        beforeValue: preTargetNode?.value || '',
        afterValue: afterVal,
        summary: `Selected "${afterVal}" in ${preTargetNode ? `${preTargetNode.role} "${preTargetNode.name}"` : targetIdNorm}.`,
      };
    }

    if (postTree === preTree && !res.changed) {
      return {
        tag: 'NO_EFFECT',
        summary: `${type}${preTargetNode ? ` on ${preTargetNode.role} "${preTargetNode.name}"` : ''} left DOM and page content unchanged.`,
      };
    }

    const clickedDesc = preTargetNode
      ? `${preTargetNode.role} "${preTargetNode.name}"`
      : act?.text
        ? `"${String(act.text).slice(0, 50)}"`
        : typeof act?.x === 'number' && typeof act?.y === 'number'
          ? `(${Math.round(act.x)}, ${Math.round(act.y)})`
          : targetIdNorm || 'control';
    return {
      tag: 'CONFIRMED_UPDATE',
      targetLabel: clickedDesc,
      summary: `${type === 'double_click' ? 'Double-clicked' : 'Clicked'} ${clickedDesc} -> DOM updated (${postSnap.options.length > preSnap.options.length ? `${postSnap.options.length} popup options opened` : `${postSnap.nodes.length} elements`})`,
    };
  }

  if (type === 'drag_and_drop') {
    const tag: ActionOutcomeTag = res.changed ? 'CONFIRMED_UPDATE' : 'NO_EFFECT';
    return {
      tag,
      summary: String(res.message || (tag === 'CONFIRMED_UPDATE' ? 'Drag completed with visual/DOM change' : 'Drag produced no detected change')).slice(0, 200),
    };
  }

  if (type === 'read_page') {
    const ok = Boolean(res.success !== false);
    const partNum = Number(res.part || 1);
    const totalNum = Number(res.totalParts || 1);
    return {
      tag: ok ? 'CONFIRMED_UPDATE' : 'FAILED',
      summary: String(
        res.message ||
          (ok ? `read_page returned part ${partNum}/${totalNum}.` : 'read_page failed to extract page content.')
      ).slice(0, 7200),
    };
  }

  if (type === 'scroll') {
    const moved = Boolean(postState?.lastScrollResult?.moved);
    const treeChanged = postTree !== preTree;
    return {
      tag: moved && treeChanged ? 'EXECUTED' : 'NO_EFFECT',
      summary:
        moved && treeChanged
          ? `scroll revealed updated viewport content`
          : `scroll completed with no new controls/content`,
    };
  }

  return {
    tag: 'EXECUTED',
    summary: String(res.message || act?.summary || `${type} executed`).slice(0, 180),
  };
}
