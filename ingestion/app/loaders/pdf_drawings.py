"""Diagrams drawn with vector shapes on a PDF page, for the knowledge base.

A flow chart or org chart drawn in Word or PowerPoint and exported to PDF is not an image: its boxes, arrows and lines are vector
paths, and only the words inside the boxes reach the text. What the drawing says (which box leads to which) is lost. For the knowledge
base, each such region is rendered and described by the vision model like an embedded picture; the words inside it are still read
as text, so they stay quotable.

A region is a cluster of stroked boxes, lines and curves (objects closer than _GAP_POINTS belong together) outside any detected table
and the header/footer margins. It counts as a drawing when it holds at least two boxes, or a curve or slanted line (an arrowhead, a
connector) among at least three objects: a single box around a paragraph or a rule under a heading is not a drawing."""

from __future__ import annotations

import io
import logging

logger = logging.getLogger(__name__)

Bbox = tuple[float, float, float, float]  # x0, top, x1, bottom in points, top-left origin (pdfplumber's)

_GAP_POINTS = 12.0
_PAD_POINTS = 6.0
_RENDER_DPI = 150
# A rectangle covering this much of the page is a page border or a background, not a box of a diagram.
_PAGE_FRAME_FRACTION = 0.8
_AXIS_TOLERANCE_POINTS = 1.0
# Clustering compares objects pairwise: a page with more than this many (a technical drawing, text drawn as paths) is one drawing.
_MAX_OBJECTS = 1500


def _bbox(obj: dict) -> Bbox:
    return (float(obj["x0"]), float(obj["top"]), float(obj["x1"]), float(obj["bottom"]))


def _inside(bbox: Bbox, area: Bbox) -> bool:
    cx, cy = (bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2
    return area[0] - 2 <= cx <= area[2] + 2 and area[1] - 2 <= cy <= area[3] + 2


def _near(a: Bbox, b: Bbox) -> bool:
    return not (
        a[2] + _GAP_POINTS < b[0] or b[2] + _GAP_POINTS < a[0] or a[3] + _GAP_POINTS < b[1] or b[3] + _GAP_POINTS < a[1]
    )


def drawing_regions(page, exclude: list[Bbox], margin: float) -> list[Bbox]:
    """The drawn diagrams on a pdfplumber page (see the module doc), top to bottom. `exclude` are table areas; `margin` the
    header/footer band height in points."""
    width, height = float(page.width), float(page.height)
    objects: list[tuple[str, Bbox]] = []
    for curve in page.curves:
        objects.append(("slant", _bbox(curve)))
    for line in page.lines:
        box = _bbox(line)
        axis = box[2] - box[0] <= _AXIS_TOLERANCE_POINTS or box[3] - box[1] <= _AXIS_TOLERANCE_POINTS
        objects.append(("line" if axis else "slant", box))
    for rect in page.rects:
        box = _bbox(rect)
        framing = (box[2] - box[0]) * (box[3] - box[1]) >= _PAGE_FRAME_FRACTION * width * height
        if rect.get("stroke") and not framing:
            objects.append(("box", box))
    objects = [
        (kind, box)
        for kind, box in objects
        if box[1] >= margin and box[3] <= height - margin and not any(_inside(box, area) for area in exclude)
    ]
    if len(objects) > _MAX_OBJECTS:
        boxes = [box for _, box in objects]
        return [(min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))]
    clusters: list[list[tuple[str, Bbox]]] = []
    for obj in objects:
        joined = [c for c in clusters if any(_near(obj[1], other) for _, other in c)]
        merged = [obj] + [o for c in joined for o in c]
        clusters = [c for c in clusters if c not in joined] + [merged]
    regions = []
    for cluster in clusters:
        kinds = [kind for kind, _ in cluster]
        if kinds.count("box") >= 2 or (kinds.count("slant") >= 1 and len(kinds) >= 3):
            boxes = [box for _, box in cluster]
            regions.append(
                (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))
            )
    return sorted(regions, key=lambda region: region[1])


def render_region(path: str, page_number: int, region: Bbox) -> bytes | None:
    """A PNG of `region` on 1-based `page_number`, a little padded; None when the page cannot be rendered."""
    try:
        from pdf2image import convert_from_path

        image = convert_from_path(path, dpi=_RENDER_DPI, first_page=page_number, last_page=page_number)[0]
    except Exception:  # noqa: BLE001 -- a page that cannot be rendered keeps its text; the drawing is not described
        logger.warning("could not render page %s for a drawn diagram", page_number, exc_info=True)
        return None
    scale = _RENDER_DPI / 72.0
    left, top = max(0.0, region[0] - _PAD_POINTS) * scale, max(0.0, region[1] - _PAD_POINTS) * scale
    right = min(image.width, (region[2] + _PAD_POINTS) * scale)
    bottom = min(image.height, (region[3] + _PAD_POINTS) * scale)
    buffer = io.BytesIO()
    image.crop((int(left), int(top), int(right), int(bottom))).save(buffer, format="PNG")
    return buffer.getvalue()
