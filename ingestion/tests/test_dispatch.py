# ingestion/tests/test_dispatch.py
import shutil
from pathlib import Path

from app.dispatch import dispatch_by_extension

FIXTURES = Path(__file__).parent / "fixtures"


def test_document_path_is_the_original_filename_not_the_tmp_path(tmp_path) -> None:
    # Regression: every loader is handed a random tempfile.NamedTemporaryFile
    # path to actually read from -- that path used to leak straight into
    # SourceRef.document_path/Document.path, breaking identity_hash's
    # stability across two uploads of the same file (see tree_builder.py's
    # _hash_identity, confirmed live via golden-e2e's job #2 100%-reuse
    # assertion failing on an identical re-upload).
    scratch = tmp_path / "some-random-scratch-name-abc123.docx"
    shutil.copy(FIXTURES / "sample.docx", scratch)

    doc = dispatch_by_extension("real-uploaded-name.docx", str(scratch))

    assert doc.document.path == "real-uploaded-name.docx"
    assert all(block.source_ref.document_path == "real-uploaded-name.docx" for block in doc.blocks)
    assert all(table.source_ref.document_path == "real-uploaded-name.docx" for table in doc.tables)
    assert all(
        figure.source_ref.document_path == "real-uploaded-name.docx" for figure in doc.figures
    )


def test_identical_uploads_produce_the_same_document_path_even_via_different_tmp_paths(
    tmp_path,
) -> None:
    # The actual end-to-end proof: two "uploads" of the byte-identical file,
    # each landing at its own random tmp path (exactly what tempfile.
    # NamedTemporaryFile produces per request), must normalize to the SAME
    # document_path -- the precondition identity_hash needs to be stable.
    scratch_a = tmp_path / "upload-attempt-1-xyz.docx"
    scratch_b = tmp_path / "totally-different-random-name-987.docx"
    shutil.copy(FIXTURES / "sample.docx", scratch_a)
    shutil.copy(FIXTURES / "sample.docx", scratch_b)

    doc_a = dispatch_by_extension("sample.docx", str(scratch_a))
    doc_b = dispatch_by_extension("sample.docx", str(scratch_b))

    assert doc_a.document.path == doc_b.document.path
    assert doc_a.blocks[0].source_ref.document_path == doc_b.blocks[0].source_ref.document_path


def test_open_tbd_classification_applies_to_a_txt_paragraph_not_just_ocr(tmp_path) -> None:
    # Real gap this closes: OPEN_TBD classification previously only ever
    # ran inside ocr.py (scanned PDFs), even though its pattern match has
    # nothing OCR-specific about it -- a plain .txt paragraph with the exact
    # same marker silently never got flagged.
    from app.canonical.model import BlockKind

    path = tmp_path / "notes.txt"
    path.write_text(
        "TBD: finalize the thermal budget before release.\n\nA normal paragraph.", encoding="utf-8"
    )

    doc = dispatch_by_extension("notes.txt", str(path))

    kinds_by_text = {b.text: b.kind for b in doc.blocks}
    assert kinds_by_text["TBD: finalize the thermal budget before release."] == BlockKind.OPEN_TBD
    assert kinds_by_text["A normal paragraph."] == BlockKind.PARAGRAPH


def test_open_tbd_classification_applies_to_any_loaders_paragraph_blocks() -> None:
    # Same gap, format-agnostic: dispatch_by_extension's post-load pass
    # (not ocr.py's own copy) is what every non-scanned format actually
    # goes through -- native-text PDF, docx, pptx, markdown, rtf all
    # produce plain PARAGRAPH blocks the same way txt does, and none of
    # them had this classification before this fix.
    from app.canonical.model import (
        Block,
        BlockKind,
        CanonicalDoc,
        Document,
        DocumentFormat,
        SourceRef,
    )
    from app.dispatch import _classify_open_tbd_paragraphs

    doc = CanonicalDoc(
        document=Document(path="x.pdf", format=DocumentFormat.PDF, sha256="0" * 64),
        blocks=[
            Block(
                id="b0",
                kind=BlockKind.PARAGRAPH,
                text="OPEN: confirm the vendor part number.",
                source_ref=SourceRef(document_path="x.pdf", start_offset=0, end_offset=0),
            ),
            Block(
                id="b1",
                kind=BlockKind.HEADING,
                text="Open Items",
                heading_level=1,
                source_ref=SourceRef(document_path="x.pdf", start_offset=1, end_offset=1),
            ),
        ],
    )
    result = _classify_open_tbd_paragraphs(doc)
    assert result.blocks[0].kind == BlockKind.OPEN_TBD
    # A HEADING matching the same text pattern is never reclassified --
    # only PARAGRAPH blocks are in scope, matching ocr.py's own rule.
    assert result.blocks[1].kind == BlockKind.HEADING


import pytest  # noqa: E402


@pytest.mark.parametrize(
    "text, is_marker",
    [
        # Ordinary prose that happens to contain the word is not a placeholder.
        ("The Backplane shall comply as possible with SOSA Open VPX standard [1].", False),
        ("Open the access hatch before servicing.", False),
        ("The valve stays open until the pressure drops.", False),
        # The markers themselves.
        ("OPEN: confirm the vendor part number.", True),
        ("TBD: finalize the thermal budget before release.", True),
        ("tbd: lower-case marker still counts.", True),
        ("Open: pending the customer's decision.", True),
        ("open: lower-case label with a colon still counts.", True),
        ("Latency shall not exceed TBD ms.", True),
    ],
)
def test_open_tbd_marker_is_not_triggered_by_the_ordinary_word_open(text, is_marker) -> None:
    from app.canonical.model import BlockKind
    from app.dispatch import _OPEN_TBD_PATTERN as dispatch_pattern
    from app.loaders.ocr import _OPEN_TBD_PATTERN as ocr_pattern

    assert bool(dispatch_pattern.search(text)) is is_marker
    assert bool(ocr_pattern.search(text)) is is_marker
    assert BlockKind.OPEN_TBD  # the kind both patterns decide on


def test_a_comma_separated_ocr_language_list_reaches_the_loader_in_tesseract_form(tmp_path, monkeypatch) -> None:
    # The Helm values write OCR_LANGUAGES as "eng,heb"; Tesseract only loads "eng+heb".
    seen = {}

    def fake_pdf(path, languages="eng", **kwargs):
        seen["languages"] = languages
        from app.canonical.model import CanonicalDoc, Document, DocumentFormat

        return CanonicalDoc(document=Document(path=path, format=DocumentFormat.PDF, sha256="0"), blocks=[])

    monkeypatch.setattr("app.dispatch.load_pdf_with_ocr_fallback", fake_pdf)
    pdf = tmp_path / "scan.pdf"
    pdf.write_bytes(b"%PDF-1.7\n")

    dispatch_by_extension("scan.pdf", str(pdf), languages="eng,heb")

    assert seen["languages"] == "eng+heb"


@pytest.mark.skipif(shutil.which("tesseract") is None, reason="needs the tesseract binary")
def test_an_image_is_ocrd_with_a_comma_separated_language_list(tmp_path) -> None:
    from PIL import Image, ImageDraw, ImageFont

    # A page's worth of words (image_loader.MIN_SCAN_WORDS), so the image reads as a scan, not a figure.
    lines = ["The system shall record every requirement approved by the review board"] * 8
    image = Image.new("RGB", (1700, 80 * len(lines) + 40), "white")
    draw = ImageDraw.Draw(image)
    for row, line in enumerate(lines):
        draw.text((20, 20 + 80 * row), line, fill="black", font=ImageFont.load_default(size=40))
    path = tmp_path / "scan.png"
    image.save(path)

    doc = dispatch_by_extension("scan.png", str(path), languages="eng,eng")

    assert "approved by the review board" in " ".join(block.text for block in doc.blocks)
