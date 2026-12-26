import type { Page } from 'patchright';
import type { MacroStep } from '../../src/types/browser.ts';
import type { AxTargetEntry, ChromiumRuntime, RealBrowserState } from '../types.ts';
import { isNoisyAdFrameUrl, normalizeKeyboardShortcut, normalizeTargetId } from '../runtimeUtils.ts';
import { captureClipPng, readQuickDomSig, resolveAxEntryBox, waitForDomReady } from '../cdpHelpers.ts';
import { timeExecSettle } from '../execTiming.ts';
import { computePngPixelDiff, renderZoomGridPngDataUrl } from '../../pngPixelTools.ts';

async function focusTargetForClipboard(
  runtime: ChromiumRuntime,
  page: Page,
  target?: string
): Promise<{ ok: boolean; error?: string }> {
  const sel = String(target || '').trim();
  if (!sel) return { ok: true };
  const axId = normalizeTargetId(sel);
  const axEntry = runtime.axTargetMap.get(axId);
  if (/^el-\d+$/i.test(axId) && !axEntry) {
    return { ok: false, error: `Target ${sel} not found in current viewport elements` };
  }
  if (axEntry) {
    const box = await resolveAxEntryBox(runtime, page, axEntry);
    if (box && box.width > 0 && box.height > 0) {
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const tx = Math.max(1, Math.min(vp.width - 2, Math.round(box.x + box.width / 2)));
      const ty = Math.max(1, Math.min(vp.height - 2, Math.round(box.y + box.height / 2)));
      runtime.emitAgentPointer?.({ x: tx, y: ty, action: 'click', ts: Date.now() });
      await page.mouse.click(tx, ty).catch(() => {});
      await timeExecSettle(() => page.waitForTimeout(25).catch(() => {}));
      return { ok: true };
    }
    if (axEntry.fallbackPoint) {
      runtime.emitAgentPointer?.({ x: axEntry.fallbackPoint.x, y: axEntry.fallbackPoint.y, action: 'click', ts: Date.now() });
      await page.mouse.click(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y).catch(() => {});
      await timeExecSettle(() => page.waitForTimeout(25).catch(() => {}));
      return { ok: true };
    }
  }
  const el = await page.$(sel).catch(() => null);
  if (el) {
    await el.click({ timeout: 1500 }).catch(() => {});
    return { ok: true };
  }
  return { ok: false, error: `Target "${sel}" could not be focused` };
}

async function writeClipboardPayload(
  page: Page,
  data: string,
  format: 'tsv' | 'html' | 'svg' | 'text'
): Promise<{ usedNativeClipboard: boolean }> {
  const normalized = String(data ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const ok = await page
    .evaluate(
      async ({ text, fmt }) => {
        try {
          if (!navigator.clipboard) return false;
          if (fmt === 'html' && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
            const plainFallback = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || text;
            const item = new ClipboardItem({
              'text/html': new Blob([text], { type: 'text/html' }),
              'text/plain': new Blob([plainFallback], { type: 'text/plain' }),
            });
            await navigator.clipboard.write([item]);
            return true;
          }
          if (fmt === 'svg' && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
            try {
              const item = new ClipboardItem({
                'image/svg+xml': new Blob([text], { type: 'image/svg+xml' }),
                'text/plain': new Blob([text], { type: 'text/plain' }),
              });
              await navigator.clipboard.write([item]);
              return true;
            } catch {
              await navigator.clipboard.writeText(text);
              return true;
            }
          }
          if (typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
          }
        } catch {}
        return false;
      },
      { text: normalized, fmt: format }
    )
    .catch(() => false);
  return { usedNativeClipboard: Boolean(ok) };
}

export function zoomInspect(
  runtime: ChromiumRuntime,
  x: number,
  y: number,
  radius: number = 160,
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  x: number;
  y: number;
  clip: { x: number; y: number; width: number; height: number };
  zoomImageBase64: string;
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const r = Math.max(80, Math.min(260, Math.round(radius || 160)));
    const cx = Math.max(1, Math.min(vp.width - 2, Math.round(x)));
    const cy = Math.max(1, Math.min(vp.height - 2, Math.round(y)));

    const desiredW = Math.min(vp.width, r * 2);
    const desiredH = Math.min(vp.height, r * 2);
    const clipX = Math.max(0, Math.min(vp.width - desiredW, cx - Math.round(desiredW / 2)));
    const clipY = Math.max(0, Math.min(vp.height - desiredH, cy - Math.round(desiredH / 2)));
    const clip = { x: clipX, y: clipY, width: desiredW, height: desiredH };

    const rawPng = await captureClipPng(page, clip);
    const zoomImageBase64 = rawPng
      ? renderZoomGridPngDataUrl(rawPng, {
          clipX,
          clipY,
          targetX: cx,
          targetY: cy,
          scale: 2,
        })
      : '';

    const state = await runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    if (!zoomImageBase64) {
      return {
        success: false,
        x: cx,
        y: cy,
        clip,
        zoomImageBase64: '',
        message: `Failed to capture zoomed region around (${cx}, ${cy})`,
        state,
      };
    }
    return {
      success: true,
      x: cx,
      y: cy,
      clip,
      zoomImageBase64,
      message: `Captured 2x zoomed crop (${clip.width}x${clip.height} at x=${clipX}..${clipX + clip.width}, y=${clipY}..${clipY + clip.height}) with 20px viewport coordinate grid centered at (${cx}, ${cy}).`,
      state,
    };
  });
}

export function pasteData(
  runtime: ChromiumRuntime,
  params: {
    data: string;
    format?: 'tsv' | 'html' | 'svg' | 'text';
    target?: string;
  },
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  format: string;
  pastedChars: number;
  rowsCount: number;
  colsCount: number;
  changed: boolean;
  canvasDiffRatio?: number;
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const format = params?.format || 'text';
    const rawData = String(params?.data ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    if (!rawData) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: false,
        format,
        pastedChars: 0,
        rowsCount: 0,
        colsCount: 0,
        changed: false,
        message: 'paste_data requires non-empty data/value.',
        state,
      };
    }

    try {
      if (runtime.context) {
        await runtime.context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
      }
      const focusRes = await focusTargetForClipboard(runtime, page, params.target);
      if (!focusRes.ok) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: false,
          format,
          pastedChars: 0,
          rowsCount: 0,
          colsCount: 0,
          changed: false,
          message: focusRes.error || 'Failed to focus paste target',
          state,
        };
      }

      const preDomSig = await readQuickDomSig(page);
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const hasCanvasEl = await page.evaluate(() => Boolean(document.querySelector('canvas'))).catch(() => false);
      const fullClip = { x: 0, y: 0, width: vp.width, height: vp.height };
      const prePng = hasCanvasEl ? await captureClipPng(page, fullClip) : null;

      const { usedNativeClipboard } = await writeClipboardPayload(page, rawData, format);
      const pasteShortcut = process.platform === 'darwin' ? 'Meta+v' : 'Control+v';

      if (usedNativeClipboard) {
        await page.keyboard.press(pasteShortcut);
      } else if (format === 'tsv' || format === 'text') {
        const rows = rawData.split('\n');
        for (let r = 0; r < rows.length; r++) {
          const cols = rows[r].split('\t');
          for (let c = 0; c < cols.length; c++) {
            if (cols[c]) await page.keyboard.insertText(cols[c]);
            if (c < cols.length - 1) await page.keyboard.press('Tab');
          }
          if (r < rows.length - 1) await page.keyboard.press('Enter');
        }
      } else {
        await page.keyboard.insertText(rawData.slice(0, 4000));
      }

      await timeExecSettle(() => page.waitForTimeout(160).catch(() => {}));
      const postDomSig = await readQuickDomSig(page);
      let changed = postDomSig !== preDomSig;
      let canvasDiffRatio: number | undefined;
      if (hasCanvasEl && prePng) {
        const postPng = await captureClipPng(page, fullClip);
        const diff = computePngPixelDiff(prePng, postPng);
        canvasDiffRatio = diff.diffRatio;
        if (diff.diffRatio >= 0.0005) changed = true;
      }

      const rowsCount = rawData.split('\n').length;
      const colsCount = Math.max(...rawData.split('\n').map((r) => r.split('\t').length));
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        format,
        pastedChars: rawData.length,
        rowsCount,
        colsCount,
        changed,
        ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
        message: `Pasted ${format.toUpperCase()} payload (${rawData.length} chars, ${rowsCount}x${colsCount}) via ${usedNativeClipboard ? 'native clipboard' : 'keyboard fallback'}`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: false,
        format,
        pastedChars: 0,
        rowsCount: 0,
        colsCount: 0,
        changed: false,
        message: `paste_data error: ${err.message}`,
        state,
      };
    }
  });
}

export function copyRead(
  runtime: ChromiumRuntime,
  params?: { selectAll?: boolean; target?: string },
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  copiedText: string;
  charCount: number;
  lineCount: number;
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };

    try {
      if (runtime.context) {
        await runtime.context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
      }
      if (params?.target) {
        const focusRes = await focusTargetForClipboard(runtime, page, params.target);
        if (!focusRes.ok) {
          const state = await runtime.getStateUnsafe(stateOpts);
          return {
            success: false,
            copiedText: '',
            charCount: 0,
            lineCount: 0,
            message: focusRes.error || 'Failed to focus copy target',
            state,
          };
        }
      }

      const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
      // Clear clipboard sentinel first so stale clipboard contents aren't mistaken for newly copied data
      await page
        .evaluate(async () => {
          try {
            if (navigator.clipboard?.writeText) await navigator.clipboard.writeText('');
          } catch {}
        })
        .catch(() => {});

      if (params?.selectAll) {
        await page.keyboard.press(`${mod}+a`);
        await timeExecSettle(() => page.waitForTimeout(45).catch(() => {}));
      }
      await page.keyboard.press(`${mod}+c`);
      await timeExecSettle(() => page.waitForTimeout(70).catch(() => {}));

      const copiedText = await page
        .evaluate(async () => {
          try {
            if (navigator.clipboard?.readText) {
              return (await navigator.clipboard.readText()) || '';
            }
          } catch {}
          return String(window.getSelection?.()?.toString() || '');
        })
        .catch(() => '');

      const state = await runtime.getStateUnsafe(stateOpts);
      const lineCount = copiedText ? copiedText.split(/\r?\n/).length : 0;
      const preview = copiedText.replace(/\r?\n/g, ' | ').slice(0, 180);
      return {
        success: copiedText.length > 0,
        copiedText,
        charCount: copiedText.length,
        lineCount,
        message:
          copiedText.length > 0
            ? `Copied ${copiedText.length} chars (${lineCount} line(s)): "${preview}${copiedText.length > 180 ? '…' : ''}"`
            : 'Copy executed, but clipboard returned empty (no active selection or empty cell/region).',
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: false,
        copiedText: '',
        charCount: 0,
        lineCount: 0,
        message: `copy_read error: ${err.message}`,
        state,
      };
    }
  });
}

export function runMacro(
  runtime: ChromiumRuntime,
  steps: MacroStep[],
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  stepsExecuted: number;
  changed: boolean;
  canvasDiffRatio?: number;
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const list = Array.isArray(steps) ? steps.slice(0, 40) : [];

    if (list.length === 0) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, stepsExecuted: 0, changed: false, message: 'run_macro requires at least 1 step.', state };
    }

    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const clampX = (v: any) => Math.max(1, Math.min(vp.width - 2, Math.round(Number(v || 0))));
    const clampY = (v: any) => Math.max(1, Math.min(vp.height - 2, Math.round(Number(v || 0))));
    const preDomSig = await readQuickDomSig(page);
    const hasCanvasEl = await page.evaluate(() => Boolean(document.querySelector('canvas'))).catch(() => false);
    const fullClip = { x: 0, y: 0, width: vp.width, height: vp.height };
    const prePng = hasCanvasEl ? await captureClipPng(page, fullClip) : null;
    const deadline = Date.now() + 12000;
    let executed = 0;

    try {
      if (runtime.context && list.some((s) => s.op === 'paste_data')) {
        await runtime.context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
      }

      for (const step of list) {
        if (Date.now() > deadline) break;
        if (!step || !step.op) continue;

        if (step.op === 'click_at' && typeof step.x === 'number' && typeof step.y === 'number') {
          const cx = clampX(step.x);
          const cy = clampY(step.y);
          runtime.emitAgentPointer?.({ x: cx, y: cy, action: 'click', ts: Date.now() });
          await page.mouse.move(cx, cy, { steps: 1 });
          await page.mouse.click(cx, cy);
        } else if (step.op === 'double_click_at' && typeof step.x === 'number' && typeof step.y === 'number') {
          const cx = clampX(step.x);
          const cy = clampY(step.y);
          runtime.emitAgentPointer?.({ x: cx, y: cy, action: 'dblclick', ts: Date.now() });
          await page.mouse.move(cx, cy, { steps: 1 });
          await page.mouse.dblclick(cx, cy, { delay: 35 });
        } else if (step.op === 'drag') {
          const pts =
            Array.isArray(step.path) && step.path.length >= 2
              ? step.path.slice(0, 60).map((p) => ({ x: clampX(p.x), y: clampY(p.y) }))
              : typeof step.from_x === 'number' && typeof step.from_y === 'number' && typeof step.x === 'number' && typeof step.y === 'number'
                ? [{ x: clampX(step.from_x), y: clampY(step.from_y) }, { x: clampX(step.x), y: clampY(step.y) }]
                : [];
          if (pts.length >= 2) {
            runtime.emitAgentPointer?.({ x: pts[0].x, y: pts[0].y, action: 'drag_start', ts: Date.now() });
            await page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
            await page.mouse.down({ button: 'left' });
            for (let i = 1; i < pts.length; i++) {
              runtime.emitAgentPointer?.({ x: pts[i].x, y: pts[i].y, action: 'drag_move', ts: Date.now() });
              await page.mouse.move(pts[i].x, pts[i].y, { steps: 6 });
            }
            const endPt = pts[pts.length - 1];
            runtime.emitAgentPointer?.({ x: endPt.x, y: endPt.y, action: 'drag_end', ts: Date.now() });
            await page.mouse.up({ button: 'left' });
          }
        } else if (step.op === 'type' && typeof step.value === 'string') {
          const txt = String(step.value).replace(/\r/g, '');
          if (txt.includes('\t') || txt.includes('\n')) {
            const rows = txt.split('\n');
            for (let r = 0; r < rows.length; r++) {
              const cols = rows[r].split('\t');
              for (let c = 0; c < cols.length; c++) {
                if (cols[c]) await page.keyboard.insertText(cols[c]);
                if (c < cols.length - 1) await page.keyboard.press('Tab');
              }
              if (r < rows.length - 1) await page.keyboard.press('Enter');
            }
          } else if (txt.length > 0) {
            await page.keyboard.insertText(txt);
          }
        } else if (step.op === 'press_key' && typeof step.key === 'string') {
          await page.keyboard.press(normalizeKeyboardShortcut(step.key));
        } else if (step.op === 'paste_data' && typeof step.value === 'string') {
          const fmt = step.format || 'text';
          const { usedNativeClipboard } = await writeClipboardPayload(page, step.value, fmt);
          const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
          if (usedNativeClipboard) {
            await page.keyboard.press(`${mod}+v`);
          } else {
            await page.keyboard.insertText(step.value.slice(0, 4000));
          }
        } else if (step.op === 'wait_ms') {
          const ms = Math.max(10, Math.min(1000, Math.round(Number(step.ms || 80))));
          await page.waitForTimeout(ms);
        }
        executed++;
      }

      await timeExecSettle(() => page.waitForTimeout(120).catch(() => {}));
      const postDomSig = await readQuickDomSig(page);
      let changed = postDomSig !== preDomSig;
      let canvasDiffRatio: number | undefined;
      if (hasCanvasEl && prePng) {
        const postPng = await captureClipPng(page, fullClip);
        const diff = computePngPixelDiff(prePng, postPng);
        canvasDiffRatio = diff.diffRatio;
        if (diff.diffRatio >= 0.0005) changed = true;
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: executed > 0,
        stepsExecuted: executed,
        changed,
        ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
        message: `Executed ${executed}/${list.length} macro step(s)${canvasDiffRatio !== undefined ? ` (canvas diff=${(canvasDiffRatio * 100).toFixed(2)}%)` : ''}`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: false,
        stepsExecuted: executed,
        changed: false,
        message: `run_macro error after ${executed} steps: ${err.message}`,
        state,
      };
    }
  });
}

export function dragAndDrop(
  runtime: ChromiumRuntime,
  sourceOrInput:
    | string
    | {
        source?: string;
        target?: string;
        from_x?: number;
        from_y?: number;
        x?: number;
        y?: number;
        path?: Array<{ x: number; y: number }>;
      },
  targetOrOptions?: string | { skipScreenshot?: boolean },
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  message: string;
  changed?: boolean;
  isCanvasStroke?: boolean;
  canvasDiffRatio?: number;
  state: RealBrowserState;
}> {
  const input =
    typeof sourceOrInput === 'string'
      ? {
          source: sourceOrInput,
          target: typeof targetOrOptions === 'string' ? targetOrOptions : undefined,
        }
      : sourceOrInput || {};
  const resolvedOpts =
    typeof targetOrOptions === 'object' && targetOrOptions !== null
      ? targetOrOptions
      : options;

  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: resolvedOpts?.skipScreenshot };
    const vp = page.viewportSize() || { width: 1280, height: 800 };

    const clampPoint = (px: number, py: number) => ({
      x: Math.max(1, Math.min(vp.width - 2, Math.round(px))),
      y: Math.max(1, Math.min(vp.height - 2, Math.round(py))),
    });

    const isFiniteNum = (v: any): v is number => typeof v === 'number' && Number.isFinite(v);

    const resolveElementRef = async (
      refRaw?: string
    ): Promise<{
      box: { x: number; y: number; width: number; height: number } | null;
      axEntry: AxTargetEntry | undefined;
      cssHandle: any;
      cssFrame: any;
      missingAxId: boolean;
    }> => {
      const ref = String(refRaw || '').trim();
      if (!ref) {
        return { box: null, axEntry: undefined, cssHandle: null, cssFrame: null, missingAxId: false };
      }
      const normId = normalizeTargetId(ref);
      const axEntry = runtime.axTargetMap.get(normId);
      const isAxIdSyntax = /^el-\d+$/i.test(normId);

      if (isAxIdSyntax) {
        if (!axEntry) {
          return { box: null, axEntry: undefined, cssHandle: null, cssFrame: null, missingAxId: true };
        }
        const box = await resolveAxEntryBox(runtime, page, axEntry);
        return { box, axEntry, cssHandle: null, cssFrame: null, missingAxId: false };
      }

      // CSS selector search across main frame + child frames
      let cssHandle = await page.$(ref).catch(() => null);
      let cssFrame: any = page.mainFrame();
      if (!cssHandle) {
        for (const frame of page.frames()) {
          if (frame === page.mainFrame() || frame.isDetached() || isNoisyAdFrameUrl(frame.url())) continue;
          cssHandle = await frame.$(ref).catch(() => null);
          if (cssHandle) {
            cssFrame = frame;
            break;
          }
        }
      }
      if (cssHandle) {
        await cssHandle.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
        const box = await cssHandle.boundingBox().catch(() => null);
        return { box, axEntry: undefined, cssHandle, cssFrame, missingAxId: false };
      }
      return { box: null, axEntry: undefined, cssHandle: null, cssFrame: null, missingAxId: false };
    };

    const readScrollPos = () =>
      page
        .evaluate(() => ({
          x: Math.round(window.scrollX || 0),
          y: Math.round(window.scrollY || 0),
        }))
        .catch(() => ({ x: 0, y: 0 }));

    const sampleCanvasAt = async (ptX: number, ptY: number) =>
      page
        .evaluate(
          ({ px, py }) => {
            let el: Element | null = document.elementFromPoint(px, py);
            let depth = 0;
            while (el && depth < 12) {
              depth++;
              if (el.tagName === 'IFRAME') {
                try {
                  const fDoc = (el as HTMLIFrameElement).contentDocument;
                  if (fDoc) {
                    const r = el.getBoundingClientRect();
                    const inner = fDoc.elementFromPoint(px - r.left, py - r.top);
                    if (inner) {
                      el = inner;
                      continue;
                    }
                  }
                } catch {
                  break;
                }
              }
              if ((el as HTMLElement).shadowRoot) {
                const inner = (el as HTMLElement).shadowRoot!.elementFromPoint(px, py);
                if (inner && inner !== el) {
                  el = inner;
                  continue;
                }
              }
              break;
            }
            if (!el) return { isCanvas: false, isDraggable: false, pixelSig: '', valueSig: '' };
            const canvas =
              el.tagName === 'CANVAS'
                ? (el as HTMLCanvasElement)
                : (el.closest('canvas') as HTMLCanvasElement | null);
            const draggableHost = el.closest('[draggable="true"]') as HTMLElement | null;
            const isDraggable =
              (el as HTMLElement).draggable === true || Boolean(draggableHost);
            const valueEl = el.closest('[aria-valuenow], input[type="range"]') as HTMLElement | null;
            const valueSig = valueEl
              ? `${valueEl.getAttribute('aria-valuenow') || ''}|${(valueEl as HTMLInputElement).value || ''}`
              : '';

            let pixelSig = '';
            if (canvas) {
              try {
                const ctx = canvas.getContext('2d', { willReadFrequently: true } as any) as CanvasRenderingContext2D | null;
                if (ctx && canvas.width > 0 && canvas.height > 0) {
                  // Sample a fast 8x8 sparse grid across the canvas bitmap (<1ms)
                  const cols = 8;
                  const rows = 8;
                  const parts: number[] = [];
                  for (let r = 0; r < rows; r++) {
                    const sy = Math.min(canvas.height - 1, Math.floor(((r + 0.5) / rows) * canvas.height));
                    for (let c = 0; c < cols; c++) {
                      const sx = Math.min(canvas.width - 1, Math.floor(((c + 0.5) / cols) * canvas.width));
                      const d = ctx.getImageData(sx, sy, 1, 1).data;
                      parts.push(d[0], d[1], d[2], d[3]);
                    }
                  }
                  pixelSig = parts.join(',');
                }
              } catch {}
            }
            return {
              isCanvas: Boolean(canvas),
              isDraggable,
              pixelSig,
              valueSig,
            };
          },
          { px: ptX, py: ptY }
        )
        .catch(() => ({ isCanvas: false, isDraggable: false, pixelSig: '', valueSig: '' }));

    try {
      // 1. Resolve source/target DOM boxes (re-reading source if target resolution scrolled viewport)
      const srcRes = await resolveElementRef(input.source);
      if (srcRes.missingAxId) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: `Drag source "${input.source}" not found in current viewport elements.`, state };
      }

      const scrollBeforeTarget = await readScrollPos();
      const tgtRes = await resolveElementRef(input.target);
      if (tgtRes.missingAxId) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: `Drag target "${input.target}" not found in current viewport elements.`, state };
      }

      if (srcRes.box && tgtRes.box) {
        const scrollAfterTarget = await readScrollPos();
        if (scrollAfterTarget.x !== scrollBeforeTarget.x || scrollAfterTarget.y !== scrollBeforeTarget.y) {
          if (srcRes.axEntry) {
            const refreshed = await resolveAxEntryBox(runtime, page, srcRes.axEntry);
            if (refreshed) srcRes.box = refreshed;
          } else if (srcRes.cssHandle) {
            const refreshed = await srcRes.cssHandle.boundingBox().catch(() => null);
            if (refreshed) srcRes.box = refreshed;
          }
        }
      }

      if (input.source && !srcRes.box) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: `Drag source "${input.source}" has no visible bounding box.`, state };
      }
      if (input.target && !tgtRes.box) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, message: `Drag target "${input.target}" has no visible bounding box.`, state };
      }

      // 2. Construct clamped drag / stroke waypoints
      const rawPath = Array.isArray(input.path)
        ? input.path
            .filter((p) => p && isFiniteNum(p.x) && isFiniteNum(p.y))
            .slice(0, 120)
            .map((p) => clampPoint(p.x, p.y))
        : [];

      const waypoints: Array<{ x: number; y: number }> = [];
      const pushUnique = (pt: { x: number; y: number }) => {
        const prev = waypoints[waypoints.length - 1];
        if (!prev || prev.x !== pt.x || prev.y !== pt.y) {
          waypoints.push(pt);
        }
      };

      const explicitStart = srcRes.box
        ? clampPoint(srcRes.box.x + srcRes.box.width / 2, srcRes.box.y + srcRes.box.height / 2)
        : isFiniteNum(input.from_x) && isFiniteNum(input.from_y)
          ? clampPoint(input.from_x, input.from_y)
          : null;

      const explicitEnd = tgtRes.box
        ? clampPoint(tgtRes.box.x + tgtRes.box.width / 2, tgtRes.box.y + tgtRes.box.height / 2)
        : isFiniteNum(input.x) && isFiniteNum(input.y)
          ? clampPoint(input.x, input.y)
          : null;

      if (rawPath.length >= 2) {
        if (explicitStart) pushUnique(explicitStart);
        for (const pt of rawPath) pushUnique(pt);
        if (explicitEnd) pushUnique(explicitEnd);
      } else {
        if (!explicitStart) {
          const state = await runtime.getStateUnsafe(stateOpts);
          return {
            success: false,
            message: 'drag_and_drop requires source ("el-X"), from_x/from_y start coords, or path with >= 2 points.',
            state,
          };
        }
        const endPt = explicitEnd || (rawPath.length === 1 ? rawPath[0] : null);
        if (!endPt) {
          const state = await runtime.getStateUnsafe(stateOpts);
          return {
            success: false,
            message: 'drag_and_drop requires target ("el-Y"), x/y end coords, or path with >= 2 points.',
            state,
          };
        }
        pushUnique(explicitStart);
        pushUnique(endPt);
      }

      if (waypoints.length < 2) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: false,
          message: 'drag_and_drop start and end coordinates are identical (0px distance).',
          state,
        };
      }

      const startPt = waypoints[0];
      const endPt = waypoints[waypoints.length - 1];
      const preDomSig = await readQuickDomSig(page);
      const preProbe = await sampleCanvasAt(startPt.x, startPt.y);

      let dragClip: { x: number; y: number; width: number; height: number } | null = null;
      let preDragPng: Buffer | null = null;
      if (preProbe.isCanvas && !preProbe.pixelSig) {
        const minX = Math.max(0, Math.min(...waypoints.map((p) => p.x)) - 40);
        const maxX = Math.min(vp.width, Math.max(...waypoints.map((p) => p.x)) + 40);
        const minY = Math.max(0, Math.min(...waypoints.map((p) => p.y)) - 40);
        const maxY = Math.min(vp.height, Math.max(...waypoints.map((p) => p.y)) + 40);
        dragClip = {
          x: minX,
          y: minY,
          width: Math.max(40, maxX - minX),
          height: Math.max(40, maxY - minY),
        };
        preDragPng = await captureClipPng(page, dragClip);
      }

      // 3. Execute real trusted Chromium pointer drag / continuous stroke
      let mousePressed = false;
      try {
        runtime.emitAgentPointer?.({ x: startPt.x, y: startPt.y, action: 'drag_start', ts: Date.now() });
        await page.mouse.move(startPt.x, startPt.y, { steps: 4 });
        await new Promise((r) => setTimeout(r, 15));
        await page.mouse.down({ button: 'left' });
        mousePressed = true;
        await new Promise((r) => setTimeout(r, 25));

        for (let i = 1; i < waypoints.length; i++) {
          const prev = waypoints[i - 1];
          const curr = waypoints[i];
          const segDist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
          if (segDist < 0.5) continue;
          const steps =
            waypoints.length > 2
              ? Math.min(24, Math.max(4, Math.round(segDist / 6)))
              : Math.min(40, Math.max(10, Math.round(segDist / 8)));
          runtime.emitAgentPointer?.({ x: curr.x, y: curr.y, action: 'drag_move', ts: Date.now() });
          await page.mouse.move(curr.x, curr.y, { steps });
        }

        await new Promise((r) => setTimeout(r, 35));
      } finally {
        if (mousePressed) {
          const endPt = waypoints[waypoints.length - 1] || startPt;
          runtime.emitAgentPointer?.({ x: endPt.x, y: endPt.y, action: 'drag_end', ts: Date.now() });
          await page.mouse.up({ button: 'left' }).catch(() => {});
        }
      }

      await timeExecSettle(() => page.waitForTimeout(30).catch(() => {}));

      let postDomSig = await readQuickDomSig(page);
      let postProbe = await sampleCanvasAt(startPt.x, startPt.y);
      let boxMoved = false;

      if (srcRes.box && srcRes.axEntry) {
        const postSrcBox = await resolveAxEntryBox(runtime, page, srcRes.axEntry).catch(() => null);
        if (
          !postSrcBox ||
          Math.hypot(postSrcBox.x - srcRes.box.x, postSrcBox.y - srcRes.box.y) > 4
        ) {
          boxMoved = true;
        }
      } else if (srcRes.box && srcRes.cssHandle) {
        const postSrcBox = await srcRes.cssHandle.boundingBox().catch(() => null);
        if (
          !postSrcBox ||
          Math.hypot(postSrcBox.x - srcRes.box.x, postSrcBox.y - srcRes.box.y) > 4
        ) {
          boxMoved = true;
        }
      }

      let canvasDiffRatio: number | undefined;
      let webglPixelChanged = false;
      if (dragClip && preDragPng) {
        const postDragPng = await captureClipPng(page, dragClip);
        const diff = computePngPixelDiff(preDragPng, postDragPng);
        canvasDiffRatio = diff.diffRatio;
        webglPixelChanged = diff.diffRatio >= 0.0005;
      }

      let changed =
        postDomSig !== preDomSig ||
        boxMoved ||
        webglPixelChanged ||
        (preProbe.valueSig !== '' && postProbe.valueSig !== preProbe.valueSig) ||
        (preProbe.pixelSig !== '' && postProbe.pixelSig !== preProbe.pixelSig);

      // 4. HTML5 draggable="true" DataTransfer fallback when pointer drag did not mutate DOM/box
      if (!changed && !preProbe.isCanvas && waypoints.length === 2 && (preProbe.isDraggable || (input.source && input.target))) {
        let html5Worked = false;
        if (!srcRes.axEntry && !tgtRes.axEntry && input.source && input.target && srcRes.cssFrame === tgtRes.cssFrame && srcRes.cssHandle) {
          try {
            await page.locator(input.source.trim()).dragTo(page.locator(input.target.trim()), { timeout: 2500 });
            html5Worked = true;
          } catch {}
        }
        if (!html5Worked) {
          await page
            .evaluate(
              ({ sx, sy, tx, ty }) => {
                const src = document.elementFromPoint(sx, sy);
                const tgt = document.elementFromPoint(tx, ty);
                if (!src || !tgt) return;
                const dragEl = (src.closest('[draggable="true"]') as HTMLElement | null) || src;
                let dt: DataTransfer | null = null;
                try {
                  dt = new DataTransfer();
                } catch {}
                const steps: Array<[Element, string, number, number]> = [
                  [dragEl, 'dragstart', sx, sy],
                  [tgt, 'dragenter', tx, ty],
                  [tgt, 'dragover', tx, ty],
                  [tgt, 'drop', tx, ty],
                  [dragEl, 'dragend', tx, ty],
                ];
                for (const [el, type, cx, cy] of steps) {
                  el.dispatchEvent(
                    new DragEvent(type, {
                      bubbles: true,
                      cancelable: true,
                      clientX: cx,
                      clientY: cy,
                      dataTransfer: dt || undefined,
                    })
                  );
                }
              },
              { sx: startPt.x, sy: startPt.y, tx: endPt.x, ty: endPt.y }
            )
            .catch(() => {});
        }
        await timeExecSettle(() => page.waitForTimeout(45).catch(() => {}));
        postDomSig = await readQuickDomSig(page);
        postProbe = await sampleCanvasAt(startPt.x, startPt.y);
        changed =
          postDomSig !== preDomSig ||
          (preProbe.valueSig !== '' && postProbe.valueSig !== preProbe.valueSig) ||
          (preProbe.pixelSig !== '' && postProbe.pixelSig !== preProbe.pixelSig);
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      const isCanvasStroke = Boolean(preProbe.isCanvas);
      const desc =
        waypoints.length > 2
          ? `Drew ${waypoints.length}-point stroke from (${startPt.x},${startPt.y}) to (${endPt.x},${endPt.y})`
          : `Dragged from (${startPt.x},${startPt.y}) to (${endPt.x},${endPt.y})`;
      return {
        success: true,
        message: desc,
        changed: changed || (isCanvasStroke && canvasDiffRatio === undefined),
        isCanvasStroke,
        ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Drag error: ${err.message}`, state };
    }
  });
}

export function scroll(
  runtime: ChromiumRuntime,
  direction: 'up' | 'down',
  amount: number = 400,
  x?: number,
  y?: number,
  options?: { skipScreenshot?: boolean }
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const dir = String(direction || 'down').trim().toLowerCase() === 'up' ? 'up' : 'down';
    const dist = Math.max(40, Math.min(2500, Math.round(Number(amount) || 400)));
    const delta = dir === 'up' ? -dist : dist;

    let scrollOutcome: NonNullable<RealBrowserState['lastScrollResult']> = {
      moved: false,
      deltaY: 0,
      targetType: 'none',
    };

    try {
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const hasPoint = typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y);
      const hintX = hasPoint ? Math.max(1, Math.min(vp.width - 1, Math.round(x!))) : undefined;
      const hintY = hasPoint ? Math.max(1, Math.min(vp.height - 1, Math.round(y!))) : undefined;

      // Lazily inspect visible child frames ONLY when needed (explicit point hits an <iframe> OR main scroll finds no movement)
      type VisibleFrameBox = { frame: any; offX: number; offY: number; w: number; h: number; area: number };
      let cachedVisibleFrames: VisibleFrameBox[] | null = null;
      const getVisibleFramesLazy = async (): Promise<VisibleFrameBox[]> => {
        if (cachedVisibleFrames !== null) return cachedVisibleFrames;
        const candidateFrames = page
          .frames()
          .filter((f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url()))
          .slice(0, 5);
        if (candidateFrames.length === 0) {
          cachedVisibleFrames = [];
          return cachedVisibleFrames;
        }
        const rawVisibleFrames = await Promise.all(
          candidateFrames.map((frame) => {
            const probeFrame = async () => {
              try {
                const fEl = await frame.frameElement();
                const visBox = await fEl
                  .evaluate(
                    (el: Element, dims: { vw: number; vh: number }) => {
                      let cur: HTMLElement | null = el as HTMLElement;
                      while (cur) {
                        const cs = window.getComputedStyle(cur);
                        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) {
                          return null;
                        }
                        cur = cur.parentElement;
                      }
                      const r = el.getBoundingClientRect();
                      if (r.width < 110 || r.height < 75) return null;
                      if (r.x + r.width <= 4 || r.x >= dims.vw - 4 || r.y + r.height <= 4 || r.y >= dims.vh - 4) {
                        return null;
                      }
                      return { x: r.x, y: r.y, width: r.width, height: r.height };
                    },
                    { vw: vp.width, vh: vp.height }
                  )
                  .catch(() => null);
                if (!visBox) return null;
                return {
                  frame,
                  offX: Math.round(visBox.x),
                  offY: Math.round(visBox.y),
                  w: Math.round(visBox.width),
                  h: Math.round(visBox.height),
                  area: visBox.width * visBox.height,
                };
              } catch {
                return null;
              }
            };
            return Promise.race([
              probeFrame(),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 55)),
            ]);
          })
        );
        cachedVisibleFrames = rawVisibleFrames.filter((v): v is VisibleFrameBox => Boolean(v));
        cachedVisibleFrames.sort((a, b) => a.area - b.area);
        return cachedVisibleFrames;
      };

      // Case 1: Explicit (x, y) coordinates — check fast if point lands on an <iframe> before touching child frames
      if (typeof hintX === 'number' && typeof hintY === 'number') {
        let pointFrameEntry: VisibleFrameBox | null = null;
        const hitsIframeAtPoint = await page
          .evaluate(({ px, py }) => {
            let hit = document.elementFromPoint(px, py) as HTMLElement | null;
            for (let d = 0; d < 8 && hit && hit.shadowRoot; d++) {
              const next = hit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
              if (!next || next === hit) break;
              hit = next;
            }
            return Boolean(hit && hit.tagName === 'IFRAME');
          }, { px: hintX, py: hintY })
          .catch(() => false);
        if (hitsIframeAtPoint) {
          const visibleFrames = await getVisibleFramesLazy();
          for (const vf of visibleFrames) {
            if (hintX >= vf.offX && hintX <= vf.offX + vf.w && hintY >= vf.offY && hintY <= vf.offY + vf.h) {
              pointFrameEntry = vf;
              break;
            }
          }
        }

        const targetFrame = pointFrameEntry ? pointFrameEntry.frame : page.mainFrame();
        const localX = pointFrameEntry ? Math.max(1, hintX - pointFrameEntry.offX) : hintX;
        const localY = pointFrameEntry ? Math.max(1, hintY - pointFrameEntry.offY) : hintY;

        const resolved = await targetFrame
          .evaluate(
            ({ lx, ly, scrollDir }: { lx: number; ly: number; scrollDir: string }) => {
              const cRoots: Array<Document | ShadowRoot> = [document];
              for (let ci = 0; ci < cRoots.length && ci < 40; ci++) {
                const stale = cRoots[ci].querySelectorAll('[data-ai-scroll-target]');
                for (let s = 0; s < stale.length; s++) stale[s].removeAttribute('data-ai-scroll-target');
                const cAll = cRoots[ci].querySelectorAll('*');
                for (let k = 0; k < cAll.length; k++) {
                  if ((cAll[k] as HTMLElement).shadowRoot) cRoots.push((cAll[k] as HTMLElement).shadowRoot!);
                }
              }

              const docEl = document.scrollingElement || document.documentElement || document.body;
              let hit = document.elementFromPoint(lx, ly) as Element | null;
              for (let depth = 0; depth < 8 && hit && (hit as HTMLElement).shadowRoot; depth++) {
                const inner = (hit as HTMLElement).shadowRoot!.elementFromPoint(lx, ly);
                if (!inner || inner === hit) break;
                hit = inner;
              }

              let chosen: HTMLElement | null = null;
              let blockedByContain = false;
              let cur: HTMLElement | null = hit as HTMLElement | null;
              while (cur) {
                if (cur === docEl || cur === document.documentElement || cur === document.body) {
                  if (docEl && docEl.scrollHeight > docEl.clientHeight + 4) {
                    const docTop = docEl.scrollTop;
                    const docMax = docEl.scrollHeight - docEl.clientHeight;
                    const docCan = scrollDir === 'down' ? docTop < docMax - 2 : docTop > 2;
                    if (docCan && !blockedByContain) {
                      chosen = docEl as HTMLElement;
                    }
                  }
                  break;
                }
                const cs = window.getComputedStyle(cur);
                const ov = (cs.overflowY || '').toLowerCase();
                if ((ov === 'auto' || ov === 'scroll' || ov === 'overlay') && cur.scrollHeight > cur.clientHeight + 4) {
                  const max = cur.scrollHeight - cur.clientHeight;
                  const canMove = scrollDir === 'down' ? cur.scrollTop < max - 2 : cur.scrollTop > 2;
                  if (canMove) {
                    chosen = cur;
                    break;
                  }
                  const ob = (cs.overscrollBehaviorY || '').toLowerCase();
                  if (ob === 'contain' || ob === 'none') {
                    blockedByContain = true;
                    break;
                  }
                }
                if (cur.parentElement) {
                  cur = cur.parentElement;
                } else {
                  const rn = cur.getRootNode ? (cur.getRootNode() as any) : null;
                  cur = rn && rn.host ? (rn.host as HTMLElement) : null;
                }
              }

              // If chosen wasn't set and not blocked by overscroll-behavior contain, allow docEl fallback
              if (!chosen && !blockedByContain && docEl && docEl.scrollHeight > docEl.clientHeight + 4) {
                const docMax = docEl.scrollHeight - docEl.clientHeight;
                const docCan = scrollDir === 'down' ? docEl.scrollTop < docMax - 2 : docEl.scrollTop > 2;
                if (docCan) chosen = docEl as HTMLElement;
              }

              if (chosen) {
                chosen.setAttribute('data-ai-scroll-target', '1');
              }
              const label = chosen
                ? (chosen.getAttribute('aria-label') || chosen.id || chosen.tagName.toLowerCase()).slice(0, 42)
                : 'wheel';
              return {
                foundTarget: Boolean(chosen),
                isDocRoot: chosen === docEl,
                beforeTop: chosen ? chosen.scrollTop : (docEl ? docEl.scrollTop : window.scrollY || 0),
                docBeforeTop: docEl ? docEl.scrollTop : window.scrollY || 0,
                label,
              };
            },
            { lx: localX, ly: localY, scrollDir: dir }
          )
          .catch(() => ({ foundTarget: false, isDocRoot: false, beforeTop: 0, docBeforeTop: 0, label: 'wheel' }));

        await page.mouse.move(hintX, hintY, { steps: 1 }).catch(() => {});
        await page.mouse.wheel(0, delta).catch(() => {});
        await timeExecSettle(() => page.waitForTimeout(25).catch(() => {}));

        let check = await targetFrame
          .evaluate(
            ({ beforeTop, docBeforeTop }: { beforeTop: number; docBeforeTop: number }) => {
              let el: HTMLElement | null = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
              if (!el) {
                const sRoots: Array<Document | ShadowRoot> = [document];
                for (let ri = 0; ri < sRoots.length && ri < 40 && !el; ri++) {
                  el = sRoots[ri].querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                  if (el) break;
                  const sAll = sRoots[ri].querySelectorAll('*');
                  for (let k = 0; k < sAll.length; k++) {
                    if ((sAll[k] as HTMLElement).shadowRoot) sRoots.push((sAll[k] as HTMLElement).shadowRoot!);
                  }
                }
              }
              const docEl = document.scrollingElement || document.documentElement || document.body;
              const nowTop = el ? el.scrollTop : (docEl ? docEl.scrollTop : window.scrollY || 0);
              const docNow = docEl ? docEl.scrollTop : window.scrollY || 0;
              const movedBy = Math.round(nowTop - beforeTop);
              const docMovedBy = Math.round(docNow - docBeforeTop);
              if (el && (Math.abs(movedBy) >= 2 || Math.abs(docMovedBy) >= 2)) {
                el.removeAttribute('data-ai-scroll-target');
              }
              return {
                hasEl: Boolean(el),
                movedBy,
                docMovedBy,
              };
            },
            { beforeTop: resolved.beforeTop, docBeforeTop: resolved.docBeforeTop }
          )
          .catch(() => ({ hasEl: false, movedBy: 0, docMovedBy: 0 }));

        if (Math.abs(check.movedBy) < 2 && Math.abs(check.docMovedBy) < 2) {
          // Brief settle wait for CSS scroll-behavior: smooth animations triggered by wheel
          await timeExecSettle(() => page.waitForTimeout(45).catch(() => {}));
          check = await targetFrame
            .evaluate(
              ({ beforeTop, docBeforeTop, scrollDelta }: { beforeTop: number; docBeforeTop: number; scrollDelta: number }) => {
                let el: HTMLElement | null = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                if (!el) {
                  const sRoots: Array<Document | ShadowRoot> = [document];
                  for (let ri = 0; ri < sRoots.length && ri < 40 && !el; ri++) {
                    el = sRoots[ri].querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                    if (el) break;
                    const sAll = sRoots[ri].querySelectorAll('*');
                    for (let k = 0; k < sAll.length; k++) {
                      if ((sAll[k] as HTMLElement).shadowRoot) sRoots.push((sAll[k] as HTMLElement).shadowRoot!);
                    }
                  }
                }
                const docEl = document.scrollingElement || document.documentElement || document.body;
                const nowTop = el ? el.scrollTop : (docEl ? docEl.scrollTop : window.scrollY || 0);
                const docNow = docEl ? docEl.scrollTop : window.scrollY || 0;
                if (Math.abs(nowTop - beforeTop) >= 2 || Math.abs(docNow - docBeforeTop) >= 2) {
                  if (el) el.removeAttribute('data-ai-scroll-target');
                  return {
                    hasEl: Boolean(el),
                    movedBy: Math.round(nowTop - beforeTop),
                    docMovedBy: Math.round(docNow - docBeforeTop),
                  };
                }
                if (el) {
                  el.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                  const afterInstant = el.scrollTop;
                  el.removeAttribute('data-ai-scroll-target');
                  return {
                    hasEl: true,
                    movedBy: Math.round(afterInstant - beforeTop),
                    docMovedBy: 0,
                  };
                }
                return { hasEl: false, movedBy: 0, docMovedBy: 0 };
              },
              { beforeTop: resolved.beforeTop, docBeforeTop: resolved.docBeforeTop, scrollDelta: delta }
            )
            .catch(() => ({ hasEl: false, movedBy: 0, docMovedBy: 0 }));
        }

        const effectiveDelta = Math.abs(check.movedBy) >= 2 ? check.movedBy : check.docMovedBy;
        scrollOutcome = {
          moved: Math.abs(effectiveDelta) >= 2,
          deltaY: effectiveDelta,
          targetType: pointFrameEntry ? 'iframe' : resolved.isDocRoot ? 'page' : resolved.foundTarget ? 'inner_pane' : 'wheel',
          targetLabel: resolved.label,
          x: hintX,
          y: hintY,
        };
      } else {
        // Case 2: No (x, y) specified — fast-path page scroll unless a modal is open or outer window cannot scroll
        const mainScan = await page
          .evaluate(
            ({ scrollDir, vw, vh }) => {
              const prevTarget = document.querySelector('[data-ai-scroll-target]');
              if (prevTarget) prevTarget.removeAttribute('data-ai-scroll-target');

              const docEl = document.scrollingElement || document.documentElement || document.body;
              const winMax = Math.max(0, (docEl ? docEl.scrollHeight : 0) - vh);
              const winTop = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
              const canWinScroll = scrollDir === 'down' ? winTop < winMax - 2 : winTop > 2;

              let hasVisibleModal = false;
              const modalCheck = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
              for (let m = 0; m < modalCheck.length; m++) {
                const mel = modalCheck[m] as HTMLElement;
                if (mel.closest('[aria-hidden="true"], [inert]')) continue;
                const mcs = window.getComputedStyle(mel);
                if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
                const mr = mel.getBoundingClientRect();
                if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < vh && mr.right > 0 && mr.left < vw) {
                  hasVisibleModal = true;
                  break;
                }
              }

              // Fast path: 90% of pages scroll window directly with zero full-DOM layout scan
              if (!hasVisibleModal && canWinScroll && winMax > 100 && docEl) {
                return {
                  mode: 'page' as const,
                  x: Math.round(vw / 2),
                  y: Math.round(vh / 2),
                  beforeTop: winTop,
                  winMax,
                  canWinScroll,
                  label: 'Page',
                };
              }

              let bestInner: HTMLElement | null = null;
              let bestScore = -1;
              let bestCenter = { x: Math.round(vw / 2), y: Math.round(vh / 2) };
              let bestBeforeTop = 0;
              let bestMaxRange = 0;
              let bestArea = 0;
              let bestInModal = false;
              let bestLabel = 'Scrollable pane';

              const CONTAINER_SEL = 'div, section, main, aside, nav, ul, ol, article, dialog, form, [style*="overflow"]';
              const roots: Array<Document | ShadowRoot> = [document];
              for (let rIdx = 0; rIdx < roots.length && rIdx < 20; rIdx++) {
                const root = roots[rIdx];
                const containers = root.querySelectorAll(CONTAINER_SEL);
                for (let i = 0; i < containers.length; i++) {
                  const el = containers[i] as HTMLElement;
                  if (el.shadowRoot) roots.push(el.shadowRoot);
                  if (el === document.documentElement || el === document.body) continue;
                  if (el.clientHeight < 60 || el.scrollHeight <= el.clientHeight + 6) continue;
                  const cs = window.getComputedStyle(el);
                  const ov = (cs.overflowY || '').toLowerCase();
                  if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') continue;
                  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue;
                  if (el.closest && el.closest('[aria-hidden="true"], [inert]')) continue;

                  const range = el.scrollHeight - el.clientHeight;
                  const canMove = scrollDir === 'down' ? el.scrollTop < range - 2 : el.scrollTop > 2;
                  if (!canMove) continue;

                  const r = el.getBoundingClientRect();
                  if (r.width < 110 || r.height < 75) continue;
                  const visL = Math.max(0, r.left);
                  const visR = Math.min(vw, r.right);
                  const visT = Math.max(0, r.top);
                  const visB = Math.min(vh, r.bottom);
                  if (visR - visL < 90 || visB - visT < 60) continue;

                  const offsets = [
                    [0.5, 0.5],
                    [0.5, 0.3],
                    [0.5, 0.72],
                    [0.28, 0.5],
                    [0.72, 0.5],
                  ];
                  let cx = Math.max(1, Math.min(vw - 1, Math.round((visL + visR) / 2)));
                  let cy = Math.max(1, Math.min(vh - 1, Math.round((visT + visB) / 2)));
                  let clear = false;
                  for (let c = 0; c < offsets.length; c++) {
                    const tx = Math.max(1, Math.min(vw - 1, Math.round(visL + (visR - visL) * offsets[c][0])));
                    const ty = Math.max(1, Math.min(vh - 1, Math.round(visT + (visB - visT) * offsets[c][1])));
                    const hit = document.elementFromPoint(tx, ty);
                    if (hit && (hit === el || el.contains(hit) || (root instanceof ShadowRoot && root.host && (hit === root.host || root.host.contains(hit))))) {
                      cx = tx;
                      cy = ty;
                      clear = true;
                      break;
                    }
                  }
                  if (!clear) {
                    const hit = document.elementFromPoint(cx, cy);
                    if (hit && !el.contains(hit) && hit !== el) continue;
                  }

                  const modalHost = el.closest ? (el.closest('dialog[open], [role="dialog"], [aria-modal="true"]') as HTMLElement | null) : null;
                  let inModal = false;
                  if (modalHost) {
                    const mhr = modalHost.getBoundingClientRect();
                    const mVisArea = Math.max(0, Math.min(vw, mhr.right) - Math.max(0, mhr.left)) * Math.max(0, Math.min(vh, mhr.bottom) - Math.max(0, mhr.top));
                    const cHit = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2));
                    inModal = mVisArea >= vw * vh * 0.55 || Boolean(cHit && (cHit === modalHost || modalHost.contains(cHit)));
                  }
                  const area = (visR - visL) * (visB - visT);
                  const score = (inModal ? 10_000_000 : 0) + area;
                  if (score > bestScore) {
                    bestScore = score;
                    bestInner = el;
                    bestCenter = { x: cx, y: cy };
                    bestBeforeTop = el.scrollTop;
                    bestMaxRange = range;
                    bestArea = area;
                    bestInModal = inModal;
                    bestLabel = (el.getAttribute('aria-label') || el.id || (inModal ? 'Modal pane' : 'Inner pane')).slice(0, 42);
                  }
                }
              }

              // Prefer inner pane ONLY if inside a blocking modal, OR outer window cannot scroll, OR outer scroll is tiny and inner pane covers main viewport (>=35%)
              const preferInner =
                Boolean(bestInner) &&
                (bestInModal ||
                  !canWinScroll ||
                  (winMax <= 100 && bestArea >= vw * vh * 0.35 && bestMaxRange > Math.max(120, winMax * 1.5)));

              if (preferInner && bestInner) {
                bestInner.setAttribute('data-ai-scroll-target', '1');
                return {
                  mode: 'inner' as const,
                  x: bestCenter.x,
                  y: bestCenter.y,
                  beforeTop: bestBeforeTop,
                  winMax,
                  canWinScroll,
                  label: bestLabel,
                };
              }

              if (canWinScroll && docEl) {
                return {
                  mode: 'page' as const,
                  x: Math.round(vw / 2),
                  y: Math.round(vh / 2),
                  beforeTop: winTop,
                  winMax,
                  canWinScroll,
                  label: 'Page',
                };
              }

              return {
                mode: 'none' as const,
                x: Math.round(vw / 2),
                y: Math.round(vh / 2),
                beforeTop: winTop,
                winMax,
                canWinScroll,
                label: 'none',
              };
            },
            { scrollDir: dir, vw: vp.width, vh: vp.height }
          )
          .catch(() => ({
            mode: 'none' as const,
            x: 640,
            y: 400,
            beforeTop: 0,
            winMax: 0,
            canWinScroll: false,
            label: 'none',
          }));

        if (mainScan.mode === 'inner' || mainScan.mode === 'page') {
          await page.mouse.move(mainScan.x, mainScan.y, { steps: 1 }).catch(() => {});
          await page.mouse.wheel(0, delta).catch(() => {});
          await timeExecSettle(() => page.waitForTimeout(18).catch(() => {}));

          const movedBy = await page
            .evaluate(
              ({ mode, beforeTop, scrollDelta }) => {
                if (mode === 'inner') {
                  let el: HTMLElement | null = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                  if (!el) {
                    const sRoots: Array<Document | ShadowRoot> = [document];
                    for (let ri = 0; ri < sRoots.length && ri < 20 && !el; ri++) {
                      el = sRoots[ri].querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                      if (el) break;
                      const sAll = sRoots[ri].querySelectorAll('*');
                      for (let k = 0; k < sAll.length; k++) {
                        if ((sAll[k] as HTMLElement).shadowRoot) sRoots.push((sAll[k] as HTMLElement).shadowRoot!);
                      }
                    }
                  }
                  if (!el) return 0;
                  let diff = Math.round(el.scrollTop - beforeTop);
                  if (Math.abs(diff) < 2) {
                    el.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                    diff = Math.round(el.scrollTop - beforeTop);
                  }
                  el.removeAttribute('data-ai-scroll-target');
                  return diff;
                }
                const docEl = document.scrollingElement || document.documentElement || document.body;
                let winNow = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
                if (Math.abs(winNow - beforeTop) < 2) {
                  window.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                  winNow = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
                }
                return winNow - beforeTop;
              },
              { mode: mainScan.mode, beforeTop: mainScan.beforeTop, scrollDelta: delta }
            )
            .catch(() => 0);

          scrollOutcome = {
            moved: Math.abs(movedBy) >= 2,
            deltaY: movedBy,
            targetType: mainScan.mode === 'inner' ? 'inner_pane' : 'page',
            targetLabel: mainScan.label,
            x: mainScan.x,
            y: mainScan.y,
          };
        }

        // Fallback to visible child iframes only if main frame didn't move anything
        if (!scrollOutcome.moved) {
          const visibleFrames = await getVisibleFramesLazy();
          for (const vf of visibleFrames) {
            const frameScan = await vf.frame
              .evaluate(
                ({ scrollDir }: { scrollDir: string }) => {
                  const stale = document.querySelectorAll('[data-ai-scroll-target]');
                  for (let s = 0; s < stale.length; s++) stale[s].removeAttribute('data-ai-scroll-target');
                  const docEl = document.scrollingElement || document.documentElement || document.body;
                  if (docEl && docEl.scrollHeight > docEl.clientHeight + 6) {
                    const canDoc =
                      scrollDir === 'down' ? docEl.scrollTop < docEl.scrollHeight - docEl.clientHeight - 2 : docEl.scrollTop > 2;
                    if (canDoc) {
                      docEl.setAttribute('data-ai-scroll-target', '1');
                      return { found: true, beforeTop: docEl.scrollTop, label: (document.title || 'Iframe pane').slice(0, 42) };
                    }
                  }
                  const all = document.querySelectorAll('div, section, main, aside, nav, ul, ol, article');
                  for (let i = 0; i < all.length; i++) {
                    const el = all[i] as HTMLElement;
                    if (el.clientHeight < 60 || el.scrollHeight <= el.clientHeight + 6) continue;
                    const cs = window.getComputedStyle(el);
                    const ov = (cs.overflowY || '').toLowerCase();
                    if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') continue;
                    const canMove =
                      scrollDir === 'down' ? el.scrollTop < el.scrollHeight - el.clientHeight - 2 : el.scrollTop > 2;
                    if (!canMove) continue;
                    el.setAttribute('data-ai-scroll-target', '1');
                    return { found: true, beforeTop: el.scrollTop, label: (el.getAttribute('aria-label') || el.id || 'Iframe pane').slice(0, 42) };
                  }
                  return { found: false, beforeTop: 0, label: 'none' };
                },
                { scrollDir: dir }
              )
              .catch(() => ({ found: false, beforeTop: 0, label: 'none' }));

            if (frameScan.found) {
              const fx = Math.max(1, Math.min(vp.width - 1, Math.round(vf.offX + vf.w / 2)));
              const fy = Math.max(1, Math.min(vp.height - 1, Math.round(vf.offY + vf.h / 2)));
              await page.mouse.move(fx, fy, { steps: 1 }).catch(() => {});
              await page.mouse.wheel(0, delta).catch(() => {});
              await timeExecSettle(() => page.waitForTimeout(25).catch(() => {}));
              const fMovedBy = await vf.frame
                .evaluate(
                  ({ beforeTop, scrollDelta }: { beforeTop: number; scrollDelta: number }) => {
                    const el = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                    if (!el) return 0;
                    let diff = Math.round(el.scrollTop - beforeTop);
                    if (Math.abs(diff) < 2) {
                      el.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                      diff = Math.round(el.scrollTop - beforeTop);
                    }
                    el.removeAttribute('data-ai-scroll-target');
                    return diff;
                  },
                  { beforeTop: frameScan.beforeTop, scrollDelta: delta }
                )
                .catch(() => 0);
              if (Math.abs(fMovedBy) >= 2) {
                scrollOutcome = {
                  moved: true,
                  deltaY: fMovedBy,
                  targetType: 'iframe',
                  targetLabel: frameScan.label,
                  x: fx,
                  y: fy,
                };
                break;
              }
            }
          }
        }
      }

      if (!scrollOutcome.moved) {
        scrollOutcome.error = `Scroll ${dir} moved 0px (no scrollable container at ${hintX ?? 'auto'},${hintY ?? 'auto'} had room to scroll ${dir}).`;
      }
    } catch (e: any) {
      console.warn('Scroll error:', e);
      scrollOutcome = {
        moved: false,
        deltaY: 0,
        targetType: 'none',
        error: e?.message || 'Scroll failed',
      };
    }

    const freshState = await runtime.getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    freshState.lastScrollResult = scrollOutcome;
    return freshState;
  });
}

export interface FindTextMatch {
  index: number;
  query: string;
  matchedText: string;
  snippet: string;
  tag: string;
  position: string;
  pct: number;
  heading?: string;
}

export function findText(
  runtime: ChromiumRuntime,
  query: string | string[],
  options?: { skipScreenshot?: boolean; maxMatches?: number }
): Promise<{
  success: boolean;
  changed: boolean;
  matchCount: number;
  matches: FindTextMatch[];
  headings: string[];
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const maxMatches = Math.max(1, Math.min(20, Number(options?.maxMatches || 12)));

    const rawTerms = Array.isArray(query)
      ? query
      : String(query || '').split('|');
    const allQueries = Array.from(
      new Set(
        rawTerms
          .map((t) =>
            String(t || '')
              .replace(/[\u2018\u2019\u02bc]/g, "'")
              .replace(/[\u201c\u201d]/g, '"')
              .replace(/\u00a0/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
          )
          .filter(Boolean)
      )
    );
    const maxTerms = 10;
    const queries = allQueries.slice(0, maxTerms);
    const skippedQueries = allQueries.slice(maxTerms);

    try {
      if (queries.length === 0) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: false,
          changed: false,
          matchCount: 0,
          matches: [],
          headings: [],
          message: 'find_text requires a non-empty text query (supports multiple terms separated by "|", e.g. "box|return|warranty").',
          state,
        };
      }

      const frames = [
        page.mainFrame(),
        ...page
          .frames()
          .filter((f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url()))
          .slice(0, 5),
      ];

      const buckets = new Map<string, Array<Omit<FindTextMatch, 'index'>>>();
      for (const q of queries) buckets.set(q, []);
      const seenSnippets = new Set<string>();
      const seenMatchedTitles = new Set<string>();
      const collectedHeadings: string[] = [];
      const seenHeadings = new Set<string>();

      for (const frame of frames) {
        const isMain = frame === page.mainFrame();
        const evalPromise = frame
          .evaluate(
            ({ qs, limit, includeHeadings }) => {
              const vh = window.innerHeight || 800;
              const vw = window.innerWidth || 1280;
              const docEl = document.scrollingElement || document.documentElement;
              const scrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
              const totalH = Math.max(docEl ? docEl.scrollHeight : 0, document.body ? document.body.scrollHeight : 0, vh);
              const roots: Array<Document | ShadowRoot> = document.body ? [document] : [];

              const perQuery: Record<string, Array<{
                query: string;
                matchedText: string;
                snippet: string;
                tag: string;
                position: string;
                pct: number;
                heading?: string;
                score: number;
              }>> = {};
              const qLowList: string[] = [];
              for (let i = 0; i < qs.length; i++) {
                perQuery[qs[i]] = [];
                qLowList.push(qs[i].toLowerCase());
              }

              const headings: string[] = [];
              const seenHead = new Set<string>();
              const seenMatchKeys = new Set<string>();
              const wordCharRe = /[a-z0-9]/;

              for (let rIdx = 0; rIdx < roots.length; rIdx++) {
                const root = roots[rIdx];
                const all = root.querySelectorAll('*');
                for (let i = 0; i < all.length; i++) {
                  const el = all[i] as HTMLElement;
                  if (el.shadowRoot) roots.push(el.shadowRoot);
                  const tag = el.tagName ? el.tagName.toLowerCase() : '';
                  if (
                    tag === 'html' ||
                    tag === 'body' ||
                    tag === 'head' ||
                    tag === 'script' ||
                    tag === 'style' ||
                    tag === 'noscript' ||
                    tag === 'svg' ||
                    tag === 'path' ||
                    tag === 'meta' ||
                    tag === 'link'
                  ) {
                    continue;
                  }

                  const isHeadingEl = /^h[1-4]$/.test(tag) || el.getAttribute('role') === 'heading';
                  if (includeHeadings && isHeadingEl && headings.length < 15) {
                    if (!el.closest('[aria-hidden="true"], [inert]')) {
                      const hRaw = String(el.textContent || '')
                        .replace(/[\u2018\u2019\u02bc]/g, "'")
                        .replace(/[\u201c\u201d]/g, '"')
                        .replace(/\u00a0/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim();
                      if (hRaw && hRaw.length >= 2 && hRaw.length <= 90) {
                        const hLow = hRaw.toLowerCase();
                        if (!seenHead.has(hLow)) {
                          const hcs = window.getComputedStyle(el);
                          if (hcs.display !== 'none' && hcs.visibility !== 'hidden' && Number(hcs.opacity) > 0) {
                            seenHead.add(hLow);
                            headings.push(hRaw);
                          }
                        }
                      }
                    }
                  }

                  let directText = '';
                  for (let c = 0; c < el.childNodes.length; c++) {
                    if (el.childNodes[c].nodeType === 3) {
                      directText += (el.childNodes[c].textContent || '') + ' ';
                    }
                  }
                  const attrText =
                    el.getAttribute('aria-label') ||
                    el.getAttribute('placeholder') ||
                    el.getAttribute('title') ||
                    (tag === 'img' ? el.getAttribute('alt') || '' : '');
                  const leafFallback = el.children.length === 0 ? el.textContent || '' : '';
                  const rawCandidate = directText.trim() ? directText : attrText || leafFallback;
                  if (!rawCandidate) continue;

                  const candidate = rawCandidate
                    .replace(/[\u2018\u2019\u02bc]/g, "'")
                    .replace(/[\u201c\u201d]/g, '"')
                    .replace(/\u00a0/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                  if (!candidate || candidate.length < 2) continue;

                  const candLow = candidate.toLowerCase();
                  let matchedAny = false;
                  for (let qi = 0; qi < qLowList.length; qi++) {
                    if (candLow.includes(qLowList[qi])) {
                      matchedAny = true;
                      break;
                    }
                  }
                  if (!matchedAny) continue;

                  if (el.closest('[aria-hidden="true"], [inert]')) continue;
                  const cs = window.getComputedStyle(el);
                  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue;

                  const rect = el.getBoundingClientRect();
                  if (rect.width < 2 || rect.height < 2) continue;
                  if (rect.width > vw * 1.5 && rect.height > vh * 1.8) continue;

                  // Build compact contextual snippet from element/parent if direct text is tiny (e.g. a label)
                  let snippetBase = candidate;
                  if (snippetBase.length < 55 && el.parentElement) {
                    const pTag = el.parentElement.tagName.toLowerCase();
                    if (pTag !== 'body' && pTag !== 'html' && pTag !== 'main') {
                      const pText = String(el.parentElement.textContent || '')
                        .replace(/[\u2018\u2019\u02bc]/g, "'")
                        .replace(/[\u201c\u201d]/g, '"')
                        .replace(/\u00a0/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim();
                      if (pText.length >= snippetBase.length && pText.length <= 260) {
                        snippetBase = pText;
                      }
                    }
                  }

                  const absY = Math.max(0, Math.round(rect.top + scrollY));
                  const pct = Math.max(0, Math.min(100, Math.round((absY / Math.max(1, totalH)) * 100)));
                  const inView = rect.bottom > 10 && rect.top < vh - 10 && rect.right > 0 && rect.left < vw;
                  const posLabel = inView ? `in view, ${pct}% down` : `${pct}% down`;

                  // Find nearest preceding/ancestor heading for context
                  let nearestHeading = '';
                  if (isHeadingEl) {
                    nearestHeading = candidate.slice(0, 60);
                  } else {
                    const sec = el.closest('section, article, [role="tabpanel"], [role="dialog"], tr, li');
                    if (sec) {
                      const sh = sec.querySelector('h1, h2, h3, h4, [role="heading"], th');
                      if (sh && sh !== el) {
                        const shText = String(sh.textContent || '').replace(/\s+/g, ' ').trim();
                        if (shText && shText.length <= 60) nearestHeading = shText;
                      }
                    }
                  }

                  const inChrome = Boolean(el.closest('nav, header, footer'));
                  const inCarouselOrAd = Boolean(
                    el.closest(
                      '[id*="sims"], [id*="similar"], [id*="sp_detail"], [id*="carousel"], [data-component-type="sp-sponsored-result"], [class*="sponsored"], [class*="carousel"], [aria-label*="Sponsored" i], aside'
                    )
                  );

                  const roleAttr = el.getAttribute('role') || '';
                  const tagLabel = roleAttr ? roleAttr : tag;

                  for (let qi = 0; qi < qs.length; qi++) {
                    const q = qs[qi];
                    const qLow = qLowList[qi];
                    let bestPos = candLow.indexOf(qLow);
                    if (bestPos === -1) continue;

                    // Prefer a whole-word occurrence inside the same candidate string (e.g. avoid "Red" matching "Redragon" first)
                    let wholeWordHit = false;
                    let wordStartHit = false;
                    let searchFrom = 0;
                    while (searchFrom <= candLow.length - qLow.length) {
                      const idx = candLow.indexOf(qLow, searchFrom);
                      if (idx === -1) break;
                      const beforeOk = idx === 0 || !wordCharRe.test(candLow[idx - 1]);
                      const afterIdx = idx + qLow.length;
                      const afterOk = afterIdx >= candLow.length || !wordCharRe.test(candLow[afterIdx]);
                      if (beforeOk && afterOk) {
                        wholeWordHit = true;
                        wordStartHit = true;
                        bestPos = idx;
                        break;
                      }
                      if (beforeOk && !wordStartHit) {
                        wordStartHit = true;
                        bestPos = idx;
                      }
                      searchFrom = idx + 1;
                    }

                    const snipLow = snippetBase.toLowerCase();
                    const sPos = snipLow.indexOf(qLow);
                    let snippet = snippetBase;
                    if (snippet.length > 170) {
                      const start = Math.max(0, (sPos >= 0 ? sPos : 0) - 55);
                      const end = Math.min(snippet.length, start + 170);
                      snippet = `${start > 0 ? '…' : ''}${snippet.slice(start, end).trim()}${end < snippet.length ? '…' : ''}`;
                    }

                    const normCandKey = candidate.toLowerCase().replace(/^product:\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 50);
                    const dedupeKey = `${qLow}|${normCandKey || snippet.toLowerCase().slice(0, 60)}`;
                    if (seenMatchKeys.has(dedupeKey)) continue;
                    seenMatchKeys.add(dedupeKey);

                    let score = 0;
                    if (candLow === qLow) score += 110;
                    else if (wholeWordHit) score += 78;
                    else if (wordStartHit) score += qLow.length <= 4 ? 5 : 28;
                    else score += 8;

                    if (isHeadingEl) score += 50;
                    else if (
                      tag === 'button' ||
                      tag === 'a' ||
                      tag === 'summary' ||
                      tag === 'th' ||
                      tag === 'dt' ||
                      tag === 'label' ||
                      tag === 'img' ||
                      roleAttr === 'radio' ||
                      roleAttr === 'option' ||
                      roleAttr === 'tab'
                    ) {
                      score += 30;
                    } else if (tag === 'tr' || tag === 'li' || tag === 'td' || tag === 'dd' || tag === 'p') {
                      score += 18;
                    }
                    if (candidate.length <= 80) score += 12;
                    if (pct <= 25 && !inChrome && !inCarouselOrAd) score += 16;
                    if (inChrome) score -= 45;
                    if (inCarouselOrAd) score -= 35;

                    const list = perQuery[q];
                    if (list.length < limit * 2) {
                      list.push({
                        query: q,
                        matchedText: candidate.slice(0, 80),
                        snippet,
                        tag: tagLabel,
                        position: posLabel,
                        pct,
                        ...(nearestHeading ? { heading: nearestHeading } : {}),
                        score,
                      });
                    }
                  }
                }
              }

              for (let qi = 0; qi < qs.length; qi++) {
                perQuery[qs[qi]].sort((a, b) => b.score - a.score || a.pct - b.pct);
                perQuery[qs[qi]] = perQuery[qs[qi]].slice(0, limit);
              }
              return { perQuery, headings };
            },
            { qs: queries, limit: maxMatches, includeHeadings: isMain }
          )
          .catch(() => null);

        const res = isMain
          ? await evalPromise
          : await Promise.race([evalPromise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 120))]);

        if (res) {
          for (const h of res.headings || []) {
            const hl = h.toLowerCase();
            if (!seenHeadings.has(hl) && collectedHeadings.length < 15) {
              seenHeadings.add(hl);
              collectedHeadings.push(h);
            }
          }
          for (const q of queries) {
            const bucket = buckets.get(q)!;
            for (const m of res.perQuery?.[q] || []) {
              const titleKey = m.matchedText
                .toLowerCase()
                .replace(/^product:\s*/, '')
                .replace(/[^a-z0-9]+/g, ' ')
                .trim()
                .slice(0, 50);
              const sk = m.snippet
                .toLowerCase()
                .replace(/^…/, '')
                .replace(/^product:\s*/, '')
                .replace(/[^a-z0-9]+/g, ' ')
                .trim()
                .slice(0, 55);
              if ((titleKey && seenMatchedTitles.has(titleKey)) || (sk && seenSnippets.has(sk))) continue;
              if (titleKey) seenMatchedTitles.add(titleKey);
              if (sk) seenSnippets.add(sk);
              bucket.push({
                query: m.query,
                matchedText: m.matchedText,
                snippet: m.snippet,
                tag: m.tag,
                position: m.position,
                pct: m.pct,
                ...(m.heading ? { heading: m.heading } : {}),
              });
            }
          }
        }
      }

      // Interleave results across multiple queries so one common term never crowds out the others
      const merged: FindTextMatch[] = [];
      let round = 0;
      while (merged.length < maxMatches) {
        let addedInRound = false;
        for (const q of queries) {
          const list = buckets.get(q) || [];
          if (round < list.length && merged.length < maxMatches) {
            merged.push({ index: merged.length + 1, ...list[round] });
            addedInRound = true;
          }
        }
        if (!addedInRound) break;
        round += 1;
      }

      const zeroMatchTerms = queries.filter((q) => (buckets.get(q) || []).length === 0);
      const state = await runtime.getStateUnsafe(stateOpts);

      const queryLabel = queries.join('|');
      const skippedNote =
        skippedQueries.length > 0
          ? `\n(Note: searched first ${maxTerms} terms; skipped: ${skippedQueries.join(', ')})`
          : '';
      if (merged.length === 0) {
        const headingLine =
          collectedHeadings.length > 0
            ? `\nAvailable page headings: ${collectedHeadings.map((h) => `# ${h}`).join(' | ')}`
            : '';
        return {
          success: true,
          changed: false,
          matchCount: 0,
          matches: [],
          headings: collectedHeadings,
          message: `find_text("${queryLabel}") found 0 matches on this page.${skippedNote}${headingLine}`,
          state,
        };
      }

      const zeroLine =
        zeroMatchTerms.length > 0
          ? `\nNo matches for: ${zeroMatchTerms.map((t) => `"${t}"`).join(', ')}`
          : '';
      const lines = merged.map((m) => {
        const secPart = m.heading && m.heading.toLowerCase() !== m.matchedText.toLowerCase() ? `, under "${m.heading}"` : '';
        return `[${m.index}] (${m.position}, <${m.tag}>${secPart}) match="${m.matchedText}" — ${m.snippet}`;
      });
      const message =
        `find_text("${queryLabel}") found ${merged.length} match(es):\n` +
        lines.join('\n') +
        zeroLine +
        skippedNote +
        `\n(Read directly above if sufficient, save key facts to agent_memory.add_info, or call scroll_to_text("...") to jump & interact.)`;

      return {
        success: true,
        changed: true,
        matchCount: merged.length,
        matches: merged,
        headings: collectedHeadings,
        message,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: false,
        changed: false,
        matchCount: 0,
        matches: [],
        headings: [],
        message: `find_text error: ${err.message}`,
        state,
      };
    }
  });
}

export function scrollToText(
  runtime: ChromiumRuntime,
  query: string,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; moved: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const cleanQuery = String(query || '')
      .replace(/[\u2018\u2019\u02bc]/g, "'")
      .replace(/[\u201c\u201d]/g, '"')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    try {
      if (!cleanQuery) {
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: false, moved: false, message: 'scroll_to_text requires a non-empty text query.', state };
      }

      const frames = [
        page.mainFrame(),
        ...page
          .frames()
          .filter((f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url()))
          .slice(0, 5),
      ];
      let scrolledMatch: { matchedText: string; tag: string; inViewBefore: boolean; movedPx: number } | null = null;
      const fallbackHeadings: string[] = [];

      for (const frame of frames) {
        const isMain = frame === page.mainFrame();
        const evalPromise = frame
          .evaluate(
            ({ qRaw, collectHeadings }) => {
              const q = qRaw.toLowerCase();
              const vh = window.innerHeight || 800;
              const vw = window.innerWidth || 1280;
              const roots: Array<Document | ShadowRoot> = document.body ? [document] : [];
              let bestEl: HTMLElement | null = null;
              let bestScore = -1;
              let bestText = '';
              let bestInView = false;
              const headings: string[] = [];
              const seenHead = new Set<string>();

              for (let rIdx = 0; rIdx < roots.length; rIdx++) {
                const root = roots[rIdx];
                const all = root.querySelectorAll('*');
                for (let i = 0; i < all.length; i++) {
                  const el = all[i] as HTMLElement;
                  if (el.shadowRoot) roots.push(el.shadowRoot);
                  const tag = el.tagName ? el.tagName.toLowerCase() : '';
                  if (tag === 'html' || tag === 'body' || tag === 'head' || tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg' || tag === 'path') {
                    continue;
                  }

                  const isHeadingEl = /^h[1-4]$/.test(tag) || el.getAttribute('role') === 'heading';
                  if (collectHeadings && isHeadingEl && headings.length < 12) {
                    if (!el.closest('[aria-hidden="true"], [inert]')) {
                      const hRaw = String(el.textContent || '')
                        .replace(/[\u2018\u2019\u02bc]/g, "'")
                        .replace(/[\u201c\u201d]/g, '"')
                        .replace(/\u00a0/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim();
                      if (hRaw && hRaw.length >= 2 && hRaw.length <= 80) {
                        const hl = hRaw.toLowerCase();
                        if (!seenHead.has(hl)) {
                          const hcs = window.getComputedStyle(el);
                          if (hcs.display !== 'none' && hcs.visibility !== 'hidden' && Number(hcs.opacity) > 0) {
                            seenHead.add(hl);
                            headings.push(hRaw);
                          }
                        }
                      }
                    }
                  }

                  let directText = '';
                  for (let c = 0; c < el.childNodes.length; c++) {
                    if (el.childNodes[c].nodeType === 3) {
                      directText += el.childNodes[c].textContent || '';
                    }
                  }
                  const attrText =
                    el.getAttribute('aria-label') ||
                    el.getAttribute('placeholder') ||
                    el.getAttribute('title') ||
                    '';
                  const leafFallback = el.children.length === 0 ? el.textContent || '' : '';
                  const rawCandidate = directText.trim() ? directText : attrText || leafFallback;
                  if (!rawCandidate) continue;
                  const candidateRaw = rawCandidate
                    .replace(/[\u2018\u2019\u02bc]/g, "'")
                    .replace(/[\u201c\u201d]/g, '"')
                    .replace(/\u00a0/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                  if (!candidateRaw || candidateRaw.length > 320) continue;

                  const norm = candidateRaw.toLowerCase();
                  if (!norm.includes(q)) continue;

                  if (el.closest('[aria-hidden="true"], [inert]')) continue;
                  const cs = window.getComputedStyle(el);
                  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue;

                  const rect = el.getBoundingClientRect();
                  if (rect.width < 2 || rect.height < 2) continue;
                  if (rect.width > vw * 1.5 && rect.height > vh * 1.5) continue;

                  let score = 0;
                  if (norm === q) score += 100;
                  else if (norm.startsWith(q) || norm.includes(' ' + q + ' ') || norm.includes(' ' + q)) score += 65;
                  else score += 35;

                  if (/^h[1-6]$/.test(tag) || el.getAttribute('role') === 'heading') score += 45;
                  else if (tag === 'button' || tag === 'a' || tag === 'label' || tag === 'summary' || tag === 'input') score += 20;

                  const inView = rect.bottom > 10 && rect.top < vh - 10 && rect.right > 0 && rect.left < vw;
                  // Prefer matches that are off-screen below/above so scrolling actually advances the view when e.g. a top nav link shares the label
                  if (!inView) score += 35;
                  if (inView && el.closest('nav, header')) score -= 25;

                  score += Math.max(0, 20 - Math.round((norm.length - q.length) / 5));

                  if (score > bestScore) {
                    bestScore = score;
                    bestEl = el;
                    bestText = candidateRaw.slice(0, 80);
                    bestInView = inView;
                  }
                }
              }

              if (!bestEl) return { match: null, headings };
              const beforeRect = bestEl.getBoundingClientRect();
              const beforeWinY = Math.round(window.scrollY || document.documentElement?.scrollTop || 0);
              bestEl.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
              const afterRect = bestEl.getBoundingClientRect();
              const afterWinY = Math.round(window.scrollY || document.documentElement?.scrollTop || 0);
              const movedPx = Math.max(Math.abs(afterWinY - beforeWinY), Math.round(Math.abs(afterRect.top - beforeRect.top)));
              return { match: { matchedText: bestText, tag: bestEl.tagName.toLowerCase(), inViewBefore: bestInView, movedPx }, headings };
            },
            { qRaw: cleanQuery, collectHeadings: isMain }
          )
          .catch(() => null);

        const res = isMain
          ? await evalPromise
          : await Promise.race([evalPromise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 90))]);

        if (res) {
          if (isMain && Array.isArray(res.headings)) {
            fallbackHeadings.push(...res.headings);
          }
          if (res.match) {
            scrolledMatch = res.match;
            break;
          }
        }
      }

      if (!scrolledMatch) {
        const state = await runtime.getStateUnsafe(stateOpts);
        const hint =
          fallbackHeadings.length > 0
            ? ` Try find_text("term1|term2") or use a heading: ${fallbackHeadings.map((h) => `# ${h}`).join(' | ')}`
            : ' Try find_text("term1|term2") with shorter keywords.';
        return { success: false, moved: false, message: `Text "${cleanQuery}" was not found on the current page.${hint}`, state };
      }

      await timeExecSettle(() => page.waitForTimeout(30).catch(() => {}));
      const state = await runtime.getStateUnsafe(stateOpts);
      const actuallyMoved = scrolledMatch.movedPx >= 15 || !scrolledMatch.inViewBefore;
      if (!actuallyMoved) {
        return {
          success: false,
          moved: false,
          message: `Text "${scrolledMatch.matchedText}" is already centered in the current viewport (moved 0px). Use scroll("down") to view more results below.`,
          state,
        };
      }
      return {
        success: true,
        moved: true,
        message: `Scrolled to "${scrolledMatch.matchedText}" (<${scrolledMatch.tag}>, moved ${scrolledMatch.movedPx}px)`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, moved: false, message: `scroll_to_text error: ${err.message}`, state };
    }
  });
}

export function smartWait(
  runtime: ChromiumRuntime,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; changed: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };

    const MAX_WAIT_MS = 2400;
    const IDLE_DEAD_MS = 560;
    const SETTLE_QUIET_MS = 110;
    const POLL_MS = 80;

    const startAt = Date.now();
    let changed = false;
    let reason = 'Page remained static while waiting';

    await timeExecSettle(async () => {
      try {
        const preUrl = page.url();
        const initialPagesCount = (runtime.context?.pages() || []).length;
        const preDomSig = await readQuickDomSig(page);

        while (Date.now() - startAt < MAX_WAIT_MS) {
          await new Promise((r) => setTimeout(r, POLL_MS));
          if (page.isClosed()) break;

          const pagesNow = (runtime.context?.pages() || []).length;
          if (pagesNow > initialPagesCount || page.url() !== preUrl) {
            await waitForDomReady(page, 450).catch(() => {});
            changed = true;
            reason = `Page updated (URL/tab transition after ${Date.now() - startAt}ms)`;
            break;
          }

          const sigNow = await readQuickDomSig(page);
          if (sigNow && sigNow !== preDomSig) {
            // Brief quiet window to let burst renders settle before capturing AXT
            await new Promise((r) => setTimeout(r, SETTLE_QUIET_MS));
            changed = true;
            reason = `DOM content updated after ${Date.now() - startAt}ms`;
            break;
          }

          const elapsed = Date.now() - startAt;
          if (elapsed >= IDLE_DEAD_MS) {
            const now = Date.now();
            const reqMap = runtime.pageInFlightRequests.get(page);
            let recentInFlight = 0;
            if (reqMap) {
              for (const [req, ts] of reqMap.entries()) {
                if (now - ts > 6000) reqMap.delete(req);
                else recentInFlight++;
              }
            }

            const pageBusy = await page
              .evaluate(() => {
                if (document.readyState !== 'complete') return true;
                const busy = document.querySelector('[aria-busy="true"], [role="progressbar"]');
                if (!busy) return false;
                const r = (busy as HTMLElement).getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
              .catch(() => false);

            if (!pageBusy && recentInFlight === 0) {
              changed = false;
              reason = `Page idle for ${elapsed}ms with no active network requests or DOM changes`;
              break;
            }
          }
        }

        if (!changed && !page.isClosed()) {
          const finalSig = await readQuickDomSig(page);
          if (page.url() !== preUrl || (finalSig && finalSig !== preDomSig)) {
            changed = true;
            reason = `Page updated near end of wait (${Date.now() - startAt}ms)`;
          } else {
            reason = `Waited ${Date.now() - startAt}ms up to server cap; page remained unchanged`;
          }
        }
      } catch (err: any) {
        reason = `Wait interrupted: ${err?.message || err}`;
      }
    });

    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: true, changed, message: reason, state };
  });
}
