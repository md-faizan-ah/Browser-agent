import type { ChromiumRuntime, RealBrowserState } from '../types.ts';
import { normalizeKeyboardShortcut, normalizeTargetId } from '../runtimeUtils.ts';
import {
  hasRecentDocNavigation,
  readActiveControlSnapshot,
  readQuickDomSig,
  resolveCdpTarget,
  verifyTargetAtPoint,
  waitFastSettle,
  waitForDomReady,
} from '../cdpHelpers.ts';
import { timeExecSettle } from '../execTiming.ts';

// Direct keystroke typing into currently focused element in Chromium
export function keyboardType(runtime: ChromiumRuntime, text: string): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    try {
      await page.keyboard.type(text, { delay: 15 });
      await timeExecSettle(() => page.waitForTimeout(200).catch(() => {}));
    } catch (e) {
      console.warn('Keyboard type error:', e);
    }
    return runtime.getStateUnsafe();
  });
}

// Direct special key press (Enter, Tab, Backspace, Escape, Arrow keys, etc.)
export function keyboardPress(runtime: ChromiumRuntime, key: string): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    try {
      await page.keyboard.press(key);
      await timeExecSettle(() => page.waitForTimeout(250).catch(() => {}));
    } catch (e) {
      console.warn('Keyboard press error:', e);
    }
    return runtime.getStateUnsafe();
  });
}

// Clear currently focused input field completely
export function clearFocusedInput(runtime: ChromiumRuntime): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    try {
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await timeExecSettle(() => page.waitForTimeout(150).catch(() => {}));
    } catch (e) {
      console.warn('Clear focused input error:', e);
    }
    return runtime.getStateUnsafe();
  });
}

export function pressKey(
  runtime: ChromiumRuntime,
  key: string,
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  message: string;
  reverted?: boolean;
  beforeValue?: string;
  afterValue?: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };

    try {
      const normalizedKey = normalizeKeyboardShortcut(key);
      const preUrl = page.url();
      const initialPagesCount = (runtime.context?.pages() || []).length;
      const preDomSig = await readQuickDomSig(page);
      const isCommitOrNavKey = /^(Enter|Tab|Return)$/i.test(normalizedKey);
      const preControl = isCommitOrNavKey ? await readActiveControlSnapshot(page) : null;

      await page.keyboard.press(normalizedKey);
      const settleBudget = /(Enter|Escape|Tab|Space|Backspace|Delete)$/i.test(normalizedKey) ? 170 : 80;
      await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, settleBudget);
      if (isCommitOrNavKey && (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000))) {
        await waitForDomReady(page, 1200).catch(() => {});
      }

      let reverted = false;
      let beforeValue: string | undefined;
      let afterValue: string | undefined;

      if (
        preControl &&
        (preControl.isCombobox || preControl.hasOpenListbox) &&
        page.url() === preUrl &&
        (runtime.context?.pages() || []).length === initialPagesCount
      ) {
        const postControl = await readActiveControlSnapshot(page);
        beforeValue = preControl.value;
        afterValue = postControl.value;
        if (
          preControl.hasOpenListbox &&
          !preControl.hasActiveOption &&
          !postControl.hasOpenListbox &&
          preControl.value.length > 0 &&
          (postControl.value === '' || postControl.value !== preControl.value)
        ) {
          reverted = true;
        }
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        reverted,
        ...(beforeValue !== undefined ? { beforeValue } : {}),
        ...(afterValue !== undefined ? { afterValue } : {}),
        message: reverted
          ? `Pressed "${normalizedKey}" on an unselected dropdown, causing popup to close and field value to revert ("${beforeValue}" -> "${afterValue || ''}"). Click a dropdown option instead of pressing ${normalizedKey}.`
          : `Pressed key "${normalizedKey}"`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Press key error: ${err.message}`, state };
    }
  });
}

export function type(
  runtime: ChromiumRuntime,
  target: string | undefined | null,
  value: string,
  submit: boolean = false,
  options?: { skipScreenshot?: boolean; clear?: boolean }
): Promise<{
  success: boolean;
  message: string;
  beforeValue?: string;
  afterValue?: string;
  isSearchbox?: boolean;
  reverted?: boolean;
  popupOpen?: boolean;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const selector = String(target || '').trim();
    const hasExplicitTarget = selector.length > 0;
    const shouldClear = hasExplicitTarget ? options?.clear !== false : options?.clear === true;
    const safeText = String(value ?? '');
    const selectAllShortcut = process.platform === 'darwin' ? 'Meta+a' : 'Control+a';

    try {
      const axId = normalizeTargetId(selector);
      const axEntry = hasExplicitTarget ? runtime.axTargetMap.get(axId) : undefined;
      const isAxIdSyntax = hasExplicitTarget && /^el-\d+$/i.test(axId);

      if (isAxIdSyntax && !axEntry) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
      }
      if (axEntry && axEntry.role === 'canvas') {
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: false,
          message: `${selector} is a <canvas>, not a text field. Focus a Name Box/editor or click a cell first, then call type WITHOUT target (or use paste_data).`,
          state,
        };
      }

      let didType = false;
      let verifyFailureReason: string | null = null;
      let typedPostOk = false;
      let typedVerifiedValue: string | undefined;
      const hasFastRefKeyTarget = Boolean(hasExplicitTarget && axEntry?.frame && axEntry?.refKey);
      const preControlSnap = hasFastRefKeyTarget ? null : await readActiveControlSnapshot(page);
      let beforeValue = axEntry?.value ?? preControlSnap?.value ?? '';
      let targetLooksLikeSearchbox = axEntry?.role === 'searchbox' || Boolean(preControlSnap?.isSearchbox);
      let targetLooksLikeCombobox =
        !targetLooksLikeSearchbox &&
        (axEntry?.role === 'combobox' ||
          Boolean(preControlSnap?.isCombobox) ||
          /\b(?:from|to|origin|destination|city|airport|station|autocomplete)\b/i.test(axEntry?.name || ''));

      const preUrlForType = page.url();
      const initialPagesForType = runtime.context?.pages().length || 1;
      const preDomSigForType = submit ? await readQuickDomSig(page) : '';
      let prePopupOptionCount = 0;
      let prePopupOptionsSig = '';

      const inspectActiveEditableState = async (): Promise<{
        safeToSelectAll: boolean;
        isRichBlockEditor: boolean;
        isEmptyStandardInput?: boolean;
      }> => {
        return page
          .evaluate(() => {
            let ae: Element | null = document.activeElement;
            let d = 0;
            while (ae && d < 8) {
              d++;
              if ((ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement) {
                ae = (ae as HTMLElement).shadowRoot!.activeElement;
                continue;
              }
              if (ae.tagName === 'IFRAME') {
                try {
                  const idoc = (ae as HTMLIFrameElement).contentDocument;
                  if (idoc && idoc.activeElement) {
                    ae = idoc.activeElement;
                    continue;
                  }
                } catch {
                  return { safeToSelectAll: true, isRichBlockEditor: false }; // cross-origin iframe holds focus
                }
              }
              break;
            }
            if (!ae) return { safeToSelectAll: false, isRichBlockEditor: false };
            const t = ae.tagName;
            const isCe = (ae as HTMLElement).isContentEditable;
            let isRichBlockEditor = false;
            if (isCe) {
              const ar = ae.getBoundingClientRect();
              const existingLen = String(ae.textContent || '').trim().length;
              const hasBlockRoot =
                ae.matches('.ProseMirror, [data-slate-editor], [data-lexical-editor], .ql-editor, .bn-editor, .notion-page-content') ||
                Boolean(ae.closest('.ProseMirror, [data-slate-editor], [data-lexical-editor], [data-block-id], .notion-page-content, .bn-editor'));
              const hasBlockKids = Boolean(ae.querySelector('p, div, h1, h2, h3, li, blockquote, [data-block-id]'));
              isRichBlockEditor = hasBlockRoot || (hasBlockKids && existingLen > 0) || ar.height >= 72 || existingLen > 80;
            }
            if (t === 'TEXTAREA') {
              return { safeToSelectAll: true, isRichBlockEditor: false, isEmptyStandardInput: String((ae as HTMLTextAreaElement).value || '').length === 0 };
            }
            if (isCe) return { safeToSelectAll: true, isRichBlockEditor };
            if (t === 'INPUT') {
              const tp = String((ae as HTMLInputElement).type || 'text').toLowerCase();
              const ok = tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
              return { safeToSelectAll: ok, isRichBlockEditor: false, isEmptyStandardInput: ok && String((ae as HTMLInputElement).value || '').length === 0 };
            }
            const role = (ae.getAttribute('role') || '').toLowerCase();
            return { safeToSelectAll: role === 'textbox' || role === 'searchbox' || role === 'combobox', isRichBlockEditor: false };
          })
          .catch(() => ({ safeToSelectAll: false, isRichBlockEditor: false }));
      };

      const looksLikeCommandTrigger =
        !submit &&
        safeText.trim().length > 0 &&
        safeText.trim().length <= 40 &&
        /^(?:\/|@|\[\[|#)/.test(safeText.trim());

      const dispatchTextKeys = async (
        textToType: string,
        allowClearShortcut: boolean = true,
        knownEditableState?: {
          safeToSelectAll: boolean;
          isRichBlockEditor: boolean;
          isEmptyStandardInput?: boolean;
        }
      ) => {
        if (
          !submit &&
          (targetLooksLikeCombobox || looksLikeCommandTrigger) &&
          textToType.trim().length > 0 &&
          !textToType.includes('\t') &&
          !textToType.includes('\n') &&
          !prePopupOptionsSig
        ) {
          const prePopSnap = await readActiveControlSnapshot(page);
          prePopupOptionCount = prePopSnap.optionCount;
          prePopupOptionsSig = prePopSnap.optionsSig || '';
        }
        const activeEdState = knownEditableState ?? (await inspectActiveEditableState());
        // Never wipe an existing multi-block / rich contenteditable editor unless caller EXPLICITLY passed clear: true
        const effectiveShouldClear =
          shouldClear &&
          allowClearShortcut &&
          (!activeEdState.isRichBlockEditor || options?.clear === true);

        if (effectiveShouldClear) {
          if (activeEdState.isEmptyStandardInput && textToType.length > 0) {
            // Already an empty standard input/textarea; skip redundant Control+A + Backspace + settle
          } else if (activeEdState.safeToSelectAll) {
            await page.keyboard.press(selectAllShortcut).catch(() => {});
            await page.keyboard.press('Backspace').catch(() => {});
            if (textToType.length > 0) {
              await timeExecSettle(() => new Promise((res) => setTimeout(res, 10)));
            }
            if (textToType.length === 0 && !activeEdState.isRichBlockEditor) {
              await page
                .evaluate(() => {
                  let ae: Element | null = document.activeElement;
                  let d = 0;
                  while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                    d++;
                    ae = (ae as HTMLElement).shadowRoot!.activeElement;
                  }
                  if (!ae) return;
                  if (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA') {
                    const inp = ae as HTMLInputElement;
                    if (inp.value) {
                      const proto = ae.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                      if (desc && typeof desc.set === 'function') desc.set.call(inp, '');
                      else inp.value = '';
                      inp.dispatchEvent(new Event('input', { bubbles: true }));
                      inp.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                  } else if ((ae as HTMLElement).isContentEditable) {
                    (ae as HTMLElement).textContent = '';
                    ae.dispatchEvent(new Event('input', { bubbles: true }));
                  }
                })
                .catch(() => {});
            }
          }
        } else if (textToType.length > 0 && !textToType.includes('\t') && !activeEdState.isEmptyStandardInput) {
          await page.keyboard.press('End').catch(() => {});
        }

        const typeSingleSegment = async (seg: string) => {
          if (!seg) return;
          const segIsTrigger = /^(?:\/|@|\[\[|#)/.test(seg.trimStart());
          if (segIsTrigger && seg.length <= 40) {
            await page.keyboard.type(seg, { delay: 14 });
          } else if (seg.length > 3) {
            await page.keyboard.insertText(seg);
          } else {
            await page.keyboard.type(seg, { delay: 0 });
          }
        };

        if (textToType.includes('\t') || textToType.includes('\n')) {
          const rows = textToType.split('\n');
          for (let r = 0; r < rows.length; r++) {
            const cols = rows[r].split('\t');
            for (let c = 0; c < cols.length; c++) {
              await typeSingleSegment(cols[c]);
              if (c < cols.length - 1) {
                await page.keyboard.press('Tab');
                await timeExecSettle(() => new Promise((res) => setTimeout(res, 15)));
              }
            }
            if (r < rows.length - 1) {
              await page.keyboard.press('Enter');
              await timeExecSettle(() => new Promise((res) => setTimeout(res, 15)));
            }
          }
        } else {
          await typeSingleSegment(textToType);
        }
      };

      // Targetless focus-direct typing mode (ideal for canvas grids, hidden editor traps, and active cells after click_at/double_click/Tab)
      if (!hasExplicitTarget) {
        const focusProbe = await page
          .evaluate(() => {
            const ae = document.activeElement;
            const hasCanvas = Boolean(document.querySelector('canvas'));
            const activeTag = ae ? ae.tagName : '';
            return { activeTag, hasCanvas };
          })
          .catch(() => ({ activeTag: '', hasCanvas: false }));

        if (!focusProbe.activeTag && !focusProbe.hasCanvas) {
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: false, message: 'No active focused element or canvas workspace to type into.', state };
        }
        await dispatchTextKeys(safeText, shouldClear);
        didType = true;
      } else if (axEntry) {
        if (axEntry.frame && axEntry.refKey) {
          const refKey = axEntry.refKey;
          const offX = axEntry.frameOffX ?? 0;
          const offY = axEntry.frameOffY ?? 0;
          const isChildFrame = axEntry.frame !== page.mainFrame();

          const clickPt: {
            stale?: boolean;
            canMouseClick: boolean;
            cx?: number;
            cy?: number;
            isSelect?: boolean;
            editableFound?: boolean;
            isDirectEditableHit?: boolean;
            beforeVal?: string;
            isSearchbox?: boolean;
            isCombobox?: boolean;
            safeToSelectAll?: boolean;
            isRichBlockEditor?: boolean;
            isEmptyStandardInput?: boolean;
          } = await axEntry.frame
            .evaluate(
              ({ rKey, frameOffX, frameOffY }: { rKey: string; frameOffX: number; frameOffY: number }) => {
                const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                if (!el || !el.isConnected || typeof el.getBoundingClientRect !== 'function') {
                  return { stale: true, canMouseClick: false };
                }
                const doc = el.ownerDocument || document;
                const win = doc.defaultView || window;
                const fn: any = {};

                fn.isEditableNode = (n: any) => {
                  if (!n || n.nodeType !== 1) return false;
                  const t = n.tagName;
                  if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                  if (t === 'INPUT') {
                    const tp = String(n.type || 'text').toLowerCase();
                    return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                  }
                  return false;
                };

                let inner: HTMLElement | null = null;
                if (fn.isEditableNode(el)) {
                  inner = el;
                } else if (el.tagName === 'LABEL') {
                  const lbl = el as HTMLLabelElement;
                  if (lbl.control && fn.isEditableNode(lbl.control)) {
                    inner = lbl.control as HTMLElement;
                  } else if (lbl.getAttribute('for')) {
                    const byFor = doc.getElementById(lbl.getAttribute('for')!);
                    if (byFor && fn.isEditableNode(byFor)) inner = byFor;
                  }
                }
                if (!inner) {
                  const queue: any[] = [el];
                  for (let q = 0; q < queue.length && q < 40; q++) {
                    const node = queue[q];
                    const sr = node.shadowRoot;
                    const scope = sr || node;
                    const found = scope.querySelector(
                      'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                    );
                    if (found && fn.isEditableNode(found)) {
                      inner = found;
                      break;
                    }
                    const allNodes = scope.querySelectorAll ? scope.querySelectorAll('*') : [];
                    for (let h = 0; h < allNodes.length && queue.length < 40; h++) {
                      if (allNodes[h].shadowRoot) queue.push(allNodes[h]);
                    }
                  }
                }
                if (!inner && el.parentElement) {
                  const candidates = el.parentElement.querySelectorAll(
                    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                  );
                  if (candidates.length === 1 && fn.isEditableNode(candidates[0])) {
                    inner = candidates[0] as HTMLElement;
                  }
                }
                if (!inner) inner = el;

                const innerTag = inner.tagName;
                const isSelect = innerTag === 'SELECT';
                const editableFound = fn.isEditableNode(inner);
                const rawVal =
                  innerTag === 'INPUT' || innerTag === 'TEXTAREA'
                    ? String((inner as HTMLInputElement).value || '')
                    : (inner as HTMLElement).isContentEditable
                      ? String(inner.textContent || '')
                      : '';
                const beforeVal = rawVal.trim().slice(0, 120);
                const roleAttr = (inner.getAttribute('role') || '').toLowerCase();
                const inpTypeAttr = innerTag === 'INPUT' ? String((inner as HTMLInputElement).type || 'text').toLowerCase() : '';
                const labelHint = `${inner.getAttribute('aria-label') || ''} ${inner.getAttribute('placeholder') || ''} ${inner.getAttribute('name') || ''} ${inner.id || ''}`.toLowerCase();
                const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(labelHint);
                const isSearchbox =
                  roleAttr === 'searchbox' ||
                  inpTypeAttr === 'search' ||
                  (!isStructuredPicker &&
                    (/\b(?:search|query|keyword|find|lookup|q)\b/i.test(labelHint) || /twotabsearch|searchbox/i.test(labelHint)));
                const isCombobox =
                  !isSearchbox &&
                  (roleAttr === 'combobox' ||
                    isStructuredPicker ||
                    Boolean(inner.getAttribute('aria-autocomplete')) ||
                    inner.getAttribute('aria-haspopup') === 'listbox' ||
                    Boolean(inner.getAttribute('list')) ||
                    Boolean(inner.getAttribute('aria-controls')));
                let safeToSelectAll = false;
                let isRichBlockEditor = false;
                if (innerTag === 'TEXTAREA' || (inner as HTMLElement).isContentEditable) {
                  safeToSelectAll = true;
                  if ((inner as HTMLElement).isContentEditable) {
                    const ir = inner.getBoundingClientRect();
                    const existingLen = beforeVal.length;
                    const hasBlockRoot =
                      inner.matches('.ProseMirror, [data-slate-editor], [data-lexical-editor], .ql-editor, .bn-editor, .notion-page-content') ||
                      Boolean(inner.closest('.ProseMirror, [data-slate-editor], [data-lexical-editor], [data-block-id], .notion-page-content, .bn-editor'));
                    const hasBlockKids = Boolean(inner.querySelector('p, div, h1, h2, h3, li, blockquote, [data-block-id]'));
                    isRichBlockEditor = hasBlockRoot || (hasBlockKids && existingLen > 0) || ir.height >= 72 || existingLen > 80;
                  }
                } else if (innerTag === 'INPUT') {
                  safeToSelectAll =
                    inpTypeAttr !== 'hidden' &&
                    inpTypeAttr !== 'submit' &&
                    inpTypeAttr !== 'button' &&
                    inpTypeAttr !== 'reset' &&
                    inpTypeAttr !== 'image';
                } else {
                  safeToSelectAll = roleAttr === 'textbox' || roleAttr === 'searchbox' || roleAttr === 'combobox';
                }
                const isEmptyStandardInput = (innerTag === 'INPUT' || innerTag === 'TEXTAREA') && rawVal.length === 0;
                const edMeta = { beforeVal, isSearchbox, isCombobox, safeToSelectAll, isRichBlockEditor, isEmptyStandardInput };

                const innerDoc = inner.ownerDocument || doc;
                const innerWin = innerDoc.defaultView || win;
                const docVw = innerWin.innerWidth || 1280;
                const docVh = innerWin.innerHeight || 800;

                let r = inner.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                  inner.scrollIntoView({ block: 'center', inline: 'nearest' });
                  r = inner.getBoundingClientRect();
                }
                if (r.width <= 0 || r.height <= 0) return { canMouseClick: false, isSelect, editableFound, ...edMeta };

                const visL = Math.max(0, r.left);
                const visR = Math.min(docVw, r.right);
                const visT = Math.max(0, r.top);
                const visB = Math.min(docVh, r.bottom);
                if (visR - visL < 2 || visB - visT < 2) return { canMouseClick: false, isSelect, editableFound, ...edMeta };

                const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                const visW = visR - visL;
                const sampleXs = [
                  lcX,
                  Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
                  Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
                ];
                const rootNode = inner.getRootNode ? (inner.getRootNode() as Document | ShadowRoot) : innerDoc;
                const elArea = Math.max(1, r.width * r.height);

                for (let s = 0; s < sampleXs.length; s++) {
                  const sx = sampleXs[s];
                  const sy = lcY;
                  let hit: Element | null = null;
                  try {
                    hit =
                      (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
                        ? (rootNode as ShadowRoot).elementFromPoint(sx, sy)
                        : null) || innerDoc.elementFromPoint(sx, sy);
                  } catch {}
                  if (!hit) continue;

                  const hitLabel = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest ? (hit.closest('label') as HTMLLabelElement | null) : null);
                  let ok = false;
                  if (hit === inner || inner.contains(hit) || el.contains(hit)) {
                    ok = true;
                  } else if (hitLabel && (hitLabel.control === inner || (inner.id && hitLabel.getAttribute('for') === inner.id))) {
                    ok = true;
                  } else if (hit.contains(inner)) {
                    const hr = hit.getBoundingClientRect();
                    ok = hr.width * hr.height <= elArea * 2.4 && hr.width <= r.width * 1.8 + 20 && hr.height <= r.height * 1.8 + 20;
                  } else if (inner.parentElement && inner.parentElement.contains(hit)) {
                    const pr = inner.parentElement.getBoundingClientRect();
                    ok = pr.width <= r.width * 2.2 + 40 && pr.height <= r.height * 2.4 + 40;
                  }
                  if (ok) {
                    return {
                      canMouseClick: true,
                      cx: Math.max(1, Math.min(1279, Math.round(sx + frameOffX))),
                      cy: Math.max(1, Math.min(799, Math.round(sy + frameOffY))),
                      isSelect,
                      editableFound,
                      isDirectEditableHit: editableFound && hit === inner,
                      ...edMeta,
                    };
                  }
                }
                return { canMouseClick: false, isSelect, editableFound, ...edMeta };
              },
              { rKey: refKey, frameOffX: offX, frameOffY: offY }
            )
            .catch(() => ({ stale: true, canMouseClick: false }));

          if (!clickPt.stale) {
            if (!beforeValue && clickPt.beforeVal) beforeValue = clickPt.beforeVal;
            if (clickPt.isSearchbox) targetLooksLikeSearchbox = true;
            if (!targetLooksLikeSearchbox && clickPt.isCombobox) targetLooksLikeCombobox = true;
          }

          if (clickPt.stale && axEntry.fallbackPoint) {
            const check = await verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
            if (!check.ok) {
              const state = await runtime.getStateUnsafe(stateOpts);
              return { success: false, message: `Refused typing into stale ${selector}: ${check.reason}`, state };
            }
            runtime.emitAgentPointer?.({ x: axEntry.fallbackPoint.x, y: axEntry.fallbackPoint.y, action: 'click', ts: Date.now() });
            await page.mouse.click(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y).catch(() => {});
            const hasEdAfterFbClick = (await inspectActiveEditableState()).safeToSelectAll;
            if (!hasEdAfterFbClick) {
              await page
                .evaluate(({ px, py }) => {
                  const hit = document.elementFromPoint(px, py) as HTMLElement | null;
                  if (!hit) return;
                  const inp =
                    (hit.matches && hit.matches('input, textarea, [contenteditable]:not([contenteditable="false"])')
                      ? hit
                      : hit.querySelector('input:not([type="hidden"]), textarea, [contenteditable]:not([contenteditable="false"])')) as HTMLElement | null;
                  if (inp && typeof inp.focus === 'function') inp.focus();
                }, { px: axEntry.fallbackPoint.x, py: axEntry.fallbackPoint.y })
                .catch(() => {});
            }
            await dispatchTextKeys(safeText);
            didType = true;
          } else if (!clickPt.stale) {
            if (!clickPt.isSelect) {
              if (clickPt.canMouseClick && isChildFrame && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                const topIframeClear = await page
                  .evaluate(({ px, py }) => {
                    let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
                    let d = 0;
                    while (topHit && topHit.shadowRoot && d < 6) {
                      d++;
                      const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                      if (!next || next === topHit) break;
                      topHit = next;
                    }
                    return Boolean(topHit && topHit.tagName === 'IFRAME');
                  }, { px: clickPt.cx, py: clickPt.cy })
                  .catch(() => false);
                if (!topIframeClear) clickPt.canMouseClick = false;
              }

              if (clickPt.canMouseClick && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                runtime.emitAgentPointer?.({ x: clickPt.cx, y: clickPt.cy, action: 'click', ts: Date.now() });
                await page.mouse.click(clickPt.cx, clickPt.cy).catch(() => {});
              }
            }

            const ensureFrameFocusOrSelect = async () => {
              return axEntry.frame
                .evaluate(
                  ({ rKey, val }: { rKey: string; val: string }) => {
                    const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                    if (!el || !el.isConnected) return { isSelect: false, selectMatched: false, availableOptions: '', hasEditableFocus: false, currentVal: '' };
                    const doc = el.ownerDocument || document;
                    const fn: any = {};
                    fn.isEditableNode = (n: any) => {
                      if (!n || n.nodeType !== 1) return false;
                      const t = n.tagName;
                      if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                      if (t === 'INPUT') {
                        const tp = String(n.type || 'text').toLowerCase();
                        return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                      }
                      return false;
                    };
                    fn.getDeepActive = (startDoc: Document) => {
                      let ae: Element | null = startDoc.activeElement;
                      let d = 0;
                      while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                        d++;
                        ae = (ae as HTMLElement).shadowRoot!.activeElement;
                      }
                      return ae;
                    };

                    let inner: HTMLElement | null = null;
                    if (fn.isEditableNode(el)) inner = el;
                    else if (el.tagName === 'LABEL') {
                      const lbl = el as HTMLLabelElement;
                      inner = (lbl.control as HTMLElement | null) || (lbl.htmlFor ? doc.getElementById(lbl.htmlFor) : null);
                    }
                    if (!inner) {
                      const queue: any[] = [el];
                      for (let q = 0; q < queue.length && q < 40; q++) {
                        const node = queue[q];
                        const scope = node.shadowRoot || node;
                        const found = scope.querySelector(
                          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                        );
                        if (found && fn.isEditableNode(found)) {
                          inner = found;
                          break;
                        }
                        const hosts = scope.querySelectorAll ? scope.querySelectorAll('*') : [];
                        for (let h = 0; h < hosts.length && queue.length < 40; h++) {
                          if (hosts[h].shadowRoot) queue.push(hosts[h]);
                        }
                      }
                    }
                    if (!inner && el.parentElement) {
                      const candidates = el.parentElement.querySelectorAll(
                        'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                      );
                      if (candidates.length === 1 && fn.isEditableNode(candidates[0])) inner = candidates[0] as HTMLElement;
                    }
                    if (!inner) inner = el;

                    if (inner.tagName === 'SELECT') {
                      const sel = inner as HTMLSelectElement;
                      const targetLower = String(val || '').trim().toLowerCase();
                      const opts = Array.from(sel.options);
                      const opt =
                        opts.find((o) => o.value.trim().toLowerCase() === targetLower || o.text.trim().toLowerCase() === targetLower) ||
                        opts.find((o) => o.text.toLowerCase().includes(targetLower) || o.value.toLowerCase().includes(targetLower));
                      if (opt) {
                        const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
                        if (desc && typeof desc.set === 'function') {
                          desc.set.call(sel, opt.value);
                        } else {
                          sel.value = opt.value;
                        }
                        opt.selected = true;
                        sel.dispatchEvent(new Event('input', { bubbles: true }));
                        sel.dispatchEvent(new Event('change', { bubbles: true }));
                        return { isSelect: true, selectMatched: true, availableOptions: '', hasEditableFocus: true, currentVal: sel.value || '' };
                      }
                      const avail = opts
                        .slice(0, 12)
                        .map((o) => `"${o.text.trim() || o.value}"`)
                        .join(', ');
                      return { isSelect: true, selectMatched: false, availableOptions: avail, hasEditableFocus: true, currentVal: sel.value || '' };
                    }

                    let ae = fn.getDeepActive(doc);
                    if (!fn.isEditableNode(ae)) {
                      if (typeof inner.focus === 'function') inner.focus();
                      ae = fn.getDeepActive(doc);
                    }
                    if (!fn.isEditableNode(ae) && typeof inner.click === 'function') {
                      inner.click();
                      if (typeof inner.focus === 'function') inner.focus();
                      ae = fn.getDeepActive(doc);
                    }
                    const activeTarget = fn.isEditableNode(ae) && ae ? ae : inner;
                    const readVal =
                      activeTarget.tagName === 'INPUT' || activeTarget.tagName === 'TEXTAREA'
                        ? String((activeTarget as HTMLInputElement).value || '')
                        : String((activeTarget as HTMLElement).textContent || '');
                    return { isSelect: false, selectMatched: false, availableOptions: '', hasEditableFocus: fn.isEditableNode(ae), currentVal: readVal };
                  },
                  { rKey: refKey, val: safeText }
                )
                .catch(() => ({ isSelect: false, selectMatched: false, availableOptions: '', hasEditableFocus: false, currentVal: '' }));
            };

            const directMouseHit = !clickPt.isSelect && clickPt.canMouseClick && Boolean(clickPt.isDirectEditableHit);
            const focusRes = directMouseHit
              ? { isSelect: false, selectMatched: false, availableOptions: '', hasEditableFocus: true, currentVal: clickPt.beforeVal || '' }
              : await ensureFrameFocusOrSelect();
            if (focusRes.isSelect) {
              if (!focusRes.selectMatched) {
                verifyFailureReason = `Option "${safeText}" not found in ${selector}${focusRes.availableOptions ? ` (available: ${focusRes.availableOptions})` : ''}`;
              }
            } else {
              await dispatchTextKeys(
                safeText,
                true,
                directMouseHit
                  ? {
                      safeToSelectAll: Boolean(clickPt.safeToSelectAll),
                      isRichBlockEditor: Boolean(clickPt.isRichBlockEditor),
                      isEmptyStandardInput: Boolean(clickPt.isEmptyStandardInput),
                    }
                  : undefined
              );

              const verifyFrameTyped = async (prevVal: string) => {
                return axEntry.frame
                  .evaluate(
                    ({ rKey, expected, prev }: { rKey: string; expected: string; prev: string }) => {
                      const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                      if (!el) return { ok: true, value: expected, focused: true };
                      const doc = el.ownerDocument || document;
                      const fn: any = {};
                      let ae: Element | null = doc.activeElement;
                      let d = 0;
                      while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                        d++;
                        ae = (ae as HTMLElement).shadowRoot!.activeElement;
                      }
                      fn.isEd = (n: any) => {
                        if (!n || n.nodeType !== 1) return false;
                        if (n.tagName === 'TEXTAREA' || n.isContentEditable) return true;
                        if (n.tagName === 'INPUT') {
                          const tp = String(n.type || 'text').toLowerCase();
                          return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                        }
                        return false;
                      };
                      let candidate: any = fn.isEd(ae) ? ae : fn.isEd(el) ? el : el.querySelector('input, textarea, [contenteditable]:not([contenteditable="false"])');
                      if (!candidate && el.tagName === 'LABEL') {
                        const lbl = el as HTMLLabelElement;
                        candidate = lbl.control || (lbl.htmlFor ? doc.getElementById(lbl.htmlFor) : null);
                      }
                      if (!candidate && el.parentElement) {
                        const list = el.parentElement.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable]:not([contenteditable="false"])');
                        if (list.length === 1) candidate = list[0];
                      }
                      if (!fn.isEd(candidate)) {
                        return { ok: !expected.trim() || fn.isEd(ae), value: '', focused: fn.isEd(ae) };
                      }
                      const val =
                        candidate.tagName === 'INPUT' || candidate.tagName === 'TEXTAREA'
                          ? String(candidate.value || '')
                          : String(candidate.textContent || '');
                      const expTrim = expected.trim();
                      if (!expTrim) return { ok: true, value: val, focused: fn.isEd(ae) };
                      const normTyped = val.trim();
                      const normPrev = String(prev || '').trim();
                      const matchedText = normTyped.toLowerCase().includes(expTrim.toLowerCase());
                      const valueChanged = normTyped.length > 0 && normTyped !== normPrev;
                      const ok = matchedText || valueChanged || (!normTyped && Boolean(fn.isEd(ae)) && false);
                      return { ok, value: val, focused: fn.isEd(ae) };
                    },
                    { rKey: refKey, expected: safeText, prev: prevVal }
                  )
                  .catch(() => ({ ok: true, value: safeText, focused: true }));
              };

              let postCheck = await verifyFrameTyped(focusRes.currentVal || '');
              if (!postCheck.ok && safeText.trim().length > 0) {
                if (typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                  runtime.emitAgentPointer?.({ x: clickPt.cx, y: clickPt.cy, action: 'click', ts: Date.now() });
                  await page.mouse.click(clickPt.cx, clickPt.cy).catch(() => {});
                  await timeExecSettle(() => page.waitForTimeout(80).catch(() => {}));
                }
                const retryFocus = await ensureFrameFocusOrSelect();
                await dispatchTextKeys(safeText);
                postCheck = await verifyFrameTyped(retryFocus.currentVal || focusRes.currentVal || '');
                if (!postCheck.ok) {
                  verifyFailureReason = `Clicked ${selector} but field did not accept text "${safeText}" (current value: "${String(postCheck.value || '').slice(0, 40)}")`;
                }
              }
              typedPostOk = postCheck.ok;
              typedVerifiedValue = String(postCheck.value || '');
            }
            didType = !verifyFailureReason;
          }
        } else if (axEntry.backendDOMNodeId) {
          const { cdp, objectId } = await resolveCdpTarget(runtime, page, axEntry.backendDOMNodeId);
          const offX = axEntry.frameOffX ?? 0;
          const offY = axEntry.frameOffY ?? 0;

          // 3-point hit-test + label/Shadow DOM resolution matching clickUnsafe
          let clickPt: {
            canMouseClick: boolean;
            cx?: number;
            cy?: number;
            inIframe?: boolean;
            isSelect?: boolean;
            editableFound?: boolean;
          } = {
            canMouseClick: false,
          };

          if (objectId) {
            try {
              const evalHit = await cdp.send('Runtime.callFunctionOn', {
                objectId,
                arguments: [{ value: offX }, { value: offY }],
                functionDeclaration: `function(frameOffX, frameOffY) {
                  const el = this.nodeType === 3 ? this.parentElement : this;
                  if (!el || typeof el.getBoundingClientRect !== 'function') return { canMouseClick: false };
                  const doc = el.ownerDocument || document;
                  const win = doc.defaultView || window;

                  const isEditableNode = function(n) {
                    if (!n || n.nodeType !== 1) return false;
                    const t = n.tagName;
                    if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                    if (t === 'INPUT') {
                      const tp = String(n.type || 'text').toLowerCase();
                      return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                    }
                    return false;
                  };

                  let inner = null;
                  if (isEditableNode(el)) {
                    inner = el;
                  } else if (el.tagName === 'LABEL') {
                    if (el.control && isEditableNode(el.control)) {
                      inner = el.control;
                    } else if (el.getAttribute('for')) {
                      const byFor = doc.getElementById(el.getAttribute('for'));
                      if (byFor && isEditableNode(byFor)) inner = byFor;
                    }
                  }
                  if (!inner) {
                    const queue = [el];
                    for (let q = 0; q < queue.length && q < 40; q++) {
                      const node = queue[q];
                      const sr = node.shadowRoot;
                      const scope = sr || node;
                      const found = scope.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                      if (found && isEditableNode(found)) {
                        inner = found;
                        break;
                      }
                      if (sr) {
                        const srChildren = sr.querySelectorAll('*');
                        for (let c = 0; c < srChildren.length && queue.length < 40; c++) {
                          if (srChildren[c].shadowRoot) queue.push(srChildren[c]);
                        }
                      } else if (node.querySelectorAll) {
                        const hosts = node.querySelectorAll('*');
                        for (let h = 0; h < hosts.length && queue.length < 40; h++) {
                          if (hosts[h].shadowRoot) queue.push(hosts[h]);
                        }
                      }
                    }
                  }
                  if (!inner && el.parentElement) {
                    const candidates = el.parentElement.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                    if (candidates.length === 1 && isEditableNode(candidates[0])) {
                      inner = candidates[0];
                    }
                  }
                  if (!inner) inner = el;

                  const isSelect = inner.tagName === 'SELECT';
                  const editableFound = isEditableNode(inner);
                  const innerDoc = inner.ownerDocument || doc;
                  const innerWin = innerDoc.defaultView || win;
                  const docVw = innerWin.innerWidth || 1280;
                  const docVh = innerWin.innerHeight || 800;
                  const inIframe = innerDoc !== document;

                  let r = inner.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                    inner.scrollIntoView({ block: 'center', inline: 'nearest' });
                    r = inner.getBoundingClientRect();
                  }
                  if (r.width <= 0 || r.height <= 0) return { canMouseClick: false, inIframe, isSelect, editableFound };

                  const visL = Math.max(0, r.left);
                  const visR = Math.min(docVw, r.right);
                  const visT = Math.max(0, r.top);
                  const visB = Math.min(docVh, r.bottom);
                  if (visR - visL < 2 || visB - visT < 2) return { canMouseClick: false, inIframe, isSelect, editableFound };

                  const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                  const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                  const visW = visR - visL;
                  const sampleXs = [
                    lcX,
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
                  ];
                  const rootNode = inner.getRootNode ? inner.getRootNode() : innerDoc;
                  const elArea = Math.max(1, r.width * r.height);

                  for (let s = 0; s < sampleXs.length; s++) {
                    const sx = sampleXs[s];
                    const sy = lcY;
                    let hit = null;
                    try {
                      hit =
                        (rootNode && typeof rootNode.elementFromPoint === 'function' ? rootNode.elementFromPoint(sx, sy) : null) ||
                        innerDoc.elementFromPoint(sx, sy);
                    } catch {}
                    if (!hit) continue;

                    const hitLabel = hit.tagName === 'LABEL' ? hit : (hit.closest ? hit.closest('label') : null);
                    let ok = false;
                    if (hit === inner || inner.contains(hit) || el.contains(hit)) {
                      ok = true;
                    } else if (hitLabel && (hitLabel.control === inner || (inner.id && hitLabel.getAttribute('for') === inner.id))) {
                      ok = true;
                    } else if (hit.contains(inner)) {
                      const hr = hit.getBoundingClientRect();
                      ok = hr.width * hr.height <= elArea * 2.4 && hr.width <= r.width * 1.8 + 20 && hr.height <= r.height * 1.8 + 20;
                    } else if (inner.parentElement && inner.parentElement.contains(hit)) {
                      const pr = inner.parentElement.getBoundingClientRect();
                      ok = pr.width <= r.width * 2.2 + 40 && pr.height <= r.height * 2.4 + 40;
                    }

                    if (ok) {
                      return {
                        canMouseClick: true,
                        cx: Math.max(1, Math.min(1279, Math.round(sx + frameOffX))),
                        cy: Math.max(1, Math.min(799, Math.round(sy + frameOffY))),
                        inIframe,
                        isSelect,
                        editableFound,
                      };
                    }
                  }

                  return { canMouseClick: false, inIframe, isSelect, editableFound };
                }`,
                returnByValue: true,
              });
              clickPt = evalHit?.result?.value || { canMouseClick: false };
            } catch {}
          }

          if (clickPt.canMouseClick && clickPt.inIframe && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
            const topIframeClear = await page
              .evaluate(({ px, py }) => {
                let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
                let d = 0;
                while (topHit && topHit.shadowRoot && d < 6) {
                  d++;
                  const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                  if (!next || next === topHit) break;
                  topHit = next;
                }
                return Boolean(topHit && topHit.tagName === 'IFRAME');
              }, { px: clickPt.cx, py: clickPt.cy })
              .catch(() => false);
            if (!topIframeClear) clickPt.canMouseClick = false;
          }

          if (clickPt.canMouseClick && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
            runtime.emitAgentPointer?.({ x: clickPt.cx, y: clickPt.cy, action: 'click', ts: Date.now() });
            await page.mouse.click(clickPt.cx, clickPt.cy).catch(() => {});
          }

          // Handle <select> OR ensure an editable inner node actually owns focus (without stealing focus off an already-focused input!)
          const ensureFocusOrSelect = async (): Promise<{
            isSelect: boolean;
            selectMatched?: boolean;
            availableOptions?: string;
            hasEditableFocus: boolean;
            sameOriginVerifiable: boolean;
            currentVal: string;
          }> => {
            if (!objectId) {
              await cdp.send('DOM.focus', { backendNodeId: axEntry.backendDOMNodeId }).catch(() => {});
              return { isSelect: false, hasEditableFocus: true, sameOriginVerifiable: false, currentVal: '' };
            }
            try {
              const res = await cdp.send('Runtime.callFunctionOn', {
                objectId,
                arguments: [{ value: safeText }],
                functionDeclaration: `function(val) {
                  const el = this.nodeType === 3 ? this.parentElement : this;
                  if (!el) return { isSelect: false, hasEditableFocus: false, sameOriginVerifiable: false, currentVal: '' };
                  const doc = el.ownerDocument || document;

                  const isEditableNode = function(n) {
                    if (!n || n.nodeType !== 1) return false;
                    const t = n.tagName;
                    if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                    if (t === 'INPUT') {
                      const tp = String(n.type || 'text').toLowerCase();
                      return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                    }
                    return false;
                  };

                  const getDeepActive = function(startDoc) {
                    let ae = startDoc.activeElement;
                    let d = 0;
                    while (ae && ae.shadowRoot && ae.shadowRoot.activeElement && d < 6) {
                      d++;
                      ae = ae.shadowRoot.activeElement;
                    }
                    return ae;
                  };

                  let inner = null;
                  if (isEditableNode(el)) {
                    inner = el;
                  } else if (el.tagName === 'LABEL') {
                    if (el.control && isEditableNode(el.control)) {
                      inner = el.control;
                    } else if (el.getAttribute('for')) {
                      const byFor = doc.getElementById(el.getAttribute('for'));
                      if (byFor && isEditableNode(byFor)) inner = byFor;
                    }
                  }
                  if (!inner) {
                    const queue = [el];
                    for (let q = 0; q < queue.length && q < 40; q++) {
                      const node = queue[q];
                      const scope = node.shadowRoot || node;
                      const found = scope.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                      if (found && isEditableNode(found)) {
                        inner = found;
                        break;
                      }
                      if (node.querySelectorAll) {
                        const hosts = node.querySelectorAll('*');
                        for (let h = 0; h < hosts.length && queue.length < 40; h++) {
                          if (hosts[h].shadowRoot) queue.push(hosts[h]);
                        }
                      }
                    }
                  }
                  if (!inner && el.parentElement) {
                    const candidates = el.parentElement.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                    if (candidates.length === 1 && isEditableNode(candidates[0])) {
                      inner = candidates[0];
                    }
                  }
                  if (!inner) inner = el;

                  if (inner.tagName === 'SELECT') {
                    const sel = inner;
                    const targetLower = String(val || '').trim().toLowerCase();
                    const opts = Array.from(sel.options).filter((o) => !o.disabled);
                    const opt =
                      opts.find((o) => o.value.trim().toLowerCase() === targetLower || o.text.trim().toLowerCase() === targetLower) ||
                      opts.find((o) => o.text.toLowerCase().includes(targetLower) || o.value.toLowerCase().includes(targetLower));
                    if (opt) {
                      const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
                      if (desc && typeof desc.set === 'function') {
                        desc.set.call(sel, opt.value);
                      } else {
                        sel.value = opt.value;
                      }
                      opt.selected = true;
                      sel.dispatchEvent(new Event('input', { bubbles: true }));
                      sel.dispatchEvent(new Event('change', { bubbles: true }));
                      return { isSelect: true, selectMatched: true, hasEditableFocus: true, sameOriginVerifiable: true, currentVal: sel.value || '' };
                    }
                    const avail = opts.slice(0, 12).map((o) => '"' + (o.text.trim() || o.value) + '"').join(', ');
                    return { isSelect: true, selectMatched: false, availableOptions: avail, hasEditableFocus: true, sameOriginVerifiable: true, currentVal: sel.value || '' };
                  }

                  let ae = getDeepActive(doc);
                  // Only force focus if an editable node does NOT already own focus (avoids pulling focus away from React-mounted or Shadow inputs clicked by mouse)
                  if (!isEditableNode(ae)) {
                    if (typeof inner.focus === 'function') {
                      inner.focus();
                    }
                    ae = getDeepActive(doc);
                  }
                  if (!isEditableNode(ae) && typeof inner.click === 'function') {
                    inner.click();
                    if (typeof inner.focus === 'function') inner.focus();
                    ae = getDeepActive(doc);
                  }

                  const activeTarget = isEditableNode(ae) ? ae : inner;
                  const readVal = activeTarget.tagName === 'INPUT' || activeTarget.tagName === 'TEXTAREA'
                    ? String(activeTarget.value || '')
                    : String(activeTarget.innerText || activeTarget.textContent || '');

                  return {
                    isSelect: false,
                    hasEditableFocus: isEditableNode(ae),
                    sameOriginVerifiable: isEditableNode(activeTarget),
                    currentVal: readVal,
                  };
                }`,
                returnByValue: true,
              });
              return res?.result?.value || { isSelect: false, hasEditableFocus: false, sameOriginVerifiable: false, currentVal: '' };
            } catch {
              await cdp.send('DOM.focus', { backendNodeId: axEntry.backendDOMNodeId }).catch(() => {});
              return { isSelect: false, hasEditableFocus: true, sameOriginVerifiable: false, currentVal: '' };
            }
          };

          let focusRes = await ensureFocusOrSelect();
          if (!focusRes.isSelect && !focusRes.hasEditableFocus) {
            await cdp.send('DOM.focus', { backendNodeId: axEntry.backendDOMNodeId }).catch(() => {});
            focusRes = await ensureFocusOrSelect();
          }

          if (focusRes.isSelect) {
            if (focusRes.selectMatched === false) {
              verifyFailureReason = `Option "${safeText}" not found in ${selector}${focusRes.availableOptions ? ` (available: ${focusRes.availableOptions})` : ''}`;
            }
          } else {
            await dispatchTextKeys(safeText);

            // Post-type verification inside the target/focused editable element
            const verifyTyped = async (prevVal: string) => {
              if (!objectId) return { ok: true, value: safeText };
              try {
                const vRes = await cdp.send('Runtime.callFunctionOn', {
                  objectId,
                  functionDeclaration: `function() {
                    const el = this.nodeType === 3 ? this.parentElement : this;
                    if (!el) return { verifiable: false, focused: false, value: '' };
                    const doc = el.ownerDocument || document;
                    let ae = doc.activeElement;
                    let d = 0;
                    while (ae && ae.shadowRoot && ae.shadowRoot.activeElement && d < 6) {
                      d++;
                      ae = ae.shadowRoot.activeElement;
                    }
                    const isEd = function(n) {
                      if (!n || n.nodeType !== 1) return false;
                      if (n.tagName === 'TEXTAREA' || n.isContentEditable) return true;
                      if (n.tagName === 'INPUT') {
                        const tp = String(n.type || 'text').toLowerCase();
                        return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                      }
                      return false;
                    };
                    let candidate = isEd(ae) ? ae : (isEd(el) ? el : el.querySelector('input, textarea, [contenteditable]:not([contenteditable="false"])'));
                    if (!candidate && el.tagName === 'LABEL') {
                      candidate = el.control || (el.getAttribute('for') ? doc.getElementById(el.getAttribute('for')) : null);
                    }
                    if (!candidate && el.parentElement) {
                      const list = el.parentElement.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable]:not([contenteditable="false"])');
                      if (list.length === 1) candidate = list[0];
                    }
                    if (!isEd(candidate)) return { verifiable: false, focused: isEd(ae), value: '' };
                    const val = candidate.tagName === 'INPUT' || candidate.tagName === 'TEXTAREA'
                      ? String(candidate.value || '')
                      : String(candidate.innerText || candidate.textContent || '');
                    return { verifiable: true, focused: isEd(ae), value: val };
                  }`,
                  returnByValue: true,
                });
                const info = vRes?.result?.value;
                if (!info || !info.verifiable) {
                  return { ok: !safeText.trim() || Boolean(info?.focused), value: '' };
                }
                const expTrim = safeText.trim();
                if (!expTrim) return { ok: true, value: info.value };
                const normTyped = String(info.value || '').trim();
                const normPrev = String(prevVal || '').trim();
                const matchedText = normTyped.toLowerCase().includes(expTrim.toLowerCase());
                const valueChanged = normTyped.length > 0 && normTyped !== normPrev;
                const ok = matchedText || valueChanged;
                return { ok, value: info.value, focused: info.focused };
              } catch {
                return { ok: true, value: safeText };
              }
            };

            let postCheck = await verifyTyped(focusRes.currentVal || '');
            if (!postCheck.ok && safeText.trim().length > 0) {
              // Single automatic recovery: click fallback point if known, re-focus, and re-type
              if (typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                runtime.emitAgentPointer?.({ x: clickPt.cx, y: clickPt.cy, action: 'click', ts: Date.now() });
                await page.mouse.click(clickPt.cx, clickPt.cy).catch(() => {});
                await timeExecSettle(() => page.waitForTimeout(80).catch(() => {}));
              }
              const retryFocus = await ensureFocusOrSelect();
              await dispatchTextKeys(safeText);
              postCheck = await verifyTyped(retryFocus.currentVal || focusRes.currentVal || '');
              if (!postCheck.ok) {
                verifyFailureReason = `Clicked ${selector} but field did not accept text "${safeText}" (current value: "${String(postCheck.value || '').slice(0, 40)}")`;
              }
            }
            typedPostOk = postCheck.ok;
            typedVerifiedValue = String(postCheck.value || '');
          }
          didType = !verifyFailureReason;
        } else if (axEntry.fallbackPoint) {
          const check = await verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
          if (!check.ok) {
            const state = await runtime.getStateUnsafe(stateOpts);
            return { success: false, message: `Refused typing into stale ${selector}: ${check.reason}`, state };
          }

          runtime.emitAgentPointer?.({ x: axEntry.fallbackPoint.x, y: axEntry.fallbackPoint.y, action: 'click', ts: Date.now() });
          await page.mouse.click(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y).catch(() => {});

          // Ensure editable element at/associated with fallbackPoint actually gained focus (handles <label> / Shadow DOM)
          const fbState = await page
            .evaluate(({ px, py }) => {
              let ae: Element | null = document.activeElement;
              let d = 0;
              while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                d++;
                ae = (ae as HTMLElement).shadowRoot!.activeElement;
              }
              if (ae && ae.tagName === 'IFRAME') {
                return { inIframe: true, focused: true, value: '' };
              }
              const aeTag = ae ? ae.tagName : '';
              const aeType = aeTag === 'INPUT' ? String((ae as HTMLInputElement).type || 'text').toLowerCase() : '';
              let aeIsEd = Boolean(
                ae &&
                  (aeTag === 'TEXTAREA' ||
                    (ae as HTMLElement).isContentEditable ||
                    (aeTag === 'INPUT' && aeType !== 'hidden' && aeType !== 'submit' && aeType !== 'button' && aeType !== 'reset' && aeType !== 'image'))
              );
              if (!aeIsEd) {
                let hit = document.elementFromPoint(px, py) as HTMLElement | null;
                let sd = 0;
                while (hit && hit.shadowRoot && sd < 6) {
                  sd++;
                  const innerHit = hit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                  if (!innerHit || innerHit === hit) break;
                  hit = innerHit;
                }
                let targetEd: HTMLElement | null = null;
                if (hit) {
                  const lbl = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest('label') as HTMLLabelElement | null);
                  if (lbl) {
                    const ctrl = lbl.control || (lbl.htmlFor ? document.getElementById(lbl.htmlFor) : null);
                    if (ctrl) {
                      const ct = ctrl.tagName;
                      const ctp = ct === 'INPUT' ? String((ctrl as HTMLInputElement).type || 'text').toLowerCase() : '';
                      if (ct === 'TEXTAREA' || (ctrl as HTMLElement).isContentEditable || (ct === 'INPUT' && ctp !== 'hidden' && ctp !== 'submit' && ctp !== 'button' && ctp !== 'reset' && ctp !== 'image')) {
                        targetEd = ctrl as HTMLElement;
                      }
                    }
                  }
                  if (!targetEd) {
                    const inner = hit.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, [contenteditable]:not([contenteditable="false"])') as HTMLElement | null;
                    if (inner) targetEd = inner;
                  }
                  if (!targetEd && hit.parentElement) {
                    const list = hit.parentElement.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, [contenteditable]:not([contenteditable="false"])');
                    if (list.length === 1) targetEd = list[0] as HTMLElement;
                  }
                }
                if (targetEd) {
                  targetEd.focus();
                  ae = targetEd;
                  aeIsEd = true;
                }
              }
              return { inIframe: false, focused: aeIsEd, value: '' };
            }, { px: axEntry.fallbackPoint.x, py: axEntry.fallbackPoint.y })
            .catch(() => ({ inIframe: false, focused: false, value: '' }));

          await dispatchTextKeys(safeText);

          if (!fbState.inIframe && safeText.trim().length > 0) {
            const postFb = await page
              .evaluate(() => {
                let ae: Element | null = document.activeElement;
                let d = 0;
                while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                  d++;
                  ae = (ae as HTMLElement).shadowRoot!.activeElement;
                }
                if (!ae || ae === document.body) return { focused: false, val: '' };
                const val =
                  ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'
                    ? String((ae as HTMLInputElement).value || '')
                    : String((ae as HTMLElement).innerText || '');
                return { focused: true, val };
              })
              .catch(() => ({ focused: true, val: safeText }));

            if (!postFb.focused && !postFb.val.trim()) {
              verifyFailureReason = `Clicked ${selector} at (${axEntry.fallbackPoint.x}, ${axEntry.fallbackPoint.y}) but no editable field received focus`;
            }
          }
          didType = !verifyFailureReason;
        }
      } else {
        let el = await page.$(selector);
        if (!el) {
          el = await page.$('input[type="text"], input[type="search"], textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="hidden"])');
        }

        if (el) {
          await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
          await el.click({ timeout: 2000 }).catch(() => {});

          let targetInput = el;
          const tagName = await el.evaluate((e) => e.tagName.toLowerCase()).catch(() => 'input');
          if (tagName !== 'input' && tagName !== 'textarea') {
            const innerInput = await el.$('input, textarea');
            if (innerInput) {
              targetInput = innerInput;
            }
          }

          const preInputMeta = await targetInput
            .evaluate((n: any) => ({
              tag: String(n.tagName || '').toLowerCase(),
              disabled: Boolean(n.disabled),
              readOnly: Boolean(n.readOnly),
              val: 'value' in n ? String(n.value || '') : String(n.innerText || n.textContent || ''),
            }))
            .catch(() => ({ tag: tagName, disabled: false, readOnly: false, val: '' }));

          if (preInputMeta.disabled || preInputMeta.readOnly) {
            verifyFailureReason = `Target ${selector} is ${preInputMeta.disabled ? 'disabled' : 'readonly'} and cannot accept typed text`;
          } else {
            if (shouldClear) {
              try {
                await targetInput.fill('', { timeout: 1500 });
              } catch {
                await page.keyboard.press(selectAllShortcut).catch(() => {});
                await page.keyboard.press('Backspace').catch(() => {});
              }
            } else {
              await page.keyboard.press('End').catch(() => {});
            }

            if (safeText.includes('\n') || safeText.length > 60) {
              const parts = safeText.split('\n');
              for (let p = 0; p < parts.length; p++) {
                if (parts[p]) await page.keyboard.insertText(parts[p]);
                if (p < parts.length - 1) await page.keyboard.press('Enter');
              }
            } else {
              await targetInput.type(safeText, { delay: 4, timeout: 2500 }).catch(async () => {
                await page.keyboard.insertText(safeText).catch(() => {});
              });
            }

            if (safeText.trim().length > 0 && (preInputMeta.tag === 'input' || preInputMeta.tag === 'textarea')) {
              const postVal = await targetInput.evaluate((n: any) => String(n.value || '')).catch(() => '');
              const normPost = postVal.trim();
              const normPre = preInputMeta.val.trim();
              const matched = normPost.toLowerCase().includes(safeText.trim().toLowerCase());
              const changed = normPost.length > 0 && normPost !== normPre;
              if (!matched && !changed) {
                verifyFailureReason = `Target ${selector} did not accept text "${safeText}" (current value: "${normPost.slice(0, 40)}")`;
              }
            }
            didType = !verifyFailureReason;
          }
        }
      }

      if (verifyFailureReason) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: verifyFailureReason, state };
      }

      if (didType) {
        let popupLoopFreshSnap: Awaited<ReturnType<typeof readActiveControlSnapshot>> | null = null;
        // Only press Enter when the caller explicitly requested submit=true (never force Enter on autocomplete dropdowns)
        if (submit) {
          await timeExecSettle(() => page.waitForTimeout(35).catch(() => {}));
          await page.keyboard.press('Enter').catch(() => {});
          await waitFastSettle(runtime, page, preUrlForType, initialPagesForType, preDomSigForType, 220);
          if (page.url() !== preUrlForType || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
            await waitForDomReady(page, 1200).catch(() => {});
          }
        } else if (
          (targetLooksLikeCombobox || looksLikeCommandTrigger) &&
          safeText.trim().length > 0 &&
          !safeText.includes('\t') &&
          !safeText.includes('\n')
        ) {
          // Early-exit observer for async autocomplete listboxes & SaaS slash/mention portals
          // When a dropdown was already open before typing (e.g. default popular cities), wait until options actually refresh
          await timeExecSettle(async () => {
            const hadPreOptions = prePopupOptionCount > 0 && Boolean(prePopupOptionsSig);
            const maxPopupWaitMs = targetLooksLikeCombobox ? (hadPreOptions ? 750 : 550) : 420;
            const popupDeadline = Date.now() + maxPopupWaitMs;
            let sawOptionsDrop = false;
            let lastSeenSnap: Awaited<ReturnType<typeof readActiveControlSnapshot>> | null = null;
            while (Date.now() < popupDeadline) {
              const snapNow = await readActiveControlSnapshot(page);
              lastSeenSnap = snapNow;
              popupLoopFreshSnap = snapNow;
              if (snapNow.hasOpenListbox && snapNow.optionCount > 0) {
                if (!hadPreOptions) break;
                if (sawOptionsDrop || (snapNow.optionsSig && snapNow.optionsSig !== prePopupOptionsSig)) break;
              } else if (hadPreOptions && snapNow.optionCount === 0) {
                sawOptionsDrop = true;
              }
              if (!looksLikeCommandTrigger && !targetLooksLikeCombobox && Date.now() - popupDeadline + maxPopupWaitMs >= 160 && !snapNow.isCombobox) break;
              popupLoopFreshSnap = null;
              await new Promise((r) => setTimeout(r, 45));
            }
            if (!popupLoopFreshSnap && lastSeenSnap) {
              popupLoopFreshSnap = lastSeenSnap;
            }
          });
        } else {
          await timeExecSettle(() => page.waitForTimeout(45).catch(() => {}));
        }

        const postControlSnap =
          page.url() !== preUrlForType
            ? null
            : popupLoopFreshSnap
              ? popupLoopFreshSnap
              : targetLooksLikeSearchbox && !submit && typedPostOk && typedVerifiedValue !== undefined
                ? {
                    value: typedVerifiedValue.trim().slice(0, 120),
                    isCombobox: false,
                    isSearchbox: true,
                    hasOpenListbox: false,
                    hasActiveOption: false,
                    optionCount: 0,
                  }
                : await readActiveControlSnapshot(page);
        const afterValue = postControlSnap ? postControlSnap.value : undefined;
        const revertedAfterSubmit = Boolean(
          submit &&
            page.url() === preUrlForType &&
            postControlSnap &&
            safeText.trim().length > 0 &&
            !afterValue?.toLowerCase().includes(safeText.trim().toLowerCase()) &&
            (afterValue === '' || afterValue === beforeValue)
        );

        const state = await runtime.getStateUnsafe(stateOpts);
        const targetDesc = hasExplicitTarget ? selector : 'focused element';
        return {
          success: true,
          beforeValue,
          ...(afterValue !== undefined ? { afterValue } : {}),
          ...(targetLooksLikeSearchbox ? { isSearchbox: true } : {}),
          ...(revertedAfterSubmit ? { reverted: true } : {}),
          ...(postControlSnap?.hasOpenListbox && !targetLooksLikeSearchbox ? { popupOpen: true } : {}),
          message: revertedAfterSubmit
            ? `Typed "${safeText}" + Enter into ${targetDesc}, but field reverted to "${afterValue || ''}" (not committed)`
            : `Typed "${safeText}" into ${targetDesc}`,
          state,
        };
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Input element not found: ${selector}`, state };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Type error: ${err.message}`, state };
    }
  });
}

export function selectOption(
  runtime: ChromiumRuntime,
  target: string,
  optionValue: string,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const selector = String(target || '').trim();
    const optQuery = String(optionValue ?? '').trim();

    try {
      if (!selector || !optQuery) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: 'select_option requires both target (el-X) and value.', state };
      }

      const axId = normalizeTargetId(selector);
      const axEntry = runtime.axTargetMap.get(axId);
      if (/^el-\d+$/i.test(axId) && !axEntry) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
      }

      const preUrl = page.url();
      const initialPagesCount = (runtime.context?.pages() || []).length;
      const preDomSig = await readQuickDomSig(page, axEntry?.frame);

      let result: {
        foundSelect: boolean;
        tagFound?: string;
        roleFound?: string;
        matched?: boolean;
        selectedLabel?: string;
        selectedValue?: string;
        availableOptions?: string;
      } = { foundSelect: false };

      if (axEntry?.frame && axEntry.refKey) {
        result = await axEntry.frame
          .evaluate(
            ({ rKey, val }: { rKey: string; val: string }) => {
              const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
              if (!el || !el.isConnected) return { foundSelect: false };
              const doc = el.ownerDocument || document;
              let sel: HTMLSelectElement | null = null;
              if (el.tagName === 'SELECT') sel = el as HTMLSelectElement;
              else if (el.tagName === 'LABEL') {
                const lbl = el as HTMLLabelElement;
                const ctrl = lbl.control || (lbl.htmlFor ? doc.getElementById(lbl.htmlFor) : null);
                if (ctrl && ctrl.tagName === 'SELECT') sel = ctrl as HTMLSelectElement;
              }
              if (!sel) {
                const inner = (el.shadowRoot || el).querySelector('select') as HTMLSelectElement | null;
                if (inner) sel = inner;
              }
              if (!sel && el.parentElement) {
                const siblings = el.parentElement.querySelectorAll('select');
                if (siblings.length === 1) sel = siblings[0] as HTMLSelectElement;
              }
              if (!sel) {
                return {
                  foundSelect: false,
                  tagFound: el.tagName.toLowerCase(),
                  roleFound: el.getAttribute('role') || '',
                };
              }

              const q = String(val || '').trim().toLowerCase();
              const opts = Array.from(sel.options).filter((o) => !o.disabled);
              const opt =
                opts.find((o) => o.value.trim().toLowerCase() === q || o.text.trim().toLowerCase() === q) ||
                opts.find((o) => o.text.trim().toLowerCase().startsWith(q) || o.value.trim().toLowerCase().startsWith(q)) ||
                opts.find((o) => o.text.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
              if (!opt) {
                const avail = opts
                  .slice(0, 15)
                  .map((o) => `"${o.text.trim() || o.value}"`)
                  .join(', ');
                return { foundSelect: true, matched: false, availableOptions: avail };
              }

              const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
              if (desc && typeof desc.set === 'function') {
                desc.set.call(sel, opt.value);
              } else {
                sel.value = opt.value;
              }
              opt.selected = true;
              sel.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              sel.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
              return {
                foundSelect: true,
                matched: true,
                selectedLabel: opt.text.trim() || opt.value,
                selectedValue: opt.value,
              };
            },
            { rKey: axEntry.refKey, val: optQuery }
          )
          .catch(() => ({ foundSelect: false }));
      } else if (axEntry?.backendDOMNodeId) {
        const { cdp, objectId } = await resolveCdpTarget(runtime, page, axEntry.backendDOMNodeId);
        if (objectId) {
          const evalRes = await cdp
            .send('Runtime.callFunctionOn', {
              objectId,
              arguments: [{ value: optQuery }],
              functionDeclaration: `function(val) {
                const el = this.nodeType === 3 ? this.parentElement : this;
                if (!el) return { foundSelect: false };
                const doc = el.ownerDocument || document;
                let sel = el.tagName === 'SELECT' ? el : null;
                if (!sel && el.tagName === 'LABEL') {
                  const ctrl = el.control || (el.getAttribute('for') ? doc.getElementById(el.getAttribute('for')) : null);
                  if (ctrl && ctrl.tagName === 'SELECT') sel = ctrl;
                }
                if (!sel) {
                  const inner = (el.shadowRoot || el).querySelector('select');
                  if (inner) sel = inner;
                }
                if (!sel && el.parentElement) {
                  const siblings = el.parentElement.querySelectorAll('select');
                  if (siblings.length === 1) sel = siblings[0];
                }
                if (!sel) {
                  return { foundSelect: false, tagFound: String(el.tagName || '').toLowerCase(), roleFound: el.getAttribute('role') || '' };
                }
                const q = String(val || '').trim().toLowerCase();
                const opts = Array.from(sel.options).filter((o) => !o.disabled);
                const opt =
                  opts.find((o) => o.value.trim().toLowerCase() === q || o.text.trim().toLowerCase() === q) ||
                  opts.find((o) => o.text.trim().toLowerCase().startsWith(q) || o.value.trim().toLowerCase().startsWith(q)) ||
                  opts.find((o) => o.text.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
                if (!opt) {
                  const avail = opts.slice(0, 15).map((o) => '"' + (o.text.trim() || o.value) + '"').join(', ');
                  return { foundSelect: true, matched: false, availableOptions: avail };
                }
                const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
                if (desc && typeof desc.set === 'function') desc.set.call(sel, opt.value);
                else sel.value = opt.value;
                opt.selected = true;
                sel.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                return { foundSelect: true, matched: true, selectedLabel: opt.text.trim() || opt.value, selectedValue: opt.value };
              }`,
              returnByValue: true,
            })
            .catch(() => null);
          if (evalRes?.result?.value) {
            result = evalRes.result.value;
          }
        }
      } else {
        const el = await page.$(selector);
        if (el) {
          const matchedVals = await el.selectOption([{ label: optQuery }, { value: optQuery }]).catch(() => [] as string[]);
          if (Array.isArray(matchedVals) && matchedVals.length > 0) {
            result = { foundSelect: true, matched: true, selectedLabel: optQuery, selectedValue: matchedVals[0] };
          }
        }
      }

      if (!result.foundSelect) {
        const state = await runtime.getStateUnsafe(stateOpts);
        const widgetHint = result.tagFound
          ? `Target ${selector} is a <${result.tagFound}>${result.roleFound ? ` (role="${result.roleFound}")` : ''}, not a native <select>. Use click(${selector}) to open custom dropdowns.`
          : `Native <select> not found for ${selector}.`;
        return { success: false, message: widgetHint, state };
      }

      if (!result.matched) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: false,
          message: `Option "${optQuery}" not found in ${selector}${result.availableOptions ? ` (available: ${result.availableOptions})` : ''}`,
          state,
        };
      }

      await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 180, axEntry?.frame);
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        message: `Selected "${result.selectedLabel || optQuery}" in ${selector}`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `select_option error: ${err.message}`, state };
    }
  });
}
