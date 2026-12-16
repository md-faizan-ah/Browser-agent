import type { UiProfile, UiRenderingMode, UiCapability } from '../src/types/browser.ts';
import type { AxTargetEntry } from './types.ts';

export interface UiClassifierSignals {
  canvasCount?: number;
  maxCanvasArea?: number;
  maxCanvasRect?: { x: number; y: number; width: number; height: number } | null;
  canvasCursor?: string;
  largeSvgChartCount?: number;
  gridRoleCount?: number;
  formulaNameHints?: number;
  largestContentEditableArea?: number;
  contentEditableCount?: number;
  blockEditorHints?: number;
  saasViewHints?: number;
  portalOverlayHints?: number;
  sidebarSplitDetected?: boolean;
  richToolbarHints?: number;
  drawingToolHints?: number;
  zoomPercentHints?: number;
  filterControlHints?: number;
}

export function classifyUiProfile(params: {
  signals: UiClassifierSignals;
  viewport: { width: number; height: number };
  hasCanvas: boolean;
  hasWorkspaceCanvas: boolean;
  axTargetMap: ReadonlyMap<string, AxTargetEntry>;
  firstModalElId?: string;
  firstSidebarElId?: string;
}): UiProfile {
  const { signals: sig, viewport: vp, hasCanvas, hasWorkspaceCanvas, axTargetMap, firstModalElId, firstSidebarElId } = params;

  const bestCanvasRect: { x: number; y: number; width: number; height: number } | undefined = sig.maxCanvasRect || undefined;
  const bestCanvasArea = Number(sig.maxCanvasArea || 0);
  const bestCanvasCursor = String(sig.canvasCursor || '');
  const totalCanvasCount = Number(sig.canvasCount || 0);
  const totalLargeSvgCharts = Number(sig.largeSvgChartCount || 0);
  const totalGridRoles = Number(sig.gridRoleCount || 0);
  const totalFormulaHints = Number(sig.formulaNameHints || 0);
  const maxContentEditableArea = Number(sig.largestContentEditableArea || 0);
  const totalEditableCount = Number(sig.contentEditableCount || 0);
  const totalBlockEditorHints = Number(sig.blockEditorHints || 0);
  const totalSaasViewHints = Number(sig.saasViewHints || 0);
  const totalPortalOverlays = Number(sig.portalOverlayHints || 0);
  const sidebarSplitDetected = Boolean(sig.sidebarSplitDetected);
  const totalRichToolbar = Number(sig.richToolbarHints || 0);
  const totalDrawingTools = Number(sig.drawingToolHints || 0);
  const totalZoomHints = Number(sig.zoomPercentHints || 0);
  const totalFilterHints = Number(sig.filterControlHints || 0);

  const anchors: UiProfile['anchors'] = {};
  if (bestCanvasRect) anchors.mainCanvasRect = bestCanvasRect;
  let largestCanvasEntryArea = 0;
  for (const [elId, entry] of axTargetMap.entries()) {
    if (entry.role === 'canvas') {
      if (!anchors.mainCanvasEl || bestCanvasArea >= largestCanvasEntryArea) {
        anchors.mainCanvasEl = elId;
        largestCanvasEntryArea = bestCanvasArea;
      }
      continue;
    }
    const nLow = `${entry.name || ''} ${entry.value || ''}`.toLowerCase();
    const nameLowOnly = (entry.name || '').toLowerCase();
    const valTrimmed = (entry.value || '').trim();
    if (
      !anchors.nameBoxEl &&
      (entry.role === 'textbox' || entry.role === 'combobox') &&
      !/\b(?:filter|quarter|period|search|date|year)\b/i.test(nameLowOnly) &&
      (/\b(?:name\s*box|cell\s*ref|go\s*to\s*cell)\b/i.test(nameLowOnly) ||
        (/^[A-Z]{1,3}[1-9][0-9]{0,4}(?::[A-Z]{1,3}[1-9][0-9]{0,4})?$/.test(valTrimmed) &&
          !/^(?:Q[1-4]|H[12]|S[1-4]|V[1-9]|M[1-9]|FY\d+)$/i.test(valTrimmed) &&
          (entry.fallbackPoint?.y || 999) < 260 &&
          (totalGridRoles >= 1 || totalFormulaHints >= 1)))
    ) {
      anchors.nameBoxEl = elId;
    } else if (
      !anchors.formulaBarEl &&
      (entry.role === 'textbox' || entry.role === 'combobox') &&
      /\b(?:formula\s*bar|formula\s*input|\bfx\b)\b/i.test(nLow)
    ) {
      anchors.formulaBarEl = elId;
    } else if (
      !anchors.editorEl &&
      entry.role === 'textbox' &&
      (maxContentEditableArea >= 20000 || totalBlockEditorHints >= 1) &&
      (entry.fallbackPoint?.y || 0) > 70
    ) {
      anchors.editorEl = elId;
    }
  }

  // Track first sidebar & floating overlay anchor internally from resolved entries
  if (firstModalElId) anchors.activeOverlayEl = firstModalElId;
  if (firstSidebarElId) anchors.sidebarEl = firstSidebarElId;

  const vpArea = Math.max(1, vp.width * vp.height);
  const detectedSignals: string[] = [];
  if (totalGridRoles > 0) detectedSignals.push(`grid_roles=${totalGridRoles}`);
  if (totalFormulaHints > 0) detectedSignals.push(`formula_hints=${totalFormulaHints}`);
  if (totalBlockEditorHints > 0) detectedSignals.push(`block_editor=${totalBlockEditorHints}`);
  if (totalSaasViewHints > 0) detectedSignals.push(`saas_views=${totalSaasViewHints}`);
  if (sidebarSplitDetected) detectedSignals.push('sidebar_split=1');
  if (totalPortalOverlays > 0) detectedSignals.push(`portal_overlays=${totalPortalOverlays}`);
  if (maxContentEditableArea >= 12000) detectedSignals.push(`rich_editor_area=${maxContentEditableArea}`);
  if (totalRichToolbar > 0) detectedSignals.push(`rich_toolbar=${totalRichToolbar}`);
  if (bestCanvasArea > 0) detectedSignals.push(`canvas=${totalCanvasCount}(max=${bestCanvasArea}px2)`);
  if (totalDrawingTools > 0) detectedSignals.push(`draw_tools=${totalDrawingTools}`);
  if (totalZoomHints > 0) detectedSignals.push(`zoom_ctrl=${totalZoomHints}`);
  if (totalLargeSvgCharts > 0) detectedSignals.push(`svg_charts=${totalLargeSvgCharts}`);
  if (totalFilterHints > 0) detectedSignals.push(`filters=${totalFilterHints}`);

  let mode: UiRenderingMode = 'STANDARD_DOM';
  let confidence: 'high' | 'medium' = 'high';
  const capabilities: UiCapability[] = ['VTR_ENGINE'];

  const looksLikeTrueSpreadsheet =
    totalFormulaHints >= 1 ||
    Boolean(anchors.nameBoxEl) ||
    Boolean(anchors.formulaBarEl) ||
    (hasWorkspaceCanvas && (totalCanvasCount === 1 || totalGridRoles >= 1)) ||
    (totalGridRoles >= 6 && totalBlockEditorHints === 0 && totalSaasViewHints < 3);

  const isSpreadsheetSignal =
    looksLikeTrueSpreadsheet &&
    (totalGridRoles >= 3 ||
      (totalFormulaHints >= 1 && (totalGridRoles >= 1 || (hasWorkspaceCanvas && (totalCanvasCount === 1 || Boolean(anchors.formulaBarEl))))) ||
      Boolean(anchors.nameBoxEl && (hasWorkspaceCanvas || totalGridRoles >= 1)) ||
      Boolean(anchors.formulaBarEl && (hasWorkspaceCanvas || totalGridRoles >= 1)));

  const isClassicToolbarDoc = totalRichToolbar >= 4 && totalSaasViewHints < 2 && !sidebarSplitDetected;

  const isSaasWorkspaceSignal =
    !isSpreadsheetSignal &&
    !isClassicToolbarDoc &&
    (totalBlockEditorHints >= 2 ||
      (totalBlockEditorHints >= 1 && (totalSaasViewHints >= 1 || sidebarSplitDetected || totalPortalOverlays > 0)) ||
      (totalSaasViewHints >= 3 && (sidebarSplitDetected || totalEditableCount >= 1 || totalGridRoles >= 1 || totalPortalOverlays > 0)) ||
      (sidebarSplitDetected && totalEditableCount >= 2 && totalRichToolbar < 3));

  const isRichDocSignal =
    !isSpreadsheetSignal &&
    !isSaasWorkspaceSignal &&
    (maxContentEditableArea >= 38000 ||
      (totalRichToolbar >= 3 && (maxContentEditableArea >= 8000 || hasWorkspaceCanvas)));

  const isSpatialCanvasSignal =
    !isSpreadsheetSignal &&
    !isSaasWorkspaceSignal &&
    !isRichDocSignal &&
    hasWorkspaceCanvas &&
    (totalDrawingTools >= 2 ||
      bestCanvasCursor === 'crosshair' ||
      bestCanvasCursor === 'grab' ||
      (bestCanvasArea >= vpArea * 0.35 && totalZoomHints >= 1 && totalLargeSvgCharts === 0) ||
      bestCanvasArea >= vpArea * 0.55);

  const isDataVizSignal =
    !isSpreadsheetSignal &&
    !isSaasWorkspaceSignal &&
    !isRichDocSignal &&
    !isSpatialCanvasSignal &&
    (totalLargeSvgCharts >= 1 ||
      bestCanvasArea >= 35000 ||
      (totalCanvasCount >= 2 && bestCanvasArea >= 15000));

  if (isSpreadsheetSignal) {
    mode = 'GRID_SPREADSHEET';
    capabilities.push('GRID_CLIPBOARD', 'MACRO');
    if (hasCanvas) capabilities.push('CANVAS_VISUAL');
  } else if (isSaasWorkspaceSignal) {
    mode = 'SAAS_WORKSPACE';
    capabilities.push('BLOCK_EDITOR', 'DOC_CLIPBOARD', 'MACRO');
    if (totalPortalOverlays > 0) capabilities.push('PORTAL_OVERLAY');
    if (hasCanvas) capabilities.push('CANVAS_VISUAL');
  } else if (isRichDocSignal) {
    mode = 'RICH_TEXT_EDITOR';
    capabilities.push('DOC_CLIPBOARD', 'MACRO');
    if (hasCanvas) capabilities.push('CANVAS_VISUAL');
  } else if (isSpatialCanvasSignal) {
    mode = 'SPATIAL_CANVAS_WORKSPACE';
    capabilities.push('CANVAS_VISUAL', 'SVG_CLIPBOARD', 'MACRO');
  } else if (isDataVizSignal) {
    mode = 'DATA_VIZ_CANVAS';
    capabilities.push('CANVAS_VISUAL');
    if (totalFilterHints === 0 && totalLargeSvgCharts === 0 && bestCanvasArea < 120000) {
      confidence = 'medium';
    }
  }

  if (totalPortalOverlays > 0 && !capabilities.includes('PORTAL_OVERLAY')) {
    capabilities.push('PORTAL_OVERLAY');
  }

  return {
    mode,
    confidence,
    signals: detectedSignals,
    capabilities,
    ...(totalPortalOverlays > 0 ? { activeOverlayCount: totalPortalOverlays } : {}),
    anchors,
  };
}
