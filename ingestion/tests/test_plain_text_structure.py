"""How files that carry only text state their tree (wave 3): numbered title lines are headings (app.loaders.plain_headings), an RTF
paragraph mark is a paragraph, a deck's numbered slide titles nest by their numbers, and a scan's rows become the page's paragraphs with its
furniture left out (app.loaders.ocr). The end-to-end check is the TV twin in every format (test_tv_twin_wave3.py)."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.canonical.model import BlockKind
from app.loaders.ocr import ocr_blocks, page_paragraphs, without_page_furniture
from app.loaders.pdf_loader import OcrRow
from app.loaders.plain_headings import heading_level
from app.loaders.pptx_loader import load_pptx
from app.loaders.rtf_loader import load_rtf
from app.loaders.text_loader import load_txt


@pytest.mark.parametrize(
    ("text", "level"),
    [
        ("2.3.1 Terrestrial tuner", 3),
        ("1 INTRODUCTION", 1),
        ("2.6 TEST (TST_PLAN)", 2),
        ("2.3.1 The tuner shall lock to a channel within 1 s.", None),  # a numbered requirement, not a heading
        ("3.3 V_AUX shall stay within 5 %", None),  # an obligation is a statement
        ("1.2 Scope:", None),
        ("2.1 Input\nThe unit has one input.", None),  # more than one line
        ("Terrestrial tuner", None),  # no number
        ("12 000", None),  # a number, not a title
    ],
)
def test_a_numbered_title_line_is_a_heading_and_a_statement_is_not(text: str, level: int | None) -> None:
    assert heading_level(text) == level


def test_a_text_file_states_its_tree_by_its_numbered_title_lines(tmp_path: Path) -> None:
    path = tmp_path / "spec.txt"
    path.write_text("1 GENERAL\n\n1.1 Power\n\n1.1.1 The unit shall start within 2 s.\n\nA plain paragraph.\n", encoding="utf-8")
    blocks = load_txt(str(path)).blocks
    assert [(b.kind, b.heading_level) for b in blocks] == [
        (BlockKind.HEADING, 1),
        (BlockKind.HEADING, 2),
        (BlockKind.PARAGRAPH, None),
        (BlockKind.PARAGRAPH, None),
    ]


def test_an_rtf_paragraph_mark_is_a_paragraph_and_a_soft_break_stays_inside_it(tmp_path: Path) -> None:
    path = tmp_path / "spec.rtf"
    path.write_text(r"{\rtf1\ansi{\b 1 Intro}\par Line one\line still one\par\par Para two\par}", encoding="ascii")
    blocks = load_rtf(str(path)).blocks
    assert [b.text for b in blocks] == ["1 Intro", "Line one\nstill one", "Para two"]
    assert blocks[0].kind == BlockKind.HEADING and blocks[0].heading_level == 1


def test_a_deck_nests_its_numbered_slide_titles_by_their_numbers(tmp_path: Path) -> None:
    from pptx import Presentation

    deck = Presentation()
    for title in ("Vireo", "1 Receiver", "1.1 Tuner", "1.1.1 Terrestrial", "2 Remote"):
        deck.slides.add_slide(deck.slide_layouts[5]).shapes.title.text = title
    path = tmp_path / "deck.pptx"
    deck.save(str(path))
    headings = [(b.text, b.heading_level) for b in load_pptx(str(path)).blocks if b.kind == BlockKind.HEADING]
    assert headings == [("Vireo", 1), ("1 Receiver", 1), ("1.1 Tuner", 2), ("1.1.1 Terrestrial", 3), ("2 Remote", 1)]


def test_a_deck_without_an_outline_keeps_every_title_at_the_top(tmp_path: Path) -> None:
    from pptx import Presentation

    deck = Presentation()
    for title in ("1 Goals", "2 Plan", "Summary"):
        deck.slides.add_slide(deck.slide_layouts[5]).shapes.title.text = title
    path = tmp_path / "deck.pptx"
    deck.save(str(path))
    assert {b.heading_level for b in load_pptx(str(path)).blocks if b.kind == BlockKind.HEADING} == {1}


def _page(n: int, body: list[OcrRow]) -> list[OcrRow]:
    """A scanned page: a running header (its page number changes; its logo's second line is read on odd pages only), the body, a footer."""
    header = [OcrRow(f"ACME SPECIFICATION {n}(9)", 0.02, 0.03)]
    if n % 2:
        header.append(OcrRow("SYSTEMS", 0.035, 0.045))
    header.append(OcrRow("Document ID ACME-001", 0.05, 0.06))
    return [*header, *body, OcrRow("Company confidential", 0.95, 0.96)]


def test_a_scans_running_header_and_footer_are_left_out_whole() -> None:
    pages = [_page(n, [OcrRow(f"Body text of page {n}.", 0.3, 0.31)]) for n in range(1, 6)]
    assert [[r.text for r in rows] for rows in without_page_furniture(pages)] == [[f"Body text of page {n}."] for n in range(1, 6)]


def test_text_that_recurs_in_the_body_is_kept() -> None:
    pages = [_page(n, [OcrRow("Satisfies:", 0.3, 0.31), OcrRow("SYS_1", 0.32, 0.33)]) for n in range(1, 6)]
    assert all([r.text for r in rows] == ["Satisfies:", "SYS_1"] for rows in without_page_furniture(pages))


def test_a_scans_rows_join_only_where_a_line_wraps() -> None:
    rows = [
        OcrRow("2.1 Power", 0.1, 0.11),
        OcrRow("pwr_1 The unit shall start within 2 s of power being", 0.12, 0.13),
        OcrRow("applied.", 0.14, 0.15, continues=True),  # the row above ran full: a wrap
        OcrRow("Satisfies:", 0.16, 0.17),
        OcrRow("SYS_1", 0.18, 0.19, continues=True),  # after a label: its own paragraph
        OcrRow("pwr_2 The unit shall install an Over-", 0.2, 0.21),
        OcrRow("The-Air update.", 0.22, 0.23),  # a split word always goes on
        OcrRow("pwr_3 The unit shall stop.", 0.24, 0.25, continues=True),  # a code opens a paragraph
    ]
    assert page_paragraphs(rows) == [
        "2.1 Power",
        "pwr_1 The unit shall start within 2 s of power being applied.",
        "Satisfies:",
        "SYS_1",
        "pwr_2 The unit shall install an Over-The-Air update.",
        "pwr_3 The unit shall stop.",
    ]


def test_a_scanned_contents_page_has_no_headings() -> None:
    contents = ocr_blocks(["CONTENTS", "1 INTRODUCTION 3", "1.1 Identification 3"], "scan.pdf", 2)
    body = ocr_blocks(["1 INTRODUCTION", "This document specifies the set."], "scan.pdf", 3)
    assert {b.kind for b in contents} == {BlockKind.PARAGRAPH}
    assert [b.kind for b in body] == [BlockKind.HEADING, BlockKind.PARAGRAPH]
