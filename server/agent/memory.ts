export const AGENT_MEMORY_LIMITS = {
  MAX_FAILED_ROUTES: 12,
  MAX_ENTRIES: 50,
  MAX_FAILED_ROUTE_CHARS: 120,
  MAX_FAILED_REASON_CHARS: 180,
  MAX_ENTRY_CHARS: 900,
  MAX_TOTAL_CHARS: 12000, // ~3,000 tokens generous persistent RAM (only consumes what is saved)
} as const;

export interface AgentMemoryEntry {
  id: number;
  text: string;
}

export interface AgentMemoryState {
  entries: AgentMemoryEntry[];
  next_id: number;
  failed_routes: Array<{ route: string; reason: string }>;
}

export interface NormalizedAgentMemoryResult {
  memory: AgentMemoryState;
  stats: {
    failedRoutesCount: number;
    entriesCount: number;
    entriesChars: number;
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

function clipMemoryText(val: any, maxLen: number): string {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function parseStableEntryId(rawId: unknown): number | null {
  if (typeof rawId === 'number' && Number.isFinite(rawId) && rawId > 0) {
    return Math.floor(rawId);
  }
  if (typeof rawId === 'string') {
    const match = rawId.match(/\d+/);
    if (match) {
      const n = Number(match[0]);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
  }
  return null;
}

function formatAnyMemoryItemToText(item: unknown): string {
  if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
    return clipMemoryText(item, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
  }
  if (!item || typeof item !== 'object') return '';
  const obj = item as Record<string, any>;
  if (typeof obj.text === 'string' && obj.text.trim()) {
    return clipMemoryText(obj.text, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
  }
  if (typeof obj.info === 'string' && obj.info.trim()) {
    return clipMemoryText(obj.info, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
  }
  if (typeof obj.key === 'string' && obj.value !== undefined) {
    return clipMemoryText(`${obj.key}: ${obj.value}`, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
  }
  if (typeof obj.name === 'string' && obj.name.trim()) {
    const parts = [obj.name.trim()];
    if (obj.price) parts.push(String(obj.price).trim());
    if (obj.source) parts.push(String(obj.source).trim());
    if (obj.details) parts.push(String(obj.details).trim());
    return clipMemoryText(parts.join(' | '), AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
  }
  if (typeof obj.value === 'string' && obj.value.trim()) {
    return clipMemoryText(obj.value, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
  }
  try {
    return clipMemoryText(JSON.stringify(obj), AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
  } catch {
    return '';
  }
}

function extractLegacyItems(raw: any): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const out: string[] = [];
  if (typeof raw.scratchpad === 'string' && raw.scratchpad.trim()) {
    for (const line of raw.scratchpad.split(/\r?\n/)) {
      const clean = clipMemoryText(line, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
      if (clean) out.push(clean);
    }
  }
  if (Array.isArray(raw.working_notes)) {
    for (const note of raw.working_notes) {
      const clean = formatAnyMemoryItemToText(note);
      if (clean) out.push(clean);
    }
  }
  if (Array.isArray(raw.facts)) {
    for (const f of raw.facts) {
      const clean = formatAnyMemoryItemToText(f);
      if (clean) out.push(clean);
    }
  }
  if (Array.isArray(raw.candidates)) {
    for (const c of raw.candidates) {
      const clean = formatAnyMemoryItemToText(c);
      if (clean) out.push(clean);
    }
  }
  return out;
}

export function normalizeAndBoundAgentMemory(raw: any): NormalizedAgentMemoryResult {
  let trimmedCount = 0;

  // 1. failed_routes (highest priority — dedupe by normalized host or lowercase route)
  const failedRaw = Array.isArray(raw?.failed_routes) ? raw.failed_routes : [];
  const failedMap = new Map<string, { route: string; reason: string }>();
  for (const item of failedRaw) {
    if (!item || typeof item !== 'object') continue;
    const rawRoute = clipMemoryText(item.route, AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTE_CHARS);
    if (!rawRoute) continue;
    const reason = clipMemoryText(
      item.reason || 'Failed or blocked route',
      AGENT_MEMORY_LIMITS.MAX_FAILED_REASON_CHARS
    );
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

  // 2. Indexed freeform entries (with seamless fallback for legacy fields or add_info)
  const rawEntries: Array<{ id: number; text: string }> = [];
  let maxSeenId = 0;

  if (Array.isArray(raw?.entries)) {
    for (const item of raw.entries) {
      const text =
        item && typeof item === 'object'
          ? formatAnyMemoryItemToText(item)
          : clipMemoryText(item, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
      if (!text) continue;
      const parsedId = item && typeof item === 'object' ? parseStableEntryId(item.id) : null;
      const assignedId = parsedId !== null ? parsedId : maxSeenId + 1;
      if (assignedId > maxSeenId) maxSeenId = assignedId;
      rawEntries.push({ id: assignedId, text });
    }
  } else {
    const legacyTexts = [
      ...extractLegacyItems(raw),
      ...(Array.isArray(raw?.add_info)
        ? raw.add_info.map((x: unknown) => formatAnyMemoryItemToText(x)).filter(Boolean)
        : typeof raw?.add_info === 'string' && raw.add_info.trim()
          ? [formatAnyMemoryItemToText(raw.add_info)]
          : []),
    ];
    for (const text of legacyTexts) {
      maxSeenId += 1;
      rawEntries.push({ id: maxSeenId, text });
    }
  }

  // Deduplicate exact case-insensitive texts keeping latest ID & avoid duplicate IDs
  const seenTextMap = new Map<string, AgentMemoryEntry>();
  const usedIds = new Set<number>();
  for (const entry of rawEntries) {
    let entryId = entry.id;
    while (usedIds.has(entryId)) {
      maxSeenId += 1;
      entryId = maxSeenId;
    }
    usedIds.add(entryId);
    const normText = entry.text.toLowerCase();
    if (seenTextMap.has(normText)) {
      seenTextMap.delete(normText);
    }
    seenTextMap.set(normText, { id: entryId, text: entry.text });
  }

  let entries = Array.from(seenTextMap.values());
  if (entries.length > AGENT_MEMORY_LIMITS.MAX_ENTRIES) {
    const overflow = entries.length - AGENT_MEMORY_LIMITS.MAX_ENTRIES;
    trimmedCount += overflow;
    entries = entries.slice(overflow);
  }

  const parsedNextId = parseStableEntryId(raw?.next_id);
  const next_id = Math.max(parsedNextId ?? 1, maxSeenId + 1);

  // 3. Enforce total char budget (~2,000 tokens). Prune oldest entries first, failed_routes LAST!
  const memory: AgentMemoryState = {
    entries,
    next_id,
    failed_routes,
  };
  while (JSON.stringify(memory).length > AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS) {
    if (memory.entries.length > 0) {
      memory.entries.shift();
      trimmedCount++;
    } else if (memory.failed_routes.length > 0) {
      memory.failed_routes.shift();
      trimmedCount++;
    } else {
      break;
    }
  }

  const totalChars = JSON.stringify(memory).length;
  const entriesChars = memory.entries.reduce((acc, e) => acc + e.text.length, 0);
  const nearLimit =
    trimmedCount > 0 ||
    totalChars >= Math.round(AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS * 0.8) ||
    memory.entries.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_ENTRIES * 0.85) ||
    memory.failed_routes.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES * 0.85);

  return {
    memory,
    stats: {
      failedRoutesCount: memory.failed_routes.length,
      entriesCount: memory.entries.length,
      entriesChars,
      totalChars,
      trimmedCount,
      nearLimit,
    },
  };
}

export function mergeAgentMemoryPatch(
  incomingStateOrRaw: NormalizedAgentMemoryResult | AgentMemoryState | Record<string, any> | null | undefined,
  patchRaw: any
): NormalizedAgentMemoryResult {
  const incomingState: NormalizedAgentMemoryResult =
    incomingStateOrRaw &&
    typeof incomingStateOrRaw === 'object' &&
    'memory' in incomingStateOrRaw &&
    'stats' in incomingStateOrRaw
      ? (incomingStateOrRaw as NormalizedAgentMemoryResult)
      : normalizeAndBoundAgentMemory(incomingStateOrRaw);

  if (!patchRaw || typeof patchRaw !== 'object') {
    return incomingState;
  }

  const incoming = incomingState.memory;

  // If caller already passed normalized internal state { entries: [...] }, preserve/merge safely
  if (Array.isArray(patchRaw.entries) && !patchRaw.add_info && !patchRaw.update_info && !patchRaw.del_info) {
    return normalizeAndBoundAgentMemory({
      entries: patchRaw.entries,
      next_id: patchRaw.next_id ?? incoming.next_id,
      failed_routes: Array.isArray(patchRaw.failed_routes) && patchRaw.failed_routes.length > 0
        ? [...incoming.failed_routes, ...patchRaw.failed_routes]
        : incoming.failed_routes,
    });
  }

  let entries: AgentMemoryEntry[] = incoming.entries.map((e) => ({ ...e }));
  let nextId = incoming.next_id;

  // 1. del_info: remove specified stable entry IDs without renumbering remaining entries
  const delIds = new Set<number>();
  const rawDelList = Array.isArray(patchRaw.del_info)
    ? patchRaw.del_info
    : patchRaw.del_info !== undefined && patchRaw.del_info !== null
      ? [patchRaw.del_info]
      : [];
  for (const rawId of rawDelList) {
    const idNum = parseStableEntryId(rawId);
    if (idNum !== null) delIds.add(idNum);
  }
  if (delIds.size > 0) {
    entries = entries.filter((e) => !delIds.has(e.id));
  }

  // 2. update_info: update existing entries by stable ID in-place (array or { "1": "text" } map)
  const updateItems: Array<{ id: number; text: string }> = [];
  if (Array.isArray(patchRaw.update_info)) {
    for (const item of patchRaw.update_info) {
      if (!item || typeof item !== 'object') continue;
      const idNum = parseStableEntryId((item as any).id);
      if (idNum === null) continue;
      const rawTxt =
        (item as any).text ?? (item as any).info ?? (item as any).value ?? (item as any).note ?? '';
      const text = clipMemoryText(rawTxt, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS);
      updateItems.push({ id: idNum, text });
    }
  } else if (patchRaw.update_info && typeof patchRaw.update_info === 'object') {
    for (const [k, v] of Object.entries(patchRaw.update_info)) {
      const idNum = parseStableEntryId(k);
      if (idNum === null) continue;
      const text = formatAnyMemoryItemToText(v);
      updateItems.push({ id: idNum, text });
    }
  }
  for (const upd of updateItems) {
    const targetIdx = entries.findIndex((e) => e.id === upd.id);
    if (targetIdx === -1) continue;
    if (!upd.text) {
      entries.splice(targetIdx, 1);
    } else {
      entries[targetIdx] = { id: upd.id, text: upd.text };
    }
  }

  // 3. add_info (plus seamless support if model emits legacy keys): append new entries
  const existingNormTexts = new Set(entries.map((e) => e.text.toLowerCase()));
  const rawAdditions: unknown[] = Array.isArray(patchRaw.add_info)
    ? patchRaw.add_info
    : patchRaw.add_info !== undefined && patchRaw.add_info !== null
      ? [patchRaw.add_info]
      : [];
  const legacyAdditions = extractLegacyItems(patchRaw);

  for (const candidate of [...rawAdditions, ...legacyAdditions]) {
    const text = formatAnyMemoryItemToText(candidate);
    if (!text) continue;
    const norm = text.toLowerCase();
    if (existingNormTexts.has(norm)) continue;
    existingNormTexts.add(norm);
    entries.push({ id: nextId, text });
    nextId += 1;
  }

  // 4. failed_routes (always protected unless explicit reset requested)
  const nextFailedRoutes = Array.isArray(patchRaw.failed_routes) && patchRaw.failed_routes.length > 0
    ? [...incoming.failed_routes, ...patchRaw.failed_routes]
    : incoming.failed_routes;

  return normalizeAndBoundAgentMemory({
    entries,
    next_id: nextId,
    failed_routes: nextFailedRoutes,
  });
}

export function extractAgentMemoryDelta(rawPatch: any): Record<string, any> {
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return {};
  }
  const delta: Record<string, any> = {};

  const rawDelList = Array.isArray(rawPatch.del_info)
    ? rawPatch.del_info
    : rawPatch.del_info !== undefined && rawPatch.del_info !== null
      ? [rawPatch.del_info]
      : [];
  const delIds: number[] = [];
  for (const rawId of rawDelList) {
    const idNum = parseStableEntryId(rawId);
    if (idNum !== null) delIds.push(idNum);
  }
  if (delIds.length > 0) delta.del_info = delIds;

  const updates: Array<{ id: number; text: string }> = [];
  if (Array.isArray(rawPatch.update_info)) {
    for (const item of rawPatch.update_info) {
      if (!item || typeof item !== 'object') continue;
      const idNum = parseStableEntryId((item as any).id);
      if (idNum === null) continue;
      const rawTxt =
        (item as any).text ?? (item as any).info ?? (item as any).value ?? (item as any).note ?? '';
      updates.push({ id: idNum, text: clipMemoryText(rawTxt, AGENT_MEMORY_LIMITS.MAX_ENTRY_CHARS) });
    }
  } else if (rawPatch.update_info && typeof rawPatch.update_info === 'object') {
    for (const [k, v] of Object.entries(rawPatch.update_info)) {
      const idNum = parseStableEntryId(k);
      if (idNum === null) continue;
      updates.push({ id: idNum, text: formatAnyMemoryItemToText(v) });
    }
  }
  if (updates.length > 0) delta.update_info = updates;

  const rawAdditions: unknown[] = Array.isArray(rawPatch.add_info)
    ? rawPatch.add_info
    : rawPatch.add_info !== undefined && rawPatch.add_info !== null
      ? [rawPatch.add_info]
      : [];
  const legacyAdditions = Array.isArray(rawPatch.entries) ? [] : extractLegacyItems(rawPatch);
  const addInfo = [...rawAdditions, ...legacyAdditions]
    .map((candidate) => formatAnyMemoryItemToText(candidate))
    .filter(Boolean);
  if (addInfo.length > 0) delta.add_info = addInfo;

  if (Array.isArray(rawPatch.failed_routes) && rawPatch.failed_routes.length > 0) {
    const failedRoutes: Array<{ route: string; reason: string }> = [];
    for (const item of rawPatch.failed_routes) {
      if (!item || typeof item !== 'object') continue;
      const route = clipMemoryText((item as any).route, AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTE_CHARS);
      if (!route) continue;
      const reason = clipMemoryText(
        (item as any).reason || 'Failed or blocked route',
        AGENT_MEMORY_LIMITS.MAX_FAILED_REASON_CHARS
      );
      failedRoutes.push({ route, reason });
    }
    if (failedRoutes.length > 0) delta.failed_routes = failedRoutes;
  }

  return delta;
}

