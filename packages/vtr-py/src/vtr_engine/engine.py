from __future__ import annotations

import asyncio
import inspect
import re
import time
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple, Union

from .composer import ComposerState, append_frame_entries, resolve_budgets
from .frame_prober import (
    eval_vtr_frame_async,
    eval_vtr_frame_sync,
    probe_child_frames_async,
    probe_child_frames_sync,
)
from .types import (
    FocusedElementInfo,
    OffscreenElements,
    ScrollablePaneInfo,
    ScrollProgress,
    SearchCatalogItem,
    UiProfile,
    VtrBudgets,
    VtrCacheCheck,
    VtrCacheHit,
    VtrIconClassification,
    VtrIconInput,
    VtrRenderResult,
    VtrTiming,
)
from .ui_classifier import classify_ui_profile
from .utils import (
    format_prompt_url,
    is_page_closed,
    normalize_url_for_provenance,
    record_observed_url,
    resolve_viewport,
    wait_for_dom_ready_async,
    wait_for_dom_ready_sync,
)

_CONTEXT_ERR_RE = re.compile(
    r"Execution context was destroyed|Cannot find context|frame was detached",
    re.IGNORECASE,
)
_LOADING_TITLE_RE = re.compile(r"^loading https?://", re.IGNORECASE)
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def _hydrate_frame_groups(frame_res: Optional[Mapping[str, Any]]) -> None:
    if not frame_res:
        return
    table = frame_res.get("groupTable")
    entries = frame_res.get("entries")
    if not isinstance(table, list) or not table or not isinstance(entries, list):
        return
    for ent in entries:
        group_ids = ent.get("groupIds")
        if isinstance(group_ids, list) and group_ids and not ent.get("groupStack"):
            ent["groupStack"] = [table[idx] for idx in group_ids if isinstance(idx, int) and 0 <= idx < len(table)]


def _collect_icons(
    main_res: Mapping[str, Any],
    child_results: Sequence[Mapping[str, Any]],
) -> Tuple[List[VtrIconInput], Set[str]]:
    all_svgs: List[VtrIconInput] = []
    all_hashes: Set[str] = set()

    def scan(frame_res: Mapping[str, Any]) -> None:
        for ent in frame_res.get("entries") or []:
            if ent.get("kind") == "el":
                probe = ent.get("iconProbe")
                if isinstance(probe, Mapping) and probe.get("hash"):
                    all_hashes.add(str(probe["hash"]))
        for ic in frame_res.get("uniqueIconSvgs") or []:
            if isinstance(ic, Mapping) and ic.get("hash") and ic.get("svg"):
                all_svgs.append(VtrIconInput(hash=str(ic["hash"]), svg=str(ic["svg"])))

    scan(main_res)
    for item in child_results:
        scan(item["frameRes"])
    return all_svgs, all_hashes


def _empty_result(vp: Dict[str, int]) -> VtrRenderResult:
    return VtrRenderResult(
        title="",
        text="",
        targets={},
        links={},
        observed_urls=[],
        element_count=0,
        offscreen_elements=OffscreenElements(),
        has_canvas=False,
        has_workspace_canvas=False,
        ui_profile=UiProfile(
            mode="STANDARD_DOM",
            confidence="medium",
            signals=[],
            capabilities=["VTR_ENGINE"],
            anchors={},
        ),
        focused_element=None,
        quick_dom_sig="",
        scroll_y=0,
        scroll_progress=ScrollProgress(
            scroll_y=0,
            max_scroll_y=0,
            viewport_height=vp["height"],
            percent=100,
            at_bottom=True,
            scrollable_target="none",
            can_scroll_up=False,
            can_scroll_down=False,
        ),
        scrollable_panes=[],
        suspected_closed_shadow=True,
    )


def _to_scroll_progress(raw: Optional[Mapping[str, Any]], vp_height: int) -> ScrollProgress:
    if not isinstance(raw, Mapping):
        return ScrollProgress(viewport_height=vp_height)
    return ScrollProgress(
        scroll_y=int(raw.get("scrollY") or 0),
        max_scroll_y=int(raw.get("maxScrollY") or 0),
        viewport_height=int(raw.get("viewportHeight") or vp_height),
        percent=int(raw.get("percent") if raw.get("percent") is not None else 100),
        at_bottom=bool(raw.get("atBottom", True)),
        scrollable_target=str(raw.get("scrollableTarget") or "none"),
        can_scroll_up=bool(raw.get("canScrollUp")),
        can_scroll_down=bool(raw.get("canScrollDown")),
    )


def _to_pane(raw: Mapping[str, Any]) -> ScrollablePaneInfo:
    return ScrollablePaneInfo(
        label=str(raw.get("label") or ""),
        x=int(raw.get("x") or 0),
        y=int(raw.get("y") or 0),
        width=int(raw.get("width") or 0),
        height=int(raw.get("height") or 0),
        scroll_y=int(raw.get("scrollY") or 0),
        max_scroll_y=int(raw.get("maxScrollY") or 0),
        percent=int(raw.get("percent") if raw.get("percent") is not None else 100),
        can_scroll_up=bool(raw.get("canScrollUp")),
        can_scroll_down=bool(raw.get("canScrollDown")),
        in_modal=bool(raw.get("inModal")),
        in_iframe=bool(raw.get("inIframe")),
    )


def _to_focused(raw: Optional[Mapping[str, Any]]) -> Optional[FocusedElementInfo]:
    if not isinstance(raw, Mapping):
        return None
    return FocusedElementInfo(
        tag_name=str(raw.get("tagName") or ""),
        is_input=bool(raw.get("isInput")),
        type=raw.get("type"),
        role=raw.get("role"),
        aria_expanded=raw.get("ariaExpanded"),
        has_popup=raw.get("hasPopup"),
        placeholder=raw.get("placeholder"),
        name=raw.get("name"),
        value=raw.get("value"),
    )


def _compose_result(
    *,
    main_frame: Any,
    main_res: Mapping[str, Any],
    child_results: Sequence[Mapping[str, Any]],
    vp: Dict[str, int],
    budgets: Tuple[int, int, int],
    icon_matches: Mapping[str, VtrIconClassification],
    main_ms: int,
    frames_ms: int,
    icons_ms: int,
    icon_count: int,
) -> VtrRenderResult:
    t_compose_start = time.perf_counter()

    state = ComposerState(
        has_canvas=bool(main_res.get("hasCanvas")),
        has_workspace_canvas=bool(main_res.get("hasWorkspaceCanvas")),
    )
    _, max_lines, max_chars = budgets

    offscreen_above_count = int(main_res.get("offscreenAboveCount") or 0)
    offscreen_below_count = int(main_res.get("offscreenBelowCount") or 0)
    offscreen_above_samples = list(main_res.get("offscreenAboveSamples") or [])
    offscreen_below_samples = list(main_res.get("offscreenBelowSamples") or [])
    above_text_chars = int(main_res.get("aboveTextChars") or 0)
    below_text_chars = int(main_res.get("belowTextChars") or 0)
    below_heading_samples = list(main_res.get("belowHeadingSamples") or [])
    scrollable_panes = [_to_pane(p) for p in (main_res.get("scrollablePanes") or []) if isinstance(p, Mapping)]
    scroll_progress = _to_scroll_progress(main_res.get("scrollProgress"), vp["height"])

    main_entries = list(main_res.get("entries") or [])
    expanded_triggers = [e for e in main_entries if e.get("kind") == "el" and e.get("expandedMeta")]
    spliced_by_trigger: Dict[str, List[Dict[str, Any]]] = {}
    remaining_children: List[Mapping[str, Any]] = []

    for item in child_results:
        frame = item["frame"]
        box = item["box"]
        frame_res = item["frameRes"]
        f_entries = list(frame_res.get("entries") or [])
        has_content = any(
            e.get("kind") == "el"
            or e.get("isTextLine")
            or (e.get("kind") == "line" and not str(e.get("text") or "").startswith("open_overlay"))
            for e in f_entries
        )

        matched_trigger_ref: Optional[str] = None
        if has_content and expanded_triggers:
            frame_ids = {
                s
                for s in [box.get("id") or "", box.get("name") or "", *(box.get("ancestorIds") or [])]
                if s
            }
            norm_frame_label = _NON_ALNUM_RE.sub(
                " ", str(box.get("title") or box.get("ariaLabel") or frame_res.get("title") or "").lower()
            ).strip()
            norm_frame_name = _NON_ALNUM_RE.sub(" ", str(box.get("name") or "").lower()).strip()
            best_score = 0

            for trig in expanded_triggers:
                meta = trig["expandedMeta"]
                score = 0
                controls_ids = meta.get("controlsIds") or []
                if any(cid in frame_ids for cid in controls_ids):
                    score = 1000
                else:
                    norm_trig = _NON_ALNUM_RE.sub(" ", str(trig.get("name") or "").lower()).strip()
                    if len(norm_trig) >= 3 and len(norm_frame_label) >= 3:
                        if norm_trig == norm_frame_label:
                            score = 600
                        elif norm_trig in norm_frame_label or norm_frame_label in norm_trig:
                            score = 450
                    if score == 0 and len(norm_frame_name) >= 4 and len(norm_trig) >= 4:
                        if norm_frame_name in norm_trig.split(" "):
                            score = 420
                is_full_vp = box["width"] >= vp["width"] * 0.88 and box["height"] >= vp["height"] * 0.88
                if score == 0 and box.get("isFloating") and not is_full_vp:
                    if len(expanded_triggers) == 1:
                        score = 300
                    else:
                        tr = meta["rect"]
                        dx = max(0, tr["x"] - (box["x"] + box["width"]), box["x"] - (tr["x"] + tr["w"]))
                        dy = max(0, box["y"] - (tr["y"] + tr["h"]), tr["y"] - (box["y"] + box["height"]))
                        if dx <= 260 and dy <= 160:
                            score = max(100, 260 - round((dx + dy) / 3))
                if score > best_score:
                    best_score = score
                    matched_trigger_ref = str(trig.get("refKey") or "")

        if matched_trigger_ref and has_content:
            f_title = str(box.get("title") or frame_res.get("title") or "").replace('"', "'").strip()[:70]
            header = f'iframe "{f_title}"' if f_title else "iframe"
            spliced_by_trigger.setdefault(matched_trigger_ref, []).append(
                {
                    "frame": frame,
                    "offX": box["x"],
                    "offY": box["y"],
                    "header": header,
                    "entries": f_entries,
                }
            )
        else:
            remaining_children.append(item)

    append_frame_entries(
        state=state,
        budgets=budgets,
        icon_matches=icon_matches,
        frame=main_frame,
        off_x=0,
        off_y=0,
        raw_entries=main_entries,
        base_indent=0,
        spliced_children_by_trigger_ref=spliced_by_trigger,
    )
    for h in main_res.get("collectedHrefs") or []:
        record_observed_url(state.observed_url_map, h)

    for item in remaining_children:
        frame = item["frame"]
        box = item["box"]
        frame_res = item["frameRes"]
        f_entries = list(frame_res.get("entries") or [])
        has_content = any(
            e.get("kind") == "el"
            or e.get("isTextLine")
            or (e.get("kind") == "line" and not str(e.get("text") or "").startswith("open_overlay"))
            for e in f_entries
        )
        if has_content and len(state.lines) < max_lines and state.total_chars < max_chars:
            f_title = str(box.get("title") or frame_res.get("title") or "").replace('"', "'").strip()[:70]
            header = f'iframe "{f_title}"' if f_title else "iframe"
            if state.total_chars + len(header) + 1 <= max_chars:
                state.lines.append(header)
                state.total_chars += len(header) + 1
                append_frame_entries(
                    state=state,
                    budgets=budgets,
                    icon_matches=icon_matches,
                    frame=frame,
                    off_x=box["x"],
                    off_y=box["y"],
                    raw_entries=f_entries,
                    base_indent=1,
                )

    for item in child_results:
        box = item["box"]
        frame_res = item["frameRes"]
        if frame_res.get("hasCanvas"):
            state.has_canvas = True
        if frame_res.get("hasWorkspaceCanvas"):
            state.has_workspace_canvas = True
        for h in frame_res.get("collectedHrefs") or []:
            record_observed_url(state.observed_url_map, h)
        offscreen_above_count += int(frame_res.get("offscreenAboveCount") or 0)
        offscreen_below_count += int(frame_res.get("offscreenBelowCount") or 0)
        above_text_chars += int(frame_res.get("aboveTextChars") or 0)
        below_text_chars += int(frame_res.get("belowTextChars") or 0)
        for bh in frame_res.get("belowHeadingSamples") or []:
            if len(below_heading_samples) < 5 and bh not in below_heading_samples:
                below_heading_samples.append(bh)
        for fp in frame_res.get("scrollablePanes") or []:
            if len(scrollable_panes) < 8 and isinstance(fp, Mapping):
                scrollable_panes.append(_to_pane(fp))
        if len(scrollable_panes) < 8 and box["width"] >= 110 and box["height"] >= 75:
            cx = box["x"] + box["width"] / 2
            already = any(p.in_iframe and abs(p.x - cx) < 40 for p in scrollable_panes)
            sp = frame_res.get("scrollProgress") or {}
            if not already and int(sp.get("maxScrollY") or 0) > 15:
                scrollable_panes.append(
                    ScrollablePaneInfo(
                        label=str(box.get("title") or frame_res.get("title") or "Iframe pane")[:42],
                        x=round(cx),
                        y=round(box["y"] + box["height"] / 2),
                        width=int(box["width"]),
                        height=int(box["height"]),
                        scroll_y=int(sp.get("scrollY") or 0),
                        max_scroll_y=int(sp.get("maxScrollY") or 0),
                        percent=int(sp.get("percent") if sp.get("percent") is not None else 100),
                        can_scroll_up=bool(sp.get("canScrollUp")),
                        can_scroll_down=bool(sp.get("canScrollDown")),
                        in_modal=False,
                        in_iframe=True,
                    )
                )

    if scroll_progress.scrollable_target == "none" and scrollable_panes:
        first_scroll = next((p for p in scrollable_panes if p.max_scroll_y > 15), None)
        if first_scroll:
            scroll_progress = ScrollProgress(
                scroll_y=first_scroll.scroll_y,
                max_scroll_y=first_scroll.max_scroll_y,
                viewport_height=first_scroll.height,
                percent=first_scroll.percent,
                at_bottom=not first_scroll.can_scroll_down,
                scrollable_target="inner_pane",
                can_scroll_up=first_scroll.can_scroll_up,
                can_scroll_down=first_scroll.can_scroll_down,
            )

    for dh in state.dropped_heading_samples:
        if len(below_heading_samples) >= 5:
            break
        if dh and dh not in below_heading_samples:
            below_heading_samples.append(dh)

    total_below_chars = below_text_chars + state.dropped_prose_chars
    if above_text_chars >= 120 and state.total_chars + 70 <= max_chars:
        above_marker = f"[above viewport: ~{above_text_chars} chars scrolled past]"
        state.lines.insert(0, above_marker)
        state.total_chars += len(above_marker) + 1
    if (total_below_chars >= 120 or below_heading_samples) and state.total_chars + 220 <= max_chars:
        heading_note = f" | upcoming headings: {' | '.join(below_heading_samples)}" if below_heading_samples else ""
        char_note = f"~{total_below_chars} more chars" if total_below_chars > 0 else "more content below"
        below_marker = f"[below viewport: {char_note}{heading_note} — scroll down to read]"
        state.lines.append(below_marker)
        state.total_chars += len(below_marker) + 1

    suspected_closed_shadow = (
        bool(main_res.get("suspectedClosedShadow"))
        and state.interactive_counter == 0
        and state.total_emitted_prose_chars < 40
    )

    ui_profile = classify_ui_profile(
        signals=dict(main_res.get("uiSignals") or {}),
        viewport=vp,
        has_canvas=state.has_canvas,
        has_workspace_canvas=state.has_workspace_canvas,
        targets=state.targets,
        first_modal_el_id=state.first_modal_el_id,
        first_sidebar_el_id=state.first_sidebar_el_id,
    )

    search_catalog: Optional[List[SearchCatalogItem]] = None
    raw_catalog = main_res.get("rawSearchCatalog")
    if isinstance(raw_catalog, list) and len(raw_catalog) >= 3:
        link_by_norm: Dict[str, str] = {}
        for el_id, href in state.links.items():
            n1 = normalize_url_for_provenance(href, False)
            n2 = normalize_url_for_provenance(href, True)
            if n1 and n1 not in link_by_norm:
                link_by_norm[n1] = el_id
            if n2 and n2 not in link_by_norm:
                link_by_norm[n2] = el_id
        search_catalog = []
        for idx, item in enumerate(raw_catalog):
            raw_url = str(item.get("url") or "")
            clean_url = format_prompt_url(raw_url, 180)
            record_observed_url(state.observed_url_map, raw_url)
            if clean_url and clean_url != raw_url:
                record_observed_url(state.observed_url_map, clean_url)
            raw_href = item.get("rawHref")
            if raw_href:
                record_observed_url(state.observed_url_map, str(raw_href))
            n_url = normalize_url_for_provenance(raw_url, True)
            n_raw = normalize_url_for_provenance(str(raw_href), True) if raw_href else None
            matched_el_id = (link_by_norm.get(n_url) if n_url else None) or (link_by_norm.get(n_raw) if n_raw else None)
            search_catalog.append(
                SearchCatalogItem(
                    index=idx + 1,
                    title=str(item.get("title") or ""),
                    url=clean_url or raw_url,
                    price=item.get("price"),
                    rating=item.get("rating"),
                    sponsored=bool(item.get("sponsored")),
                    el_id=matched_el_id,
                )
            )

    stats = main_res.get("stats") or {}
    js_ms = int(stats["jsMs"]) if isinstance(stats.get("jsMs"), (int, float)) else None
    timing = VtrTiming(
        main_ms=main_ms,
        frames_ms=frames_ms,
        icons_ms=icons_ms,
        compose_ms=round((time.perf_counter() - t_compose_start) * 1000),
        icon_count=icon_count,
        child_frame_count=len(child_results),
        js_ms=js_ms,
        ipc_ms=max(0, main_ms - js_ms) if js_ms is not None else None,
        pre_ms=int(stats["preMs"]) if isinstance(stats.get("preMs"), (int, float)) else None,
        post_ms=int(stats["postMs"]) if isinstance(stats.get("postMs"), (int, float)) else None,
        cold_init=bool(stats.get("coldInit")),
        cache_miss_reason=stats.get("cacheMissReason"),
        visited=int(stats["visited"]) if isinstance(stats.get("visited"), (int, float)) else None,
        hit_tests=int(stats["hitTests"]) if isinstance(stats.get("hitTests"), (int, float)) else None,
        style_reads=int(stats["styleReads"]) if isinstance(stats.get("styleReads"), (int, float)) else None,
        rect_reads=int(stats["rectReads"]) if isinstance(stats.get("rectReads"), (int, float)) else None,
    )

    return VtrRenderResult(
        title=str(main_res.get("title") or ""),
        text="\n".join(state.lines),
        targets=state.targets,
        links=state.links,
        observed_urls=list(state.observed_url_map.keys()),
        search_catalog=search_catalog if search_catalog else None,
        element_count=state.interactive_counter,
        offscreen_elements=OffscreenElements(
            above_count=offscreen_above_count,
            below_count=offscreen_below_count,
            above_samples=offscreen_above_samples,
            below_samples=offscreen_below_samples,
        ),
        has_canvas=state.has_canvas,
        has_workspace_canvas=state.has_workspace_canvas,
        ui_profile=ui_profile,
        focused_element=_to_focused(main_res.get("focusedElement")),
        quick_dom_sig=str(main_res.get("quickDomSig") or ""),
        scroll_y=int(main_res.get("pageScrollY") or 0),
        scroll_progress=scroll_progress,
        scrollable_panes=scrollable_panes,
        suspected_closed_shadow=suspected_closed_shadow,
        timing=timing,
    )


def _get_cache_epoch(icon_resolver: Any) -> Optional[int]:
    fn = getattr(icon_resolver, "get_cache_epoch", None) if icon_resolver is not None else None
    if callable(fn):
        return int(fn())
    return None


def _get_cached_icons(icon_resolver: Any, hashes: Set[str]) -> Dict[str, VtrIconClassification]:
    fn = getattr(icon_resolver, "get_cached_icons", None) if icon_resolver is not None else None
    if callable(fn) and hashes:
        return dict(fn(hashes))
    return {}


async def render_vtr_or_cache_hit(
    page: Any,
    *,
    viewport: Optional[Tuple[int, int]] = None,
    cache_check: Optional[VtrCacheCheck] = None,
    icon_resolver: Any = None,
    include_all_icons: bool = False,
    budgets: Optional[VtrBudgets] = None,
) -> Union[VtrRenderResult, VtrCacheHit]:
    """Async VTR render for Playwright/Patchright async pages, with optional incremental cache check."""
    vp = resolve_viewport(page, viewport)
    resolved_budgets = resolve_budgets(budgets)
    icon_cache_epoch = _get_cache_epoch(icon_resolver)
    main_frame = page.main_frame

    t_main_start = time.perf_counter()
    main_res: Optional[Dict[str, Any]] = None
    try:
        eval_out = await eval_vtr_frame_async(
            main_frame, 0, 0, vp["width"], vp["height"], True, True, cache_check, icon_cache_epoch, include_all_icons
        )
        if isinstance(eval_out, VtrCacheHit):
            return eval_out
        main_res = eval_out
    except Exception as exc:
        if _CONTEXT_ERR_RE.search(str(exc)) and not is_page_closed(page):
            await wait_for_dom_ready_async(page, 300)
            try:
                retry_out = await eval_vtr_frame_async(
                    page.main_frame, 0, 0, vp["width"], vp["height"], True, True, None, icon_cache_epoch, include_all_icons
                )
                if isinstance(retry_out, dict):
                    main_res = retry_out
            except Exception:
                pass

    if (
        main_res is not None
        and not (main_res.get("entries") or [])
        and _LOADING_TITLE_RE.search(str(main_res.get("title") or "").strip())
        and not is_page_closed(page)
    ):
        await wait_for_dom_ready_async(page, 1200)
        await asyncio.sleep(0.35)
        try:
            retry_out = await eval_vtr_frame_async(
                page.main_frame, 0, 0, vp["width"], vp["height"], True, True, None, icon_cache_epoch, include_all_icons
            )
            if isinstance(retry_out, dict):
                main_res = retry_out
        except Exception:
            pass

    main_ms = round((time.perf_counter() - t_main_start) * 1000)
    if main_res is None:
        return _empty_result(vp)

    t_frames_start = time.perf_counter()
    child_results = (
        await probe_child_frames_async(page, vp, icon_cache_epoch, include_all_icons)
        if int(main_res.get("visibleIframeCount") or 0) > 0
        else []
    )
    frames_ms = round((time.perf_counter() - t_frames_start) * 1000)

    _hydrate_frame_groups(main_res)
    for item in child_results:
        _hydrate_frame_groups(item["frameRes"])

    t_icons_start = time.perf_counter()
    all_svgs, all_hashes = _collect_icons(main_res, child_results)
    icon_matches: Dict[str, VtrIconClassification] = {}
    if icon_resolver is not None:
        icon_matches.update(_get_cached_icons(icon_resolver, all_hashes))
        if all_svgs:
            res = icon_resolver.resolve_icons(all_svgs, include_all_icons=include_all_icons)
            if inspect.isawaitable(res):
                res = await res
            if res:
                icon_matches.update(res)
    icons_ms = round((time.perf_counter() - t_icons_start) * 1000)

    return _compose_result(
        main_frame=page.main_frame,
        main_res=main_res,
        child_results=child_results,
        vp=vp,
        budgets=resolved_budgets,
        icon_matches=icon_matches,
        main_ms=main_ms,
        frames_ms=frames_ms,
        icons_ms=icons_ms,
        icon_count=len(all_svgs),
    )


async def render_vtr(
    page: Any,
    *,
    viewport: Optional[Tuple[int, int]] = None,
    icon_resolver: Any = None,
    include_all_icons: bool = False,
    budgets: Optional[VtrBudgets] = None,
) -> VtrRenderResult:
    """Async VTR render for Playwright/Patchright async pages."""
    res = await render_vtr_or_cache_hit(
        page,
        viewport=viewport,
        icon_resolver=icon_resolver,
        include_all_icons=include_all_icons,
        budgets=budgets,
    )
    assert isinstance(res, VtrRenderResult)
    return res


def render_vtr_or_cache_hit_sync(
    page: Any,
    *,
    viewport: Optional[Tuple[int, int]] = None,
    cache_check: Optional[VtrCacheCheck] = None,
    icon_resolver: Any = None,
    include_all_icons: bool = False,
    budgets: Optional[VtrBudgets] = None,
) -> Union[VtrRenderResult, VtrCacheHit]:
    """Sync VTR render for Playwright/Patchright sync pages, with optional incremental cache check."""
    vp = resolve_viewport(page, viewport)
    resolved_budgets = resolve_budgets(budgets)
    icon_cache_epoch = _get_cache_epoch(icon_resolver)
    main_frame = page.main_frame

    t_main_start = time.perf_counter()
    main_res: Optional[Dict[str, Any]] = None
    try:
        eval_out = eval_vtr_frame_sync(
            main_frame, 0, 0, vp["width"], vp["height"], True, True, cache_check, icon_cache_epoch, include_all_icons
        )
        if isinstance(eval_out, VtrCacheHit):
            return eval_out
        main_res = eval_out
    except Exception as exc:
        if _CONTEXT_ERR_RE.search(str(exc)) and not is_page_closed(page):
            wait_for_dom_ready_sync(page, 300)
            try:
                retry_out = eval_vtr_frame_sync(
                    page.main_frame, 0, 0, vp["width"], vp["height"], True, True, None, icon_cache_epoch, include_all_icons
                )
                if isinstance(retry_out, dict):
                    main_res = retry_out
            except Exception:
                pass

    if (
        main_res is not None
        and not (main_res.get("entries") or [])
        and _LOADING_TITLE_RE.search(str(main_res.get("title") or "").strip())
        and not is_page_closed(page)
    ):
        wait_for_dom_ready_sync(page, 1200)
        time.sleep(0.35)
        try:
            retry_out = eval_vtr_frame_sync(
                page.main_frame, 0, 0, vp["width"], vp["height"], True, True, None, icon_cache_epoch, include_all_icons
            )
            if isinstance(retry_out, dict):
                main_res = retry_out
        except Exception:
            pass

    main_ms = round((time.perf_counter() - t_main_start) * 1000)
    if main_res is None:
        return _empty_result(vp)

    t_frames_start = time.perf_counter()
    child_results = (
        probe_child_frames_sync(page, vp, icon_cache_epoch, include_all_icons)
        if int(main_res.get("visibleIframeCount") or 0) > 0
        else []
    )
    frames_ms = round((time.perf_counter() - t_frames_start) * 1000)

    _hydrate_frame_groups(main_res)
    for item in child_results:
        _hydrate_frame_groups(item["frameRes"])

    t_icons_start = time.perf_counter()
    all_svgs, all_hashes = _collect_icons(main_res, child_results)
    icon_matches: Dict[str, VtrIconClassification] = {}
    if icon_resolver is not None:
        icon_matches.update(_get_cached_icons(icon_resolver, all_hashes))
        if all_svgs:
            res = icon_resolver.resolve_icons(all_svgs, include_all_icons=include_all_icons)
            if res:
                icon_matches.update(res)
    icons_ms = round((time.perf_counter() - t_icons_start) * 1000)

    return _compose_result(
        main_frame=page.main_frame,
        main_res=main_res,
        child_results=child_results,
        vp=vp,
        budgets=resolved_budgets,
        icon_matches=icon_matches,
        main_ms=main_ms,
        frames_ms=frames_ms,
        icons_ms=icons_ms,
        icon_count=len(all_svgs),
    )


def render_vtr_sync(
    page: Any,
    *,
    viewport: Optional[Tuple[int, int]] = None,
    icon_resolver: Any = None,
    include_all_icons: bool = False,
    budgets: Optional[VtrBudgets] = None,
) -> VtrRenderResult:
    """Sync VTR render for Playwright/Patchright sync pages."""
    res = render_vtr_or_cache_hit_sync(
        page,
        viewport=viewport,
        icon_resolver=icon_resolver,
        include_all_icons=include_all_icons,
        budgets=budgets,
    )
    assert isinstance(res, VtrRenderResult)
    return res
