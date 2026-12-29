from __future__ import annotations

import hashlib
import html
import re
from pathlib import Path
from typing import TYPE_CHECKING

from app.canonical.markup import html_to_cell_text, looks_like_html
from app.canonical.model import (
    Block,
    BlockKind,
    CanonicalDoc,
    DocumentFormat,
    Figure,
    SourceRef,
    Table,
    TableCell,
)
from app.distillation.description import assemble_description, strip_leading_title
from app.distillation.title import extract_baseline_title
from app.leveling.autodetect import classify_numbering_branch, is_heading_style_branch
from app.leveling.customer_id import extract_customer_requirement_code, leading_requirement_code
from app.leveling.depth import authored_numbering_label, resolve_block_depth
from app.leveling.document_grammar import build_grammar_tree, learn_grammar
from app.leveling.document_layout import (
    find_front_matter,
    learned_front_matter,
    left_out_warning,
    with_left_out_sections,
    without_front_matter,
)
from app.leveling.hierarchy_rules import (
    ensure_ladder,
    learn_leaf_floor,
    requirement_heading_warning,
    type_headings_by_shape,
)
from app.leveling.id_hierarchy import is_standalone_statement, standalone_statement_flags
from app.leveling.identity_v2 import assign_identity_v2
from app.leveling.informational import fold_informational_sections
from app.leveling.profiles import heading_style_type_for_depth
from app.leveling.requirement_rows import atomizable_requirement_rows, row_title_and_description
from app.leveling.table_color import colgroup_html, resolve_cell_style_colors, table_style_attr
from app.leveling.tree_rules import apply_tree_rules
from app.leveling.warnings_finalize import finalize_warnings
from app.study.heading_rules import apply_stated_type_labels, lock_types_by_depth
from app.study.rulebook import FileRulebook
from app.workitem.model import (
    IntegrityWarning,
    WarningKind,
    WorkItemMode,
    WorkItemNode,
    WorkItemTree,
    WorkItemType,
)

if TYPE_CHECKING:
    from app.leveling.sheet_study import SheetStudyClient


def _split_into_branches(doc: CanonicalDoc) -> list[list[Block]]:
    resolved = [(block, resolve_block_depth(block)[0]) for block in doc.blocks]
    known_depths = [depth for _, depth in resolved if depth is not None]
    # The document's own shallowest heading/numbering level is the real
    # top-level boundary -- previously hardcoded to depth==1, which silently
    # produced ONE giant unsplit branch for any document whose shallowest
    # heading isn't Heading 1 (common when a template's Heading 1 is
    # reserved for the document title only, and body sections start at
    # Heading 2). Observed live: an 800-paragraph ICD with headings starting
    # at Heading 2 collapsed into a single 500+-node branch in SURVEY mode,
    # blowing every per-branch LLM-call timeout. Falls back to 1 for a
    # headingless document (build_baseline_tree's caller already
    # short-circuits to _build_headingless_tree before this function is
    # ever reached in that case, so this fallback is defensive, not load-bearing).
    top_level_depth = min(known_depths) if known_depths else 1
    branches: list[list[Block]] = []
    current: list[Block] = []
    for block, depth in resolved:
        if depth == top_level_depth and current:
            branches.append(current)
            current = []
        current.append(block)
    if current:
        branches.append(current)
    return branches


def _hash_description(description: str) -> str:
    return hashlib.sha256(description.encode()).hexdigest()


def strip_repeated_titles(nodes: list[WorkItemNode]) -> None:
    """R5: a heading is the title, so it is not repeated at the top of the
    description. Only fidelity_hash follows the shown description; identity_hash
    keeps hashing the full source text (a re-run still matches existing items).
    Call once per node, after every fold into its description has finished."""
    for node in nodes:
        if node.verbatim:
            continue  # the file's own text, word for word: its title is drawn from it, so nothing is repeated to strip
        shown = strip_leading_title(node.description, node.title)
        if shown != node.description:
            node.description = shown
            node.fidelity_hash = _hash_description(shown)


def _hash_identity(description: str, source_ref: SourceRef) -> str:
    """See WorkItemNode.identity_hash's own docstring for why this is a
    SEPARATE hash from fidelity_hash. `source_ref` here is always the node's
    OWN, never-changing source position (the block/table that originally
    created it) -- not the position of whatever most recently folded into
    it -- distinguishing two nodes whose description happens to become
    byte-identical (see test_two_byte_identical_requirement_lines_get_distinct_identity_hashes).

    `description` is deliberately NOT hashed (confirmed real bug, live: two
    uploads of the byte-identical BASELINE document never matched via this
    hash, even though document_path/start_offset/end_offset are already
    fully determined by the point this function is called and description
    itself is verbatim/deterministic in every one of this file's call
    sites -- the extra input bought nothing and, in the one genuinely
    LLM-generated call site elsewhere (llm_leveling.py's branch-analysis
    node creation), made the hash actively unstable run-to-run). Position
    alone is both necessary and sufficient here: every call site in this
    module gives each node its own distinct source_ref already."""
    return hashlib.sha256(
        f"{source_ref.document_path}\x00{source_ref.start_offset}\x00{source_ref.end_offset}".encode()
    ).hexdigest()


def _hash_identity_for_synthesized_node(discriminator: str, source_ref: SourceRef) -> str:
    """Variant for auto-inserted structural nodes (root_regrouping.py's
    synthesized group/root-epic/feature nodes) that deliberately REUSE one
    of their own member's source_ref rather than owning a distinct source
    span of their own -- e.g. a synthesized group node and its own first
    child currently share source_ref. Without a discriminator, plain
    _hash_identity (position-only) would collide the two. `discriminator`
    must be a stable, deterministic string (root_regrouping.py's synth_id,
    e.g. "synth_group_3" -- never LLM-generated free text, which would
    reintroduce the exact instability _hash_identity's own docstring
    explains dropping)."""
    return hashlib.sha256(
        f"{discriminator}\x00{source_ref.document_path}\x00{source_ref.start_offset}\x00{source_ref.end_offset}".encode()
    ).hexdigest()


def _widen_page_end(open_ref: SourceRef, folded_ref: SourceRef, block_id: str | None = None) -> SourceRef:
    """Widens an already-open node's own page_end to also cover a block/
    table that just folded into its Description -- so a node's page range
    reflects the FULL span of everything folded into it (see
    docx_pagination.py, which is what actually populates real page/page_end
    on a docx's blocks/tables/figures; pdf/pptx loaders already set `page`
    directly). A no-op when the open node itself has no page at all (True
    for every docx document before alignment ever runs, or when it failed)
    -- SourceRef's own docstring insists page_end is never set without page
    also being set, so this must never widen page_end on a page-less ref.

    Folds always proceed in document order, so the folded content's own
    page is never EARLIER than the open node's own -- max() here can only
    ever hold or grow page_end, never lower it (asserted directly in this
    module's and llm_leveling.py's own fold tests).

    `block_id`, the folded block's own id (None for a table), becomes the node's last_block_id: where its text ends in the document,
    whether or not the document has pages."""
    update: dict = {"last_block_id": block_id} if block_id is not None and block_id != open_ref.last_block_id else {}
    if open_ref.page is not None:
        existing_end = open_ref.page_end if open_ref.page_end is not None else open_ref.page
        incoming_end = folded_ref.page_end if folded_ref.page_end is not None else folded_ref.page
        if incoming_end is not None and max(existing_end, incoming_end) != open_ref.page_end:
            update["page_end"] = max(existing_end, incoming_end)
    return open_ref.model_copy(update=update) if update else open_ref


def _derive_doc_title(doc: CanonicalDoc) -> str:
    """The document's name, for the document Epic and other synthesized parents: its own Title block (verbatim) when it
    has one, otherwise derived from the filename -- the one BASELINE code path where a title is not a verbatim
    source-span extraction. See _build_headingless_tree."""
    title_block = next((b for b in doc.blocks if b.kind == BlockKind.TITLE and b.text.strip()), None)
    if title_block is not None:
        return extract_baseline_title(title_block.text.strip())
    stem = Path(doc.document.path).stem.replace("_", " ").replace("-", " ").strip()
    return extract_baseline_title(stem or "Untitled Document")


def _without_title_blocks(doc: CanonicalDoc) -> CanonicalDoc:
    """`doc` without its TITLE blocks: the title names the document (_derive_doc_title) and is never an item, so no
    builder walk sees it (it would otherwise be folded as body text, or lead a branch and hide its heading style)."""
    if not any(b.kind == BlockKind.TITLE for b in doc.blocks):
        return doc
    return doc.model_copy(update={"blocks": [b for b in doc.blocks if b.kind != BlockKind.TITLE]})


_FIGURE_TEXT_PATTERN = re.compile(r"^\[FIGURE:\s*(.*?)\s*\]$")


def _figure_line(block: Block) -> str | None:
    """FIGURE-kind blocks carry their caption embedded in block.text as
    "[FIGURE: {caption or 'none'}]" (see docx_loader.py/pdf_loader.py) --
    parse it back out. A 'none' placeholder (no real caption -- vision
    disabled, or the vision call failed for this image) is omitted from the
    rendered section entirely: the literal placeholder string must never
    reach the model and be mistaken for real content (the root cause of the
    "[FIGURE: none]" fake-requirement bug this redesign fixes). A real
    caption is rendered as a clearly-labeled blockquote line. Shared by both
    BASELINE (this module) and SURVEY (llm_leveling.py, imported from here)
    folding paths so a placeholder-only figure never leaks into a work item
    description in either mode."""
    match = _FIGURE_TEXT_PATTERN.match(block.text)
    caption = match.group(1) if match else block.text
    if not caption or caption.lower() == "none":
        return None
    return f"> Figure: {caption}"


_UNSUPPORTED_NOTE_PREFIX = "[UNSUPPORTED:"


def _is_unsupported_content_note(block: Block) -> bool:
    """True for a NOTE-kind block whose text is a loader-emitted diagnostic
    placeholder (e.g. pdf_loader.py's multi-column-layout heuristic firing on
    a cover page) -- never real document content, and must never reach the
    model/output and be mistaken for a genuine note, the same class of bug
    _figure_line's "[FIGURE: none]" handling above fixes for figures. Filters
    by TEXT PREFIX, not `BlockKind.NOTE` alone: pptx_loader.py legitimately
    uses NOTE for real speaker-notes content -- a kind-only filter would
    delete real reviewer content. Shared by both BASELINE (this module) and
    SURVEY (llm_leveling.py, imported from here) so the diagnostic never
    leaks into a work item's section label, description, or rendered section
    text in either mode."""
    return block.kind == BlockKind.NOTE and block.text.startswith(_UNSUPPORTED_NOTE_PREFIX)


def figure_id_by_block_id(doc: CanonicalDoc) -> dict[str, str]:
    """block.id -> Figure.id map, built once over a document (or residual
    document) by pairing every FIGURE-kind Block in `doc.blocks` with
    `doc.figures` in loader-append order -- every loader (docx/pptx/pdf)
    appends a Figure and its paired inline FIGURE-kind Block in lockstep
    (confirmed via each loader's own source), so the i-th FIGURE-kind block
    really is doc.figures[i] for the SAME i, without needing a
    source_ref-based lookup (source_ref alone is ambiguous for docx's own
    floating-image fallback path, which can give several figures the
    identical (0, 0) placeholder ref).

    Shared here so every node-building path that needs to attribute a
    figure's real id to a work item (see WorkItemNode.figure_ids/
    uncaptioned_figure_ids' own docstrings) reuses the identical pairing
    logic instead of duplicating it -- originally inlined once in
    llm_leveling.py's SURVEY path alone (known-issues item 20); hoisted
    here so BASELINE (this module) and the deterministic heading/table-row
    path can build the same map over their own `doc`/`llm_doc` without a
    copy of this zip."""
    return dict(
        zip(
            (b.id for b in doc.blocks if b.kind == BlockKind.FIGURE),
            (f.id for f in doc.figures),
        )
    )


def figures_by_id(figures: list[Figure]) -> dict[str, Figure]:
    """Figure.id -> Figure map -- built once per call site (mirrors
    figure_id_by_block_id's own "build once, reuse" convention) wherever a
    caller already has a figure_id (via figure_id_by_block_id above, or a
    branch's own `figures` list) and needs to look up that Figure's
    caption_status to decide whether an uncaptioned figure is also
    insignificant (see WorkItemNode.insignificant_figure_ids)."""
    return {f.id: f for f in figures}


def _row_is_header(row: list[TableCell | None]) -> bool:
    """A row counts as a header row only if it has at least one real
    (non-None) cell AND every real cell in it is is_header=True. The signal
    is inherently row-level on every format that sets it today (docx's
    w:trPr/w:tblHeader, xlsx's freeze_panes heuristic) -- there is no
    "partially header" row in v1, so a row with a mix of header/non-header
    real cells renders entirely as <td> (see _table_to_html's per-row
    dispatch below), not a per-cell split."""
    real_cells = [cell for cell in row if cell is not None]
    return bool(real_cells) and all(cell.is_header for cell in real_cells)


def _render_table_row(row: list[TableCell | None], cell_tag: str, border_style: str | None) -> str:
    """Renders one grid row as a single-line <tr>...</tr>. A None position
    is a SPANNED cell (absorbed by a preceding cell's colspan/rowspan) and
    contributes NO output at all -- emitting an empty <td> there would add
    an extra cell beyond the row's real column count and corrupt the whole
    table's alignment (confirmed live against pdfplumber's own span/gap
    output, see docs/superpowers/specs/2026-08-12-table-fidelity-design.md's
    Phase 0 findings). A real TableCell with text="" (a genuine gap) DOES
    get its own empty <td></td> -- that distinction is the entire point of
    the None-vs-TableCell(text="") grid encoding.

    border_style is the table-level `Table.border_style` value, threaded
    down here (rather than resolved once by the caller into a style
    fragment) because "grid" borders apply per-cell -- see table_color.py's
    table_style_attr docstring for why "outer" is instead applied once, on
    the <table> tag itself, by the caller."""
    cells_html: list[str] = []
    for cell in row:
        if cell is None:
            continue
        attrs = ""
        if cell.colspan > 1:
            attrs += f' colspan="{cell.colspan}"'
        if cell.rowspan > 1:
            attrs += f' rowspan="{cell.rowspan}"'
        style_parts: list[str] = []
        if cell.align is not None:
            # SAFE BY CONSTRUCTION, not defensively re-validated here:
            # `align` is a Literal["left","center","right","justify"] | None
            # field on the TableCell pydantic model, so any value that
            # reaches this line has already been validated to one of
            # exactly those 4 literals -- pydantic itself is the guard.
            # This IS NOT a precedent for the background/text colors right
            # below: those are plain `str | None` (not a closed Literal),
            # so resolve_cell_style_colors runs them through real runtime
            # hex validation (table_color.py's validate_hex_color) before
            # they can ever reach this style attribute -- never copy this
            # align shortcut for a color value.
            style_parts.append(f"text-align:{cell.align}")
        background_css, text_css = resolve_cell_style_colors(cell.background_color, cell.text_color)
        if background_css is not None:
            style_parts.append(f"background-color:{background_css}")
        if text_css is not None:
            style_parts.append(f"color:{text_css}")
        if border_style == "grid":
            # Per-cell border, deliberately with NO color component -- see
            # table_color.border_css's docstring for why (currentColor
            # theme adaptation). "outer" is handled once on <table> itself
            # by the caller, not per-cell.
            style_parts.append("border:1px solid")
        if style_parts:
            attrs += f' style="{";".join(style_parts)}"'
        if looks_like_html(cell.text):
            # A cell that holds HTML (a tracker export, a pasted rich text) shows its text and line breaks, not its tags.
            cell_text = html.escape(html_to_cell_text(cell.text)).replace("\n", "<br>")
        else:
            cell_text = html.escape(cell.text)
        if cell.bold:
            # Semantic <b>, not a font-weight style declaration -- consistent
            # with border_css's currentColor approach elsewhere in this file:
            # theme-independent by construction, nothing to contrast-adapt.
            cell_text = f"<b>{cell_text}</b>"
        cells_html.append(f"<{cell_tag}{attrs}>{cell_text}</{cell_tag}>")
    return "<tr>" + "".join(cells_html) + "</tr>"


def _table_to_html(table: Table) -> str:
    """Renders a Table's TableCell grid as a real semantic HTML <table>,
    preserving row/column structure AND colspan/rowspan/is_header/caption
    for ADO's System.Description field (a rich-HTML field, not plain text)
    -- full rewrite of the schema-migration compat shim that used to flatten
    everything back to bare <tr><td> with no styling (Phase 1 of
    docs/superpowers/specs/2026-08-12-table-fidelity-design.md). Output is
    kept on a SINGLE line with no embedded newlines -- the orchestrator's
    description-html.ts TABLE_BLOCK_PATTERN and the frontend's TrustedTable
    matcher both assume/require a single-line block.

    thead/tbody grouping rule: only a LEADING run of header rows (every
    real cell in the row is_header=True, checked from row index 0) is
    wrapped in one <thead>; every row after the first non-header row --
    including any later row that individually still qualifies as a header
    row -- goes into one <tbody> (still rendered with <th> cells, just not
    inside a second <thead>). This is a deliberate simplification: standard
    HTML only supports a single <thead>/<tbody> pair per table, so a
    document with header rows in a structurally odd position (e.g. a
    repeated header mid-table) cannot be represented with more than one
    <thead> without inventing non-standard structure -- not done here.

    Fully-blank rows (every real cell's text is empty after stripping) are
    RENDERED, not skipped -- confirmed real gap (reported live): a source
    table can use a genuinely empty row as a deliberate visual spacer
    between two labeled sub-sections stacked inside one physical table
    (e.g. two sequential "SRU module / QTY / ..." blocks separated by one
    blank row), and dropping that row silently collapsed the visual
    separation the document's own author put there, even though the row
    itself carries no text or styling to preserve. Rendered through the
    SAME `_render_table_row` path as any other row -- each of its real
    cells (which all have `text=""`) becomes its own empty `<td></td>`,
    exactly the existing "a real TableCell with empty text is a genuine
    gap, not a spanned position" convention already used everywhere else
    in this model (see the None-vs-TableCell(text="") distinction
    documented on `Table.cells` itself) -- not a special-cased bare
    `<tr></tr>`, which is reserved for the structurally different
    fully-absorbed case directly below.

    A row made ENTIRELY of None positions (fully absorbed by rowspans from
    earlier rows -- e.g. every column in that source row is covered by a
    taller cell above it) IS still special-cased to a bare `<tr></tr>`, for
    a different reason than a blank row: there are no real TableCell
    objects here to hand to `_render_table_row` at all -- every position is
    a span continuation. Rationale for keeping the row itself (not
    skipping it either): skipping it would shrink the rendered <tr> count
    below the table's real row count, and HTML's rowspan is resolved
    purely by physical <tr> position in the rendered output -- a rowspan
    covering 3+ physical rows with a fully-absorbed row omitted from the
    middle would then overflow into a LATER row's cells that were never
    meant to be covered, corrupting that row's alignment too.

    Cell text (and caption) is HTML-escaped (html.escape) since it is
    untrusted source-document content about to be embedded in an HTML
    field."""
    # Bail out entirely (matches the pre-rewrite contract: a wholly blank
    # table produces no HTML at all, so its caller skips creating a node
    # for it) if there is genuinely no content anywhere in the grid --
    # checked directly over every cell, independent of the per-row
    # blank/header/fully-absorbed classification below.
    if not any(cell is not None and cell.text.strip() for row in table.cells for cell in row):
        return ""

    thead_rows: list[str] = []
    tbody_rows: list[str] = []
    still_leading = True  # False once the first non-header kept row is seen
    for row in table.cells:
        if all(cell is None for cell in row):
            # Fully-absorbed structural row -- see docstring above.
            still_leading = False
            tbody_rows.append("<tr></tr>")
            continue
        if still_leading and _row_is_header(row):
            thead_rows.append(_render_table_row(row, "th", table.border_style))
            continue
        still_leading = False
        tbody_rows.append(
            _render_table_row(row, "th" if _row_is_header(row) else "td", table.border_style)
        )

    caption_html = (
        f"<caption>{html.escape(table.caption)}</caption>"
        if table.caption and table.caption.strip()
        else ""
    )
    thead_html = f"<thead>{''.join(thead_rows)}</thead>" if thead_rows else ""
    tbody_html = f"<tbody>{''.join(tbody_rows)}</tbody>" if tbody_rows else ""
    # colgroup MUST be the first child of <table> per the HTML spec's
    # required child order (see colgroup_html's own docstring) -- placed
    # before caption_html/thead_html/tbody_html accordingly. table_style_attr
    # carries width:100% (only meaningful alongside colgroup's percentages)
    # and, for an "outer" border, the border itself -- "grid" borders are
    # instead applied per-cell above, see table_style_attr's own docstring
    # for why the two variants attach at different levels.
    table_attrs = table_style_attr(table.border_style, table.column_widths is not None)
    colgroup = colgroup_html(table.column_widths)
    return f"<table{table_attrs}>{colgroup}{caption_html}{thead_html}{tbody_html}</table>"


def _ocr_recovered_table_warning(table: Table, node_ids: list[str]) -> IntegrityWarning | None:
    """One warning for this table if it has any OCR-recovered cell
    (TableCell.ocr_recovered, set by pdf_loader.py's _cell_ocr_recovery),
    None otherwise -- called once per table at its single BASELINE fold
    site below (each table is only ever folded once, unlike SURVEY's
    _ocr_recovered_table_warnings, which scans a whole branch's table list
    at once; see that function's own docstring for why the shapes differ)."""
    recovered_count = sum(
        1 for row in table.cells for cell in row if cell is not None and cell.ocr_recovered
    )
    if recovered_count == 0:
        return None
    return IntegrityWarning.make(
        WarningKind.OCR_RECOVERED_TABLE_TEXT,
        f"Table {table.id} had {recovered_count} cell(s) whose text could not be extracted directly "
        "and was recovered via OCR -- please spot-check against the source document.",
        node_ids=node_ids,
        detail={"tableId": table.id, "recoveredCellCount": recovered_count},
    )


def _unsupported_content_note_warning(block: Block) -> IntegrityWarning:
    """Builds the UNSUPPORTED_CONTENT_NOTE warning for one loader diagnostic
    NOTE block (see _is_unsupported_content_note) -- shared by both of
    _build_headingless_tree's branches (the block-handling loop and the
    table-only path) so a diagnostic NOTE block still becomes a warning no
    matter which branch handles the rest of the document (see
    _build_headingless_tree's real_blocks split)."""
    return IntegrityWarning.make(
        WarningKind.UNSUPPORTED_CONTENT_NOTE,
        f'A loader diagnostic note ("{block.text}") was stripped instead of '
        "leaking into the proposed tree as if it were real content.",
        detail={"kind": "block", "sourceId": block.id, "text": block.text},
    )


def _nested_table_dropped_warning(table: Table, node_ids: list[str]) -> IntegrityWarning | None:
    """One warning for this table if it has any cell whose nested table was
    dropped (TableCell.nested_table_dropped, set by docx_loader.py's
    _extract_table_cells), None otherwise -- same one-warning-per-table,
    called-at-the-single-BASELINE-fold-site shape as
    _ocr_recovered_table_warning just above."""
    dropped_count = sum(
        1 for row in table.cells for cell in row if cell is not None and cell.nested_table_dropped
    )
    if dropped_count == 0:
        return None
    return IntegrityWarning.make(
        WarningKind.NESTED_TABLE_DROPPED,
        f"Table {table.id} had {dropped_count} cell(s) containing a nested table whose content "
        "was not extracted -- please check the source document manually.",
        node_ids=node_ids,
        detail={"tableId": table.id, "droppedCellCount": dropped_count},
    )


def _order_key(ref: SourceRef) -> tuple[int, int]:
    """Document-order sort key comparable across a Block and a Table within
    the SAME loader run. Offsets are NOT globally comparable on their own --
    pdf_loader.py resets its running offset counter to 0 at the start of
    EVERY page, so two different pages' start_offsets are meaningless
    relative to each other without the page number. docx/txt/md loaders
    never set `page` (None), where offset alone is already a real
    document-global position -- `ref.page or 0` collapses that case to a
    single implicit page 0, so the (page, offset) pair degrades correctly
    to offset-only ordering for those loaders."""
    return (ref.page or 0, ref.start_offset)


def _partition_tables_by_branch(
    branches: list[list[Block]], tables: list[Table]
) -> list[list[Table]]:
    """Buckets each table into the top-level branch it falls within, by
    document order (_order_key) -- used so a table folds into the parent
    node ITS branch produced (§F/ADO 294208 etc's ECS/FAN/GPU/routing
    tables all live inside their real parent's Description), not always
    the last node of the last branch regardless of the table's actual
    position (the previous, now-removed behavior).

    A table falls into the LAST branch whose first block's order-key is
    <= the table's own order-key; branches are already in document order
    (see _split_into_branches), so this is a simple forward scan. A table
    positioned before every branch's first block (order-key (0, 0) --
    e.g. a loader that never got the real-offset fix for tables) falls
    back to the first branch, same documented approximation SourceRef's
    own docstring already describes for a table's offset."""
    branch_starts = [_order_key(branch[0].source_ref) for branch in branches]
    buckets: list[list[Table]] = [[] for _ in branches]
    for table in tables:
        key = _order_key(table.source_ref)
        idx = 0
        for i, start in enumerate(branch_starts):
            if start <= key:
                idx = i
            else:
                break
        buckets[idx].append(table)
    return buckets


def _build_headingless_tree(doc: CanonicalDoc, doc_title: str | None = None) -> WorkItemTree:
    """Grouping-without-headings rule (original request, BASELINE mode):
    when a document has NO internal heading structure at all — every block
    resolves to depth=None via resolve_block_depth (no headings, no
    numbering labels) — it must still be organized into an Epic/Feature
    grouping rather than producing zero nodes (the prior behavior: with no
    depth==1 block ever appearing, the stack in build_baseline_tree's main
    loop never opens, so every unleveled block had nothing to fold into and
    was silently dropped).

    Also handles the table-only case (e.g. the xlsx loader, which never
    produces `doc.blocks` at all — only `doc.tables`): previously this
    function was only reached when `doc.blocks` was non-empty, so a
    table-only document fell through to the structured path in
    build_baseline_tree and produced an empty tree instead. Each table
    (xlsx: one per sheet) becomes its own Requirement child instead, its
    rows folded into an HTML <table> description via _table_to_html — a
    blank table (no non-empty rows) is skipped, not turned into an empty
    node.

    Synthesizes exactly one Epic and one child Feature — title/description
    derived from the document's filename (see _derive_doc_title), since
    there is no heading text to extract a title from — then folds every
    block (or, for a table-only document, every table) into its own
    Requirement child of that Feature, each verbatim (title/description
    extracted from the block/table exactly as in the structured path; only
    the two synthetic parent nodes are non-verbatim).

    Every node's customer_id is always None here: by definition this
    function only runs when the document has no heading/numbering
    structure at all, so there is no real document-authored identifier to
    extract for any node -- never fabricated (see main.py's /level exit
    enforcement pass, which flags a Requirement node's missing customer_id
    for human review rather than inventing one).
    """
    doc_title = doc_title or _derive_doc_title(doc)
    # Prefer the first REAL (non-diagnostic-NOTE) block: on the table-only-
    # plus-NOTE path (docx footnote/endnote/comment detection, see
    # _is_unsupported_content_note), doc.blocks[0] IS the [UNSUPPORTED: ...]
    # diagnostic, so both synthesized parents were anchoring their span --
    # and therefore their identity_hash -- to a loader diagnostic rather than
    # to real content (SWEEP.md section 3). Byte-identical to the old
    # expression for every document whose first block is real, which is every
    # document that does not hit that path.
    first_real_block = next((b for b in doc.blocks if not _is_unsupported_content_note(b)), None)
    if first_real_block is not None:
        first_source_ref = first_real_block.source_ref
    elif doc.tables:
        first_source_ref = doc.tables[0].source_ref
    else:
        first_source_ref = doc.blocks[0].source_ref

    epic = WorkItemNode(
        local_id="n0",
        type=WorkItemType.EPIC,
        parent_local_id=None,
        title=doc_title,
        description=doc_title,
        customer_id=None,
        source_ref=first_source_ref,
        fidelity_hash=_hash_description(doc_title),
        identity_hash=_hash_identity(doc_title, first_source_ref),
        tags=[],
        mode=WorkItemMode.BASELINE,
        child_type=WorkItemType.FEATURE,
    )
    feature = WorkItemNode(
        local_id="n1",
        type=WorkItemType.FEATURE,
        parent_local_id=epic.local_id,
        title=doc_title,
        description=doc_title,
        customer_id=None,
        source_ref=first_source_ref,
        fidelity_hash=_hash_description(doc_title),
        identity_hash=_hash_identity(doc_title, first_source_ref),
        tags=[],
        mode=WorkItemMode.BASELINE,
        child_type=WorkItemType.REQUIREMENT,
    )
    nodes: list[WorkItemNode] = [epic, feature]
    # No "open node" concept exists in this function (every block gets its
    # own node, never folded into a prior one) -- so an unsupported-content
    # diagnostic here always has node_ids=[], unlike the structured path's
    # depth-is-None branch, which can attribute the same warning to a
    # currently-open node.
    warnings: list[IntegrityWarning] = []
    # section_path=[] is correct for every node this function builds (both
    # the two synthetic wrapper nodes above and every block/table node
    # below) -- there is no real heading ancestry in a headingless document,
    # and [] is already SourceRef.section_path's own default, so no
    # model_copy is needed anywhere in this function purely for that field.
    #
    # Branches on whether there is any REAL (non-diagnostic-NOTE) block, not
    # just whether doc.blocks is non-empty: docx_loader.py's footnote/
    # endnote/comment detection pass (see _is_unsupported_content_note) can
    # append a single `[UNSUPPORTED: ...]` NOTE block to doc.blocks for an
    # otherwise table-only document (e.g. an xlsx-shaped docx with no real
    # paragraphs but a stray comment). A plain `if doc.blocks:` check would
    # then take the block-handling branch below for a document that has NO
    # real blocks at all, and doc.tables would never be visited -- silently
    # dropping every table with no warning. Confirmed real bug (table-only
    # docx with any footnote/endnote/comment lost ALL its tables).
    real_blocks = [b for b in doc.blocks if not _is_unsupported_content_note(b)]
    if real_blocks:
        figure_map = figure_id_by_block_id(doc)
        fig_map = figures_by_id(doc.figures)
        for index, block in enumerate(doc.blocks):
            if _is_unsupported_content_note(block):
                # A loader diagnostic placeholder (e.g. pdf_loader.py's
                # multi-column false-positive note) must never become its
                # own work item -- see _is_unsupported_content_note's own
                # docstring. Dropped, not silently: recorded as a warning
                # instead (no node is ever "open" in this function, so
                # node_ids is always empty here).
                warnings.append(_unsupported_content_note_warning(block))
                continue
            description = block.text
            # This function gives every block its own node (no folding into
            # a prior "open" node the way build_baseline_tree's structured
            # path does), so a FIGURE-kind block's figure/uncaptioned id
            # attributes to that SAME node -- there is no earlier node to
            # fold it into. `description` deliberately keeps its existing
            # raw block.text shape (unchanged by this fix -- see
            # _figure_line's own "[FIGURE: none]" leak warning, a
            # pre-existing, separate concern this task doesn't touch); only
            # the new id lists are populated here.
            figure_ids: list[str] = []
            uncaptioned_figure_ids: list[str] = []
            insignificant_figure_ids: list[str] = []
            if block.kind == BlockKind.FIGURE:
                figure_id = figure_map.get(block.id)
                if figure_id is not None:
                    if _figure_line(block) is not None:
                        figure_ids = [figure_id]
                    else:
                        uncaptioned_figure_ids = [figure_id]
                        figure = fig_map.get(figure_id)
                        if figure is not None and figure.caption_status == "insignificant":
                            insignificant_figure_ids = [figure_id]
            nodes.append(
                WorkItemNode(
                    local_id=f"n{index + 2}",
                    type=WorkItemType.REQUIREMENT,
                    parent_local_id=feature.local_id,
                    title=extract_baseline_title(description),
                    description=description,
                    customer_id=None,
                    source_ref=block.source_ref,
                    fidelity_hash=_hash_description(description),
                    identity_hash=_hash_identity(description, block.source_ref),
                    tags=[],
                    figure_ids=figure_ids,
                    uncaptioned_figure_ids=uncaptioned_figure_ids,
                    insignificant_figure_ids=insignificant_figure_ids,
                    mode=WorkItemMode.BASELINE,
                    child_type=WorkItemType.REQUIREMENT,
                )
            )
        # doc.tables is folded in HERE too, not only in the else branch
        # below: this branch previously iterated doc.blocks alone, so a
        # headingless document with real paragraphs AND a table dropped the
        # table entirely with no warning -- the same silent-table-loss class
        # bug the else branch's own table handling exists to prevent, just in
        # the other branch (SWEEP.md section 3; confirmed pre-existing).
        # local_id continues past the block loop's own f"n{index + 2}" range
        # rather than restarting at n2 -- len(doc.blocks) (not len(real_blocks))
        # is the right base because that loop enumerates doc.blocks including
        # the NOTE blocks it skips, so its ids are sparse but unique across
        # that whole range.
        table_id_base = len(doc.blocks) + 2
        for index, table in enumerate(doc.tables):
            description = _table_to_html(table)
            if not description.strip():
                message = (
                    f"Table {table.id} had no extractable content, so no work item was created for it -- "
                    "worth checking the source table manually."
                )
                warnings.append(
                    IntegrityWarning.make(
                        WarningKind.EMPTY_TABLE_CONTENT,
                        message,
                        node_ids=[],
                        detail={"tableId": table.id},
                    )
                )
                nested_table_warning = _nested_table_dropped_warning(table, node_ids=[])
                if nested_table_warning is not None:
                    warnings.append(nested_table_warning)
                continue
            title = table.caption or f"Table {index + 1}"
            node_id = f"n{table_id_base + index}"
            nodes.append(
                WorkItemNode(
                    local_id=node_id,
                    type=WorkItemType.REQUIREMENT,
                    parent_local_id=feature.local_id,
                    title=extract_baseline_title(title),
                    description=description,
                    customer_id=None,
                    source_ref=table.source_ref,
                    fidelity_hash=_hash_description(description),
                    identity_hash=_hash_identity(description, table.source_ref),
                    tags=[],
                    table_ids=[table.id],
                    mode=WorkItemMode.BASELINE,
                    child_type=WorkItemType.REQUIREMENT,
                )
            )
            ocr_warning = _ocr_recovered_table_warning(table, node_ids=[node_id])
            if ocr_warning is not None:
                warnings.append(ocr_warning)
            nested_table_warning = _nested_table_dropped_warning(table, node_ids=[node_id])
            if nested_table_warning is not None:
                warnings.append(nested_table_warning)
    else:
        # No real block ever gets its own node on this path (there are none
        # -- see real_blocks above), but a diagnostic NOTE block can still be
        # sitting in doc.blocks (e.g. the footnote/endnote/comment detection
        # pass) and must still surface as a warning even though the rest of
        # this document is handled as table-only.
        for note_block in doc.blocks:
            if _is_unsupported_content_note(note_block):
                warnings.append(_unsupported_content_note_warning(note_block))
        for index, table in enumerate(doc.tables):
            description = _table_to_html(table)
            if not description.strip():
                message = (
                    f"Table {table.id} had no extractable content, so no work item was created for it -- "
                    "worth checking the source table manually."
                )
                warnings.append(
                    IntegrityWarning.make(
                        WarningKind.EMPTY_TABLE_CONTENT,
                        message,
                        node_ids=[],
                        detail={"tableId": table.id},
                    )
                )
                nested_table_warning = _nested_table_dropped_warning(table, node_ids=[])
                if nested_table_warning is not None:
                    warnings.append(nested_table_warning)
                continue
            title = table.caption or f"Table {index + 1}"
            node_id = f"n{index + 2}"
            nodes.append(
                WorkItemNode(
                    local_id=node_id,
                    type=WorkItemType.REQUIREMENT,
                    parent_local_id=feature.local_id,
                    title=extract_baseline_title(title),
                    description=description,
                    customer_id=None,
                    source_ref=table.source_ref,
                    fidelity_hash=_hash_description(description),
                    identity_hash=_hash_identity(description, table.source_ref),
                    tags=[],
                    table_ids=[table.id],
                    mode=WorkItemMode.BASELINE,
                    child_type=WorkItemType.REQUIREMENT,
                )
            )
            ocr_warning = _ocr_recovered_table_warning(table, node_ids=[node_id])
            if ocr_warning is not None:
                warnings.append(ocr_warning)
            nested_table_warning = _nested_table_dropped_warning(table, node_ids=[node_id])
            if nested_table_warning is not None:
                warnings.append(nested_table_warning)
    return WorkItemTree(nodes=nodes, warnings=finalize_warnings(warnings))


def _build_flat_list_tree(
    doc: CanonicalDoc, branches: list[list[Block]], doc_title: str | None = None
) -> WorkItemTree:
    """Flat single-column list rule: a document where every top-level branch
    is exactly one lone block (numbering resolves a depth, e.g. '1 Do X',
    '2 Do Y', but nothing ever nests under any of them) would otherwise fall
    through to the structured per-branch loop below and produce N
    independent top-level nodes with no parent -- each lone block has zero
    children, so classify_numbering_branch's bottom-up rule gives it
    Requirement, with no Epic/Feature to group them under at all. That is
    inconsistent with _build_headingless_tree's Epic/Feature synthesis for
    the no-numbering case, and loses the list's own "these are all one flat
    set of requirements" structure.

    Synthesizes the same Epic/Feature wrapper as _build_headingless_tree
    (title/description derived from the filename, since a flat list has no
    single unifying heading of its own), then folds each flat item into its
    own Requirement child, using its numbering-stripped display text (not
    the raw block text with the numbering label still attached) as both
    title and description -- each item genuinely is one requirement, not a
    Feature in its own right."""
    doc_title = doc_title or _derive_doc_title(doc)
    first_source_ref = branches[0][0].source_ref

    # Epic/Feature synthetic wrappers never carry a customer_id -- only
    # Requirement nodes do (see WorkItemNode.customer_id's own docstring).
    epic = WorkItemNode(
        local_id="n0",
        type=WorkItemType.EPIC,
        parent_local_id=None,
        title=doc_title,
        description=doc_title,
        customer_id=None,
        source_ref=first_source_ref,
        fidelity_hash=_hash_description(doc_title),
        identity_hash=_hash_identity(doc_title, first_source_ref),
        tags=[],
        mode=WorkItemMode.BASELINE,
        child_type=WorkItemType.FEATURE,
    )
    feature = WorkItemNode(
        local_id="n1",
        type=WorkItemType.FEATURE,
        parent_local_id=epic.local_id,
        title=doc_title,
        description=doc_title,
        customer_id=None,
        source_ref=first_source_ref,
        fidelity_hash=_hash_description(doc_title),
        identity_hash=_hash_identity(doc_title, first_source_ref),
        tags=[],
        mode=WorkItemMode.BASELINE,
        child_type=WorkItemType.REQUIREMENT,
    )
    # section_path=[] is correct throughout this function, same reasoning as
    # _build_headingless_tree's identical comment -- a flat numbered list
    # has no heading ancestry to record, and [] is already
    # SourceRef.section_path's own default.
    figure_map = figure_id_by_block_id(doc)
    fig_map = figures_by_id(doc.figures)
    nodes: list[WorkItemNode] = [epic, feature]
    for index, branch in enumerate(branches):
        block = branch[0]
        _, display_text = resolve_block_depth(block)
        # Every branch here is, by this function's own gate
        # (build_baseline_tree: "all(len(branch) == 1 ...)"), a single
        # depth-resolving block -- a FIGURE-kind block never resolves a
        # depth (resolve_block_depth has no heading_level/numbering signal
        # for it), so this is unreachable via that gate today. Handled
        # anyway (same fold logic as every other path) for a caller that
        # invokes this function directly with a hand-built branch, and so
        # this function's own behavior doesn't silently diverge from
        # _build_headingless_tree's if that invariant ever changes.
        figure_ids: list[str] = []
        uncaptioned_figure_ids: list[str] = []
        insignificant_figure_ids: list[str] = []
        if block.kind == BlockKind.FIGURE:
            figure_id = figure_map.get(block.id)
            if figure_id is not None:
                if _figure_line(block) is not None:
                    figure_ids = [figure_id]
                else:
                    uncaptioned_figure_ids = [figure_id]
                    figure = fig_map.get(figure_id)
                    if figure is not None and figure.caption_status == "insignificant":
                        insignificant_figure_ids = [figure_id]
        nodes.append(
            WorkItemNode(
                local_id=f"n{index + 2}",
                type=WorkItemType.REQUIREMENT,
                parent_local_id=feature.local_id,
                title=extract_baseline_title(display_text),
                description=display_text,
                # A customer-assigned code (e.g. "REQ-AV-014") anywhere in
                # this item's own text wins first; falls back to a real
                # document-authored number when this item's own text
                # literally started with one (e.g. "1 Do X"); None,
                # honestly, for a heading-kind branch with no literal
                # number and no customer code -- never fabricated (see
                # extract_customer_requirement_code's/
                # authored_numbering_label's own docstrings).
                customer_id=extract_customer_requirement_code(block.text)
                or authored_numbering_label(block),
                source_ref=block.source_ref,
                fidelity_hash=_hash_description(display_text),
                identity_hash=_hash_identity(display_text, block.source_ref),
                tags=[],
                figure_ids=figure_ids,
                uncaptioned_figure_ids=uncaptioned_figure_ids,
                insignificant_figure_ids=insignificant_figure_ids,
                mode=WorkItemMode.BASELINE,
                child_type=WorkItemType.REQUIREMENT,
            )
        )
    return WorkItemTree(nodes=nodes)


def _tree_from_table_rules(
    doc: CanonicalDoc, rulebook: FileRulebook | None = None, doc_title: str | None = None
) -> WorkItemTree | None:
    """A table file that states its items' types and nesting in columns (a tracker export, a sheet with a type column), built as the file states
    it: no shape rule decides a type or a parent. None when the document has real text blocks (those go the heading way) or no table states its
    structure. A table of the same file that states none is built the way it always was, beside the rule-built items."""
    if any(not _is_unsupported_content_note(b) for b in doc.blocks) or not doc.tables:
        return None
    # Local imports: rule_builder and the study read the model, never this module, and stay out of its import-time graph.
    from app.leveling.rule_builder import tree_from_table_rules
    from app.study.file_rules import study_tables

    rules = study_tables(doc, rulebook)
    if not rules:
        return None
    nodes, warnings = tree_from_table_rules(doc, rules, _hash_description, _hash_identity_for_synthesized_node)
    others = [t for t in doc.tables if t.id not in rules and any(c is not None and c.text.strip() for row in t.cells for c in row)]
    if others:
        rest = _build_headingless_tree(doc.model_copy(update={"tables": others}), doc_title)
        nodes += rest.nodes
        warnings += rest.warnings
    return WorkItemTree(nodes=nodes, warnings=warnings)


_STATEMENT_KINDS = (BlockKind.PARAGRAPH, BlockKind.LIST_ITEM, BlockKind.OPEN_TBD)


def _split_statement_bodies(
    nodes: list[WorkItemNode],
    block_by_node: dict[str, Block],
    heading_texts: dict[str, str],
    folded_parts: dict[str, list[tuple[Block | None, str]]],
    front_matter_ids: set[str],
    locked: dict[str, WorkItemType],
) -> None:
    """A leaf heading whose body states several things is split: each standalone statement (a paragraph, list item or
    TBD that is a complete sentence and not one of a ':' lead-in's items, id_hierarchy.standalone_statement_flags) becomes its own Requirement, verbatim, right
    after the heading in `nodes`. The heading becomes a Feature (under an Epic, a Feature or nothing) or stays a
    Requirement over its sub-Requirements (under a Requirement); its description keeps the heading and the body parts
    that are not statements (lead-ins, notes, tables). By sentence structure, not modal words, so a Hebrew future-tense
    obligation splits like a "shall".

    Left whole: a heading with children, front matter, a type the file states (`locked`), a body with fewer than two
    statements, and a heading that is itself a statement (a numbered requirement paragraph whose body elaborates it).
    Child ids are f"{heading}_s{k}", so no other node's id moves."""
    has_children = {n.parent_local_id for n in nodes if n.parent_local_id}
    by_id = {n.local_id: n for n in nodes}
    result: list[WorkItemNode] = []
    for node in nodes:
        result.append(node)
        parts = folded_parts.get(node.local_id, [])
        body = [(block, text) for block, text in parts if block is not None]
        flags = standalone_statement_flags([text for _, text in body])
        statement_ids = {
            block.id for (block, _), flag in zip(body, flags) if flag and block.kind in _STATEMENT_KINDS
        }
        statements = [(block, text) for block, text in body if block.id in statement_ids]
        if (
            node.local_id not in block_by_node
            or node.local_id in has_children
            or node.local_id in front_matter_ids
            or node.local_id in locked
            or len(statements) < 2
            or is_standalone_statement(heading_texts[node.local_id])
        ):
            continue
        parent = by_id.get(node.parent_local_id) if node.parent_local_id else None
        if parent is None or parent.type in (WorkItemType.EPIC, WorkItemType.FEATURE):
            node.type = WorkItemType.FEATURE
            node.customer_id = None
        else:
            node.type = WorkItemType.REQUIREMENT
        node.child_type = WorkItemType.REQUIREMENT
        description = heading_texts[node.local_id]
        for block, text in parts:
            if block is None or block.id not in statement_ids:
                description = assemble_description(description, text)
        node.description = strip_leading_title(description, node.title)
        node.fidelity_hash = _hash_description(node.description)
        section_path = [*node.source_ref.section_path, node.title]
        for k, (block, text) in enumerate(statements, start=1):
            child = WorkItemNode(
                local_id=f"{node.local_id}_s{k}",
                type=WorkItemType.REQUIREMENT,
                parent_local_id=node.local_id,
                title=extract_baseline_title(text),
                description=text,
                customer_id=extract_customer_requirement_code(block.text),
                source_ref=block.source_ref.model_copy(update={"section_path": section_path}),
                fidelity_hash=_hash_description(text),
                identity_hash=_hash_identity(text, block.source_ref),
                tags=[],
                mode=WorkItemMode.BASELINE,
                child_type=WorkItemType.REQUIREMENT,
            )
            result.append(child)
    nodes[:] = result


def _titles_without_customer_id(nodes: list[WorkItemNode]) -> None:
    """A Requirement whose title opens with its own Customer ID ("REQ-001: The PDU shall ...") keeps the ID in its Customer ID field only:
    repeated at the front of the title it pushed the ID chip to the end of a long line, out of sight. The description is untouched."""
    for node in nodes:
        if node.type != WorkItemType.REQUIREMENT or not node.customer_id:
            continue
        code, rest = leading_requirement_code(node.title)
        if code == node.customer_id and rest.strip():
            node.title = rest.strip()


def _rehash(node: WorkItemNode) -> None:
    """A node's hashes after its description changed (the same pair every description fold in this module keeps current)."""
    node.fidelity_hash = _hash_description(node.description)
    node.identity_hash = _hash_identity(node.description, node.source_ref)


def _tree_from_sheet_studies(
    doc: CanonicalDoc, rulebook: FileRulebook | None, client: SheetStudyClient | None, user_id: str | None
) -> WorkItemTree | None:
    """A spreadsheet whose sheets state no types, read by the study (sheet_study.py) and built as the sheet's own tree (owner, 2026-11-29:
    **the file's own work-item tree is the output hierarchy**), in Standard mode. None (the caller builds it as before) when there is no
    client, the file is not a spreadsheet, a sheet states its types (the stated path builds it), or any sheet could not be read: a
    half-studied workbook is never mixed with another reading of it."""
    from app.leveling.id_tree_builder import build_hierarchy_subtree
    from app.leveling.sheet_study import describe_plan, mapped_message, study_sheet, unclear_warning
    from app.study.file_rules import study_tables

    if client is None or doc.blocks or not doc.tables:
        return None
    if doc.document.format not in (DocumentFormat.XLSX, DocumentFormat.CSV):  # an .xls file loads as XLSX
        return None
    if study_tables(doc, rulebook):
        return None
    nodes: list[WorkItemNode] = []
    warnings: list[IntegrityWarning] = []
    for index, table in enumerate(doc.tables):
        mapping = study_sheet(table, client, user_id)
        if mapping.rows is None:
            return None
        built, built_warnings = build_hierarchy_subtree(
            mapping.rows, f"sheet{index}_", strip_titles=False, user_id=user_id, mode=WorkItemMode.BASELINE
        )
        nodes.extend(built)
        warnings.extend(built_warnings)
        if (unclear := unclear_warning(table, mapping)) is not None:
            warnings.append(unclear)
        warnings.append(
            IntegrityWarning.make(
                WarningKind.SPREADSHEET_MAPPED,
                raw=mapped_message(table, mapping.plan, mapping.item_rows),
                detail=describe_plan(table, mapping.plan),
            )
        )
    return WorkItemTree(nodes=nodes, warnings=warnings)


def _mark_type_stated(nodes: list[WorkItemNode], labelled: dict) -> None:
    """The headings whose label states their type ("Feature: Audio"): the file's own items (app.leveling.tree_rules, R2)."""
    for node in nodes:
        if node.local_id in labelled:
            node.type_stated = True


def build_baseline_tree(
    doc: CanonicalDoc,
    rulebook: FileRulebook | None = None,
    leave_out_front_matter: bool = True,
    sheet_study_client: SheetStudyClient | None = None,
    user_id: str | None = None,
) -> WorkItemTree:
    """See _build_baseline_tree; also sets every node's W1 identity_hash_v2/content_hash (identity_v2.assign_identity_v2). `rulebook` is what the
    pre-study learned about the file's conventions (study/model_rules.py); None builds from the conventions the code recognises, as before.
    The document's front matter is left out first and reported once (app.leveling.document_layout); `leave_out_front_matter=False` is for a
    caller that already left it out (SURVEY's residual, adopt_baseline_structure). `sheet_study_client` reads a spreadsheet that states no types
    (a plain sheet) the way With AI review does, both modes using AI to read the file (owner decision 11): one study call per sheet, then code
    builds the sheet's own tree from its answer (_tree_from_sheet_studies); without one, a spreadsheet is built as before."""
    from app.structure.integration import canonical_tree, finalize_canonical, uses_canonical_reading

    if uses_canonical_reading(doc):
        # SSE: the job is built from the reading its preview approved, exactly; the legacy builders and rules do not run.
        return assign_identity_v2(finalize_canonical(canonical_tree(doc, WorkItemMode.BASELINE), doc), doc)
    front = find_front_matter(doc, learned_front_matter(rulebook)) if leave_out_front_matter else None
    body = without_front_matter(doc, front) if front else doc
    # A document that states its own grammar (a requirement-code shape, numbered sections) is built by it (app.leveling.document_grammar).
    grammar = learn_grammar(body, rulebook)
    if grammar is not None:
        result = build_grammar_tree(body, grammar, _derive_doc_title(body), _hash_description, _hash_identity)
        built = WorkItemTree(nodes=result.nodes, warnings=result.warnings)
        front = with_left_out_sections(front, result.left_out)
    else:
        built = _tree_from_sheet_studies(body, rulebook, sheet_study_client, user_id) or _build_baseline_tree(body, rulebook)
        # A leaf section that only describes the document (Scope, Purpose, ...) is context, not a Requirement (app.leveling.informational).
        folded = fold_informational_sections(built.nodes, _rehash)
        if folded is not None:
            built.warnings.append(folded)
    _titles_without_customer_id(built.nodes)
    # What a tree must never be, whatever built it (app.leveling.tree_rules): empty items, parentless Features or Requirements, long titles.
    front = with_left_out_sections(front, apply_tree_rules(built.nodes, built.warnings, _derive_doc_title(body), _rehash))
    tree = assign_identity_v2(built, doc)
    left_out = left_out_warning(front) if front is not None else None
    if left_out is not None:
        tree.warnings.append(left_out)
    return tree


def _build_baseline_tree(doc: CanonicalDoc, rulebook: FileRulebook | None = None) -> WorkItemTree:
    """Deterministic BASELINE-mode leveling: no LLM involved. Splits the
    document into top-level branches, auto-detects a profile per branch
    (see autodetect.py), then walks each branch's blocks maintaining a
    depth stack to assign parent/child relationships. Unleveled blocks
    (plain paragraphs, list items, notes, OPEN/TBD markers, inline figure
    placeholders) extend the nearest currently-open node's description
    rather than becoming their own node.

    fidelity_hash is recomputed every time a node's description changes
    (both at creation and on every subsequent fold), so it always equals
    sha256(description) for the node's FINAL, fully-folded description —
    not just the block that originally created the node. See
    app/workitem/fidelity.py's verify_fidelity for the standalone
    drift-detection check this invariant enables.

    Each doc.tables entry is folded into the Description of whichever node
    is open at its real document-order position (via _order_key/
    _partition_tables_by_branch below) -- exactly like a depth=None block
    already folds into the nearest open node, and for the same reason: a
    table belongs INSIDE its parent item's Description, never as its own
    separate work item (see docs/architecture.md and the AirPro ICD's own
    294208/294209/294210/294248/294611, all tables living inside their
    parent's Description, not as standalone Requirements). This replaces
    a previous design where every table was emitted as its OWN Requirement,
    appended after all block-leveling regardless of the table's real
    position -- correct only for the table-only case (e.g. xlsx, whose
    loader never produces doc.blocks at all; still handled that way via
    _build_headingless_tree, since there an xlsx sheet genuinely has no
    parent block to fold into) but wrong for any document that ALSO has
    real heading blocks.

    customer_id (WorkItemNode.customer_id) is a per-Requirement, document-
    derived attribute, never a parameter of this function -- only a
    Requirement node whose own text literally starts with a real, document-
    authored number (see authored_numbering_label) ever gets one; every
    Epic/Feature and every Requirement with no such literal number gets
    None, never fabricated (see main.py's /level exit enforcement pass for
    the human-review flag this triggers).

    Grouping-without-headings rule: if the document has no heading/numbering
    structure at all (every block resolves depth=None), OR has no blocks at
    all but does have tables (e.g. an xlsx document — its loader never
    produces doc.blocks), this delegates to _build_headingless_tree rather
    than falling through to the structured path below, which would silently
    produce zero nodes for either case.

    Flat single-column list rule: if EVERY top-level branch is a single lone
    block (numbering resolves a depth, but nothing ever nests under any of
    them -- e.g. '1 Do X' / '2 Do Y' / '3 Do Z' with no sub-items), this
    delegates to _build_flat_list_tree instead of the structured per-branch
    loop below, which would otherwise classify each single-block (zero
    children) branch as its own orphan Requirement with no parent -- N
    orphan top-level Requirements instead of one grouped
    Epic/Feature/Requirement* tree. Requires more than one branch: a
    document with a single flat item is too ambiguous to confidently
    regroup and is left to the structured path (produces one ungrouped
    Requirement, an acceptable minimal case).

    The document's Title (a TITLE block) is never an item: it is taken out before any of the above and names the
    document Epic and the other synthesized parents (_derive_doc_title)."""
    doc_title = _derive_doc_title(doc)
    doc = _without_title_blocks(doc)
    ruled = _tree_from_table_rules(doc, rulebook, doc_title)
    if ruled is not None:
        return ruled

    if (doc.blocks and all(resolve_block_depth(b)[0] is None for b in doc.blocks)) or (
        not doc.blocks and doc.tables
    ):
        return _build_headingless_tree(doc, doc_title)

    branches = _split_into_branches(doc)
    if len(branches) > 1 and all(len(branch) == 1 for branch in branches):
        return _build_flat_list_tree(doc, branches, doc_title)

    table_buckets = (
        _partition_tables_by_branch(branches, doc.tables) if doc.tables else [[] for _ in branches]
    )
    # Whole-document (not per-branch) block.id -> Figure.id map -- see
    # figure_id_by_block_id's own docstring. Built once, up front, since a
    # figure's block can never move between branches after
    # _split_into_branches (branches are a partition of doc.blocks).
    figure_map = figure_id_by_block_id(doc)
    fig_map = figures_by_id(doc.figures)

    nodes: list[WorkItemNode] = []
    nodes_by_id: dict[str, WorkItemNode] = {}
    node_counter = 0
    # BASELINE has no LLM step to produce a coverage mismatch the way SURVEY's
    # sanity check does (see WorkItemTree.warnings' own docstring), but it has
    # its own silent-loss case: a depth=None block/table with no node yet open
    # to fold into (its branch's first entry has no heading/numbering the
    # parser recognized -- see numbering.py) was previously just dropped with
    # no record anywhere. verify_fidelity (app/workitem/fidelity.py) cannot
    # catch this: a dropped entry never becomes part of any node's
    # description, so there is nothing to hash-mismatch against. Surfacing it
    # here closes that blind spot without changing behavior -- the entry is
    # still dropped, a human reviewer now has a chance to notice.
    warnings: list[IntegrityWarning] = []

    # Front-matter buffer: an orphan entry (table or block with no node yet
    # open to fold into) is typically the document's own preamble -- a cover
    # table, revision history, scope/intro prose preceding the first real
    # heading/numbering. Rather than dropping it, every orphan across the
    # whole document is buffered here and flushed ONCE, as a single
    # synthetic front-matter Requirement, as soon as the first real node is
    # created (see the flush right after that node's stack.append below).
    # Parented to that first real node -- almost always correct, since
    # _split_into_branches guarantees only the leading branch can produce an
    # orphan (every later branch's own first entry is what defines its
    # split boundary, so its node is already open by the time any sibling
    # entry is walked).
    orphan_entries: list[str] = []
    orphan_source_ref: SourceRef | None = None
    front_matter_flushed = False

    # Per branch: [first node index, is a heading branch, nodes typed by the heading rule, nodes typed by the numbering
    # classifier]. A numbering-root branch whose nodes mostly came from Word headings (real documents mix them) is
    # typed by shape too; a branch that is mostly numbered text keeps its classifier.
    branch_node_starts: list[list] = []
    block_by_node: dict[str, Block] = {}
    # What each heading node's description folded in, in order: (block, its text) for a body block, (None, the HTML)
    # for a table. _split_statement_bodies reads it to split a leaf heading whose body is several statements.
    folded_parts: dict[str, list[tuple[Block | None, str]]] = {}
    heading_texts: dict[str, str] = {}
    front_matter_ids: set[str] = set()
    for branch_blocks, branch_tables in zip(branches, table_buckets):
        heading_branch = is_heading_style_branch(branch_blocks)
        branch_node_starts.append([len(nodes), heading_branch, 0, 0])
        # Numbering-label branches: bottom-up tree-shape classification (see
        # classify_numbering_branch's own docstring) replaces the retired
        # depth-threshold heuristic entirely -- no "profile" concept is
        # needed for this convention, the type comes out of the tree shape.
        # Heading-style branches skip this pre-pass -- their rule
        # (heading_style_type_for_depth) is depth-only and unconditional.
        classification = {} if heading_branch else classify_numbering_branch(branch_blocks)
        stack: list[tuple[int, str]] = []

        # Merge this branch's blocks and tables into one document-order walk
        # (_order_key) so a table folds into whichever node is open at its
        # REAL position, not always the branch's/document's last node
        # regardless of where the table actually appears. Python's sort is
        # stable, so a tied order_key (e.g. two entries both carrying a
        # loader's (0, 0) table placeholder) preserves this list's own
        # block-then-table construction order, matching the previous
        # append-after-blocks behavior for that specific edge case.
        merged: list[tuple[tuple[int, int], Block | None, Table | None]] = [
            (_order_key(block.source_ref), block, None) for block in branch_blocks
        ] + [(_order_key(table.source_ref), None, table) for table in branch_tables]
        merged.sort(key=lambda entry: entry[0])

        for _, block, table in merged:
            if table is not None:
                description = _table_to_html(table)
                if not description.strip():
                    node_ids = [nodes_by_id[stack[-1][1]].local_id] if stack else []
                    message = (
                        f"Table {table.id} had no extractable content -- worth checking the source "
                        "table manually."
                    )
                    warnings.append(
                        IntegrityWarning.make(
                            WarningKind.EMPTY_TABLE_CONTENT,
                            message,
                            node_ids=node_ids,
                            detail={"tableId": table.id},
                        )
                    )
                    nested_table_warning = _nested_table_dropped_warning(table, node_ids=node_ids)
                    if nested_table_warning is not None:
                        warnings.append(nested_table_warning)
                    continue
                atoms = atomizable_requirement_rows(table) if stack else None
                if atoms:
                    # A requirements-list table (every row carries its own
                    # document-authored id): each row is its own Requirement
                    # under the open node, not one more block of that node's
                    # description. See requirement_rows.atomizable_requirement_rows.
                    open_node = nodes_by_id[stack[-1][1]]
                    row_section_path = [
                        nodes_by_id[ancestor_id].title for _depth, ancestor_id in stack
                    ]
                    row_source_ref = table.source_ref.model_copy(
                        update={"section_path": row_section_path}
                    )
                    row_node_ids: list[str] = []
                    code_occurrences: dict[str, int] = {}
                    for atom in atoms:
                        occurrence = code_occurrences.get(atom.code, 0)
                        code_occurrences[atom.code] = occurrence + 1
                        row_title_text, row_text = row_title_and_description(atom.code, atom.cells)
                        row_local_id = f"n{node_counter}"
                        node_counter += 1
                        row_node = WorkItemNode(
                            local_id=row_local_id,
                            type=WorkItemType.REQUIREMENT,
                            parent_local_id=open_node.local_id,
                            title=extract_baseline_title(row_title_text),
                            description=row_text,
                            customer_id=atom.code,
                            source_ref=row_source_ref,
                            fidelity_hash=_hash_description(row_text),
                            # Every row shares the table's one source span, so the
                            # position-only hash needs a per-row discriminator: the
                            # row's own document-authored code (stable when rows or
                            # tables are inserted elsewhere), plus an occurrence
                            # count in case a code repeats within the table.
                            identity_hash=_hash_identity_for_synthesized_node(
                                f"table_row:{atom.code}:{occurrence}", row_source_ref
                            ),
                            tags=[],
                            mode=WorkItemMode.BASELINE,
                            child_type=WorkItemType.REQUIREMENT,
                            table_ids=[table.id],
                        )
                        nodes.append(row_node)
                        nodes_by_id[row_local_id] = row_node
                        row_node_ids.append(row_local_id)
                    if table.caption and table.caption.strip():
                        # The caption is table-level text no row carries; keep it on the parent.
                        open_node.description = assemble_description(
                            open_node.description, table.caption.strip()
                        )
                        open_node.fidelity_hash = _hash_description(open_node.description)
                    open_node.source_ref = _widen_page_end(open_node.source_ref, table.source_ref)
                    ocr_warning = _ocr_recovered_table_warning(table, node_ids=row_node_ids)
                    nested_table_warning = _nested_table_dropped_warning(
                        table, node_ids=row_node_ids
                    )
                elif stack:
                    open_node = nodes_by_id[stack[-1][1]]
                    open_node.description = assemble_description(open_node.description, description)
                    open_node.fidelity_hash = _hash_description(open_node.description)
                    open_node.identity_hash = _hash_identity(
                        open_node.description, open_node.source_ref
                    )
                    open_node.source_ref = _widen_page_end(open_node.source_ref, table.source_ref)
                    open_node.table_ids.append(table.id)
                    folded_parts.setdefault(open_node.local_id, []).append((None, description))
                    ocr_warning = _ocr_recovered_table_warning(table, node_ids=[open_node.local_id])
                    nested_table_warning = _nested_table_dropped_warning(
                        table, node_ids=[open_node.local_id]
                    )
                else:
                    if orphan_source_ref is None:
                        orphan_source_ref = table.source_ref
                    orphan_entries.append(description)
                    title_preview = table.caption or "an untitled table"
                    warnings.append(
                        IntegrityWarning.make(
                            WarningKind.FRONT_MATTER_FOLDED,
                            f"A table ({title_preview}) precedes any heading/numbering in its "
                            f"branch -- folded into a synthetic front-matter node instead of being dropped.",
                            detail={
                                "kind": "table",
                                "sourceId": table.id,
                                "preview": title_preview,
                            },
                        )
                    )
                    ocr_warning = _ocr_recovered_table_warning(table, node_ids=[])
                    nested_table_warning = _nested_table_dropped_warning(table, node_ids=[])
                if ocr_warning is not None:
                    warnings.append(ocr_warning)
                if nested_table_warning is not None:
                    warnings.append(nested_table_warning)
                continue

            assert block is not None
            depth, display_text = resolve_block_depth(block)

            if depth is None:
                if block.kind == BlockKind.FIGURE:
                    figure_id = figure_map.get(block.id)
                    figure_line = _figure_line(block)
                    if figure_line is None:
                        # Caption failed / vision disabled / the vision call
                        # judged the figure insignificant (_figure_line returns
                        # None in all three cases -- see its own docstring):
                        # the literal placeholder must never reach
                        # `description`, same as before this field existed.
                        # The figure itself still exists in the source
                        # document though, so record it as uncaptioned on
                        # whatever node is currently open, instead of letting
                        # it vanish with zero trace. No open node yet (this
                        # branch's own leading front matter) has nowhere real
                        # to attach it to -- dropped silently, same as every
                        # other orphan entry that precedes a branch's first
                        # heading/numbering.
                        if stack and figure_id is not None:
                            nodes_by_id[stack[-1][1]].uncaptioned_figure_ids.append(figure_id)
                            figure = fig_map.get(figure_id)
                            if figure is not None and figure.caption_status == "insignificant":
                                nodes_by_id[stack[-1][1]].insignificant_figure_ids.append(figure_id)
                        continue
                    # A real caption is tracked via figure_ids only, never
                    # folded into description text -- the Figures UI section
                    # (NodeDetailPanel.tsx) already renders the thumbnail +
                    # caption there independently of this node's description,
                    # so embedding the same caption again as an inline
                    # "> Figure: ..." line was pure duplication (removed per
                    # explicit user request). A figure preceding any heading
                    # (stack empty) has no node to attach figure_ids to --
                    # dropped silently, same precedent as an uncaptioned
                    # front-matter figure just above.
                    if stack and figure_id is not None:
                        open_node = nodes_by_id[stack[-1][1]]
                        open_node.source_ref = _widen_page_end(
                            open_node.source_ref, block.source_ref, block.id
                        )
                        open_node.figure_ids.append(figure_id)
                    continue

                if _is_unsupported_content_note(block):
                    # A loader diagnostic placeholder (e.g. pdf_loader.py's
                    # multi-column false-positive note) must never be folded
                    # into a node's description as if it were real content --
                    # see _is_unsupported_content_note's own docstring.
                    # Attributed to whatever node is currently open (if any),
                    # same convention as the FIGURE-uncaptioned branch above.
                    node_ids = [stack[-1][1]] if stack else []
                    warnings.append(
                        IntegrityWarning.make(
                            WarningKind.UNSUPPORTED_CONTENT_NOTE,
                            f'A loader diagnostic note ("{block.text}") was stripped instead of '
                            "leaking into the proposed tree as if it were real content.",
                            node_ids=node_ids,
                            detail={"kind": "block", "sourceId": block.id, "text": block.text},
                        )
                    )
                    continue

                if stack:
                    open_node = nodes_by_id[stack[-1][1]]
                    open_node.description = assemble_description(
                        open_node.description, display_text
                    )
                    open_node.fidelity_hash = _hash_description(open_node.description)
                    open_node.identity_hash = _hash_identity(
                        open_node.description, open_node.source_ref
                    )
                    open_node.source_ref = _widen_page_end(open_node.source_ref, block.source_ref, block.id)
                    folded_parts.setdefault(open_node.local_id, []).append((block, display_text))
                else:
                    if orphan_source_ref is None:
                        orphan_source_ref = block.source_ref
                    else:
                        orphan_source_ref = _widen_page_end(orphan_source_ref, block.source_ref, block.id)
                    orphan_entries.append(display_text)
                    preview = display_text[:80].replace("\n", " ")
                    warnings.append(
                        IntegrityWarning.make(
                            WarningKind.FRONT_MATTER_FOLDED,
                            f'A block of text ("{preview}") precedes any heading/numbering in its branch -- '
                            "folded into a synthetic front-matter node instead of being dropped.",
                            detail={"kind": "block", "sourceId": block.id, "preview": preview},
                        )
                    )
                continue

            if heading_branch:
                node_type = heading_style_type_for_depth(depth)
                node_child_type = WorkItemType.REQUIREMENT
            else:
                # display_text is replaced with the classifier's stripped
                # version -- only differs from resolve_block_depth's own
                # remainder for a SUB--marked node (the marker and its
                # adjacent separator are stripped from the title/description).
                entry = classification.get(block.id)
                if entry is not None:
                    node_type, node_child_type, display_text = entry
                    branch_node_starts[-1][3] += 1
                else:
                    # A block inside a numbering-label branch (is_heading_style_branch
                    # is False for the branch overall, decided by the branch's root
                    # block only) that itself resolved via the heading path -- a real
                    # Word Heading style with non-numeric text, e.g. a "Notes"
                    # sub-heading -- has no entry here: classify_numbering_branch only
                    # classifies blocks whose OWN numbering label parses. Regression:
                    # indexing classification[block.id] directly raised an unhandled
                    # KeyError for this case, aborting the whole /level call. Fall back
                    # to the flat heading rule for this one block -- its own resolved
                    # signal was a heading, so that is the correct rule to borrow, not
                    # an arbitrary default.
                    node_type = heading_style_type_for_depth(depth)
                    node_child_type = WorkItemType.REQUIREMENT
                    branch_node_starts[-1][2] += 1

            while stack and stack[-1][0] >= depth:
                stack.pop()
            parent_local_id = stack[-1][1] if stack else None

            local_id = f"n{node_counter}"
            node_counter += 1

            # `stack` at this point holds exactly this node's real ancestor
            # chain (its own entry hasn't been pushed yet) -- root-first,
            # since entries are appended in nesting order and popped from
            # the end above. Reusing it as section_path means no separate
            # heading-label bookkeeping is needed: the SAME structure that
            # decides parent_local_id also names the section path.
            # `.model_copy(update=...)` is required here, not a plain
            # `source_ref=block.source_ref` + later mutation -- pydantic v2
            # does not copy a nested BaseModel on assignment, so mutating
            # the new node's own source_ref in place would corrupt the
            # ORIGINAL Block's source_ref too (they'd be the same object).
            section_path = [
                nodes_by_id[ancestor_id].title for _ancestor_depth, ancestor_id in stack
            ]
            node = WorkItemNode(
                local_id=local_id,
                type=node_type,
                parent_local_id=parent_local_id,
                title=extract_baseline_title(display_text),
                description=display_text,
                # Only a Requirement node ever carries one. A customer-
                # assigned code anywhere in this block's own text wins
                # first; falls back to a real document-authored number;
                # never fabricated otherwise -- see
                # extract_customer_requirement_code's/
                # authored_numbering_label's/WorkItemNode.customer_id's own
                # docstrings.
                customer_id=(
                    (
                        extract_customer_requirement_code(block.text)
                        or authored_numbering_label(block)
                    )
                    if node_type == WorkItemType.REQUIREMENT
                    else None
                ),
                source_ref=block.source_ref.model_copy(update={"section_path": section_path}),
                fidelity_hash=_hash_description(display_text),
                identity_hash=_hash_identity(display_text, block.source_ref),
                tags=[],
                mode=WorkItemMode.BASELINE,
                child_type=node_child_type,
            )
            nodes.append(node)
            nodes_by_id[local_id] = node
            block_by_node[local_id] = block
            heading_texts[local_id] = display_text
            stack.append((depth, local_id))

            if orphan_entries and not front_matter_flushed:
                front_matter_flushed = True
                front_matter_text = orphan_entries[0]
                for extra in orphan_entries[1:]:
                    front_matter_text = assemble_description(front_matter_text, extra)
                front_matter_local_id = f"n{node_counter}"
                node_counter += 1
                front_matter_source_ref = (
                    orphan_source_ref if orphan_source_ref is not None else node.source_ref
                )
                front_matter_node = WorkItemNode(
                    local_id=front_matter_local_id,
                    type=WorkItemType.REQUIREMENT,
                    parent_local_id=local_id,
                    title=f"Front Matter: {doc_title}",
                    description=front_matter_text,
                    # Always None: by construction this node folds together
                    # text that precedes any heading/numbering in its
                    # branch -- there is no real document-authored number
                    # to extract for it.
                    customer_id=None,
                    source_ref=front_matter_source_ref,
                    fidelity_hash=_hash_description(front_matter_text),
                    identity_hash=_hash_identity(front_matter_text, front_matter_source_ref),
                    tags=[],
                    mode=WorkItemMode.BASELINE,
                    child_type=WorkItemType.REQUIREMENT,
                )
                nodes.append(front_matter_node)
                nodes_by_id[front_matter_local_id] = front_matter_node
                front_matter_ids.add(front_matter_local_id)

    strip_repeated_titles(nodes)  # R5, once every fold above is done

    # Epic -> Feature -> Requirement: heading branches are typed from their own shape (the old depth-only rule left a
    # document without level-1 headings as Requirements under Requirements), then any missing parent is added.
    branch_ends = [entry[0] for entry in branch_node_starts[1:]] + [len(nodes)]
    # What the file states or shows about its own types, read over the whole file (not one branch): labelled headings, and the depth it writes
    # its requirements at. Both are only taken when the file is consistent about them; see study/heading_rules.py and learn_leaf_floor.
    document_rules = rulebook.document if rulebook is not None else None
    stated_types = apply_stated_type_labels(
        nodes, _hash_description, front_matter_ids, document_rules.labels if document_rules else None
    )
    _mark_type_stated(nodes, stated_types)
    if document_rules is not None:
        stated_types = lock_types_by_depth(nodes, document_rules.depth_types, stated_types, front_matter_ids)
    leaf_floor = learn_leaf_floor(nodes, front_matter_ids)
    # A file that states its types, or shows a clear requirement level, is typed by those rules in every branch, numbered ones included.
    learned_rules = bool(stated_types) or leaf_floor is not None
    for (start, is_heading, from_heading_rule, from_classifier), end in zip(
        branch_node_starts, branch_ends
    ):
        if is_heading or from_heading_rule > from_classifier or learned_rules:
            type_headings_by_shape(
                nodes[start:end],
                non_structural_ids=front_matter_ids,
                locked=stated_types,
                leaf_floor=leaf_floor,
            )
            for node in nodes[start:end]:
                block = block_by_node.get(node.local_id)
                if (
                    node.type == WorkItemType.REQUIREMENT
                    and node.customer_id is None
                    and block is not None
                ):
                    # Same rule as at creation, now that the final type is known (a heading first created as a
                    # Feature can end up a Requirement).
                    node.customer_id = extract_customer_requirement_code(
                        block.text
                    ) or authored_numbering_label(block)
    _split_statement_bodies(nodes, block_by_node, heading_texts, folded_parts, front_matter_ids, stated_types)
    ensure_ladder(nodes, doc_title, warnings)
    section_notice = requirement_heading_warning(nodes)
    if section_notice is not None:
        warnings.append(section_notice)

    return WorkItemTree(nodes=nodes, warnings=finalize_warnings(warnings))
