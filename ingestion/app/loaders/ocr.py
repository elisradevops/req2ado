from __future__ import annotations

import hashlib
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import replace
from difflib import SequenceMatcher
from pathlib import Path

from pdf2image import convert_from_path
from pypdf import PdfReader

from app.canonical.model import Block, BlockKind, CanonicalDoc, Document, DocumentFormat, SourceRef
from app.leveling.code_shape import CodeShape, leading_code_token, learn_code_shape
from app.leveling.customer_id import opens_a_requirement
from app.loaders.pdf_loader import (
    _BOILERPLATE_RECURRENCE_FRACTION,
    _FURNITURE_BAND_POINTS,
    OcrRow,
    _normalize_digits,
    load_pdf,
    ocr_image_to_rows,
    ocr_image_to_text_filtered,
    page_has_extractable_text,
)
from app.loaders.plain_headings import promote_numbered_headings

# TBD, and OPEN followed by a colon, in any case; OPEN followed by a space only in capitals, so the ordinary word ("SOSA Open VPX",
# "open the hatch") is not a placeholder.
_OPEN_TBD_PATTERN = re.compile(r"(?i:\bTBD\b[:\s]|\bOPEN\b:)|\bOPEN\b\s")


def ocr_page_to_text_filtered(
    path: str, page_index: int, languages: str = "eng", confidence_threshold: int = 30
) -> str:
    """Best-effort watermark mitigation: drops words below `confidence_threshold`
    (Tesseract's 0-100 confidence scale; -1 means non-text region, always
    dropped). Watermarks are OFTEN rendered fainter than body text, which
    OFTEN produces lower OCR confidence -- but this is a heuristic, not a
    guarantee. It will not detect a watermark rendered at similar contrast
    to body text, and may occasionally drop genuine low-confidence body
    text (e.g. blurry scans). Empirically (see tests/fixtures/build_
    watermarked_pdf_fixture.py), Tesseract's own binarization step often
    excludes faint text as a word candidate entirely -- rather than
    detecting it at a low-but-nonzero confidence -- so this filter cannot
    be relied on to discriminate a watermark that IS detected as text from
    body text; it only helps when a watermark IS detected but scored low.
    Full watermark detection (image-processing based) is out of scope for
    this function."""
    images = convert_from_path(path, first_page=page_index + 1, last_page=page_index + 1)
    return ocr_image_to_text_filtered(
        images[0], languages=languages, confidence_threshold=confidence_threshold
    )


def ocr_page_to_rows(path: str, page_index: int, languages: str = "eng", confidence_threshold: int = 30) -> list[OcrRow]:
    """The page's rows, read as a person reads it (pdf_loader.ocr_image_to_rows), with the same confidence filter."""
    images = convert_from_path(path, first_page=page_index + 1, last_page=page_index + 1)
    return ocr_image_to_rows(images[0], languages=languages, confidence_threshold=confidence_threshold)


# The deep header and footer band of a text PDF (pdf_loader._FURNITURE_BAND_POINTS) as a share of an A4 page's height.
_FURNITURE_BAND = _FURNITURE_BAND_POINTS / 842.0
# OCR reads the same printed line a little differently from page to page (a logo read as a word on some pages, a dropped character):
# rows this alike are one line.
_SAME_LINE = 0.8
# A body row that is a piece of a margin notice: at least this long, and this share of its characters inside a recurring notice line.
_MIN_NOTICE_PIECE = 15
_NOTICE_SHARE = 0.9
_CONTENTS_TITLE = re.compile(r"^(?:table of )?contents$", re.IGNORECASE)
_ENDS_A_LINE = (".", ":", ";", "?", "!")
_SECTION_NUMBER_OPENS = re.compile(r"\d+(?:\.\d+)+\.?\s+\w")


def _furniture_place(row: OcrRow) -> bool:
    return row.upright or row.top <= _FURNITURE_BAND or row.bottom >= 1 - _FURNITURE_BAND


def without_page_furniture(pages: list[list[OcrRow]]) -> list[list[OcrRow]]:
    """The scanned pages without their furniture: a row in the header or footer band, or set up the margin, whose text (page numbers
    aside) recurs on most pages (at least 3) is a running header, a footer or a margin notice, not the page's content. The same test the
    text PDF applies to its lines (pdf_loader._detect_positional_furniture): recurring text alone is not enough, the place counts too. A
    row that went on from a row left out here starts a paragraph of its own."""

    def key(row: OcrRow) -> str:
        return _normalize_digits(" ".join(row.text.split())).casefold()

    # The templates: what recurs word for word (page numbers aside) on most pages. A row OCR read a little differently on its page (a logo
    # read as a word, a dropped character) is the template it is close to; only band rows are compared, and only with the few templates.
    counts = Counter(k for rows in pages for k in {key(r) for r in rows if _furniture_place(r)})
    threshold = max(3, len(pages) * _BOILERPLATE_RECURRENCE_FRACTION)
    templates = [k for k, count in counts.items() if count >= threshold]
    furniture: dict[str, bool] = {}

    def recurs(text: str) -> bool:
        if text not in furniture:
            furniture[text] = text in templates or any(SequenceMatcher(None, t, text).ratio() >= _SAME_LINE for t in templates)
        return furniture[text]

    # A margin notice is the notice wherever OCR puts its words: an engine build can read a piece of the turned text as an ordinary row in the
    # body ("may not be copied, shown to othe! r changed without the written", Tesseract 5.5.0 on amd64). A row of some length that is almost
    # all inside a recurring margin line is left out wherever it sits; body text shares at most half its characters with such a line.
    notices = [t for t in templates if any(r.upright and key(r) == t for rows in pages for r in rows)]

    def notice_piece(row: OcrRow) -> bool:
        text = key(row)
        if len(text) < _MIN_NOTICE_PIECE or not notices:
            return False
        matched = max(sum(b.size for b in SequenceMatcher(None, text, t, autojunk=False).get_matching_blocks()) for t in notices)
        return matched >= _NOTICE_SHARE * len(text)

    # A running header is one block: a row of it OCR reads only on some pages (a logo's second line) is inside the rows that recur, so the
    # page's furniture reaches from the top to its lowest recurring header row, and from its highest recurring footer row to the bottom.
    kept_pages: list[list[OcrRow]] = []
    for rows in pages:
        recurring = [r for r in rows if _furniture_place(r) and recurs(key(r))]
        header_end = max((r.bottom for r in recurring if r.top <= _FURNITURE_BAND), default=-1.0)
        footer_start = min((r.top for r in recurring if r.bottom >= 1 - _FURNITURE_BAND), default=2.0)
        kept: list[OcrRow] = []
        dropped_last = False
        for row in rows:
            if (row.upright and row in recurring) or row.bottom <= header_end or row.top >= footer_start or notice_piece(row):
                dropped_last = True
                continue
            kept.append(replace(row, continues=False) if row.continues and (dropped_last or not kept) else row)
            dropped_last = False
        kept_pages.append(kept)
    return kept_pages


def page_paragraphs(rows: list[OcrRow], code_shape: CodeShape | None = None) -> list[str]:
    """The page's paragraphs: each row, with the rows that go on from it (a wrapped line) joined to it. A row ending in a split word
    ("Over-") always goes on in the next, joining the word. A row that ends a sentence or a label ("Satisfies:") ends its paragraph, as a
    text PDF's line that ends a sentence does (a sentence that happens to end at the edge only parts two paragraphs of one item, never two
    items). A row that opens with a section number ("1.3 Revision history"), a requirement code ("REQ-002: ...") or the document's own code
    shape ("abc_12 The unit ...") starts a paragraph whatever the row above, as in a text PDF (pdf_loader._lines_to_paragraphs)."""
    paragraphs: list[str] = []
    for row in rows:
        opens = bool(
            _SECTION_NUMBER_OPENS.match(row.text) or opens_a_requirement(row.text) or (code_shape is not None and code_shape.opens(row.text))
        )
        split_word = bool(paragraphs) and paragraphs[-1].endswith("-") and paragraphs[-1][-2:-1].isalpha()
        wraps = row.continues and not opens and bool(paragraphs) and not paragraphs[-1].rstrip().endswith(_ENDS_A_LINE)
        if paragraphs and (split_word or wraps):
            paragraphs[-1] += row.text if paragraphs[-1].endswith("-") else " " + row.text
        else:
            paragraphs.append(row.text)
    return paragraphs


def scanned_pages_paragraphs(pages: list[list[OcrRow]]) -> list[list[str]]:
    """Every scanned page's paragraphs, its furniture left out; the code shape is learned from all its rows, as a text PDF learns it from
    its lines."""
    kept = without_page_furniture(pages)
    code_shape = learn_code_shape(row.text for rows in kept for row in rows)
    if code_shape is not None:
        kept = [[replace(row, text=_with_code(row, code_shape)) for row in rows] for rows in kept]
    return [page_paragraphs(rows, code_shape) for rows in kept]


def _with_code(row: OcrRow, code_shape: CodeShape) -> str:
    """The row's text with its code read as the document writes its codes: a misread glyph repaired (repaired_code), or the word OCR doubted
    at the row's start put back when, read that way, it is the document's own code before a requirement's text."""
    text = repaired_code(row.text, code_shape)
    if row.doubtful_lead and not code_shape.opens(text):
        with_lead = repaired_code(f"{row.doubtful_lead} {text}", code_shape)
        if code_shape.opens(with_lead):
            return with_lead
    return text


# What OCR mistakes in a code: in a sans-serif font a capital I and a lowercase l are one glyph, and an l can break into two narrow strokes
# ("ii", "iI"). A run of one or two such glyphs is tried as "l", then as "i", only on a code that misses the document's own shape.
_NARROW_GLYPHS = re.compile(r"[iIl|1]{1,2}")


def repaired_code(text: str, code_shape: CodeShape) -> str:
    """The row with its leading code read as the document writes its codes, when OCR misread a glyph of it ("bIt_3" -> "blt_3" in a
    document of "abc_12" codes) or read a speck after it ("inp_8&"); the row as it is otherwise. A code that already has the document's shape is never changed (nothing on the
    page says it is wrong), and a repair is kept only when it gives exactly that shape, so a requirement is never lost to a misread glyph."""
    if code_shape.opens(text):
        return text
    token = leading_code_token(text)
    if token is None:
        return text
    candidates = [token[:-1]] if not token[-1].isalnum() else []  # a speck OCR read after the code ("inp_8&")
    head, sep, tail = token.partition("_") if "_" in token else (token, "", "")
    for match in _NARROW_GLYPHS.finditer(head):
        candidates += [head[: match.start()] + glyph + head[match.end() :] + sep + tail for glyph in ("l", "i")]
    for candidate in candidates:
        if candidate != token and code_shape.opens(text.replace(token, candidate, 1)):
            return text.replace(token, candidate, 1)
    return text


def ocr_blocks(paragraphs: list[str], path: str, page: int) -> list[Block]:
    """One block per recognised paragraph of a scanned page (ids are set by the caller). A scan marks no heading: its numbered title lines
    are its headings (app.loaders.plain_headings), so the scan states the same tree as the file it was made from. A contents page is the
    exception: OCR does not keep its dot leaders, so its entries would read as headings; they are left as they are, front matter before
    the first numbered section (app.leveling.document_layout)."""
    blocks = [
        Block(
            id="",
            kind=BlockKind.OPEN_TBD if _OPEN_TBD_PATTERN.search(text) else BlockKind.PARAGRAPH,
            text=text,
            source_ref=SourceRef(document_path=path, start_offset=0, end_offset=len(text), page=page),
        )
        for text in paragraphs
    ]
    if any(_CONTENTS_TITLE.match(text.strip()) for text in paragraphs):
        return blocks
    return promote_numbered_headings(blocks, scanned=True)


def load_pdf_with_ocr_fallback(
    path: str,
    languages: str = "eng",
    describe_figure: Callable[[bytes], str | None] | None = None,
    on_figure_bytes: Callable[[bytes], None] | None = None,
    on_ocr_page: Callable[[int, int, int, int, str], None] | None = None,
    for_kb: bool = False,
) -> CanonicalDoc:
    """`for_kb`: forwarded to load_pdf (drawn diagrams described for the knowledge base).

    `on_ocr_page(done, total, page_number, page_count, text)` is optional
    and display-only (job transparency, B10): called after each scanned page is
    recognised, with how many scanned pages are done of how many there are, the
    PDF page just read, the PDF's page count and the recognised text. It never
    changes the result, and an error inside it is ignored."""
    # Forwarded only when set, so a caller without the hook sees load_pdf
    # called exactly as before.
    byte_hook = {"on_figure_bytes": on_figure_bytes} if on_figure_bytes is not None else {}
    if for_kb:
        byte_hook["for_kb"] = True
    reader = PdfReader(path)
    num_pages = len(reader.pages)

    any_scanned = any(not page_has_extractable_text(path, i) for i in range(num_pages))
    if not any_scanned:
        return load_pdf(path, describe_figure=describe_figure, languages=languages, **byte_hook)

    file_path = Path(path)
    sha256 = hashlib.sha256(file_path.read_bytes()).hexdigest()
    document = Document(path=path, format=DocumentFormat.PDF_SCANNED, sha256=sha256)

    text_doc = load_pdf(path, describe_figure=describe_figure, languages=languages, **byte_hook)
    blocks: list[Block] = list(text_doc.blocks)

    scanned_total = (
        sum(1 for i in range(num_pages) if not page_has_extractable_text(path, i))
        if on_ocr_page is not None
        else 0
    )
    scanned_done = 0
    scanned: dict[int, list[OcrRow]] = {}
    for page_index in range(num_pages):
        if page_has_extractable_text(path, page_index):
            continue
        scanned[page_index] = ocr_page_to_rows(path, page_index, languages=languages)
        scanned_done += 1
        if on_ocr_page is not None:
            try:
                text = "\n".join(page_paragraphs(scanned[page_index])).strip()
                on_ocr_page(scanned_done, scanned_total, page_index + 1, num_pages, text)
            except Exception:  # noqa: BLE001 - observation must never break the job
                on_ocr_page = None
    for page_index, paragraphs in zip(scanned, scanned_pages_paragraphs(list(scanned.values()))):
        blocks.extend(ocr_blocks(paragraphs, path, page_index + 1))
    # A scanned page is one picture of the page: the picture is the scan itself, read above, not a figure of the document.
    scanned_pages = {page_index + 1 for page_index in scanned}
    blocks = [b for b in blocks if not (b.kind == BlockKind.FIGURE and b.source_ref.page in scanned_pages)]
    figures = [f for f in text_doc.figures if f.source_ref.page not in scanned_pages]

    # text_doc.blocks is page-ordered but only covers pages with extractable
    # text; OCR blocks for scanned pages were appended above in a separate
    # pass, so a document like [text, scanned, text] would otherwise end up
    # as [page1, page3, page2-OCR] instead of [page1, page2-OCR, page3].
    # Re-sort by page (stable, so same-page block order is preserved) and
    # reassign sequential ids — nothing downstream keys off a block's
    # original id value beyond uniqueness.
    blocks.sort(key=lambda b: b.source_ref.page or 0)
    for i, block in enumerate(blocks):
        block.id = f"b{i}"

    return CanonicalDoc(document=document, blocks=blocks, tables=text_doc.tables, figures=figures)
