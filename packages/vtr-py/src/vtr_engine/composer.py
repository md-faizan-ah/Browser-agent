from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple

from .types import VtrBudgets, VtrIconClassification, VtrTarget
from .utils import normalize_hostname, record_observed_url

VTR_BUDGETS: Dict[str, int] = {
    "MAX_INTERACTIVE": 320,
    "MAX_LINES": 450,
    "MAX_CHARS": 28000,
}


def resolve_budgets(overrides: Optional[VtrBudgets] = None) -> Tuple[int, int, int]:
    return (
        overrides.max_interactive if overrides and overrides.max_interactive is not None else VTR_BUDGETS["MAX_INTERACTIVE"],
        overrides.max_lines if overrides and overrides.max_lines is not None else VTR_BUDGETS["MAX_LINES"],
        overrides.max_chars if overrides and overrides.max_chars is not None else VTR_BUDGETS["MAX_CHARS"],
    )


@dataclass
class ComposerState:
    has_canvas: bool
    has_workspace_canvas: bool
    lines: List[str] = field(default_factory=list)
    total_chars: int = 0
    interactive_counter: int = 0
    total_emitted_prose_chars: int = 0
    dropped_prose_chars: int = 0
    dropped_heading_samples: List[str] = field(default_factory=list)
    first_modal_el_id: Optional[str] = None
    first_sidebar_el_id: Optional[str] = None
    targets: Dict[str, VtrTarget] = field(default_factory=dict)
    links: Dict[str, str] = field(default_factory=dict)
    observed_url_map: Dict[str, None] = field(default_factory=dict)


def append_frame_entries(
    *,
    state: ComposerState,
    budgets: Tuple[int, int, int],
    icon_matches: Mapping[str, VtrIconClassification],
    frame: Any,
    off_x: float,
    off_y: float,
    raw_entries: Sequence[Mapping[str, Any]],
    base_indent: int = 0,
    spliced_children_by_trigger_ref: Optional[Mapping[str, Sequence[Dict[str, Any]]]] = None,
) -> None:
    max_interactive, max_lines, max_chars = budgets

    flat_entries: List[Tuple[Mapping[str, Any], Any, float, float]] = []
    child_ns_idx = 0
    for item in raw_entries:
        flat_entries.append((item, frame, off_x, off_y))
        ref_key = item.get("refKey")
        if (
            item.get("kind") == "el"
            and spliced_children_by_trigger_ref
            and ref_key in spliced_children_by_trigger_ref
        ):
            trig_depth = int(item.get("depth") or 0)
            trig_stack = list(item.get("groupStack") or [])
            for blk in spliced_children_by_trigger_ref[ref_key]:
                child_ns_idx += 1
                group_id_offset = child_ns_idx * 100000
                header = blk.get("header")
                if header:
                    hdr_entry: Dict[str, Any] = {
                        "kind": "line",
                        "text": header,
                        "depth": min(5, trig_depth + 1),
                        "keepGroupAlive": True,
                    }
                    if trig_stack:
                        hdr_entry["groupStack"] = trig_stack
                    flat_entries.append((hdr_entry, blk["frame"], blk["offX"], blk["offY"]))
                child_base_depth = min(5, trig_depth + (2 if header else 1))
                for ce in blk["entries"]:
                    if ce.get("kind") == "line" and str(ce.get("text") or "").startswith("open_overlay"):
                        continue
                    ce_groups = [
                        {
                            **g,
                            "id": int(g["id"]) + group_id_offset,
                            "baseDepth": min(5, int(g.get("baseDepth") or 0) + child_base_depth),
                        }
                        for g in (ce.get("groupStack") or [])
                    ]
                    merged_stack = trig_stack + ce_groups
                    merged_entry: Dict[str, Any] = {
                        **ce,
                        "depth": min(6, int(ce.get("depth") or 0) + child_base_depth),
                    }
                    if merged_stack:
                        merged_entry["groupStack"] = merged_stack
                    flat_entries.append((merged_entry, blk["frame"], blk["offX"], blk["offY"]))

    frame_el_count = sum(1 for (ent, _, _, _) in flat_entries if ent.get("kind") == "el")
    remaining_slots = max(0, max_interactive - state.interactive_counter)
    expected_els = min(remaining_slots, frame_el_count)
    reserved_el_chars = expected_els * 115
    reserved_el_lines = expected_els + 12
    prose_char_budget = max(2500, min(12500, max_chars - state.total_chars - reserved_el_chars - 600))
    prose_line_budget = max(30, min(240, max_lines - len(state.lines) - reserved_el_lines - 12))

    used_prose_chars = 0
    used_prose_lines = 0
    prose_exhausted = False
    prev_text_key = ""
    staged: List[Tuple[Mapping[str, Any], Any, float, float, bool]] = []

    for entry, ent_frame, ex, ey in flat_entries:
        if entry.get("kind") == "line" and entry.get("isTextLine"):
            text_val = str(entry.get("text") or "")
            t_len = int(entry.get("textLen") or len(text_val))
            gs = entry.get("groupStack") or []
            top_gid = gs[-1]["id"] if gs else 0
            text_key = f"{top_gid}:{text_val.lower()}"
            if text_key == prev_text_key:
                continue
            if (
                prose_exhausted
                or used_prose_chars + len(text_val) + 6 > prose_char_budget
                or used_prose_lines >= prose_line_budget
            ):
                prose_exhausted = True
                state.dropped_prose_chars += t_len
                staged.append((entry, ent_frame, ex, ey, True))
                continue
            prev_text_key = text_key
            used_prose_chars += len(text_val) + 6
            used_prose_lines += 1
            staged.append((entry, ent_frame, ex, ey, False))
        else:
            if entry.get("kind") == "line":
                prev_text_key = ""
            staged.append((entry, ent_frame, ex, ey, False))

    drop_mask = [row[4] for row in staged]
    if state.dropped_prose_chars > 0:
        dropped_headings_rev: List[str] = []
        for i in range(len(staged) - 1, -1, -1):
            s_entry = staged[i][0]
            if drop_mask[i] or s_entry.get("kind") != "line" or not s_entry.get("isHeadingLine"):
                continue
            saw_dropped = False
            has_live_body = False
            for k in range(i + 1, len(staged)):
                if drop_mask[k]:
                    saw_dropped = True
                    continue
                next_ent = staged[k][0]
                if next_ent.get("kind") == "el" or (next_ent.get("kind") == "line" and next_ent.get("isTextLine")):
                    has_live_body = True
                    break
                if next_ent.get("kind") == "line" and next_ent.get("isHeadingLine"):
                    break
            if saw_dropped and not has_live_body:
                drop_mask[i] = True
                h_sample = str(s_entry.get("headingText") or "").strip()[:55]
                if h_sample:
                    dropped_headings_rev.append(h_sample)
        for hs in reversed(dropped_headings_rev):
            if len(state.dropped_heading_samples) >= 5:
                break
            if hs not in state.dropped_heading_samples:
                state.dropped_heading_samples.append(hs)

    wrapped = [
        (staged[i][0], staged[i][1], staged[i][2], staged[i][3])
        for i in range(len(staged))
        if not drop_mask[i]
    ]

    groups_with_content: Set[int] = set()
    direct_item_count: Dict[int, int] = {}
    child_group_map: Dict[int, Set[int]] = {}
    for entry, _, _, _ in wrapped:
        is_alive_line = entry.get("kind") == "line" and (entry.get("keepGroupAlive") or entry.get("isTextLine"))
        gs = entry.get("groupStack") or []
        if (entry.get("kind") != "el" and not is_alive_line) or not gs:
            continue
        top_id = gs[-1]["id"]
        if entry.get("kind") == "el" or (entry.get("kind") == "line" and entry.get("isTextLine")):
            direct_item_count[top_id] = direct_item_count.get(top_id, 0) + 1
        for gi, g in enumerate(gs):
            gid = g["id"]
            groups_with_content.add(gid)
            if gi > 0:
                parent_id = gs[gi - 1]["id"]
                child_group_map.setdefault(parent_id, set()).add(gid)

    collapsed_group_ids: Set[int] = set()
    for entry, _, _, _ in wrapped:
        for g in (entry.get("groupStack") or []):
            gid = g["id"]
            if (
                g.get("collapsible")
                and direct_item_count.get(gid, 0) == 0
                and len(child_group_map.get(gid, set())) <= 1
            ):
                collapsed_group_ids.add(gid)

    def get_effective_stack(raw_stack: Optional[Sequence[Mapping[str, Any]]]) -> List[Mapping[str, Any]]:
        if not raw_stack:
            return []
        filtered = [
            g for g in raw_stack if g["id"] in groups_with_content and g["id"] not in collapsed_group_ids
        ]
        if len(filtered) <= 5:
            return filtered
        return [filtered[0], *filtered[-4:]]

    active_stack: List[Mapping[str, Any]] = []

    def push_group_line(line: str) -> bool:
        if len(state.lines) >= max_lines or state.total_chars + len(line) + 1 > max_chars:
            return False
        state.lines.append(line)
        state.total_chars += len(line) + 1
        return True

    def sync_group_stack(next_stack: List[Mapping[str, Any]]) -> None:
        nonlocal active_stack
        lca = 0
        while lca < len(active_stack) and lca < len(next_stack) and active_stack[lca]["id"] == next_stack[lca]["id"]:
            lca += 1
        for k in range(lca, len(next_stack)):
            g = next_stack[k]
            g_indent = "  " * min(base_indent + int(g.get("baseDepth") or 0) + k, 6)
            push_group_line(f"{g_indent}{g['label']}")
        active_stack = next_stack

    for entry, item_frame, item_off_x, item_off_y in wrapped:
        if len(state.lines) >= max_lines or state.total_chars >= max_chars:
            break
        eff_stack = get_effective_stack(entry.get("groupStack"))

        if entry.get("kind") == "line":
            sync_group_stack(eff_stack)
            line_depth = min(base_indent + int(entry.get("depth") or 0) + len(eff_stack), 6)
            line = f"{'  ' * line_depth}{entry.get('text') or ''}"
            if state.total_chars + len(line) + 1 > max_chars:
                break
            state.lines.append(line)
            state.total_chars += len(line) + 1
            if entry.get("isTextLine"):
                state.total_emitted_prose_chars += int(entry.get("textLen") or len(str(entry.get("text") or "")))
            continue

        if state.interactive_counter >= max_interactive:
            continue
        sync_group_stack(eff_stack)

        state.interactive_counter += 1
        el_id = f"el-{state.interactive_counter}"
        if not state.first_modal_el_id and entry.get("inModal"):
            state.first_modal_el_id = el_id
        if not state.first_sidebar_el_id and entry.get("inSidebar"):
            state.first_sidebar_el_id = el_id

        resolved_role = str(entry.get("role") or "")
        resolved_name = str(entry.get("name") or "")
        resolved_extras: List[str] = list(entry.get("extras") or [])

        icon_probe = entry.get("iconProbe")
        if isinstance(icon_probe, Mapping) and icon_probe.get("hash"):
            icon_match = icon_matches.get(str(icon_probe["hash"]))
            if icon_match and icon_match.label:
                mode = icon_probe.get("mode")
                if mode == "name":
                    resolved_name = icon_match.label
                elif mode == "trailing" and icon_match.is_dropdown_trigger:
                    if "dropdown" not in resolved_extras:
                        resolved_extras.append("dropdown")
                elif mode in ("trailing", "badge") and not icon_match.directional:
                    lbl_low = icon_match.label.lower()
                    name_low = resolved_name.lower()
                    is_num_or_tiny = (len(resolved_name) > 0 and resolved_name[0].isdigit()) or len(resolved_name) <= 3
                    is_high_conf = icon_match.score >= 0.94
                    if (is_num_or_tiny or (len(resolved_name) <= 16 and is_high_conf)) and lbl_low not in name_low:
                        resolved_extras.append(f"icon: {icon_match.label}")
                elif mode == "input" and not icon_match.directional:
                    lbl_low = icon_match.label.lower()
                    if lbl_low == "search" and resolved_role == "textbox":
                        resolved_role = "searchbox"
                    if lbl_low not in resolved_name.lower():
                        resolved_extras.append(f"icon: {icon_match.label}")

        tree_path = [str(g["label"]) for g in eff_stack] if eff_stack else None
        raw_url = entry.get("url")
        url_str = raw_url if isinstance(raw_url, str) else None
        val_raw = entry.get("value")
        val_str = val_raw if isinstance(val_raw, str) else None
        pt_x = float(entry.get("x") or 0)
        pt_y = float(entry.get("y") or 0)

        state.targets[el_id] = VtrTarget(
            frame=item_frame,
            ref_key=str(entry.get("refKey") or ""),
            role=resolved_role,
            name=resolved_name,
            value=val_str,
            url=url_str,
            frame_off_x=item_off_x,
            frame_off_y=item_off_y,
            in_overlay=bool(entry.get("inModal")),
            fallback_point={"x": pt_x, "y": pt_y},
            tree_path=tree_path,
        )
        if url_str and url_str.startswith("http"):
            state.links[el_id] = url_str
            record_observed_url(state.observed_url_map, url_str)
        if entry.get("isCanvas"):
            area = float(entry.get("area") or 0)
            if area >= 1600:
                state.has_canvas = True
            if area >= 90000:
                state.has_workspace_canvas = True

        indent = "  " * min(base_indent + int(entry.get("depth") or 0) + len(eff_stack), 6)
        line = f'{indent}- [{el_id}] {resolved_role} "{resolved_name}"'
        if resolved_role == "link" and url_str and url_str.startswith("http"):
            host = normalize_hostname(url_str)
            if host:
                line += f" (-> {host})"
        if val_str and val_str != resolved_name:
            line += f' (value: "{val_str}")'
        if resolved_extras:
            line += f" [{', '.join(resolved_extras)}]"
        line += f" @ ({int(entry.get('x') or 0)}, {int(entry.get('y') or 0)})"
        if state.total_chars + len(line) + 1 > max_chars:
            break
        state.lines.append(line)
        state.total_chars += len(line) + 1
