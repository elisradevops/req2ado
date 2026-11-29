"""How files that carry only text state their tree (wave 3): numbered title lines are headings (app.loaders.plain_headings), an RTF
paragraph mark is a paragraph, a deck's numbered slide titles nest by their numbers, and a scan's rows become the page's paragraphs with its
furniture left out (app.loaders.ocr). The end-to-end check is the TV twin in every format (test_tv_twin_wave3.py)."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.canonical.model import BlockKind
from app.leveling.code_shape import CodeShape
from app.loaders.ocr import (
    _with_code,
    ocr_blocks,
    page_paragraphs,
    repaired_code,
    without_page_furniture,
)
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


def test_in_a_scan_a_stop_ocr_added_after_a_short_title_is_not_part_of_it() -> None:
    assert heading_level("2.4.2 Safety and EMC.", scanned=True) == 3
    assert heading_level("2.4.2 Safety and EMC.") is None  # in a text file the stop is the author's: a sentence
    assert heading_level("2.1 The unit shall be grey.", scanned=True) is None
    (block,) = ocr_blocks(["2.4.2 Safety and EMC."], "scan.pdf", 19)
    assert (block.kind, block.text, block.heading_level) == (BlockKind.HEADING, "2.4.2 Safety and EMC", 3)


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


_CODES = CodeShape.from_examples(["aud_1", "btn_2", "men_3", "tun_14"])


@pytest.mark.parametrize(
    ("row", "read"),
    [
        ("bIt_3 The link shall work from 10 m.", "blt_3 The link shall work from 10 m."),  # capital I for l
        ("biIt_5 The receiver shall pair with two remotes.", "blt_5 The receiver shall pair with two remotes."),  # l broken into two strokes
        ("inp_8& The receiver shall record a broadcast.", "inp_8 The receiver shall record a broadcast."),  # a speck after the code
        ("bit_1 The remote shall pair without a code.", "bit_1 The remote shall pair without a code."),  # the right shape: never changed
        ("Each input shall accept 4K signals at 120 Hz.", "Each input shall accept 4K signals at 120 Hz."),  # no code: nothing to repair
        ("bXYt_3 The link shall work from 10 m.", "bXYt_3 The link shall work from 10 m."),  # not a glyph OCR confuses: left as read
    ],
)
def test_a_misread_code_is_read_back_as_the_documents_code(row: str, read: str) -> None:
    assert repaired_code(row, _CODES) == read


def test_a_doubted_word_at_the_rows_start_is_put_back_only_when_it_is_a_code() -> None:
    assert _with_code(OcrRow("The link shall work from 10 m.", 0.1, 0.11, doubtful_lead="bIt_3"), _CODES) == "blt_3 The link shall work from 10 m."
    assert _with_code(OcrRow("The link shall work from 10 m.", 0.1, 0.11, doubtful_lead="~~"), _CODES) == "The link shall work from 10 m."


def _image_with_rows(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rows: list[OcrRow]) -> str:
    from PIL import Image

    path = tmp_path / "page.png"
    Image.new("RGB", (40, 40), "white").save(path)
    monkeypatch.setattr("app.loaders.pdf_loader.ocr_image_to_rows", lambda *_args, **_kwargs: rows)
    return str(path)


def test_an_image_with_a_page_of_text_is_a_scan(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.loaders.image_loader import load_image

    rows = [OcrRow("1 POWER", 0.3, 0.31), *(OcrRow(f"pwr_{n} The unit shall draw less than {n} W in standby.", 0.32 + n / 100, 0.33 + n / 100) for n in range(1, 8))]
    doc = load_image(_image_with_rows(tmp_path, monkeypatch, rows))
    assert doc.figures == [] and doc.blocks[0].kind == BlockKind.HEADING and len(doc.blocks) == 8


def test_an_image_with_a_few_labels_stays_a_described_figure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.loaders.image_loader import load_image

    path = _image_with_rows(tmp_path, monkeypatch, [OcrRow("Power supply", 0.2, 0.21), OcrRow("Tuner", 0.5, 0.51)])
    doc = load_image(path, describe_figure=lambda _bytes: "A block diagram.")
    assert [b.text for b in doc.blocks] == ["[FIGURE: A block diagram.]"]


def test_a_one_page_specification_builds_its_own_tree(tmp_path: Path) -> None:
    """A short file is studied too, and the codes the study confirmed build its tree however few they are (owner rule: the file's own
    work-item tree is the output hierarchy, exactly): no Epic named after the file, no section made a requirement."""
    from app.leveling.tree_builder import build_baseline_tree
    from app.study.file_rules import FileRulebook
    from app.study.model_rules import (
        MIN_DOCUMENT_HEADINGS,
        cover_lines,
        document_headings,
        validate_document_answer,
    )

    path = tmp_path / "one_page.txt"
    path.write_text(
        "1 REMOTE CONTROL\n\nThis chapter specifies the remote.\n\n1.1 Buttons\n\nbtn_1 The remote shall have a volume up button.\n\n"
        "btn_2 The remote shall have a mute button.\n\n1.2 Battery\n\nbat_1 The remote shall run for 12 months on two AAA cells.\n",
        encoding="utf-8",
    )
    doc = load_txt(str(path))
    assert len(document_headings(doc)) >= MIN_DOCUMENT_HEADINGS  # studied, however short
    answer = {
        "type_source": "none", "labels": [], "depth_types": [], "evidence_headings": [], "front_matter_headings": [],
        "requirement_codes": ["btn_1", "bat_1"], "leaf_convention": "feature_and_requirement", "empty_sections": "leave_out",
        "context_headings": [], "back_matter_headings": [], "document_kind": "requirements_export", "cover_title_lines": [],
        "proposals": [], "spelling_fixes": [], "title_policy": "write",
    }  # fmt: skip
    rules = validate_document_answer(answer, document_headings(doc), doc, cover=cover_lines(doc))
    tree = build_baseline_tree(doc, FileRulebook(document=rules))
    by_id = {n.local_id: n for n in tree.nodes}
    parent = {n.customer_id or n.title: (by_id[n.parent_local_id].title if n.parent_local_id else None, n.type.value) for n in tree.nodes}
    assert parent == {
        "Remote control": (None, "Epic"),
        "Buttons": ("Remote control", "Feature"),
        "btn_1": ("Buttons", "Requirement"),
        "btn_2": ("Buttons", "Requirement"),
        "Battery": ("Remote control", "Feature"),
        "bat_1": ("Battery", "Requirement"),
    }


def test_a_piece_of_the_margin_notice_read_into_the_body_is_left_out() -> None:
    """An engine build can read part of the turned margin notice as an ordinary row in the body (Tesseract 5.5.0 on amd64, CI 2026-11-29)."""
    notice = [OcrRow("this document belongs to Acme Ltd and", 0.2, 0.6, upright=True), OcrRow("may not be copied or shown to others", 0.2, 0.6, upright=True)]
    pages = [[OcrRow(f"Body text of page {n}.", 0.3, 0.31), *notice] for n in range(1, 5)]
    pages.append([OcrRow("Body text of page 5.", 0.3, 0.31), OcrRow("may not be copie! or shown to others", 0.5, 0.51), *notice])
    pages.append([OcrRow("The written test report shall be kept for ten years.", 0.4, 0.41), *notice])
    kept = [[r.text for r in rows] for rows in without_page_furniture(pages)]
    assert kept[4] == ["Body text of page 5."]
    assert kept[5] == ["The written test report shall be kept for ten years."]
