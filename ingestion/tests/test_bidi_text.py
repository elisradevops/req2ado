from pathlib import Path

import pytest

from app.loaders.bidi_text import logical_order, logical_order_text
from app.loaders.pdf_loader import load_pdf

def test_a_hebrew_line_read_in_visual_order_is_put_in_reading_order() -> None:
    assert logical_order("תכרעמה תושירד") == "דרישות המערכת"


def test_a_latin_identifier_inside_a_hebrew_line_keeps_its_own_order() -> None:
    assert logical_order(".רשואמ רוקמו SRS-12 ההזמ לולכת השירד לכ") == "כל דרישה תכלול מזהה SRS-12 ומקור מאושר."


def test_a_number_inside_a_hebrew_line_keeps_its_own_order() -> None:
    assert logical_order(".תוינשילימ 200-מ ןטק") == "קטן מ-200 מילישניות."


def test_a_hebrew_word_inside_an_english_line_is_turned_in_place() -> None:
    assert logical_order("The board approves םולש today.") == "The board approves שלום today."


@pytest.mark.parametrize("line", ["Plain English line.", "SRS-12 (4.2)", ""])
def test_a_line_without_hebrew_or_arabic_is_unchanged(line: str) -> None:
    assert logical_order(line) == line


def test_each_line_of_a_cell_is_ordered_on_its_own() -> None:
    assert logical_order_text("רבעמ יאנת\nSRD-7 רוקמל רושיק") == "תנאי מעבר\nקישור למקור SRD-7"


_FIXTURE = Path(__file__).parent / "fixtures" / "hebrew_word_export.pdf"


def test_a_word_exported_hebrew_pdf_reads_in_reading_order() -> None:
    from tests.fixtures.build_hebrew_word_pdf_fixture import ENGLISH_LINE, PARAGRAPHS, TABLE

    doc = load_pdf(str(_FIXTURE))

    assert [b.text for b in doc.blocks] == [*PARAGRAPHS, ENGLISH_LINE]
    assert [[c.text for c in row] for row in doc.tables[0].cells] == [list(row) for row in TABLE]
