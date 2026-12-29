"""Proof checks: a tree that contradicts the document it was built from is flagged, whatever built it, never shipped silently.

Each check but the last compares the tree with the document by source position: the blocks of the document each item holds, from its own block to
the last block folded into it (SourceRef.last_block_id). Never by description text, which SURVEY and distillation rewrite. Deterministic,
no model, O(blocks + items).

- requirement_holds_others: a Requirement holds a paragraph that opens with another of the document's requirement codes.
- item_crosses_heading: an item holds a heading of the document that is not its own.
- text_unaccounted: a body paragraph is in no item and was not reported as left out (front_matter_left_out).
- oversized_requirement: a Requirement's description is more than OVERSIZE_FACTOR times the median requirement's and states several
  obligations.

Run at the /level exit with the requirement-coverage check (main._check_requirement_coverage), so both modes and every builder are covered."""

from __future__ import annotations

import re
from statistics import median

from app.canonical.model import Block, BlockKind, CanonicalDoc, SourceRef
from app.leveling.document_grammar import document_code_shape
from app.workitem.model import (
    IntegrityWarning,
    WarningKind,
    WorkItemNode,
    WorkItemTree,
    WorkItemType,
)

PROOF_KINDS = (
    WarningKind.REQUIREMENT_HOLDS_OTHERS,
    WarningKind.ITEM_CROSSES_HEADING,
    WarningKind.TEXT_UNACCOUNTED,
    WarningKind.OVERSIZED_REQUIREMENT,
)
OVERSIZE_FACTOR = 5
MIN_OBLIGATIONS = 2
# Fewer requirements than this give no meaningful median.
MIN_REQUIREMENTS_FOR_MEDIAN = 5
_BODY = frozenset({BlockKind.PARAGRAPH, BlockKind.LIST_ITEM, BlockKind.NOTE, BlockKind.OPEN_TBD})
_OBLIGATION = re.compile(r"\b(shall|must)\b", re.IGNORECASE)
_NAMED = 12


def _key(ref: SourceRef) -> tuple[int | None, int, int]:
    return (ref.page, ref.start_offset, ref.end_offset)


def item_spans(doc: CanonicalDoc, nodes: list[WorkItemNode]) -> dict[str, range]:
    """Each node's blocks, as indexes into doc.blocks: from the block it was made from to the last block folded into it. A node made from
    no block (a table row, a title written from the filename) holds the blocks folded into it after its own position, or none."""
    index_of_id = {b.id: i for i, b in enumerate(doc.blocks)}
    index_of_ref: dict[tuple, int] = {}
    for i, block in enumerate(doc.blocks):
        index_of_ref.setdefault(_key(block.source_ref), i)
    spans: dict[str, range] = {}
    for node in nodes:
        ref = node.source_ref
        start = index_of_id.get(ref.block_id) if ref.block_id else index_of_ref.get(_key(ref))
        end = index_of_id.get(ref.last_block_id) if ref.last_block_id else start
        if start is None and end is not None:
            # Made from a table (no block of its own): it holds the blocks folded into it, back to the one after its table.
            start = end
            while start > 0 and _before(doc.blocks[start - 1].source_ref, ref) is False:
                start -= 1
        spans[node.local_id] = (
            range(start, end + 1)
            if start is not None and end is not None and end >= start
            else range(0)
        )
    return spans


def _before(block_ref: SourceRef, ref: SourceRef) -> bool:
    """Whether the block comes before the position `ref` names (same page numbering as the loader's)."""
    return ((block_ref.page or 0), block_ref.start_offset) < ((ref.page or 0), ref.start_offset)


def proof_warnings(
    doc: CanonicalDoc, tree: WorkItemTree, rulebook: object | None = None
) -> list[IntegrityWarning]:
    """The proof warnings for `tree` built from `doc`, in PROOF_KINDS order; [] for a tree that agrees with its document."""
    if not doc.blocks:
        return []
    spans = item_spans(doc, tree.nodes)
    own = {n.local_id: spans[n.local_id].start if spans[n.local_id] else None for n in tree.nodes}
    requirements = [
        n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT and spans[n.local_id]
    ]
    found = [
        _holds_others(doc, requirements, spans, own, rulebook),
        _crosses_heading(doc, tree.nodes, spans, own),
        *_unaccounted(doc, tree, spans),
        _oversized(doc, requirements, spans),
    ]
    return [w for w in found if w is not None]


def _holds_others(doc, requirements, spans, own, rulebook) -> IntegrityWarning | None:  # noqa: ANN001
    shape = document_code_shape(doc, rulebook)
    if shape is None:
        return None
    held: dict[str, list[str]] = {}
    for node in requirements:
        for i in spans[node.local_id]:
            block = doc.blocks[i]
            if i == own[node.local_id] or block.kind not in _BODY:
                continue
            lead = shape.leading(block.text)
            if lead is not None and lead[0] != node.customer_id:
                held.setdefault(node.local_id, []).append(lead[0])
    if not held:
        return None
    codes = [c for cs in held.values() for c in cs]
    names = ", ".join(codes[:_NAMED]) + (" ..." if len(codes) > _NAMED else "")
    return IntegrityWarning.make(
        WarningKind.REQUIREMENT_HOLDS_OTHERS,
        f"{len(held)} Requirement item(s) hold {len(codes)} other requirement(s) the document numbers with its own code: {names}. Each of "
        "those requirements should be an item of its own.",
        node_ids=list(held),
        detail={"codes": codes, "byItem": held, "codeShape": shape.shape},
    )


def _crosses_heading(doc, nodes, spans, own) -> IntegrityWarning | None:  # noqa: ANN001
    crossed: dict[str, int] = {}
    for node in nodes:
        count = sum(
            1
            for i in spans[node.local_id]
            if i != own[node.local_id] and doc.blocks[i].kind == BlockKind.HEADING
        )
        if count:
            crossed[node.local_id] = count
    if not crossed:
        return None
    total = sum(crossed.values())
    return IntegrityWarning.make(
        WarningKind.ITEM_CROSSES_HEADING,
        f"{len(crossed)} item(s) run on over {total} heading(s) of the document that are not their own: the text after each heading "
        "belongs to that heading's own item.",
        node_ids=list(crossed),
        detail={"headings": total, "byItem": crossed},
    )


def _unaccounted(
    doc: CanonicalDoc, tree: WorkItemTree, spans: dict[str, range]
) -> list[IntegrityWarning]:
    held = (
        {i for span in spans.values() for i in span}
        | _left_out(doc, tree)
        | _section_context(doc)
        | _requirement_lines(doc)
    )
    missing = [
        b for i, b in enumerate(doc.blocks) if b.kind in _BODY and b.text.strip() and i not in held
    ]
    # A canonical reading keeps the document's text outside every section as its context (front matter), never as an item. A paragraph
    # of it that states an obligation may be a requirement the reading missed: each is its own record, decided on its own, so it is
    # never waved through with the rest.
    obligations = [b for b in missing if doc.structure_reading and _OBLIGATION.search(b.text)]
    warnings = [
        IntegrityWarning.make(
            WarningKind.OBLIGATION_UNACCOUNTED,
            f"A paragraph that states an obligation is in no item{f' (page {b.source_ref.page})' if b.source_ref.page else ''}: "
            f"\"{' '.join(b.text.split())[:200]}\". If it is a requirement, read the file again or add it.",
            node_ids=[],
            detail={"blockIds": [b.id], "page": b.source_ref.page},
        )
        for b in obligations
    ]
    # The cover and contents pages are never items and are not counted (owner, 2026-12-28); an obligation among them was asked about above.
    front = {doc.blocks[i].id for i in _front_matter(doc)}
    missing = [b for b in missing if b not in obligations and b.id not in front]
    if not missing:
        return warnings
    pages = sorted({b.source_ref.page for b in missing if b.source_ref.page is not None})
    where = (
        f" (page{'s' if len(pages) > 1 else ''} {', '.join(map(str, pages[:_NAMED]))}{' ...' if len(pages) > _NAMED else ''})"
        if pages
        else ""
    )
    return [
        *warnings,
        IntegrityWarning.make(
            WarningKind.TEXT_UNACCOUNTED,
            f"{len(missing)} paragraph(s) of the document are in no item and were not reported as left out{where}. Their text would not "
            "be written.",
            node_ids=[],
            detail={"count": len(missing), "pages": pages, "blockIds": [b.id for b in missing]},
        ),
    ]


def _left_out(doc: CanonicalDoc, tree: WorkItemTree) -> set[int]:
    """The blocks the tree reports as left out (those named by id, and the section under each left-out part's heading), and the sections
    it reports as kept in a parent's description (informational_section_folded): that text is in an item, not where its heading is."""
    index_of_id = {b.id: i for i, b in enumerate(doc.blocks)}
    out: set[int] = set()
    for warning in tree.warnings:
        detail = warning.detail or {}
        if warning.kind == WarningKind.FRONT_MATTER_LEFT_OUT:
            out |= {index_of_id[i] for i in detail.get("blockIds", []) if i in index_of_id}
            for part in detail.get("parts", []):
                out |= _section_of(doc, part.get("text", ""), part.get("page"))
        elif warning.kind == WarningKind.INFORMATIONAL_SECTION_FOLDED:
            for title in detail.get("sections", []):
                out |= _section_of(doc, title, None)
    return out


def _section_context(doc: CanonicalDoc) -> set[int]:
    """The blocks a canonical reading gives a section as its own text (CanonicalDoc.structure_reading): they are written in that section's
    description (app.structure.adapter.section_context), so they are in an item."""
    contract = (doc.structure_reading or {}).get("contract") or {}
    index_of_id = {b.id: i for i, b in enumerate(doc.blocks)}
    return {
        index_of_id[entry["source"][len("block:") :]]
        for entry in contract.get("context", [])
        if entry.get("section") is not None
        and str(entry.get("source", "")).startswith("block:")
        and entry["source"][len("block:") :] in index_of_id
    }


def _ref_blocks(doc: CanonicalDoc, refs: list[dict]) -> set[int]:
    index_of_id = {b.id: i for i, b in enumerate(doc.blocks)}
    named = (str(ref.get("source", "")) for ref in refs if ref)
    return {index_of_id[s[len("block:") :]] for s in named if s.startswith("block:") and s[len("block:") :] in index_of_id}


def _requirement_lines(doc: CanonicalDoc) -> set[int]:
    """The blocks a canonical reading gives a requirement as its statement, notes or trace: written in that item's description, even
    where they are printed outside the item's own run of blocks."""
    contract = (doc.structure_reading or {}).get("contract") or {}
    refs = [ref for r in contract.get("requirements", []) for field in ("statement_refs", "notes", "trace") for ref in r.get(field) or []]
    return _ref_blocks(doc, refs)


def _front_matter(doc: CanonicalDoc) -> set[int]:
    """The blocks before the first section's heading that a canonical reading recorded as outside every section (left out, or the
    document's own context): the cover and contents pages. Empty when the reading has no section heading."""
    contract = (doc.structure_reading or {}).get("contract") or {}
    titles = _ref_blocks(doc, [s.get("title_ref") for s in contract.get("sections", [])])
    if not titles:
        return set()
    outside = [c for c in contract.get("context", []) if c.get("section") is None] + list(contract.get("left_out", []))
    return {i for i in _ref_blocks(doc, outside) if i < min(titles)}


def _norm(text: str) -> str:
    return " ".join(text.split()).casefold()


def _section_of(doc: CanonicalDoc, text: str, page: int | None) -> set[int]:
    """The blocks of the section headed by the heading a left-out part names (by its text, on its page): the heading and what follows
    it up to the next heading of the same or a higher level."""
    want = _norm(text.removesuffix(" (table)"))
    if not want:
        return set()
    for i, block in enumerate(doc.blocks):
        if block.kind != BlockKind.HEADING or not _names(_norm(block.text), want):
            continue
        if page is not None and block.source_ref.page not in (None, page):
            continue
        return {i, *_under(doc.blocks, i)}
    return set()


def _names(heading: str, want: str) -> bool:
    """Whether a heading is the one a part names: its text as printed (cut to a length), or its title without its number."""
    return heading.startswith(want) or heading.split(" ", 1)[-1] == want


def _under(blocks: list[Block], i: int) -> range:
    level = blocks[i].heading_level or 1
    end = i + 1
    while end < len(blocks) and not (
        blocks[end].kind == BlockKind.HEADING and (blocks[end].heading_level or 1) <= level
    ):
        end += 1
    return range(i + 1, end)


def _oversized(
    doc: CanonicalDoc, requirements: list[WorkItemNode], spans: dict[str, range]
) -> IntegrityWarning | None:
    """Measured on what a reviewer gets, the item's description (a table folded into it has no block position to measure by); a long
    requirement that states one obligation (a table of values) is not flagged."""
    if len(requirements) < MIN_REQUIREMENTS_FOR_MEDIAN:
        return None
    size = {n.local_id: len(n.description) for n in requirements}
    typical = median(size.values())
    big = [
        n.local_id
        for n in requirements
        if size[n.local_id] > OVERSIZE_FACTOR * typical
        and len(_OBLIGATION.findall(n.description)) >= MIN_OBLIGATIONS
    ]
    if not big:
        return None
    return IntegrityWarning.make(
        WarningKind.OVERSIZED_REQUIREMENT,
        f"{len(big)} Requirement item(s) hold more than {OVERSIZE_FACTOR} times the text of the document's typical requirement and state "
        "several obligations: each may hold several requirements.",
        node_ids=big,
        detail={"lengths": {i: size[i] for i in big}, "median": typical},
    )
