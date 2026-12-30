from __future__ import annotations

import asyncio
import json
import time
import weakref
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

from .types import VtrCacheCheck, VtrCacheHit
from .utils import is_frame_detached, is_noisy_ad_frame_url

VTR_HELPERS_VERSION = 23

_RUNTIME_PATH = Path(__file__).with_name("browser-runtime.js")
_CACHED_SCRIPT: Optional[str] = None
_READY_FRAMES: "weakref.WeakSet[Any]" = weakref.WeakSet()

_WARM_EVAL_JS = """(arg) => {
  const jsStartWall = Date.now();
  const jsStartPerf = performance.now();
  const w = window;
  let missReason = undefined;

  if (arg.cacheCheck) {
    const cc = arg.cacheCheck;
    const docEl = document.scrollingElement || document.documentElement;
    const body = document.body;
    const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
    let fEl = document.activeElement;
    let d = 0;
    while (fEl && fEl.shadowRoot && fEl.shadowRoot.activeElement && d < 8) {
      d++;
      fEl = fEl.shadowRoot.activeElement;
    }
    let fSig = '';
    if (fEl && fEl !== body && fEl !== document.documentElement) {
      const fTag = fEl.tagName.toLowerCase();
      const fIsInput = fTag === 'input' || fTag === 'textarea' || fEl.getAttribute('contenteditable') === 'true';
      fSig = fTag + ':' + (fIsInput ? (fEl.value || fEl.textContent || '').slice(0, 80) : '');
    }
    const sigElCount = document.getElementsByTagName('*').length;
    const liveMajor = Number(w.__aiMajorDomEpoch || 0);

    if (liveMajor <= 0 || liveMajor !== cc.majorEpoch) {
      missReason = 'epoch:' + cc.majorEpoch + '->' + liveMajor;
    } else if (Math.abs(pageScrollY - cc.scrollY) > 4) {
      missReason = 'scroll';
    } else if (Math.abs(sigElCount - cc.elCount) > cc.elDriftLimit) {
      missReason = 'el_count:' + cc.elCount + '->' + sigElCount;
    } else if (fSig !== cc.focusSig) {
      missReason = 'focus';
    } else {
      return {
        __aiCacheHit: true,
        __aiJsStartWall: jsStartWall,
        __aiJsEndWall: Date.now(),
        __aiJsMs: Math.round(performance.now() - jsStartPerf),
      };
    }
  }

  const fn = w.__aiVtr;
  if (
    w.__aiVtrReady === arg.ver &&
    typeof w.__aiVtrRun === 'function' &&
    fn &&
    typeof fn.sanitize === 'function' &&
    typeof fn.discoverModalsAndPortals === 'function' &&
    typeof fn.resolveInteractiveElementRole === 'function' &&
    typeof fn.getLabelledByText === 'function' &&
    typeof fn.hasOpaquePaintSurface === 'function' &&
    typeof fn.collectTableColumnHeaders === 'function'
  ) {
    const vtrRes = w.__aiVtrRun(arg.params);
    return {
      __aiCacheHit: false,
      __aiRes: vtrRes,
      __aiJsStartWall: jsStartWall,
      __aiJsEndWall: Date.now(),
      ...(missReason ? { __aiMissReason: missReason } : {}),
    };
  }
  return {
    __aiNeedsVtrInit: true,
    ...(missReason ? { __aiMissReason: missReason } : {}),
  };
}"""

_CHILD_FRAME_BOX_JS = """(el, dims) => {
  const elem = el;
  if (!elem || elem.closest('[aria-hidden="true"], [inert]')) return null;
  let cur = elem;
  while (cur) {
    const cs = window.getComputedStyle(cur);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) return null;
    cur = cur.parentElement;
  }
  const selfCs = window.getComputedStyle(elem);
  if (selfCs.pointerEvents === 'none') return null;
  const r = elem.getBoundingClientRect();
  if (r.width < 50 || r.height < 30) return null;
  if (r.bottom <= 4 || r.top >= dims.vh - 4 || r.right <= 4 || r.left >= dims.vw - 4) return null;
  const visL = Math.max(0, r.left);
  const visR = Math.min(dims.vw, r.right);
  const visT = Math.max(0, r.top);
  const visB = Math.min(dims.vh, r.bottom);
  if (visR - visL < 40 || visB - visT < 24) return null;
  const cx = Math.max(1, Math.min(dims.vw - 1, Math.round((visL + visR) / 2)));
  const cy = Math.max(1, Math.min(dims.vh - 1, Math.round((visT + visB) / 2)));
  const hit = document.elementFromPoint(cx, cy);
  if (hit && hit !== elem && !elem.contains(hit)) {
    if (!hit.contains(elem)) return null;
    const hr = hit.getBoundingClientRect();
    if (hr.width > r.width * 1.6 + 24 || hr.height > r.height * 1.6 + 24) return null;
  }
  const ancestorIds = [];
  let isFloating = false;
  let anc = elem;
  for (let up = 0; up < 12 && anc && anc !== document.body && anc !== document.documentElement; up++, anc = anc.parentElement) {
    if (up > 0 && up <= 5 && anc.id && !/^(?:root|app|__next|__nuxt)$/i.test(anc.id)) {
      ancestorIds.push(anc.id);
    }
    const acs = window.getComputedStyle(anc);
    if (acs) {
      const az = parseInt(acs.zIndex || '0', 10);
      if (acs.position === 'fixed' || (acs.position === 'absolute' && (Number.isFinite(az) ? az >= 10 : up > 0))) {
        isFloating = true;
      }
    }
  }
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
    visW: Math.round(visR - visL),
    visH: Math.round(visB - visT),
    title: elem.getAttribute('title') || elem.getAttribute('aria-label') || '',
    id: elem.id || '',
    name: elem.getAttribute('name') || '',
    ariaLabel: elem.getAttribute('aria-label') || '',
    ancestorIds,
    isFloating,
  };
}"""


def get_vtr_browser_script() -> str:
    global _CACHED_SCRIPT
    if _CACHED_SCRIPT is None:
        _CACHED_SCRIPT = _RUNTIME_PATH.read_text(encoding="utf-8")
    return _CACHED_SCRIPT


def mark_vtr_frame_cold(frame: Any) -> None:
    try:
        _READY_FRAMES.discard(frame)
    except TypeError:
        pass


def _is_frame_ready(frame: Any) -> bool:
    try:
        return frame in _READY_FRAMES
    except TypeError:
        return False


def _mark_frame_ready(frame: Any) -> None:
    try:
        _READY_FRAMES.add(frame)
    except TypeError:
        pass


def _build_params(
    off_x: float,
    off_y: float,
    frame_vw: int,
    frame_vh: int,
    is_main_frame: bool,
    extract_prose: bool,
    icon_cache_epoch: Optional[int],
    include_all_icon_svgs: bool,
) -> Dict[str, Any]:
    params: Dict[str, Any] = {
        "offX": off_x,
        "offY": off_y,
        "vw": frame_vw,
        "vh": frame_vh,
        "isMain": is_main_frame,
        "includeProse": extract_prose,
    }
    if icon_cache_epoch is not None:
        params["iconCacheEpoch"] = icon_cache_epoch
    if include_all_icon_svgs:
        params["includeAllIconSvgs"] = True
    return params


def _build_cold_script(params: Dict[str, Any]) -> str:
    runtime = get_vtr_browser_script()
    params_json = json.dumps(params)
    return (
        "(() => {\n"
        "const __aiSw = Date.now();\n"
        f"{runtime}\n"
        f"const __aiRes = window.__aiVtrRun({params_json});\n"
        "return { __aiRes, __aiSw, __aiEw: Date.now() };\n"
        "})()"
    )


def _finalize_warm_result(
    warm_res: Any,
    call_ms: int,
    t_sent_wall: int,
    t_recv_wall: int,
) -> Tuple[Optional[Union[Dict[str, Any], VtrCacheHit]], Optional[str]]:
    if isinstance(warm_res, dict) and warm_res.get("__aiCacheHit") is True:
        js_start = int(warm_res.get("__aiJsStartWall") or t_sent_wall)
        js_end = int(warm_res.get("__aiJsEndWall") or t_recv_wall)
        pre_ms = max(0, min(call_ms, js_start - t_sent_wall))
        post_ms = max(0, min(call_ms - pre_ms, t_recv_wall - js_end))
        return (
            VtrCacheHit(
                cache_hit=True,
                check_ms=call_ms,
                js_ms=int(warm_res["__aiJsMs"]) if warm_res.get("__aiJsMs") is not None else None,
                pre_ms=pre_ms,
                post_ms=post_ms,
            ),
            None,
        )

    if isinstance(warm_res, dict) and warm_res.get("__aiCacheHit") is False and warm_res.get("__aiRes"):
        res = dict(warm_res["__aiRes"])
        js_start = int(warm_res.get("__aiJsStartWall") or t_sent_wall)
        js_end = int(warm_res.get("__aiJsEndWall") or t_recv_wall)
        pre_ms = max(0, min(call_ms, js_start - t_sent_wall))
        post_ms = max(0, min(call_ms - pre_ms, t_recv_wall - js_end))
        raw_stats = dict(res.get("stats") or {})
        raw_stats.setdefault("visited", 0)
        raw_stats.setdefault("hitTests", 0)
        raw_stats.setdefault("styleReads", 0)
        raw_stats.setdefault("rectReads", 0)
        raw_stats["preMs"] = pre_ms
        raw_stats["postMs"] = post_ms
        miss_reason = warm_res.get("__aiMissReason")
        if miss_reason:
            raw_stats["cacheMissReason"] = miss_reason
        res["stats"] = raw_stats
        return res, None

    miss_reason = warm_res.get("__aiMissReason") if isinstance(warm_res, dict) else None
    return None, miss_reason


def _finalize_cold_result(
    cold_env: Any,
    cold_ms: int,
    t_sent_wall: int,
    t_recv_wall: int,
    cache_miss_reason: Optional[str],
) -> Optional[Dict[str, Any]]:
    if not isinstance(cold_env, dict):
        return None
    cold_res = cold_env.get("__aiRes")
    if not isinstance(cold_res, dict):
        return None
    res = dict(cold_res)
    sw = int(cold_env.get("__aiSw") or t_sent_wall)
    ew = int(cold_env.get("__aiEw") or t_recv_wall)
    pre_ms = max(0, min(cold_ms, sw - t_sent_wall))
    post_ms = max(0, min(cold_ms - pre_ms, t_recv_wall - ew))
    raw_stats = dict(res.get("stats") or {})
    raw_stats.setdefault("visited", 0)
    raw_stats.setdefault("hitTests", 0)
    raw_stats.setdefault("styleReads", 0)
    raw_stats.setdefault("rectReads", 0)
    raw_stats["preMs"] = pre_ms
    raw_stats["postMs"] = post_ms
    raw_stats["coldInit"] = True
    if cache_miss_reason:
        raw_stats["cacheMissReason"] = cache_miss_reason
    res["stats"] = raw_stats
    return res


def _get_frame_url(frame: Any) -> str:
    url = getattr(frame, "url", "")
    if callable(url):
        try:
            return str(url() or "")
        except Exception:
            return ""
    return str(url or "")


async def eval_vtr_frame_async(
    frame: Any,
    off_x: float,
    off_y: float,
    frame_vw: int,
    frame_vh: int,
    is_main_frame: bool,
    extract_prose: bool,
    cache_check: Optional[VtrCacheCheck] = None,
    icon_cache_epoch: Optional[int] = None,
    include_all_icon_svgs: bool = False,
) -> Union[Dict[str, Any], VtrCacheHit, None]:
    params = _build_params(
        off_x, off_y, frame_vw, frame_vh, is_main_frame, extract_prose, icon_cache_epoch, include_all_icon_svgs
    )
    cache_miss_reason: Optional[str] = None

    if _is_frame_ready(frame):
        t_start = time.perf_counter()
        t_sent_wall = int(time.time() * 1000)
        arg: Dict[str, Any] = {"ver": VTR_HELPERS_VERSION, "params": params}
        if cache_check is not None:
            arg["cacheCheck"] = cache_check.to_js()
        warm_res = await frame.evaluate(_WARM_EVAL_JS, arg)
        t_recv_wall = int(time.time() * 1000)
        call_ms = round((time.perf_counter() - t_start) * 1000)
        out, miss = _finalize_warm_result(warm_res, call_ms, t_sent_wall, t_recv_wall)
        if out is not None:
            return out
        cache_miss_reason = miss
        mark_vtr_frame_cold(frame)
    elif cache_check is not None:
        cache_miss_reason = "cold"

    t_cold_start = time.perf_counter()
    t_cold_sent_wall = int(time.time() * 1000)
    cold_env = await frame.evaluate(_build_cold_script(params))
    t_cold_recv_wall = int(time.time() * 1000)
    cold_ms = round((time.perf_counter() - t_cold_start) * 1000)
    _mark_frame_ready(frame)
    return _finalize_cold_result(cold_env, cold_ms, t_cold_sent_wall, t_cold_recv_wall, cache_miss_reason)


def eval_vtr_frame_sync(
    frame: Any,
    off_x: float,
    off_y: float,
    frame_vw: int,
    frame_vh: int,
    is_main_frame: bool,
    extract_prose: bool,
    cache_check: Optional[VtrCacheCheck] = None,
    icon_cache_epoch: Optional[int] = None,
    include_all_icon_svgs: bool = False,
) -> Union[Dict[str, Any], VtrCacheHit, None]:
    params = _build_params(
        off_x, off_y, frame_vw, frame_vh, is_main_frame, extract_prose, icon_cache_epoch, include_all_icon_svgs
    )
    cache_miss_reason: Optional[str] = None

    if _is_frame_ready(frame):
        t_start = time.perf_counter()
        t_sent_wall = int(time.time() * 1000)
        arg: Dict[str, Any] = {"ver": VTR_HELPERS_VERSION, "params": params}
        if cache_check is not None:
            arg["cacheCheck"] = cache_check.to_js()
        warm_res = frame.evaluate(_WARM_EVAL_JS, arg)
        t_recv_wall = int(time.time() * 1000)
        call_ms = round((time.perf_counter() - t_start) * 1000)
        out, miss = _finalize_warm_result(warm_res, call_ms, t_sent_wall, t_recv_wall)
        if out is not None:
            return out
        cache_miss_reason = miss
        mark_vtr_frame_cold(frame)
    elif cache_check is not None:
        cache_miss_reason = "cold"

    t_cold_start = time.perf_counter()
    t_cold_sent_wall = int(time.time() * 1000)
    cold_env = frame.evaluate(_build_cold_script(params))
    t_cold_recv_wall = int(time.time() * 1000)
    cold_ms = round((time.perf_counter() - t_cold_start) * 1000)
    _mark_frame_ready(frame)
    return _finalize_cold_result(cold_env, cold_ms, t_cold_sent_wall, t_cold_recv_wall, cache_miss_reason)


def _get_child_frames(page: Any) -> List[Any]:
    main_frame = page.main_frame
    raw_frames = page.frames() if callable(getattr(page, "frames", None)) else list(getattr(page, "frames", []))
    out: List[Any] = []
    for f in raw_frames:
        if f is main_frame or is_frame_detached(f) or is_noisy_ad_frame_url(_get_frame_url(f)):
            continue
        out.append(f)
        if len(out) >= 6:
            break
    return out


async def probe_child_frames_async(
    page: Any,
    vp: Dict[str, int],
    icon_cache_epoch: Optional[int] = None,
    include_all_icon_svgs: bool = False,
) -> List[Dict[str, Any]]:
    child_frames = _get_child_frames(page)
    if not child_frames:
        return []

    async def inspect_frame(frame: Any) -> Optional[Dict[str, Any]]:
        try:
            f_el = await frame.frame_element()
            if not f_el:
                return None
            box = await f_el.evaluate(_CHILD_FRAME_BOX_JS, {"vw": vp["width"], "vh": vp["height"]})
            if not box:
                return None
            frame_res = await eval_vtr_frame_async(
                frame,
                box["x"],
                box["y"],
                box["visW"],
                box["visH"],
                False,
                box["width"] >= 180 and box["height"] >= 120,
                None,
                icon_cache_epoch,
                include_all_icon_svgs,
            )
            if not isinstance(frame_res, dict):
                return None
            return {"frame": frame, "box": box, "frameRes": frame_res}
        except Exception:
            return None

    async def with_timeout(frame: Any) -> Optional[Dict[str, Any]]:
        try:
            return await asyncio.wait_for(inspect_frame(frame), timeout=0.35)
        except Exception:
            return None

    results = await asyncio.gather(*(with_timeout(f) for f in child_frames))
    return [r for r in results if r is not None]


def probe_child_frames_sync(
    page: Any,
    vp: Dict[str, int],
    icon_cache_epoch: Optional[int] = None,
    include_all_icon_svgs: bool = False,
) -> List[Dict[str, Any]]:
    child_frames = _get_child_frames(page)
    if not child_frames:
        return []

    results: List[Dict[str, Any]] = []
    for frame in child_frames:
        try:
            f_el = frame.frame_element()
            if not f_el:
                continue
            box = f_el.evaluate(_CHILD_FRAME_BOX_JS, {"vw": vp["width"], "vh": vp["height"]})
            if not box:
                continue
            frame_res = eval_vtr_frame_sync(
                frame,
                box["x"],
                box["y"],
                box["visW"],
                box["visH"],
                False,
                box["width"] >= 180 and box["height"] >= 120,
                None,
                icon_cache_epoch,
                include_all_icon_svgs,
            )
            if isinstance(frame_res, dict):
                results.append({"frame": frame, "box": box, "frameRes": frame_res})
        except Exception:
            continue
    return results
