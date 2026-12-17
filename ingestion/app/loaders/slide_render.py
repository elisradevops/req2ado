"""Slides rendered to images, for the knowledge base: a slide whose diagram is only drawn (app.loaders.diagram_utils.needs_render)
is described by the vision model like a picture.

The deck is converted to PDF once by headless LibreOffice Impress (hidden slides included, so PDF page N is slide N), and each
requested page is rendered with poppler. Any failure (no soffice, a timeout, a page count that does not match the deck) renders
nothing: the slide's text is still read."""

from __future__ import annotations

import io
import logging
import subprocess
import tempfile
from pathlib import Path

from app.loaders.office_convert import _TIMEOUT_SECONDS

logger = logging.getLogger(__name__)

_RENDER_DPI = 110
_EXPORT_FILTER = 'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"}}'


def render_slides(pptx_path: str, slide_numbers: set[int], slide_count: int) -> dict[int, bytes]:
    """PNG bytes for each requested 1-based slide number; {} when the deck cannot be rendered."""
    if not slide_numbers:
        return {}
    from pdf2image import convert_from_path
    from pypdf import PdfReader

    with tempfile.TemporaryDirectory() as out_dir:
        try:
            subprocess.run(
                [
                    "soffice",
                    "--headless",
                    f"-env:UserInstallation=file://{Path(out_dir) / 'lo_profile'}",
                    "--convert-to",
                    _EXPORT_FILTER,
                    "--outdir",
                    out_dir,
                    pptx_path,
                ],
                capture_output=True,
                timeout=_TIMEOUT_SECONDS,
                check=True,
            )
            pdf_path = str(Path(out_dir) / f"{Path(pptx_path).stem}.pdf")
            pages = len(PdfReader(pdf_path).pages)
            if pages != slide_count:
                logger.warning("deck rendered to %s pages for %s slides; drawn slides are not described", pages, slide_count)
                return {}
            rendered: dict[int, bytes] = {}
            for number in sorted(slide_numbers):
                image = convert_from_path(pdf_path, dpi=_RENDER_DPI, first_page=number, last_page=number)[0]
                buffer = io.BytesIO()
                image.save(buffer, format="PNG")
                rendered[number] = buffer.getvalue()
            return rendered
        except Exception:  # noqa: BLE001 -- a deck that cannot be rendered keeps its text; its drawings are not described
            logger.warning("could not render slides for the knowledge base", exc_info=True)
            return {}
