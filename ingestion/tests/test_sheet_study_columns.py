"""A Hebrew-headed requirements sheet with a column of outline numbers (owner finding 2026-12-29): the model names that column, so it
builds the levels and never lands in a requirement's title or text."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from app.leveling import sheet_study as study
from app.loaders.xlsx_loader import load_xlsx
from app.prompts import load_prompt
from app.survey._response_schemas import sheet_study_schema
from app.workitem.model import WorkItemMode, WorkItemType

MOCK = Path(__file__).parent / "fixtures" / "mock_hebrew_headers_requirements.xlsx"
ANSWER = {
    "kind": "requirements_list",
    "summary": "Requirements by section.",
    "header_rows": 1,
    "id_column": 2,
    "title_column": 3,
    "section_column": 1,
    "text_columns": [4],
    "group_columns": [],
}


@pytest.fixture
def table():
    return load_xlsx(str(MOCK)).tables[0]


def _mapped(table, **over):
    plan = study.validate_sheet_plan({**ANSWER, **over}, study._grid(table))
    assert not isinstance(plan, str), plan
    return plan, study.rows_from_sheet_plan(table, plan)


def test_the_model_is_asked_for_the_section_number_column() -> None:
    assert "section_column" in sheet_study_schema()["schema"]["required"]


def test_the_named_section_column_builds_the_levels(table) -> None:
    plan, mapping = _mapped(table)
    assert plan.section_column == 1
    assert "Section 4.1.3" in [r.label for r in mapping.rows if r.node_type != "Requirement"]


@pytest.mark.parametrize("over", [{"text_columns": [1, 4]}, {"title_column": 1}, {"group_columns": [1]}])
def test_the_section_column_is_never_also_a_title_text_or_group(table, over) -> None:
    plan, mapping = _mapped(table, **over)
    assert plan.section_column == 1 and plan.title_column != 1
    assert 1 not in plan.text_columns and 1 not in plan.group_columns
    assert not any(r.label.startswith("4.1") for r in mapping.rows if r.node_type == "Requirement")


def test_code_does_not_pick_a_section_column_the_model_left_out(table) -> None:
    plan, _ = _mapped(table, section_column=None)
    assert plan.section_column is None


class Answers:
    """A model that gives its answers in turn and keeps the samples it was shown."""

    def __init__(self, *answers: dict) -> None:
        self.answers, self.samples = list(answers), []

    def study_spreadsheet(self, sample, user_id=None, problem=None):  # noqa: ANN001, ANN201
        self.samples.append(sample if problem is None else {**sample, "previousAnswerProblem": problem})
        return self.answers[min(len(self.samples), len(self.answers)) - 1]


def test_a_text_column_of_numbers_is_asked_about_again(table) -> None:
    client = Answers({**ANSWER, "section_column": None, "text_columns": [1, 4]}, ANSWER)
    mapping = study.study_sheet(table, client)
    assert len(client.samples) == 2 and "column 1" in client.samples[1]["previousAnswerProblem"]
    assert mapping.plan.section_column == 1 and mapping.unclear is None


def test_the_same_wrong_column_twice_is_reported(table) -> None:
    wrong = {**ANSWER, "section_column": None, "text_columns": [1, 4]}
    mapping = study.study_sheet(table, Answers(wrong, wrong))
    assert mapping.rows and "column 1" in mapping.unclear


def test_a_text_column_of_sentences_is_asked_about_once(table) -> None:
    client = Answers(ANSWER)
    assert study.study_sheet(table, client).unclear is None and len(client.samples) == 1


@pytest.mark.parametrize("text", ["4.1.1", "RR-REQ-104", "12", "", "A.3"])
def test_numbers_and_codes_are_not_words(text) -> None:
    assert not study.holds_words(text)


@pytest.mark.parametrize("text", ["The unit shall start.", "המערכת תאתחל", "系统应在十秒内完成自检并报告任何硬件故障"])
def test_sentences_in_any_script_are_words(text) -> None:
    assert study.holds_words(text)


def test_an_item_whose_text_is_only_a_number_is_not_sent_for_grading() -> None:
    from app.leveling.scoring import _gradable

    numbered = SimpleNamespace(statement="4.1.1", description="4.1.1\nנוסח מוצע: The unit shall start.")
    written = SimpleNamespace(statement=None, description="The unit shall start.")
    assert _gradable([numbered, written]) == [written]


def test_the_title_is_the_title_and_the_text_column_is_written_bare(table) -> None:
    _, mapping = _mapped(table)
    first = next(r for r in mapping.rows if r.node_type == "Requirement")
    assert first.stated_title == "System Power-On Self-Test"
    assert first.label.startswith("The system shall execute")


def test_a_title_column_holding_the_requirement_itself_stays_in_the_text(table) -> None:
    _, mapping = _mapped(table, title_column=4, text_columns=[3])
    first = next(r for r in mapping.rows if r.node_type == "Requirement")
    assert first.label.startswith("The system shall execute")


@pytest.mark.parametrize("number", [2, 5])
def test_each_requirement_knows_its_sheet_and_row(table, number) -> None:
    _, mapping = _mapped(table)
    ref = [r for r in mapping.rows if r.node_type == "Requirement"][number - 2].source_ref
    assert (ref.sheet, ref.row) == ("Requirements", number)


def test_the_canonical_reading_builds_the_levels_and_knows_each_row() -> None:
    from app.structure import engine as E
    from app.structure.explicit import explicit_preset
    from app.structure.integration import canonical_tree

    doc = load_xlsx(str(MOCK))
    units = E.units_of(doc)
    preset = explicit_preset(doc, units, sheet_client=Answers(ANSWER))
    contract = E.read_structure(units, lambda *a, **k: pytest.fail("the preset reads every row"), preset=preset).contract()
    tree = canonical_tree(doc.model_copy(update={"structure_reading": {"contract": contract}}, deep=True), WorkItemMode.SURVEY)

    first = next(n for n in tree.nodes if n.customer_id == "RR-REQ-104")
    assert first.title == "System Power-On Self-Test" and first.statement.startswith("The system shall execute")
    assert first.description == first.statement
    assert (first.source_ref.sheet, first.source_ref.row) == ("Requirements", 2)
    assert any(n.title == "Section 4.1.3" for n in tree.nodes)
    # A level groups many rows, so it names none of them.
    assert all(n.source_ref.row is None for n in tree.nodes if n.type != WorkItemType.REQUIREMENT)


def test_the_prompt_names_every_kind_the_answer_may_give() -> None:
    """A real model given the sheet answered kind "list" when free and "other" when held to the schema: the prompt never said
    "requirements_list" (2026-12-29)."""
    prompt = load_prompt("study_spreadsheet")
    for kind in sheet_study_schema()["schema"]["properties"]["kind"]["enum"]:
        assert f'"{kind}"' in prompt


def test_a_sheet_the_model_declines_is_reported_as_read_by_fixed_rules() -> None:
    from app.structure import engine as E
    from app.structure.explicit import explicit_preset

    doc = load_xlsx(str(MOCK))
    preset = explicit_preset(doc, E.units_of(doc), sheet_client=Answers({"kind": "other"}))
    assert preset is not None
    assert [w for w in preset.notices if w["kind"] == "spreadsheet_read_by_code"]


def test_the_sections_to_name_follow_the_models_reading(table) -> None:
    from app.leveling.file_context import build_file_context, orientation_request

    plan, _ = _mapped(table)
    context = build_file_context([table], document_format="xlsx")
    assert "4.1 | " in orientation_request(context, [table], {table.id: plan})
