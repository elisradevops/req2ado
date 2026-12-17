from __future__ import annotations

import hashlib
import logging
import re
from collections.abc import Callable
from pathlib import Path
from typing import Literal

from lxml import etree
from pptx import Presentation
from pptx.enum.dml import MSO_COLOR_TYPE, MSO_FILL_TYPE
from pptx.enum.shapes import MSO_SHAPE_TYPE
from pptx.enum.text import PP_ALIGN
from pptx.shapes.placeholder import PlaceholderPicture
from pptx.table import Table as PptxTable
from pptx.table import _Cell as PptxCell

from app.canonical.model import (
    Block,
    BlockKind,
    CanonicalDoc,
    Document,
    DocumentFormat,
    Figure,
    SourceRef,
    Table,
    TableCell,
)
from app.leveling.numbering import numbering_depth, parse_numbering
from app.loaders import slide_render
from app.loaders.diagram_utils import (
    connector_lines,
    diagram_lines,
    needs_render,
    smartart_data_rid,
)
from app.loaders.figure_utils import append_figure
from app.loaders.reading_order import in_reading_order, is_rtl

logger = logging.getLogger(__name__)

_PLACEHOLDER_TITLE_IDX = 0  # pptx.enum.shapes placeholder idx for the title placeholder

# Mirrors pdf_loader.py's _DEGENERATE_IMAGE_MAX_DIMENSION_PX/
# _is_degenerate_pdf_image and docx_loader.py's _is_degenerate_image_bytes
# exactly (same threshold, same both-dimensions-tiny check) -- the
# underlying problem (a rendering-trick color-fill/gradient-mask image
# getting a full vision call and an unreliable significance verdict) is
# loader-agnostic. python-pptx's own Image.size already reports pixel
# dimensions directly (no Pillow decode needed here, unlike docx_loader.py's
# raw blob bytes).
_DEGENERATE_IMAGE_MAX_DIMENSION_PX = 8


def _is_degenerate_pptx_image(shape) -> bool:
    """Fails open (False, i.e. "keep it") if `.image.size` can't be read at
    all -- a cheap pre-filter for a KNOWN degenerate shape, not a content-
    integrity check."""
    try:
        width, height = shape.image.size
    except Exception:  # noqa: BLE001 -- see docstring: fail open, never drop a real figure over a decode hiccup
        return False
    return (
        width <= _DEGENERATE_IMAGE_MAX_DIMENSION_PX and height <= _DEGENERATE_IMAGE_MAX_DIMENSION_PX
    )


# Slides marked hidden in PowerPoint (`show="0"`) are indexed like any other slide: dropping
# content silently is the worse failure for reference material. Flip to skip them.
_INCLUDE_HIDDEN_SLIDES = True

_DGM_NS = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
_A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
_R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

# An alt text that is only the picture's file name or PowerPoint's own "Picture 3" is not authored
# content.
_AUTO_ALT_TEXT = re.compile(
    r"^(picture|image|graphic)\s*\d*$|\.(png|jpe?g|gif|bmp|tiff?|emf|wmf|svg)$", re.I
)


def _usable_alt_text(shape) -> str | None:
    """The author-written alt text (`cNvPr/@descr`) of a picture, or None when absent or only
    an auto-generated name."""
    try:
        descr = (shape._element.xpath("./p:nvPicPr/p:cNvPr/@descr") or [""])[0].strip()
    except Exception:  # noqa: BLE001 -- alt text is a bonus, never worth failing the deck
        return None
    return descr if descr and not _AUTO_ALT_TEXT.search(descr) else None


def _smartart_node_texts(shape, slide_part, structured: bool = False) -> list[str]:
    """Text of the authored nodes of a SmartArt graphic frame, one string per paragraph, in
    document order; [] when the shape is not SmartArt. Read from the diagram's DATA part
    (`dgm:pt` of type `node`: the `doc`, `pres`, `parTrans` and `sibTrans` points carry no
    authored text). `structured` (knowledge-base reading): the lines of app.loaders.diagram_utils
    (order, cycle, hierarchy) instead. A part that cannot be read or parsed is skipped, never fatal."""
    try:
        graphic_data = shape._element.xpath("./a:graphic/a:graphicData")
        data_rid = smartart_data_rid(graphic_data[0] if graphic_data else None)
        if data_rid is None:
            return []
        blob = slide_part.related_part(data_rid).blob
        if structured:
            return diagram_lines(blob)
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        root = etree.fromstring(blob, parser)
    except Exception:  # noqa: BLE001 -- a malformed diagram part must not abort the deck
        logger.warning("could not read SmartArt text", exc_info=True)
        return []
    texts: list[str] = []
    for point in root.iter(f"{{{_DGM_NS}}}pt"):
        if point.get("type", "node") != "node":
            continue
        for paragraph in point.iter(f"{{{_A_NS}}}p"):
            text = "".join(
                " " if etree.QName(el).localname == "br" else (el.text or "")
                for el in paragraph.iter(f"{{{_A_NS}}}t", f"{{{_A_NS}}}br")
            ).strip()
            if text:
                texts.append(text)
    return texts


def _text_with_breaks(paragraph, break_text: str) -> str:
    """The text of the paragraph's runs, with each soft line break (`a:br`) as `break_text`.
    Falls back to python-pptx's own text (which includes field text) when no run has any."""
    parts: list[str] = []
    for child in paragraph._p:
        name = etree.QName(child).localname
        if name == "r":
            parts.append("".join(t.text or "" for t in child.iter(f"{{{_A_NS}}}t")))
        elif name == "br":
            parts.append(break_text)
    return "".join(parts).strip() or paragraph.text.replace("\v", break_text).strip()


def _chart_value_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, float):
        return str(int(value)) if value.is_integer() else f"{value:f}".rstrip("0").rstrip(".")
    return str(value)


def _chart_table_cells(chart) -> tuple[str | None, list[list[TableCell | None]]]:
    """(title, grid) of a native chart as readable text: header row = a blank corner plus the
    series names, one row per category with each series' value. A chart without categories
    (XY/bubble) keeps its series names only."""
    title = None
    if chart.has_title and chart.chart_title.has_text_frame:
        title = chart.chart_title.text_frame.text.strip() or None
    series = list(chart.series)
    categories = [str(category) for category in chart.plots[0].categories] if series else []
    if not categories:
        grid = [[TableCell(text="Series", is_header=True)]]
        grid += [[TableCell(text=str(s.name))] for s in series]
        return title, grid
    header = [TableCell(text="", is_header=True)] + [
        TableCell(text=str(s.name), is_header=True) for s in series
    ]
    values = [list(s.values) for s in series]
    grid = [header]
    for row_index, category in enumerate(categories):
        row = [TableCell(text=category)]
        for series_values in values:
            value = series_values[row_index] if row_index < len(series_values) else None
            row.append(TableCell(text=_chart_value_text(value)))
        grid.append(row)
    return title, grid


# PP_ALIGN -> TableCell.align, same "only the values with an exact semantic
# match get mapped, everything else falls through to None" convention
# docx_loader.py's _JC_TO_ALIGN already established. DISTRIBUTE/JUSTIFY_LOW/
# THAI_DISTRIBUTE (spread-to-fill-width variants, mainly for CJK text) and
# MIXED (multiple paragraphs in the run-selection disagree -- not applicable
# here since this is read per-paragraph, but python-pptx exposes it as a
# real value) intentionally fall through to None via dict.get rather than
# being guessed at.
_PP_ALIGN_TO_ALIGN: dict[PP_ALIGN, Literal["left", "center", "right", "justify"]] = {
    PP_ALIGN.LEFT: "left",
    PP_ALIGN.CENTER: "center",
    PP_ALIGN.RIGHT: "right",
    PP_ALIGN.JUSTIFY: "justify",
}


def _cell_is_bold(cell: PptxCell) -> bool:
    """Uniform-bold rule -- IDENTICAL semantics to docx_loader.py's
    `_cell_is_bold` (see that function's own docstring for the full
    rationale, mirrored here rather than re-derived): a cell is bold only
    if EVERY run containing non-whitespace text, across every paragraph in
    the cell, is bold. `run.font.bold` is python-pptx's own tri-state read
    (True/False/None, where None means "not explicitly set on this run,
    inherited from the placeholder/layout/master"); None is treated the
    same as False here (not EXPLICITLY bold) via `not run.font.bold`, the
    same conservative approximation docx uses. A cell with no
    non-whitespace runs at all (blank cell) is not bold.
    """
    saw_non_whitespace_run = False
    for paragraph in cell.text_frame.paragraphs:
        for run in paragraph.runs:
            if not run.text.strip():
                continue
            saw_non_whitespace_run = True
            if not run.font.bold:
                return False
    return saw_non_whitespace_run


def _cell_alignment(cell: PptxCell) -> Literal["left", "center", "right", "justify"] | None:
    """First paragraph's `paragraph.alignment` (a `PP_ALIGN` member, or
    `None` when not explicitly set on this paragraph) -- same "first
    paragraph wins" simplification docx_loader.py's `_cell_alignment`
    already established for a cell that can hold multiple paragraphs with
    different alignment each. `dict.get` on a `None` key (unset alignment)
    or any value with no entry in `_PP_ALIGN_TO_ALIGN` both correctly
    resolve to `None` -- no separate branch needed for either case.
    """
    paragraphs = cell.text_frame.paragraphs
    if not paragraphs:
        return None
    return _PP_ALIGN_TO_ALIGN.get(paragraphs[0].alignment)


def _cell_background_color(cell: PptxCell) -> str | None:
    """`cell.fill`, gated against TWO real, confirmed-via-live-introspection
    traps before ever touching `.fore_color`/`.rgb` (see this module's git
    history / the design spec's pptx section for the confirming session):

    Trap 1 -- inherited fill: `cell.fill.type` is `None` for a cell with NO
    explicit `<a:solidFill>`/etc. of its own (`_NoneFill`, confirmed live) --
    the common case, since most real pptx tables get their header/banding
    shading from the table's APPLIED STYLE reference, not per-cell fill XML
    (the pptx analogue of docx's table-style-shading gap, see
    docx_loader.py's `_cell_background_color` docstring). Touching
    `.fore_color` on ANY non-SOLID fill type (`None`/background/gradient/
    textured/patterned/picture/group) raises `TypeError` (confirmed live:
    the base `_Fill.fore_color` property is only overridden by `_SolidFill`
    and `_PattFill`) -- so `fill.type` is checked first, and only
    `MSO_FILL_TYPE.SOLID` is accepted; anything else (including patterned,
    which WOULD have a fore_color but mixes two colors this model has no
    slot for) returns `None` without ever touching `.fore_color`.

    Trap 2 -- theme color: once `fore_color` is safely reached,
    `fore_color.type` can be `MSO_COLOR_TYPE.SCHEME` (a reference into the
    deck's theme palette, e.g. Accent 1) instead of `MSO_COLOR_TYPE.RGB` --
    resolving a theme color to a real hex value requires reading the deck's
    theme XML, explicitly out of scope per the design spec. `.rgb` on a
    SCHEME-type color raises `AttributeError` (confirmed live: `_SchemeColor`
    does not override the base `_Color.rgb` property) -- so `.type` is
    checked BEFORE `.rgb` is ever read, same "check type before touching a
    type-conditional accessor" pattern as Trap 1.

    Literal white (`#ffffff`), once safely extracted, is normalized to
    `None` -- same "no fill" convention docx's `_normalize_hex_color`
    (`treat_white_as_no_fill=True`) and xlsx's `_resolve_fill_color` both
    already apply for background specifically (never for text color, which
    treats white as a genuine, meaningful author choice -- see
    `_cell_text_color` below).
    """
    fill = cell.fill
    if fill.type != MSO_FILL_TYPE.SOLID:
        return None
    fore_color = fill.fore_color
    if fore_color.type != MSO_COLOR_TYPE.RGB:
        return None
    hex_value = f"#{str(fore_color.rgb).lower()}"
    return None if hex_value == "#ffffff" else hex_value


def _cell_text_color(cell: PptxCell) -> str | None:
    """FIRST non-whitespace run's `run.font.color`, across every paragraph
    in the cell -- the same "first wins" simplification precedent
    docx_loader.py's `_cell_text_color` already established (documented
    there as a deliberate v1 simplification, not re-derived here).

    Same theme-color trap as `_cell_background_color`'s Trap 2:
    `color.type` can be `MSO_COLOR_TYPE.SCHEME` where `.rgb` raises
    `AttributeError` -- `.type` is checked first, and only
    `MSO_COLOR_TYPE.RGB` is read further. Unlike background, white text is
    NOT normalized away here -- a genuine white-text-on-dark-background
    choice is a legitimate explicit color (same reasoning docx's
    `treat_white_as_no_fill=False` call documents for text specifically),
    not a format-default artifact the way an unstyled cell's background
    would be.
    """
    for paragraph in cell.text_frame.paragraphs:
        for run in paragraph.runs:
            if not run.text.strip():
                continue
            color = run.font.color
            if color.type != MSO_COLOR_TYPE.RGB:
                return None
            return f"#{str(color.rgb).lower()}"
    return None


def _column_widths(pptx_table: PptxTable) -> list[float] | None:
    """`table.columns[i].width` (EMU `Length` values via
    `<a:gridCol>`'s `@w` attribute), converted to FRACTIONS of the table's
    total declared width -- same "never let a source unit reach the
    renderer" rule as docx's `_column_widths` (twips) and xlsx's
    `_resolve_column_widths` (character units). Only the RATIO between
    columns is used, so no explicit EMU conversion step is needed.

    Returns `None` (never a fabricated equal-width fallback) if any
    column's width is missing/non-positive -- defensive, mirroring docx's
    same guard, even though a real `add_table`-created deck always
    populates `@w` on every `<a:gridCol>`.
    """
    widths = [column.width for column in pptx_table.columns]
    if any(w is None or w <= 0 for w in widths):
        return None
    total = sum(widths)
    return [w / total for w in widths]


def _extract_pptx_table_cells(pptx_table: PptxTable) -> list[list[TableCell | None]]:
    """Builds the canonical `cells: list[list[TableCell | None]]` grid for
    one pptx table, gating merge-span reads exactly per python-pptx's own
    documented contract (confirmed live): `cell.span_height`/`.span_width`
    are ONLY valid on a cell that tests `.is_merge_origin` True first --
    reading them on a non-origin cell "may be misleading (often 1)" per
    python-pptx's own docstring, so this never reads them without that
    gate.

    Grid semantics, matching docx/xlsx's SPANNED-vs-real-cell convention:
      - `cell.is_spanned` True means this grid position is covered by a
        merge-origin cell elsewhere (top-left or otherwise) -- left `None`,
        never given its own `TableCell`. `is_spanned` is documented to be
        `False` for the merge-origin cell itself, so this check alone
        correctly separates "covered position" from "origin position"
        without needing a separate `is_merge_origin` check first.
      - `cell.is_merge_origin` True: `colspan=cell.span_width`,
        `rowspan=cell.span_height` (only read here, under this gate).
      - Neither spanned nor origin (the common case, an unmerged cell):
        `colspan=1`, `rowspan=1`.
      - Unlike a heuristically-detected PDF table (or even xlsx's sparse
        `iter_rows`), every pptx grid position -- spanned or not -- has a
        real, addressable `table.cell(r, c)` behind it; there is no notion
        of an omitted/absent position the way docx's `gridBefore`/
        `gridAfter` or PDF's geometry-only detection can produce. So a
        genuine `TableCell(text="")` GAP (as opposed to a `None` SPANNED
        position) is not something a pptx table can produce either --
        same conclusion docx_loader.py already reached for its own format.
      - `table.first_row` marks every cell in row index 0 `is_header=True`
        when set; every other row (and row 0 itself when `first_row` is
        False) is `is_header=False` -- see `load_pptx`'s own docstring/
        this module's top-level comment for why no separate helper exists
        for this one-line check.
      - `bold`/`align`/`background_color`/`text_color` are all per-cell
        (origin or unmerged), via `_cell_is_bold`/`_cell_alignment`/
        `_cell_background_color`/`_cell_text_color` above -- a spanned
        position never gets its own `TableCell` to hold them, same as
        spans themselves.

    `column_widths`/`border_style` are TABLE-level, not per-cell -- computed
    once by `_column_widths` (border_style has no pptx signal at all, see
    `load_pptx`'s own `Table(...)` construction for that decision) in the
    caller, not here.
    """
    is_header_row = pptx_table.first_row
    grid: list[list[TableCell | None]] = []
    for row_idx, _row in enumerate(pptx_table.rows):
        row_cells: list[TableCell | None] = []
        for col_idx, _column in enumerate(pptx_table.columns):
            cell = pptx_table.cell(row_idx, col_idx)
            if cell.is_spanned:
                row_cells.append(None)
                continue
            if cell.is_merge_origin:
                colspan, rowspan = cell.span_width, cell.span_height
            else:
                colspan, rowspan = 1, 1
            row_cells.append(
                TableCell(
                    text=cell.text_frame.text.strip(),
                    colspan=colspan,
                    rowspan=rowspan,
                    is_header=is_header_row and row_idx == 0,
                    bold=_cell_is_bold(cell),
                    align=_cell_alignment(cell),
                    background_color=_cell_background_color(cell),
                    text_color=_cell_text_color(cell),
                )
            )
        grid.append(row_cells)
    return grid


def _shape_box(shape) -> tuple[int, int, int, int] | None:
    """A shape's (left, top, width, height) in EMU, None when it has no position of its own (or inherits none)."""
    try:
        box = (shape.left, shape.top, shape.width, shape.height)
    except Exception:  # noqa: BLE001 -- a shape python-pptx cannot place is read after the placed ones
        return None
    return None if any(value is None for value in box) else box


def load_pptx(
    path: str,
    describe_figure: Callable[[bytes], str | None] | None = None,
    on_figure_bytes: Callable[[bytes], None] | None = None,
    for_kb: bool = False,
) -> CanonicalDoc:
    """`for_kb` (knowledge-base reading): SmartArt keeps its structure, and connectors joining two boxes are read
    (app.loaders.diagram_utils), and a slide whose diagram is only drawn is rendered and described (app.loaders.slide_render);
    shapes are read in reading order, right to left on a Hebrew slide (app.loaders.reading_order).

    One slide -> one HEADING block (its title placeholder, if present) +
    one PARAGRAPH block per other text-frame paragraph (bullets), in slide
    order, then one NOTE block for the slide's speaker notes (if any), one
    FIGURE block per embedded picture, and one `Table` per table shape --
    same describe_figure convention as load_docx (see its docstring): None
    (the default) leaves figures as a bare '[FIGURE: none]' placeholder; a
    captioning failure for one image never aborts the rest of the deck.

    Table extraction is new capability, not a pre-existing behavior: a
    table lives in a `GraphicFrame` shape (`shape.has_table` True), which
    has NEITHER `has_text_frame` True NOR a `MSO_SHAPE_TYPE.PICTURE`
    `shape_type` (confirmed live: a table shape's own `shape_type` is
    `MSO_SHAPE_TYPE.TABLE`) -- so it is a clean third branch alongside the
    two below, never previously reached by either."""
    file_path = Path(path)
    sha256 = hashlib.sha256(file_path.read_bytes()).hexdigest()
    document = Document(path=path, format=DocumentFormat.PPTX, sha256=sha256)

    presentation = Presentation(path)
    blocks: list[Block] = []
    tables: list[Table] = []
    figures: list[Figure] = []
    block_id = 0
    table_index = 0
    figure_index = 0
    offset = 0
    # Gap C (see pdf_loader.py's/docx_loader.py's own seen_figure_hashes
    # for the full rationale): the same image bytes reused across slides
    # (a recurring logo/watermark shape) is one figure, not one per slide.
    seen_figure_hashes: set[str] = set()

    # 1-based: slide numbers are conventionally 1-based (matches how a
    # human would refer to "slide 1"), and page_provenance's docstring in
    # model.py already treats a pptx slide index as a real, ground-truth
    # pagination source -- not an approximation needing a provenance tag.
    # For the KB, a slide whose diagram is only drawn is rendered (one conversion for the whole deck) and described below.
    drawn_slides: dict[int, bytes] = {}
    if for_kb and describe_figure is not None:
        slides = list(presentation.slides)
        drawn = {
            index
            for index, slide in enumerate(slides, start=1)
            if (_INCLUDE_HIDDEN_SLIDES or slide._element.get("show") != "0") and needs_render(slide.shapes._spTree)
        }
        drawn_slides = slide_render.render_slides(path, drawn, len(slides))

    for slide_index, slide in enumerate(presentation.slides, start=1):
        if not _INCLUDE_HIDDEN_SLIDES and slide._element.get("show") == "0":
            continue
        title_shape = slide.shapes.title

        def _append_text_block(content: str, *, is_title: bool) -> None:
            nonlocal block_id, offset
            if not content:
                return
            start = offset
            end = start + len(content)
            offset = end + 1
            blocks.append(
                Block(
                    id=f"b{block_id}",
                    kind=BlockKind.HEADING if is_title else BlockKind.PARAGRAPH,
                    text=content,
                    heading_level=1 if is_title else None,
                    source_ref=SourceRef(
                        document_path=path, start_offset=start, end_offset=end, page=slide_index
                    ),
                )
            )
            block_id += 1

        def _process_shape(shape) -> None:
            nonlocal block_id, offset, figure_index, table_index
            # A picture dropped into a picture placeholder reports shape_type PLACEHOLDER, not
            # PICTURE, so it needs its own check or it vanishes with no trace.
            if shape.shape_type == MSO_SHAPE_TYPE.PICTURE or isinstance(shape, PlaceholderPicture):
                if _is_degenerate_pptx_image(shape):
                    # Not a real figure -- see _is_degenerate_pptx_image's
                    # own docstring. Skipped before touching `offset`/
                    # `block_id`/`figure_index` (as if this shape was never
                    # a picture at all), so no vision call, no Figure, no
                    # [FIGURE: ...] placeholder block, and no gap in the
                    # remaining figure ids.
                    return
                image_bytes = shape.image.blob
                image_hash = hashlib.sha256(image_bytes).hexdigest()
                if image_hash in seen_figure_hashes:
                    # Gap C -- see seen_figure_hashes' own comment above.
                    return
                caption = None
                if on_figure_bytes is not None:
                    try:
                        on_figure_bytes(image_bytes)
                    except Exception:  # noqa: BLE001 -- byte capture must not abort the whole deck
                        logger.warning("on_figure_bytes failed", exc_info=True)
                if describe_figure is not None:
                    try:
                        caption = describe_figure(image_bytes)
                    except Exception:  # noqa: BLE001 -- a vision failure must not abort the whole deck
                        # The call failed, so there is no verdict to respect: the author's own
                        # alt text is the only description there is.
                        caption = _usable_alt_text(shape)
                else:
                    # No vision configured: same, the alt text is all there is.
                    caption = _usable_alt_text(shape)
                # A None RETURNED by describe_figure is a verdict (the model judged the picture
                # insignificant), or a failure the callback absorbed itself: alt text does not
                # override it.
                # A figure gets a real slot in the same running offset
                # counter used for text blocks below (like docx_loader's
                # table handling), instead of a hardcoded (0, 0), so it
                # orders correctly WITHIN its slide relative to surrounding
                # text -- not just at the right slide via `page`.
                start = offset
                end = start + 1
                offset = end
                append_figure(
                    figures,
                    blocks,
                    figure_id=f"f{figure_index}",
                    block_id=f"b{block_id}",
                    caption=caption,
                    document_path=path,
                    start_offset=start,
                    end_offset=end,
                    page=slide_index,
                )
                block_id += 1
                figure_index += 1
                seen_figure_hashes.add(image_hash)
                return

            if shape.has_table:
                pptx_table = shape.table
                cells = _extract_pptx_table_cells(pptx_table)
                # Same running offset counter as figures/text blocks above
                # (and docx_loader's table handling) -- gives the table a
                # real slot ordering it correctly WITHIN its slide relative
                # to surrounding text, not a hardcoded (0, 0).
                start = offset
                end = start + 1
                offset = end
                tables.append(
                    Table(
                        id=f"t{table_index}",
                        cells=cells,
                        column_widths=_column_widths(pptx_table),
                        # pptx tables usually get their gridlines from an
                        # APPLIED TABLE STYLE reference (the table's
                        # `w:tblId`-equivalent style GUID), not explicit
                        # per-cell border XML the way docx exposes
                        # `w:tcBorders` -- there is no reliable per-cell
                        # border signal to read here at all, so asserting
                        # "grid" (or any other value) would claim
                        # confidence that doesn't exist. Left `None`
                        # (unknown) deliberately -- a documented honest
                        # gap, not an oversight (mirrors the design spec's
                        # own stated caveat almost verbatim, see
                        # docs/superpowers/specs/2026-08-12-table-fidelity-design.md's
                        # pptx section).
                        border_style=None,
                        # Always explicit-markup-derived (or a documented
                        # absence, like border above) -- never heuristic/
                        # geometric guessing, so None (matching docx/xlsx's
                        # convention) is correct; "heuristic" is reserved
                        # for PDF.
                        style_provenance=None,
                        source_ref=SourceRef(
                            document_path=path, start_offset=start, end_offset=end, page=slide_index
                        ),
                    )
                )
                table_index += 1
                return

            if shape.has_chart:
                try:
                    chart_title, chart_cells = _chart_table_cells(shape.chart)
                except Exception:  # noqa: BLE001 -- one unreadable chart must not abort the deck
                    logger.warning("could not read chart data", exc_info=True)
                    return
                start = offset
                end = start + 1
                offset = end
                tables.append(
                    Table(
                        id=f"t{table_index}",
                        cells=chart_cells,
                        caption=chart_title or "Chart",
                        source_ref=SourceRef(
                            document_path=path, start_offset=start, end_offset=end, page=slide_index
                        ),
                    )
                )
                table_index += 1
                return

            smartart_texts = _smartart_node_texts(shape, slide.part, structured=for_kb)
            if smartart_texts:
                for text in smartart_texts:
                    _append_text_block(text, is_title=False)
                return

            if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                # A group shape's own .shapes exposes the identical
                # collection interface as a slide's top-level shapes --
                # recursing here means a picture/table/text box nested
                # inside a group (or a group nested inside a group) is
                # reached the same way a top-level one is, instead of
                # vanishing with zero trace.
                for child_shape in _in_order(shape.shapes):
                    _process_shape(child_shape)
                return

            if not shape.has_text_frame:
                return
            is_title = title_shape is not None and shape.shape_id == title_shape.shape_id
            for paragraph in shape.text_frame.paragraphs:
                if "\v" in paragraph.text:
                    # An `a:br` soft line break: joining runs alone would glue the words on
                    # either side together. Built from the runs and breaks only, so a field
                    # (slide number, date) is left out exactly as in a paragraph with no break.
                    content = _text_with_breaks(paragraph, " " if is_title else "\n")
                else:
                    content = (
                        "".join(run.text for run in paragraph.runs).strip()
                        or paragraph.text.strip()
                    )
                _append_text_block(content, is_title=is_title)

        # For the KB, shapes are read as a person reads the slide (app.loaders.reading_order), title first; requirement-file parsing
        # keeps the drawing order.
        rtl = for_kb and is_rtl(slide.shapes._spTree)

        def _in_order(shapes) -> list:
            if not for_kb:
                return list(shapes)
            ordered = in_reading_order(list(shapes), _shape_box, rtl)
            titles = [s for s in ordered if title_shape is not None and s.shape_id == title_shape.shape_id]
            return titles + [s for s in ordered if s not in titles]

        for shape in _in_order(slide.shapes):
            _process_shape(shape)
        if for_kb:
            # Arrows and lines that join two boxes say how the boxes relate (a flow, an approval path): read for the KB.
            for line in connector_lines(slide.shapes._spTree):
                _append_text_block(line, is_title=False)
        if slide_index in drawn_slides and describe_figure is not None:
            try:
                slide_caption = describe_figure(drawn_slides[slide_index])
            except Exception:  # noqa: BLE001 -- a vision failure must not abort the whole deck
                slide_caption = None
            # None: judged insignificant, or not described; the slide's text is already read.
            if slide_caption is not None:
                append_figure(
                    figures,
                    blocks,
                    figure_id=f"f{figure_index}",
                    block_id=f"b{block_id}",
                    caption=slide_caption,
                    document_path=path,
                    start_offset=offset,
                    end_offset=offset + 1,
                    page=slide_index,
                )
                offset += 1
                block_id += 1
                figure_index += 1

        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame.text.strip()
            if notes:
                start = offset
                end = start + len(notes)
                offset = end + 1
                # Every block/figure on this slide -- title, bullets, notes,
                # figures -- must set the SAME slide_index as `page`. Mixing
                # a real page on some elements with None (-> 0 via `ref.page
                # or 0`, see tree_builder._order_key) on others would sort
                # this slide's own content inconsistently against itself and
                # against other slides', not just leave it unranked.
                blocks.append(
                    Block(
                        id=f"b{block_id}",
                        kind=BlockKind.NOTE,
                        text=notes,
                        source_ref=SourceRef(
                            document_path=path, start_offset=start, end_offset=end, page=slide_index
                        ),
                    )
                )
                block_id += 1

    _level_numbered_titles(blocks)
    return CanonicalDoc(document=document, blocks=blocks, tables=tables, figures=figures)


def _level_numbered_titles(blocks: list[Block]) -> None:
    """A slide title has no level of its own, so a deck whose titles carry an outline's numbers ("2", "2.3", "2.3.1") states its tree only
    through them: each numbered title takes its number's depth, an unnumbered one stays at the top (the file's own tree is the output
    hierarchy, exactly). A deck with no nested number keeps every title at the top."""
    titles = [b for b in blocks if b.kind == BlockKind.HEADING]
    labels = [parse_numbering(b.text)[0] for b in titles]
    if not any(label and numbering_depth(label) > 1 for label in labels):
        return
    for block, label in zip(titles, labels):
        if label:
            block.heading_level = numbering_depth(label)
