"""P0 2026-12-14: a spreadsheet's Section column establishes the hierarchy while another cell of the same row is the requirement.

The reading here is scripted: the answer a correct model gives (the Section cell of a row is a section title where its value changes, the
Requirement cell is the statement, the ID cell is the code). What is tested is everything after the model: validation, assembly (each
character placed exactly once), the contract and the tree. Expected results are written from the fixture rows, not from the output."""

from __future__ import annotations

import csv
from pathlib import Path

import pytest
from openpyxl import Workbook

from app.config import settings
from app.dispatch import dispatch_by_extension
from app.leveling.tree_builder import build_baseline_tree
from app.structure import engine as E
from app.workitem.model import WorkItemType


@pytest.fixture(autouse=True)
def engine_on(monkeypatch):  # noqa: ANN001, ANN201
    monkeypatch.setattr(settings, "structure_engine", "sse")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", True)


HEAD = ["Requirement ID", "Section", "Requirement", "Status/Owner"]


def _xlsx(path: Path, sheets: dict[str, list[list[str]]], merge: list[tuple[str, str]] | None = None) -> Path:
    wb = Workbook()
    wb.remove(wb.active)
    for name, rows in sheets.items():
        ws = wb.create_sheet(name)
        for row in rows:
            ws.append(row)
    for sheet, cells in merge or []:
        wb[sheet].merge_cells(cells)
    wb.save(path)
    return path


def _scripted_answer(units: list[E.Unit]) -> dict:
    """A correct reader: header rows and sheet names left out; a new section where the Section cell's value changes (a blank cell
    continues the section above); the Requirement cell is the statement; the ID cell is the code."""
    answer: dict = {"sections": [], "requirements": [], "attachments": [], "left_out": []}
    current = None
    for u in units:
        cells = [c.strip() for c in u.text.split(" | ")]
        if u.kind != "table_row" or cells[:3] == HEAD[:3] or len(cells) < 3:
            answer["left_out"].append({"from_unit": u.id, "to_unit": u.id})
            continue
        # By content, not position: a merged Section cell is absent from the rows it spans (the cells move left).
        import re

        code = cells[0]
        statement = next((c for c in cells[1:] if re.search(r"\bshall\b", c)), "")
        section = next((c for c in cells[1:] if re.match(r"^\d+(\.\d+)*\s+\S", c)), "")
        if not statement:
            answer["left_out"].append({"from_unit": u.id, "to_unit": u.id})
            continue
        if section and section != (current or {}).get("title"):
            current = {"key": f"s{u.id}", "title_unit": u.id, "title": section, "parent": None}
            answer["sections"].append(current)
        words = statement.split()
        answer["requirements"].append(
            {
                "key": f"r{u.id}", "unit": u.id, "end_unit": u.id, "start": " ".join(words[:4]), "end": " ".join(words[-3:]),
                "code": code or None, "parent": current["key"] if current else None,
            }
        )  # fmt: skip
    return answer


def _tree(path: Path):  # noqa: ANN202
    doc = dispatch_by_extension(path.name, str(path))
    units = E.units_of(doc)
    answer = _scripted_answer(units)
    assert E.validate(answer, units, set(), set()) == []
    contract = E.assemble(units, answer).contract()
    tree = build_baseline_tree(doc.model_copy(update={"structure_reading": {"contract": contract}}, deep=True))
    return tree, answer


def _under(tree) -> dict[str, list[str]]:  # noqa: ANN001
    """Each source-backed Epic's title -> the Customer IDs of the requirements below it (through a generated Feature, if any)."""
    by_id = {n.local_id: n for n in tree.nodes}

    def epic_of(node):  # noqa: ANN001, ANN202
        while node is not None and node.type != WorkItemType.EPIC:
            node = by_id.get(node.parent_local_id)
        return node

    out: dict[str, list[str]] = {}
    for n in tree.nodes:
        if n.type == WorkItemType.REQUIREMENT:
            epic = epic_of(n)
            out.setdefault(epic.title if epic else "", []).append(n.customer_id)
    return out


ROWS = [
    HEAD,
    ["MEC-001", "4.1 Enclosure", "The enclosure shall be sealed to IP65.", "Draft / A. Levi"],
    ["MEC-002", "4.1 Enclosure", "The enclosure shall weigh no more than 3.5 kg.", "Draft"],
    ["MEC-003", "", "The enclosure shall withstand 15 g shock.", ""],  # blank: continues 4.1
    ["MEC-04.1/A", "4.2 Cooling", "The cooling fan shall keep the board below 70 °C.", ""],
    ["0007", "4.2 Cooling", "The air filter shall be replaceable\nwithout tools.", ""],  # leading zeros; a multiline statement
]


def test_a_section_column_makes_the_sections_and_every_row_stays_one_requirement_with_its_exact_id(tmp_path: Path) -> None:
    tree, _ = _tree(_xlsx(tmp_path / "s.xlsx", {"Mechanical": ROWS}))
    assert _under(tree) == {"Enclosure": ["MEC-001", "MEC-002", "MEC-003"], "Cooling": ["MEC-04.1/A", "0007"]}
    epics = [n for n in tree.nodes if n.type == WorkItemType.EPIC]
    assert [e.title for e in epics] == ["Enclosure", "Cooling"] and not any(e.mapping_artifact for e in epics)
    reqs = [n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT]
    assert len(reqs) == 5 and len({n.customer_id for n in reqs}) == 5
    multiline = next(n for n in reqs if n.customer_id == "0007")
    assert "replaceable" in multiline.statement and "without tools" in multiline.statement


def test_the_same_from_a_csv(tmp_path: Path) -> None:
    path = tmp_path / "s.csv"
    with path.open("w", newline="") as f:
        csv.writer(f).writerows(ROWS)
    tree, _ = _tree(path)
    assert _under(tree) == {"Enclosure": ["MEC-001", "MEC-002", "MEC-003"], "Cooling": ["MEC-04.1/A", "0007"]}


def test_merged_section_cells_read_like_a_blank_continuation(tmp_path: Path) -> None:
    rows = [HEAD, ["MEC-001", "4.1 Enclosure", "The enclosure shall be sealed.", ""], ["MEC-002", "", "The enclosure shall be grey.", ""]]
    tree, _ = _tree(_xlsx(tmp_path / "m.xlsx", {"S": rows}, merge=[("S", "B2:B3")]))
    assert _under(tree) == {"Enclosure": ["MEC-001", "MEC-002"]}


def test_several_sheets_and_a_repeated_header_row(tmp_path: Path) -> None:
    second = [HEAD, ["ELE-01", "5.1 Power", "The unit shall run on 28 V DC.", ""], HEAD, ["ELE-02", "5.2 Wiring", "Wires shall be labelled.", ""]]
    tree, _ = _tree(_xlsx(tmp_path / "w.xlsx", {"Mechanical": ROWS, "Electrical": second}))
    under = _under(tree)
    assert under["Power"] == ["ELE-01"] and under["Wiring"] == ["ELE-02"] and under["Enclosure"] == ["MEC-001", "MEC-002", "MEC-003"]
    assert sum(len(v) for v in under.values()) == 7  # none dropped, none duplicated


def test_rows_before_any_section_value_are_kept_under_a_generated_epic_never_dropped(tmp_path: Path) -> None:
    rows = [HEAD, ["GEN-01", "", "The unit shall be marked.", ""], ["MEC-001", "4.1 Enclosure", "The enclosure shall be sealed.", ""]]
    tree, _ = _tree(_xlsx(tmp_path / "a.xlsx", {"S": rows}))
    reqs = {n.customer_id for n in tree.nodes if n.type == WorkItemType.REQUIREMENT}
    assert reqs == {"GEN-01", "MEC-001"}
    assert all(n.mapping_artifact for n in tree.nodes if n.type == WorkItemType.EPIC and n.title != "Enclosure")


def test_a_table_without_a_section_column_still_reads_every_row(tmp_path: Path) -> None:
    rows = [["Requirement ID", "Requirement"], ["A-1", "The unit shall start."], ["A-2", "The unit shall stop."]]
    path = _xlsx(tmp_path / "n.xlsx", {"S": rows})
    doc = dispatch_by_extension(path.name, str(path))
    units = E.units_of(doc)
    answer = {"sections": [], "requirements": [], "attachments": [], "left_out": []}
    for u in units:
        cells = u.text.split(" | ")
        if u.kind == "table_row" and cells[0].startswith("A-"):
            answer["requirements"].append({"key": f"r{u.id}", "unit": u.id, "end_unit": u.id, "start": cells[1][:12], "end": cells[1][-6:], "code": cells[0], "parent": None})
        else:
            answer["left_out"].append({"from_unit": u.id, "to_unit": u.id})
    contract = E.assemble(units, answer).contract()
    tree = build_baseline_tree(doc.model_copy(update={"structure_reading": {"contract": contract}}, deep=True))
    assert sorted(n.customer_id for n in tree.nodes if n.type == WorkItemType.REQUIREMENT) == ["A-1", "A-2"]


def test_a_section_title_and_a_requirement_claiming_the_same_cell_is_still_refused(tmp_path: Path) -> None:
    # The overlap protection stays: a section titled with the statement's own words is two places for one text.
    rows = [HEAD, ["MEC-001", "4.1 Enclosure", "The enclosure shall be sealed.", ""]]
    path = _xlsx(tmp_path / "o.xlsx", {"S": rows})
    doc = dispatch_by_extension(path.name, str(path))
    units = E.units_of(doc)
    row = next(u for u in units if "MEC-001" in u.text)
    answer = {
        "sections": [{"key": "s", "title_unit": row.id, "title": "The enclosure shall be sealed.", "parent": None}],
        "requirements": [{"key": "r", "unit": row.id, "end_unit": row.id, "start": "The enclosure shall", "end": "be sealed.", "code": "MEC-001", "parent": "s"}],
        "attachments": [], "left_out": [{"from_unit": u.id, "to_unit": u.id} for u in units if u.id != row.id],
    }  # fmt: skip
    assert "overlapping_spans" in E.validate(answer, units, set(), set())


def test_a_large_sheet_keeps_every_row(tmp_path: Path) -> None:
    rows = [HEAD] + [[f"L-{i:04d}", f"{1 + i // 100}.1 Group {1 + i // 100}", f"The item {i} shall respond within {i % 50 + 1} ms.", ""] for i in range(1500)]
    tree, _ = _tree(_xlsx(tmp_path / "big.xlsx", {"S": rows}))
    reqs = [n.customer_id for n in tree.nodes if n.type == WorkItemType.REQUIREMENT]
    assert len(reqs) == 1500 and len(set(reqs)) == 1500
    assert len([n for n in tree.nodes if n.type == WorkItemType.EPIC and not n.mapping_artifact]) == 15


def test_a_requirements_tables_type_and_discipline_columns_fill_those_fields(tmp_path: Path) -> None:
    from docx import Document

    d = Document()
    d.add_heading("4 Mechanical Requirements", level=1)
    d.add_heading("4.1 Enclosure", level=2)
    t = d.add_table(rows=3, cols=5)
    for c, h in enumerate(["Requirement ID", "Requirement", "Status/Owner", "Requirement Type", "Discipline"]):
        t.rows[0].cells[c].text = h
    for r, row in enumerate([["MEC-001", "The enclosure shall be sealed to IP65.", "Approved", "Functional", "Mechanical"], ["MEC-002", "The enclosure shall be grey.", "Draft", "", ""]], 1):
        for c, v in enumerate(row):
            t.rows[r].cells[c].text = v
    path = tmp_path / "m.docx"
    d.save(path)
    doc = dispatch_by_extension(path.name, str(path))
    units = E.units_of(doc)
    by = lambda text: next(u.id for u in units if text in u.text)  # noqa: E731
    answer = {
        "sections": [{"key": "c4", "title_unit": by("4 Mechanical"), "title": None, "parent": None}, {"key": "s1", "title_unit": by("4.1 Enclosure"), "title": None, "parent": "c4"}],
        "requirements": [
            {"key": "r1", "unit": by("MEC-001"), "end_unit": by("MEC-001"), "start": "The enclosure shall be sealed", "end": "to IP65.", "code": "MEC-001", "parent": "s1"},
            {"key": "r2", "unit": by("MEC-002"), "end_unit": by("MEC-002"), "start": "The enclosure shall be grey", "end": "be grey.", "code": "MEC-002", "parent": "s1"},
        ],
        "attachments": [], "left_out": [{"from_unit": by("Requirement ID"), "to_unit": by("Requirement ID")}],
    }  # fmt: skip
    contract = E.assemble(units, answer).contract()
    tree = build_baseline_tree(doc.model_copy(update={"structure_reading": {"contract": contract}}, deep=True))
    reqs = {n.customer_id: n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT}
    assert (reqs["MEC-001"].requirement_type, reqs["MEC-001"].discipline) == ("Functional", "Mechanical")
    assert (reqs["MEC-002"].requirement_type, reqs["MEC-002"].discipline) == (None, None)
    # A workflow column (Status/Owner) is not description (owner decision 2026-12-17); the columns that fill fields keep their lines.
    assert "Status/Owner" not in reqs["MEC-001"].description and "Approved" not in reqs["MEC-001"].description
    assert "Requirement Type: Functional" in reqs["MEC-001"].description and reqs["MEC-001"].title == "The enclosure shall be sealed to IP65."
    assert [n.title for n in tree.nodes if n.type == WorkItemType.FEATURE] == ["Enclosure"]
    assert not [n for n in tree.nodes if n.mapping_artifact]
