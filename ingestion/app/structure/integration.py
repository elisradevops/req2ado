"""The Semantic Structure Engine (SSE) in the job pipeline (inactive unless settings.structure_engine == "sse" and a reading was claimed).

    canonical_tree(doc, mode)        the nodes of the reading the job claimed (CanonicalDoc.structure_reading), exactly the document's
                                     hierarchy; both modes get the same nodes; figures and tables attached by containment (attach_assets)
    finalize_canonical(tree, doc)    after enrichment: what enrichment changed in the canonical reading is put back (reported); a changed
                                     description becomes the reviewer's suggestion and the description is the original statement again
                                     (only an accepted rewrite is ever written); the Azure DevOps projection adds the bridge Features the
                                     hierarchy needs, marked as generated

No model call and no second builder here: the reading was made once, in the wizard, and the job never reads the file's structure again.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from app.canonical.model import Block, BlockKind, CanonicalDoc, DocumentFormat, Figure, Table
from app.leveling.file_context import strip_own_number
from app.leveling.hierarchy_rules import ensure_ladder, scope_with_ancestors
from app.leveling.rule_builder import is_rule_built
from app.leveling.tree_builder import _figure_line, figure_id_by_block_id
from app.structure.adapter import (
    _local_id,
    nodes_from_contract,
    restore_canonical,
    snapshot_canonical,
    without_customer_id,
)
from app.workitem.model import (
    IntegrityWarning,
    WarningKind,
    WorkItemMode,
    WorkItemNode,
    WorkItemTree,
    WorkItemType,
)


def uses_canonical_reading(doc: CanonicalDoc) -> bool:
    """A job that claimed a reading is built from it, always: turning the engine off afterwards must not rebuild that job with another
    structure. The setting gates the only way to get a reading (the reading routes), so with the engine off no new job carries one."""
    return doc.structure_reading is not None


def _sheet_names(doc: CanonicalDoc) -> dict[str, str]:
    """Each table's sheet name, for a spreadsheet: its items say which row they came from. Empty for every other file."""
    if doc.document.format not in (DocumentFormat.XLSX, DocumentFormat.CSV):
        return {}
    return {table.id: table.caption or table.id for table in doc.tables}


def _doc_title(doc: CanonicalDoc) -> str:
    from app.leveling.tree_builder import _derive_doc_title

    return _derive_doc_title(doc)


def _refs_by_node(contract: dict) -> dict[str, list[tuple[str, dict]]]:
    """Each canonical node's own spans, with their role: a requirement's Customer ID, statement, notes and trace; a section's title and
    the context the reading gave that section. Document-level context and left-out units belong to no node."""
    refs: dict[str, list[tuple[str, dict]]] = {}
    for section in contract.get("sections", []):
        refs.setdefault(_local_id(section["key"]), []).append(("title", section["title_ref"]))
    for entry in contract.get("context", []):
        if entry.get("section") is not None:
            refs.setdefault(_local_id(entry["section"]), []).append(("context", entry))
    for requirement in contract.get("requirements", []):
        own = [("customer_id", requirement["customer_id_ref"])] if requirement.get("customer_id_ref") else []
        own += [("statement", r) for r in requirement.get("statement_refs") or []]
        own += [("note", r) for r in requirement.get("notes") or []] + [("trace", r) for r in requirement.get("trace") or []]
        refs.setdefault(_local_id(requirement["key"]), []).extend(own)
    return refs


def _table_of(source: str) -> str | None:
    # "table:<table id>:row:<n>"
    if not source.startswith("table:") or ":row:" not in source:
        return None
    return source[len("table:") : source.rindex(":row:")]


def _row_of(source: str) -> int:
    return int(source[source.rindex(":row:") + len(":row:") :])


# An explicit reference to a numbered figure or table: a cue ("see", "refer to", "shown in", "defined in", "per", "according to", ...) or
# parentheses, then the label. A bare mention ("Table 3 lists the modes" in a caption, "the figure") is not a reference.
_CUE = (
    r"(?:see|refer(?:s|red)?\s+to|reference(?:d)?\s+in|(?:as\s+)?(?:shown|described|defined|specified|given|listed|depicted|"
    r"illustrated|detailed|presented|stated)\s+in|in\s+accordance\s+with|according\s+to|per|ראה|ראו|כמתואר\s+ב|מפורט\s+ב|בהתאם\s+ל)"
)
_LABEL = r"(Figure|Fig\.?|Table|איור|טבלה)\s*(\d+(?:[.\-]\d+)*)"
_REFERENCE = re.compile(rf"(?:\b{_CUE}\s+(?:the\s+)?{_LABEL}|\(\s*(?:see\s+)?{_LABEL}\s*\))", re.IGNORECASE)


def references_in(text: str) -> list[tuple[str, str]]:
    """The (kind, number) of every explicit figure/table reference in `text`, in order, each once."""
    out: list[tuple[str, str]] = []
    for match in _REFERENCE.finditer(text or ""):
        word, number = (match.group(1), match.group(2)) if match.group(1) else (match.group(3), match.group(4))
        kind = "table" if word.lower().rstrip(".") in {"table", "טבלה"} else "figure"
        if (kind, number) not in out:
            out.append((kind, number))
    return out


def _labels(doc: CanonicalDoc) -> dict[tuple[str, str], list[str]]:
    """(kind, number) -> the asset ids whose own caption carries that label: a figure's caption the loader read (Figure.label), a
    table's caption, or a caption line printed right before or after the figure or table (in reading order)."""
    from app.loaders.figure_utils import caption_label
    from app.structure.engine import units_of

    units = units_of(doc, margin_marks=False)
    figure_of_block = figure_id_by_block_id(doc)
    found: dict[str, tuple[str, str]] = {}
    for figure in doc.figures:
        if figure.label and (label := caption_label(figure.label)) and label[0] == "figure":
            found[figure.id] = label
    for table in doc.tables:
        if table.caption and (label := caption_label(table.caption)) and label[0] == "table":
            found[table.id] = label
    positions: dict[str, list[int]] = {}
    for i, unit in enumerate(units):
        asset = _table_of(unit.source) or (figure_of_block.get(unit.source[len("block:") :]) if unit.source.startswith("block:") else None)
        if asset:
            positions.setdefault(asset, []).append(i)
    for asset, at in positions.items():
        if asset in found:
            continue
        kind = "table" if asset in {t.id for t in doc.tables} else "figure"
        near = [units[j].text for j in (at[0] - 1, at[-1] + 1) if 0 <= j < len(units)]
        labels = {label for text in near if (label := caption_label(text)) and label[0] == kind}
        if len(labels) == 1:
            found[asset] = labels.pop()
    by_label: dict[tuple[str, str], list[str]] = {}
    for asset, label in found.items():
        by_label.setdefault(label, []).append(asset)
    return by_label


@dataclass
class AssetResult:
    warnings: list[IntegrityWarning] = field(default_factory=list)
    rendered: dict[str, list[str]] = field(default_factory=dict)  # local_id -> the table HTML appended to its written description
    by_table: dict[str, dict[str, str]] = field(default_factory=dict)  # local_id -> table id -> that table's HTML in its description

    def add(self, local_id: str, table_id: str, html: str) -> None:
        self.rendered.setdefault(local_id, []).append(html)
        self.by_table.setdefault(local_id, {}).setdefault(table_id, html)


def _position_unknown(doc: CanonicalDoc, block: Block) -> bool:
    """A figure the loader could not place (a document's end-of-file fallback for an image it found no anchor for: offset 0..0). Its
    place in the reading says nothing about where it belongs, so it is never attached by position."""
    return doc.document.format != DocumentFormat.IMAGE and block.source_ref.start_offset == 0 and block.source_ref.end_offset == 0


def _attach_figure(node: WorkItemNode, figure_id: str, block: Block | None, figures: dict) -> None:
    if block is not None and _figure_line(block) is not None:
        if figure_id not in node.figure_ids:
            node.figure_ids.append(figure_id)
    elif figure_id not in node.uncaptioned_figure_ids:
        node.uncaptioned_figure_ids.append(figure_id)
        figure = figures.get(figure_id)
        # The document's own caption ("Figure 2: Board layout") is evidence the figure carries content: a vision model's "decorative" never
        # outweighs it, so such a figure is always attached (the judgement stays in the job's figure descriptions).
        if (
            figure is not None
            and figure.caption_status == "insignificant"
            and not figure.label
            and figure_id not in node.insignificant_figure_ids
        ):
            node.insignificant_figure_ids.append(figure_id)


def _heads_columns(table: Table, row: int, header: set[int]) -> bool:
    """Whether a row heads columns of its own: two or more filled cells, all bold, and not the same words as the table's header."""
    cells = [c for c in table.cells[row] if c is not None and c.text.strip()]
    if len(cells) < 2 or not all(c.bold for c in cells):
        return False
    words = [c.text.strip() for c in cells]
    return all(words != [c.text.strip() for c in table.cells[h] if c is not None and c.text.strip()] for h in header)


def _table_header_rows(table: Table, first_statement_row: int, statement_row_set: set[int]) -> set[int]:
    """Header rows of a requirements table: rows before the first statement, plus any repeated mid-table header rows."""
    header = set(range(first_statement_row))
    row0_words: list[str] | None = None
    if first_statement_row > 0 and table.cells:
        row0 = [" ".join(c.text.split()).lower() if c is not None else "" for c in table.cells[0]]
        if sum(1 for w in row0 if w) >= 2:
            row0_words = row0
    for r, cells in enumerate(table.cells):
        if r in statement_row_set or r in header:
            continue
        filled = [c for c in cells if c is not None and c.text.strip()]
        if filled and all(c.is_header for c in filled):
            header.add(r)
            continue
        if row0_words is not None:
            row_words = [" ".join(c.text.split()).lower() if c is not None else "" for c in cells]
            if row_words == row0_words:
                header.add(r)
    return header


def _render_table(table: Table, rows: list[int] | None) -> str:
    from app.leveling.tree_builder import _table_to_html

    if rows is None:
        return _table_to_html(table)
    keep = sorted(set(rows))
    cells = [[c.model_copy(update={"rowspan": 1}) if c is not None else None for c in table.cells[r]] for r in keep]
    return _table_to_html(table.model_copy(update={"cells": cells}))


def _asset_place(asset: Figure | Table | None, placed: bool = True, section: str | None = None) -> dict:
    """Where an unattached figure or table is, for the review's figures step ("Page N · under <section>", the caption as its title), from
    evidence only: its own page and section path, else `section` (the heading it sits under in the file, or the left-out item that holds
    it). A figure the loader could not place keeps its caption but has no page or section."""
    caption = (asset.name if isinstance(asset, Figure) else asset.caption) if asset is not None else None
    if asset is None or not placed:
        return {"page": None, "section": None, "caption": caption}
    ref = asset.source_ref
    return {"page": ref.page, "section": ref.section_path[-1] if ref.section_path else section, "caption": caption}


def attach_assets(nodes: list[WorkItemNode], contract: dict, doc: CanonicalDoc) -> AssetResult:
    """Figures and tables on the canonical nodes, by evidence only, through the existing fields (figure_ids for a captioned figure,
    uncaptioned_figure_ids and insignificant_figure_ids otherwise, table_ids), so write-back, previews and attachments work as on every
    other path:
    - containment: a figure's block or a table's row inside a node's own spans is that node's;
    - a figure printed in a table cell belongs where that row belongs (the requirement whose statement is the row, else its holder);
    - an explicit reference ("see Figure 7", "as defined in Table 3") in a node's own text attaches the one asset whose caption carries
      that label; none, or several, is a finding (asset_reference_unresolved), never a guess. An asset can belong to several nodes;
    - a figure the loader could not place is never attached by its position.
    A figure or table nothing attaches is never dropped: it is listed in one review notice (assets_unattached), with why. A table that
    states the document's structure (explicit structure) is the items' source, not an asset of theirs.

    A table that supplements a node (in its notes or context, or referenced by it) is written into that node's description as the table
    itself; a table whose rows are requirements' statements is not repeated into each of them -- only its rows that are no requirement's
    statement (parameters, conditions) are written, with its header rows, into the node that holds them."""
    figure_of_block = figure_id_by_block_id(doc)
    block_of_figure = {figure_id: block_id for block_id, figure_id in figure_of_block.items()}
    blocks = {b.id: b for b in doc.blocks}
    # The last heading before each block, in document order: the section a figure sits under in the file.
    heading_before: dict[str, str] = {}
    last_heading: str | None = None
    for block in doc.blocks:
        if block.kind == BlockKind.HEADING:
            last_heading = block.text.strip() or last_heading
        elif last_heading is not None:
            heading_before[block.id] = last_heading
    figures = {f.id: f for f in doc.figures}
    tables = {t.id: t for t in doc.tables}
    explicit = set(contract.get("explicit_tables") or [])
    by_id = {n.local_id: n for n in nodes}
    order = {n.local_id: i for i, n in enumerate(nodes)}
    refs_by_node = _refs_by_node(contract)
    attached: set[str] = set()
    # (table, row) -> [(local_id, role)]
    row_owner: dict[tuple[str, int], list[tuple[str, str]]] = {}
    statement_rows: dict[str, set[int]] = {}
    held_rows: dict[str, dict[str, set[int]]] = {}  # table -> local_id -> rows it holds as notes/context/trace
    position_unknown: set[str] = set()

    for local_id, refs in refs_by_node.items():
        node = by_id.get(local_id)
        if node is None:
            continue
        own_table = _read_from_one_row(refs)
        for role, ref in refs:
            source = ref.get("source") or ""
            table_id = _table_of(source)
            if table_id is not None and table_id not in tables:
                continue  # read from the whole file, but left out of the job's document as front matter (a revision history)
            if table_id is not None:
                row = _row_of(source)
                row_owner.setdefault((table_id, row), []).append((local_id, role))
                if table_id in explicit:
                    continue
                if role in ("statement", "customer_id"):
                    statement_rows.setdefault(table_id, set()).add(row)
                    attached.add(table_id)
                    # A requirement read entirely from one row of a table came from that table: it is not material supporting it (owner
                    # finding 2026-12-13), so it is accounted for but not attached; the row's cells are its description (_table_row_items).
                    # A statement that continues from a paragraph into a table (a parameter table) carries that table.
                    if table_id != own_table and table_id not in node.table_ids:
                        node.table_ids.append(table_id)
                elif role in ("note", "trace", "context") and (ref.get("text") or "").replace("|", "").strip():
                    # Attached below, once its kind is known. The empty rest of a row whose category cell is a section's title holds nothing.
                    held_rows.setdefault(table_id, {}).setdefault(local_id, set()).add(row)
                continue
            block_id = source[len("block:") :] if source.startswith("block:") else None
            figure_id = figure_of_block.get(block_id) if block_id else None
            if figure_id is None:
                continue
            figure = figures.get(figure_id)
            if figure is not None and figure.table_id:
                continue  # placed by its table row below, not by where its block landed
            if _position_unknown(doc, blocks[block_id]):
                position_unknown.add(figure_id)
                continue
            attached.add(figure_id)
            _attach_figure(node, figure_id, blocks[block_id], figures)

    # A node that holds rows of a table as its notes or context carries that table, unless the table is one of requirements and the
    # node holds only its header (the rows before its first requirement): a header names the columns, it does not make an owner.
    for table_id, holders in held_rows.items():
        if statement_rows.get(table_id):
            header = _table_header_rows(tables[table_id], min(statement_rows[table_id]), statement_rows[table_id])
            for local_id, rows in holders.items():
                if rows - header - statement_rows[table_id]:
                    node = by_id[local_id]
                    if table_id not in node.table_ids:
                        node.table_ids.append(table_id)
                    attached.add(table_id)
        else:
            for local_id in holders:
                node = by_id[local_id]
                if table_id not in node.table_ids:
                    node.table_ids.append(table_id)
                attached.add(table_id)

    in_table_unowned: set[str] = set()
    for figure in doc.figures:
        if not figure.table_id:
            continue
        owners = row_owner.get((figure.table_id, figure.table_row if figure.table_row is not None else -1), [])
        chosen = [o for o, role in owners if role in ("statement", "customer_id")] or [o for o, _ in owners]
        if not chosen:
            in_table_unowned.add(figure.id)
            continue
        attached.add(figure.id)
        for local_id in dict.fromkeys(chosen):
            _attach_figure(by_id[local_id], figure.id, blocks.get(block_of_figure.get(figure.id, "")), figures)

    # Explicit references, in each node's own text.
    by_label = _labels(doc)
    referenced_tables: dict[str, list[str]] = {}  # local_id -> tables it refers to
    unresolved: list[dict] = []
    texts: dict[str, list[str]] = {}
    for local_id, refs in refs_by_node.items():
        texts[local_id] = [ref.get("text") or "" for role, ref in refs if role in ("statement", "note", "trace", "context")]
    for local_id, own in texts.items():
        node = by_id.get(local_id)
        if node is None:
            continue
        for kind, number in references_in("\n".join(own)):
            candidates = [a for a in by_label.get((kind, number), []) if a not in explicit]
            if len(candidates) != 1:
                unresolved.append({"node": local_id, "label": f"{kind} {number}", "candidates": candidates,
                                   "reason": "no_caption" if not candidates else "several_captions"})  # fmt: skip
                continue
            asset = candidates[0]
            attached.add(asset)
            if asset in tables:
                if asset not in node.table_ids:
                    node.table_ids.append(asset)
                referenced_tables.setdefault(local_id, []).append(asset)
            else:
                _attach_figure(node, asset, blocks.get(block_of_figure.get(asset, "")), figures)

    # The tables written into descriptions.
    result = AssetResult()
    for table_id, holders in held_rows.items():
        table = tables[table_id]
        if statement_rows.get(table_id):
            # A table of requirements: its header rows (initial and repeated across page breaks) are skipped; only non-header rows
            # that are no requirement's statement (a parameter, a condition) are written, with the header, into the node that holds them.
            header = _table_header_rows(table, min(statement_rows[table_id]), statement_rows[table_id])
            for local_id, rows in holders.items():
                extra = sorted(rows - statement_rows[table_id] - header)
                if extra:
                    # Rows that start with a heading row of their own (a parameter table under a requirements table, with no empty row
                    # between them) are written under that row, never under the requirement table's headings.
                    own = _heads_columns(table, extra[0], header)
                    result.add(local_id, table_id, _render_table(table, extra if own else sorted(header | set(extra))))
        else:
            first = min(holders, key=lambda local_id: order.get(local_id, 0))
            result.add(first, table_id, _render_table(table, None))
    for local_id, table_ids in referenced_tables.items():
        for table_id in table_ids:
            if statement_rows.get(table_id):
                continue  # a table of requirements is not copied into the requirement that refers to it
            html = _render_table(tables[table_id], None)
            if html not in result.rendered.get(local_id, []):
                result.add(local_id, table_id, html)
    for local_id, parts in result.rendered.items():
        node = by_id[local_id]
        node.description = "\n\n".join([node.description or "", *parts]).strip()
        # Which table each written table is, so a reviewer can move one table to another item (and back) exactly.
        node.table_html = dict(result.by_table.get(local_id, {}))

    where: dict[str, str] = {}
    for label, entries in (("left_out", contract.get("left_out", [])), ("document_context", [c for c in contract.get("context", []) if c.get("section") is None])):
        for entry in entries:
            source = entry.get("source") or ""
            key = _table_of(source) or figure_of_block.get(source[len("block:") :] if source.startswith("block:") else "")
            if key:
                where.setdefault(key, label)
    where.update({figure_id: "position_unknown" for figure_id in position_unknown})
    where.update({figure_id: "in_table_unowned" for figure_id in in_table_unowned})
    figure_ids = [f.id for f in doc.figures if f.id not in attached]
    table_ids = [t.id for t in doc.tables if t.id not in attached and t.id not in explicit]
    if figure_ids or table_ids:
        reasons = {asset_id: where.get(asset_id, "not_in_reading") for asset_id in [*figure_ids, *table_ids]}
        parts = [f"{len(figure_ids)} figure{'s' if len(figure_ids) != 1 else ''}"] if figure_ids else []
        parts += [f"{len(table_ids)} table{'s' if len(table_ids) != 1 else ''}"] if table_ids else []
        result.warnings.append(
            IntegrityWarning.make(
                WarningKind.ASSETS_UNATTACHED,
                f"{' and '.join(parts)} of the document are not inside any requirement or section, so they are not attached to an item. They "
                "were kept: attach each one to the item it belongs to, or mark it not needed, before writing.",
                detail={
                    "figure_ids": figure_ids,
                    "table_ids": table_ids,
                    "where": reasons,
                    "item_positions": _item_positions(nodes, doc),
                    # The block of each figure, for the review's suggested item (the nearest item before it). None for a figure the
                    # loader could not place: numbered after the whole body, its block says nothing about where it belongs.
                    "figure_blocks": {
                        figure_id: None
                        if (block_id := block_of_figure.get(figure_id)) in blocks and _position_unknown(doc, blocks[block_id])
                        else block_id
                        for figure_id in figure_ids
                    },
                    "table_captions": {t: tables[t].caption for t in table_ids if tables[t].caption},
                    # Whether each one can matter to an item. "decorative" only for a figure the vision model judged not technical (a
                    # logo): listed, kept, never a Write blocker. Every other one is "uncertain": it may hold requirement content, so the
                    # reviewer decides it (attach it, or mark it not needed) before writing.
                    "relevance": {
                        asset_id: "decorative"
                        if asset_id in figures and figures[asset_id].caption_status == "insignificant" and not figures[asset_id].label
                        else "uncertain"
                        for asset_id in [*figure_ids, *table_ids]
                    },
                    # What attaching it by hand needs: whether a figure has a caption line (figure_ids vs uncaptioned_figure_ids), and a
                    # table as the table itself (written into the description of the item it is attached to).
                    "figure_captioned": {
                        figure_id: (block := blocks.get(block_of_figure.get(figure_id, ""))) is not None and _figure_line(block) is not None
                        for figure_id in figure_ids
                    },
                    "table_html": {t: _render_table(tables[t], None) for t in table_ids},
                    # Where each one is (page, section, caption), for the review's figures step; none guessed.
                    "asset_places": {
                        **{
                            figure_id: _asset_place(
                                figures.get(figure_id),
                                # Same test as figure_blocks: a figure numbered after the whole body says nothing about where it is.
                                placed=not ((block_id := block_of_figure.get(figure_id)) in blocks and _position_unknown(doc, blocks[block_id])),
                                section=heading_before.get(block_of_figure.get(figure_id, "")),
                            )
                            for figure_id in figure_ids
                        },
                        **{t: _asset_place(tables.get(t)) for t in table_ids},
                    },
                },
            )
        )
    if unresolved:
        result.warnings.append(
            IntegrityWarning.make(
                WarningKind.ASSET_REFERENCE_UNRESOLVED,
                f"{len(unresolved)} reference(s) to a figure or table could not be matched to exactly one numbered caption, so nothing was "
                "attached for them. Check each one against the document.",
                node_ids=list(dict.fromkeys(u["node"] for u in unresolved)),
                detail={"references": unresolved},
            )
        )
    return result


def _item_positions(nodes: list[WorkItemNode], doc: CanonicalDoc) -> dict[str, float]:
    """Where an item with no block of its own sits among the blocks, for the review's figure suggestion (orchestrator asset-suggestions):
    a requirement read from a table row carries its table's place, not a block (owner finding 2026-12-13), so it would never be
    suggested. Its position is the index of the last block at or before its place in the file, by (page, start offset), plus a half: it
    sits after that block and before the next, so a figure after its table finds it and one before does not. The index is the block's
    own number ("b12" is 12, as every loader numbers them) else its place in the list. Items with a block need none."""
    def index(position: int, block_id: str) -> int:
        match = re.fullmatch(r"b(\d+)", block_id)
        return int(match.group(1)) if match else position

    def at_or_before(block, ref) -> bool:  # noqa: ANN001 -- a canonical block ref and an item ref, both with page and start_offset
        # Pages decide only when both sides have one (a loader may give the item a page and its blocks none); else the offsets.
        if block.page is not None and ref.page is not None and block.page != ref.page:
            return block.page < ref.page
        return block.start_offset <= ref.start_offset

    positions: dict[str, float] = {}
    for node in nodes:
        ref = node.source_ref
        if ref is None or ref.block_id is not None:
            continue
        before = [index(i, b.id) for i, b in enumerate(doc.blocks) if at_or_before(b.source_ref, ref)]
        if before:
            positions[node.local_id] = max(before) + 0.5
    return positions


def asset_summary(doc: CanonicalDoc, contract: dict) -> dict:
    """What the wizard's preview says about the reading's figures and tables, from the same attachment the job will make (no model): how
    many there are, how many an item carries, how many no item carries and need a decision before writing, how many references found no
    single caption, and how many tables were read by code as the document's own structure."""
    nodes, _ = nodes_from_contract(contract, document_path=doc.document.path, doc_title=_doc_title(doc), mode=WorkItemMode.BASELINE, sheets=_sheet_names(doc))
    result = attach_assets(nodes, contract, doc)
    # The same projection the job makes: a section that is not written as an item hands its figures and tables to the reviewer.
    projected = leave_out_ineligible(WorkItemTree(nodes=nodes, warnings=list(result.warnings)), doc)
    unattached = next((w.detail for w in projected.warnings if w.kind == WarningKind.ASSETS_UNATTACHED), {})
    references = next((w.detail.get("references", []) for w in result.warnings if w.kind == WarningKind.ASSET_REFERENCE_UNRESOLVED), [])
    explicit = set(contract.get("explicit_tables") or [])
    left = [*unattached.get("figure_ids", []), *unattached.get("table_ids", [])]
    return {
        "figures": len(doc.figures),
        "tables": len([t for t in doc.tables if t.id not in explicit]),
        "unattached": len(left),
        "to_decide": sum(1 for asset in left if unattached.get("relevance", {}).get(asset) != "decorative"),
        "references_unresolved": len(references),
        "tables_read_by_code": len(explicit),
        # Sections kept as the document's context but not written as items (no requirement in them): said in the preview, so its count of
        # sections and the job's items are not read as a contradiction.
        "sections_not_items": sum(len(w.detail.get("parts", [])) for w in projected.warnings if w.kind == WarningKind.FRONT_MATTER_LEFT_OUT),
    }


_OUTLINE_ROWS = 300


def reading_outline(doc: CanonicalDoc, contract: dict) -> dict:
    """The new-job page's "What it will build" (owner finding 2026-12-13: lost when this reading became the default): the Epics and Features
    the job builds from this reading, in tree order, each with its depth and the requirements under it, by the job's own builder (no model).
    "bridge" marks a Feature the Azure DevOps projection adds over requirements placed directly under an Epic. Capped; "more" counts the
    rest."""
    from app.leveling.tree_builder import build_baseline_tree

    nodes = build_baseline_tree(doc.model_copy(update={"structure_reading": {"contract": contract}}, deep=True)).nodes
    children: dict[str | None, list[WorkItemNode]] = {}
    for node in nodes:
        children.setdefault(node.parent_local_id, []).append(node)

    def requirements_under(local_id: str) -> int:
        return sum(
            (1 if child.type == WorkItemType.REQUIREMENT else 0) + requirements_under(child.local_id) for child in children.get(local_id, [])
        )

    rows: list[dict] = []

    def walk(parent: str | None, depth: int) -> None:
        for node in children.get(parent, []):
            if node.type == WorkItemType.REQUIREMENT:
                continue
            rows.append({"title": node.title, "type": node.type.value, "depth": depth, "requirements": requirements_under(node.local_id),
                         "bridge": bool(node.mapping_artifact)})  # fmt: skip
            walk(node.local_id, depth + 1)

    walk(None, 0)
    known = {n.local_id for n in nodes}
    for node in nodes:  # a group whose parent is not in the tree still shows, at the top (never silently dropped)
        if node.type != WorkItemType.REQUIREMENT and node.parent_local_id is not None and node.parent_local_id not in known:
            walk(node.parent_local_id, 0)
    return {
        "rows": rows[:_OUTLINE_ROWS],
        "more": max(0, len(rows) - _OUTLINE_ROWS),
        "epics": sum(1 for n in nodes if n.type == WorkItemType.EPIC),
        "features": sum(1 for n in nodes if n.type == WorkItemType.FEATURE),
        "requirements": sum(1 for n in nodes if n.type == WorkItemType.REQUIREMENT),
    }


def canonical_tree(doc: CanonicalDoc, mode: WorkItemMode) -> WorkItemTree:
    reading = doc.structure_reading or {}
    nodes, warnings = nodes_from_contract(
        reading["contract"], document_path=doc.document.path, doc_title=_doc_title(doc), mode=mode, sheets=_sheet_names(doc)
    )
    _table_row_items(nodes, reading["contract"], doc)
    warnings += attach_assets(nodes, reading["contract"], doc).warnings
    warnings += _reader_notices(nodes, doc)
    code_rule = _customer_code_rule(doc)
    return WorkItemTree(nodes=nodes, warnings=warnings, customer_code_pattern=code_rule.pattern if code_rule is not None else None)


def _read_from_one_row(refs: list[tuple[str, dict]]) -> str | None:
    """The table a requirement was read from when its Customer ID and statement all come from one row of it, else None."""
    own = [str(ref.get("source") or "") for role, ref in refs if role in ("statement", "customer_id")]
    rows = {(_table_of(source), _row_of(source)) for source in own if _table_of(source)}
    if not own or len(rows) != 1 or any(not _table_of(source) for source in own):
        return None
    return next(iter(rows))[0]


_REQUIREMENT_TYPE_LABELS = frozenset({"requirement type", "req type", "req. type"})
_DISCIPLINE_LABELS = frozenset({"discipline"})


def _table_row_items(nodes: list[WorkItemNode], contract: dict, doc: CanonicalDoc) -> None:
    """A requirement read from one row of a requirements table, as that row says it (owner finding 2026-12-13):

    - its position is its table's: the reading counts a row's positions from the start of that row's own text, which is no position in
      the document (the review page showed the document's opening paragraphs as such an item's source). With its table's position, the
      source excerpt shows the table's header and the row whose cell is the item's Customer ID (app.source_excerpt). Placed after its
      identity hash was made, so the hash does not change;
    - its description is the row's requirement cell, then each other filled cell as "<column>: <value>" (a verification method, a
      rationale), never the cells joined by " | " with the Customer ID cell among them. The requirement cell is the first cell the
      statement covers that is not the Customer ID; the column names are the table's header row (else "Column <n>"). Its notes and trace
      stay after it. The statement as read is unchanged."""
    from app.structure.engine import cell_text, row_text

    tables = {t.id: t for t in doc.tables}
    explicit = set(contract.get("explicit_tables") or [])
    refs = _refs_by_node(contract)
    statement_rows: dict[str, set[int]] = {}
    own_row: dict[str, tuple[str, int, list[dict]]] = {}
    for node in nodes:
        if node.type != WorkItemType.REQUIREMENT or node.source_ref is None or node.source_ref.block_id is not None:
            continue
        statement = [ref for role, ref in refs.get(node.local_id, []) if role in ("statement", "customer_id")]
        rows = {(_table_of(str(ref.get("source") or "")), _row_of(str(ref.get("source") or ""))) for ref in statement if _table_of(str(ref.get("source") or ""))}
        if len(rows) != 1 or len(statement) != sum(1 for ref in statement if _table_of(str(ref.get("source") or ""))):
            continue
        ((table_id, row),) = rows
        if table_id not in tables:
            continue
        statement_rows.setdefault(table_id, set()).add(row)
        own_row[node.local_id] = (table_id, row, [ref for role, ref in refs.get(node.local_id, []) if role == "statement"])
    code_rule = _customer_code_rule(doc)
    for node in nodes:
        if node.local_id not in own_row:
            continue
        table_id, row, spans = own_row[node.local_id]
        table = tables[table_id]
        if code_rule is not None:
            header = _table_header_rows(table, min(statement_rows[table_id]), statement_rows[table_id])
            node.customer_codes = _row_customer_codes(table, row, table.cells[min(header)] if header else None, code_rule)
        node.source_ref = node.source_ref.model_copy(
            update={
                "start_offset": table.source_ref.start_offset,
                "end_offset": table.source_ref.end_offset,
                "page": table.source_ref.page,
                "page_end": table.source_ref.page_end,
            }
        )
        if table_id in explicit or node.type_stated:
            continue  # a stated structure's description is the file's own
        cells = table.cells[row]
        _, columns = row_text(cells)
        header = _table_header_rows(table, min(statement_rows[table_id]), statement_rows[table_id])
        labels = table.cells[min(header)] if header else None
        code = (node.customer_id or "").strip()
        code_column = _customer_code_column(len(cells), labels, code_rule) if code_rule is not None else None
        filled = [
            (c, cell_text(cell), columns[c]) for c, cell in enumerate(cells) if cell is not None and cell_text(cell) and cell_text(cell) != code
        ]
        if not filled:
            continue
        covered = [(int(ref["start"]), int(ref["end"])) for ref in spans]
        main = next((f for f in filled if f[2] is not None and any(f[2][0] < end and start < f[2][1] for start, end in covered)), filled[0])

        def label(column: int) -> str:
            cell = labels[column] if labels is not None and column < len(labels) else None
            return (cell_text(cell) if cell is not None else "") or f"Column {column + 1}"

        # A "Requirement Type" or "Discipline" column is what the file states for those fields (owner decision 2026-11-25: a file-stated
        # Requirement Type wins); the cell also stays in the description, as every other column does.
        for c, text, _ in filled:
            name = " ".join(label(c).lower().split())
            if c != main[0] and name in _REQUIREMENT_TYPE_LABELS:
                node.requirement_type = text.strip()
            elif c != main[0] and name in _DISCIPLINE_LABELS:
                node.discipline = text.strip()
        # Not description (owner decision 2026-12-17): a workflow column (Status, Owner) says who handles the row and where it stands, and the
        # column a customer code is read from is a link to that requirement. Both stay in the source row the item points at.
        kept = [(c, text) for c, text, _ in filled if c != main[0] and c != code_column and not _is_workflow_heading(label(c))]
        written = "\n\n".join([main[1], *(f"{label(c)}: {text}" for c, text in kept)])
        # The reading (a model's) can take such a cell for a note or a trace line of the requirement; it is dropped from those too.
        dropped = {text.strip() for c, text, _ in filled if c != main[0] and (c == code_column or _is_workflow_heading(label(c)))}
        first = without_customer_id(node.statement or "", node.customer_id)
        if (node.description or "").startswith(first):
            node.description = written + _without_lines((node.description or "")[len(first) :], dropped)


def _without_lines(tail: str, dropped: set[str]) -> str:
    """`tail` (what follows the statement in a description: notes and trace lines, each paragraph set apart by a blank line) without the lines
    that are exactly one of `dropped`; a paragraph left empty goes with them."""
    if not dropped or not tail:
        return tail
    paragraphs = []
    for paragraph in tail.split("\n\n"):
        lines = [line for line in paragraph.split("\n") if line.strip() not in dropped]
        if lines and any(line.strip() for line in lines):
            paragraphs.append("\n".join(lines))
    return "\n\n" + "\n\n".join(paragraphs) if paragraphs else ""


def _customer_code_rule(doc: CanonicalDoc):  # noqa: ANN202
    """The file's customer-code rule when the stored rulebook has one and it is switched on, else None. The rulebook was validated when the
    document was received (app.main._rulebook_of), so a parse error here is a bug and is not hidden."""
    from app.study.rulebook import rulebook_from_json

    if not doc.rulebook:
        return None
    rule = rulebook_from_json(doc.rulebook).customer_code
    return rule if rule is not None and rule.enabled else None


def _customer_code_column(width: int, labels: list | None, rule) -> int | None:  # noqa: ANN001
    """The index of the column the rule reads customer codes from: the heading it names, in every table that has it (a document of many small
    requirement tables); a table with no heading row has "Column N"."""
    from app.leveling.customer_code_pattern import fold_label
    from app.structure.engine import cell_text

    wanted = fold_label(rule.column)
    for c in range(width):
        label = (cell_text(labels[c]) if labels is not None and c < len(labels) and labels[c] is not None else "") or f"Column {c + 1}"
        if fold_label(label) == wanted:
            return c
    return None


def _row_customer_codes(table: Table, row: int, labels: list | None, rule) -> list[str]:  # noqa: ANN001
    """The customer codes in one row's cell of the rule's column."""
    from app.leveling.customer_code_pattern import codes_in
    from app.structure.engine import cell_text

    cells = table.cells[row]
    column = _customer_code_column(len(cells), labels, rule)
    cell = cells[column] if column is not None else None
    return codes_in(cell_text(cell), rule.pattern) if cell is not None else []


_WORKFLOW_WORDS = frozenset({"status", "owner", "state", "assignee", "assigned", "to"})
_WORKFLOW_ROLE_WORDS = frozenset({"status", "owner", "state", "assignee", "assigned"})


def _is_workflow_heading(heading: str) -> bool:
    """A column about who handles a row and where it stands: "Status", "Owner", "Status/owner", "Owner / Status", "State", "Assigned to". A heading with any
    other word ("Owner approval", "Verification status code") is a column of its own."""
    words = re.findall(r"[a-z]+", heading.lower())
    return bool(words) and all(w in _WORKFLOW_WORDS for w in words) and any(w in _WORKFLOW_ROLE_WORDS for w in words)


def _reader_notices(nodes: list[WorkItemNode], doc: CanonicalDoc) -> list[IntegrityWarning]:
    """What the file's reader could not extract, said as on every other path: footnotes, endnotes, comments, an embedded document (the
    reader's "[UNSUPPORTED: ...]" notes, which are not part of the reading), a table nested in a cell that was dropped, and a table whose
    text was recovered by OCR (to check against the source)."""
    from app.leveling.tree_builder import (
        _is_unsupported_content_note,
        _nested_table_dropped_warning,
        _ocr_recovered_table_warning,
        _unsupported_content_note_warning,
    )

    notices = [_unsupported_content_note_warning(block) for block in doc.blocks if _is_unsupported_content_note(block)]
    for table in doc.tables:
        holders = [n.local_id for n in nodes if table.id in n.table_ids]
        for warning in (_nested_table_dropped_warning(table, holders), _ocr_recovered_table_warning(table, holders)):
            if warning is not None:
                notices.append(warning)
    return notices


_ASSET_FIELDS = ("figure_ids", "uncaptioned_figure_ids", "insignificant_figure_ids", "table_ids")
# What the legacy structure passes report about changes they made to the tree (regrouped roots, a section left out or folded, a bridge
# Feature). On a canonical reading those changes are put back (finalize_canonical), so the reports no longer describe the tree; the
# projection's own changes are reported again by project_for_ado.
_STRUCTURE_PASS_KINDS = frozenset(
    {
        WarningKind.REPARENTED_TO_FEATURE,
        WarningKind.GROUP_REPARENTED,
        WarningKind.BRIDGE_FEATURE_SYNTHESIZED,
        WarningKind.ROOTS_REGROUPED,
        WarningKind.CATCHALL_EPIC_WRAP,
        WarningKind.FRONT_MATTER_FOLDED,
        WarningKind.FRONT_MATTER_LEFT_OUT,
        WarningKind.INFORMATIONAL_SECTION_FOLDED,
    }
)


_TAGS = re.compile(r"<[^>]+>")
_NOTHING = frozenset({"none", "n/a", "na", "not applicable", "-", "—"})
# Words that state an obligation, in English and Hebrew ("shall", "must", "required", "mandatory"; חייב/ת, נדרש/ת, יש ל..., מחויב/ת). A
# section whose own text holds one may hold a requirement the reading did not separate: it stays an item, for the reviewer to see.
_OBLIGATION_WORDS = re.compile(
    r"\b(shall|must|required|mandatory)\b|(?:^|[\s(\"'])(?:ו?חייב(?:ת|ים|ות)?|ו?נדרש(?:ת|ים|ות)?|ו?מחויב(?:ת|ים|ות)?|יש\s+ל\S+)",
    re.IGNORECASE,
)


def leave_out_ineligible(tree: WorkItemTree, doc: CanonicalDoc | None) -> WorkItemTree:
    """Which canonical sections become Azure DevOps items (the projection; the canonical reading itself is not changed). A section is an
    item when a requirement is anywhere below it, when the file states it (a tracker export's row), or when its own text states an
    obligation ("shall", "must": it may hold a requirement the reading did not separate, so it is kept for review). Every other section
    (front matter, reference and abbreviation lists, a traceability matrix, "None" / "Not applicable") is not made into an item: it is
    named in one left-out notice (its text stays the document's context, accounted for), and a figure or table only it carried is listed
    for the reviewer to attach or mark not needed before writing (assets_unattached), never dropped. Titles are never used to decide."""
    by_id = {n.local_id: n for n in tree.nodes}
    keep: set[str] = set()

    def keep_with_ancestors(node: WorkItemNode) -> None:
        current: WorkItemNode | None = node
        seen: set[str] = set()
        while current is not None and current.local_id not in seen:
            seen.add(current.local_id)
            keep.add(current.local_id)
            current = by_id.get(current.parent_local_id) if current.parent_local_id else None

    for node in tree.nodes:
        if node.type == WorkItemType.REQUIREMENT or node.mapping_artifact or is_rule_built(node.local_id):
            keep_with_ancestors(node)
        elif _OBLIGATION_WORDS.search(_TAGS.sub(" ", node.description or "")):
            keep_with_ancestors(node)
    left = [n for n in tree.nodes if n.local_id not in keep]
    if not left:
        return tree
    tree.nodes[:] = [n for n in tree.nodes if n.local_id in keep]

    # Their text: one left-out notice, as the legacy path reports a section with nothing to plan (proof checks read its block ids).
    context_blocks: dict[str, list[str]] = {}
    contract = ((doc.structure_reading or {}).get("contract") or {}) if doc is not None else {}
    for entry in contract.get("context", []):
        source = str(entry.get("source", ""))
        if entry.get("section") is not None and source.startswith("block:"):
            context_blocks.setdefault(_local_id(entry["section"]), []).append(source[len("block:") :])
    block_ids = sorted(
        {b for n in left for b in [n.source_ref.block_id, *context_blocks.get(n.local_id, [])] if b}
    )
    names = "; ".join(f'"{n.title}"' for n in left[:8]) + (f", and {len(left) - 8} more" if len(left) > 8 else "")
    tree.warnings.append(
        IntegrityWarning.make(
            WarningKind.FRONT_MATTER_LEFT_OUT,
            f"Left out, not made into items (no requirement in them; their text stays with the document): {names}.",
            detail={
                "blockIds": block_ids,
                "tableIds": [],
                "titleBlockId": None,
                "parts": [{"text": n.title, "page": n.source_ref.page} for n in left],
                "pages": sorted({n.source_ref.page for n in left if n.source_ref.page is not None}),
                "source": "projection",
            },
        )
    )

    # Their own text: kept as the document's context, but a reviewer decides before writing (obligation words cannot catch every
    # requirement: a value or limit stated without "shall"). A second notice counts the left-out sections that still hold text of
    # their own (the notice above has already named them); a section whose whole text is "None" / "N/A" / "Not applicable" holds nothing to decide.
    def own_text(node: WorkItemNode) -> str:
        text = node.description or ""
        for html in node.table_html.values():  # a table is decided as an asset (below), not here
            text = text.replace(html, " ")
        return " ".join(_TAGS.sub(" ", text).split())

    with_text = [
        n for n in left if (own := own_text(n)) and own != n.title and own.lower().rstrip(".") not in _NOTHING
    ]
    if with_text:
        own_blocks = sorted({b for n in with_text for b in context_blocks.get(n.local_id, [])})
        tree.warnings.append(
            IntegrityWarning.make(
                WarningKind.TEXT_UNACCOUNTED,
                f"{len(with_text)} of the left-out sections still hold text of their own. It is kept with the document "
                "but not written to Azure DevOps.",
                node_ids=[],
                detail={
                    "count": len(with_text),
                    "sections": [n.title for n in with_text],
                    "pages": sorted({n.source_ref.page for n in with_text if n.source_ref.page is not None}),
                    "blockIds": own_blocks,
                    "source": "projection",
                },
            )
        )

    # Their figures and tables: for the reviewer to decide, unless an item that stays carries them too.
    carried = {a for n in tree.nodes for a in [*n.figure_ids, *n.uncaptioned_figure_ids, *n.table_ids]}
    figures = {f.id: f for f in doc.figures} if doc is not None else {}
    tables = {t.id: t for t in doc.tables} if doc is not None else {}
    new_figures: list[str] = []
    new_tables: list[str] = []
    captioned: dict[str, bool] = {}
    table_html: dict[str, str] = {}
    holder: dict[str, str] = {}  # asset -> the title of the left-out item that holds it
    for node in left:
        for figure_id in [*node.figure_ids, *node.uncaptioned_figure_ids]:
            if figure_id not in carried and figure_id not in new_figures:
                new_figures.append(figure_id)
                holder[figure_id] = node.title
                captioned[figure_id] = figure_id in node.figure_ids
        for table_id in node.table_ids:
            if table_id not in carried and table_id not in new_tables:
                new_tables.append(table_id)
                holder[table_id] = node.title
                html = node.table_html.get(table_id) or (_render_table(tables[table_id], None) if table_id in tables else None)
                if html:
                    table_html[table_id] = html
    if not (new_figures or new_tables):
        return tree
    record = next((w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED), None)
    detail = dict(record.detail) if record is not None else {}
    detail["figure_ids"] = [*detail.get("figure_ids", []), *new_figures]
    detail["table_ids"] = [*detail.get("table_ids", []), *new_tables]
    detail["where"] = {**detail.get("where", {}), **{a: "container_left_out" for a in [*new_figures, *new_tables]}}
    detail["relevance"] = {
        **detail.get("relevance", {}),
        **{
            a: "decorative" if a in figures and figures[a].caption_status == "insignificant" and not figures[a].label else "uncertain"
            for a in [*new_figures, *new_tables]
        },
    }
    detail["figure_captioned"] = {**detail.get("figure_captioned", {}), **captioned}
    detail["table_html"] = {**detail.get("table_html", {}), **table_html}
    detail["table_captions"] = {**detail.get("table_captions", {}), **{t: tables[t].caption for t in new_tables if t in tables and tables[t].caption}}
    detail["asset_places"] = {
        **detail.get("asset_places", {}),
        **{f: _asset_place(figures.get(f), section=holder.get(f)) for f in new_figures},
        **{t: _asset_place(tables.get(t), section=holder.get(t)) for t in new_tables},
    }
    figures_n, tables_n = len(detail["figure_ids"]), len(detail["table_ids"])
    parts = ([f"{figures_n} figure{'s' if figures_n != 1 else ''}"] if figures_n else []) + (
        [f"{tables_n} table{'s' if tables_n != 1 else ''}"] if tables_n else []
    )
    replacement = IntegrityWarning.make(
        WarningKind.ASSETS_UNATTACHED,
        f"{' and '.join(parts)} of the document are not in any item written to Azure DevOps, so they are not attached to an item. They "
        "were kept: attach each one to the item it belongs to, or mark it not needed, before writing.",
        detail=detail,
    )
    tree.warnings = [w for w in tree.warnings if w is not record] + [replacement]
    return tree


def project_for_ado(tree: WorkItemTree, doc_title: str, doc: CanonicalDoc | None = None) -> WorkItemTree:
    """The configured hierarchy's needs (only Epics at the root; Epic -> Feature -> Requirement), applied by the existing rule, as on every
    other path. A node it adds is marked a mapping artifact; a node it moves keeps its canonical parent. Its identity is derived from its
    position (stable across uploads of the same document) by that same rule."""
    leave_out_ineligible(tree, doc)
    before = {n.local_id: n.parent_local_id for n in tree.nodes}
    # A type and parent the file states (explicit structure) are final, as on the legacy path (leveling.tree_rules.apply_tree_rules): the
    # ladder is completed around them, never by moving them; a stated structure the ladder does not allow stays as stated and is reported
    # (source_structure_violation).
    stated = {n.local_id for n in tree.nodes if is_rule_built(n.local_id)}
    scope = scope_with_ancestors([n for n in tree.nodes if n.local_id not in stated], tree.nodes) - stated if stated else None
    ensure_ladder(tree.nodes, doc_title, tree.warnings, scope=scope)
    for node in tree.nodes:
        if node.local_id not in before:
            node.mapping_artifact = True
            # Structure only, with no text of its own: no description, rather than its title again (owner finding 2026-12-13).
            if node.description == node.title:
                node.description = ""
        elif node.parent_local_id != before[node.local_id]:
            node.canonical_parent_local_id = before[node.local_id]
    return tree


# A section this service drafted and appended to a description (acceptance_criteria.py, business_impact.py): one flat
# <div data-r2a="..."> after a newline, the shape orchestrator description-html.ts lifts off.
_GENERATED_SECTION = re.compile(r'\n?<div data-r2a="[a-z-]+">[\s\S]*?</div>')


def _split_generated(text: str | None) -> tuple[str, list[str]]:
    """(the text without the drafted sections, the sections in order)."""
    if not text:
        return text or "", []
    sections = [m.group(0).lstrip("\n") for m in _GENERATED_SECTION.finditer(text)]
    return (_GENERATED_SECTION.sub("", text).rstrip() if sections else text), sections


_SYNTHETIC_SECTION_TITLE = re.compile(r"^Section\s+(\d+(?:\.\d+)*)$")


def name_synthetic_sections(tree: WorkItemTree, client: object | None, user_id: str | None = None, known: dict[str, str] | None = None) -> None:
    """In SURVEY mode, best-effort naming for synthetic dotted-section containers
    ('Section 4.1.3' -> 'Power Input') using the existing name_root_groups client. The section number is never part of a given
    name; a container left unnamed keeps 'Section 4.1.3', the only thing the file says about it.
    `known` (section number -> name) holds names already given when the file was studied: they are used as they are, and the model is
    asked only about the rest. Never modifies BASELINE trees or raises on LLM failure."""
    known = known or {}
    can_ask = client is not None and hasattr(client, "name_root_groups")
    if not known and not can_ask:
        return
    by_parent: dict[str, list[WorkItemNode]] = {}
    for node in tree.nodes:
        if node.parent_local_id:
            by_parent.setdefault(node.parent_local_id, []).append(node)

    def descendant_req_titles(local_id: str) -> list[str]:
        titles: list[str] = []
        stack = list(by_parent.get(local_id, []))
        while stack and len(titles) < 10:
            cur = stack.pop(0)
            if cur.type == WorkItemType.REQUIREMENT:
                titles.append(cur.title)
            else:
                stack.extend(by_parent.get(cur.local_id, []))
        return titles

    targets: dict[str, tuple[WorkItemNode, str]] = {}
    titles_by_group: dict[str, list[str]] = {}
    for node in tree.nodes:
        if node.type == WorkItemType.REQUIREMENT:
            continue
        match = _SYNTHETIC_SECTION_TITLE.match(node.title.strip())
        if not match:
            continue
        if name := known.get(match.group(1)):
            node.title = name
            continue
        if not can_ask:
            continue
        child_titles = descendant_req_titles(node.local_id)
        if not child_titles:
            continue
        targets[node.local_id] = (node, match.group(1))
        titles_by_group[node.local_id] = child_titles

    if not titles_by_group:
        return
    try:
        names = client.name_root_groups(titles_by_group, user_id=user_id)
    except Exception:  # noqa: BLE001 -- naming is best-effort enrichment
        return
    if not isinstance(names, dict):
        return
    for local_id, (node, prefix) in targets.items():
        label = names.get(local_id)
        if isinstance(label, str) and label.strip():
            cleaned = strip_own_number(label, prefix)
            if cleaned:
                node.title = cleaned


def finalize_canonical(tree: WorkItemTree, doc: CanonicalDoc) -> WorkItemTree:
    reading = doc.structure_reading or {}
    mode = tree.nodes[0].mode if tree.nodes else WorkItemMode.BASELINE
    original, _ = nodes_from_contract(reading["contract"], document_path=doc.document.path, doc_title=_doc_title(doc), mode=mode, sheets=_sheet_names(doc))
    # The document's own nodes exactly as canonical_tree builds them: a table-row requirement's description is its row's cells.
    _table_row_items(original, reading["contract"], doc)
    assets = attach_assets(original, reading["contract"], doc)
    nodes, reverted = restore_canonical(tree.nodes, snapshot_canonical(original))
    # Which figures and tables a node has is the reading's (containment), not enrichment's.
    by_original = {n.local_id: n for n in original}
    for node in nodes:
        if node.local_id in by_original:
            for name in _ASSET_FIELDS:
                setattr(node, name, list(getattr(by_original[node.local_id], name)))
            node.table_html = dict(by_original[node.local_id].table_html)
    # A canonical node a pass removed (an empty section, say) is put back from the reading itself: the requirement set and the
    # hierarchy are the document's, not enrichment's.
    present = {n.local_id for n in nodes}
    nodes += [n for n in original if n.local_id not in present]
    reverted = [r.replace("removed by enrichment", "removed by enrichment, put back") for r in reverted]
    tree.nodes[:] = nodes
    # A pass that built a new tree (With AI review) has dropped the tree-level pattern the customer links are read with: it is the reading's.
    code_rule = _customer_code_rule(doc)
    tree.customer_code_pattern = code_rule.pattern if code_rule is not None else None
    if reverted:
        tree.warnings.append(
            IntegrityWarning.make(
                WarningKind.CANONICAL_CHANGE_REVERTED,
                f"{len(reverted)} change(s) to the document's own reading were put back: enrichment may propose wording, never change a "
                "requirement's statement, Customer ID, parent or the set of requirements.",
                detail={"changes": reverted},
            )
        )
    for node in tree.nodes:
        source = by_original.get(node.local_id)
        if source is None:
            continue
        # The sections drafted after enrichment (proposed acceptance criteria, the business impact) are not a rewrite of the document's
        # text: they are lifted off before the comparison and kept on the written description, where the orchestrator separates each one
        # into its own review (owner finding 2026-12-15: the impact reached the rewrite suggestion as raw markup).
        node.description, generated = _split_generated(node.description)
        if node.description_suggestion:
            node.description_suggestion = _split_generated(node.description_suggestion)[0] or None
        if node.type == WorkItemType.REQUIREMENT and node.statement is not None and node.description != source.description:
            # The document's own description (the statement, its notes and trace, the tables that belong to it) is what is written
            # unless the reviewer accepts the rewrite (the existing suggestion flow). A rewrite of the statement keeps what follows the
            # statement, so accepting it never drops a note, a trace line or a table.
            proposal = node.description_suggestion or node.description
            tail = source.description[len(node.statement) :] if source.description.startswith(node.statement) else ""
            if tail.strip() and tail.strip() not in (proposal or ""):
                proposal = (proposal or "").rstrip() + tail
            node.description_suggestion = proposal
            node.description = source.description
        elif node.type != WorkItemType.REQUIREMENT:
            # A section keeps the document's own text as its description, empty when it has none; a summary enrichment wrote is proposed
            # instead, so accepting it is the reviewer's choice (owner finding 2026-12-13: never written unasked). Its tables stay in it.
            if source.description != source.title and node.description != source.description:
                node.description_suggestion = node.description_suggestion or node.description
                node.description = source.description
            for html in assets.rendered.get(node.local_id, []):
                if html not in (node.description or ""):
                    node.description = "\n\n".join([node.description or "", html]).strip()
        if generated:
            node.description = "\n".join([node.description, *generated]) if node.description else "\n".join(generated)
    tree.warnings = [w for w in tree.warnings if w.kind not in _STRUCTURE_PASS_KINDS]
    project_for_ado(tree, _doc_title(doc), doc)
    return tree
