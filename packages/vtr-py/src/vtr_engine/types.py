from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional, Protocol, Sequence, Set, Union


@dataclass
class VtrBudgets:
    max_interactive: Optional[int] = None
    max_lines: Optional[int] = None
    max_chars: Optional[int] = None


@dataclass
class VtrCacheCheck:
    major_epoch: int
    scroll_y: int
    el_count: int
    el_drift_limit: int
    focus_sig: str

    def to_js(self) -> Dict[str, Any]:
        return {
            "majorEpoch": int(self.major_epoch),
            "scrollY": int(self.scroll_y),
            "elCount": int(self.el_count),
            "elDriftLimit": int(self.el_drift_limit),
            "focusSig": str(self.focus_sig),
        }


@dataclass
class VtrCacheHit:
    cache_hit: bool = True
    check_ms: int = 0
    js_ms: Optional[int] = None
    pre_ms: Optional[int] = None
    post_ms: Optional[int] = None


@dataclass
class VtrIconInput:
    hash: str
    svg: str


@dataclass
class VtrIconClassification:
    label: str
    score: float
    source: Optional[str] = None
    directional: bool = False
    is_dropdown_trigger: bool = False


class VtrIconResolver(Protocol):
    def resolve_icons(
        self,
        svgs: Sequence[VtrIconInput],
        *,
        include_all_icons: bool = False,
    ) -> Union[Dict[str, VtrIconClassification], Awaitable[Dict[str, VtrIconClassification]]]: ...


@dataclass
class VtrTarget:
    frame: Any
    ref_key: str
    role: str
    name: str
    frame_off_x: float
    frame_off_y: float
    in_overlay: bool
    fallback_point: Dict[str, float]
    value: Optional[str] = None
    url: Optional[str] = None
    tree_path: Optional[List[str]] = None


@dataclass
class OffscreenElements:
    above_count: int = 0
    below_count: int = 0
    above_samples: List[str] = field(default_factory=list)
    below_samples: List[str] = field(default_factory=list)


@dataclass
class ScrollProgress:
    scroll_y: int = 0
    max_scroll_y: int = 0
    viewport_height: int = 800
    percent: int = 100
    at_bottom: bool = True
    scrollable_target: str = "none"
    can_scroll_up: bool = False
    can_scroll_down: bool = False


@dataclass
class ScrollablePaneInfo:
    label: str
    x: int
    y: int
    width: int
    height: int
    scroll_y: int
    max_scroll_y: int
    percent: int
    can_scroll_up: bool
    can_scroll_down: bool
    in_modal: bool = False
    in_iframe: bool = False


@dataclass
class SearchCatalogItem:
    index: int
    title: str
    url: str
    price: Optional[str] = None
    rating: Optional[str] = None
    sponsored: bool = False
    el_id: Optional[str] = None


@dataclass
class FocusedElementInfo:
    tag_name: str
    is_input: bool
    type: Optional[str] = None
    role: Optional[str] = None
    aria_expanded: Optional[str] = None
    has_popup: Optional[str] = None
    placeholder: Optional[str] = None
    name: Optional[str] = None
    value: Optional[str] = None


@dataclass
class UiProfile:
    mode: str
    confidence: str
    signals: List[str] = field(default_factory=list)
    capabilities: List[str] = field(default_factory=list)
    anchors: Dict[str, Any] = field(default_factory=dict)
    active_overlay_count: Optional[int] = None


@dataclass
class VtrTiming:
    main_ms: int = 0
    frames_ms: int = 0
    icons_ms: int = 0
    compose_ms: int = 0
    icon_count: int = 0
    child_frame_count: int = 0
    js_ms: Optional[int] = None
    ipc_ms: Optional[int] = None
    pre_ms: Optional[int] = None
    post_ms: Optional[int] = None
    cold_init: bool = False
    cache_miss_reason: Optional[str] = None
    visited: Optional[int] = None
    hit_tests: Optional[int] = None
    style_reads: Optional[int] = None
    rect_reads: Optional[int] = None


@dataclass
class VtrRenderResult:
    """Pure result returned by render_vtr / render_vtr_sync."""

    title: str
    text: str
    """Rendered viewport representation as compact indented text with [el-X] handles."""
    targets: Dict[str, VtrTarget]
    links: Dict[str, str]
    observed_urls: List[str]
    element_count: int
    offscreen_elements: OffscreenElements
    has_canvas: bool
    has_workspace_canvas: bool
    ui_profile: UiProfile
    focused_element: Optional[FocusedElementInfo]
    quick_dom_sig: str
    scroll_y: int
    scroll_progress: ScrollProgress
    scrollable_panes: List[ScrollablePaneInfo]
    suspected_closed_shadow: bool
    search_catalog: Optional[List[SearchCatalogItem]] = None
    timing: Optional[VtrTiming] = None


IconMatchMap = Dict[str, VtrIconClassification]
IconHashSet = Set[str]
IconResolveFn = Callable[..., Any]
