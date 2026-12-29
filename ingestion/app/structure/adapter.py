"""The canonical reading (Structure.contract(), see CONTRACT.md) as work items: deterministic, no model, no second builder.

    nodes_from_contract(contract, ...)   sections -> Epic (top level) / Feature (nested); requirements -> Requirement, under their
                                         section or the requirement they refine; exactly the document's own hierarchy
    snapshot_canonical / restore_canonical
                                         what enrichment (titles, rewrites, scores, links) may not change: the requirement set, each
                                         statement, Customer ID, parent and type. A change is put back and reported, never kept silently.

The same contract gives the same nodes in Standard and AI Review: only `mode` differs. The engine stays inactive; nothing calls this
module on a production path yet.
"""

from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass

from app.canonical.model import SourceRef
from app.leveling.tree_builder import _hash_identity, _hash_identity_for_synthesized_node
from app.workitem.model import (
    IntegrityWarning,
    WarningKind,
    WorkItemMode,
    WorkItemNode,
    WorkItemType,
)

# A requirement's title before enrichment: its Customer ID, else the first words of its statement, verbatim (never invented).
TITLE_WORDS = 12
TITLE_MAX = 255


def _local_id(key: str) -> str:
    return "c_" + "".join(ch if ch.isalnum() else "_" for ch in key)


def _block_of(ref: dict) -> str | None:
    source = str(ref.get("source", ""))
    return source[len("block:") :] if source.startswith("block:") else None


def _source_ref(refs: list[dict], document_path: str, section_path: list[str], held: list[dict] | None = None) -> SourceRef:
    """The node's own position: from its first span to its last (a statement can continue across units or windows). The blocks it holds
    run from its first block to the last block of `held` (its statement, notes and trace: all written in its description), so the
    document's blocks can be traced to the item that writes them (leveling.tree_proof)."""
    first, last = refs[0], refs[-1]
    blocks = [b for b in map(_block_of, held or refs) if b is not None]
    return SourceRef(
        document_path=document_path,
        start_offset=max(int(first["start"]), 0),
        end_offset=max(int(last["end"]), 0),
        page=first.get("page"),
        page_end=last.get("page"),
        section_path=list(section_path),
        block_id=_block_of(first) or (blocks[0] if blocks else None),
        last_block_id=blocks[-1] if blocks else None,
    )


_LEADING_SEPARATORS = " \t:–—-.)]|"


def _after_leading_code(text: str, code: str) -> str | None:
    """What follows the Customer ID printed at the front of `text`, the ID's own emphasis included ("**PWR-01** The unit ..." in a
    Markdown list, owner run 2026-12-14 on the real model), or None when `text` does not start with it."""
    match = re.match(rf"\s*(\*\*|__|\*|_)?{re.escape(code)}(?:\1)?", text) if code else None
    return text[match.end() :] if match else None


def without_customer_id(statement: str, code: str | None) -> str:
    """`statement` without the Customer ID printed at its front and the separator after it ("004.2-01 | ...", "REQ-01: ..."): the ID has
    its own field (owner finding 2026-12-13). A statement that does not start with its ID, or is nothing but the ID, is kept as it is."""
    text = statement.strip()
    after = _after_leading_code(text, code) if code else None
    if after is not None:
        rest = after.lstrip(_LEADING_SEPARATORS)
        return rest or text
    return statement


def _requirement_title(requirement: dict) -> str:
    """The title before enrichment (owner rule: a title is never the bare code). A title the file states (explicit structure) is kept as
    stated; otherwise the statement's first sentence, verbatim, without the Customer ID printed at its front (the code stays in its own
    field). Deterministic: no model call."""
    from app.distillation.title import extract_baseline_title, shortened_title

    if requirement.get("title"):
        return shortened_title(str(requirement["title"]))
    statement = " ".join((requirement.get("statement") or "").split())
    code = requirement.get("customer_id")
    after = _after_leading_code(statement, code) if code else None
    if after is not None:
        rest = after.lstrip(_LEADING_SEPARATORS)
        statement = rest or statement
    title = extract_baseline_title(statement) if statement else ""
    return title[:TITLE_MAX] or "Requirement"


def written_description(requirement: dict) -> str:
    """What is written as the requirement's description: the description the file states (explicit structure), or the verbatim statement
    without the Customer ID printed at its front, followed by its notes and its trace lines, each set apart by a blank line (owner
    decision: trace stays in the description, set apart).
    The statement itself stays in its own field, unchanged."""
    if requirement.get("origin") == "explicit":
        return str(requirement.get("description") or "")  # the file's own description; none stays empty, never a title echo
    parts = [without_customer_id(requirement.get("statement") or "", requirement.get("customer_id"))]
    parts += [n["text"].strip() for n in requirement.get("notes") or [] if n.get("text", "").strip()]
    trace = [t["text"].strip() for t in requirement.get("trace") or [] if t.get("text", "").strip()]
    if trace:
        parts.append("\n".join(trace))
    return "\n\n".join(p for p in parts if p)


_SECTION_TYPES = {"Epic": WorkItemType.EPIC, "Feature": WorkItemType.FEATURE}
# A reader's placeholder lines are not the document's text: a figure's line (the figure is attached as itself) and a note on content the
# reader could not extract (reported as a warning).
_PLACEHOLDER = ("[FIGURE:", "[UNSUPPORTED:")


def section_context(contract: dict) -> dict[str, str]:
    """Each section's own paragraphs (the context the reading gave it), as written in its description: text blocks only, in reading order,
    each set apart by a blank line. Table rows are not here: a table that belongs to a section is written as the table itself."""
    out: dict[str, list[str]] = {}
    for entry in contract.get("context", []):
        text = (entry.get("text") or "").strip()
        if entry.get("section") is None or not str(entry.get("source", "")).startswith("block:") or not text or text.startswith(_PLACEHOLDER):
            continue
        out.setdefault(entry["section"], []).append(text)
    return {key: "\n\n".join(texts) for key, texts in out.items()}


# A heading number at a section title's front: "4", "4.2", "4.10.", "A.1", then the name (a word of two or more characters, so "12 V Power
# Rail" is not read as section 12). Parts of one to three digits: "2026 Upgrade Programme" starts with a year, not a section number.
_HEADING_NUMBER = re.compile(r"^\s*(?:[A-Z]\.)?\d{1,3}(?:\.\d{1,3})*\.?[ \t]+(?=\S{2})")


def without_heading_number(title: str) -> str:
    """A section's title without the heading number printed at its front (owner finding 2026-12-13): the number orders the document, it
    is not the name. It stays in the section path. A title that is nothing but a number is kept."""
    return _HEADING_NUMBER.sub("", title, count=1).strip() or title


def _section_title(title: str) -> str:
    from app.distillation.title import shortened_title

    return shortened_title(without_heading_number(title), TITLE_MAX)


def _disambiguate_positions(nodes: list[WorkItemNode], first_unit: dict[str, str]) -> None:
    """Gives every node a position identity of its own (owner acceptance run 2026-12-14, customer-shaped DOCX: six pairs of items shared
    one, and a write retried after an interruption took one requirement for another and never created it). A span's offsets count from
    the start of its own unit, so two items at the same offsets of different paragraphs or table rows (two headings of one length, two
    rows' statements of one length) hashed alike. Only the nodes that share a hash get their unit added; every other node keeps the hash
    it always had, so items written before still match on a re-upload, as the row reader does for its own repeats (id_disambiguator)."""
    counts = Counter(node.identity_hash for node in nodes if node.identity_hash)
    for node in nodes:
        if node.identity_hash and counts[node.identity_hash] > 1:
            node.identity_hash = _hash_identity_for_synthesized_node(f"unit:{first_unit.get(node.local_id, '')}", node.source_ref)


def _at_row(ref: SourceRef, source: str, sheets: dict[str, str]) -> SourceRef:
    """`ref` with the sheet and row of a node read from a spreadsheet row ("table:<id>:row:<n>"), numbered as Excel does."""
    table_id, marker, row = source.removeprefix("table:").rpartition(":row:")
    if not marker or table_id not in sheets:
        return ref
    return ref.model_copy(update={"sheet": sheets[table_id], "row": int(row) + 1})


def nodes_from_contract(
    contract: dict,
    *,
    document_path: str,
    doc_title: str,
    mode: WorkItemMode,
    sheets: dict[str, str] | None = None,
) -> tuple[list[WorkItemNode], list[IntegrityWarning]]:
    """Work items for one canonical reading. Sections keep their verbatim titles; a requirement's description is its verbatim
    statement, its notes and trace references stay in their own fields, and its Customer ID is the one printed in the document (or
    none). The document's own findings become integrity warnings (a coded line that is not a requirement blocks the write)."""
    warnings: list[IntegrityWarning] = []
    nodes: list[WorkItemNode] = []
    sections = {s["key"]: s for s in contract.get("sections", [])}
    section_paths: dict[str, list[str]] = {}

    def path_of(key: str | None) -> list[str]:
        out: list[str] = []
        while key is not None and key in sections:
            out.insert(0, sections[key]["title"])
            key = sections[key].get("parent")
        return out

    context = section_context(contract)
    first_unit: dict[str, str] = {}  # local id -> the unit its position starts in (block or table row), to tell colliding positions apart
    for section in contract.get("sections", []):
        first_unit[_local_id(section["key"])] = str(section["title_ref"].get("source", ""))
        section_paths[section["key"]] = path_of(section["key"])
        ref = _source_ref([section["title_ref"]], document_path, section_paths[section["key"]][:-1])
        stated_type = _SECTION_TYPES.get(section.get("type") or "")
        nodes.append(
            WorkItemNode(
                local_id=_local_id(section["key"]),
                # The type the file states (explicit structure: an Epic under an Epic stays an Epic); otherwise by depth.
                type=stated_type or (WorkItemType.EPIC if section.get("parent") is None else WorkItemType.FEATURE),
                parent_local_id=_local_id(section["parent"]) if section.get("parent") else None,
                title=_section_title(section["title"]),
                source_title=section["title"] if stated_type else None,
                # The file's description (explicit structure), else the section's own text in the document (an introduction, a scope
                # statement), as the legacy path wrote it; a section with no text of its own has none (owner finding 2026-12-13: its title
                # repeated as its description).
                description=section["description"] if "description" in section else context.get(section["key"]) or "",
                file_tags=list(section.get("tags") or []),
                type_stated=stated_type is not None,
                source_ref=ref,
                identity_hash=_hash_identity(section["title"], ref),
                mode=mode,
                verbatim=True,
            )
        )
    for requirement in contract.get("requirements", []):
        refs = requirement.get("statement_refs") or ([requirement["customer_id_ref"]] if requirement.get("customer_id_ref") else [])
        if not refs:
            continue  # the engine never builds one; a requirement with no position cannot be written or identified
        held = [*(requirement.get("statement_refs") or []), *(requirement.get("notes") or []), *(requirement.get("trace") or [])]
        ref = _source_ref(refs, document_path, list(requirement.get("section_path") or []), held or None)
        first_unit[_local_id(requirement["key"])] = str(refs[0].get("source", ""))
        ref = _at_row(ref, first_unit[_local_id(requirement["key"])], sheets or {})
        statement = requirement.get("statement") or ""
        nodes.append(
            WorkItemNode(
                local_id=_local_id(requirement["key"]),
                type=WorkItemType.REQUIREMENT,
                parent_local_id=_local_id(requirement["parent"]) if requirement.get("parent") else None,
                title=_requirement_title(requirement),
                source_title=requirement.get("title"),
                description=written_description(requirement),
                statement=statement,
                file_tags=list(requirement.get("tags") or []),
                requirement_type=requirement.get("requirement_type"),
                type_stated=requirement.get("origin") == "explicit",
                statement_notes=[n["text"] for n in requirement.get("notes") or []],
                trace_refs=[t["text"] for t in requirement.get("trace") or []],
                customer_id=requirement.get("customer_id"),
                source_ref=ref,
                identity_hash=_hash_identity(statement, ref),
                mode=mode,
                verbatim=True,
            )
        )
    _disambiguate_positions(nodes, first_unit)
    # Everything after this, restore_canonical first, looks an item up by its ID: two under one ID would be mixed into each other.
    if len({n.local_id for n in nodes}) != len(nodes):
        raise ValueError("The document could not be read reliably: two items share one internal ID. Run the job again.")
    # What the code that read a stated structure reported (rows not imported, a nesting the ladder does not allow), as it reported it.
    warnings += [IntegrityWarning.model_validate(notice) for notice in contract.get("notices") or []]
    blocking = [f for f in contract.get("findings", []) if f.get("blocks_write")]
    if blocking:
        warnings.append(
            IntegrityWarning.make(
                WarningKind.REQUIREMENTS_NOT_ITEMS,
                f"{len(blocking)} line(s) open with one of the document's own requirement codes but were not read as requirements. "
                "Check them against the document.",
                detail={"units": [f.get("unit") for f in blocking], "source": "structure_engine"},
            )
        )
    beside = [f.get("unit") for f in contract.get("findings", []) if f.get("code") == "line_beside_requirement"]
    if beside:
        warnings.append(
            IntegrityWarning.make(
                WarningKind.LINES_BESIDE_REQUIREMENTS,
                f"{len(beside)} list or reference line(s) directly under a requirement were not attached to it.",
                detail={"units": beside, "source": "structure_engine"},
            )
        )
    # The canonical nodes reflect the document exactly: no node is inserted here. What the Azure DevOps hierarchy needs beyond it (a
    # bridge Feature) is added only by the projection (app.structure.integration.project_for_ado), marked as a mapping artifact.
    return nodes, warnings


@dataclass(frozen=True)
class _Protected:
    type: WorkItemType
    parent_local_id: str | None
    statement: str | None
    customer_id: str | None
    customer_codes: tuple[str, ...] | None = None


def snapshot_canonical(nodes: list[WorkItemNode]) -> dict[str, _Protected]:
    """What enrichment may not change, per node, taken right after nodes_from_contract."""
    return {n.local_id: _Protected(n.type, n.parent_local_id, n.statement, n.customer_id, None if n.customer_codes is None else tuple(n.customer_codes)) for n in nodes}


def restore_canonical(nodes: list[WorkItemNode], snapshot: dict[str, _Protected]) -> tuple[list[WorkItemNode], list[str]]:
    """Puts back what enrichment changed in the canonical reading and says what it was. A node enrichment added is removed; one it
    removed cannot be restored from the snapshot alone, so it is reported (the caller keeps the canonical nodes and fails the step).
    Titles, the description (a proposal), tags and scores are enrichment's to change."""
    reverted: list[str] = []
    kept: list[WorkItemNode] = []
    for node in nodes:
        original = snapshot.get(node.local_id)
        if original is None:
            reverted.append(f"{node.local_id}: added by enrichment, removed")
            continue
        for field in ("type", "parent_local_id", "statement", "customer_id", "customer_codes"):
            now, was = getattr(node, field), getattr(original, field)
            if (tuple(now) if field == "customer_codes" and now is not None else now) != was:
                reverted.append(f"{node.local_id}: {field} changed by enrichment, restored")
                setattr(node, field, list(was) if field == "customer_codes" and was is not None else was)
        kept.append(node)
    present = {n.local_id for n in kept}
    reverted += [f"{local_id}: removed by enrichment" for local_id in snapshot if local_id not in present]
    return kept, reverted
