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

from dataclasses import dataclass

from app.canonical.model import SourceRef
from app.leveling.tree_builder import _hash_identity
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


def _source_ref(refs: list[dict], document_path: str, section_path: list[str]) -> SourceRef:
    """The node's own position: from its first span to its last (a statement can continue across units or windows)."""
    first, last = refs[0], refs[-1]
    return SourceRef(
        document_path=document_path,
        start_offset=max(int(first["start"]), 0),
        end_offset=max(int(last["end"]), 0),
        page=first.get("page"),
        page_end=last.get("page"),
        section_path=list(section_path),
    )


def _requirement_title(requirement: dict) -> str:
    if requirement.get("customer_id"):
        return str(requirement["customer_id"])[:TITLE_MAX]
    words = (requirement.get("statement") or "").split()
    title = " ".join(words[:TITLE_WORDS]) + (" …" if len(words) > TITLE_WORDS else "")
    return title[:TITLE_MAX] or "Requirement"


def nodes_from_contract(
    contract: dict,
    *,
    document_path: str,
    doc_title: str,
    mode: WorkItemMode,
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

    for section in contract.get("sections", []):
        section_paths[section["key"]] = path_of(section["key"])
        ref = _source_ref([section["title_ref"]], document_path, section_paths[section["key"]][:-1])
        nodes.append(
            WorkItemNode(
                local_id=_local_id(section["key"]),
                type=WorkItemType.EPIC if section.get("parent") is None else WorkItemType.FEATURE,
                parent_local_id=_local_id(section["parent"]) if section.get("parent") else None,
                title=section["title"][:TITLE_MAX],
                description=section["title"],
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
        ref = _source_ref(refs, document_path, list(requirement.get("section_path") or []))
        statement = requirement.get("statement") or ""
        nodes.append(
            WorkItemNode(
                local_id=_local_id(requirement["key"]),
                type=WorkItemType.REQUIREMENT,
                parent_local_id=_local_id(requirement["parent"]) if requirement.get("parent") else None,
                title=_requirement_title(requirement),
                description=statement,
                statement=statement,
                statement_notes=[n["text"] for n in requirement.get("notes") or []],
                trace_refs=[t["text"] for t in requirement.get("trace") or []],
                customer_id=requirement.get("customer_id"),
                source_ref=ref,
                identity_hash=_hash_identity(statement, ref),
                mode=mode,
                verbatim=True,
            )
        )
    blocking = [f for f in contract.get("findings", []) if f.get("blocks_write")]
    if blocking:
        warnings.append(
            IntegrityWarning.make(
                WarningKind.REQUIREMENTS_NOT_ITEMS,
                f"{len(blocking)} line(s) open with one of the document's own requirement codes but were not read as requirements. "
                "Confirm them before writing.",
                detail={"units": [f.get("unit") for f in blocking], "source": "structure_engine"},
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


def snapshot_canonical(nodes: list[WorkItemNode]) -> dict[str, _Protected]:
    """What enrichment may not change, per node, taken right after nodes_from_contract."""
    return {n.local_id: _Protected(n.type, n.parent_local_id, n.statement, n.customer_id) for n in nodes}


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
        for field in ("type", "parent_local_id", "statement", "customer_id"):
            if getattr(node, field) != getattr(original, field):
                reverted.append(f"{node.local_id}: {field} changed by enrichment, restored")
                setattr(node, field, getattr(original, field))
        kept.append(node)
    present = {n.local_id for n in kept}
    reverted += [f"{local_id}: removed by enrichment" for local_id in snapshot if local_id not in present]
    return kept, reverted
