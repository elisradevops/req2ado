"""A requirement read from a table row carries the customer codes its row names, by the document's learned rule; its own Customer ID is unchanged."""

from __future__ import annotations

from app.canonical.model import Block, BlockKind, CanonicalDoc, Document, DocumentFormat, SourceRef, Table, TableCell
from app.leveling.customer_code_pattern import study_code_columns
from app.structure import integration as I
from app.structure.adapter import restore_canonical, snapshot_canonical
from app.study.rulebook import CustomerCodeRule, FileRulebook, rulebook_to_json
from app.workitem.model import WorkItemMode

HEADER = ["Requirement ID", "Requirement", "Status/owner"]
ROWS = [
    ["004.1-01", "The housing shall withstand 20 G shock.", "Revised input; see X-ABC-123"],
    ["004.1-02", "The chassis mass shall not exceed 12.5 kg.", "Mechanical\\Open"],
    ["004.1-03", "The pins shall hold alignment.", "Derived from X-ABC-124 and X-ABC-125"],
]


def _doc(header: list[str] | None = None, rows: list[list[str]] | None = None) -> CanonicalDoc:
    at = lambda n: SourceRef(document_path="sub.docx", start_offset=n * 10, end_offset=n * 10 + 5, page=8)  # noqa: E731
    grid = [[TableCell(text=t, is_header=(r == 0)) for t in row] for r, row in enumerate([header or HEADER, *(rows or ROWS)])]
    return CanonicalDoc(
        document=Document(format=DocumentFormat.DOCX, path="sub.docx", sha256="a" * 64),
        blocks=[
            Block(id="h0", kind=BlockKind.HEADING, heading_level=1, text="4 Requirements", source_ref=at(0)),
            Block(id="h1", kind=BlockKind.HEADING, heading_level=2, text="4.1 Mass", source_ref=at(1)),
        ],
        tables=[Table(id="T1", cells=grid, source_ref=at(2))],
        figures=[],
    )


def _contract(rows: list[list[str]] | None = None, header: list[str] | None = None) -> dict:
    rows = rows or ROWS
    header = header or HEADER
    ref = lambda source, text: {"source": source, "page": 8, "start": 0, "end": len(text), "text": text}  # noqa: E731
    requirements = [
        {
            "key": f"r{n}", "customer_id": row[0], "customer_id_ref": ref(f"table:T1:row:{n}", row[0]),
            "statement": row[1], "statement_refs": [ref(f"table:T1:row:{n}", row[1])],
            "notes": [], "trace": [], "parent": "s41", "parent_kind": "section", "section_path": ["4 Requirements", "4.1 Mass"],
        }
        for n, row in enumerate(rows, start=1)
    ]
    return {
        "sections": [
            {"key": "s4", "title": "4 Requirements", "parent": None, "title_ref": ref("block:h0", "4 Requirements")},
            {"key": "s41", "title": "4.1 Mass", "parent": "s4", "title_ref": ref("block:h1", "4.1 Mass")},
        ],
        "requirements": requirements,
        "context": [{"section": "s41", **ref("table:T1:row:0", " | ".join(header))}],
        "left_out": [],
        "findings": [],
    }


def _tree(column: str | None, *, enabled: bool = True):  # noqa: ANN202
    doc = _doc()
    if column is not None:
        study = next(s for s in study_code_columns(doc.tables, min_share=0.0) if s.label == column)
        rule = CustomerCodeRule(column=column, segments=study.shapes[0].segments, example=study.shapes[0].example, enabled=enabled)
        doc.rulebook = rulebook_to_json(FileRulebook(customer_code=rule))
    doc.structure_reading = {"session_id": "s", "file_sha256": "h", "model": "m", "engine_version": "v", "schema_version": 1, "contract": _contract()}
    return I.canonical_tree(doc, WorkItemMode.BASELINE)


def test_rows_carry_the_codes_their_own_row_names() -> None:
    by_id = {n.local_id: n for n in _tree("Status/owner").nodes}
    assert by_id["c_r1"].customer_codes == ["X-ABC-123"]
    assert by_id["c_r2"].customer_codes == []  # "Mechanical\Open" names no customer requirement: read, and none (the reviewer is told)
    assert by_id["c_s4"].customer_codes is None if "c_s4" in by_id else True  # a section is no row
    assert by_id["c_r3"].customer_codes == ["X-ABC-124", "X-ABC-125"]  # a row may name several; each is its own link


def test_the_requirements_own_customer_id_is_not_touched() -> None:
    by_id = {n.local_id: n for n in _tree("Status/owner").nodes}
    assert [by_id[k].customer_id for k in ("c_r1", "c_r2", "c_r3")] == ["004.1-01", "004.1-02", "004.1-03"]


def test_the_user_can_take_the_codes_from_the_requirement_id_column() -> None:
    by_id = {n.local_id: n for n in _tree("Requirement ID").nodes}
    assert by_id["c_r1"].customer_codes == ["004.1-01"]
    assert by_id["c_r2"].customer_codes == ["004.1-02"]


def test_with_no_rule_or_the_rule_switched_off_no_node_has_codes() -> None:
    for tree in (_tree(None), _tree("Status/owner", enabled=False)):
        assert all(n.customer_codes is None for n in tree.nodes)  # not a row the rule reads


def test_enrichment_cannot_change_the_codes() -> None:
    tree = _tree("Status/owner")
    snapshot = snapshot_canonical(tree.nodes)
    next(n for n in tree.nodes if n.local_id == "c_r1").customer_codes = ["FORGED-1"]
    nodes, reverted = restore_canonical(tree.nodes, snapshot)
    assert next(n for n in nodes if n.local_id == "c_r1").customer_codes == ["X-ABC-123"]
    assert any("customer_codes" in line for line in reverted)


def test_the_tree_carries_the_pattern_so_azure_devops_values_can_be_read_with_it() -> None:
    from app.study.rulebook import rulebook_from_json

    tree = _tree("Status/owner")
    rule = rulebook_from_json(_doc_rulebook("Status/owner")).customer_code
    assert tree.customer_code_pattern == rule.pattern
    assert _tree(None).customer_code_pattern is None
    assert _tree("Status/owner", enabled=False).customer_code_pattern is None


def test_the_pattern_survives_the_ai_review_pass_which_builds_a_new_tree() -> None:
    """With AI review enriches the nodes and returns a new WorkItemTree: finalize_canonical is where the document's own fields are put back."""
    from app.workitem.model import WorkItemTree

    doc = _doc()
    study = next(s for s in study_code_columns(doc.tables, min_share=0.0) if s.label == "Status/owner")
    rule = CustomerCodeRule(column="Status/owner", segments=study.shapes[0].segments, example=study.shapes[0].example)
    doc.rulebook = rulebook_to_json(FileRulebook(customer_code=rule))
    doc.structure_reading = {"session_id": "s", "file_sha256": "h", "model": "m", "engine_version": "v", "schema_version": 1, "contract": _contract()}
    enriched = WorkItemTree(nodes=I.canonical_tree(doc, WorkItemMode.SURVEY).nodes)  # a pass built it: no pattern on it
    assert enriched.customer_code_pattern is None
    final = I.finalize_canonical(enriched, doc)
    assert final.customer_code_pattern == rule.pattern
    assert any(n.customer_codes for n in final.nodes)
    off = _doc()
    off.structure_reading = doc.structure_reading
    assert I.finalize_canonical(WorkItemTree(nodes=I.canonical_tree(off, WorkItemMode.SURVEY).nodes), off).customer_code_pattern is None


def _doc_rulebook(column: str) -> dict:
    doc = _doc()
    study = next(s for s in study_code_columns(doc.tables, min_share=0.0) if s.label == column)
    rule = CustomerCodeRule(column=column, segments=study.shapes[0].segments, example=study.shapes[0].example)
    return rulebook_to_json(FileRulebook(customer_code=rule))


def _description_of(header: list[str], rows: list[list[str]], column: str | None = None) -> dict[str, str]:
    doc = _doc(header, rows)
    if column is not None:
        study = next(s for s in study_code_columns(doc.tables, min_share=0.0) if s.label == column)
        rule = CustomerCodeRule(column=column, segments=study.shapes[0].segments, example=study.shapes[0].example)
        doc.rulebook = rulebook_to_json(FileRulebook(customer_code=rule))
    doc.structure_reading = {"session_id": "s", "file_sha256": "h", "model": "m", "engine_version": "v", "schema_version": 1, "contract": _contract(rows, header)}
    return {n.local_id: n.description for n in I.canonical_tree(doc, WorkItemMode.BASELINE).nodes}


def test_the_status_and_owner_column_is_not_part_of_the_description() -> None:
    rows = [["004.1-01", "The housing shall withstand 20 G shock.", "Approved / Owner_A"], ["004.1-02", "The chassis mass shall not exceed 12.5 kg.", "Draft / Owner_B"]]
    descriptions = _description_of(HEADER, rows)
    assert descriptions["c_r1"] == "The housing shall withstand 20 G shock."
    assert "Owner" not in descriptions["c_r2"] and "Draft" not in descriptions["c_r2"]


def _description_with_reading_notes(notes: list[str], trace: list[str], rows: list[list[str]]) -> str:
    """The structure reading (a model's) may have taken a row's Status/owner cell as a note or a trace line of the requirement."""
    doc = _doc(HEADER, rows)
    contract = _contract(rows, HEADER)
    contract["requirements"][0]["notes"] = [{"text": t} for t in notes]
    contract["requirements"][0]["trace"] = [{"text": t} for t in trace]
    doc.structure_reading = {"session_id": "s", "file_sha256": "h", "model": "m", "engine_version": "v", "schema_version": 1, "contract": contract}
    return {n.local_id: n.description for n in I.canonical_tree(doc, WorkItemMode.BASELINE).nodes}["c_r1"]


def test_the_status_cell_is_not_description_even_when_the_reading_took_it_as_a_note_or_a_trace_line() -> None:
    rows = [["004.1-01", "The housing shall withstand 20 G shock.", "Revised input; see X-ABC-123"]]
    assert _description_with_reading_notes(["Revised input; see X-ABC-123"], [], rows) == "The housing shall withstand 20 G shock."
    assert _description_with_reading_notes([], ["Revised input; see X-ABC-123"], rows) == "The housing shall withstand 20 G shock."


def test_a_real_note_or_trace_line_of_the_requirement_is_kept_beside_the_dropped_status_cell() -> None:
    rows = [["004.1-01", "The housing shall withstand 20 G shock.", "Revised input; see X-ABC-123"]]
    result = _description_with_reading_notes(["Note: applies to Unit A."], ["Revised input; see X-ABC-123", "Traces to SYS-9"], rows)
    assert result == "The housing shall withstand 20 G shock.\n\nNote: applies to Unit A.\n\nTraces to SYS-9"


def test_other_columns_still_follow_the_requirement_as_column_value_lines() -> None:
    header = ["Requirement ID", "Requirement", "Verification method", "Status / Owner"]
    rows = [["004.1-01", "The housing shall withstand 20 G shock.", "Test", "Approved / Owner_A"]]
    assert _description_of(header, rows)["c_r1"] == "The housing shall withstand 20 G shock.\n\nVerification method: Test"


def test_the_column_a_customer_code_is_read_from_is_a_link_not_description_whatever_it_is_called() -> None:
    header = ["Requirement ID", "Requirement", "Customer ref", "Verification method"]
    rows = [["004.1-01", "The housing shall withstand 20 G shock.", "Derived from X-ABC-123", "Test"]]
    assert _description_of(header, rows, column="Customer ref")["c_r1"] == "The housing shall withstand 20 G shock.\n\nVerification method: Test"
    # Without the rule that column is just another column of the row.
    assert "Customer ref: Derived from X-ABC-123" in _description_of(header, rows)["c_r1"]
