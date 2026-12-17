from lxml import etree

from app.loaders.reading_order import in_reading_order, is_rtl

_A = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _tree(paragraphs: list[tuple[str, str | None]]):
    """A stand-in `p:spTree` holding one `a:p` per (text, rtl attribute)."""
    root = etree.Element("spTree")
    for text, rtl in paragraphs:
        p = etree.SubElement(root, f"{{{_A}}}p")
        ppr = etree.SubElement(p, f"{{{_A}}}pPr")
        if rtl is not None:
            ppr.set("rtl", rtl)
        etree.SubElement(etree.SubElement(p, f"{{{_A}}}r"), f"{{{_A}}}t").text = text
    return root


def _order(boxes: dict[str, tuple[int, int, int, int] | None], rtl: bool = False) -> list[str]:
    return in_reading_order(list(boxes), boxes.get, rtl)


def test_shapes_are_read_top_to_bottom_whatever_order_they_were_drawn_in() -> None:
    assert _order({"bottom": (0, 500, 100, 100), "top": (0, 0, 100, 100)}) == ["top", "bottom"]


def test_a_row_is_read_left_to_right() -> None:
    assert _order({"right": (500, 10, 100, 100), "left": (0, 0, 100, 100)}) == ["left", "right"]


def test_a_row_on_a_right_to_left_slide_is_read_right_to_left() -> None:
    assert _order({"left": (0, 0, 100, 100), "right": (500, 10, 100, 100)}, rtl=True) == ["right", "left"]


def test_a_box_lower_by_less_than_half_its_height_is_on_the_same_row() -> None:
    boxes = {"right": (500, 0, 100, 100), "left": (0, 40, 100, 100), "next row": (0, 200, 100, 100)}

    assert _order(boxes) == ["left", "right", "next row"]


def test_a_box_lower_by_more_than_half_its_height_starts_a_new_row() -> None:
    assert _order({"right": (500, 0, 100, 100), "left": (0, 60, 100, 100)}) == ["right", "left"]


def test_a_shape_with_no_position_is_read_after_the_placed_ones_in_drawing_order() -> None:
    assert _order({"a": None, "placed": (0, 0, 10, 10), "b": None}) == ["placed", "a", "b"]


def test_a_mostly_hebrew_slide_reads_right_to_left() -> None:
    assert is_rtl(_tree([("דרישות המערכת", None), ("SRS", None)])) is True


def test_a_mostly_english_slide_reads_left_to_right_even_with_some_hebrew() -> None:
    assert is_rtl(_tree([("System requirements specification", None), ("דרישה", None)])) is False


def test_a_slide_without_letters_follows_its_paragraphs_rtl_marks() -> None:
    assert is_rtl(_tree([("1.2", "1"), ("3", "1"), ("4", None)])) is True
    assert is_rtl(_tree([("1.2", None), ("3", None)])) is False
