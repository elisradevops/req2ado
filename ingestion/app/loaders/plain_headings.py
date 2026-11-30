"""Numbered headings in files that carry only text (TXT, RTF, a scan's OCR text).

A Word file or a PDF marks its headings (a style, a font size); these files do not, so their numbering is how they state their tree. A reader
sees "2.3.1 Terrestrial tuner" on a line of its own as a heading, and "2.3.1 The tuner shall lock within 1 s." as a numbered paragraph. The
same reading here: a paragraph that is one line, opens with a section number and goes on with a short name (not a sentence: no closing
punctuation, no obligation word) is a HEADING at its number's depth, the way the PDF loader levels a numbered heading. **The file's own
work-item tree is the output hierarchy, exactly** (owner, 2026-11-29): the headings found here are the tree the builders then follow.
"""

from __future__ import annotations

import re

from app.canonical.model import Block, BlockKind
from app.leveling.document_grammar import OBLIGATION
from app.leveling.numbering import numbering_depth, parse_numbering

MAX_HEADING_WORDS = 12
# OCR reads a speck after a heading as a full stop ("2.4.2 Safety and EMC."): in a scan, a name this short with one stop is still a title.
MAX_SCANNED_WORDS_WITH_STOP = 6
_SENTENCE_END = (".", ";", ":", ",", "?", "!")
# A contents entry leads its title to its page number with a run of dots ("2.1 Input Power ........ 4"): it names a heading, it is not one.
_LEADER = re.compile(r"(?:\.\s?){4,}|\u2026")


def _without_stray_stop(name: str) -> str:
    return name[:-1] if name.endswith(".") and not name.endswith("..") and len(name.split()) <= MAX_SCANNED_WORDS_WITH_STOP else name


def heading_level(text: str, scanned: bool = False) -> int | None:
    """The heading level of a numbered title line, or None when the text is not one. `scanned`: the text was read by OCR, which may add a
    stop after a short title."""
    if "\n" in text.strip() or _LEADER.search(text):
        return None
    label, name = parse_numbering(text)
    name = " ".join(name.split())
    if scanned:
        name = _without_stray_stop(name)
    if label is None or not any(ch.isalpha() for ch in name):
        return None
    if len(name.split()) > MAX_HEADING_WORDS or name.endswith(_SENTENCE_END) or OBLIGATION.search(name):
        return None
    return numbering_depth(label)


def promote_numbered_headings(blocks: list[Block], scanned: bool = False) -> list[Block]:
    """Every paragraph that is a numbered title line becomes a HEADING at its number's depth; the rest is left as it is. In a scan, a stop
    OCR added after a short title is not part of the title."""
    for block in blocks:
        if block.kind != BlockKind.PARAGRAPH:
            continue
        level = heading_level(block.text, scanned=scanned)
        if level is not None:
            name = parse_numbering(block.text)[1].strip()
            if scanned and _without_stray_stop(name) != name:
                block.text = block.text.strip()[:-1]
            block.kind = BlockKind.HEADING
            block.heading_level = level
            block.number_label = parse_numbering(block.text)[0]
    return blocks
