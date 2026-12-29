"""A refusal or unusable answer is asked again with the reason; rows that only name a section become levels; unread columns are named."""

from __future__ import annotations

from app.canonical.model import SourceRef, Table, TableCell
from app.leveling.sheet_study import describe_plan, study_sheet, validate_sheet_plan

GRID = [
    ["ID", "Requirement", "Owner"],
    ["4.1 Power", "", ""],
    ["R-1", "The unit shall start within ten seconds.", "Dana"],
    ["4.2 Network", "", ""],
    ["R-2", "The unit shall report its link state.", "Noa"],
]


def table_of(grid: list[list[str]]) -> Table:
    return Table(id="t1", cells=[[TableCell(text=v) for v in row] for row in grid], source_ref=SourceRef(document_path="s.xlsx", start_offset=0, end_offset=1))


PLAN = {
    "kind": "requirements_list", "summary": "s", "header_rows": 1, "id_column": 0, "title_column": None,
    "section_column": None, "text_columns": [1], "group_columns": [], "section_rows": "only_one_cell_filled",
}


class Client:
    def __init__(self, *answers: dict) -> None:
        self.answers, self.problems = list(answers), []

    def study_spreadsheet(self, sample, user_id=None, problem=None):
        self.problems.append(problem)
        return self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]


def test_a_refusal_is_asked_again_with_its_reason() -> None:
    client = Client({"kind": "other"}, PLAN)
    mapping = study_sheet(table_of(GRID), client)
    assert mapping.rows is not None
    assert client.problems[0] is None and "other than a list" in client.problems[1]


def test_a_second_refusal_stands() -> None:
    client = Client({"kind": "other"})
    assert study_sheet(table_of(GRID), client).rows is None
    assert len(client.problems) == 2


def test_section_rows_become_levels_not_requirements() -> None:
    mapping = study_sheet(table_of(GRID), Client(PLAN))
    requirements = [r for r in mapping.rows if r.node_type == "Requirement"]
    assert [r.stated_customer_id for r in requirements] == ["R-1", "R-2"]
    assert [mapping.rows[r.parent_index].label for r in requirements] == ["4.1 Power", "4.2 Network"]


def test_columns_given_no_role_are_named() -> None:
    table = table_of(GRID)
    plan = validate_sheet_plan(PLAN, [[c.text for c in row] for row in table.cells])
    assert describe_plan(table, plan)["unused"] == ["Owner"]
