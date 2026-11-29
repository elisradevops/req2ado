from __future__ import annotations

import hashlib
import re
from pathlib import Path

from striprtf.striprtf import rtf_to_text

from app.canonical.model import Block, BlockKind, CanonicalDoc, Document, DocumentFormat, SourceRef
from app.loaders.encoding_utils import unsupported_encoding_note
from app.loaders.plain_headings import promote_numbered_headings

# striprtf writes both a paragraph mark (\par) and a soft line break inside one paragraph (\line) as a newline. The soft break is kept apart
# as U+2028 (written as an RTF \u escape, which striprtf decodes) and becomes a newline inside its paragraph's text.
_SOFT_BREAK = "\u2028"
_LINE_WORD = re.compile(r"\\line(?![a-zA-Z])-?\d* ?")


def load_rtf(path: str) -> CanonicalDoc:
    """RTF formatting/embedded objects are discarded -- striprtf recovers
    plain text only, same MVP-level fidelity tradeoff as PDF's text
    extraction. One block per paragraph mark (\\par): a numbered heading
    or a requirement is its own paragraph, as in a Word file, so the file's
    numbering states its tree (depth.resolve_block_depth). A soft line
    break (\\line) stays inside its paragraph."""
    file_path = Path(path)
    raw = file_path.read_bytes()
    sha256 = hashlib.sha256(raw).hexdigest()
    document = Document(path=path, format=DocumentFormat.RTF, sha256=sha256)

    decoded = raw.decode("utf-8", errors="replace")
    # errors="replace" never raises, so a non-UTF-8 RTF (e.g. CP1252/CP1255
    # content) degraded silently with no signal at all -- U+FFFD only ever
    # appears here as a result of that substitution, never as real document
    # content, so its presence is an exact, reliable detector.
    had_decode_error = "�" in decoded
    text = rtf_to_text(_LINE_WORD.sub(r"\\u8232?", decoded))

    blocks: list[Block] = []
    block_id = 0
    if had_decode_error:
        blocks.append(unsupported_encoding_note(path, f"b{block_id}", "utf-8"))
        block_id += 1
    offset = 0
    for paragraph in (p for p in text.split("\n") if p.strip()):
        start = text.index(paragraph, offset)
        end = start + len(paragraph)
        offset = end
        blocks.append(
            Block(
                id=f"b{block_id}",
                kind=BlockKind.PARAGRAPH,
                text=paragraph.strip().replace(_SOFT_BREAK, "\n"),
                source_ref=SourceRef(document_path=path, start_offset=start, end_offset=end),
            )
        )
        block_id += 1
    # striprtf drops the formatting that marked a heading: the numbered title lines are its headings (app.loaders.plain_headings).
    return CanonicalDoc(document=document, blocks=promote_numbered_headings(blocks))
