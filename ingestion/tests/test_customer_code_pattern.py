"""The customer's requirement code, learned from the file: which column carries it, what it looks like, and the exact code in a cell."""

from __future__ import annotations

from app.canonical.model import SourceRef, Table, TableCell
from app.leveling.customer_code_pattern import codes_in, study_code_columns

HEADER = ["Requirement ID", "Requirement", "Status/owner"]


def _table(table_id: str, rows: list[list[str]], header: list[str] | None = HEADER) -> Table:
    grid = ([header] if header else []) + rows
    source = SourceRef(document_path="x.docx", start_offset=0, end_offset=1)
    return Table(id=table_id, cells=[[TableCell(text=text) for text in row] for row in grid], source_ref=source)


def _fixture_tables() -> list[Table]:
    return [
        _table("t1", [["004.1-01", "The enclosure shall conform to the drawing.", "Revised input; see X-ABC-123"]]),
        _table(
            "t2",
            [
                ["004.2-01", "Total dry mass shall not exceed 14.5 kg.", "Approved / Owner_B"],
                ["004.2-02", "The envelope shall fit 420 mm.", "Derived from Y-QRS-7"],
            ],
        ),
        _table("t3", [["MECH-4.3-01", "Pins shall hold alignment.", "Mechanical\\Open"]]),
        _table("t4", [["MECH-4.4-01", "The structure shall withstand 20 g.", "Customer ref X-ABC-1234"]]),
    ]


def test_the_owner_column_is_found_across_tables_with_its_shape() -> None:
    by_label = {s.label: s for s in study_code_columns(_fixture_tables())}
    owner = by_label["Status/owner"]
    assert (owner.rows, owner.with_code) == (5, 3)
    assert owner.shapes[0].signature == "L-L-D"
    assert owner.shapes[0].example == "X-ABC-123"
    assert [(s.table_id, s.row) for s in owner.no_code] == [("t2", 1), ("t3", 1)]


def test_the_requirement_id_column_is_a_candidate_too() -> None:
    by_label = {s.label: s for s in study_code_columns(_fixture_tables())}
    ids = by_label["Requirement ID"]
    assert ids.with_code == ids.rows == 5
    assert {shape.signature for shape in ids.shapes} == {"D.D-D", "L-D.D-D"}


def test_columns_are_ranked_by_how_many_rows_have_a_code() -> None:
    labels = [s.label for s in study_code_columns(_fixture_tables())]
    assert labels[0] == "Requirement ID"
    assert "Requirement" not in labels  # prose with no code-shaped word is not a candidate


def test_the_pattern_takes_the_whole_code_never_a_part_of_a_longer_one() -> None:
    pattern = {s.label: s for s in study_code_columns(_fixture_tables())}["Status/owner"].shapes[0].pattern
    assert codes_in("Revised input; see X-ABC-123", pattern) == ["X-ABC-123"]
    assert codes_in("Customer ref X-ABC-1234", pattern) == ["X-ABC-1234"]  # the digit range seen is 1 to 4
    assert codes_in("X-ABC-12345", pattern) == []  # longer than any code seen: another code, not this one cut short
    assert codes_in("X-ABC-123.4", pattern) == []
    assert codes_in("Mechanical\\Open", pattern) == []


def test_extras_around_a_code_do_not_change_the_code() -> None:
    pattern = {s.label: s for s in study_code_columns(_fixture_tables())}["Status/owner"].shapes[0].pattern
    assert codes_in("X-ABC-123#", pattern) == ["X-ABC-123"]
    assert codes_in("(X-ABC-123)", pattern) == ["X-ABC-123"]
    assert codes_in("Ref: X-ABC-123, X-ABC-124 and X-ABC-123", pattern) == ["X-ABC-123", "X-ABC-124"]


def test_a_number_inside_a_sentence_is_not_a_code() -> None:
    tables = [_table("t", [["1", "x", "Rev 2.0 of the plan"], ["2", "y", "see section 4"], ["3", "z", "ok"]])]
    assert "Status/owner" not in {s.label for s in study_code_columns(tables)}


def test_a_table_with_no_header_row_still_has_its_columns() -> None:
    tables = [_table("t", [["REQ-001", "shall a"], ["REQ-002", "shall b"]], header=None)]
    assert {s.label for s in study_code_columns(tables)} == {"Column 1"}


def test_every_learned_pattern_matches_the_cells_it_was_learned_from() -> None:
    for study in study_code_columns(_fixture_tables()):
        for shape in study.shapes:
            assert codes_in(shape.example, shape.pattern) == [shape.example]


def test_samples_show_the_cell_and_where_the_code_is() -> None:
    owner = {s.label: s for s in study_code_columns(_fixture_tables())}["Status/owner"]
    sample = owner.samples[0]
    assert sample.text[sample.start : sample.end] == "X-ABC-123"


def test_a_cell_naming_several_codes_teaches_the_length_range_of_all_of_them() -> None:
    tables = [_table("t", [["1", "x", "see X-ABC-12 and X-ABC-1234"], ["2", "y", "see X-ABC-123"]])]
    shape = {s.label: s for s in study_code_columns(tables)}["Status/owner"].shapes[0]
    assert codes_in("X-ABC-12, X-ABC-123 and X-ABC-1234", shape.pattern) == ["X-ABC-12", "X-ABC-123", "X-ABC-1234"]
