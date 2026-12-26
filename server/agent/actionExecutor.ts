import { parseAxtSnapshot, validateNavigationUrlProvenance } from '../../actionVerification.ts';
import { timeExecVtr } from '../../chromium/execTiming.ts';
import { coerceFiniteNumber, normalizeActionPayload, normalizeActionType } from './decisionGuardrails.ts';
import { findMatchingFailedRoute } from './memory.ts';

export function resolveRequestedTabId(act: any, preState: any): string | null {
  const tabs: Array<{ id: string; title?: string; url?: string }> = Array.isArray(preState?.tabs)
    ? preState.tabs
    : [];
  if (tabs.length === 0) return null;

  const activeId = String(preState?.activeTabId || '');
  const rawCandidate = String(act?.tab_id || act?.target || act?.text || act?.url || '').trim();
  const clean = rawCandidate
    .replace(/^\[+/, '')
    .replace(/\]+$/, '')
    .replace(/^tab_id\s*=\s*["']?/i, '')
    .replace(/["']$/, '')
    .trim();

  if (clean) {
    const exact = tabs.find((t) => String(t.id) === clean);
    if (exact) return String(exact.id);

    const lower = clean.toLowerCase();
    const ci = tabs.find((t) => String(t.id).toLowerCase() === lower);
    if (ci) return String(ci.id);

    if (/^\d+$/.test(clean)) {
      const asTab = tabs.find((t) => String(t.id).toLowerCase() === `tab-${clean}`);
      if (asTab) return String(asTab.id);
      const idx = Number(clean) - 1;
      if (idx >= 0 && idx < tabs.length) return String(tabs[idx].id);
      return null;
    }

    if (/^tab[-_]\d+$/i.test(clean)) {
      return null;
    }

    const orderedTabs = [
      ...tabs.filter((t) => String(t.id) !== activeId),
      ...tabs.filter((t) => String(t.id) === activeId),
    ];
    for (const t of orderedTabs) {
      const hay = `${t.title || ''} ${t.url || ''}`.toLowerCase();
      if (hay.includes(lower)) return String(t.id);
    }

    const tokens = lower.split(/[^a-z0-9]+/).filter((tok) => tok.length >= 3);
    let bestId: string | null = null;
    let bestScore = 0;
    let tied = false;
    for (const t of orderedTabs) {
      const hay = `${t.title || ''} ${t.url || ''}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = String(t.id);
        tied = false;
      } else if (score > 0 && score === bestScore) {
        tied = true;
      }
    }
    return bestScore > 0 && !tied ? bestId : null;
  }

  // Fallback when model omitted tab_id/target: match act.summary tokens against non-active tabs
  const stopWords = new Set([
    'switch', 'switching', 'close', 'closing', 'tab', 'tabs', 'open', 'opened',
    'active', 'back', 'page', 'compare', 'options', 'data', 'check', 'view',
    'before', 'with', 'into', 'from', 'that', 'this', 'the', 'and', 'for', 'are', 'get',
  ]);
  const summaryTokens = String(act?.summary || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 3 && !stopWords.has(tok));
  const candidates = tabs.filter((t) => String(t.id) !== activeId);

  if (summaryTokens.length > 0 && candidates.length > 0) {
    let bestId: string | null = null;
    let bestScore = 0;
    let tied = false;
    for (const t of candidates) {
      const hay = `${t.title || ''} ${t.url || ''}`.toLowerCase();
      let score = 0;
      for (const tok of summaryTokens) {
        if (hay.includes(tok)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = String(t.id);
        tied = false;
      } else if (score > 0 && score === bestScore) {
        tied = true;
      }
    }
    if (bestScore > 0 && !tied) return bestId;
  }

  if (String(act?.type || '').toLowerCase() === 'switch_tab' && candidates.length === 1) {
    return String(candidates[0].id);
  }

  return null;
}

export async function executeBrowserAction(
  browserManager: any,
  act: any,
  preState?: any,
  options?: {
    isPauseWait?: boolean;
    failedRoutes?: Array<{ route: string; reason: string }>;
    userPrompt?: string;
    myself?: boolean;
    agentMemory?: any;
    history?: any[];
  }
): Promise<{
  executionResult: any;
  updatedBrowserState: any;
  failed: boolean;
  errorMessage?: string;
}> {
  let executionResult: any = null;
  let updatedBrowserState: any = null;
  let failed = false;
  let errorMessage: string | undefined;
  const isChromiumManager = 'clickVisual' in browserManager;
  const actionStateOpts = isChromiumManager ? { skipScreenshot: true } : undefined;

  if (act) {
    try {
      normalizeActionPayload(act);
      const actType = normalizeActionType(act.type);
      const coordX = coerceFiniteNumber(act.x);
      const coordY = coerceFiniteNumber(act.y);
      const hasCoords = coordX !== undefined && coordY !== undefined;

      if (actType === 'click') {
        const clickTarget = String(act.target || '').trim();
        let clickText = String(act.text || '').trim();
        let clickRole = act.role ? String(act.role).trim() : undefined;
        const clickRegion = act.region;
        if (clickTarget && isChromiumManager && (!clickText || !clickRole) && preState?.accessibilityTree) {
          const cleanId = clickTarget.replace(/^\[+|\]+$/g, '').trim().toLowerCase();
          if (/^el-\d+$/.test(cleanId)) {
            const snapNode = parseAxtSnapshot(String(preState.accessibilityTree)).byId.get(cleanId);
            if (snapNode) {
              if (!clickText && snapNode.name && snapNode.name.trim().length >= 2) {
                clickText = snapNode.name.trim();
              }
              if (!clickRole && snapNode.role) {
                clickRole = snapNode.role;
              }
            }
          }
        }
        if (clickTarget) {
          if (isChromiumManager) {
            const clickOpts = {
              ...actionStateOpts,
              ...(clickText ? { text: clickText } : {}),
              ...(clickRole ? { role: clickRole } : {}),
              ...(clickRegion ? { region: clickRegion } : {}),
              ...(hasCoords ? { x: coordX, y: coordY } : {}),
            };
            executionResult = await browserManager.click(clickTarget, clickOpts);
          } else {
            executionResult = await browserManager.click(clickTarget);
          }
        } else if (clickText) {
          if (isChromiumManager) {
            const visualOpts = {
              ...actionStateOpts,
              ...(clickRole ? { role: clickRole } : {}),
              ...(clickRegion ? { region: clickRegion } : {}),
            };
            executionResult = await browserManager.clickVisual(clickText, coordX, coordY, visualOpts);
          } else {
            executionResult = await browserManager.click(clickText);
          }
        } else if (hasCoords) {
          if (isChromiumManager && 'clickAt' in browserManager) {
            executionResult = await browserManager.clickAt(coordX, coordY, actionStateOpts);
          } else if ('mouseClickCoordinates' in browserManager) {
            updatedBrowserState = await browserManager.mouseClickCoordinates(coordX, coordY);
          } else {
            failed = true;
            errorMessage = 'Coordinate click requires Chromium engine or mouseClickCoordinates support.';
          }
        } else {
          failed = true;
          errorMessage = 'click requires a target ("el-X"), visible text, or (x, y) coordinates.';
        }
      } else if (actType === 'double_click') {
        const dblTarget = String(act.target || '').trim();
        const dblText = String(act.text || '').trim();
        if (!dblTarget && !dblText && !hasCoords) {
          failed = true;
          errorMessage = 'double_click requires target ("el-X"), visible text, or (x, y) coordinates.';
        } else if (isChromiumManager && 'doubleClick' in browserManager) {
          const dblOpts = dblText ? { ...actionStateOpts, text: dblText } : actionStateOpts;
          executionResult = await (browserManager as any).doubleClick(dblTarget, coordX, coordY, dblOpts);
        } else if ('doubleClick' in browserManager) {
          executionResult = await (browserManager as any).doubleClick(dblTarget || dblText, coordX, coordY);
        } else if (dblTarget || dblText) {
          executionResult = await browserManager.click(dblTarget || dblText);
        } else {
          failed = true;
          errorMessage = 'Coordinate double_click requires Chromium engine.';
        }
      } else if (actType === 'click_visual') {
        const rawVisualText = String(act.text || '').trim();
        const rawVisualTarget = String(act.target || '').trim();
        const visualRole = act.role ? String(act.role).trim() : undefined;
        const visualRegion = act.region;
        const strippedTargetId = rawVisualTarget.replace(/^\[+|\]+$/g, '').trim();
        const strippedTextId = rawVisualText.replace(/^\[+|\]+$/g, '').trim();
        const elementIdCandidate = /^el-\d+$/i.test(strippedTargetId)
          ? strippedTargetId
          : !rawVisualTarget && /^el-\d+$/i.test(strippedTextId)
            ? strippedTextId
            : '';

        if (elementIdCandidate && (!rawVisualText || /^\[?el-\d+\]?$/i.test(rawVisualText))) {
          // Guardrail: model passed an accessibility ID (el-X or [el-X]) to click_visual; route cleanly to primary click(el-X).
          executionResult = isChromiumManager
            ? await browserManager.click(elementIdCandidate, actionStateOpts)
            : await browserManager.click(elementIdCandidate);
        } else if (rawVisualText || rawVisualTarget || hasCoords) {
          if (isChromiumManager) {
            const visualOpts = {
              ...actionStateOpts,
              ...(visualRole ? { role: visualRole } : {}),
              ...(visualRegion ? { region: visualRegion } : {}),
            };
            executionResult = await browserManager.clickVisual(rawVisualText || rawVisualTarget, coordX, coordY, visualOpts);
          } else if (rawVisualText || rawVisualTarget) {
            executionResult = await browserManager.click(rawVisualText || rawVisualTarget);
          } else if ('mouseClickCoordinates' in browserManager && hasCoords) {
            updatedBrowserState = await browserManager.mouseClickCoordinates(coordX, coordY);
          } else {
            failed = true;
            errorMessage = 'click_visual requires Chromium engine or a visible text label.';
          }
        } else {
          failed = true;
          errorMessage = 'click_visual requires a visible text label, target, or (x, y) coordinates.';
        }
      } else if (actType === 'click_at') {
        if (!hasCoords) {
          failed = true;
          errorMessage = 'click_at requires numeric (x, y) viewport coordinates.';
        } else if (isChromiumManager && 'clickAt' in browserManager) {
          executionResult = await browserManager.clickAt(coordX, coordY, actionStateOpts);
        } else if ('mouseClickCoordinates' in browserManager) {
          updatedBrowserState = await browserManager.mouseClickCoordinates(coordX, coordY);
        } else {
          failed = true;
          errorMessage = 'click_at coordinate fallback is only supported in Cloud/Mini Chromium mode.';
        }
      } else if (actType === 'right_click') {
        const rightTarget = String(act.target || '').trim();
        const rightText = String(act.text || '').trim();
        if (!rightTarget && !rightText && !hasCoords) {
          failed = true;
          errorMessage = 'right_click requires target ("el-X"), visible text, or (x, y) coordinates.';
        } else if (isChromiumManager) {
          const rightOpts = {
            ...actionStateOpts,
            ...(hasCoords ? { x: coordX, y: coordY } : {}),
            ...(rightText ? { text: rightText } : {}),
          };
          executionResult = await browserManager.rightClick(rightTarget, rightOpts);
        } else {
          executionResult = await browserManager.rightClick(rightTarget || rightText, coordX, coordY);
        }
      } else if (actType === 'hover') {
        const hoverTarget = String(act.target || '').trim();
        const hoverText = String(act.text || '').trim();
        if (!hoverTarget && !hoverText && !hasCoords) {
          failed = true;
          errorMessage = 'hover requires target ("el-X"), visible text, or (x, y) coordinates.';
        } else if (!hoverTarget && !hoverText && hasCoords) {
          if (isChromiumManager && 'hoverAt' in browserManager) {
            executionResult = await browserManager.hoverAt(coordX, coordY, actionStateOpts);
          } else {
            executionResult = await browserManager.hover('', coordX, coordY);
          }
        } else if (isChromiumManager) {
          const hoverOpts = hoverText ? { ...actionStateOpts, text: hoverText } : actionStateOpts;
          executionResult = await browserManager.hover(hoverTarget || hoverText, hoverOpts);
        } else {
          executionResult = await browserManager.hover(hoverTarget || hoverText);
        }
      } else if (actType === 'hover_at') {
        if (!hasCoords) {
          failed = true;
          errorMessage = 'hover_at requires numeric (x, y) viewport coordinates.';
        } else if (isChromiumManager && 'hoverAt' in browserManager) {
          executionResult = await browserManager.hoverAt(coordX, coordY, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'hover_at requires Chromium engine.';
        }
      } else if (actType === 'zoom_inspect') {
        if (!hasCoords) {
          failed = true;
          errorMessage = 'zoom_inspect requires numeric (x, y) viewport coordinates.';
        } else if (isChromiumManager && 'zoomInspect' in browserManager) {
          executionResult = await browserManager.zoomInspect(coordX, coordY, coerceFiniteNumber(act.radius), actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'zoom_inspect requires Chromium engine.';
        }
      } else if (actType === 'paste_data') {
        const rawPaste = String(act.value ?? act.data ?? act.text ?? '');
        if (!rawPaste) {
          failed = true;
          errorMessage = 'paste_data requires non-empty value/data text.';
        } else if (isChromiumManager && 'pasteData' in browserManager) {
          executionResult = await browserManager.pasteData(
            {
              data: rawPaste,
              format: act.format || 'text',
              target: act.target,
            },
            actionStateOpts
          );
        } else {
          failed = true;
          errorMessage = 'paste_data requires Chromium engine.';
        }
      } else if (actType === 'copy_read') {
        if (isChromiumManager && 'copyRead' in browserManager) {
          executionResult = await browserManager.copyRead(
            {
              selectAll: Boolean(act.select_all),
              target: act.target,
            },
            actionStateOpts
          );
        } else {
          failed = true;
          errorMessage = 'copy_read requires Chromium engine.';
        }
      } else if (actType === 'run_macro') {
        if (!Array.isArray(act.steps) || act.steps.length === 0) {
          failed = true;
          errorMessage = 'run_macro requires a non-empty steps array.';
        } else if (isChromiumManager && 'runMacro' in browserManager) {
          executionResult = await browserManager.runMacro(act.steps, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'run_macro requires Chromium engine.';
        }
      } else if (actType === 'press_key') {
        const keyStr = String(act.key ?? act.value ?? act.text ?? '').trim();
        if (!keyStr) {
          failed = true;
          errorMessage = 'press_key requires a non-empty key name (e.g. "Enter", "Tab", "Escape").';
        } else {
          executionResult = isChromiumManager
            ? await browserManager.pressKey(keyStr, actionStateOpts)
            : await browserManager.pressKey(keyStr);
        }
      } else if (actType === 'drag_and_drop') {
        const fromX = coerceFiniteNumber(act.from_x);
        const fromY = coerceFiniteNumber(act.from_y);
        if (isChromiumManager) {
          executionResult = await browserManager.dragAndDrop(
            {
              source: act.source,
              target: act.target,
              from_x: fromX,
              from_y: fromY,
              x: coordX,
              y: coordY,
              path: act.path,
            },
            actionStateOpts
          );
        } else if (act.source && act.target) {
          executionResult = await browserManager.dragAndDrop(act.source, act.target);
        } else {
          failed = true;
          errorMessage = 'Coordinate/path drag_and_drop requires Chromium engine (pass source and target in Firefox mode).';
        }
      } else if (actType === 'type') {
        const rawValue = String(act.value ?? act.text ?? '').replace(/\r/g, '');
        const cleanValue = rawValue.includes('\t') || rawValue.includes('\n') ? rawValue : rawValue.trim();
        act.value = cleanValue;
        const typeTarget = String(act.target || '').trim();
        if (isChromiumManager) {
          executionResult = await browserManager.type(typeTarget, cleanValue, act.submit, {
            ...actionStateOpts,
            clear: act.clear,
          });
        } else {
          executionResult = await browserManager.type(typeTarget, cleanValue, act.submit);
        }
      } else if (actType === 'select_option') {
        const selTarget = String(act.target || '').trim();
        const optVal = String(act.value ?? act.text ?? '').trim();
        if (!selTarget || !optVal) {
          failed = true;
          errorMessage = 'select_option requires both target ("el-X") and option value.';
        } else if (isChromiumManager && 'selectOption' in browserManager) {
          executionResult = await (browserManager as any).selectOption(selTarget, optVal, actionStateOpts);
        } else if ('selectOption' in browserManager) {
          executionResult = await (browserManager as any).selectOption(selTarget, optVal);
        } else {
          executionResult = await browserManager.type(selTarget, optVal, false);
        }
      } else if (actType === 'find_text') {
        const rawQueries = Array.isArray(act.queries)
          ? act.queries.map((q: any) => String(q || '').trim()).filter(Boolean).join('|')
          : '';
        const findQuery = String(rawQueries || act.text || act.value || act.target || '').trim();
        if (!findQuery) {
          failed = true;
          errorMessage = 'find_text requires a non-empty text query (supports multiple terms separated by "|", e.g. "box|return").';
        } else if (isChromiumManager && 'findText' in browserManager) {
          executionResult = await (browserManager as any).findText(findQuery, actionStateOpts);
        } else if ('findText' in browserManager) {
          executionResult = await (browserManager as any).findText(findQuery);
        } else {
          failed = true;
          errorMessage = 'find_text is only supported on the Chromium engine.';
        }
      } else if (actType === 'scroll_to_text') {
        const findQuery = String(act.text || act.value || act.target || '').trim();
        if (!findQuery) {
          failed = true;
          errorMessage = 'scroll_to_text requires a non-empty text query.';
        } else if (isChromiumManager && 'scrollToText' in browserManager) {
          executionResult = await (browserManager as any).scrollToText(findQuery, actionStateOpts);
        } else if ('scrollToText' in browserManager) {
          executionResult = await (browserManager as any).scrollToText(findQuery);
        } else {
          updatedBrowserState = await browserManager.scroll('down', 500);
        }
      } else if (actType === 'scroll') {
        const scrollDir = String(act.direction || 'down').trim().toLowerCase() === 'up' ? 'up' : 'down';
        const scrollAmt = coerceFiniteNumber(act.amount) ?? 400;
        updatedBrowserState = isChromiumManager
          ? await browserManager.scroll(scrollDir, scrollAmt, coordX, coordY, actionStateOpts)
          : await browserManager.scroll(scrollDir, scrollAmt, coordX, coordY);
        const scrollOutcome = (updatedBrowserState as any)?.lastScrollResult;
        if (scrollOutcome && scrollOutcome.moved === false) {
          failed = true;
          const panesList =
            Array.isArray(updatedBrowserState?.scrollablePanes) && updatedBrowserState.scrollablePanes.length > 0
              ? ` Visible scrollable panes: ${updatedBrowserState.scrollablePanes
                  .map(
                    (p: any) =>
                      `"${p.label}" at x=${p.x}, y=${p.y} (${p.percent}%, canDown=${p.canScrollDown ? 'YES' : 'no'}, canUp=${p.canScrollUp ? 'YES' : 'no'})`
                  )
                  .join('; ')}`
              : '';
          errorMessage = `${scrollOutcome.error || `scroll(${scrollDir}) moved 0px.`}${panesList}`;
        }
      } else if (actType === 'go_back') {
        if ('goBack' in browserManager) {
          updatedBrowserState = isChromiumManager
            ? await browserManager.goBack(actionStateOpts)
            : await browserManager.goBack();
        } else {
          executionResult = await browserManager.pressKey('Alt+ArrowLeft');
        }
      } else if (actType === 'navigate') {
        const navUrl = String(act.url || act.target || act.text || '').trim();
        if (!navUrl) {
          failed = true;
          errorMessage = 'navigate requires a non-empty url or search query.';
        } else {
          act.url = navUrl;
          const blockedMatch = findMatchingFailedRoute(
            navUrl,
            options?.failedRoutes,
            options?.userPrompt,
            options?.myself
          );
          const provenanceCheck = blockedMatch
            ? null
            : validateNavigationUrlProvenance(navUrl, {
                observedUrls: isChromiumManager && 'getObservedUrls' in browserManager ? browserManager.getObservedUrls() : [],
                preState,
                agentMemory: options?.agentMemory,
                userPrompt: options?.userPrompt,
                history: options?.history,
              });
          if (blockedMatch) {
            failed = true;
            errorMessage = `Blocked revisit to "${blockedMatch.route}" (recorded in failed_routes: ${blockedMatch.reason}). Pick a DIFFERENT website or route instead.`;
            updatedBrowserState =
              preState ||
              (isChromiumManager
                ? await browserManager.getState(actionStateOpts).catch(() => null)
                : await browserManager.getState().catch(() => null));
          } else if (provenanceCheck && !provenanceCheck.allowed) {
            failed = true;
            errorMessage = provenanceCheck.reason || `Blocked unverified URL "${navUrl}".`;
            updatedBrowserState =
              preState ||
              (isChromiumManager
                ? await browserManager.getState(actionStateOpts).catch(() => null)
                : await browserManager.getState().catch(() => null));
          } else {
            updatedBrowserState = isChromiumManager
              ? await browserManager.navigate(navUrl, actionStateOpts)
              : await browserManager.navigate(navUrl);
          }
        }
      } else if (actType === 'open_tab') {
        const tabUrl = String(act.url || act.target || act.text || '').trim();
        if (!tabUrl) {
          failed = true;
          errorMessage = 'open_tab requires a non-empty url or search query.';
        } else {
          act.url = tabUrl;
          const blockedMatch = findMatchingFailedRoute(
            tabUrl,
            options?.failedRoutes,
            options?.userPrompt,
            options?.myself
          );
          const provenanceCheck = blockedMatch
            ? null
            : validateNavigationUrlProvenance(tabUrl, {
                observedUrls: isChromiumManager && 'getObservedUrls' in browserManager ? browserManager.getObservedUrls() : [],
                preState,
                agentMemory: options?.agentMemory,
                userPrompt: options?.userPrompt,
                history: options?.history,
              });
          if (blockedMatch) {
            failed = true;
            errorMessage = `Blocked revisit to "${blockedMatch.route}" in open_tab (recorded in failed_routes: ${blockedMatch.reason}). Pick a DIFFERENT website or route instead.`;
            updatedBrowserState =
              preState ||
              (isChromiumManager
                ? await browserManager.getState(actionStateOpts).catch(() => null)
                : await browserManager.getState().catch(() => null));
          } else if (provenanceCheck && !provenanceCheck.allowed) {
            failed = true;
            errorMessage = provenanceCheck.reason || `Blocked unverified URL "${tabUrl}".`;
            updatedBrowserState =
              preState ||
              (isChromiumManager
                ? await browserManager.getState(actionStateOpts).catch(() => null)
                : await browserManager.getState().catch(() => null));
          } else {
            updatedBrowserState = isChromiumManager
              ? await browserManager.openTab(tabUrl, actionStateOpts)
              : await browserManager.openTab(tabUrl);
          }
        }
      } else if (actType === 'switch_tab') {
        const stateSnapshot = preState || (await browserManager.getState(actionStateOpts).catch(() => null));
        const resolvedId = resolveRequestedTabId(act, stateSnapshot);
        if (!resolvedId) {
          const openList = Array.isArray(stateSnapshot?.tabs)
            ? stateSnapshot.tabs.map((t: any) => `tab_id="${t.id}" ("${t.title || ''}")`).join(', ')
            : 'none';
          failed = true;
          errorMessage = `switch_tab could not resolve target tab (${String(act.tab_id || act.target || 'missing tab_id')}). Pass exact tab_id without brackets. Open tabs: ${openList}`;
        } else {
          act.tab_id = resolvedId;
          updatedBrowserState = isChromiumManager
            ? await browserManager.switchTab(resolvedId, actionStateOpts)
            : await browserManager.switchTab(resolvedId);
          if (!updatedBrowserState || String(updatedBrowserState.activeTabId) !== String(resolvedId)) {
            failed = true;
            errorMessage = `switch_tab attempted "${resolvedId}", but active tab remained "${updatedBrowserState?.activeTabId || 'unknown'}".`;
          }
        }
      } else if (actType === 'close_tab') {
        const stateSnapshot = preState || (await browserManager.getState(actionStateOpts).catch(() => null));
        const resolvedId = resolveRequestedTabId(act, stateSnapshot);
        if (!resolvedId) {
          const openList = Array.isArray(stateSnapshot?.tabs)
            ? stateSnapshot.tabs.map((t: any) => `tab_id="${t.id}" ("${t.title || ''}")`).join(', ')
            : 'none';
          failed = true;
          errorMessage = `close_tab could not resolve target tab (${String(act.tab_id || act.target || 'missing tab_id')}). Pass exact tab_id without brackets. Open tabs: ${openList}`;
        } else {
          act.tab_id = resolvedId;
          updatedBrowserState = isChromiumManager
            ? await browserManager.closeTab(resolvedId, actionStateOpts)
            : await browserManager.closeTab(resolvedId);
          if (
            Array.isArray(updatedBrowserState?.tabs) &&
            updatedBrowserState.tabs.some((t: any) => String(t.id) === String(resolvedId))
          ) {
            failed = true;
            errorMessage = `close_tab attempted "${resolvedId}", but the tab remained open.`;
          }
        }
      } else if (actType === 'request_screenshot') {
        executionResult = { success: true, message: 'Screenshot queued for immediate visual inspection on next turn.' };
        if (preState) updatedBrowserState = preState;
      } else if (actType === 'request_replan') {
        executionResult = {
          success: true,
          changed: false,
          message: `Replan requested: ${String(act.why_failed || act.summary || 'Revise plan').slice(0, 160)}`,
        };
        if (preState) updatedBrowserState = preState;
      } else if (actType === 'wait') {
        if (options?.isPauseWait) {
          executionResult = { success: true, changed: false, message: 'Paused for user input.' };
          if (preState) updatedBrowserState = preState;
        } else if (isChromiumManager && 'smartWait' in browserManager) {
          executionResult = await (browserManager as any).smartWait(actionStateOpts);
        } else {
          await new Promise((r) => setTimeout(r, 450));
        }
      } else if (actType === 'finish') {
        executionResult = { success: true, changed: false, message: 'Task completed.' };
        if (preState) updatedBrowserState = preState;
      } else {
        failed = true;
        errorMessage = `Unsupported or unknown action type: "${String(act.type || '')}".`;
      }

      if (executionResult && executionResult.success === false) {
        failed = true;
        errorMessage = executionResult.error || executionResult.message || 'Action returned success=false';
      }
    } catch (execErr: any) {
      console.warn('Browser action execution error:', execErr);
      failed = true;
      errorMessage = execErr?.message || 'Browser action execution threw error';
    }
  }

  if (!updatedBrowserState && executionResult?.state) {
    updatedBrowserState = executionResult.state;
  }

  if (!updatedBrowserState) {
    updatedBrowserState = await timeExecVtr(() =>
      isChromiumManager
        ? browserManager.getState({ allowReuse: true, maxAgeMs: 15000, skipScreenshot: true }).catch(() => null)
        : browserManager.getState().catch(() => null)
    );
  }

  return { executionResult, updatedBrowserState, failed, errorMessage };
}
