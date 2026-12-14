"""The canonical reading (SSE) as work items: app.structure.adapter, on synthetic documents and in-memory contracts."""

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
        # The written description is the statement, word for word except the Customer ID printed at its front (that has its own field),
        # then its notes and its trace lines, each set apart by a blank line: nothing the document attached to the requirement is left out.
        parts = [A.without_customer_id(r["statement"], r["customer_id"]), *(n["text"].strip() for n in r["notes"]), *(["\n".join(t["text"].strip() for t in r["trace"])] if r["trace"] else [])]
        assert node.description == "\n\n".join(p for p in parts if p)
        assert node.customer_id == r["customer_id"]
        if r["parent"]:
            assert node.parent_local_id == A._local_id(r["parent"])  # exactly the document's own parent
        assert node.source_ref.section_path == list(r["section_path"] or [])
    assert sum(1 for n in nodes if n.type == WorkItemType.REQUIREMENT) == len(contract["requirements"])


# Owner finding (2026-12-13): a requirement read from a table row was written as "004.2-01 | Total dry mass ... 14.5 kg.", the ID cell
# included; a prose requirement as "REQ-SCOPE-01 The subsystem ...". The ID has its own field; the description is the requirement.
@pytest.mark.parametrize(
    ("statement", "code", "written"),
    [
        ("004.2-01 | Total dry mass of the LRU shall not exceed 14.5 kg.", "004.2-01", "Total dry mass of the LRU shall not exceed 14.5 kg."),
        ("REQ-SCOPE-01 The documentation shall trace to baselines.", "REQ-SCOPE-01", "The documentation shall trace to baselines."),
        ("SYS-04.2/A-01: The bracket shall hold 40 N.", "SYS-04.2/A-01", "The bracket shall hold 40 N."),
        # No ID at its front, or no ID at all: left exactly as it is.
        ("The bracket shall hold 40 N (see SYS-01).", "SYS-01", "The bracket shall hold 40 N (see SYS-01)."),
        ("The bracket shall hold 40 N.", None, "The bracket shall hold 40 N."),
        # Nothing after the ID: the statement is kept rather than an empty description.
        ("SYS-01", "SYS-01", "SYS-01"),
    ],
)
def test_the_description_leaves_out_the_customer_id_printed_at_the_front(statement: str, code: str | None, written: str) -> None:
    requirement = {"statement": statement, "customer_id": code, "notes": [], "trace": []}
    assert A.written_description(requirement) == written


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
        # Verbatim, except the heading number at its front (the number stays in the section path).
        assert node.title == A.without_heading_number(s["title"])[: A.TITLE_MAX]
        assert node.type == (WorkItemType.EPIC if s["parent"] is None else WorkItemType.FEATURE)


# Owner finding (2026-12-13): "4.2 Mass, Dimensions and Structure" as a Feature's title. The heading number orders the document; it is
# not part of the name.
@pytest.mark.parametrize(
    ("heading", "title"),
    [
        ("4.2 Mass, Dimensions and Structure", "Mass, Dimensions and Structure"),
        ("1 Scope and System Overview", "Scope and System Overview"),
        ("4.10. Transportation and Packaging", "Transportation and Packaging"),
        ("A.1 Test Equipment", "Test Equipment"),
        ("3.2.1\tBackplane", "Backplane"),
        # Not a heading number: a year, a quantity, a name that is only a number.
        ("2026 Upgrade Programme", "2026 Upgrade Programme"),
        ("12 V Power Rail", "12 V Power Rail"),
        ("4.2", "4.2"),
        ("Scope", "Scope"),
    ],
)
def test_a_section_title_leaves_out_its_heading_number(heading: str, title: str) -> None:
    assert A.without_heading_number(heading) == title


def test_a_section_with_no_text_of_its_own_has_no_description_rather_than_its_title_again() -> None:
    contract = {
        "sections": [{"key": "s1", "title": "4.2 Mass", "parent": None, "title_ref": {"source": "block:b1", "page": 1, "start": 0, "end": 8}}],
        "requirements": [],
        "context": [],
    }
    (node,), _ = _nodes(contract)
    assert node.title == "Mass" and node.description == ""
    contract["context"] = [{"section": "s1", "source": "block:b2", "page": 1, "start": 9, "end": 30, "text": "Mass budgets of the LRU."}]
    (node,), _ = _nodes(contract)
    assert node.description == "Mass budgets of the LRU."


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


@pytest.mark.parametrize("name", ["d1_uncoded", "d2_hierarchy", "d5_multi", "d6_file2_shape"])
def test_every_node_has_a_position_identity_of_its_own(name: str) -> None:
    """Owner acceptance run 2026-12-14: offsets count from the start of each unit, so two items at the same offsets of different units
    hashed alike, and a retried write took one requirement for another. No two nodes of one reading share an identity."""
    nodes, _ = _nodes(_contract(name))
    hashes = [n.identity_hash for n in nodes]
    assert all(hashes) and len(set(hashes)) == len(hashes)


def test_only_colliding_positions_change_identity_so_earlier_writes_still_match() -> None:
    """Two requirements at the same offsets of two table rows get distinct identities; a third, at offsets of its own, keeps the
    identity it always had (what an earlier write recorded)."""
    from app.leveling.tree_builder import _hash_identity

    def req(key: str, source: str, start: int, end: int, statement: str) -> dict:
        ref = {"source": source, "start": start, "end": end}
        return {"key": key, "parent": None, "statement": statement, "statement_refs": [ref], "notes": [], "trace": [], "customer_id": key}

    contract = {
        "sections": [],
        "requirements": [
            req("MEC-011", "table:t3:row:2", 0, 40, "The thermal pad shall conduct 3 W/m K."),
            req("MEC-080", "table:t9:row:2", 0, 40, "Gaskets shall keep IP65 after 50 cycles."),
            req("MEC-090", "table:t9:row:3", 0, 33, "Breather valves shall equalise."),
        ],
    }
    nodes, _ = _nodes(contract)
    by_id = {n.customer_id: n for n in nodes}
    assert by_id["MEC-011"].identity_hash != by_id["MEC-080"].identity_hash
    assert by_id["MEC-090"].identity_hash == _hash_identity("", by_id["MEC-090"].source_ref)


def test_a_customer_id_in_markdown_emphasis_leaves_the_title_and_description() -> None:
    """Owner run 2026-12-14 on the real model: "**PWR-01** The unit shall ..." from a Markdown list kept the bold ID in the title."""
    assert A.without_customer_id("**PWR-01** The unit shall operate from 28 V DC.", "PWR-01") == "The unit shall operate from 28 V DC."
    assert A.without_customer_id("__PWR-01__: The unit shall operate.", "PWR-01") == "The unit shall operate."
    assert A._requirement_title({"statement": "**PWR-01** The unit shall operate from 28 V DC.", "customer_id": "PWR-01"}).startswith("The unit shall operate")
    assert A.without_customer_id("The unit PWR-01 shall operate.", "PWR-01") == "The unit PWR-01 shall operate."  # not at the front: kept
