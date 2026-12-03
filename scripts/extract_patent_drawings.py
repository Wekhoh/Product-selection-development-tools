"""Extract original embedded rasters from identified US design patent drawing sheets."""

import argparse
import json
import re
from pathlib import Path

from pypdf import PdfReader


SHEET_HEADER = re.compile(r"\bSheet\s+(\d+)\s+of\s+(\d+)\b", re.IGNORECASE)
SHEET_COUNT = re.compile(r"\b(\d+)\s+Drawing\s+Sheets?\b", re.IGNORECASE)


def drawing_pages(reader, published_count, indexed_count):
    headers = []
    counts = {published_count} if published_count else set()
    for page_index, page in enumerate(reader.pages):
        text = page.extract_text() or ""
        header = SHEET_HEADER.search(text)
        if header:
            number, count = map(int, header.groups())
            if not 1 <= number <= count:
                raise ValueError("Invalid drawing-sheet header")
            headers.append((page_index, number))
            counts.add(count)
        counts.update(int(value) for value in SHEET_COUNT.findall(text))
    if not counts and indexed_count and len(reader.pages) == indexed_count + 1:
        # The full-page illustration index accounts for every PDF page after the cover.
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
    if not count or first < 0 or first + count > len(reader.pages):
        raise ValueError("The PDF does not contain the complete drawing-sheet range")
    return range(first, first + count)


def extract(pdf, directory, published_count, indexed_count):
    reader = PdfReader(pdf)
    manifest = []
    for sheet, page_index in enumerate(drawing_pages(reader, published_count, indexed_count), start=1):
        page = reader.pages[page_index]
        if not len(page.images):
            raise ValueError(f"Drawing sheet {sheet} has no extractable raster")
        for index, embedded in enumerate(page.images, start=1):
            filename = f"sheet-{sheet}-{index}.png"
            with embedded.image as image:
                image.save(directory / filename, format="PNG")
            manifest.append({"page": page_index + 1, "file": filename})
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--sheet-count", type=int)
    parser.add_argument("--indexed-sheets", type=int)
    args = parser.parse_args()
    print(json.dumps(extract(args.pdf, args.directory, args.sheet_count, args.indexed_sheets)))
