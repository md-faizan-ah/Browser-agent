from __future__ import annotations

import asyncio
import re
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

_NOISY_SCHEME_RE = re.compile(r"^(?:chrome|chrome-error|devtools|javascript):", re.IGNORECASE)
_NOISY_HOST_RE = re.compile(
    r"doubleclick\.net|googlesyndication\.com|amazon-adsystem\.com|criteo\.|taboola\.|outbrain\.|"
    r"adnxs\.com|adsafeprotected\.com|scorecardresearch\.com|googletagmanager\.com|google-analytics\.com|"
    r"facebook\.com/tr|bat\.bing\.com|rubiconproject\.com|pubmatic\.com|casalemedia\.com|openx\.net",
    re.IGNORECASE,
)
_HTTP_RE = re.compile(r"^https?://", re.IGNORECASE)
_AMAZON_REF_RE = re.compile(r"/ref=[^/]+$", re.IGNORECASE)

_TRACKING_QUERY_PARAMS = {
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_id",
    "fbclid",
    "gclid",
    "gbraid",
    "wbraid",
    "gad_source",
    "msclkid",
    "yclid",
    "ttclid",
    "mc_cid",
    "mc_eid",
    "srsltid",
    "_ga",
    "_gl",
    "_hsenc",
    "_hsmi",
    "mkt_tok",
    "oly_enc_id",
    "oly_anon_id",
    "igshid",
    "igsh",
    "si",
    "trk",
    "trackingid",
    "ref_src",
    "ref_url",
    "ref_",
    "dib",
    "dib_tag",
    "qid",
    "sr",
    "crid",
    "sprefix",
    "content-id",
    "rnid",
    "pd_rd_r",
    "pd_rd_w",
    "pd_rd_wg",
    "pf_rd_p",
    "pf_rd_r",
    "pf_rd_s",
    "pf_rd_t",
    "pf_rd_i",
    "sca_esv",
    "ei",
    "ved",
    "uact",
    "sxsrf",
    "oq",
    "gs_lcrp",
    "gs_lp",
    "sourceid",
    "ie",
    "bih",
    "biw",
    "dpr",
    "rlz",
    "aqs",
    "sei",
    "fbs",
    "aid",
    "label",
    "sid",
    "sb_price_type",
    "from_sf",
    "hpos",
    "hapos",
    "sr_order",
    "srpvid",
    "srepoch",
    "ucfs",
    "arphpl",
    "atlas_src",
}

_DOM_READY_JS = """() => {
  const rs = document.readyState;
  const body = document.body;
  if (!body) return 'wait';
  const hasMainContent = Boolean(
    document.querySelector('main a[href], [role="main"] a[href], #search a[href], #rso a[href], article p, article h1, article h2')
  );
  if (hasMainContent) return 'ready';
  if (rs === 'loading') return 'wait';
  const interactiveLen = document.querySelectorAll(
    'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="searchbox"]'
  ).length;
  if (interactiveLen >= 3) return 'ready';
  const contentLen = document.querySelectorAll('h1, h2, h3, p, article, main, li').length;
  if (contentLen >= 3) return 'ready';
  if (rs === 'complete') {
    const hasEmptySpaRoot = interactiveLen === 0 && Boolean(document.querySelector('#root, #app, #__next'));
    if (!hasEmptySpaRoot) return 'ready';
  }
  return 'wait';
}"""


def is_noisy_ad_frame_url(raw_url: str) -> bool:
    if not raw_url or raw_url == "about:blank":
        return True
    if _NOISY_SCHEME_RE.search(raw_url):
        return True
    return bool(_NOISY_HOST_RE.search(raw_url))


def _is_tracking_query_param(key: str) -> bool:
    low = (key or "").lower()
    if not low:
        return False
    if low in _TRACKING_QUERY_PARAMS:
        return True
    return low.startswith(("utm_", "pd_rd_", "pf_rd_", "hsa_", "__mk_"))


def _strip_amazon_ref_segment(pathname: str) -> str:
    return _AMAZON_REF_RE.sub("", pathname or "/") or "/"


def _strip_tracking_query(query: str) -> str:
    if not query:
        return ""
    kept = [(k, v) for (k, v) in parse_qsl(query, keep_blank_values=True) if not _is_tracking_query_param(k)]
    return urlencode(kept, doseq=True)


def format_prompt_url(raw_url: str, max_len: int = 180) -> str:
    s = str(raw_url or "").strip()
    if not s:
        return ""
    if not _HTTP_RE.search(s):
        return f"{s[:max(1, max_len - 1)]}…" if len(s) > max_len else s
    try:
        u = urlsplit(s)
        cleaned_path = _strip_amazon_ref_segment(u.path)
        cleaned_query = _strip_tracking_query(u.query)
        clean = urlunsplit((u.scheme, u.netloc, cleaned_path, cleaned_query, u.fragment))
        if len(clean) <= max_len:
            return clean
        return f"{clean[:max(1, max_len - 1)]}…"
    except Exception:
        return f"{s[:max(1, max_len - 1)]}…" if len(s) > max_len else s


def normalize_url_for_provenance(raw_url: str, strip_tracking: bool = False) -> Optional[str]:
    s = str(raw_url or "").strip()
    if not s or not _HTTP_RE.search(s):
        return None
    try:
        u = urlsplit(s)
        host = (u.hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        port = f":{u.port}" if u.port else ""
        pathname = u.path or "/"
        if strip_tracking:
            pathname = _strip_amazon_ref_segment(pathname)
        if len(pathname) > 1 and pathname.endswith("/"):
            pathname = pathname[:-1]
        query = _strip_tracking_query(u.query) if strip_tracking else u.query
        search = f"?{query}" if query else ""
        return f"{u.scheme}://{host}{port}{pathname}{search}"
    except Exception:
        return None


def normalize_observed_url(raw_url: str) -> Optional[str]:
    raw = str(raw_url or "").strip()
    if not raw or not _HTTP_RE.search(raw):
        return None
    try:
        u = urlsplit(raw)
        host = (u.hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        port = f":{u.port}" if u.port else ""
        pathname = u.path or "/"
        if len(pathname) > 1 and pathname.endswith("/"):
            pathname = pathname[:-1]
        search = f"?{u.query}" if u.query else ""
        return f"{u.scheme}://{host}{port}{pathname}{search}"
    except Exception:
        return None


def record_observed_url(url_map: Dict[str, None], raw_url: str) -> None:
    """LRU-style ordered set backed by dict insertion order (max 2500 entries)."""
    norm = normalize_observed_url(raw_url)
    if not norm:
        return
    if norm in url_map:
        del url_map[norm]
    elif len(url_map) >= 2500:
        first_key = next(iter(url_map))
        del url_map[first_key]
    url_map[norm] = None


def resolve_viewport(
    page: Any,
    override: Optional[Tuple[int, int]] = None,
) -> Dict[str, int]:
    if override and override[0] > 0 and override[1] > 0:
        return {"width": int(override[0]), "height": int(override[1])}
    vp: Any = None
    viewport_size = getattr(page, "viewport_size", None)
    if callable(viewport_size):
        vp = viewport_size()
    elif isinstance(viewport_size, dict):
        vp = viewport_size
    if isinstance(vp, dict) and vp.get("width", 0) > 0 and vp.get("height", 0) > 0:
        return {"width": int(vp["width"]), "height": int(vp["height"])}
    return {"width": 1280, "height": 800}


def is_page_closed(page: Any) -> bool:
    is_closed = getattr(page, "is_closed", None)
    if callable(is_closed):
        try:
            return bool(is_closed())
        except Exception:
            return False
    return False


def is_frame_detached(frame: Any) -> bool:
    is_detached = getattr(frame, "is_detached", None)
    if callable(is_detached):
        try:
            return bool(is_detached())
        except Exception:
            return False
    return bool(getattr(frame, "detached", False))


async def wait_for_dom_ready_async(page: Any, max_wait_ms: int = 650) -> None:
    eval_fn = getattr(page, "evaluate", None)
    if not callable(eval_fn):
        return
    deadline = time.monotonic() + max_wait_ms / 1000.0
    while time.monotonic() < deadline:
        if is_page_closed(page):
            return
        try:
            status = await eval_fn(_DOM_READY_JS)
        except Exception as exc:
            msg = str(exc)
            if "Target closed" in msg or "Session closed" in msg:
                return
            status = "wait"
        if status in ("ready", "done"):
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        await asyncio.sleep(min(0.04, remaining))


def wait_for_dom_ready_sync(page: Any, max_wait_ms: int = 650) -> None:
    eval_fn = getattr(page, "evaluate", None)
    if not callable(eval_fn):
        return
    deadline = time.monotonic() + max_wait_ms / 1000.0
    while time.monotonic() < deadline:
        if is_page_closed(page):
            return
        try:
            status = eval_fn(_DOM_READY_JS)
        except Exception as exc:
            msg = str(exc)
            if "Target closed" in msg or "Session closed" in msg:
                return
            status = "wait"
        if status in ("ready", "done"):
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(0.04, remaining))


def normalize_hostname(url: str) -> str:
    try:
        host = (urlsplit(url).hostname or "").lower()
        return host[4:] if host.startswith("www.") else host
    except Exception:
        return ""
