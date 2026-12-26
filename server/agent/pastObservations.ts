export interface PastObservationEntry {
  url: string;
  title: string;
  text: string;
  sig: string;
}

export const PAST_OBSERVATION_LIMITS = {
  MAX_ENTRIES: 3,
  MAX_CHARS_PER_ENTRY: 2000,
} as const;

const NOISE_CHROME_LABELS = new Set([
  'close',
  'menu',
  'open menu',
  'open sidebar',
  'close sidebar',
  'new thread',
  'settings',
  'appearance settings',
  'share',
  'clear',
  'more',
  'more options',
  'search by voice',
  'search by image',
  'google apps',
  'icon button',
  'previous',
  'prev',
  'next',
  'dismiss',
  'cancel',
  'ok',
  'okay',
  'back',
  'forward',
  'go back',
  'skip to content',
  'skip to main content',
  'scroll to top',
  'show more',
  'show less',
  'see more',
  'view more',
  'search',
  'submit',
  'apply',
  'reset',
  'save',
  'edit',
  'delete',
  'remove',
  'add',
  'copy',
  'retry',
  'done',
  'open',
  'skip',
  'sign in',
  'sign up',
  'log in',
  'login',
  'logout',
  'log out',
  'filter',
  'filters',
  'sort',
  'sort by',
  'add to cart',
  'buy now',
  'x',
  '+',
  '-',
  '−',
]);

const NOISE_ROLES = new Set([
  'none',
  'open_overlay',
  'scrollbar',
  'separator',
  'generic',
]);

function normalizeLabel(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNoiseChromeLabel(label: string): boolean {
  const low = label.toLowerCase().trim();
  if (!low || low.length <= 1) return true;
  if (NOISE_CHROME_LABELS.has(low)) return true;
  return false;
}

function normalizeUrlPath(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const p = u.pathname.length > 1 && u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : u.pathname;
    return `${u.origin}${p}`;
  } catch {
    return s.split('#')[0];
  }
}

/**
 * Converts a live VTR snapshot into compact, read-only page memory text:
 * - Strips all [el-X] IDs, @ (x, y) coordinates, link host hints, icon/aria chrome
 * - Drops generic action/chrome buttons ("Close", "Menu", "Clear", etc.)
 * - Preserves factual content: headings, prose/prices/ratings, link text,
 *   populated input/combobox values, and checked/selected states.
 */
export function toReadOnlyObservation(
  rawVtr: string,
  maxChars: number = PAST_OBSERVATION_LIMITS.MAX_CHARS_PER_ENTRY
): string {
  const src = String(rawVtr || '');
  if (!src.trim()) return '';

  const outLines: string[] = [];
  let prevOut = '';

  const pushLine = (line: string) => {
    const clean = normalizeLabel(line);
    if (!clean) return;
    if (clean === prevOut) return;
    outLines.push(clean);
    prevOut = clean;
  };

  for (const rawLine of src.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Drop viewport scroll metadata & layout wrapper noise
    if (/^\[(below|above) viewport:/i.test(trimmed)) continue;
    if (NOISE_ROLES.has(trimmed.toLowerCase())) continue;

    // Interactive element line: `- [el-12] role "Name" (value: "Val") [extras] (-> host) @ (x, y)`
    const elMatch = trimmed.match(/^-\s*\[el-\d+\]\s+([a-z0-9_-]+)\s+"([^"]*)"(.*)$/i);
    if (elMatch) {
      const role = elMatch[1].toLowerCase();
      const name = normalizeLabel(elMatch[2]);
      const tail = elMatch[3] || '';

      const valMatch = tail.match(/\(value:\s*"([^"]*)"\)/i);
      const value = valMatch ? normalizeLabel(valMatch[1]) : '';
      const isChecked = /\bchecked:\s*true\b/i.test(tail);
      const isSelected = /\bselected:\s*true\b/i.test(tail);

      // Inputs / comboboxes / searchboxes: keep only when they hold a value
      if (role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton') {
        if (value) {
          pushLine(`${name || role}: "${value}"`);
        }
        continue;
      }

      // Checked / selected toggles, radios, checkboxes, tabs
      if (isChecked || isSelected) {
        if (name) {
          pushLine(`${name} [${isChecked ? 'checked' : 'selected'}]`);
        }
        continue;
      }

      // Unchecked checkboxes/radios/switches add noise unless needed; skip generic buttons
      if (role === 'checkbox' || role === 'radio' || role === 'switch') {
        continue;
      }

      if (role === 'button') {
        if (!name || isNoiseChromeLabel(name)) continue;
        // Keep data-bearing buttons (prices, counts, dates, multi-word info); skip short generic action buttons
        const wordCount = name.split(/\s+/).length;
        const hasDataSignal = /[\d$₹€£%]/.test(name) || wordCount >= 3;
        if (!hasDataSignal) continue;
        pushLine(name);
        continue;
      }

      // Links, options, menuitems, gridcells: keep readable text minus chrome noise
      if (name && !isNoiseChromeLabel(name)) {
        pushLine(name);
      }
      continue;
    }

    // Headings: `heading [1] "Title"`
    const headingMatch = trimmed.match(/^heading(?:\s*\[\d+\])?\s+"([^"]+)"/i);
    if (headingMatch) {
      pushLine(`# ${headingMatch[1]}`);
      continue;
    }

    // Plain prose text: `text "..."`
    const textMatch = trimmed.match(/^text\s+"([^"]+)"$/i);
    if (textMatch) {
      pushLine(textMatch[1]);
      continue;
    }

    // Structural labels with quoted titles (card, dialog [modal], popover, group, row, etc.)
    const containerMatch = trimmed.match(
      /^(card|dialog|popover|group|row|section|article|region|list|table)(?:\s+\[modal\])?\s+"([^"]+)"/i
    );
    if (containerMatch) {
      const tag = containerMatch[1].toLowerCase();
      const label = containerMatch[2];
      const isModal = /\[modal\]/i.test(trimmed);
      if (tag === 'dialog' && isModal) {
        pushLine(`[modal] ${label}`);
      } else {
        pushLine(label);
      }
      continue;
    }

    // Keep fallback plain text lines only if they contain no element IDs/coords
    if (!/^-\s*\[el-\d+\]/i.test(trimmed) && !/^(header|footer|nav|navigation|main|form|item|none|toolbar|banner|complementary)\b/i.test(trimmed)) {
      const stripped = trimmed
        .replace(/\[el-\d+\]\s*/gi, '')
        .replace(/@\s*\(\s*\d+\s*,\s*\d+\s*\)/g, '')
        .replace(/\(->\s*[^)]+\)/g, '')
        .replace(/\[icon:[^\]]*\]/gi, '')
        .trim();
      if (stripped && !isNoiseChromeLabel(stripped)) {
        pushLine(stripped);
      }
    }
  }

  let joined = outLines.join('\n');
  if (joined.length > maxChars) {
    const cut = joined.slice(0, maxChars);
    const lastNl = cut.lastIndexOf('\n');
    joined = (lastNl > maxChars * 0.5 ? cut.slice(0, lastNl) : cut).trimEnd() + '\n…';
  }
  return joined;
}

function buildObservationSig(url: string, text: string): string {
  const pathPart = normalizeUrlPath(url).toLowerCase();
  const textPart = text.slice(0, 600).toLowerCase().replace(/\s+/g, ' ').trim();
  return `${pathPart}|${textPart}`;
}

function tokenJaccard(a: string, b: string): number {
  const tokA = new Set(a.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2));
  const tokB = new Set(b.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2));
  if (tokA.size === 0 && tokB.size === 0) return 1;
  if (tokA.size === 0 || tokB.size === 0) return 0;
  let inter = 0;
  for (const t of tokA) {
    if (tokB.has(t)) inter++;
  }
  return inter / (tokA.size + tokB.size - inter);
}

/**
 * Appends a read-only observation snapshot to a bounded rolling window (default max 3).
 * - Skips exact duplicates.
 * - Replaces the latest entry in-place when on the same URL path with >= 85% token overlap,
 *   so minor focus/dropdown changes don't evict an older distinct screen.
 */
export function appendPastObservation(
  prevList: unknown,
  candidate: { url?: string; title?: string; accessibilityTree?: string },
  limit: number = PAST_OBSERVATION_LIMITS.MAX_ENTRIES
): PastObservationEntry[] {
  const base: PastObservationEntry[] = Array.isArray(prevList)
    ? prevList
        .filter((e: any) => e && typeof e.text === 'string' && e.text.trim().length > 0)
        .map((e: any) => ({
          url: String(e.url || ''),
          title: String(e.title || ''),
          text: String(e.text || ''),
          sig: String(e.sig || buildObservationSig(String(e.url || ''), String(e.text || ''))),
        }))
    : [];

  const text = toReadOnlyObservation(String(candidate?.accessibilityTree || ''));
  if (!text) return base.slice(-limit);

  const url = String(candidate?.url || '').trim();
  const title = String(candidate?.title || '').trim().slice(0, 120);
  const sig = buildObservationSig(url, text);
  const entry: PastObservationEntry = { url, title, text, sig };

  if (base.length > 0) {
    const last = base[base.length - 1];
    if (last.sig === sig) {
      return base.slice(-limit);
    }
    if (
      normalizeUrlPath(last.url) === normalizeUrlPath(url) &&
      tokenJaccard(last.text, text) >= 0.85
    ) {
      return [...base.slice(0, -1), entry].slice(-limit);
    }
  }

  return [...base, entry].slice(-limit);
}
