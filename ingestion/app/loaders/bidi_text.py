"""PDF text lines in reading (logical) order for Hebrew and Arabic.

pdfplumber puts a line's characters in the order of their position on the page, left to right. A PDF that displays Hebrew correctly
therefore reads in visual order: "דרישות המערכת" comes out as "תכרעמה תושירד", while a Latin or numeric run inside it ("SRS-12") keeps
its own left-to-right order. This turns such a line back into the order it is read in:

- a line whose Hebrew/Arabic letters outnumber its Latin ones reads right to left: the whole line is reversed, then each left-to-right
  run (Latin letters and digits, with the punctuation between them) is turned back;
- any other line reads left to right: only its Hebrew/Arabic runs are reversed in place.

A line with no Hebrew or Arabic letter is returned unchanged. Brackets are not swapped: the text layer holds the real character and only
the drawn glyph is mirrored (checked on a LibreOffice Writer export). Text already in logical order (OCR output) must not be passed here."""

from __future__ import annotations

import re

_RTL = "֐-ࣿיִ-﷿ﹰ-﻿"  # Hebrew, Arabic and their presentation forms
_RTL_LETTER = re.compile(f"[{_RTL}]")
# A left-to-right run: from a Latin letter or digit to the last one before a Hebrew/Arabic letter, punctuation and spaces inside included.
_LTR_RUN = re.compile(f"[A-Za-z0-9À-ɏ](?:[^{_RTL}]*[A-Za-z0-9À-ɏ])?")
# A right-to-left run inside a left-to-right line: from one Hebrew/Arabic letter to the last before a Latin letter or digit.
_RTL_RUN = re.compile(f"[{_RTL}](?:[^A-Za-z0-9À-ɏ]*[{_RTL}])?")


def _latin_letters(text: str) -> int:
    return sum(1 for char in text if char.isalpha() and char < "ɐ")


def logical_order(line: str) -> str:
    """One extracted PDF line in reading order (see the module doc)."""
    rtl_letters = len(_RTL_LETTER.findall(line))
    if rtl_letters == 0:
        return line
    if rtl_letters >= _latin_letters(line):
        return _LTR_RUN.sub(lambda run: run.group(0)[::-1], line[::-1])
    return _RTL_RUN.sub(lambda run: run.group(0)[::-1], line)


def logical_order_text(text: str) -> str:
    """`logical_order` for each line of a multi-line text (a table cell)."""
    return "\n".join(logical_order(line) for line in text.split("\n"))
