import { validateNavigationUrlProvenance } from '../../actionVerification.ts';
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
      if (act.type === 'click' && (act.target || act.text)) {
        const clickTarget = String(act.target || '').trim();
        const clickText = String(act.text || '').trim();
        const clickRole = act.role ? String(act.role).trim() : undefined;
        const clickRegion = act.region;
        if (clickTarget) {
          if (isChromiumManager) {
            const clickOpts = {
              ...actionStateOpts,
              ...(clickText ? { text: clickText } : {}),
              ...(clickRole ? { role: clickRole } : {}),
              ...(clickRegion ? { region: clickRegion } : {}),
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
            executionResult = await browserManager.clickVisual(clickText, act.x, act.y, visualOpts);
          } else {
            executionResult = await browserManager.click(clickText);
          }
        }
      } else if (act.type === 'double_click' && (act.target || (typeof act.x === 'number' && typeof act.y === 'number'))) {
        if (isChromiumManager && 'doubleClick' in browserManager) {
          executionResult = await (browserManager as any).doubleClick(act.target, act.x, act.y, actionStateOpts);
        } else if (act.target) {
          executionResult = await browserManager.click(act.target);
        } else {
          failed = true;
          errorMessage = 'Coordinate double_click requires Chromium engine.';
        }
      } else if (act.type === 'click_visual' && (act.text || act.target || (typeof act.x === 'number' && typeof act.y === 'number'))) {
        const rawVisualText = String(act.text || '').trim();
        const rawVisualTarget = String(act.target || '').trim();
        const visualRole = act.role ? String(act.role).trim() : undefined;
        const visualRegion = act.region;
        const elementIdCandidate = /^el-\d+$/i.test(rawVisualTarget)
          ? rawVisualTarget
          : !rawVisualTarget && /^el-\d+$/i.test(rawVisualText)
            ? rawVisualText
            : '';

        if (!rawVisualText && elementIdCandidate) {
          // Guardrail: model passed an accessibility ID (el-X) to click_visual; route cleanly to primary click(el-X).
          executionResult = isChromiumManager
            ? await browserManager.click(elementIdCandidate, actionStateOpts)
            : await browserManager.click(elementIdCandidate);
        } else if (rawVisualText && /^el-\d+$/i.test(rawVisualText) && !rawVisualTarget) {
          executionResult = isChromiumManager
            ? await browserManager.click(rawVisualText, actionStateOpts)
            : await browserManager.click(rawVisualText);
        } else if (isChromiumManager) {
          const visualOpts = {
            ...actionStateOpts,
            ...(visualRole ? { role: visualRole } : {}),
            ...(visualRegion ? { region: visualRegion } : {}),
          };
          executionResult = await browserManager.clickVisual(rawVisualText || rawVisualTarget, act.x, act.y, visualOpts);
        } else if (rawVisualText || rawVisualTarget) {
          executionResult = await browserManager.click(rawVisualText || rawVisualTarget);
        } else {
          failed = true;
          errorMessage = 'click_visual requires Chromium engine or a visible text label.';
        }
      } else if (act.type === 'click_at' && typeof act.x === 'number' && typeof act.y === 'number') {
        if (isChromiumManager && 'clickAt' in browserManager) {
          executionResult = await browserManager.clickAt(act.x, act.y, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'click_at coordinate fallback is only supported in Cloud/Mini Chromium mode.';
        }
      } else if (act.type === 'right_click' && act.target) {
        executionResult = isChromiumManager
          ? await browserManager.rightClick(act.target, actionStateOpts)
          : await browserManager.rightClick(act.target);
      } else if (act.type === 'hover' && act.target) {
        executionResult = isChromiumManager
          ? await browserManager.hover(act.target, actionStateOpts)
          : await browserManager.hover(act.target);
      } else if (act.type === 'hover_at' && typeof act.x === 'number' && typeof act.y === 'number') {
        if (isChromiumManager && 'hoverAt' in browserManager) {
          executionResult = await browserManager.hoverAt(act.x, act.y, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'hover_at requires Chromium engine.';
        }
      } else if (act.type === 'zoom_inspect' && typeof act.x === 'number' && typeof act.y === 'number') {
        if (isChromiumManager && 'zoomInspect' in browserManager) {
          executionResult = await browserManager.zoomInspect(act.x, act.y, act.radius, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'zoom_inspect requires Chromium engine.';
        }
      } else if (act.type === 'paste_data') {
        const rawPaste = String(act.value ?? act.text ?? '');
        if (isChromiumManager && 'pasteData' in browserManager) {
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
      } else if (act.type === 'copy_read') {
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
      } else if (act.type === 'run_macro') {
        if (isChromiumManager && 'runMacro' in browserManager) {
          executionResult = await browserManager.runMacro(Array.isArray(act.steps) ? act.steps : [], actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'run_macro requires Chromium engine.';
        }
      } else if (act.type === 'press_key' && act.key) {
        executionResult = isChromiumManager
          ? await browserManager.pressKey(act.key, actionStateOpts)
          : await browserManager.pressKey(act.key);
      } else if (act.type === 'drag_and_drop') {
        if (isChromiumManager) {
          executionResult = await browserManager.dragAndDrop(
            {
              source: act.source,
              target: act.target,
              from_x: act.from_x,
              from_y: act.from_y,
              x: act.x,
              y: act.y,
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
      } else if (act.type === 'type') {
        const rawValue = String(act.value ?? '').replace(/\r/g, '');
        const cleanValue = rawValue.includes('\t') || rawValue.includes('\n') ? rawValue : rawValue.trim();
        act.value = cleanValue;
        if (isChromiumManager) {
          executionResult = await browserManager.type(act.target || '', cleanValue, act.submit, {
            ...actionStateOpts,
            clear: act.clear,
          });
        } else if (act.target) {
          executionResult = await browserManager.type(act.target, cleanValue, act.submit);
        } else {
          failed = true;
          errorMessage = 'Targetless type requires Chromium engine (pass target "el-X" in Firefox mode).';
        }
      } else if (act.type === 'select_option' && act.target) {
        const optVal = String(act.value ?? act.text ?? '').trim();
        if (isChromiumManager && 'selectOption' in browserManager) {
          executionResult = await (browserManager as any).selectOption(act.target, optVal, actionStateOpts);
        } else {
          executionResult = await browserManager.type(act.target, optVal, false);
        }
      } else if (act.type === 'scroll_to_text' && (act.text || act.value || act.target)) {
        const findQuery = String(act.text || act.value || act.target || '').trim();
        if (isChromiumManager && 'scrollToText' in browserManager) {
          executionResult = await (browserManager as any).scrollToText(findQuery, actionStateOpts);
        } else {
          updatedBrowserState = await browserManager.scroll('down', 500);
        }
      } else if (act.type === 'scroll') {
        updatedBrowserState = isChromiumManager
          ? await browserManager.scroll(act.direction || 'down', act.amount || 400, act.x, act.y, actionStateOpts)
          : await browserManager.scroll(act.direction || 'down', act.amount || 400, act.x, act.y);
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
          errorMessage = `${scrollOutcome.error || `scroll(${act.direction || 'down'}) moved 0px.`}${panesList}`;
        }
      } else if (act.type === 'go_back') {
        if ('goBack' in browserManager) {
          updatedBrowserState = isChromiumManager
            ? await browserManager.goBack(actionStateOpts)
            : await browserManager.goBack();
        } else {
          executionResult = await browserManager.pressKey('Alt+ArrowLeft');
        }
      } else if (act.type === 'navigate' && act.url) {
        const blockedMatch = findMatchingFailedRoute(
          act.url,
          options?.failedRoutes,
          options?.userPrompt,
          options?.myself
        );
        const provenanceCheck = blockedMatch
          ? null
          : validateNavigationUrlProvenance(act.url, {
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
          errorMessage = provenanceCheck.reason || `Blocked unverified URL "${act.url}".`;
          updatedBrowserState =
            preState ||
            (isChromiumManager
              ? await browserManager.getState(actionStateOpts).catch(() => null)
              : await browserManager.getState().catch(() => null));
        } else {
          updatedBrowserState = isChromiumManager
            ? await browserManager.navigate(act.url, actionStateOpts)
            : await browserManager.navigate(act.url);
        }
      } else if (act.type === 'open_tab' && act.url) {
        const blockedMatch = findMatchingFailedRoute(
          act.url,
          options?.failedRoutes,
          options?.userPrompt,
          options?.myself
        );
        const provenanceCheck = blockedMatch
          ? null
          : validateNavigationUrlProvenance(act.url, {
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
          errorMessage = provenanceCheck.reason || `Blocked unverified URL "${act.url}".`;
          updatedBrowserState =
            preState ||
            (isChromiumManager
              ? await browserManager.getState(actionStateOpts).catch(() => null)
              : await browserManager.getState().catch(() => null));
        } else {
          updatedBrowserState = isChromiumManager
            ? await browserManager.openTab(act.url, actionStateOpts)
            : await browserManager.openTab(act.url);
        }
      } else if (act.type === 'switch_tab') {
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
      } else if (act.type === 'close_tab') {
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
      } else if (act.type === 'request_screenshot') {
        executionResult = { success: true, message: 'Screenshot queued for immediate visual inspection on next turn.' };
      } else if (act.type === 'request_replan') {
        executionResult = {
          success: true,
          changed: false,
          message: `Replan requested: ${String(act.why_failed || act.summary || 'Revise plan').slice(0, 160)}`,
        };
      } else if (act.type === 'wait') {
        if (options?.isPauseWait) {
          executionResult = { success: true, changed: false, message: 'Paused for user input.' };
        } else if (isChromiumManager && 'smartWait' in browserManager) {
          executionResult = await (browserManager as any).smartWait(actionStateOpts);
        } else {
          await new Promise((r) => setTimeout(r, 450));
        }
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
    updatedBrowserState = isChromiumManager
      ? await browserManager.getState({ allowReuse: true, maxAgeMs: 15000, skipScreenshot: true }).catch(() => null)
      : await browserManager.getState().catch(() => null);
  }

  return { executionResult, updatedBrowserState, failed, errorMessage };
}
