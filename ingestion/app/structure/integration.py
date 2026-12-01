"""Candidate C in the job pipeline (inactive unless settings.structure_engine == "candidate_c" and a reading was claimed).

    canonical_tree(doc, mode)        the nodes of the reading the job claimed (CanonicalDoc.structure_reading), exactly the document's
                                     hierarchy; both modes get the same nodes; figures and tables attached by containment (attach_assets)
    finalize_canonical(tree, doc)    after enrichment: what enrichment changed in the canonical reading is put back (reported); a changed
                                     description becomes the reviewer's suggestion and the description is the original statement again
                                     (only an accepted rewrite is ever written); the Azure DevOps projection adds the bridge Features the
                                     hierarchy needs, marked as generated; a reading by an unqualified model waits for a person's
                                     confirmation before writing

No model call and no second builder here: the reading was made once, in the wizard, and the job never reads the file's structure again.
"""

from __future__ import annotations

from app.canonical.model import CanonicalDoc
from app.config import settings
from app.leveling.hierarchy_rules import ensure_ladder
from app.leveling.tree_builder import _figure_line, figure_id_by_block_id
from app.structure.adapter import (
    _local_id,
    nodes_from_contract,
    restore_canonical,
    snapshot_canonical,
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


def _doc_title(doc: CanonicalDoc) -> str:
    from app.leveling.tree_builder import _derive_doc_title

    return _derive_doc_title(doc)


def _refs_by_node(contract: dict) -> dict[str, list[dict]]:
    """Each canonical node's own spans: a requirement's Customer ID, statement, notes and trace; a section's title and the context
    the reading gave that section. Document-level context and left-out units belong to no node."""
    refs: dict[str, list[dict]] = {}
    for section in contract.get("sections", []):
        refs.setdefault(_local_id(section["key"]), []).append(section["title_ref"])
    for entry in contract.get("context", []):
        if entry.get("section") is not None:
            refs.setdefault(_local_id(entry["section"]), []).append(entry)
    for requirement in contract.get("requirements", []):
        own = [requirement["customer_id_ref"]] if requirement.get("customer_id_ref") else []
        own += [*(requirement.get("statement_refs") or []), *(requirement.get("notes") or []), *(requirement.get("trace") or [])]
        refs.setdefault(_local_id(requirement["key"]), []).extend(own)
    return refs


def _table_of(source: str) -> str | None:
    # "table:<table id>:row:<n>"
    if not source.startswith("table:") or ":row:" not in source:
        return None
    return source[len("table:") : source.rindex(":row:")]


def attach_assets(nodes: list[WorkItemNode], contract: dict, doc: CanonicalDoc) -> IntegrityWarning | None:
    """Figures and tables on the canonical nodes, by containment only: a figure's block or a table's row inside a node's own spans is
    that node's, through the existing fields (figure_ids for a captioned figure, uncaptioned_figure_ids and insignificant_figure_ids
    otherwise, table_ids), so write-back, previews and attachments work as on every other path. A figure or table no node contains is
    never attached by nearness and never dropped: it is listed in one review notice (assets_unattached), with where it was."""
    figure_of_block = figure_id_by_block_id(doc)
    blocks = {b.id: b for b in doc.blocks}
    figures = {f.id: f for f in doc.figures}
    by_id = {n.local_id: n for n in nodes}
    attached: set[str] = set()
    for local_id, refs in _refs_by_node(contract).items():
        node = by_id.get(local_id)
        if node is None:
            continue
        for ref in refs:
            source = ref.get("source") or ""
            table_id = _table_of(source)
            if table_id is not None:
                if table_id not in node.table_ids:
                    node.table_ids.append(table_id)
                attached.add(table_id)
                continue
            block_id = source[len("block:") :] if source.startswith("block:") else None
            figure_id = figure_of_block.get(block_id) if block_id else None
            if figure_id is None:
                continue
            attached.add(figure_id)
            if _figure_line(blocks[block_id]) is not None:
                if figure_id not in node.figure_ids:
                    node.figure_ids.append(figure_id)
            elif figure_id not in node.uncaptioned_figure_ids:
                node.uncaptioned_figure_ids.append(figure_id)
                figure = figures.get(figure_id)
                if figure is not None and figure.caption_status == "insignificant":
                    node.insignificant_figure_ids.append(figure_id)

    where: dict[str, str] = {}
    block_of_figure = {figure_id: block_id for block_id, figure_id in figure_of_block.items()}
    for label, entries in (("left_out", contract.get("left_out", [])), ("document_context", [c for c in contract.get("context", []) if c.get("section") is None])):
        for entry in entries:
            source = entry.get("source") or ""
            key = _table_of(source) or figure_of_block.get(source[len("block:") :] if source.startswith("block:") else "")
            if key:
                where.setdefault(key, label)
    figure_ids = [f.id for f in doc.figures if f.id not in attached]
    table_ids = [t.id for t in doc.tables if t.id not in attached]
    if not figure_ids and not table_ids:
        return None
    reasons = {asset_id: where.get(asset_id, "not_in_reading") for asset_id in [*figure_ids, *table_ids]}
    parts = [f"{len(figure_ids)} figure{'s' if len(figure_ids) != 1 else ''}"] if figure_ids else []
    parts += [f"{len(table_ids)} table{'s' if len(table_ids) != 1 else ''}"] if table_ids else []
    return IntegrityWarning.make(
        WarningKind.ASSETS_UNATTACHED,
        f"{' and '.join(parts)} of the document are not inside any requirement or section, so they are not attached to an item. They "
        "were kept: check whether one belongs to an item before writing.",
        detail={
            "figure_ids": figure_ids,
            "table_ids": table_ids,
            "where": reasons,
            "figure_blocks": {figure_id: block_of_figure.get(figure_id) for figure_id in figure_ids},
        },
    )


def canonical_tree(doc: CanonicalDoc, mode: WorkItemMode) -> WorkItemTree:
    reading = doc.structure_reading or {}
    nodes, warnings = nodes_from_contract(
        reading["contract"], document_path=doc.document.path, doc_title=_doc_title(doc), mode=mode
    )
    unattached = attach_assets(nodes, reading["contract"], doc)
    if unattached is not None:
        warnings.append(unattached)
    return WorkItemTree(nodes=nodes, warnings=warnings)


_ASSET_FIELDS = ("figure_ids", "uncaptioned_figure_ids", "insignificant_figure_ids", "table_ids")


def project_for_ado(tree: WorkItemTree, doc_title: str) -> WorkItemTree:
    """The configured hierarchy's needs (only Epics at the root; Epic -> Feature -> Requirement), applied by the existing rule, as on every
    other path. A node it adds is marked a mapping artifact; a node it moves keeps its canonical parent. Its identity is derived from its
    position (stable across uploads of the same document) by that same rule."""
    before = {n.local_id: n.parent_local_id for n in tree.nodes}
    ensure_ladder(tree.nodes, doc_title, tree.warnings)
    for node in tree.nodes:
        if node.local_id not in before:
            node.mapping_artifact = True
        elif node.parent_local_id != before[node.local_id]:
            node.canonical_parent_local_id = before[node.local_id]
    return tree


def finalize_canonical(tree: WorkItemTree, doc: CanonicalDoc) -> WorkItemTree:
    reading = doc.structure_reading or {}
    mode = tree.nodes[0].mode if tree.nodes else WorkItemMode.BASELINE
    original, _ = nodes_from_contract(reading["contract"], document_path=doc.document.path, doc_title=_doc_title(doc), mode=mode)
    attach_assets(original, reading["contract"], doc)
    nodes, reverted = restore_canonical(tree.nodes, snapshot_canonical(original))
    # Which figures and tables a node has is the reading's (containment), not enrichment's.
    assets = {n.local_id: n for n in original}
    for node in nodes:
        if node.local_id in assets:
            for field in _ASSET_FIELDS:
                setattr(node, field, list(getattr(assets[node.local_id], field)))
    # A canonical node a pass removed (an empty section, say) is put back from the reading itself: the requirement set and the
    # hierarchy are the document's, not enrichment's.
    present = {n.local_id for n in nodes}
    nodes += [n for n in original if n.local_id not in present]
    reverted = [r.replace("removed by enrichment", "removed by enrichment, put back") for r in reverted]
    tree.nodes[:] = nodes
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
        if node.type == WorkItemType.REQUIREMENT and node.statement is not None and node.description != node.statement:
            # The original statement is what is written unless the reviewer accepts the rewrite (the existing suggestion flow).
            node.description_suggestion = node.description_suggestion or node.description
            node.description = node.statement
    project_for_ado(tree, _doc_title(doc))
    model = reading.get("model")
    if not settings.qualified_for("structure", model):
        tree.warnings.append(
            IntegrityWarning.make(
                WarningKind.STRUCTURE_MODEL_UNQUALIFIED,
                f"The structure was read by a model not yet qualified for reading structure ({model or 'unknown'}). Check the items and "
                "their hierarchy against the document, then confirm the structure before writing.",
                detail={"model": model or "unknown"},
            )
        )
    return tree
