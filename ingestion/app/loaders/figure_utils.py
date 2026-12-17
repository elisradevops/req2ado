from __future__ import annotations

import re

from app.canonical.model import Block, BlockKind, Figure, SourceRef

_FIGURE_CAPTION_PATTERN = re.compile(r"^Figure\s+[\w.]+[:.]?\s*(.*)$", re.IGNORECASE)
# The label a caption line opens with ("Figure 7", "Fig. 3-2", "Table 4", "איור 2"): the word and the number, nothing after them.
_CAPTION_LABEL_PATTERN = re.compile(r"^\s*(Figure|Fig\.?|Table|איור|טבלה)\s*(\d+(?:[.\-]\d+)*)[a-zA-Z]?(?=[\s:.\-–—)]|$)", re.IGNORECASE)


# A vision model's own description of a knowledge-base image is wrapped in these marks: it helps a reader place what the image shows, but
# it is the model's words, never the document's, so it is never quoted as what the knowledge base states (app.kb.conditions). The image's
# own transcribed text is left unmarked. The marks are rare enough never to occur in a document.
MODEL_TEXT_OPEN = "\u27e6"
MODEL_TEXT_CLOSE = "\u27e7"
_MODEL_TEXT = re.compile(re.escape(MODEL_TEXT_OPEN) + ".*?" + re.escape(MODEL_TEXT_CLOSE), re.DOTALL)
# Invisible bidirectional controls (LRM/RLM, embeddings and overrides, isolates): Hebrew text often carries them, and they are not words.
_BIDI_CONTROLS = re.compile("[\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def model_written(text: str) -> str:
    """`text` marked as written by a model (see MODEL_TEXT_OPEN); its own marks are removed so the span closes where it should."""
    return MODEL_TEXT_OPEN + text.replace(MODEL_TEXT_OPEN, "").replace(MODEL_TEXT_CLOSE, "") + MODEL_TEXT_CLOSE


def document_words(text: str) -> str:
    """`text` without what a model wrote into it and without invisible bidi controls: what the document itself says."""
    return _BIDI_CONTROLS.sub("", _MODEL_TEXT.sub(" ", text))


def caption_label(text: str) -> tuple[str, str] | None:
    """("figure" | "table", number) for a line that opens with a numbered caption label, else None. "Fig." and the Hebrew words are
    the same kinds; the number keeps its own dots and dashes ("3-2")."""
    match = _CAPTION_LABEL_PATTERN.match(text or "")
    if match is None:
        return None
    word = match.group(1).lower().rstrip(".")
    kind = "table" if word in {"table", "טבלה"} else "figure"
    return kind, match.group(2)


def caption_label_text(text: str) -> str | None:
    """The label a caption line opens with, as printed ("Figure 7"), or None."""
    match = _CAPTION_LABEL_PATTERN.match(text or "")
    return match.group(0).strip() if match else None


def extract_figure_title(text: str) -> str | None:
    """Parses an author-written "Figure N: Title" (or "Figure N." with no
    title) line into just the title text. Returns None when `text` doesn't
    look like a figure-label line at all -- callers with an independent
    signal that the text IS a caption regardless (e.g. docx's own "Caption"
    paragraph style) should fall back to the raw stripped text themselves;
    callers relying on this pattern as their ONLY signal (e.g. pdf's
    geometric-proximity heuristic) should treat None as "not a caption"."""
    stripped = text.strip()
    match = _FIGURE_CAPTION_PATTERN.match(stripped)
    if match is None:
        return None
    return match.group(1).strip() or stripped


def append_figure(
    figures: list[Figure],
    blocks: list[Block],
    *,
    figure_id: str,
    block_id: str,
    caption: str | None,
    document_path: str,
    start_offset: int,
    end_offset: int,
    page: int | None = None,
    name: str | None = None,
    label: str | None = None,
) -> None:
    """Emits the matching Figure+Block pair every visual loader (pdf/docx/
    pptx) produces for one detected image -- same id scheme, same
    source_ref shape, same `[FIGURE: ...]` block-text convention. Was
    hand-repeated at each of the 4 call sites across those 3 loaders.
    Callers still own their own id/offset counters and increment them
    after calling this."""
    source_ref = SourceRef(
        document_path=document_path, start_offset=start_offset, end_offset=end_offset, page=page
    )
    figures.append(Figure(id=figure_id, caption=caption, name=name, label=label, source_ref=source_ref))
    blocks.append(
        Block(
            id=block_id,
            kind=BlockKind.FIGURE,
            text=f"[FIGURE: {caption or 'none'}]",
            source_ref=source_ref,
        )
    )
