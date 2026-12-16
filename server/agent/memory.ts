export const AGENT_MEMORY_LIMITS = {
  MAX_FAILED_ROUTES: 12,
  MAX_WORKING_NOTES: 16,
  MAX_FACTS: 24,
  MAX_CANDIDATES: 12,
  MAX_FAILED_ROUTE_CHARS: 120,
  MAX_FAILED_REASON_CHARS: 180,
  MAX_NOTE_CHARS: 320,
  MAX_KEY_CHARS: 80,
  MAX_VALUE_CHARS: 400,
  MAX_CANDIDATE_NAME_CHARS: 120,
  MAX_CANDIDATE_PRICE_CHARS: 60,
  MAX_CANDIDATE_SOURCE_CHARS: 100,
  MAX_CANDIDATE_DETAILS_CHARS: 240,
  MAX_SCRATCHPAD_CHARS: 1800,
  MAX_TOTAL_CHARS: 4800, // ~1,200 tokens compact general-purpose RAM
} as const;

export interface AgentMemoryState {
  scratchpad?: string;
  working_notes: string[];
  facts: Array<{ key: string; value: string }>;
  candidates: Array<{ name: string; price?: string; source?: string; details?: string }>;
  failed_routes: Array<{ route: string; reason: string }>;
}

export interface NormalizedAgentMemoryResult {
  memory: AgentMemoryState;
  stats: {
    failedRoutesCount: number;
    notesCount: number;
    factsCount: number;
    candidatesCount: number;
    scratchpadChars: number;
    totalChars: number;
    trimmedCount: number;
    nearLimit: boolean;
  };
}

export function extractNormalizedHost(rawInput: string): string {
  const s = String(rawInput || '').trim();
  if (!s || /\s/.test(s)) return '';
  if (/^(?:about|chrome|edge|file|javascript|data):/i.test(s)) return '';
  const hasProtocol = /^https?:\/\//i.test(s);
  if (!hasProtocol && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#].*)?$/i.test(s)) {
    return '';
  }
  try {
    const parsed = new URL(hasProtocol ? s : `https://${s}`);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function isKnownBlockedOrDeadPage(
  title: string,
  accessibilityTree: string,
  elementCount: number,
  aboveCount: number,
  belowCount: number
): boolean {
  const treeStr = String(accessibilityTree || '');
  const combinedHead = `${String(title || '').toLowerCase()} ${treeStr.slice(0, 1500).toLowerCase()}`;
  const hasBlockSignal =
    /\b(access denied|attention required|just a moment|robot check|are you human|verify you are a human|unusual traffic|pardon our interruption|request blocked|sorry! something went wrong|403 forbidden|error 403|429 too many requests|503 service unavailable|this site can'?t be reached|err_timed_out|err_connection|this page isn'?t working|sorry, you have been blocked)\b/i.test(
      combinedHead
    );
  if (hasBlockSignal) return true;
  const isDeadDom = elementCount <= 2 && aboveCount === 0 && belowCount === 0 && treeStr.trim().length < 65;
  return isDeadDom;
}

export function findMatchingFailedRoute(
  targetUrl: string,
  failedRoutes?: Array<{ route: string; reason: string }>,
  userPrompt?: string,
  myself?: boolean
): { route: string; reason: string } | null {
  if (!Array.isArray(failedRoutes) || failedRoutes.length === 0) return null;
  const targetHost = extractNormalizedHost(targetUrl);
  if (!targetHost) return null;

  for (const entry of failedRoutes) {
    if (!entry || !entry.route) continue;
    const entryHost = extractNormalizedHost(entry.route);
    if (!entryHost) continue;
    const isHostMatch =
      targetHost === entryHost ||
      targetHost.endsWith(`.${entryHost}`) ||
      entryHost.endsWith(`.${targetHost}`);
    if (!isHostMatch) continue;

    // Allow revisit ONLY when user starts a fresh non-autonomous turn explicitly naming that host
    const userExplicitlyRequested =
      !myself && Boolean(userPrompt) && String(userPrompt).toLowerCase().includes(entryHost);
    if (userExplicitlyRequested) continue;

    return { route: entry.route, reason: entry.reason };
  }
  return null;
}

export function normalizeAndBoundAgentMemory(raw: any): NormalizedAgentMemoryResult {
  const clip = (val: any, maxLen: number, preserveNewlines = false): string => {
    const rawStr = String(val ?? '');
    const s = preserveNewlines
      ? rawStr.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim()
      : rawStr.replace(/\s+/g, ' ').trim();
    return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
  };

  let trimmedCount = 0;

  // 1. failed_routes (highest priority — dedupe by normalized host or lowercase route)
  const failedRaw = Array.isArray(raw?.failed_routes) ? raw.failed_routes : [];
  const failedMap = new Map<string, { route: string; reason: string }>();
  for (const item of failedRaw) {
    if (!item || typeof item !== 'object') continue;
    const rawRoute = clip(item.route, AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTE_CHARS);
    if (!rawRoute) continue;
    const reason = clip(item.reason || 'Failed or blocked route', AGENT_MEMORY_LIMITS.MAX_FAILED_REASON_CHARS);
    const normHost = extractNormalizedHost(rawRoute);
    const dedupeKey = normHost || rawRoute.toLowerCase();
    if (failedMap.has(dedupeKey)) failedMap.delete(dedupeKey);
    failedMap.set(dedupeKey, { route: normHost || rawRoute, reason });
  }
  let failed_routes = Array.from(failedMap.values());
  if (failed_routes.length > AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES) {
    const overflow = failed_routes.length - AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES;
    trimmedCount += overflow;
    failed_routes = failed_routes.slice(overflow);
  }

  // 2. working_notes (keep latest order, case-insensitive dedupe)
  const notesRaw = Array.isArray(raw?.working_notes) ? raw.working_notes : [];
  const notesMap = new Map<string, string>();
  for (const item of notesRaw) {
    const clean = clip(item, AGENT_MEMORY_LIMITS.MAX_NOTE_CHARS);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (notesMap.has(key)) notesMap.delete(key);
    notesMap.set(key, clean);
  }
  let working_notes = Array.from(notesMap.values());
  if (working_notes.length > AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES) {
    const overflow = working_notes.length - AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES;
    trimmedCount += overflow;
    working_notes = working_notes.slice(overflow);
  }

  // 3. facts (dedupe by lowercased key keeping latest value)
  const factsRaw = Array.isArray(raw?.facts) ? raw.facts : [];
  const factsMap = new Map<string, { key: string; value: string }>();
  for (const item of factsRaw) {
    if (!item || typeof item !== 'object') continue;
    const key = clip(item.key, AGENT_MEMORY_LIMITS.MAX_KEY_CHARS);
    const value = clip(item.value, AGENT_MEMORY_LIMITS.MAX_VALUE_CHARS);
    if (!key || !value) continue;
    const normK = key.toLowerCase();
    if (factsMap.has(normK)) factsMap.delete(normK);
    factsMap.set(normK, { key, value });
  }
  let facts = Array.from(factsMap.values());
  if (facts.length > AGENT_MEMORY_LIMITS.MAX_FACTS) {
    const overflow = facts.length - AGENT_MEMORY_LIMITS.MAX_FACTS;
    trimmedCount += overflow;
    facts = facts.slice(overflow);
  }

  // 4. candidates (dedupe by lowercased name + source keeping latest entry)
  const candRaw = Array.isArray(raw?.candidates) ? raw.candidates : [];
  const candMap = new Map<string, { name: string; price?: string; source?: string; details?: string }>();
  for (const item of candRaw) {
    if (!item || typeof item !== 'object') continue;
    const name = clip(item.name, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_NAME_CHARS);
    if (!name) continue;
    const price = item.price !== undefined ? clip(item.price, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_PRICE_CHARS) : '';
    const source = item.source !== undefined ? clip(item.source, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_SOURCE_CHARS) : '';
    const details = item.details !== undefined ? clip(item.details, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_DETAILS_CHARS) : '';
    const entry: { name: string; price?: string; source?: string; details?: string } = { name };
    if (price) entry.price = price;
    if (source) entry.source = source;
    if (details) entry.details = details;
    const dedupeKey = `${name.toLowerCase()}|${source.toLowerCase()}`;
    if (candMap.has(dedupeKey)) candMap.delete(dedupeKey);
    candMap.set(dedupeKey, entry);
  }
  let candidates = Array.from(candMap.values());
  if (candidates.length > AGENT_MEMORY_LIMITS.MAX_CANDIDATES) {
    const overflow = candidates.length - AGENT_MEMORY_LIMITS.MAX_CANDIDATES;
    trimmedCount += overflow;
    candidates = candidates.slice(overflow);
  }

  // 5. Optional freeform scratchpad (preserves newlines for drafts, tables, multi-line notes)
  const rawScratchpad = typeof raw?.scratchpad === 'string' ? raw.scratchpad : '';
  const scratchpadClean = clip(rawScratchpad, AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS, true);
  if (rawScratchpad.trim().length > AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS) {
    trimmedCount++;
  }

  // 6. Enforce total serialized char budget (~1,200 tokens).
  // Prune working_notes -> candidates -> scratchpad -> facts -> failed_routes LAST so dead routes are preserved!
  const memory: NormalizedAgentMemoryResult['memory'] = {
    ...(scratchpadClean ? { scratchpad: scratchpadClean } : {}),
    failed_routes,
    working_notes,
    facts,
    candidates,
  };
  while (JSON.stringify(memory).length > AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS) {
    if (memory.working_notes.length > 0) {
      memory.working_notes.shift();
      trimmedCount++;
    } else if (memory.candidates.length > 0) {
      memory.candidates.shift();
      trimmedCount++;
    } else if (memory.scratchpad && memory.scratchpad.length > 200) {
      memory.scratchpad = `${memory.scratchpad.slice(0, Math.max(0, memory.scratchpad.length - 300)).trimEnd()}…`;
      trimmedCount++;
    } else if (memory.scratchpad) {
      delete memory.scratchpad;
      trimmedCount++;
    } else if (memory.facts.length > 0) {
      memory.facts.shift();
      trimmedCount++;
    } else if (memory.failed_routes.length > 0) {
      memory.failed_routes.shift();
      trimmedCount++;
    } else {
      break;
    }
  }

  const totalChars = JSON.stringify(memory).length;
  const scratchpadChars = memory.scratchpad ? memory.scratchpad.length : 0;
  const nearLimit =
    trimmedCount > 0 ||
    totalChars >= Math.round(AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS * 0.78) ||
    memory.working_notes.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES * 0.85) ||
    memory.facts.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_FACTS * 0.85) ||
    memory.candidates.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_CANDIDATES * 0.85) ||
    memory.failed_routes.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES * 0.85);

  return {
    memory,
    stats: {
      failedRoutesCount: memory.failed_routes.length,
      notesCount: memory.working_notes.length,
      factsCount: memory.facts.length,
      candidatesCount: memory.candidates.length,
      scratchpadChars,
      totalChars,
      trimmedCount,
      nearLimit,
    },
  };
}
