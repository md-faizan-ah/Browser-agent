export function registerBrowserRoleResolver(): void {
  const w = window as any;
  const fn = (w.__aiVtr || (w.__aiVtr = {}));

  fn.resolveInteractiveElementRole = (ctx: {
    el: HTMLElement;
    tag: string;
    tagLower: string;
    roleAttr: string;
    isInputTag: boolean;
    inputType: string;
    isSubmitBtn: boolean;
    isNativeLink: boolean;
    isNativeControl: boolean;
    isCanvas: boolean;
    isSvgRoot: boolean;
    cs: CSSStyleDeclaration;
    selfVisHidden: boolean;
    isHoverHiddenNode: boolean;
    inModal: boolean;
    hasInteractiveAncestor: boolean;
    inAriaHiddenStepper?: boolean;
    popupListRole: 'listbox' | 'menu' | '';
    docVw: number;
    docVh: number;
    activeModalEl: HTMLElement | null;
    openOverlayRootSet: Set<Element>;
    INTERACTIVE_DESC_SEL: string;
    NATIVE_INTERACTIVE_ROLES: Record<string, string>;
    rectCache: DOMRect | null;
  }) => {
    const {
      el,
      tag,
      tagLower,
      roleAttr,
      isInputTag,
      inputType,
      isSubmitBtn,
      isNativeLink,
      isNativeControl,
      isCanvas,
      isSvgRoot,
      cs,
      selfVisHidden,
      isHoverHiddenNode,
      inModal,
      hasInteractiveAncestor,
      inAriaHiddenStepper = false,
      popupListRole,
      docVw,
      docVh,
      activeModalEl,
      openOverlayRootSet,
      INTERACTIVE_DESC_SEL,
      NATIVE_INTERACTIVE_ROLES,
      rectCache: initRectCache,
    } = ctx;
    let rectCache = initRectCache;

    const rawCeAttr = el.getAttribute('contenteditable');
    const hasExplicitCe = rawCeAttr !== null && rawCeAttr.toLowerCase() !== 'false';
    const isContentEditable =
      hasExplicitCe ||
      (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable));

    const hasAriaRole = Boolean(NATIVE_INTERACTIVE_ROLES[roleAttr]);
    const isGridCellControl =
      roleAttr === 'gridcell' || roleAttr === 'cell' || roleAttr === 'columnheader' || roleAttr === 'rowheader';
    const tabIdxAttr = el.getAttribute('tabindex');
    const hasPositiveOrZeroTab = tabIdxAttr !== null && tabIdxAttr !== '' && Number(tabIdxAttr) >= 0;
    const cls = typeof el.className === 'string' ? el.className : '';
    const hasClickAttr = el.hasAttribute('onclick');
    const hasAriaTrigger =
      el.hasAttribute('aria-haspopup') ||
      el.hasAttribute('aria-expanded') ||
      (el.hasAttribute('aria-controls') && el.childElementCount <= 8);
    const isInteractiveRowRole =
      roleAttr === 'row' && (hasPositiveOrZeroTab || hasClickAttr || cs.cursor === 'pointer' || el.hasAttribute('aria-selected'));
    const isCustomBtnTag = tagLower.includes('button') || tagLower.endsWith('-btn');
    const hasBtnClass = /(?:^|\s|[-_])(?:button|btn|cta|apply|submit)(?:\s|$|[-_])/i.test(cls);
    const isPointerSkipTag =
      tag === 'BODY' ||
      tag === 'HTML' ||
      tag === 'MAIN' ||
      tag === 'FORM' ||
      tag === 'LABEL' ||
      tag === 'UL' ||
      tag === 'OL' ||
      tag === 'TABLE' ||
      tag === 'TBODY';
    const isOverlayContainerRoot =
      openOverlayRootSet.has(el) ||
      el === activeModalEl ||
      roleAttr === 'dialog' ||
      roleAttr === 'alertdialog' ||
      roleAttr === 'menu' ||
      roleAttr === 'listbox';

    let hiddenToggleCardInput: HTMLInputElement | null = null;
    let hiddenSelectLabelControl: HTMLSelectElement | null = null;
    if (tag === 'LABEL') {
      const lblCtrl = (el as HTMLLabelElement).control as HTMLInputElement | HTMLSelectElement | null;
      if (lblCtrl && lblCtrl.tagName === 'INPUT') {
        const lType = String((lblCtrl as HTMLInputElement).type || '').toLowerCase();
        if (lType === 'checkbox' || lType === 'radio') {
          const tr = lblCtrl.getBoundingClientRect();
          const tcs = window.getComputedStyle(lblCtrl);
          if (
            !tcs ||
            tcs.display === 'none' ||
            tcs.visibility === 'hidden' ||
            Number(tcs.opacity) <= 0.05 ||
            tr.width <= 4 ||
            tr.height <= 4
          ) {
            hiddenToggleCardInput = lblCtrl as HTMLInputElement;
          }
        }
      } else if (lblCtrl && lblCtrl.tagName === 'SELECT') {
        const sr = lblCtrl.getBoundingClientRect();
        const scs = window.getComputedStyle(lblCtrl);
        if (
          scs &&
          scs.pointerEvents !== 'none' &&
          (scs.display === 'none' || scs.visibility === 'hidden' || Number(scs.opacity) <= 0.05) &&
          sr.width >= 24 &&
          sr.height >= 16
        ) {
          hiddenSelectLabelControl = lblCtrl as HTMLSelectElement;
        }
      }
    }
    if (
      !hiddenToggleCardInput &&
      !isInputTag &&
      !isNativeControl &&
      !isContentEditable &&
      !isSvgRoot &&
      !isPointerSkipTag &&
      cs.cursor === 'pointer' &&
      !hasInteractiveAncestor &&
      el.childElementCount >= 1
    ) {
      const otherControls = el.querySelectorAll(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable="true"], [contenteditable="plaintext-only"], a[href], button, [role="button"], [role="link"]'
      );
      const toggleInputs = el.querySelectorAll('input[type="checkbox"], input[type="radio"]');
      if (otherControls.length === 0 && toggleInputs.length === 1) {
        const tog = toggleInputs[0] as HTMLInputElement;
        const tr = tog.getBoundingClientRect();
        const tcs = window.getComputedStyle(tog);
        const rrTogCard = rectCache || (rectCache = el.getBoundingClientRect());
        if (
          rrTogCard.height >= 24 &&
          rrTogCard.height <= 120 &&
          rrTogCard.width <= 540 &&
          (!tcs || Number(tcs.opacity) <= 0.05 || tr.width <= 4 || tr.height <= 4)
        ) {
          hiddenToggleCardInput = tog;
        }
      }
    }

    const hasFormDesc =
      !isInputTag &&
      tag !== 'TEXTAREA' &&
      tag !== 'SELECT' &&
      !isContentEditable &&
      !hiddenToggleCardInput &&
      !hiddenSelectLabelControl &&
      el.childElementCount > 0 &&
      Boolean(
        el.querySelector(
          'input:not([type="hidden"]), textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable="true"], [contenteditable="plaintext-only"]'
        )
      );
    const isCompositeControlHost =
      !isInputTag &&
      tag !== 'TEXTAREA' &&
      tag !== 'SELECT' &&
      !isContentEditable &&
      ((isOverlayContainerRoot && (el.childElementCount > 0 || tag === 'DIALOG' || roleAttr === 'dialog' || roleAttr === 'alertdialog')) ||
        (!isNativeControl && hasFormDesc));

    let isPointerMultiItemContainer = false;
    if (
      (cs.cursor === 'pointer' || hasAriaTrigger || hasBtnClass || hasPositiveOrZeroTab || roleAttr === 'button') &&
      !isPointerSkipTag &&
      !isNativeControl &&
      !isSvgRoot &&
      !isCompositeControlHost &&
      el.childElementCount >= 2
    ) {
      const explicitDescCount = el.querySelectorAll ? el.querySelectorAll(INTERACTIVE_DESC_SEL).length : 0;
      if (explicitDescCount >= 2) {
        isPointerMultiItemContainer = true;
      } else if (
        tag === 'DIV' ||
        tag === 'SECTION' ||
        tag === 'ARTICLE' ||
        tag === 'ASIDE' ||
        tag === 'NAV' ||
        tag === 'HEADER' ||
        tag === 'FOOTER'
      ) {
        const oySelf = (cs.overflowY || '').toLowerCase();
        if ((oySelf === 'auto' || oySelf === 'scroll' || oySelf === 'overlay') && el.scrollHeight > el.clientHeight + 8) {
          isPointerMultiItemContainer = true;
        } else {
          const rrCheck = rectCache || (rectCache = el.getBoundingClientRect());
          const rawContainerTextLen = (el.textContent || '').trim().length;
          if (rrCheck.height >= 85 && rawContainerTextLen > 90) {
            let pointerItemCount = 0;
            let nestedBlockChildren = 0;
            const kidsCheck = el.children;
            const maxKidsCheck = Math.min(kidsCheck.length, 12);
            for (let kc = 0; kc < maxKidsCheck; kc++) {
              const kEl = kidsCheck[kc] as HTMLElement;
              const kTag = kEl.tagName;
              if (!kTag || kTag === 'SVG' || kTag === 'IMG' || kTag === 'PICTURE' || kTag === 'HR' || kTag === 'BR') continue;
              const kTxt = (kEl.textContent || '').trim();
              if (!kTxt) continue;
              const kr = kEl.getBoundingClientRect();
              if (kr.width < 20 || kr.height < 16) continue;
              const kCs = window.getComputedStyle(kEl);
              if (!kCs || kCs.display === 'none' || kCs.visibility === 'hidden') continue;
              if (kTag === 'LI' || kTag === 'A' || kTag === 'BUTTON' || kCs.cursor === 'pointer') {
                pointerItemCount++;
                if (kEl.childElementCount > 0) nestedBlockChildren++;
              }
            }
            if (pointerItemCount >= 3 || (pointerItemCount >= 2 && nestedBlockChildren >= 1)) {
              isPointerMultiItemContainer = true;
            }
          }
          if (!isPointerMultiItemContainer && el.childElementCount >= 2) {
            const kidsOpt = el.children;
            const maxKidsOpt = Math.min(kidsOpt.length, 20);
            let optCount = 0;
            let firstTag = '';
            let firstFontSize = NaN;
            let firstFontWeight = '';
            let minH = Infinity;
            let maxH = -Infinity;
            let prevBottom = -Infinity;
            let uniformOk = true;
            const wrapperHasPointer = cs.cursor === 'pointer';

            for (let ko = 0; ko < maxKidsOpt; ko++) {
              const kEl = kidsOpt[ko] as HTMLElement;
              const kTag = kEl.tagName;
              if (!kTag || kTag === 'SCRIPT' || kTag === 'STYLE' || kTag === 'NOSCRIPT' || kTag === 'HR' || kTag === 'BR') continue;
              const kCs = window.getComputedStyle(kEl);
              if (!kCs || kCs.display === 'none' || kCs.visibility === 'hidden' || Number(kCs.opacity) <= 0.05) continue;
              const kr = kEl.getBoundingClientRect();
              if (kr.width < 24 || kr.height < 16) continue;
              const kTxt = (kEl.textContent || '').replace(/\s+/g, ' ').trim();
              if (!kTxt || kTxt.length > 64) {
                uniformOk = false;
                break;
              }
              if (kTag === 'IMG' || kTag === 'PICTURE' || kTag === 'SVG' || /^H[1-6]$/.test(kTag)) {
                uniformOk = false;
                break;
              }
              if (kEl.querySelector && kEl.querySelector('h1, h2, h3, h4, h5, h6, img, picture')) {
                uniformOk = false;
                break;
              }
              if (kr.height > 68) {
                uniformOk = false;
                break;
              }
              if (kCs.cursor !== 'pointer' && kTag !== 'LI' && kTag !== 'A' && kTag !== 'BUTTON') {
                uniformOk = false;
                break;
              }
              if (optCount > 0 && kr.top < prevBottom - 4) {
                uniformOk = false;
                break;
              }
              const kFs = parseFloat(kCs.fontSize || '14');
              const kFw = String(kCs.fontWeight || '400');
              if (optCount === 0) {
                firstTag = kTag;
                firstFontSize = kFs;
                firstFontWeight = kFw;
              } else if (
                kTag !== firstTag ||
                Math.abs(kFs - firstFontSize) > 1 ||
                kFw !== firstFontWeight
              ) {
                uniformOk = false;
                break;
              }
              minH = Math.min(minH, kr.height);
              maxH = Math.max(maxH, kr.height);
              prevBottom = Math.max(prevBottom, kr.bottom);
              optCount++;
            }
            const minRequired = !wrapperHasPointer ? 2 : 3;
            if (uniformOk && optCount >= minRequired && maxH - minH <= 8) {
              isPointerMultiItemContainer = true;
            }
          }
        }
      }
    }

    const allowModalPointerChild =
      inModal &&
      !isPointerMultiItemContainer &&
      cs.display !== 'inline' &&
      tag !== 'SPAN';
    let isLabelWrapperEl = false;
    if (
      !isNativeControl &&
      !hasAriaRole &&
      !hasClickAttr &&
      !hasAriaTrigger &&
      !hasPositiveOrZeroTab &&
      !isCustomBtnTag &&
      !hasBtnClass &&
      !hiddenToggleCardInput &&
      !el.getAttribute('aria-label') &&
      (tag === 'DIV' || tag === 'SPAN' || tag === 'P') &&
      el.childElementCount === 1
    ) {
      let singleChild: Element | null = el.firstElementChild;
      let unwrapDepth = 0;
      while (singleChild && unwrapDepth < 3) {
        const scTag = singleChild.tagName;
        const isTriggerLabel =
          scTag === 'LABEL' &&
          Boolean(
            (singleChild as HTMLLabelElement).control ||
              singleChild.hasAttribute('aria-haspopup') ||
              singleChild.hasAttribute('aria-expanded') ||
              singleChild.hasAttribute('aria-controls') ||
              singleChild.getAttribute('aria-label')
          );
        const isAriaTriggerChild =
          singleChild.hasAttribute('aria-haspopup') ||
          singleChild.hasAttribute('aria-expanded') ||
          singleChild.hasAttribute('aria-controls');
        if (isTriggerLabel || isAriaTriggerChild) {
          const scCs = window.getComputedStyle(singleChild);
          if (scCs && scCs.display !== 'none' && scCs.visibility !== 'hidden' && scCs.pointerEvents !== 'none') {
            isLabelWrapperEl = true;
          }
          break;
        }
        if ((scTag === 'DIV' || scTag === 'SPAN' || scTag === 'P') && singleChild.childElementCount === 1) {
          singleChild = singleChild.firstElementChild;
          unwrapDepth++;
        } else {
          break;
        }
      }
    }
    const hasPointer =
      cs.cursor === 'pointer' &&
      (!hasInteractiveAncestor || allowModalPointerChild) &&
      !isPointerSkipTag &&
      !isLabelWrapperEl &&
      !isPointerMultiItemContainer &&
      !(inAriaHiddenStepper && !isNativeControl && !hasAriaRole && !hasClickAttr && !hasAriaTrigger && !hasPositiveOrZeroTab);

    const isLabelEl =
      tag === 'LABEL' &&
      Boolean((el as HTMLLabelElement).control) &&
      !hiddenToggleCardInput &&
      !hiddenSelectLabelControl;

    let effectiveRole = '';
    let priority = 1;

    const allowInteractiveNode = isHoverHiddenNode ? !isLabelEl : !selfVisHidden && !isLabelEl && cs.pointerEvents !== 'none';
    if (isCompositeControlHost || isPointerMultiItemContainer) {
      // Keep overlay/form/multi-item wrappers structural so nested inputs and pointer options are extracted cleanly
    } else if (allowInteractiveNode && isHoverHiddenNode) {
      if (
        roleAttr === 'button' ||
        roleAttr === 'menuitem' ||
        roleAttr === 'menuitemcheckbox' ||
        roleAttr === 'menuitemradio' ||
        roleAttr === 'switch' ||
        roleAttr === 'tab' ||
        tag === 'BUTTON' ||
        isSubmitBtn ||
        isCustomBtnTag ||
        hasClickAttr ||
        hasAriaTrigger
      ) {
        effectiveRole =
          roleAttr === 'menuitem' || roleAttr === 'menuitemcheckbox' || roleAttr === 'menuitemradio' || roleAttr === 'switch' || roleAttr === 'tab'
            ? roleAttr
            : 'button';
        priority = 2;
      } else if (isNativeLink) {
        effectiveRole = 'link';
        priority = 2;
      } else if (isInputTag && (inputType === 'checkbox' || inputType === 'radio')) {
        effectiveRole = inputType === 'radio' ? 'radio' : 'checkbox';
        priority = 2;
      }
    } else if (allowInteractiveNode) {
      if (isCanvas) {
        const cr = rectCache || (rectCache = el.getBoundingClientRect());
        if (cr.width >= 40 && cr.height >= 40) {
          effectiveRole = 'canvas';
          priority = 0;
        }
      } else if (
        NATIVE_INTERACTIVE_ROLES[roleAttr] &&
        !(roleAttr === 'listbox' && el.childElementCount > 0)
      ) {
        effectiveRole = NATIVE_INTERACTIVE_ROLES[roleAttr];
        if (isInputTag && !isSubmitBtn && (effectiveRole === 'combobox' || effectiveRole === 'searchbox')) {
          const roleHint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase();
          const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(roleHint);
          const isGeneralSearch =
            effectiveRole === 'searchbox' ||
            inputType === 'search' ||
            /\b(?:search|query|keyword|find|lookup|q)\b/i.test(roleHint) ||
            /twotabsearch|searchbox/i.test(roleHint);
          if (isGeneralSearch && !isStructuredPicker && !(el as HTMLInputElement).readOnly) {
            effectiveRole = 'searchbox';
          }
        }
        priority = effectiveRole === 'link' ? 2 : 3;
      } else if (isInputTag) {
        if (isSubmitBtn) effectiveRole = 'button';
        else if (inputType === 'checkbox') effectiveRole = 'checkbox';
        else if (inputType === 'radio') effectiveRole = 'radio';
        else if (inputType === 'range') effectiveRole = 'slider';
        else if (inputType === 'number') effectiveRole = 'spinbutton';
        else {
          const inpHint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase();
          const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(inpHint);
          const isGeneralSearch =
            inputType === 'search' ||
            /\b(?:search|query|keyword|find|lookup|q)\b/i.test(inpHint) ||
            /twotabsearch|searchbox/i.test(inpHint);
          if (isGeneralSearch && !isStructuredPicker) {
            effectiveRole = 'searchbox';
          } else if (el.getAttribute('list') || el.getAttribute('aria-autocomplete') || el.getAttribute('aria-haspopup') === 'listbox') {
            effectiveRole = 'combobox';
          } else {
            effectiveRole = 'textbox';
          }
        }
        priority = 3;
      } else if (tag === 'SELECT') {
        effectiveRole = 'combobox';
        priority = 3;
      } else if (tag === 'TEXTAREA') {
        effectiveRole = 'textbox';
        priority = 3;
      } else if (tag === 'BUTTON' || tag === 'SUMMARY') {
        effectiveRole = 'button';
        priority = 3;
      } else if (isNativeLink) {
        effectiveRole = 'link';
        priority = 2;
      } else if (isContentEditable) {
        effectiveRole = 'textbox';
        priority = 3;
      } else if (isGridCellControl) {
        effectiveRole = roleAttr === 'cell' ? 'gridcell' : roleAttr;
        priority = 2;
      } else if (isInteractiveRowRole) {
        effectiveRole = 'button';
        priority = 2;
      } else if (hasAriaTrigger) {
        effectiveRole = el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('aria-autocomplete') ? 'combobox' : 'button';
        priority = 2;
      } else if (hiddenSelectLabelControl) {
        effectiveRole = 'combobox';
        priority = 3;
      } else if (hiddenToggleCardInput) {
        effectiveRole = hiddenToggleCardInput.type === 'radio' ? 'radio' : 'checkbox';
        priority = 2;
      } else if (hasClickAttr || isCustomBtnTag || hasBtnClass) {
        effectiveRole = 'button';
        priority = 2;
      } else if ((hasPointer || hasPositiveOrZeroTab) && !isSvgRoot) {
        const rr = rectCache || (rectCache = el.getBoundingClientRect());
        const isHugeWrapper = rr.width > docVw * 0.85 && rr.height > docVh * 0.7;
        if (!isHugeWrapper) {
          effectiveRole = popupListRole === 'listbox' ? 'option' : popupListRole === 'menu' ? 'menuitem' : 'button';
          priority = popupListRole || hasPositiveOrZeroTab ? 2 : 1;
        }
      } else if (isSvgRoot && (hasClickAttr || hasAriaRole || cs.cursor === 'pointer')) {
        effectiveRole = hasAriaRole ? NATIVE_INTERACTIVE_ROLES[roleAttr] : 'button';
        priority = 1;
      } else if (
        (popupListRole === 'listbox' || popupListRole === 'menu') &&
        !hasInteractiveAncestor &&
        !isPointerSkipTag &&
        tag !== 'MENU' &&
        tag !== 'HEADER' &&
        tag !== 'FOOTER' &&
        tag !== 'NAV' &&
        tag !== 'ASIDE' &&
        tag !== 'SECTION' &&
        tag !== 'MAIN' &&
        !/^H[1-6]$/.test(tag) &&
        roleAttr !== 'group' &&
        roleAttr !== 'presentation' &&
        roleAttr !== 'none' &&
        roleAttr !== 'separator'
      ) {
        const isRowCandidateTag = tag === 'LI' || tag === 'DIV' || tag === 'P' || tag === 'SPAN';
        if (
          isRowCandidateTag &&
          !el.querySelector(`${INTERACTIVE_DESC_SEL}, ul, ol, [role="listbox"], [role="menu"], [role="option"], [role="menuitem"], [role="group"]`)
        ) {
          const rr = rectCache || (rectCache = el.getBoundingClientRect());
          const rawOptTxt = (el.textContent || '').trim();
          if (rawOptTxt.length >= 1 && rawOptTxt.length <= 200 && rr.width >= 24 && rr.height >= 16 && rr.height <= 140) {
            let isMultiRowContainer = false;
            if (tag !== 'LI' && el.childElementCount >= 2) {
              const oySelf = (cs.overflowY || '').toLowerCase();
              if ((oySelf === 'auto' || oySelf === 'scroll' || oySelf === 'overlay') && el.scrollHeight > el.clientHeight + 8) {
                isMultiRowContainer = true;
              } else {
                let nestedRowKids = 0;
                let verticalFlatKids = 0;
                let prevBottom = -Infinity;
                const kids = el.children;
                for (let kc = 0; kc < kids.length && kc < 12; kc++) {
                  const kEl = kids[kc] as HTMLElement;
                  if (!(kEl.textContent || '').trim()) continue;
                  const kr = kEl.getBoundingClientRect();
                  if (kr.height >= 18 && kr.width >= 24) {
                    if (kEl.childElementCount >= 1) nestedRowKids++;
                    if (kr.top >= prevBottom - 2) verticalFlatKids++;
                    prevBottom = Math.max(prevBottom, kr.bottom);
                  }
                }
                if (nestedRowKids >= 2 || (verticalFlatKids >= 2 && rr.height > 76)) {
                  isMultiRowContainer = true;
                }
              }
            }
            if (!isMultiRowContainer) {
              effectiveRole = popupListRole === 'listbox' ? 'option' : 'menuitem';
              priority = 2;
            }
          }
        }
      }
    }

    return {
      effectiveRole,
      priority,
      isContentEditable,
      isGridCellControl,
      hasAriaTrigger,
      isCustomBtnTag,
      hiddenToggleCardInput,
      hiddenSelectLabelControl,
      hasFormDesc,
      isOverlayContainerRoot,
      isPointerMultiItemContainer,
      rectCache,
    };
  };
}
