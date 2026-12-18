#!/usr/bin/env python3
"""
Annotated landscape contact sheets for Amazon peers and 1688 sourcing offers.
Supports offline local image paths (for deterministic tests and cached thumbnails) as well as
HTTP/HTTPS image URLs with polite timeouts and graceful [NO IMAGE] fallback.
Outputs a crisp white 1px-hairline grid annotated with #idx, ASIN, price/promo, monthly sales,
reviews/rating, FBA/package summary, and optional visual cluster tag.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import ipaddress
import json
import math
import os
import re
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageOps

MAX_IMAGE_BYTES = 8 * 1024 * 1024  # 8 MiB hard read cap before decoding
MAX_REDIRECTS = 5
EMAIL_PII_RE = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
CN_CONTACT_PREFIX_PHONE_RE = re.compile(
    r"((?:电话|手机|微信|客服|联系|热线|tel|phone|mob|mobile|vx|wechat)\s*[:：]?\s*)1[3-9]\d(?:[\s-]?\d{4}){2}(?!\d)",
    re.IGNORECASE,
)
CN_PHONE_PII_RE = re.compile(
    r"(?<![\dA-Za-z.-])(?:"
    r"1[3-9]\d{9}"
    r"|1[3-9]\d\s\d{4}\s\d{4}"
    r"|1[3-9]\d-(?!\d{2}00-\d{2}00(?![\d]))\d{4}-\d{4}"
    r")(?![\dA-Za-z.-]|\s*(?:mm|cm|in|ft|kg|lb|ml|px|毫米|厘米)\b)",
    re.IGNORECASE,
)


def _is_public_http_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    host = parsed.hostname
    if not host:
        return False
    lower_host = host.strip().lower()
    if lower_host in ("localhost", "localhost.localdomain") or lower_host.endswith(".local"):
        return False
    try:
        port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (OSError, ValueError):
        return False
    if not infos:
        return False
    for info in infos:
        addr_str = info[4][0]
        try:
            ip = ipaddress.ip_address(addr_str)
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
                ip = ip.ipv4_mapped
            if not ip.is_global or ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified:
                return False
        except ValueError:
            return False
    return True


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self) -> None:
        self._hops = 0

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._hops += 1
        if self._hops > MAX_REDIRECTS:
            raise urllib.error.URLError("Too many redirects")
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        if not _is_public_http_url(resolved):
            raise urllib.error.URLError("Redirect target blocked by destination policy")
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def _read_bounded(resp, max_bytes: int = MAX_IMAGE_BYTES) -> bytes | None:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = resp.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        # Windows clean sans / CJK-capable fonts
        "C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
        "C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf",
        # Linux CI standard fonts
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc" if bold else "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    ]
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def safe_text(value: Any, fallback: str = "-") -> str:
    if value is None:
        return fallback
    text = str(value).strip()
    return text if text else fallback


def fmt_money(value: Any) -> str:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return f"${value:.2f}"
    return "-"


def fmt_cny(value: Any) -> str:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return f"¥{value:.2f}"
    return "-"


def scrub_pii_label(value: Any, fallback: str = "") -> str:
    raw = safe_text(value, fallback)
    if not raw or raw == fallback:
        return raw
    scrubbed = EMAIL_PII_RE.sub("[REDACTED]", raw)
    scrubbed = CN_CONTACT_PREFIX_PHONE_RE.sub(r"\1[REDACTED]", scrubbed)
    scrubbed = CN_PHONE_PII_RE.sub("[REDACTED]", scrubbed)
    return scrubbed


def _first_finite(item: dict[str, Any], keys: tuple[str, ...]) -> float | int | None:
    for k in keys:
        v = item.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
            return v
    return None


def _format_coupon_badge(item: dict[str, Any]) -> str:
    pct = _first_finite(item, ("ongoing_coupon_pct", "coupon_pct"))
    if pct is not None and 0 < pct < 1:
        return f"Coupon {round(pct * 100):g}%"
    if pct is not None and 1 <= pct < 100:
        return f"Coupon {pct:g}%"
    usd = _first_finite(item, ("ongoing_coupon_usd", "coupon_usd"))
    if usd is not None and usd > 0:
        return f"Coupon -${usd:g}"
    raw_cpn = item.get("coupon")
    if isinstance(raw_cpn, (int, float)) and not isinstance(raw_cpn, bool) and math.isfinite(raw_cpn) and raw_cpn > 0:
        return f"Coupon -${raw_cpn:g}"
    if isinstance(raw_cpn, str) and raw_cpn.strip() and raw_cpn.strip() != "0":
        cleaned = scrub_pii_label(raw_cpn.strip(), "")
        if cleaned:
            prefix = "" if cleaned.lower().startswith("coupon") else "Coupon "
            return truncate(f"{prefix}{cleaned}", 18)
    return ""


def scrub_pii_id(value: Any, fallback: str = "") -> str:
    raw = safe_text(value, fallback)
    if not raw or raw == fallback:
        return raw
    return EMAIL_PII_RE.sub("[REDACTED]", raw)


def detect_sheet_mode(raw: Any, items: list[dict[str, Any]], explicit_mode: str = "auto") -> str:
    norm = (explicit_mode or "auto").strip().lower()
    if norm in ("amazon", "1688"):
        return norm
    if isinstance(raw, dict):
        raw_mode = str(raw.get("mode") or raw.get("sheet_mode") or "").strip().lower()
        if raw_mode in ("amazon", "1688"):
            return raw_mode
        if isinstance(raw.get("offers"), list):
            return "1688"
        if any(isinstance(raw.get(k), list) for k in ("listings", "candidates", "mainstream_pool")) or (
            isinstance(raw.get("analysis"), dict) and isinstance(raw["analysis"].get("mainstream_pool"), list)
        ):
            return "amazon"
    has_amazon_fields = any(
        isinstance(it, dict)
        and any(k in it for k in ("asin", "price_usd", "list_price_usd", "net_price_usd", "fba_fee_usd"))
        for it in items
    )
    if has_amazon_fields:
        return "amazon"
    has_1688 = any(
        isinstance(it, dict) and any(k in it for k in ("offer_id", "price_cny", "unit_price_cny"))
        for it in items
    )
    if has_1688:
        return "1688"
    return "amazon"


def fmt_int(value: Any) -> str:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return f"{int(round(value)):,}"
    return "-"


def truncate(text: str, limit: int) -> str:
    clean = " ".join(text.split())
    if len(clean) <= limit:
        return clean
    return clean[: max(1, limit - 1)].rstrip() + "..."


def truncate_to_width(draw: ImageDraw.ImageDraw, text: str, font: Any, max_width_px: int) -> str:
    clean = " ".join(text.split())
    if not clean or max_width_px <= 0:
        return ""
    if draw.textlength(clean, font=font) <= max_width_px:
        return clean
    ellipsis = "..."
    ell_w = draw.textlength(ellipsis, font=font)
    budget = max(0.0, max_width_px - ell_w)
    lo, hi = 0, len(clean)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if draw.textlength(clean[:mid], font=font) <= budget:
            lo = mid
        else:
            hi = mid - 1
    return (clean[:lo].rstrip() + ellipsis) if lo > 0 else ellipsis


def wrap_to_width(draw: ImageDraw.ImageDraw, text: str, font: Any, max_width_px: int, max_lines: int = 2) -> list[str]:
    clean = " ".join(text.split())
    if not clean or max_width_px <= 0 or max_lines < 1:
        return []
    lines: list[str] = []
    remaining = clean
    for line_idx in range(max_lines):
        if not remaining:
            break
        if draw.textlength(remaining, font=font) <= max_width_px:
            lines.append(remaining)
            remaining = ""
            break
        if line_idx == max_lines - 1:
            lines.append(truncate_to_width(draw, remaining, font, max_width_px))
            remaining = ""
            break
        lo, hi = 1, len(remaining)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if draw.textlength(remaining[:mid], font=font) <= max_width_px:
                lo = mid
            else:
                hi = mid - 1
        chunk = remaining[:lo].rstrip()
        if not chunk:
            chunk = remaining[:1]
            lo = 1
        lines.append(chunk)
        remaining = remaining[lo:].lstrip()
    return lines


def fetch_image(item: dict[str, Any], base_dir: Path, offline: bool, timeout: float) -> tuple[Image.Image | None, str]:
    local_path = item.get("image_path")
    if isinstance(local_path, str) and local_path.strip():
        p = Path(local_path.strip())
        if not p.is_absolute():
            cand = base_dir / p
            p = cand if cand.exists() else Path.cwd() / p
        if p.exists():
            try:
                with Image.open(p) as img:
                    return ImageOps.exif_transpose(img).convert("RGB"), "local"
            except OSError:
                return None, "local_unreadable"

    url = item.get("image_url")
    if not offline and isinstance(url, str) and url.strip().lower().startswith(("http://", "https://")):
        clean_url = url.strip()
        if not _is_public_http_url(clean_url):
            return None, "http_blocked"
        req = urllib.request.Request(
            clean_url,
            headers={"User-Agent": "Mozilla/5.0 (compatible; ProductSelectionContactSheet/1.0)"},
        )
        opener = urllib.request.build_opener(_SafeRedirectHandler())
        try:
            with opener.open(req, timeout=timeout) as resp:
                final_url = getattr(resp, "geturl", lambda: clean_url)()
                if not _is_public_http_url(final_url):
                    return None, "http_blocked"
                data = _read_bounded(resp, MAX_IMAGE_BYTES)
                if data is None:
                    return None, "http_too_large"
            with Image.open(io.BytesIO(data)) as img:
                return ImageOps.exif_transpose(img).convert("RGB"), "http"
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            return None, "http_failed"

    return None, "missing"


def render_contact_sheet(
    items: list[dict[str, Any]],
    output_path: Path,
    *,
    title: str | None = None,
    mode: str = "amazon",
    cols: int | None = None,
    rows: int | None = None,
    cell_width: int | None = None,
    cell_height: int | None = None,
    base_dir: Path | None = None,
    offline: bool = False,
    timeout: float = 10.0,
    originals_dir: Path | None = None,
) -> dict[str, Any]:
    resolved_mode = (mode or "amazon").strip().lower()
    if resolved_mode not in ("amazon", "1688"):
        raise ValueError("mode must be 'amazon' or '1688'.")
    cols = 8 if cols is None else cols
    rows = (3 if resolved_mode == "1688" else 2) if rows is None else rows
    default_title = "Gate-1B 1688 Search Offers Contact Sheet" if resolved_mode == "1688" else "Stage-2 Visual Peer Contact Sheet"
    resolved_title = scrub_pii_label(title, default_title) or default_title
    if cols < 1 or rows < 1:
        raise ValueError("cols and rows must be positive integers.")
    max_items = min(cols * rows, 40) if resolved_mode == "1688" else (cols * rows)
    if len(items) > max_items:
        pages = []
        for offset in range(0, len(items), max_items):
            page_number = len(pages) + 1
            page_path = output_path if offset == 0 else output_path.with_name(f"{output_path.stem}-{page_number}{output_path.suffix}")
            tiles = [dict(item, tile_index=i + 1) for i, item in enumerate(items[offset:offset + max_items])]
            page = render_contact_sheet(tiles, page_path, title=title, mode=mode, cols=cols, rows=rows,
                                        cell_width=cell_width, cell_height=cell_height, base_dir=base_dir,
                                        offline=offline, timeout=timeout, originals_dir=originals_dir)
            pages.append(page)
        return {**pages[0], "pages": pages, "items_total": len(items), "items_rendered": len(items),
                "images_loaded": sum(page["images_loaded"] for page in pages),
                "images_missing": sum(page["images_missing"] for page in pages),
                "rows": [dict(row, sheet_index=i) for i, page in enumerate(pages, 1) for row in page["rows"]]}
    selected = items
    actual_rows = max(1, (len(selected) + cols - 1) // cols) if selected else 1

    header_h, pad, gap = 56, 8, 4
    canvas_w = 1536 if cell_width is None else pad * 2 + cols * cell_width + (cols - 1) * gap
    canvas_h = 768 if cell_height is None else header_h + pad * 2 + rows * cell_height + (rows - 1) * gap
    cell_width = (canvas_w - pad * 2 - (cols - 1) * gap) // cols
    cell_height = (canvas_h - header_h - pad * 2 - (rows - 1) * gap) // rows

    canvas = Image.new("RGB", (canvas_w, canvas_h), (255, 255, 255))
    draw = ImageDraw.Draw(canvas)

    font_title = load_font(20, bold=True)
    font_sub = load_font(13, bold=False)
    font_badge = load_font(14, bold=True)
    font_meta = load_font(13, bold=True)
    font_small = load_font(12, bold=False)

    # Crisp header bar with 1px hairline rule
    draw.text((pad, 14), truncate_to_width(draw, resolved_title, font_title, canvas_w - pad * 2), fill=(17, 17, 17), font=font_title)
    unit_label = "1688 offers" if resolved_mode == "1688" else "peers"
    subtitle = f"Showing {len(selected)} of {len(items)} {unit_label} | Grid {cols}x{actual_rows} | Mode: {'offline' if offline else 'online+local'}"
    draw.text((pad, 41), subtitle, fill=(102, 102, 102), font=font_sub)
    draw.line([(0, header_h - 1), (canvas_w, header_h - 1)], fill=(224, 224, 224), width=1)

    loaded = 0
    missing = 0
    resolved_base = base_dir or Path.cwd()
    manifest_rows: list[dict[str, Any]] = []
    gallery_views: dict[int, list[int]] = {}
    shared_photos: dict[str, Image.Image] = {}
    observed_children_by_parent: dict[str, set[str]] = {}
    if resolved_mode == "amazon":
        for raw_it in items:
            if not isinstance(raw_it, dict):
                continue
            p_raw = safe_text(raw_it.get("parent_asin") or raw_it.get("parent") or raw_it.get("parentAsin"), "").upper()
            a_raw = safe_text(raw_it.get("asin") or raw_it.get("candidate_id") or raw_it.get("id"), "").upper()
            if p_raw:
                observed_children_by_parent.setdefault(p_raw, set()).add(a_raw or p_raw)

    for i, item in enumerate(selected):
        r = i // cols
        c = i % cols
        x0 = pad + c * (cell_width + gap)
        y0 = header_h + pad + r * (cell_height + gap)
        x1 = x0 + cell_width
        y1 = y0 + cell_height

        # Hairline cell border
        draw.rectangle([x0, y0, x1 - 1, y1 - 1], fill=(255, 255, 255), outline=(224, 224, 224), width=1)

        footer_h = min(98 if resolved_mode == "1688" else 122, cell_height // 2)
        img_box_h = cell_height - footer_h
        img_pad = 10
        img_w = cell_width - img_pad * 2
        img_h = max(1, img_box_h - img_pad * 2)

        # Keep each tile's own ASIN, title, price and gallery. Share just the
        # decoded Amazon photo when the exact URL occurs again on this sheet.
        url = item.get("image_url") if resolved_mode == "amazon" and not item.get("image_path") else None
        if isinstance(url, str) and url in shared_photos:
            img, source_kind = shared_photos[url], "http"
        else:
            img, source_kind = fetch_image(item, resolved_base, offline=offline, timeout=timeout)
            if source_kind == "http" and url and any(row.get("image_url") == url for row in selected[i + 1:]):
                shared_photos[url] = img
        if img is not None:
            loaded += 1
            if originals_dir is not None:
                originals_dir.mkdir(parents=True, exist_ok=True)
                stem = f"{output_path.stem}-{i + 1}"
                img.save(originals_dir / f"{stem}.png", format="PNG")
                for j, url in enumerate(item.get("gallery_urls") or []):
                    extra, _ = fetch_image({"image_url": url}, resolved_base, offline=offline, timeout=timeout)
                    if extra is not None:
                        extra.save(originals_dir / f"{stem}-view-{j}.png", format="PNG")
                        gallery_views.setdefault(i, []).append(j)
            thumb = ImageOps.contain(img, (img_w, img_h))
            tx = x0 + img_pad + (img_w - thumb.width) // 2
            ty = y0 + img_pad + (img_h - thumb.height) // 2
            canvas.paste(thumb, (tx, ty))
        else:
            missing += 1
            draw.rectangle(
                [x0 + img_pad, y0 + img_pad, x1 - img_pad, y0 + img_box_h - img_pad],
                fill=(246, 246, 246),
                outline=(216, 216, 216),
                width=1,
            )
            draw.text((x0 + cell_width // 2 - 42, y0 + img_box_h // 2 - 8), "[NO IMAGE]", fill=(120, 120, 120), font=font_badge)

        # Top-left index badge: 1688 mode uses exact integer tile_index (1..40); Amazon mode preserves legacy non-integer idx strings (e.g. "#A7").
        idx_num = item.get("tile_index") if item.get("tile_index") is not None else item.get("idx", i + 1)
        if resolved_mode == "1688":
            tile_int = int(idx_num) if isinstance(idx_num, int) and not isinstance(idx_num, bool) and 1 <= idx_num <= 40 else (i + 1)
            idx_label = f"#{tile_int:02d}"
            badge_w_left = 46
        else:
            tile_int = int(idx_num) if isinstance(idx_num, int) and not isinstance(idx_num, bool) else (i + 1)
            if isinstance(item.get("idx"), str) and not item["idx"].isdigit():
                idx_num = item["idx"]
            idx_label = f"#{int(idx_num):02d}" if isinstance(idx_num, int) and not isinstance(idx_num, bool) else f"#{truncate(scrub_pii_label(idx_num, str(i + 1)), 8)}"
            badge_w_left = max(46, len(idx_label) * 10 + 16)
        draw.rectangle([x0 + 8, y0 + 8, x0 + 8 + badge_w_left, y0 + 32], fill=(17, 17, 17))
        draw.text((x0 + 16, y0 + 12), idx_label, fill=(255, 255, 255), font=font_badge)

        # Hairline divider before metadata footer
        fy = y0 + img_box_h
        draw.line([(x0, fy), (x1 - 1, fy)], fill=(232, 232, 232), width=1)

        if resolved_mode == "1688":
            factory_badge = scrub_pii_label(
                item.get("factory_badge") or item.get("supplier_tag") or item.get("factory_type") or item.get("cluster"),
                "",
            )
            if factory_badge:
                max_badge_box_w = max(56, cell_width - 74)
                badge_text = truncate_to_width(draw, factory_badge, font_small, max_badge_box_w - 16)
                badge_text_w = int(math.ceil(draw.textlength(badge_text, font=font_small)))
                badge_w = min(max_badge_box_w, max(48, badge_text_w + 16))
                badge_x0 = x1 - badge_w - 8
                draw.rectangle([badge_x0, y0 + 8, x1 - 8, y0 + 32], fill=(242, 244, 247), outline=(180, 188, 198), width=1)
                draw.text((badge_x0 + 8, y0 + 12), badge_text, fill=(25, 45, 70), font=font_small)

            offer_id = scrub_pii_id(item.get("offer_id") or item.get("id"), f"OFFER-{i + 1}")
            raw_price_cny = item.get("price_cny", item.get("unit_price_cny", item.get("price")))
            price_cny = (
                float(raw_price_cny)
                if isinstance(raw_price_cny, (int, float)) and not isinstance(raw_price_cny, bool) and math.isfinite(raw_price_cny) and raw_price_cny > 0
                else None
            )
            raw_price_cny_max = item.get("price_cny_max", item.get("max_price_cny"))
            price_cny_max = (
                float(raw_price_cny_max)
                if isinstance(raw_price_cny_max, (int, float)) and not isinstance(raw_price_cny_max, bool) and math.isfinite(raw_price_cny_max) and raw_price_cny_max > 0
                else None
            )
            raw_moq = item.get("moq", item.get("moq_qty", item.get("min_order_qty")))
            moq = int(raw_moq) if isinstance(raw_moq, int) and not isinstance(raw_moq, bool) and raw_moq >= 1 else None
            province = scrub_pii_label(item.get("province") or item.get("location_province") or item.get("city"), "")
            clean_full_title = scrub_pii_label(item.get("title") or item.get("offer_title"), "")
            item_title = truncate(clean_full_title, 48)
            raw_factory_id = item.get("factory_id")
            safe_factory_id = scrub_pii_id(raw_factory_id, "") if raw_factory_id is not None else ""
            if safe_factory_id == "[REDACTED]":
                safe_factory_id = ""

            price_str = fmt_cny(price_cny)
            if price_cny is not None and price_cny_max is not None and price_cny_max > price_cny + 0.005:
                price_str = f"{fmt_cny(price_cny)}-{fmt_cny(price_cny_max)}"

            text_max_w = max(80, cell_width - 20)
            line1 = f"{price_str} | MOQ {fmt_int(moq)}"
            line2 = f"ID {truncate(offer_id, 20)}" + (f" | {truncate(province, 10)}" if province else "")
            draw.text((x0 + 10, fy + 8), truncate_to_width(draw, line1, font_meta, text_max_w), fill=(17, 17, 17), font=font_meta)
            draw.text((x0 + 10, fy + 29), truncate_to_width(draw, line2, font_small, text_max_w), fill=(55, 55, 55), font=font_small)
            if clean_full_title:
                title_lines = wrap_to_width(draw, clean_full_title, font_small, text_max_w, max_lines=2)
                for t_idx, t_line in enumerate(title_lines):
                    draw.text((x0 + 10, fy + 50 + t_idx * 18), t_line, fill=(102, 102, 102), font=font_small)

            manifest_rows.append(
                {
                    "idx": tile_int,
                    "tile_index": tile_int,
                    "rendered_tile_label": idx_label,
                    "offer_id": offer_id,
                    "price_cny": price_cny,
                    "moq": moq,
                    "title": item_title or None,
                    "factory_badge": factory_badge or None,
                    "factory_id": safe_factory_id or None,
                    "province": province or None,
                    "image_status": source_kind,
                    "rendered_price_label": price_str,
                }
            )
            continue

        # Optional cluster badge at the top right of each Amazon tile.
        raw_cluster = item.get("cluster")
        cluster = scrub_pii_label(raw_cluster, "") if isinstance(raw_cluster, str) and raw_cluster.strip() else None
        if cluster:
            cl_text = truncate(cluster, 14)
            cl_w = max(56, len(cl_text) * 8 + 16)
            draw.rectangle([x1 - cl_w - 8, y0 + 8, x1 - 8, y0 + 32], fill=(242, 244, 247), outline=(180, 188, 198), width=1)
            draw.text((x1 - cl_w, y0 + 12), cl_text, fill=(25, 45, 70), font=font_small)

        asin = scrub_pii_id(item.get("asin") or item.get("candidate_id") or item.get("id"), f"ITEM-{i + 1}")
        raw_parent = safe_text(item.get("parent_asin") or item.get("parent") or item.get("parentAsin"), "")
        parent_asin = scrub_pii_id(raw_parent, "").upper() if raw_parent else ""
        raw_vars = _first_finite(item, ("variations", "variationCount", "variant_count"))
        total_variations = int(raw_vars) if raw_vars is not None and raw_vars >= 1 else None
        raw_obs_children = _first_finite(item, ("observed_child_count", "observed_variant_count"))
        observed_variant_count = (
            int(raw_obs_children)
            if raw_obs_children is not None and raw_obs_children >= 1
            else (len(observed_children_by_parent.get(parent_asin, set())) if parent_asin else None)
        )
        parent_variant_badge = ""
        if parent_asin and total_variations is not None:
            parent_variant_badge = f"Parent {parent_asin} ({observed_variant_count or 1}/{total_variations} variants)"
        elif total_variations is not None and total_variations > 1:
            parent_variant_badge = f"Parent ({observed_variant_count or 1}/{total_variations} variants)"
        elif parent_asin and parent_asin != asin.upper():
            parent_variant_badge = f"Parent {parent_asin}"

        coupon_badge = _format_coupon_badge(item)
        if coupon_badge:
            cpn_box_w = min(max(64, cell_width // 2), int(math.ceil(draw.textlength(coupon_badge, font=font_small))) + 14)
            draw.rectangle([x0 + 8, fy - 28, x0 + 8 + cpn_box_w, fy - 4], fill=(236, 253, 243), outline=(110, 205, 145), width=1)
            draw.text((x0 + 15, fy - 24), truncate_to_width(draw, coupon_badge, font_small, cpn_box_w - 12), fill=(15, 95, 50), font=font_small)

        if parent_variant_badge:
            pv_max_w = max(80, cell_width - (16 + (cell_width // 2 if coupon_badge else 0)))
            pv_short = truncate_to_width(draw, parent_variant_badge, font_small, pv_max_w - 12)
            pv_box_w = min(pv_max_w, int(math.ceil(draw.textlength(pv_short, font=font_small))) + 14)
            pv_x0 = x1 - pv_box_w - 8
            draw.rectangle([pv_x0, fy - 28, x1 - 8, fy - 4], fill=(254, 249, 235), outline=(230, 190, 110), width=1)
            draw.text((pv_x0 + 7, fy - 24), pv_short, fill=(115, 70, 10), font=font_small)

        list_price = _first_finite(item, ("list_price_usd", "price_usd", "price"))
        net_price = _first_finite(item, ("net_price_usd", "promo_price_usd", "net_effective_price_usd"))
        if list_price is None and net_price is not None:
            list_price = net_price
        discount_usd = _first_finite(item, ("discount_usd",))
        if net_price is None and list_price is not None and discount_usd is not None and discount_usd > 0:
            net_price = round(list_price - discount_usd, 2)
        promo_text = scrub_pii_label(item.get("promo_text"), "")

        price_str = fmt_money(list_price)
        if isinstance(net_price, (int, float)) and isinstance(list_price, (int, float)) and net_price < list_price - 0.005:
            price_str = f"{fmt_money(net_price)} (list {fmt_money(list_price)})"
        elif isinstance(net_price, (int, float)) and list_price is None:
            price_str = fmt_money(net_price)
        if promo_text:
            price_str = f"{price_str} [{truncate(promo_text, 14)}]"
        elif coupon_badge:
            price_str = f"{price_str} [{coupon_badge}]"

        sales = _first_finite(item, ("monthly_units", "monthlySales", "sales_30d", "units", "sales"))
        ratings_count = _first_finite(item, ("ratings", "rating_count"))
        written_reviews = _first_finite(item, ("reviews", "review_count"))
        reviews = written_reviews if written_reviews is not None else ratings_count
        rating = _first_finite(item, ("rating",))
        rating_str = f"{rating:.1f}*" if isinstance(rating, (int, float)) else "-"
        fulfill = scrub_pii_label(item.get("fulfillment_channel", item.get("fulfillment")), "UNKNOWN")
        fba_fee = _first_finite(item, ("fba_fee_usd",))
        fba_str = f"FBA {fmt_money(fba_fee)}" if isinstance(fba_fee, (int, float)) else fulfill
        raw_dims = scrub_pii_label(item.get("pkgDimensions", item.get("pkg_dimensions")), "")
        raw_wt = scrub_pii_label(item.get("pkgWeight", item.get("pkg_weight")), "")
        fallback_pkg = " / ".join(p for p in (raw_dims, raw_wt) if p)
        pkg = scrub_pii_label(item.get("pkg_summary"), fallback_pkg)
        item_title = truncate(scrub_pii_label(item.get("title"), ""), 46)

        if ratings_count is not None and written_reviews is not None and int(ratings_count) != int(written_reviews):
            rev_summary = f"Ratings {fmt_int(ratings_count)}/Rev {fmt_int(written_reviews)} ({rating_str})"
        elif ratings_count is not None and written_reviews is None:
            rev_summary = f"Ratings {fmt_int(ratings_count)} ({rating_str})"
        else:
            rev_summary = f"Rev {fmt_int(reviews)} ({rating_str})"

        line1 = f"{asin} | {price_str}"
        line2 = f"Sales {fmt_int(sales)}/mo | {rev_summary}"
        line3_parts = [fba_str]
        if parent_variant_badge:
            line3_parts.append(truncate(parent_variant_badge, 24))
        elif pkg:
            line3_parts.append(truncate(pkg, 28))
        line3 = " | ".join(p for p in line3_parts if p)

        text_max_w = max(80, cell_width - 20)
        draw.text((x0 + 10, fy + 8), truncate_to_width(draw, line1, font_meta, text_max_w), fill=(17, 17, 17), font=font_meta)
        draw.text((x0 + 10, fy + 30), truncate_to_width(draw, line2, font_small, text_max_w), fill=(55, 55, 55), font=font_small)
        draw.text((x0 + 10, fy + 50), truncate_to_width(draw, line3, font_small, text_max_w), fill=(90, 90, 90), font=font_small)
        if item_title:
            draw.text((x0 + 10, fy + 72), truncate_to_width(draw, item_title, font_small, text_max_w), fill=(102, 102, 102), font=font_small)

        effective_price = net_price if isinstance(net_price, (int, float)) else list_price
        manifest_rows.append(
            {
                "idx": idx_num,
                "tile_index": tile_int,
                "rendered_tile_label": idx_label,
                "asin": asin,
                "parent_asin": parent_asin or None,
                "variations": total_variations,
                "observed_variant_count": observed_variant_count,
                "parent_variant_badge": parent_variant_badge or None,
                "coupon_badge": coupon_badge or None,
                "image_status": source_kind,
                "list_price_usd": list_price,
                "net_price_usd": effective_price,
                "price_usd": list_price,
                "promo_price_usd": net_price,
                "promo_text": promo_text or None,
                "monthly_units": sales,
                "sales_30d": sales,
                "ratings": ratings_count if ratings_count is not None else reviews,
                "reviews": reviews,
                "rating": rating,
                "fulfillment": fulfill,
                "fba_fee_usd": fba_fee,
                "cluster": cluster,
                "rendered_price_label": price_str,
            }
        )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(output_path, format="PNG", optimize=True)
    sha = hashlib.sha256(output_path.read_bytes()).hexdigest()
    return {
        "ok": True,
        "mode": resolved_mode,
        "title": resolved_title,
        "cols": cols,
        "grid_rows": rows,
        "actual_rows": actual_rows,
        "output_path": str(output_path),
        "sha256": sha,
        "items_total": len(items),
        "items_rendered": len(selected),
        "images_loaded": loaded,
        "images_missing": missing,
        "width": canvas_w,
        "height": canvas_h,
        "rows": manifest_rows,
        **({"gallery_views": gallery_views} if gallery_views else {}),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Render landscape peer or 1688 offer sheets, paging long lists in their original order.")
    parser.add_argument("--input", required=True, help="JSON file containing a list of items/offers or { title, offers[]|items[] }.")
    parser.add_argument("--output", required=True, help="Output PNG file path.")
    parser.add_argument("--title", default=None, help="Header title override.")
    parser.add_argument("--mode", choices=("auto", "amazon", "1688"), default="auto", help="Sheet mode: auto (default), amazon (8x2), or 1688 (8x3).")
    parser.add_argument("--cols", type=int, default=None, help="Grid columns (default: 8).")
    parser.add_argument("--rows", type=int, default=None, help="Grid rows (default: 2 for amazon, 3 for 1688).")
    parser.add_argument("--cell-width", type=int, default=None, help="Override the cell width in pixels (default canvas width: 1536).")
    parser.add_argument("--cell-height", type=int, default=None, help="Override the cell height in pixels (default canvas height: 768).")
    parser.add_argument("--timeout", type=float, default=10.0, help="HTTP fetch timeout in seconds.")
    parser.add_argument("--offline", action="store_true", help="Disable HTTP image fetches; only load local image_path.")
    parser.add_argument("--originals-dir", help="Keep full-resolution decoded source photos beside generated evidence.")
    parser.add_argument("--manifest-out", default=None, help="Optional JSON manifest output path.")
    args = parser.parse_args(argv)

    in_path = Path(args.input).resolve()
    try:
        raw_text = in_path.read_text(encoding="utf-8")
    except OSError:
        raise ValueError(f"Unable to read input JSON file ({in_path.name}).")
    try:
        raw = json.loads(raw_text)
    except json.JSONDecodeError:
        raise ValueError(f"Invalid JSON syntax in input file ({in_path.name}).")

    if isinstance(raw, list):
        items = raw
        in_title = None
    elif isinstance(raw, dict) and any(isinstance(raw.get(key), list) for key in ("offers", "listings", "candidates", "items")):
        items = next(raw[key] for key in ("offers", "listings", "candidates", "items") if isinstance(raw.get(key), list))
        in_title = raw.get("title")
    elif isinstance(raw, dict) and isinstance(raw.get("mainstream_pool"), list):
        items = raw["mainstream_pool"]
        in_title = raw.get("title")
    elif isinstance(raw, dict) and isinstance(raw.get("analysis"), dict) and isinstance(raw["analysis"].get("mainstream_pool"), list):
        items = raw["analysis"]["mainstream_pool"]
        in_title = raw.get("title")
    else:
        raise ValueError("Expected a listing/offer array, offers[], listings[], candidates[], items[], or a price-band mainstream_pool[].")

    resolved_mode = detect_sheet_mode(raw, items, args.mode)
    title = args.title or (str(in_title) if in_title else None)
    summary = render_contact_sheet(
        items,
        Path(args.output).resolve(),
        title=title,
        mode=resolved_mode,
        cols=args.cols,
        rows=args.rows,
        cell_width=args.cell_width,
        cell_height=args.cell_height,
        base_dir=in_path.parent,
        offline=args.offline,
        timeout=args.timeout,
        originals_dir=Path(args.originals_dir) if args.originals_dir else None,
    )
    if args.manifest_out:
        m_path = Path(args.manifest_out).resolve()
        m_path.parent.mkdir(parents=True, exist_ok=True)
        m_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Emit compact ASCII-safe JSON summary to stdout (without raw local username paths).
    stdout_summary = {k: v for k, v in summary.items() if k != "output_path"}
    if "pages" in summary:
        stdout_summary["pages"] = [{k: v for k, v in page.items() if k != "output_path"} |
                                   {"output_name": Path(page["output_path"]).name} for page in summary["pages"]]
    stdout_summary["output_name"] = Path(summary["output_path"]).name
    sys.stdout.write(json.dumps(stdout_summary, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ValueError as exc:
        sys.stderr.write(f"render_contact_sheet.py failed: {exc}\n")
        raise SystemExit(2)
    except OSError as exc:
        err_name = type(exc).__name__
        sys.stderr.write(f"render_contact_sheet.py failed ({err_name}): I/O error.\n")
        raise SystemExit(2)
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"render_contact_sheet.py failed ({type(exc).__name__}).\n")
        raise SystemExit(2)
