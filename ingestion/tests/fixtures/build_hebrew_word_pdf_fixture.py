"""Builds tests/fixtures/hebrew_word_export.pdf: a right-to-left Word document exported to PDF by LibreOffice Writer, the way a real
Hebrew requirements document reaches us. Its text layer reads in visual order (app.loaders.bidi_text).

Needs soffice (the ingestion image has it): `docker exec -w /app <ingestion> python tests/fixtures/build_hebrew_word_pdf_fixture.py <out_dir>`.
"""

from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

from docx import Document
from docx.oxml import OxmlElement

PARAGRAPHS = [
    "דרישות המערכת",
    "המערכת תשמור כל דרישה שאושרה על ידי ועדת הסקירה.",
    "כל דרישה תכלול מזהה SRS-12 ומקור מאושר (ראו סעיף 4.2).",
    "זמן התגובה יהיה קטן מ-200 מילישניות.",
]
ENGLISH_LINE = "The review board approves the word שלום before release."
TABLE = [("קריטריון", "תנאי מעבר"), ("ניתן לבדיקה", "קיימת שיטת אימות חוזרת"), ("עקיב", "קישור למקור SRD-7")]


def _rtl(paragraph) -> None:
    paragraph._p.get_or_add_pPr().append(OxmlElement("w:bidi"))
    for run in paragraph.runs:
        run._r.get_or_add_rPr().append(OxmlElement("w:rtl"))


def build(out_dir: str) -> Path:
    document = Document()
    for text in PARAGRAPHS:
        _rtl(document.add_paragraph(text))
    document.add_paragraph(ENGLISH_LINE)
    table = document.add_table(rows=len(TABLE), cols=2)
    table.style = "Table Grid"
    for r, row in enumerate(TABLE):
        for c, text in enumerate(row):
            paragraph = table.cell(r, c).paragraphs[0]
            paragraph.add_run(text)
            _rtl(paragraph)
    with tempfile.TemporaryDirectory() as work:
        docx_path = Path(work) / "hebrew_word_export.docx"
        document.save(docx_path)
        subprocess.run(
            ["soffice", "--headless", f"-env:UserInstallation=file://{work}/lo", "--convert-to", "pdf", "--outdir", out_dir, str(docx_path)],
            capture_output=True,
            timeout=180,
            check=True,
        )
    return Path(out_dir) / "hebrew_word_export.pdf"


if __name__ == "__main__":
    print(build(sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).parent)))
