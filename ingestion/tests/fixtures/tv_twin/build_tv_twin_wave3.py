"""The TV twin in wave 3's formats (MD, TXT, RTF, PPTX, a scanned PDF and a multi-page TIFF), rendered from the same data as its PDF and DOCX
(build_tv_twin_pdf.py), so every format must build one tree (tv_gold_tree.json). The owner's rule holds for all of them: **the file's own
work-item tree is the output hierarchy, exactly**. Each rendering states the same tree the way its format does:

- MD: `#` headings carrying the section numbers; TXT: numbered heading lines; RTF: numbered bold heading paragraphs;
- PPTX: one slide per section, its title the numbered heading, its body the section's text and requirements;
- scanned PDF and TIFF: the PDF twin's pages as images (300 dpi), read by OCR.
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
from build_tv_twin_pdf import (  # noqa: E402
    ABBREVIATIONS,
    COMPANY,
    DEFINITIONS,
    DOC_TYPE,
    REFERENCES,
    SECTIONS,
    TRACE_LABEL,
    Req,
    Section,
    build_twin_spec_pdf,
    twin_truth,
)

TITLE_LINES = ["[220.3] Vireo Television Set (VTS)"]


def _plain(text: str) -> str:
    return " ".join(text.replace("-<br/>", "-").replace("<br/>", " ").replace("|", " ").split())


def _requirement_paragraphs(r: Req) -> list[list[str]]:
    """A requirement as the paragraphs a reader sees, each a list of lines: its code and statement, its list, its note, its trace. A
    full-width note is a paragraph of its own after it, as in the PDF (see _blocks)."""
    paragraphs = [[f"{r.code} {_plain(r.text)}" if r.code else _plain(r.text)]]
    if r.items:
        paragraphs.append([f"- {_plain(item)}" if r.marker else _plain(item) for item in r.items])
    if r.note:
        paragraphs.append([_plain(r.note)])
    if r.parents:
        paragraphs.append([TRACE_LABEL, *r.parents])
    return paragraphs


def _table_lines(s: Section, codes: list[str]) -> list[list[str]]:
    if s.number == "1.3":
        return [["Issue", "Date", "Change", "Approved"]]
    if s.number == "1.4":
        return [list(r) for r in REFERENCES]
    if s.number == "1.5":
        return [list(a) for a in ABBREVIATIONS]
    if s.number == "3":
        return [["Identity in external document", "Identity in this document"]] + [["", c] for c in codes]
    return []


def _blocks():
    """The document in reading order as (kind, payload): ("cover", lines), ("heading", (level, text)), ("text", line), ("table", rows),
    ("requirement", paragraphs)."""
    truth = twin_truth()
    yield "cover", [DOC_TYPE, *TITLE_LINES, "for LARK PROGRAMME", "Prepared by", COMPANY]
    for s in SECTIONS:
        level = s.number.count(".") + 1
        yield "heading", (level, f"{s.number} {s.title}")
        for sentence in s.prose:
            yield "text", _plain(sentence)
        rows = _table_lines(s, truth.back_matter_codes)
        if rows:
            yield "table", rows
        if s.number == "1.5":
            for d in DEFINITIONS:
                yield "text", _plain(d)
        for r in s.reqs:
            yield "requirement", _requirement_paragraphs(r)
            if r.full_note:
                yield "text", _plain(r.full_note)


def build_md(out_dir: Path) -> Path:
    out: list[str] = []
    for kind, payload in _blocks():
        if kind == "cover":
            out += [f"**{line}**" for line in payload] + [""]
        elif kind == "heading":
            level, text = payload
            out += [f"{'#' * level} {text}", ""]
        elif kind == "text":
            out += [payload, ""]
        elif kind == "table":
            out += ["| " + " | ".join(payload[0]) + " |", "|" + "---|" * len(payload[0])]
            out += ["| " + " | ".join(row) + " |" for row in payload[1:]] + [""]
        else:
            for paragraph in payload:
                out += [*paragraph, ""]
    path = Path(out_dir) / "tv_twin_spec.md"
    path.write_text("\n".join(out), encoding="utf-8")
    return path


def build_txt(out_dir: Path) -> Path:
    out: list[str] = []
    for kind, payload in _blocks():
        if kind == "cover":
            out += list(payload) + [""]
        elif kind == "heading":
            out += [payload[1], ""]
        elif kind == "text":
            out += [payload, ""]
        elif kind == "table":
            out += ["\t".join(row) for row in payload] + [""]
        else:
            for paragraph in payload:
                out += [*paragraph, ""]
    path = Path(out_dir) / "tv_twin_spec.txt"
    path.write_text("\n".join(out), encoding="utf-8")
    return path


def _rtf_escape(text: str) -> str:
    out = []
    for ch in text:
        if ch in "\\{}":
            out.append("\\" + ch)
        elif ord(ch) > 127:
            out.append(f"\\u{ord(ch) if ord(ch) < 32768 else ord(ch) - 65536}?")
        else:
            out.append(ch)
    return "".join(out)


def build_rtf(out_dir: Path) -> Path:
    out = ["{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\fs20"]
    for kind, payload in _blocks():
        if kind == "cover":
            out += [f"{{\\b {_rtf_escape(line)}}}\\par" for line in payload]
        elif kind == "heading":
            level, text = payload
            out.append(f"{{\\b\\fs{28 - 2 * level} {_rtf_escape(text)}}}\\par")
        elif kind == "text":
            out.append(_rtf_escape(payload) + "\\par")
        elif kind == "table":
            out += [_rtf_escape("\t".join(row)) + "\\par" for row in payload]
        else:
            out += [_rtf_escape(line) + "\\par" for paragraph in payload for line in paragraph]
    out.append("}")
    path = Path(out_dir) / "tv_twin_spec.rtf"
    path.write_text("\n".join(out), encoding="ascii")
    return path


def build_pptx(out_dir: Path) -> Path:
    from pptx import Presentation
    from pptx.util import Inches, Pt

    deck = Presentation()
    deck.slide_width, deck.slide_height = Inches(13.333), Inches(7.5)
    layout = deck.slide_layouts[1]  # title and content
    slide = None
    for kind, payload in _blocks():
        if kind == "cover":
            cover = deck.slides.add_slide(deck.slide_layouts[0])
            cover.shapes.title.text = TITLE_LINES[0]
            cover.placeholders[1].text = "\n".join([DOC_TYPE, "for LARK PROGRAMME", COMPANY])
            continue
        if kind == "heading":
            slide = deck.slides.add_slide(layout)
            slide.shapes.title.text = payload[1]
            body = slide.placeholders[1].text_frame
            body.clear()
            continue
        if kind == "text":
            lines = [payload]
        elif kind == "table":
            lines = ["\t".join(row) for row in payload]
        else:
            lines = [line for paragraph in payload for line in paragraph]
        for line in lines:
            paragraph = body.paragraphs[0] if not body.paragraphs[0].text and len(body.paragraphs) == 1 else body.add_paragraph()
            paragraph.text = line
            paragraph.font.size = Pt(10)
    path = Path(out_dir) / "tv_twin_spec.pptx"
    deck.save(str(path))
    return path


def _page_images(out_dir: Path, dpi: int = 300):
    import pypdfium2

    pdf_path, _truth = build_twin_spec_pdf(Path(out_dir))
    document = pypdfium2.PdfDocument(str(pdf_path))
    try:
        return [document[i].render(scale=dpi / 72).to_pil().convert("L") for i in range(len(document))]
    finally:
        document.close()


def build_scanned_pdf(out_dir: Path) -> Path:
    pages = _page_images(out_dir)
    path = Path(out_dir) / "tv_twin_scanned.pdf"
    pages[0].save(path, save_all=True, append_images=pages[1:], resolution=300)
    return path


def build_tiff(out_dir: Path) -> Path:
    pages = _page_images(out_dir)
    path = Path(out_dir) / "tv_twin_scan.tiff"
    pages[0].save(path, save_all=True, append_images=pages[1:], compression="tiff_lzw", dpi=(300, 300))
    return path


BUILDERS = {"md": build_md, "txt": build_txt, "rtf": build_rtf, "pptx": build_pptx, "scanned.pdf": build_scanned_pdf, "tiff": build_tiff}


if __name__ == "__main__":
    for label, build in BUILDERS.items():
        print(label, build(HERE / "out"))
