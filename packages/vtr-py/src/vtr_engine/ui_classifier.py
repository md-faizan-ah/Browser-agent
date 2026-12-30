from __future__ import annotations

import re
from typing import Any, Dict, List, Mapping, Optional

from .types import UiProfile, VtrTarget

_NON_NAMEBOX_RE = re.compile(r"\b(?:filter|quarter|period|search|date|year)\b", re.IGNORECASE)
_NAMEBOX_RE = re.compile(r"\b(?:name\s*box|cell\s*ref|go\s*to\s*cell)\b", re.IGNORECASE)
_CELL_REF_RE = re.compile(r"^[A-Z]{1,3}[1-9][0-9]{0,4}(?::[A-Z]{1,3}[1-9][0-9]{0,4})?$")
_NON_CELL_PERIOD_RE = re.compile(r"^(?:Q[1-4]|H[12]|S[1-4]|V[1-9]|M[1-9]|FY\d+)$", re.IGNORECASE)
_FORMULA_BAR_RE = re.compile(r"\b(?:formula\s*bar|formula\s*input|\bfx\b)\b", re.IGNORECASE)


def classify_ui_profile(
    *,
    signals: Mapping[str, Any],
    viewport: Mapping[str, int],
    has_canvas: bool,
    has_workspace_canvas: bool,
    targets: Mapping[str, VtrTarget],
    first_modal_el_id: Optional[str] = None,
    first_sidebar_el_id: Optional[str] = None,
) -> UiProfile:
    best_canvas_rect = signals.get("maxCanvasRect") or None
    best_canvas_area = int(signals.get("maxCanvasArea") or 0)
    best_canvas_cursor = str(signals.get("canvasCursor") or "")
    total_canvas_count = int(signals.get("canvasCount") or 0)
    total_large_svg_charts = int(signals.get("largeSvgChartCount") or 0)
    total_grid_roles = int(signals.get("gridRoleCount") or 0)
    total_formula_hints = int(signals.get("formulaNameHints") or 0)
    max_content_editable_area = int(signals.get("largestContentEditableArea") or 0)
    total_editable_count = int(signals.get("contentEditableCount") or 0)
    total_block_editor_hints = int(signals.get("blockEditorHints") or 0)
    total_saas_view_hints = int(signals.get("saasViewHints") or 0)
    total_portal_overlays = int(signals.get("portalOverlayHints") or 0)
    sidebar_split_detected = bool(signals.get("sidebarSplitDetected"))
    total_rich_toolbar = int(signals.get("richToolbarHints") or 0)
    total_drawing_tools = int(signals.get("drawingToolHints") or 0)
    total_zoom_hints = int(signals.get("zoomPercentHints") or 0)
    total_filter_hints = int(signals.get("filterControlHints") or 0)

    anchors: Dict[str, Any] = {}
    if best_canvas_rect:
        anchors["mainCanvasRect"] = best_canvas_rect

    largest_canvas_entry_area = 0
    for el_id, entry in targets.items():
        if entry.role == "canvas":
            if "mainCanvasEl" not in anchors or best_canvas_area >= largest_canvas_entry_area:
                anchors["mainCanvasEl"] = el_id
                largest_canvas_entry_area = best_canvas_area
            continue
        name_low_only = (entry.name or "").lower()
        n_low = f"{entry.name or ''} {entry.value or ''}".lower()
        val_trimmed = (entry.value or "").strip()
        fallback_y = float(entry.fallback_point.get("y", 999) if entry.fallback_point else 999)

        if (
            "nameBoxEl" not in anchors
            and entry.role in ("textbox", "combobox")
            and not _NON_NAMEBOX_RE.search(name_low_only)
            and (
                _NAMEBOX_RE.search(name_low_only)
                or (
                    bool(_CELL_REF_RE.match(val_trimmed))
                    and not _NON_CELL_PERIOD_RE.match(val_trimmed)
                    and fallback_y < 260
                    and (total_grid_roles >= 1 or total_formula_hints >= 1)
                )
            )
        ):
            anchors["nameBoxEl"] = el_id
        elif (
            "formulaBarEl" not in anchors
            and entry.role in ("textbox", "combobox")
            and _FORMULA_BAR_RE.search(n_low)
        ):
            anchors["formulaBarEl"] = el_id
        elif (
            "editorEl" not in anchors
            and entry.role == "textbox"
            and (max_content_editable_area >= 20000 or total_block_editor_hints >= 1)
            and fallback_y > 70
        ):
            anchors["editorEl"] = el_id

    if first_modal_el_id:
        anchors["activeOverlayEl"] = first_modal_el_id
    if first_sidebar_el_id:
        anchors["sidebarEl"] = first_sidebar_el_id

    vp_area = max(1, int(viewport.get("width", 1280)) * int(viewport.get("height", 800)))
    detected_signals: List[str] = []
    if total_grid_roles > 0:
        detected_signals.append(f"grid_roles={total_grid_roles}")
    if total_formula_hints > 0:
        detected_signals.append(f"formula_hints={total_formula_hints}")
    if total_block_editor_hints > 0:
        detected_signals.append(f"block_editor={total_block_editor_hints}")
    if total_saas_view_hints > 0:
        detected_signals.append(f"saas_views={total_saas_view_hints}")
    if sidebar_split_detected:
        detected_signals.append("sidebar_split=1")
    if total_portal_overlays > 0:
        detected_signals.append(f"portal_overlays={total_portal_overlays}")
    if max_content_editable_area >= 12000:
        detected_signals.append(f"rich_editor_area={max_content_editable_area}")
    if total_rich_toolbar > 0:
        detected_signals.append(f"rich_toolbar={total_rich_toolbar}")
    if best_canvas_area > 0:
        detected_signals.append(f"canvas={total_canvas_count}(max={best_canvas_area}px2)")
    if total_drawing_tools > 0:
        detected_signals.append(f"draw_tools={total_drawing_tools}")
    if total_zoom_hints > 0:
        detected_signals.append(f"zoom_ctrl={total_zoom_hints}")
    if total_large_svg_charts > 0:
        detected_signals.append(f"svg_charts={total_large_svg_charts}")
    if total_filter_hints > 0:
        detected_signals.append(f"filters={total_filter_hints}")

    mode = "STANDARD_DOM"
    confidence = "high"
    capabilities: List[str] = ["VTR_ENGINE"]

    has_spreadsheet_chrome = (
        total_formula_hints >= 1 or "nameBoxEl" in anchors or "formulaBarEl" in anchors
    )
    is_spreadsheet = has_spreadsheet_chrome and (
        total_grid_roles >= 1
        or (
            has_workspace_canvas
            and (total_canvas_count == 1 or "formulaBarEl" in anchors or "nameBoxEl" in anchors)
        )
    )
    is_classic_toolbar_doc = (
        total_rich_toolbar >= 4 and total_saas_view_hints < 2 and not sidebar_split_detected
    )
    is_saas_workspace = (
        not is_spreadsheet
        and not is_classic_toolbar_doc
        and (
            total_block_editor_hints >= 2
            or (
                total_block_editor_hints >= 1
                and (total_saas_view_hints >= 1 or sidebar_split_detected or total_portal_overlays > 0)
            )
            or (
                total_saas_view_hints >= 3
                and (
                    sidebar_split_detected
                    or total_editable_count >= 1
                    or total_grid_roles >= 1
                    or total_portal_overlays > 0
                )
            )
            or (sidebar_split_detected and total_editable_count >= 2 and total_rich_toolbar < 3)
        )
    )
    is_rich_doc = (
        not is_spreadsheet
        and not is_saas_workspace
        and (
            max_content_editable_area >= 38000
            or (total_rich_toolbar >= 3 and (max_content_editable_area >= 8000 or has_workspace_canvas))
        )
    )
    is_spatial_canvas = (
        not is_spreadsheet
        and not is_saas_workspace
        and not is_rich_doc
        and has_workspace_canvas
        and (
            total_drawing_tools >= 2
            or best_canvas_cursor in ("crosshair", "grab")
            or (best_canvas_area >= vp_area * 0.35 and total_zoom_hints >= 1 and total_large_svg_charts == 0)
            or best_canvas_area >= vp_area * 0.55
        )
    )
    is_data_viz = (
        not is_spreadsheet
        and not is_saas_workspace
        and not is_rich_doc
        and not is_spatial_canvas
        and (
            total_large_svg_charts >= 1
            or best_canvas_area >= 35000
            or (total_canvas_count >= 2 and best_canvas_area >= 15000)
        )
    )

    if is_spreadsheet:
        mode = "GRID_SPREADSHEET"
        capabilities.extend(["GRID_CLIPBOARD", "MACRO"])
        if has_canvas:
            capabilities.append("CANVAS_VISUAL")
    elif is_saas_workspace:
        mode = "SAAS_WORKSPACE"
        capabilities.extend(["BLOCK_EDITOR", "DOC_CLIPBOARD", "MACRO"])
        if total_portal_overlays > 0:
            capabilities.append("PORTAL_OVERLAY")
        if has_canvas:
            capabilities.append("CANVAS_VISUAL")
    elif is_rich_doc:
        mode = "RICH_TEXT_EDITOR"
        capabilities.extend(["DOC_CLIPBOARD", "MACRO"])
        if has_canvas:
            capabilities.append("CANVAS_VISUAL")
    elif is_spatial_canvas:
        mode = "SPATIAL_CANVAS_WORKSPACE"
        capabilities.extend(["CANVAS_VISUAL", "SVG_CLIPBOARD", "MACRO"])
    elif is_data_viz:
        mode = "DATA_VIZ_CANVAS"
        capabilities.append("CANVAS_VISUAL")
        if total_filter_hints == 0 and total_large_svg_charts == 0 and best_canvas_area < 120000:
            confidence = "medium"

    if total_portal_overlays > 0 and "PORTAL_OVERLAY" not in capabilities:
        capabilities.append("PORTAL_OVERLAY")

    return UiProfile(
        mode=mode,
        confidence=confidence,
        signals=detected_signals,
        capabilities=capabilities,
        active_overlay_count=total_portal_overlays if total_portal_overlays > 0 else None,
        anchors=anchors,
    )
