from pathlib import Path

import pdfplumber
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

from app.canonical.model import BlockKind
from app.loaders.pdf_drawings import drawing_regions, render_region
from app.loaders.pdf_loader import load_pdf

_W, _H = A4


def _flow_chart(c: canvas.Canvas, top: float) -> None:
    """Three boxes joined by arrows (a line and a filled triangle head), `top` points from the page top."""
    y = _H - top - 40
    for index, label in enumerate(["Draft", "Review", "Approve"]):
        x = 80 + index * 160
        c.rect(x, y, 100, 40)
        c.drawString(x + 10, y + 15, label)
        if index:
            c.line(x - 60, y + 20, x, y + 20)
            path = c.beginPath()
            path.moveTo(x, y + 20)
            path.lineTo(x - 8, y + 24)
            path.lineTo(x - 8, y + 16)
            path.close()
            c.drawPath(path, fill=1)


def _pdf(tmp_path: Path, draw) -> str:
    path = tmp_path / "doc.pdf"
    c = canvas.Canvas(str(path), pagesize=A4)
    c.drawString(80, _H - 120, "The review process is shown below.")
    draw(c)
    c.drawString(80, _H - 500, "Every requirement is reviewed before approval.")
    c.save()
    return str(path)


def _regions(path: str) -> list:
    with pdfplumber.open(path) as pdf:
        return drawing_regions(pdf.pages[0], [], 72.0)


def test_a_flow_chart_drawn_with_shapes_is_a_drawing(tmp_path: Path) -> None:
    regions = _regions(_pdf(tmp_path, lambda c: _flow_chart(c, 200)))

    assert len(regions) == 1
    x0, top, x1, bottom = regions[0]
    assert x0 <= 80 and x1 >= 500 and 190 <= top <= 205 and 235 <= bottom <= 250


def test_a_box_around_a_paragraph_and_a_rule_under_a_heading_are_not_drawings(tmp_path: Path) -> None:
    def draw(c: canvas.Canvas) -> None:
        c.rect(70, _H - 320, 400, 60)
        c.line(70, _H - 140, 500, _H - 140)

    assert _regions(_pdf(tmp_path, draw)) == []


def test_shapes_inside_a_table_area_are_not_a_drawing(tmp_path: Path) -> None:
    path = _pdf(tmp_path, lambda c: _flow_chart(c, 200))
    with pdfplumber.open(path) as pdf:
        assert drawing_regions(pdf.pages[0], [(60.0, 180.0, 560.0, 260.0)], 72.0) == []


def test_a_drawing_region_renders_to_a_png(tmp_path: Path) -> None:
    path = _pdf(tmp_path, lambda c: _flow_chart(c, 200))

    png = render_region(path, 1, _regions(path)[0])

    assert png is not None and png.startswith(b"\x89PNG")


def test_load_pdf_for_the_knowledge_base_describes_a_drawn_diagram_in_place(tmp_path: Path) -> None:
    path = _pdf(tmp_path, lambda c: _flow_chart(c, 200))
    seen: list[bytes] = []

    def describe(image: bytes) -> str:
        seen.append(image)
        return "Draft leads to Review, which leads to Approve."

    kb = load_pdf(path, describe_figure=describe, for_kb=True)
    plain = load_pdf(path, describe_figure=describe)

    kinds = [(b.kind, b.text) for b in kb.blocks]
    figure_at = next(i for i, (kind, _) in enumerate(kinds) if kind == BlockKind.FIGURE)
    assert "The review process" in kinds[figure_at - 1][1]
    assert "Draft leads to Review" in kinds[figure_at][1]
    assert len(seen) == 1 and seen[0].startswith(b"\x89PNG")
    # The words in the boxes are still read as text.
    assert any("Review" in text for kind, text in kinds if kind != BlockKind.FIGURE)
    # Requirement-file parsing is unchanged.
    assert not any(b.kind == BlockKind.FIGURE for b in plain.blocks)


def test_load_pdf_for_the_knowledge_base_drops_a_drawing_the_vision_model_judges_insignificant(tmp_path: Path) -> None:
    path = _pdf(tmp_path, lambda c: _flow_chart(c, 200))

    kb = load_pdf(path, describe_figure=lambda image: None, for_kb=True)

    assert not any(b.kind == BlockKind.FIGURE for b in kb.blocks)


_HEBREW_FONTS = [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
]


def _hebrew_font() -> str | None:
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    path = next((p for p in _HEBREW_FONTS if Path(p).exists()), None)
    if path is not None:
        pdfmetrics.registerFont(TTFont("HebrewTest", path))
    return path


def test_a_hebrew_flow_chart_is_described_and_its_box_words_stay_text(tmp_path: Path) -> None:
    import pytest

    if _hebrew_font() is None:
        pytest.skip("no Hebrew-capable font on this machine")
    path = tmp_path / "heb.pdf"
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setFont("HebrewTest", 12)
    y = _H - 240
    labels = ["טיוטה", "סקירה", "אישור"]
    for index, label in enumerate(labels):
        x = 400 - index * 160  # right to left, as a Hebrew diagram is drawn
        c.rect(x, y, 100, 40)
        # reportlab draws glyphs left to right: the reversed label is what a correctly displayed Hebrew PDF holds (visual order).
        c.drawRightString(x + 90, y + 15, label[::-1])
        if index:
            c.line(x + 100, y + 20, x + 160, y + 20)
            path_ = c.beginPath()
            path_.moveTo(x + 100, y + 20)
            path_.lineTo(x + 108, y + 24)
            path_.lineTo(x + 108, y + 16)
            path_.close()
            c.drawPath(path_, fill=1)
    c.save()

    kb = load_pdf(str(path), describe_figure=lambda image: "שלושה שלבים: טיוטה, סקירה, אישור", for_kb=True)

    figures = [b for b in kb.blocks if b.kind == BlockKind.FIGURE]
    assert len(figures) == 1 and "שלושה שלבים" in figures[0].text
    words = " ".join(b.text for b in kb.blocks if b.kind != BlockKind.FIGURE)
    assert all(label in words for label in labels)
