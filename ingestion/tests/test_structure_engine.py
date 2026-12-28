"""The new structure engine (app.structure.engine), isolated and inactive: its contract with the model, its one builder, its source
spans and its integrity policy. Answers come from the truth of the synthetic documents (experiments/structure_eval), never from a
model."""

from __future__ import annotations

import json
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


def test_a_coded_requirement_the_model_left_out_is_a_finding_too(units) -> None:
    # F-HF4 (2026-12-02, ported 2026-12-18): a coded requirement put in a left-out range was dropped without any finding.
    ask = oracle_ask(units["tv_twin"], truth_of("tv_twin"))

    def leaving_out(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        answer, usage = ask(system, user, schema)
        dropped = [r for r in answer["requirements"] if r["code"] == "men_4"]
        answer["requirements"] = [r for r in answer["requirements"] if r["code"] != "men_4"]
        answer["attachments"] = [a for a in answer["attachments"] if any(a["owner"] == r["key"] for r in answer["requirements"])]
        answer["left_out"] += [{"from_unit": r["unit"], "to_unit": r.get("end_unit", r["unit"])} for r in dropped]
        return answer, usage

    st = E.read_structure(units["tv_twin"], leaving_out)
    assert ("coded_unit_not_a_requirement", True) in [(f.code, f.blocks_write) for f in st.findings]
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


# Owner finding 2026-12-13: a long reading (several model calls of minutes each) showed nothing but a spinner, then failed at 5 minutes.
# The reading says how far it is: parts done of the parts known so far (a part cut off is read as two, so the total can grow).
def test_the_reading_reports_each_part_as_it_is_done(units) -> None:
    name = "d7_large_nested"
    progress: list[tuple[int, int]] = []
    st = E.read_structure(units[name], oracle_ask(units[name], truth_of(name)), max_chars=1500, on_progress=lambda d, t, *_: progress.append((d, t)))
    assert progress[0][0] == 0 and progress[0][1] > 1  # said before the first model call
    assert [d for d, _ in progress] == list(range(len(progress)))  # one step per part, none skipped
    assert progress[-1] == (st.windows, st.windows)  # ends at every part read
    assert all(d <= t for d, t in progress)


# Owner finding 2026-12-13: on a slow model one part's call ran past the route's time limit (production's proxy cuts a call at about 300 s)
# and was sent again, identical, for minutes. A part that runs out of time is read as two smaller ones, never sent again as it was.
def test_a_part_that_runs_out_of_time_is_read_as_two_and_the_reading_is_the_same(units) -> None:
    name = "d7_large_nested"
    good = oracle_ask(units[name], truth_of(name))
    sizes: list[int] = []

    def slow_on_large_parts(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        size = user.count("\n[") + user.startswith("[")  # every unit line, the first one too
        sizes.append(size)
        if size > 60:
            raise E.CallTimedOut()
        return good(system, user, schema)

    whole = read(units, name, window=12_000)
    split = E.read_structure(units[name], slow_on_large_parts, max_chars=12_000)
    assert split.windows > whole.windows
    assert [(r.code, _label(split, r.parent) if r.parent else None) for r in split.requirements] == [
        (r.code, _label(whole, r.parent) if r.parent else None) for r in whole.requirements
    ]
    # Never the same part twice: every part that timed out was followed by its first half.
    for before, after in zip(sizes, sizes[1:]):
        if before > 60:
            assert after == before // 2


def test_a_part_too_slow_even_alone_stops_the_reading_saying_so(units) -> None:
    def always_slow(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        raise E.CallTimedOut()

    with pytest.raises(E.StructureReadFailed) as failed:
        E.read_structure(units["d5_multi"], always_slow)
    assert failed.value.problems == ["too_slow"]


def test_a_structure_call_is_a_bounded_kind_and_its_time_out_is_its_own_error(monkeypatch) -> None:
    import app.leveling.model_caps as caps

    params_sent: list[dict] = []

    class Client:
        _model = "some-model"

        def _params(self, schema=None, max_tokens=None):  # noqa: ANN001, ANN202
            return {"maxTokens": max_tokens}

        def _post_chat(self, call, params, user_id):  # noqa: ANN001, ANN202
            params_sent.append(params)

            class R:
                status_code = 504

                def raise_for_status(self) -> None:
                    raise AssertionError("a timed-out part is its own error, not an HTTP failure")

            return R()

    monkeypatch.setattr(caps, "output_token_budget", lambda model: 8_192)
    with pytest.raises(E.CallTimedOut):
        E.client_ask(Client(), "u1")("s", "u", {})
    assert params_sent[0]["budgetKind"] == "structure"


# Parts sized by the model's measured speed: each is meant to take about the target time, well inside the call's time limit, so a slow
# model reads in more, smaller parts instead of running out of time; the same speed says how long the rest will take.
def _timed(units, name: str, seconds_per_kchar: float, clock: list[float]):
    good = oracle_ask(units[name], truth_of(name))
    sizes: list[int] = []

    def ask(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        sizes.append(len(user))
        clock[0] += seconds_per_kchar * len(user) / 1000
        return good(system, user, schema)

    return ask, sizes


def test_an_unmeasured_model_reads_a_small_first_part_then_parts_sized_by_its_speed(units) -> None:
    name = "d7_large_nested"
    clock = [0.0]
    ask, sizes = _timed(units, name, seconds_per_kchar=10.0, clock=clock)
    recorded: list[float] = []
    pace = E.Pace(seconds_per_kchar=None, target_seconds=60.0, record=recorded.append, clock=lambda: clock[0])
    st = E.read_structure(units[name], ask, max_chars=12_000, pace=pace)
    assert sizes[0] <= E.FIRST_PART_CHARS + 2_000  # the part's text plus the prompt's open hierarchy
    # At 10 s per 1,000 characters a 60 s part is about 6,000 characters: never the 12,000 a fast model would get.
    assert max(sizes[1:]) <= 6_000 + 2_000
    assert len(recorded) == st.windows and all(8.0 <= r <= 11.0 for r in recorded)  # the prompt around the part adds a little
    assert len(st.requirements) == 400  # the same reading


def test_a_measured_fast_model_keeps_the_full_part_size(units) -> None:
    name = "d7_large_nested"
    clock = [0.0]
    ask, sizes = _timed(units, name, seconds_per_kchar=0.5, clock=clock)
    pace = E.Pace(seconds_per_kchar=0.5, target_seconds=60.0, record=lambda s: None, clock=lambda: clock[0])
    E.read_structure(units[name], ask, max_chars=12_000, pace=pace)
    assert max(sizes) > 10_000  # 60 s at 0.5 s per 1,000 characters is far more than the 12,000 cap: the cap applies


def test_the_reading_says_how_long_the_rest_will_take_once_the_speed_is_known(units) -> None:
    name = "d7_large_nested"
    clock = [0.0]
    ask, _ = _timed(units, name, seconds_per_kchar=2.0, clock=clock)
    left: list[float | None] = []
    pace = E.Pace(seconds_per_kchar=None, target_seconds=60.0, record=lambda s: None, clock=lambda: clock[0])
    E.read_structure(units[name], ask, max_chars=12_000, pace=pace, on_progress=lambda d, t, s=None, *_: left.append(s))
    assert left[0] is None  # nothing measured yet: no figure invented
    known = [s for s in left[1:-1] if s is not None]
    assert known and all(a >= b for a, b in zip(known, known[1:]))  # counts down
    assert left[-1] == 0


def test_a_part_that_ran_out_of_time_teaches_the_pace_at_least_its_limit(units) -> None:
    clock = [0.0]
    recorded: list[float] = []

    def slow(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        clock[0] += 280.0
        raise E.CallTimedOut()

    pace = E.Pace(seconds_per_kchar=None, target_seconds=60.0, record=recorded.append, clock=lambda: clock[0])
    with pytest.raises(E.StructureReadFailed):
        E.read_structure(units["d5_multi"], slow, pace=pace)
    assert recorded and all(r > 0 for r in recorded)


def test_the_reading_says_what_it_has_found_so_far(units) -> None:
    name = "d7_large_nested"
    found: list[tuple[int, int]] = []
    st = E.read_structure(units[name], oracle_ask(units[name], truth_of(name)), max_chars=1500, on_progress=lambda d, t, s, f: found.append(f))
    assert found[0] == (0, 0)
    assert all(a[0] <= b[0] and a[1] <= b[1] for a, b in zip(found, found[1:]))  # only grows
    assert found[-1][1] == len(st.requirements)


def test_each_call_says_what_it_is_reading_before_it_is_sent() -> None:
    units = [
        E.Unit(id=0, kind="heading", text="1 Scope", level=1, page=None),
        E.Unit(id=1, kind="paragraph", text="About the unit.", level=None, page=None),
        E.Unit(id=2, kind="heading", text="2 " + "Video input " * 20, level=1, page=None),
    ]
    seen: list[dict] = []

    def ask(system, text, schema):  # noqa: ANN001, ANN202
        raise E.CallTimedOut("too long")

    with pytest.raises(E.StructureReadFailed):
        E.read_structure(units, ask, max_chars=12_000, on_call=seen.append)

    first = seen[0]
    assert (first["fromHeading"], first["attempt"], first["retryReason"], first["charsRead"]) == ("1 Scope", 1, None, 0)
    assert first["toHeading"].startswith("2 Video input") and len(first["toHeading"]) <= 80
    assert first["charsTotal"] > 0 and first["sectionTitles"] == []


def test_a_null_start_or_end_is_the_units_own_start_or_end() -> None:
    units = [
        E.Unit(id=0, kind="heading", text="1 Scope", level=1, page=None),
        E.Unit(id=1, kind="paragraph", text="R_1 The unit shall start at power-on.", level=None, page=None),
        E.Unit(id=2, kind="paragraph", text="R_2 The unit shall keep running and", level=None, page=None),
        E.Unit(id=3, kind="paragraph", text="shall log each restart.", level=None, page=None),
        E.Unit(id=4, kind="paragraph", text="Satisfies: SYS_1", level=None, page=None),
    ]
    answer = {
        "sections": [{"key": "s1", "title_unit": 0, "title": None, "parent": None}],
        "requirements": [
            {"key": "r1", "unit": 1, "start": None, "code": "R_1", "end_unit": 1, "end": None, "parent": "s1"},
            {"key": "r2", "unit": 2, "start": None, "code": "R_2", "end_unit": 3, "end": None, "parent": "s1"},
        ],
        "attachments": [{"unit": 4, "start": None, "end": None, "kind": "trace", "owner": "r2"}],
        "left_out": [],
    }
    assert E.validate(answer, units, set(), set()) == []

    read = E.read_structure(units, lambda *_: (answer, {}), max_chars=12_000)
    text = json.dumps(read.contract())
    assert len(read.contract()["requirements"]) == 2 and "start_not_found" not in text


def test_words_the_model_did_copy_are_still_checked() -> None:
    assert E.find_end("at the factory.", "at the warehouse.") == -1
    assert E.find_start("at the factory.", "") == -1


def test_an_earlier_requirement_listed_again_outside_the_part_is_dropped() -> None:
    ids = {5: E.Unit(id=5, kind="paragraph", text="R_2 New.", level=None, page=None)}
    old = {"key": "w0.r1", "unit": 1, "start": None, "end": None}
    new = {"key": "r2", "unit": 5, "start": None, "end": None}

    answer, dropped = E.drop_redeclared_requirements({"requirements": [old, new]}, {"w0.r1"}, ids)

    assert dropped == ["w0.r1"] and answer["requirements"] == [new]
    assert E.drop_redeclared_requirements({"requirements": [{**old, "unit": 5}]}, {"w0.r1"}, ids)[1] == []


def _u(i: int, text: str, kind: str = "paragraph") -> E.Unit:
    return E.Unit(id=i, kind=kind, text=text, level=1 if kind == "heading" else None, page=None)


def test_copied_words_are_never_found_inside_another_word() -> None:
    assert E.find_end("low bandwidth and then stop", "and") == len("low bandwidth and")
    assert E.find_end("low bandwidth", "and") == -1


def test_a_part_ends_before_a_heading_in_its_second_half() -> None:
    units = [_u(0, "a" * 100), _u(1, "b" * 100), _u(2, "2 Next", "heading"), _u(3, "c" * 100), _u(4, "d" * 100)]
    assert [[u.id for u in w] for w in E.windows(units, 420)] == [[0, 1], [2, 3, 4]]


def test_a_new_section_reusing_an_earlier_bare_key_keeps_its_heading() -> None:
    ids = {5: _u(5, "3 New chapter", "heading"), 6: _u(6, "3.1 Child", "heading")}
    answer = {"sections": [{"key": "sec-1", "title_unit": 5, "title": None, "parent": None},
                           {"key": "c", "title_unit": 6, "title": None, "parent": "sec-1"}], "requirements": []}

    out, kept = E.keep_headings_given_open_keys(answer, {"w0.sec-1"}, ids)

    assert kept == [5] and out["sections"][1]["parent"] == out["sections"][0]["key"] != "sec-1"


def test_a_later_parts_requirement_under_an_earlier_key_is_a_requirement_of_its_own() -> None:
    # Owner run 2026-12-28 (tv_twin_spec.doc): part 6 listed "bit_1" under the key part 5 gave "tst_2". Both items then carried one key:
    # one was left with its code only, the other got both statements, and the item was listed twice in the diff.
    units = [_u(0, "R_1 The remote shall pass a test. " + "a" * 300), _u(1, "R_2 The receiver shall run a self-test. " + "b" * 300)]

    def ask(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        second = "R_2" in user.split("[1]")[-1] and "[1]" in user
        key, unit, code = ("w0.r1", 1, "R_2") if second else ("r1", 0, "R_1")
        requirement = {"key": key, "unit": unit, "start": None, "code": code, "end_unit": unit, "end": None, "parent": None}
        return {"sections": [], "attachments": [], "left_out": [], "requirements": [requirement]}, {}

    st = E.read_structure(units, ask, max_chars=400)

    assert st.windows == 2
    assert len({r.key for r in st.requirements}) == 2
    assert [(r.code, r.statement.split()[0]) for r in st.requirements] == [("R_1", "R_1"), ("R_2", "R_2")]


def test_a_loose_list_line_under_a_requirement_is_flagged_without_blocking() -> None:
    units = [_u(0, "R_1 The unit shall support:"), _u(1, "a.\tHDMI"), _u(2, "SYS_33"), _u(3, "Plain text.")]
    answer = {"sections": [], "attachments": [], "left_out": [],
              "requirements": [{"key": "r1", "unit": 0, "start": None, "code": "R_1", "end_unit": 0, "end": None, "parent": None}]}

    found = E.read_structure(units, lambda *_: (answer, {}), max_chars=12_000).contract()["findings"]

    assert [(f["unit"], f["blocks_write"]) for f in found if f["code"] == "line_beside_requirement"] == [(1, False), (2, False)]


def test_the_second_try_is_told_which_item_had_words_not_found() -> None:
    ids = {0: _u(0, "R_1 The unit shall start.")}
    note = E.missing_words_note({"requirements": [{"unit": 0, "end_unit": 0, "start": None, "end": "io1"}], "attachments": []}, ids)
    assert "requirement at unit 0: 'end'" in note and "io1" not in note


def test_every_warning_kind_has_a_severity() -> None:
    from app.workitem.model import WARNING_SEVERITY, WarningKind

    assert set(WarningKind) - set(WARNING_SEVERITY) == set()


def test_loose_lines_become_a_warning_on_the_items() -> None:
    from app.structure.adapter import nodes_from_contract
    from app.workitem.model import WorkItemMode

    units = [_u(0, "R_1 The unit shall support:"), _u(1, "a.\tHDMI")]
    answer = {"sections": [], "attachments": [], "left_out": [],
              "requirements": [{"key": "r1", "unit": 0, "start": None, "code": "R_1", "end_unit": 0, "end": None, "parent": None}]}
    contract = E.read_structure(units, lambda *_: (answer, {}), max_chars=12_000).contract()

    _, warnings = nodes_from_contract(contract, document_path="a.docx", doc_title="a", mode=WorkItemMode.BASELINE)

    assert [w.kind.value for w in warnings if w.kind.value == "lines_beside_requirements"] == ["lines_beside_requirements"]


def test_a_row_that_is_only_an_identifier_never_becomes_a_requirement() -> None:
    units = [_u(0, "gen_1\tThe set shall ship with a remote."), _u(1, " | vts_gen_1", "table_row"), _u(2, "Status: R2 ready", "table_row")]

    def row(key: str, unit: int) -> dict:
        return {"key": key, "unit": unit, "start": None, "code": None, "end_unit": unit, "end": None, "parent": None}

    answer = {"sections": [], "left_out": [], "requirements": [row("a", 0), row("b", 1), row("c", 2)],
              "attachments": [{"unit": 2, "start": None, "end": None, "kind": "note", "owner": "b"}]}

    out, rows = E.drop_identifier_only_requirements(answer, {u.id: u for u in units})

    assert rows == [1] and [r["key"] for r in out["requirements"]] == ["a", "c"] and out["attachments"] == []


def test_a_comma_copied_before_the_last_words_does_not_reject_them() -> None:
    text = "men_1\tThe menu shall open within 300 ms of the button being pressed."
    assert E.find_end(text, ", the button being pressed.") == len(text)
    assert E.find_end(text, ", the button being released.") == -1


def test_an_identifier_on_its_own_line_keeps_the_sentence_attached_as_its_statement() -> None:
    units = {0: _u(0, "SRS-12"), 1: _u(1, "The pump shall stop within 2 s.")}
    answer = {"sections": [], "requirements": [{"key": "a", "unit": 0, "end_unit": 0, "start": None, "end": None}],
              "attachments": [{"unit": 1, "start": None, "end": None, "kind": "statement", "owner": "a"}]}

    out, dropped = E.drop_identifier_only_requirements(answer, units)

    assert dropped == [] and out == answer


def test_a_bare_label_is_not_a_requirement() -> None:
    units = {0: _u(0, "Satisfies:")}
    answer = {"sections": [], "attachments": [], "requirements": [{"key": "a", "unit": 0, "end_unit": 0, "start": None, "end": None}]}
    assert E.drop_identifier_only_requirements(answer, units)[1] == [0]
