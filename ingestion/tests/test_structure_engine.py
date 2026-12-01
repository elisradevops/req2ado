"""The new structure engine (app.structure.engine), isolated and inactive: its contract with the model, its one builder, its source
spans and its integrity policy. Answers come from the truth of the synthetic documents (experiments/structure_eval), never from a
model."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.structure import engine as E
from experiments.structure_eval import docs as D
from experiments.structure_eval.run import load, oracle_ask, truth_of

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "experiments" / "structure_eval" / "data"
DOCS = {**D.FILES, **D.LARGE, "tv_twin": "tv_twin_spec.pdf"}


@pytest.fixture(scope="module")
def units() -> dict[str, list[E.Unit]]:
    return {name: E.units_of(load(DATA / file)) for name, file in DOCS.items()}


def read(units: dict, name: str, window: int = 40000) -> E.Structure:
    return E.read_structure(units[name], oracle_ask(units[name], truth_of(name)), max_chars=window)


def by_code(st: E.Structure, code: str) -> E.Requirement:
    return next(r for r in st.requirements if r.code == code)


def _label(st: E.Structure, key: str) -> str:
    section = next((s for s in st.sections if s.key == key), None)
    if section is not None:
        return st.units[section.title_unit].text
    return next(r.code or r.statement for r in st.requirements if r.key == key)


# -- every character accounted for, at any window size ------------------------------------------------------------------------------


@pytest.mark.parametrize("name", list(DOCS))
@pytest.mark.parametrize("window", [40000, 1500])
def test_every_document_reads_cleanly_at_any_window_size(units, name: str, window: int) -> None:
    st = read(
        units, name, window
    )  # the builder asserts that every non-blank character is placed exactly once
    assert st.findings == []
    assert len(st.requirements) == sum(1 for n in truth_of(name) if n.kind == "requirement")


def test_window_boundaries_do_not_change_the_structure(units) -> None:
    whole, split = read(units, "tv_twin"), read(units, "tv_twin", 600)
    assert whole.windows == 1 and split.windows > 50

    def shape(st: E.Structure) -> list[tuple]:
        return [
            (r.code, r.statement, r.parent and _label(st, r.parent), [st.text(s) for s in r.trace])
            for r in st.requirements
        ]

    assert shape(split) == shape(whole)


def test_nested_requirements_keep_their_parents_across_many_windows(units) -> None:
    """d7: 400 requirements, 240 of them refining another (".a", ".b", ".a.1"), read in windows small enough that parents and
    children are often in different windows. Every parent is the one the document gives."""
    st = read(units, "d7_large_nested", 1500)
    assert st.windows > 25
    for r in st.requirements:
        parent = _label(st, r.parent)
        if r.code.count(".") >= 1:
            assert parent == r.code.rsplit(".", 1)[0], r.code
        else:
            assert parent.split(" ", 1)[1].split(" of ")[0] in D.D7_SECTIONS, (
                r.code
            )  # "1.1 Start-up of power"


def test_the_active_hierarchy_sent_to_a_window_is_bounded_by_depth_not_by_length(units) -> None:
    heads: list[str] = []
    ask = oracle_ask(units["d7_large_nested"], truth_of("d7_large_nested"))

    def spy(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        heads.append(user.split("Units:\n")[0] if "Units:\n" in user else "")
        return ask(system, user, schema)

    E.read_structure(units["d7_large_nested"], spy, max_chars=1500)
    assert (
        max(h.count("\n") for h in heads) <= 10
    )  # two sections and up to three requirements, with their labels


# -- source spans inside a unit -------------------------------------------------------------------------------------------------------


def test_a_statement_inside_a_table_cell_has_its_own_span_and_its_identifier_another(units) -> None:
    st = read(units, "d3_tables")
    r = by_code(st, "nav.001")
    assert r.statement == "The receiver shall report its position ten times per second."
    assert st.text(r.code_span) == "nav.001" and r.code_span.unit == r.statement_spans[0].unit
    assert st.units[r.unit].text.endswith("| Test")
    assert any(
        sp.unit == r.unit and st.text(sp).strip(" |") == "Test" for sp, _ in st.context
    )  # kept, as context


def test_a_note_in_the_statements_own_paragraph_is_a_note(units) -> None:
    st = read(units, "d5_multi")
    r = by_code(st, "BRK-10")
    assert r.statement.endswith("on a 20 percent slope.") and "Note" not in r.statement
    assert [st.text(n) for n in r.notes] == ["Note: the slope test uses the maximum payload."]


def test_several_requirements_in_one_paragraph_are_cut_at_their_starts(units) -> None:
    st = read(units, "d5_multi")
    first = [by_code(st, c) for c in ("BRK-1", "BRK-2", "BRK-3")]
    assert len({r.unit for r in first}) == 1
    assert [r.statement for r in first] == [
        "The service brake shall stop the loaded bicycle from 25 km/h within 7 m.",
        "The service brake shall be operable with one hand.",
        "The lever force shall not exceed 200 N.",
    ]
    assert all(st.text(r.code_span) == r.code for r in first)


def test_trace_lines_are_kept_apart_from_the_statement(units) -> None:
    st = read(units, "d6_file2_shape")
    r = by_code(st, "SRS-101")
    assert "FDF Requirements" not in r.statement
    assert [st.text(t) for t in r.trace] == ["FDF Requirements: FDF-12, FDF-19"]


def test_the_contract_gives_every_consumer_field_with_source_references(units) -> None:
    contract = read(units, "d3_tables").contract()
    r = next(x for x in contract["requirements"] if x["customer_id"] == "nav.002")
    assert set(r) == {"key", "customer_id", "customer_id_ref", "statement", "statement_refs", "notes", "trace", "parent",
                      "parent_kind", "section_path"}  # fmt: skip
    assert r["parent_kind"] == "section" and r["section_path"] == ["Navigation"]
    ref = r["statement_refs"][0]
    assert ref["source"].startswith("table:") and ref["text"] == r["statement"]
    assert r["customer_id_ref"]["text"] == "nav.002"


# -- revision marks: layout evidence only -------------------------------------------------------------------------------------------


def test_a_revision_bar_in_the_margin_is_a_signal_and_the_source_offset_is_kept(units) -> None:
    marked = [u for u in units["d6_file2_shape"] if u.mark]
    assert len(marked) == 6
    assert all(not u.text.startswith("|") and u.offset > 0 for u in marked)


def test_legitimate_pipes_are_never_taken_for_revision_bars(tmp_path) -> None:
    """A pipe at the start of a line inside the text column (a PDF), a pipe line in Markdown, and table rows stay text."""
    from reportlab.pdfgen import canvas

    pdf = tmp_path / "pipes.pdf"
    c = canvas.Canvas(str(pdf), pagesize=(595, 842))
    c.setFont("Helvetica", 11)
    c.drawString(72, 780, "The unit shall accept the commands below.")
    c.drawString(72, 760, "| Mode | Meaning |")
    c.drawString(72, 740, "| A | automatic |")
    c.save()
    md = tmp_path / "pipes.md"
    md.write_text(
        "# Modes\n\n| Mode | Meaning |\n\nThe unit shall show the mode.\n", encoding="utf-8"
    )
    for path in (pdf, md):
        units = E.units_of(load(path))
        assert units and all(u.mark is None and u.offset == 0 for u in units)
    assert all(
        u.mark is None for u in E.units_of(load(DATA / "tv_twin_spec.pdf")) if u.kind == "table_row"
    )


# -- integrity policy ---------------------------------------------------------------------------------------------------------------


def test_a_dropped_coded_requirement_is_a_finding_that_blocks_write_back(units) -> None:
    ask = oracle_ask(units["tv_twin"], truth_of("tv_twin"))

    def dropping(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        answer, usage = ask(system, user, schema)
        answer["requirements"] = [r for r in answer["requirements"] if r["code"] != "men_4"]
        answer["attachments"] = [
            a
            for a in answer["attachments"]
            if any(a["owner"] == r["key"] for r in answer["requirements"])
        ]
        return answer, usage

    st = E.read_structure(units["tv_twin"], dropping)
    assert [(f.code, f.blocks_write) for f in st.findings] == [
        ("coded_unit_not_a_requirement", True)
    ]
    assert "men_4" not in {r.code for r in st.requirements}  # never invented back


def test_an_invalid_answer_is_asked_once_more_then_stops_the_reading(units) -> None:
    calls: list[int] = []

    def broken(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        calls.append(1)
        return {"sections": [], "requirements": [{"key": "r", "unit": 9999, "start": "x", "code": None, "end_unit": 9999,
                                                  "end": "x", "parent": None}], "attachments": [], "left_out": []}, {}  # fmt: skip

    with pytest.raises(E.StructureReadFailed) as failed:
        E.read_structure(units["d5_multi"], broken)
    assert len(calls) == 2 and failed.value.problems == ["requirement_unit_outside_window"]


def test_a_second_answer_that_is_valid_is_used(units) -> None:
    good = oracle_ask(units["d5_multi"], truth_of("d5_multi"))
    answers = iter([({"sections": "not a list"}, {}), None])

    def flaky(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        first = next(answers)
        return first if first is not None else good(system, user, schema)

    st = E.read_structure(units["d5_multi"], flaky)
    assert st.calls == 2 and len(st.requirements) == 5


@pytest.mark.parametrize(
    ("change", "problem"),
    [
        (lambda a: a.pop("left_out"), "missing_fields"),
        (
            lambda a: a["requirements"][0].update(start="words that are not in the unit"),
            "start_not_found",
        ),
        (
            lambda a: a["requirements"][0].update(end="words that are not in the unit"),
            "end_not_found",
        ),
        (lambda a: a["requirements"][0].update(code="XYZ-999"), "code_not_in_text"),
        (lambda a: a["requirements"][0].update(parent="nobody"), "unknown_parent"),
        (
            lambda a: a["attachments"].append(
                {"unit": 0, "start": "x", "end": "x", "kind": "note", "owner": "nobody"}
            ),
            "bad_attachment",
        ),
        (
            lambda a: a["attachments"][0].update(start="words that are not in the unit"),
            "attachment_not_found",
        ),
    ],
)
def test_validation_names_each_problem(units, change, problem: str) -> None:
    window = units["d6_file2_shape"]
    answer, _ = oracle_ask(window, truth_of("d6_file2_shape"))(
        E.SYSTEM, E.window_text(window, [], []), E.SCHEMA
    )
    change(answer)
    assert problem in E.validate(answer, window, set(), set())


def test_a_cut_off_answer_is_invalid(units) -> None:
    good = oracle_ask(units["d5_multi"], truth_of("d5_multi"))

    def cut(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        answer, _ = good(system, user, schema)
        return answer, {"finishReason": "length"}

    with pytest.raises(E.StructureReadFailed) as failed:
        E.read_structure(units["d5_multi"], cut)
    assert "cut_off" in failed.value.problems


def test_content_no_answer_claims_is_kept_as_context(units) -> None:
    """A model that attaches no trace loses nothing: the trace lines stay, as context of their section."""
    ask = oracle_ask(units["d6_file2_shape"], truth_of("d6_file2_shape"))

    def no_attachments(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        answer, usage = ask(system, user, schema)
        answer["attachments"] = []
        return answer, usage

    st = E.read_structure(units["d6_file2_shape"], no_attachments)
    assert all(not r.trace for r in st.requirements)
    assert sum(1 for sp, _ in st.context if st.text(sp).startswith("FDF Requirements")) == 7


def test_the_schema_is_portable_across_model_vendors() -> None:
    from app.survey.portable_schema import portable_schema_violations

    assert portable_schema_violations(E.SCHEMA["schema"]) == []


def test_the_application_reaches_the_engine_only_through_its_integration_seams() -> None:
    """Inactive by default (owner decision 2026-12-01): the application uses the engine only through these seams, and each one acts only
    when a job carries a claimed reading (CanonicalDoc.structure_reading), which only the reading routes can give, and those refuse while
    STRUCTURE_ENGINE / STRUCTURE_READING_STORAGE_AUTHORIZED are off (tests/test_structure_integration.py)."""
    importers = sorted(
        p.relative_to(ROOT).as_posix()
        for p in (ROOT / "app").rglob("*.py")
        if "app/structure/" not in p.as_posix()
        and any(m in p.read_text(encoding="utf-8") for m in ("from app.structure", "import app.structure"))
    )
    assert importers == ["app/leveling/llm_leveling.py", "app/leveling/tree_builder.py", "app/main.py"]


# -- window size and bounded splitting on a cut-off answer (validation of 2026-12-01) -------------------------------------------


def test_the_default_window_is_12000_characters_and_never_more_than_the_answer_budget_allows() -> None:
    assert E.DEFAULT_WINDOW_CHARS == 12_000
    assert E.window_chars_for(None, None) == 12_000
    assert E.window_chars_for(None, 8_000) == 8_000  # a model that can write 8k tokens reads 8k-character windows
    assert E.window_chars_for(30_000, 20_000) == 20_000  # a validation run may ask for more, never past the budget
    assert E.window_chars_for(5_000, 20_000) == 5_000


def test_a_cut_off_window_is_split_and_its_halves_read_in_order_keeping_the_hierarchy(units) -> None:
    name = "d7_large_nested"
    good = oracle_ask(units[name], truth_of(name))
    seen: list[int] = []

    def cuts_large_windows(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        size = user.count("\n[")
        seen.append(size)
        if size > 60:  # the answer ran out of room: a truncated, unusable answer (the oracle, which keeps state, is not asked)
            return {}, {"finishReason": "length"}
        return good(system, user, schema)

    whole = read(units, name, window=12_000)
    split = E.read_structure(units[name], cuts_large_windows, max_chars=12_000)
    assert split.windows > whole.windows  # some windows were read as halves
    # Same requirements under the same parents (keys are window-scoped labels, so parents are compared by what they name).
    assert [(r.code, _label(split, r.parent) if r.parent else None) for r in split.requirements] == [
        (r.code, _label(whole, r.parent) if r.parent else None) for r in whole.requirements
    ]
    assert len(split.requirements) == 400


def test_splitting_is_bounded_and_a_window_still_cut_off_stops_the_reading(units) -> None:
    calls: list[int] = []

    def always_cut(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        calls.append(1)
        return {}, {"finishReason": "length"}

    with pytest.raises(E.StructureReadFailed) as failed:
        E.read_structure(units["d5_multi"], always_cut)
    assert "cut_off" in failed.value.problems
    # 1 window -> 2 halves -> the first half's 2 quarters; the first quarter, still cut, is asked once more and stops it.
    assert len(calls) <= 1 + 2 + 2


def test_the_answer_budget_is_the_models_own(monkeypatch) -> None:
    import app.leveling.model_caps as caps

    sent: list[int] = []

    class Client:
        _model = "some-model"

        def _params(self, schema=None, max_tokens=None):  # noqa: ANN001, ANN202
            sent.append(max_tokens)
            return {}

        def _post_chat(self, call, params, user_id):  # noqa: ANN001, ANN202
            class R:
                def raise_for_status(self) -> None: ...

                def json(self) -> dict:
                    return {"content": "{}", "finishReason": "stop"}

            return R()

    monkeypatch.setattr(caps, "output_token_budget", lambda model: 8_192 if model == "some-model" else 20_000)
    E.client_ask(Client(), "u1")("s", "u", {})
    assert sent == [8_192]
