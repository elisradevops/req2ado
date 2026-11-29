from __future__ import annotations

import hashlib
import logging
from collections.abc import Callable
from pathlib import Path

from PIL import Image, ImageSequence

from app.canonical.model import (
    Block,
    BlockKind,
    CanonicalDoc,
    Document,
    DocumentFormat,
    Figure,
    SourceRef,
)

logger = logging.getLogger(__name__)

# A scan is a page of running text; a diagram or a photo carries a few labels at most. Below this many recognised words the image is a
# figure, described as before, not a document.
MIN_SCAN_WORDS = 40


def _scanned_text(path: str, languages: str) -> list[Block]:
    """The image's text, every frame (a multi-page TIFF is a scanned document, one page per frame), read as a scanned PDF's pages are
    (app.loaders.ocr): its page furniture left out, one block per paragraph, its numbered title lines its headings. Empty when no frame
    carries a page's worth of text (MIN_SCAN_WORDS: a photo, a labelled diagram) or OCR cannot run."""
    from app.loaders.ocr import ocr_blocks, scanned_pages_paragraphs
    from app.loaders.pdf_loader import ocr_image_to_rows

    try:
        with Image.open(path) as image:
            pages = [ocr_image_to_rows(frame.convert("RGB"), languages=languages) for frame in ImageSequence.Iterator(image)]
    except Exception:  # noqa: BLE001 -- an unreadable frame or a missing OCR engine leaves the image a figure, as before
        logger.warning("OCR of the image failed; it is kept as a figure", exc_info=True)
        return []
    if sum(len(row.text.split()) for rows in pages for row in rows) < MIN_SCAN_WORDS:
        return []
    blocks: list[Block] = []
    for page, paragraphs in enumerate(scanned_pages_paragraphs(pages), start=1):
        blocks.extend(ocr_blocks(paragraphs, path, page))
    for i, block in enumerate(blocks):
        block.id = f"b{i}"
    return blocks


def load_image(
    path: str,
    describe_figure: Callable[[bytes], str | None] | None = None,
    on_figure_bytes: Callable[[bytes], None] | None = None,
    languages: str = "eng",
) -> CanonicalDoc:
    """An image whose frames carry a page's worth of text is a scan: its text is the document, read by OCR frame by frame (_scanned_text), as a scanned PDF's
    pages are; it is not described as a picture.

    Otherwise, a standalone image file (not embedded in a docx/pptx) is treated as
    ONE Figure + ONE FIGURE-kind Block spanning the whole document -- there
    is no other content to extract. `describe_figure` uses the SAME
    single-arg (image bytes -> caption) convention as load_docx/load_pptx --
    the caller (app.main's dispatch_by_extension wiring) is responsible for
    closing over this file's own real mime type (via mimetypes.guess_type)
    so the vision call's data URI isn't mislabeled as image/png for a real
    JPEG/GIF/etc (see OrchestratorVisionClient.describe_figure's own
    docstring), keeping every loader's describe_figure parameter the same
    shape. None (the default) leaves the figure as a bare '[FIGURE: none]'
    placeholder. A captioning failure never raises -- it degrades to the
    placeholder, since a Figure with no caption is a normal (if less useful)
    outcome, not a broken document."""
    file_path = Path(path)
    content = file_path.read_bytes()
    sha256 = hashlib.sha256(content).hexdigest()
    document = Document(path=path, format=DocumentFormat.IMAGE, sha256=sha256)

    if on_figure_bytes is not None:
        try:
            on_figure_bytes(content)
        except Exception:  # noqa: BLE001 -- byte capture must not abort ingestion
            logger.warning("on_figure_bytes failed", exc_info=True)
    scanned = _scanned_text(path, languages)
    if scanned:
        return CanonicalDoc(document=document, blocks=scanned)

    caption = None
    if describe_figure is not None:
        try:
            caption = describe_figure(content)
        except Exception:  # noqa: BLE001 -- a vision failure must not abort ingestion
            caption = None

    figure = Figure(
        id="f0",
        caption=caption,
        source_ref=SourceRef(document_path=path, start_offset=0, end_offset=0),
    )
    block = Block(
        id="b0",
        kind=BlockKind.FIGURE,
        text=f"[FIGURE: {caption or 'none'}]",
        source_ref=SourceRef(document_path=path, start_offset=0, end_offset=0),
    )
    return CanonicalDoc(document=document, blocks=[block], figures=[figure])
