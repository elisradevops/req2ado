"""The order a reader takes a slide's shapes in, for the knowledge base.

A deck stores shapes in drawing (z-)order, which is the order they were added, not the order they are read in: a box added last may
sit at the top of the slide. Read instead in rows from top to bottom, and within a row from left to right, or from right to left on a
right-to-left (Hebrew, Arabic) slide. Two shapes share a row when their vertical extents overlap by at least half the shorter one's
height. A shape with no position of its own keeps its drawing order, after the placed ones."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import TypeVar

_A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"

T = TypeVar("T")
Box = tuple[int, int, int, int]  # left, top, width, height


def _is_rtl_letter(char: str) -> bool:
    return "֐" <= char <= "ۿ"  # Hebrew and Arabic


def is_rtl(shape_tree) -> bool:
    """Whether a slide reads right to left: its Hebrew/Arabic letters outnumber its Latin ones, or (no letters decide it) most of its
    paragraphs are marked `rtl="1"`. `shape_tree` is the slide's `p:spTree`."""
    rtl_letters = latin_letters = 0
    for text in shape_tree.iter(f"{{{_A_NS}}}t"):
        for char in text.text or "":
            if _is_rtl_letter(char):
                rtl_letters += 1
            elif char.isalpha() and char < "ɐ":
                latin_letters += 1
    if rtl_letters != latin_letters:
        return rtl_letters > latin_letters
    marks = [p.get("rtl") for p in shape_tree.iter(f"{{{_A_NS}}}pPr")]
    return sum(m == "1" for m in marks) * 2 > len(marks) > 0


def _same_row(row: list[Box], box: Box) -> bool:
    row_top = min(b[1] for b in row)
    row_bottom = max(b[1] + b[3] for b in row)
    overlap = min(row_bottom, box[1] + box[3]) - max(row_top, box[1])
    shorter = min(box[3], min(b[3] for b in row))
    return overlap > 0 and overlap * 2 >= shorter


def in_reading_order(items: Sequence[T], box_of: Callable[[T], Box | None], rtl: bool) -> list[T]:
    """`items` in reading order (see the module doc). `box_of` gives an item's (left, top, width, height), None when unknown."""
    placed = [(box, item) for item in items if (box := box_of(item)) is not None]
    unplaced = [item for item in items if box_of(item) is None]
    placed.sort(key=lambda entry: entry[0][1])
    rows: list[list[tuple[Box, T]]] = []
    for entry in placed:
        if rows and _same_row([b for b, _ in rows[-1]], entry[0]):
            rows[-1].append(entry)
        else:
            rows.append([entry])
    ordered: list[T] = []
    for row in rows:
        row.sort(key=(lambda e: -(e[0][0] + e[0][2])) if rtl else (lambda e: e[0][0]))
        ordered.extend(item for _, item in row)
    return ordered + unplaced
