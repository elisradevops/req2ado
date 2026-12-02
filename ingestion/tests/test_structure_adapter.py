"""The canonical reading (Candidate C) as work items: app.structure.adapter, on synthetic documents and in-memory contracts."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.structure import adapter as A
from app.structure import engine as E
from app.workitem.model import WarningKind, WorkItemMode, WorkItemType
from experiments.structure_eval import docs as D
from experiments.structure_eval.run import load, oracle_ask, truth_of

DATA = Path(__file__).resolve().parents[1] / "experiments" / "structure_eval" / "data"


def _contract(name: str) -> dict:
    files = {**D.FILES, **D.LARGE}
    units = E.units_of(load(DATA / files[name]))
    return E.read_structure(units, oracle_ask(units, truth_of(name))).contract()


def _nodes(contract: dict, mode: WorkItemMode = WorkItemMode.BASELINE):
    return A.nodes_from_contract(contract, document_path="synthetic.docx", doc_title="Synthetic", mode=mode)


@pytest.mark.parametrize("name", ["d1_uncoded", "d2_hierarchy", "d5_multi", "d6_file2_shape"])
def test_every_requirement_keeps_its_verbatim_statement_customer_id_and_parent(name: str) -> None:
    contract = _contract(name)
    nodes, _ = _nodes(contract)
    by_id = {n.local_id: n for n in nodes}
    for r in contract["requirements"]:
        node = by_id[A._local_id(r["key"])]
        assert node.type == WorkItemType.REQUIREMENT
        assert node.statement == r["statement"]
        # The written description is the statement, word for word, then its notes and its trace lines, each set apart by a blank line:
        # nothing the document attached to the requirement is left out of what is written.
        parts = [r["statement"], *(n["text"].strip() for n in r["notes"]), *(["\n".join(t["text"].strip() for t in r["trace"])] if r["trace"] else [])]
        assert node.description == "\n\n".join(p for p in parts if p)
        assert node.customer_id == r["customer_id"]
        if r["parent"]:
            assert node.parent_local_id == A._local_id(r["parent"])  # exactly the document's own parent
        assert node.source_ref.section_path == list(r["section_path"] or [])
    assert sum(1 for n in nodes if n.type == WorkItemType.REQUIREMENT) == len(contract["requirements"])


def test_trace_references_and_notes_stay_apart_from_the_statement() -> None:
    contract = _contract("d6_file2_shape")
    nodes, _ = _nodes(contract)
    with_trace = [n for n in nodes if n.trace_refs]
    assert with_trace, "D6 carries an 'FDF Requirements:' line after each coded requirement"
    for node in with_trace:
        assert all("FDF Requirements" in t for t in node.trace_refs)
        assert "FDF Requirements" not in node.statement


def test_a_requirement_refining_another_stays_under_it() -> None:
    contract = _contract("d7_large_nested")
    nodes, _ = _nodes(contract)
    by_id = {n.local_id: n for n in nodes}
    refined = [r for r in contract["requirements"] if r["parent_kind"] == "requirement"]
    assert len(refined) == 240
    for r in refined:
        assert by_id[A._local_id(r["key"])].parent_local_id == A._local_id(r["parent"])
        assert by_id[A._local_id(r["parent"])].type == WorkItemType.REQUIREMENT


def test_sections_become_epics_at_the_top_and_features_below_with_their_verbatim_titles() -> None:
    contract = _contract("d2_hierarchy")
    nodes, _ = _nodes(contract)
    by_id = {n.local_id: n for n in nodes}
    for s in contract["sections"]:
        node = by_id[A._local_id(s["key"])]
        assert node.title == s["title"][: A.TITLE_MAX]
        assert node.type == (WorkItemType.EPIC if s["parent"] is None else WorkItemType.FEATURE)


def test_standard_and_ai_review_get_the_same_canonical_structure() -> None:
    contract = _contract("d5_multi")
    standard, _ = _nodes(contract, WorkItemMode.BASELINE)
    review, _ = _nodes(contract, WorkItemMode.SURVEY)
    shape = lambda nodes: [(n.local_id, n.type, n.parent_local_id, n.statement, n.customer_id, n.identity_hash) for n in nodes]  # noqa: E731
    assert shape(standard) == shape(review)
    assert {n.mode for n in review} == {WorkItemMode.SURVEY}


def test_the_same_reading_always_gives_the_same_nodes() -> None:
    contract = _contract("d6_file2_shape")
    first, _ = _nodes(contract)
    second, _ = _nodes(contract)
    assert [n.model_dump() for n in first] == [n.model_dump() for n in second]


def test_a_coded_line_that_is_not_a_requirement_blocks_the_write() -> None:
    contract = {"sections": [], "requirements": [], "context": [], "left_out": [], "findings": [{"code": "coded_unit_not_a_requirement", "unit": 4, "blocks_write": True}]}
    _, warnings = _nodes(contract)
    assert [w.kind for w in warnings] == [WarningKind.REQUIREMENTS_NOT_ITEMS]


def test_enrichment_cannot_change_the_statement_identity_or_hierarchy() -> None:
    contract = _contract("d5_multi")
    nodes, _ = _nodes(contract)
    snapshot = A.snapshot_canonical(nodes)
    requirement = next(n for n in nodes if n.type == WorkItemType.REQUIREMENT)
    original = (requirement.statement, requirement.customer_id, requirement.parent_local_id)
    # What an enrichment pass might do: rewrite (allowed: a proposal), and change what it may not.
    requirement.description = "A rewritten proposal."
    requirement.title = "A better title"
    requirement.statement = "Changed statement."
    requirement.customer_id = "NEW-1"
    requirement.parent_local_id = None
    extra = requirement.model_copy(update={"local_id": "invented"})
    kept, reverted = A.restore_canonical([*nodes, extra], snapshot)
    restored = next(n for n in kept if n.local_id == requirement.local_id)
    assert (restored.statement, restored.customer_id, restored.parent_local_id) == original
    assert restored.description == "A rewritten proposal." and restored.title == "A better title"  # enrichment's own fields stay
    assert "invented" not in {n.local_id for n in kept}
    assert any("statement changed" in r for r in reverted) and any("added by enrichment" in r for r in reverted)


def test_a_node_removed_by_enrichment_is_reported() -> None:
    nodes, _ = _nodes(_contract("d5_multi"))
    snapshot = A.snapshot_canonical(nodes)
    _, reverted = A.restore_canonical(nodes[1:], snapshot)
    assert reverted == [f"{nodes[0].local_id}: removed by enrichment"]


def test_the_canonical_nodes_are_exactly_the_documents_hierarchy_with_nothing_inserted() -> None:
    # A bridge Feature, where the Azure DevOps hierarchy needs one, is added only by the projection (test_structure_integration).
    contract = _contract("d1_uncoded")
    nodes, warnings = _nodes(contract)
    assert len(nodes) == len(contract["sections"]) + len(contract["requirements"])
    assert not any(n.mapping_artifact for n in nodes) and not any(w.kind == WarningKind.BRIDGE_FEATURE_SYNTHESIZED for w in warnings)
