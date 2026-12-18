"""Extract embedded rasters or render vector drawing pages from identified US design patent drawing sheets."""

import argparse
import json
import re
from pathlib import Path

from PIL import Image, ImageDraw
from pypdf import PdfReader


SHEET_HEADER = re.compile(r"\bSheet\s+(\d+)\s+of\s+(\d+)\b", re.IGNORECASE)
SHEET_COUNT = re.compile(r"\b(\d+)\s+Drawing\s+Sheets?\b", re.IGNORECASE)
VECTOR_PATH_OP_RE = re.compile(
    rb"(?:^|[\s\[\]()<>])(?:-?\d+(?:\.\d+)?\s+){2,6}(?:m|l|c|v|y|re)(?=[\s\[\]()<>]|$)",
    re.MULTILINE,
)
VECTOR_CMD_TOKEN_RE = re.compile(rb"(-?\d+(?:\.\d+)?|[A-Za-z*']+)")


def drawing_pages(reader, published_count, indexed_count):
    headers = []
    cover_counts = set()
    counts = {published_count} if published_count else set()
    max_cover_pages = min(2, len(reader.pages))
    first_numbered_sheet_page = None
    for page_index, page in enumerate(reader.pages):
        text = page.extract_text() or ""
        header = SHEET_HEADER.search(text)
        if header:
            number, count = map(int, header.groups())
            if not 1 <= number <= count:
                raise ValueError("Invalid drawing-sheet header")
            headers.append((page_index, number))
            counts.add(count)
            if first_numbered_sheet_page is None:
                first_numbered_sheet_page = page_index
        elif page_index < max_cover_pages and first_numbered_sheet_page is None:
            # Scope "N Drawing Sheets" strictly to patent cover pages (pages[:2]) so body-text citations
            # like "prior patent with 12 Drawing Sheets" never corrupt total sheet count.
            cover_counts.update(int(value) for value in SHEET_COUNT.findall(text))
    if not counts:
        counts.update(cover_counts)
    elif cover_counts and len(cover_counts) == 1:
        counts.update(cover_counts)
    if not counts and indexed_count and len(reader.pages) == indexed_count + 1:
        # Without an independent total, the index must cover every page after the cover.
        # An unexplained second page could be the first drawing of a truncated index.
        counts.add(indexed_count)
    if len(counts) != 1:
        raise ValueError("The PDF and publication do not establish one total drawing-sheet count")
    count = counts.pop()
    # Scanned USPTO grants place the drawing sheets after the cover/claims.
    # When text survives, each numbered header independently identifies sheet 1.
    starts = {page_index - (number - 1) for page_index, number in headers}
    if len(starts) > 1:
        raise ValueError("The PDF drawing-sheet headers disagree on their order")
    first = starts.pop() if starts else len(reader.pages) - count
    if not headers and not 1 <= first <= 2:
        raise ValueError("Expected one or two preliminary pages before scanned drawings")
    if count <= 0 or first < 0 or first + count > len(reader.pages):
        raise ValueError("The PDF does not contain the complete drawing-sheet range")
    return range(first, first + count)


def _try_render_pdf_page_external(pdf_path: Path, page_index: int, out_path: Path) -> bool:
    try:
        import pypdfium2 as pdfium  # type: ignore

        doc = pdfium.PdfDocument(str(pdf_path))
        try:
            page = doc[page_index]
            bitmap = page.render(scale=2.0)
            pil_img = bitmap.to_pil()
            pil_img.save(out_path, format="PNG")
            return True
        finally:
            doc.close()
    except Exception:
        pass
    try:
        import fitz  # type: ignore

        doc = fitz.open(str(pdf_path))
        try:
            page = doc.load_page(page_index)
            pix = page.get_pixmap(dpi=180, alpha=False)
            pix.save(str(out_path))
            return True
        finally:
            doc.close()
    except Exception:
        return False


def _render_vector_content_stream(page, out_path: Path) -> bool:
    contents = page.get_contents()
    if contents is None:
        return False
    raw_data = contents.get_data() if hasattr(contents, "get_data") else b""
    if not raw_data or not VECTOR_PATH_OP_RE.search(raw_data):
        return False

    mediabox = page.mediabox
    x0 = float(mediabox.left)
    y0 = float(mediabox.bottom)
    width_pt = max(1.0, float(mediabox.width))
    height_pt = max(1.0, float(mediabox.height))
    scale = 2.0
    img_w = max(64, int(round(width_pt * scale)))
    img_h = max(64, int(round(height_pt * scale)))

    canvas = Image.new("RGB", (img_w, img_h), (255, 255, 255))
    draw = ImageDraw.Draw(canvas)

    def to_px(pt_x: float, pt_y: float, ctm: tuple[float, float, float, float, float, float]) -> tuple[float, float]:
        a, b, c, d, e, f = ctm
        tx = a * pt_x + c * pt_y + e
        ty = b * pt_x + d * pt_y + f
        return ((tx - x0) * scale, (height_pt - (ty - y0)) * scale)

    ctm = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    ctm_stack = []
    operands: list[float] = []
    subpaths: list[list[tuple[float, float]]] = []
    current_subpath: list[tuple[float, float]] = []
    drew_any = False

    for match in VECTOR_CMD_TOKEN_RE.finditer(raw_data):
        tok = match.group(1)
        if tok[:1] in b"-0123456789.":
            try:
                operands.append(float(tok))
                continue
            except ValueError:
                pass
        op = tok.decode("latin1", errors="ignore")
        if op == "q":
            ctm_stack.append(ctm)
        elif op == "Q" and ctm_stack:
            ctm = ctm_stack.pop()
        elif op == "cm" and len(operands) >= 6:
            a2, b2, c2, d2, e2, f2 = operands[-6:]
            a1, b1, c1, d1, e1, f1 = ctm
            ctm = (
                a2 * a1 + b2 * c1,
                a2 * b1 + b2 * d1,
                c2 * a1 + d2 * c1,
                c2 * b1 + d2 * d1,
                e2 * a1 + f2 * c1 + e1,
                e2 * b1 + f2 * d1 + f1,
            )
        elif op == "m" and len(operands) >= 2:
            if len(current_subpath) >= 2:
                subpaths.append(current_subpath)
            current_subpath = [to_px(operands[-2], operands[-1], ctm)]
        elif op == "l" and len(operands) >= 2 and current_subpath:
            current_subpath.append(to_px(operands[-2], operands[-1], ctm))
        elif op in ("c", "v", "y") and current_subpath:
            if op == "c" and len(operands) >= 6:
                p0 = current_subpath[-1]
                p1 = to_px(operands[-6], operands[-5], ctm)
                p2 = to_px(operands[-4], operands[-3], ctm)
                p3 = to_px(operands[-2], operands[-1], ctm)
                for step in range(1, 9):
                    t = step / 8.0
                    mt = 1.0 - t
                    bx = (mt ** 3) * p0[0] + 3 * (mt ** 2) * t * p1[0] + 3 * mt * (t ** 2) * p2[0] + (t ** 3) * p3[0]
                    by = (mt ** 3) * p0[1] + 3 * (mt ** 2) * t * p1[1] + 3 * mt * (t ** 2) * p2[1] + (t ** 3) * p3[1]
                    current_subpath.append((bx, by))
            elif len(operands) >= 4:
                current_subpath.append(to_px(operands[-2], operands[-1], ctm))
        elif op == "re" and len(operands) >= 4:
            rx, ry, rw, rh = operands[-4:]
            if len(current_subpath) >= 2:
                subpaths.append(current_subpath)
                current_subpath = []
            p_a = to_px(rx, ry, ctm)
            p_b = to_px(rx + rw, ry, ctm)
            p_c = to_px(rx + rw, ry + rh, ctm)
            p_d = to_px(rx, ry + rh, ctm)
            subpaths.append([p_a, p_b, p_c, p_d, p_a])
        elif op == "h" and len(current_subpath) >= 2:
            current_subpath.append(current_subpath[0])
            subpaths.append(current_subpath)
            current_subpath = []
        elif op in ("S", "s", "f", "F", "f*", "B", "B*", "b", "b*"):
            if op in ("s", "b", "b*") and len(current_subpath) >= 2:
                current_subpath.append(current_subpath[0])
            if len(current_subpath) >= 2:
                subpaths.append(current_subpath)
            current_subpath = []
            for sp in subpaths:
                if len(sp) >= 2:
                    draw.line(sp, fill=(17, 17, 17), width=2)
                    drew_any = True
            subpaths = []
        elif op == "n":
            current_subpath = []
            subpaths = []
        operands.clear()

    if not drew_any:
        return False
    canvas.save(out_path, format="PNG")
    return True


def extract(pdf, directory, published_count, indexed_count):
    reader = PdfReader(pdf)
    directory.mkdir(parents=True, exist_ok=True)
    manifest = []
    for sheet, page_index in enumerate(drawing_pages(reader, published_count, indexed_count), start=1):
        page = reader.pages[page_index]
        if len(page.images) > 0:
            for index, embedded in enumerate(page.images, start=1):
                filename = f"sheet-{sheet}-{index}.png"
                with embedded.image as image:
                    if all(lo == hi for lo, hi in image.convert("RGB").getextrema()):
                        continue
                    image.save(directory / filename, format="PNG")
                manifest.append({"page": page_index + 1, "file": filename})
            if manifest and manifest[-1]["page"] == page_index + 1:
                continue
        filename = f"sheet-{sheet}-1.png"
        out_path = directory / filename
        contents = page.get_contents()
        raw_data = contents.get_data() if contents is not None and hasattr(contents, "get_data") else b""
        has_vector_ops = bool(raw_data and VECTOR_PATH_OP_RE.search(raw_data))
        if has_vector_ops and (_try_render_pdf_page_external(pdf, page_index, out_path) or _render_vector_content_stream(page, out_path)):
            manifest.append({"page": page_index + 1, "file": filename, "source": "vector_page"})
            continue
        raise ValueError(f"Drawing sheet {sheet} has no extractable raster")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--sheet-count", type=int)
    parser.add_argument("--indexed-sheets", type=int)
    args = parser.parse_args()
    print(json.dumps(extract(args.pdf, args.directory, args.sheet_count, args.indexed_sheets)))
