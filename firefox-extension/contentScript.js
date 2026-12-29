/**
 * AI Agent Firefox Content Script
 * Extracts interactive DOM nodes, builds the accessibility tree, and handles synthetic interaction events.
 */
(() => {
  // Prevent duplicate listener registration
  if (window.__aiAgentContentScriptLoaded) return;
  window.__aiAgentContentScriptLoaded = true;

  // Global map for quick element lookup
  const elementMap = new Map();
  const linkMap = new Map();
  const linkElementMap = new Map();

  function isTextLikeElement(el) {
    return (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      (el instanceof HTMLElement && el.isContentEditable)
    );
  }

  function getElementLabelText(el) {
    if (!el) return '';
    return String(
      (typeof el.innerText === 'string' && el.innerText) ||
        el.getAttribute?.('aria-label') ||
        el.getAttribute?.('title') ||
        el.getAttribute?.('placeholder') ||
        ('value' in el && el.tagName?.toLowerCase() !== 'select' ? el.value : '') ||
        el.textContent ||
        ''
    )
      .trim()
      .replace(/\s+/g, ' ');
  }

  function resolveClickableNode(el) {
    if (!el || !(el instanceof Element)) return el;
    if (typeof el.click === 'function') return el;
    const interactiveAncestor = el.closest(
      'button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], summary, [tabindex], [onclick]'
    );
    return interactiveAncestor || el;
  }

  function dispatchPointerAndMouseClick(rawEl, clientX, clientY, detail = 1) {
    const el = resolveClickableNode(rawEl);
    if (!el) return;
    if (typeof el.focus === 'function') {
      try {
        el.focus({ preventScroll: true });
      } catch (_) {
        try {
          el.focus();
        } catch (_) {}
      }
    }

    const pointerOpts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: 1,
    };
    const mouseOpts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      detail,
      button: 0,
      buttons: 1,
    };

    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerover', { ...pointerOpts, buttons: 0 }));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...pointerOpts, bubbles: false, buttons: 0 }));
      el.dispatchEvent(new PointerEvent('pointerdown', pointerOpts));
    }
    el.dispatchEvent(new MouseEvent('mouseover', { ...mouseOpts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...mouseOpts, bubbles: false, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mousedown', mouseOpts));

    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerup', { ...pointerOpts, buttons: 0 }));
    }
    el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, buttons: 0 }));

    if (typeof el.click === 'function') {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent('click', { ...mouseOpts, buttons: 0 }));
    }
  }

  function selectOptionOnElement(selectEl, desired) {
    if (!(selectEl instanceof HTMLSelectElement)) {
      return { success: false, message: 'Target is not a <select> element.' };
    }
    const want = String(desired ?? '').trim();
    const wantLower = want.toLowerCase();
    const options = Array.from(selectEl.options || []);
    let matched =
      options.find((opt) => opt.value === want || opt.text.trim() === want) ||
      options.find((opt) => opt.value.toLowerCase() === wantLower || opt.text.trim().toLowerCase() === wantLower) ||
      options.find((opt) => opt.value.toLowerCase().includes(wantLower) || opt.text.trim().toLowerCase().includes(wantLower));

    if (!matched) {
      return {
        success: false,
        message: `Option "${want}" not found in <select> (available: ${options
          .slice(0, 8)
          .map((o) => o.text.trim() || o.value)
          .join(', ')})`,
      };
    }

    const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(selectEl, matched.value);
    } else {
      selectEl.value = matched.value;
    }
    selectEl.dispatchEvent(new Event('input', { bubbles: true }));
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    return { success: true, message: `Selected option "${matched.text.trim() || matched.value}"` };
  }

  function scanInteractiveElements() {
    elementMap.clear();
    linkMap.clear();
    linkElementMap.clear();

    const selector = [
      'a[href]',
      'button',
      'input',
      'textarea',
      'select',
      '[role="button"]',
      '[role="link"]',
      '[role="combobox"]',
      '[role="searchbox"]',
      '[role="textbox"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="option"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[contenteditable="true"]',
      '[tabindex="0"]',
      '[onclick]',
      'summary',
    ].join(', ');

    const allCandidates = Array.from(document.querySelectorAll(selector));
    const treeLines = [];
    let elCounter = 1;
    let linkCounter = 1;

    for (const el of allCandidates) {
      if (!(el instanceof Element)) continue;
      // Skip decorative inner SVG primitives unless explicitly marked with a role
      if (!(el instanceof HTMLElement) && !el.getAttribute('role')) continue;

      // Check visibility
      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0' ||
        el.getAttribute('aria-hidden') === 'true'
      ) {
        continue;
      }

      const rect = el.getBoundingClientRect();
      if (rect.width <= 2 || rect.height <= 2) continue;

      // Don't include elements way off-screen
      if (rect.bottom < -100 || rect.top > window.innerHeight + 1200) continue;

      const agentId = `el-${elCounter++}`;
      el.setAttribute('data-agent-id', agentId);
      elementMap.set(agentId, el);

      const tagName = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || tagName;
      let text = getElementLabelText(el);
      if (text.length > 80) text = text.substring(0, 77) + '...';

      let details = '';

      if (tagName === 'a' && el.hasAttribute('href')) {
        const href = el.href;
        const refId = `#L${linkCounter++}`;
        linkMap.set(refId, href);
        linkMap.set(refId.toLowerCase(), href);
        linkMap.set(agentId, href);
        linkElementMap.set(refId.toLowerCase(), el);
        details = ` [ref="${refId}"] [url="${href}"]`;
      } else if (tagName === 'input' || tagName === 'textarea') {
        const type = el.type || 'text';
        const val = el.value ? ` [value="${el.value.substring(0, 30)}"]` : '';
        const placeholder = el.placeholder ? ` [placeholder="${el.placeholder}"]` : '';
        details = ` (type="${type}"${placeholder}${val})`;
      } else if (tagName === 'select') {
        const selectedOpt = el.options[el.selectedIndex]?.text || '';
        details = ` [selected="${selectedOpt}"]`;
      }

      const isFocused = document.activeElement === el ? ' [FOCUSED]' : '';
      const pos = `at (${Math.round(rect.left + rect.width / 2)}, ${Math.round(rect.top + rect.height / 2)})`;

      treeLines.push(`[${agentId}] ${role.toUpperCase()}: "${text}"${details}${isFocused} ${pos}`);
    }

    const active = document.activeElement;
    const focusedEl = active instanceof Element ? {
      tagName: active.tagName.toLowerCase(),
      type: active.type,
      placeholder: active.placeholder,
      name: active.name,
      value: active.value,
      isInput: ['input', 'textarea', 'select'].includes(active.tagName.toLowerCase()) || (active instanceof HTMLElement && active.isContentEditable),
    } : null;

    return {
      elementCount: elementMap.size,
      accessibilityTree: treeLines.join('\n'),
      focusedElement: focusedEl,
      rawHtmlLength: document.documentElement.outerHTML.length,
    };
  }

  function resolveLinkRef(target) {
    const clean = String(target || '').trim().replace(/^\[+|\]+$/g, '').trim();
    const match = clean.match(/^#?L(\d+)$/i);
    if (!match) return null;
    const refKey = `#l${match[1]}`;
    const el = linkElementMap.get(refKey);
    const href = linkMap.get(refKey) || linkMap.get(`#L${match[1]}`);
    if (!el && !href) return null;
    return { refId: `#L${match[1]}`, el: el && el.isConnected ? el : null, href: href || '' };
  }

  function findElement(target) {
    if (!target) return null;
    const clean = String(target).trim();
    const unbracketed = clean.replace(/^\[+|\]+$/g, '').trim();

    // Check data-agent-id (including bracketed [el-5] and case variations)
    if (elementMap.has(clean)) return elementMap.get(clean);
    if (elementMap.has(unbracketed)) return elementMap.get(unbracketed);
    if (elementMap.has(unbracketed.toLowerCase())) return elementMap.get(unbracketed.toLowerCase());

    if (clean.startsWith('[data-agent-id=')) {
      const match = clean.match(/data-agent-id=['"]([^'"]+)['"]/);
      if (match && elementMap.has(match[1])) return elementMap.get(match[1]);
    }

    const byAttr =
      document.querySelector(`[data-agent-id="${unbracketed}"]`) ||
      (unbracketed !== clean ? document.querySelector(`[data-agent-id="${clean}"]`) : null);
    if (byAttr instanceof Element) return byAttr;

    // Check link reference (#L1 / [#L1])
    const linkRef = resolveLinkRef(clean);
    if (linkRef?.el) return linkRef.el;

    // Check CSS selector
    try {
      const byQuery = document.querySelector(clean);
      if (byQuery instanceof Element) return byQuery;
    } catch (_) {}

    // Check text / attribute fallback (exact match first, then substring)
    const lowerTarget = unbracketed.toLowerCase();
    for (const [, el] of elementMap.entries()) {
      const label = getElementLabelText(el).toLowerCase();
      if (label && label === lowerTarget) {
        return el;
      }
    }
    for (const [, el] of elementMap.entries()) {
      const label = getElementLabelText(el).toLowerCase();
      if (label && label.includes(lowerTarget)) {
        return el;
      }
    }

    return null;
  }

  function resolveTargetOrCoords(params) {
    const rawTarget = String(params?.target || '').trim();
    if (rawTarget) {
      const el = findElement(rawTarget);
      if (el) return { el, clientX: null, clientY: null };
    }
    if (typeof params?.x === 'number' && Number.isFinite(params.x) && typeof params?.y === 'number' && Number.isFinite(params.y)) {
      const el = document.elementFromPoint(params.x, params.y) || document.body || document.documentElement;
      return { el, clientX: params.x, clientY: params.y };
    }
    return { el: null, clientX: null, clientY: null };
  }

  // Listen for actions dispatched from extension background.js
  browser.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    const { action, params = {} } = request;

    if (action === 'getPageData') {
      const data = scanInteractiveElements();
      sendResponse({ success: true, ...data });
      return true;
    }

    if (action === 'click') {
      const linkRef = resolveLinkRef(params.target);
      if (linkRef && !linkRef.el && linkRef.href) {
        const lowerHref = linkRef.href.toLowerCase();
        if (lowerHref.startsWith('http://') || lowerHref.startsWith('https://') || lowerHref.startsWith('/')) {
          sendResponse({ success: true, message: `Navigating to link ${linkRef.refId}` });
          window.location.assign(linkRef.href);
          return true;
        }
      }

      const { el, clientX: optX, clientY: optY } = resolveTargetOrCoords(params);
      if (!el) {
        sendResponse({ success: false, message: `Element not found: ${params.target || '(no target)'}` });
        return true;
      }

      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      }
      const rect = el.getBoundingClientRect();
      const clientX = optX !== null ? optX : rect.left + rect.width / 2;
      const clientY = optY !== null ? optY : rect.top + rect.height / 2;

      dispatchPointerAndMouseClick(el, clientX, clientY, 1);

      setTimeout(() => {
        sendResponse({ success: true, message: `Clicked ${params.target || `(${clientX}, ${clientY})`}` });
      }, 250);
      return true;
    }

    if (action === 'double_click') {
      const { el, clientX: optX, clientY: optY } = resolveTargetOrCoords(params);
      if (!el) {
        sendResponse({ success: false, message: `Element not found for double_click: ${params.target || '(no target)'}` });
        return true;
      }
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      }
      const rect = el.getBoundingClientRect();
      const clientX = optX !== null ? optX : rect.left + rect.width / 2;
      const clientY = optY !== null ? optY : rect.top + rect.height / 2;

      dispatchPointerAndMouseClick(el, clientX, clientY, 1);
      dispatchPointerAndMouseClick(el, clientX, clientY, 2);
      const clickTarget = resolveClickableNode(el);
      clickTarget.dispatchEvent(
        new MouseEvent('dblclick', {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX,
          clientY,
          detail: 2,
          button: 0,
        })
      );

      setTimeout(() => {
        sendResponse({ success: true, message: `Double-clicked ${params.target || `(${clientX}, ${clientY})`}` });
      }, 250);
      return true;
    }

    if (action === 'right_click') {
      const { el, clientX: optX, clientY: optY } = resolveTargetOrCoords(params);
      if (!el) {
        sendResponse({ success: false, message: `Element not found for right_click: ${params.target || '(no target)'}` });
        return true;
      }
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      }
      const rect = el.getBoundingClientRect();
      const clientX = optX !== null ? optX : rect.left + rect.width / 2;
      const clientY = optY !== null ? optY : rect.top + rect.height / 2;
      const opts = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 2, buttons: 2 };
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('contextmenu', { ...opts, buttons: 0 }));

      setTimeout(() => {
        sendResponse({ success: true, message: `Right-clicked ${params.target || `(${clientX}, ${clientY})`}` });
      }, 250);
      return true;
    }

    if (action === 'type') {
      const hasTarget = String(params.target || '').trim().length > 0;
      let el = hasTarget ? findElement(params.target) : document.activeElement;
      if (!hasTarget && (!el || el === document.body || el === document.documentElement)) {
        el = null;
      }
      if (!el) {
        sendResponse({
          success: false,
          message: hasTarget ? `Input element not found: ${params.target}` : 'No target specified and no editable element is currently focused.',
        });
        return true;
      }

      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
      }
      if (typeof el.focus === 'function') el.focus();

      const nextVal = String(params.value ?? '');
      if (el instanceof HTMLSelectElement) {
        const selRes = selectOptionOnElement(el, nextVal);
        setTimeout(() => {
          sendResponse(selRes);
        }, 200);
        return true;
      }

      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const proto = el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor && typeof descriptor.set === 'function') {
          descriptor.set.call(el, nextVal);
        } else {
          el.value = nextVal;
        }
      } else if ('value' in el) {
        el.value = nextVal;
      } else if (el instanceof HTMLElement && el.isContentEditable) {
        el.textContent = nextVal;
      } else if (isTextLikeElement(el)) {
        el.textContent = nextVal;
      } else {
        el.textContent = nextVal;
      }

      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));

      if (params.submit) {
        const form = el.form || el.closest?.('form');
        if (form) {
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
          } else {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            if (typeof form.submit === 'function') form.submit();
          }
        } else {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        }
      }

      setTimeout(() => {
        sendResponse({ success: true, message: `Typed into ${params.target || 'active element'}` });
      }, 250);
      return true;
    }

    if (action === 'select_option') {
      let el = findElement(params.target);
      if (el && !(el instanceof HTMLSelectElement)) {
        el = el.closest?.('select') || el.querySelector?.('select') || el;
      }
      if (!el) {
        sendResponse({ success: false, message: `Select element not found: ${params.target}` });
        return true;
      }
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
      }
      const res = selectOptionOnElement(el, params.value);
      setTimeout(() => {
        sendResponse(res);
      }, 200);
      return true;
    }

    if (action === 'drag_and_drop') {
      const srcEl = findElement(params.source) ||
        (typeof params.from_x === 'number' && typeof params.from_y === 'number'
          ? document.elementFromPoint(params.from_x, params.from_y)
          : null);
      const dstEl = findElement(params.target) ||
        (typeof params.x === 'number' && typeof params.y === 'number'
          ? document.elementFromPoint(params.x, params.y)
          : null);
      if (!srcEl || !dstEl) {
        sendResponse({
          success: false,
          message: `drag_and_drop could not resolve ${!srcEl ? `source (${params.source})` : `target (${params.target})`}`,
        });
        return true;
      }
      if (typeof srcEl.scrollIntoView === 'function') srcEl.scrollIntoView({ behavior: 'instant', block: 'center' });
      if (typeof dstEl.scrollIntoView === 'function') dstEl.scrollIntoView({ behavior: 'instant', block: 'center' });
      const sRect = srcEl.getBoundingClientRect();
      const dRect = dstEl.getBoundingClientRect();
      const sx = typeof params.from_x === 'number' ? params.from_x : sRect.left + sRect.width / 2;
      const sy = typeof params.from_y === 'number' ? params.from_y : sRect.top + sRect.height / 2;
      const dx = typeof params.x === 'number' ? params.x : dRect.left + dRect.width / 2;
      const dy = typeof params.y === 'number' ? params.y : dRect.top + dRect.height / 2;

      let dataTransfer = null;
      try {
        if (typeof DataTransfer === 'function') dataTransfer = new DataTransfer();
      } catch (_) {}

      const startOpts = { bubbles: true, cancelable: true, view: window, clientX: sx, clientY: sy, button: 0, buttons: 1 };
      const dropOpts = { bubbles: true, cancelable: true, view: window, clientX: dx, clientY: dy, button: 0, buttons: 0 };

      if (typeof PointerEvent === 'function') {
        srcEl.dispatchEvent(new PointerEvent('pointerdown', { ...startOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      srcEl.dispatchEvent(new MouseEvent('mousedown', startOpts));

      try {
        if (typeof DragEvent === 'function') {
          srcEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, dataTransfer }));
          dstEl.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
          dstEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
          dstEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
          srcEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
        }
      } catch (_) {}

      dstEl.dispatchEvent(new MouseEvent('mousemove', { ...dropOpts, buttons: 1 }));
      if (typeof PointerEvent === 'function') {
        dstEl.dispatchEvent(new PointerEvent('pointerup', { ...dropOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      dstEl.dispatchEvent(new MouseEvent('mouseup', dropOpts));

      setTimeout(() => {
        sendResponse({ success: true, message: `Dragged ${params.source} to ${params.target}` });
      }, 250);
      return true;
    }

    if (action === 'scroll') {
      const normalizedDir = String(params.direction || 'down').trim().toLowerCase() === 'up' ? 'up' : 'down';
      const dir = normalizedDir === 'up' ? -1 : 1;
      const requestedAmount = (Number(params.amount) || 400) * dir;
      let moved = false;
      let actualDelta = 0;

      // Try inner scrollable container at (x, y) if provided
      if (typeof params.x === 'number' && Number.isFinite(params.x) && typeof params.y === 'number' && Number.isFinite(params.y)) {
        let node = document.elementFromPoint(params.x, params.y);
        while (node && node !== document.body && node !== document.documentElement) {
          const style = window.getComputedStyle(node);
          const scrollable =
            node.scrollHeight > node.clientHeight + 2 &&
            /(auto|scroll|overlay)/.test(style.overflowY || style.overflow || '');
          if (scrollable) {
            const beforeTop = node.scrollTop;
            node.scrollTop += requestedAmount;
            actualDelta = node.scrollTop - beforeTop;
            moved = Math.abs(actualDelta) >= 1;
            break;
          }
          node = node.parentElement;
        }
      }

      if (!moved) {
        const beforeY = window.scrollY;
        window.scrollBy({ top: requestedAmount, behavior: 'instant' });
        actualDelta = window.scrollY - beforeY;
        moved = Math.abs(actualDelta) >= 1;
      }

      setTimeout(() => {
        sendResponse({
          success: true,
          message: moved ? `Scrolled ${normalizedDir}` : `scroll(${normalizedDir}) reached scroll limit (moved 0px).`,
          lastScrollResult: {
            moved,
            deltaY: actualDelta,
            ...(moved ? {} : { error: `scroll(${normalizedDir}) moved 0px.` }),
          },
        });
      }, 200);
      return true;
    }

    if (action === 'read_page') {
      const requestedPart = Math.max(1, Math.round(Number(params.part) || 1));
      const maxChunkChars = 5500;
      const lines = [];
      const seen = new Set();
      let lastNorm = '';
      const blocks = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,tr,dt,dd,blockquote,pre'));
      const docH = Math.max(document.documentElement.scrollHeight || 0, document.body.scrollHeight || 0, window.innerHeight || 800, 1);
      for (const el of blocks) {
        if (!(el instanceof Element)) continue;
        if (el.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], [aria-hidden="true"], [hidden]')) continue;
        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue;
        const tag = el.tagName.toUpperCase();
        if (tag !== 'TR' && el.querySelector('h1,h2,h3,h4,h5,h6,p,li,tr,table,ul,ol')) continue;
        const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length < 2 || !/[a-z0-9]/i.test(txt)) continue;
        const norm = txt.toLowerCase();
        if (norm === lastNorm || (norm.length > 24 && seen.has(norm))) continue;
        lastNorm = norm;
        if (norm.length > 24) seen.add(norm);
        const pct = Math.max(0, Math.min(100, Math.round(((el.getBoundingClientRect().top + (window.scrollY || 0)) / docH) * 100)));
        const prefix = /^H[1-6]$/.test(tag) ? '## ' : tag === 'LI' ? '- ' : '';
        lines.push({ text: `${prefix}${txt.slice(0, 600)}`, pct });
      }
      const totalChars = lines.reduce((a, b) => a + b.text.length + 1, 0);
      const chunks = [];
      if (lines.length === 0) {
        chunks.push({ text: '(No readable main content found on this page.)', startPct: 0, endPct: 100 });
      } else {
        const target = totalChars <= maxChunkChars ? totalChars : totalChars <= maxChunkChars * 3 ? Math.ceil(totalChars / Math.ceil(totalChars / maxChunkChars)) : maxChunkChars;
        let cur = [];
        let curLen = 0;
        let startPct = lines[0].pct;
        let endPct = lines[0].pct;
        for (const item of lines) {
          const addLen = item.text.length + 1;
          if (cur.length > 0 && curLen + addLen > target && chunks.length < 5) {
            chunks.push({ text: cur.join('\n'), startPct, endPct });
            cur = [];
            curLen = 0;
            startPct = item.pct;
          }
          cur.push(item.text);
          curLen += addLen;
          endPct = item.pct;
        }
        if (cur.length > 0) chunks.push({ text: cur.join('\n'), startPct, endPct });
      }
      const totalParts = chunks.length;
      const actualPart = Math.min(requestedPart, totalParts);
      const chosen = chunks[actualPart - 1];
      const percentRange = `${chosen.startPct}%-${Math.max(chosen.startPct, chosen.endPct)}%`;
      const footer = actualPart >= totalParts
        ? `\n\n[END OF PAGE — PART ${actualPart}/${totalParts} COMPLETE (~${percentRange} down). You have now read the full page.]`
        : `\n\n[PART ${actualPart}/${totalParts} COMPLETE (~${percentRange} down). Call read_page({ part: ${actualPart + 1} }) next if needed.]`;
      sendResponse({
        success: true,
        changed: true,
        part: actualPart,
        totalParts,
        percentRange,
        totalChars,
        text: chosen.text,
        message: `read_page(part=${actualPart}/${totalParts}, ~${percentRange} down, ${totalChars} total chars):\n${chosen.text}${footer}`,
      });
      return true;
    }

    if (action === 'go_back') {
      window.history.back();
      setTimeout(() => {
        sendResponse({ success: true, message: 'Navigated back in history' });
      }, 250);
      return true;
    }

    if (action === 'go_forward') {
      window.history.forward();
      setTimeout(() => {
        sendResponse({ success: true, message: 'Navigated forward in history' });
      }, 250);
      return true;
    }

    if (action === 'press_key') {
      const key = params.key || 'Enter';
      const active = document.activeElement || document.body;
      active.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      active.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
      if (key === 'Enter' && active instanceof HTMLElement) {
        const form = ('form' in active && active.form) ? active.form : active.closest('form');
        if (form) {
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
          } else {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          }
        }
      }
      setTimeout(() => {
        sendResponse({ success: true, message: `Pressed key ${key}` });
      }, 200);
      return true;
    }

    if (action === 'hover') {
      const { el, clientX: optX, clientY: optY } = resolveTargetOrCoords(params);
      if (el) {
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        }
        const rect = el.getBoundingClientRect();
        const clientX = optX !== null ? optX : rect.left + rect.width / 2;
        const clientY = optY !== null ? optY : rect.top + rect.height / 2;
        const opts = { bubbles: true, cancelable: true, view: window, clientX, clientY };
        if (typeof PointerEvent === 'function') {
          el.dispatchEvent(new PointerEvent('pointerover', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
          el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        el.dispatchEvent(new MouseEvent('mouseover', opts));
        el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
        el.dispatchEvent(new MouseEvent('mousemove', opts));
        sendResponse({ success: true, message: `Hovered ${params.target || `(${clientX}, ${clientY})`}` });
      } else {
        sendResponse({ success: false, message: `Target not found for hover: ${params.target || '(no coords)'}` });
      }
      return true;
    }

    if (action === 'mouse_click') {
      const clientX = Number(params.x) || 0;
      const clientY = Number(params.y) || 0;
      const el = document.elementFromPoint(clientX, clientY) || document.body;
      if (el) {
        dispatchPointerAndMouseClick(el, clientX, clientY, 1);
      }
      setTimeout(() => {
        sendResponse({ success: true, message: `Clicked at (${clientX}, ${clientY})` });
      }, 200);
      return true;
    }

    if (action === 'keyboard_type') {
      const active = document.activeElement;
      const text = params.text || '';
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        const start = active.selectionStart || active.value.length;
        const end = active.selectionEnd || active.value.length;
        const nextVal = active.value.substring(0, start) + text + active.value.substring(end);
        const proto = active instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor && typeof descriptor.set === 'function') {
          descriptor.set.call(active, nextVal);
        } else {
          active.value = nextVal;
        }
        active.selectionStart = active.selectionEnd = start + text.length;
        active.dispatchEvent(new Event('input', { bubbles: true }));
        active.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (active && active.isContentEditable) {
        document.execCommand('insertText', false, text);
      }
      setTimeout(() => {
        sendResponse({ success: true, message: `Typed "${text}"` });
      }, 200);
      return true;
    }

    if (action === 'keyboard_press') {
      const key = params.key || 'Enter';
      const active = document.activeElement || document.body;
      active.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      active.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
      if (key === 'Enter' && active instanceof HTMLElement) {
        const form = ('form' in active && active.form) ? active.form : active.closest('form');
        if (form) {
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
          } else {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          }
        }
      }
      setTimeout(() => {
        sendResponse({ success: true, message: `Pressed key ${key}` });
      }, 200);
      return true;
    }

    if (action === 'clear_input') {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        const proto = active instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor && typeof descriptor.set === 'function') {
          descriptor.set.call(active, '');
        } else {
          active.value = '';
        }
        active.dispatchEvent(new Event('input', { bubbles: true }));
        active.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (active instanceof HTMLElement && active.isContentEditable) {
        active.textContent = '';
        active.dispatchEvent(new Event('input', { bubbles: true }));
      }
      setTimeout(() => {
        sendResponse({ success: true, message: 'Cleared input' });
      }, 200);
      return true;
    }

    sendResponse({ success: false, message: `Unknown action: ${action}` });
    return true;
  });
})();
