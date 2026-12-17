"""Step 3 of the KB-conditions plan: each category is graded by the conditions the knowledge base states for it (owner decision 2026-12-15).

No weights of any kind: a category's grade is conditions met / conditions judged, shown per category, and the overall is the plain
average. Every condition is a question the model answers (owner rule, 2026-12-16); a "yes" must quote the item (or its parents or
children); any unmet condition names its category as failed."""

from __future__ import annotations

import json

import httpx

from app.kb.condition_model import Condition, ConditionQuote
from app.kb.profile import Category, KbProfile, category_check_sets
from app.leveling.checks.grading import CategoryCheckSet, grade_item, plan_item
from app.leveling.checks.model import CheckSpec
from app.leveling.score_levels import COMPLETENESS
from app.prompts import load_prompt
from app.prompts.assembly import block_text

READS_ONE_WAY = CheckSpec(question="Can it be read only one way?")
SOURCE = CheckSpec(question="Does it refer to its source?")
TEXT = "The PSU shall deliver 28 V within 2 s."


def _answer(plan, key: str, answer: str, quote: str = "") -> dict:
    return {plan.asked[key]: {"answer": answer, "quote": quote}}


def test_a_failed_check_names_its_category_whatever_the_rest() -> None:
    sets = [CategoryCheckSet("Traceable", (SOURCE,)), CategoryCheckSet("Clear", (READS_ONE_WAY,))]
    plan = plan_item(sets)
    grade = grade_item(sets, plan, {**_answer(plan, "0.0", "no"), **_answer(plan, "1.0", "yes", "deliver 28 V")}, TEXT)
    assert grade.category_scores == {"Traceable": 0, "Clear": 100}
    assert grade.failed_categories == ["Traceable"]


def test_failed_categories_follow_the_rubric_order() -> None:
    sets = [
        CategoryCheckSet("Clear", (READS_ONE_WAY,)),
        CategoryCheckSet("Traceable", (SOURCE,)),
        CategoryCheckSet("Identified", (CheckSpec(question="Does it carry an identifier?"),)),
    ]
    plan = plan_item(sets)
    answers = {qid: {"answer": "no", "quote": ""} for qid in plan.questions}
    grade = grade_item(sets, plan, answers, TEXT)
    assert grade.failed_categories == ["Clear", "Traceable", "Identified"]


def test_a_yes_without_a_verbatim_quote_is_uncertain() -> None:
    sets = [CategoryCheckSet("Clear", (READS_ONE_WAY,)), CategoryCheckSet("Other", (CheckSpec(question="Q?"),))]
    plan = plan_item(sets)
    grade = grade_item(
        sets, plan, {**_answer(plan, "0.0", "yes", "words it does not contain"), **_answer(plan, "1.0", "yes")}, TEXT
    )
    assert [c.verdict for c in grade.checks] == ["uncertain", "uncertain"]
    assert grade.category_scores == {}
    assert grade.category_status == {"Clear": "insufficient_evidence", "Other": "insufficient_evidence"}


def test_a_no_keeps_its_verdict_without_a_quote() -> None:
    sets = [CategoryCheckSet("Clear", (READS_ONE_WAY,))]
    plan = plan_item(sets)
    grade = grade_item(sets, plan, _answer(plan, "0.0", "no", "not in it"), TEXT)
    assert grade.checks[0].verdict == "fail" and grade.checks[0].evidence == ""
    assert grade.failed_categories == ["Clear"]


def test_not_applicable_checks_are_outside_the_category_result_and_an_all_not_applicable_category_says_so() -> None:
    sets = [
        CategoryCheckSet("Traceable", (SOURCE, CheckSpec(question="Is it tested by a Test Case?"))),
        CategoryCheckSet("Verified", (CheckSpec(question="Is it tested by a Test Case?"),)),
    ]
    plan = plan_item(sets)
    answers = {**_answer(plan, "0.0", "yes", "28 V"), **_answer(plan, "0.1", "not_applicable")}
    grade = grade_item(sets, plan, answers, TEXT)
    assert grade.category_scores == {"Traceable": 100}
    assert grade.category_status == {"Verified": "not_applicable"}
    assert grade.failed_categories == []


def test_a_category_grade_is_conditions_met_over_conditions_judged_and_each_row_names_its_condition() -> None:
    conditions = (
        Condition(id="c1", text="It refers to its source.", quotes=[ConditionQuote(quote="It refers to its source.", source="Traceability.pptx")]),
        Condition(
            id="c2",
            text="It has an identifier.",
            quotes=[
                ConditionQuote(quote="It has an identifier.", source="Traceability.pptx"),
                ConditionQuote(quote="Every requirement has an identifier.", source="Style guide.docx"),
            ],
        ),
        Condition(id="c3", text="It is tested by a Test Case.", quotes=[ConditionQuote(quote="It is tested.", source="Testing.pptx")]),
    )
    checks = tuple(CheckSpec(question=c.text, condition_id=c.id) for c in conditions)
    sets = [CategoryCheckSet("Traceable", checks, conditions)]
    text = f"{TEXT} Derived from SYS-12"
    plan = plan_item(sets)
    answers = {**_answer(plan, "0.0", "yes", "Derived from SYS-12"), **_answer(plan, "0.1", "no"), **_answer(plan, "0.2", "uncertain")}

    grade = grade_item(sets, plan, answers, text)

    # c1 met, c2 not met, c3 could not be told: 1 of 2 judged.
    assert grade.category_scores == {"Traceable": 50}
    rows = [c.as_dict() for c in grade.checks]
    assert [(r["conditionId"], r["verdict"]) for r in rows] == [("c1", "pass"), ("c2", "fail"), ("c3", "uncertain")]
    assert rows[1]["condition"] == "It has an identifier."
    assert rows[1]["source"] == "Traceability.pptx, Style guide.docx"
    assert "weight" not in rows[0] and "codeId" not in rows[0]


def test_the_check_sets_carry_the_conditions_and_no_weight() -> None:
    condition = Condition(id="c1", text="It refers to its source.", quotes=[ConditionQuote(quote="It refers to its source.", source="T.pptx")])
    profile = KbProfile(
        version="v", built_with="m", categories=[Category(name="Traceable", sources=["T.pptx"], conditions=[condition], weight=30)]
    )
    (only,) = category_check_sets(profile)
    assert only.conditions == (condition,)
    assert not hasattr(only, "weight")


def test_the_judge_prompt_says_every_part_of_a_question_must_hold_and_a_yes_quotes_the_text() -> None:
    prompt = load_prompt("judge_requirement_checks").casefold()
    assert "every part" in prompt
    assert "a \"yes\" must quote" in prompt


# -- the overall grade: the plain average of the graded category percentages ----------------------------------------------------------


def test_the_overall_grade_is_the_plain_average_of_the_graded_categories() -> None:
    from app.leveling.score_levels import overall_of_graded_categories

    scores = {"Traceable": 67, "Clear": 100, "Testable": 100, "Unambiguous": 100, "Feasible": 100}
    assert overall_of_graded_categories(scores) == 93  # each category counts the same: 467 / 5


def test_the_overall_grade_leaves_out_categories_without_a_percentage_and_is_none_when_nothing_is_graded() -> None:
    from app.leveling.score_levels import overall_of_graded_categories

    # Not-applicable and not-judged categories carry a status, never a percentage: they are not in the map.
    assert overall_of_graded_categories({"Traceable": 50, COMPLETENESS: 100}) == 50
    assert overall_of_graded_categories({}) is None
    assert overall_of_graded_categories({COMPLETENESS: 100}) is None  # completeness alone grades no category


def test_the_overall_grade_is_still_gated_by_completeness_as_before() -> None:
    from app.leveling.score_levels import overall_of_graded_categories

    assert overall_of_graded_categories({"Traceable": 100, "Clear": 50, COMPLETENESS: 50}) == 38  # 75 x 50 / 100, rounded


def test_a_check_graded_item_gets_the_average_and_status_categories_stay_out_of_it() -> None:
    from tests.test_check_grading import SETS, TEXT, _client

    def handler(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        payload = json.loads(block_text(messages[1]["content"]))
        if 'yes/no "questions"' in messages[0]["content"]:
            answers = {k: {"answers": [{"id": q, "answer": "yes", "quote": "report faults"} for q in v["questions"]]} for k, v in payload.items()}
            return httpx.Response(200, json={"content": json.dumps(answers)})
        return httpx.Response(200, json={"content": json.dumps({k: {"levels": [4], "findings": []} for k in payload})})

    client = _client(handler)
    client.category_checks = SETS[:2]
    entry = client.score_requirements_for_document({"n0": TEXT}, category_checklist=["Traceable", "Unambiguous"])["n0"]
    graded = {k: v for k, v in entry["categoryScores"].items() if k != COMPLETENESS}
    assert entry["score"] == round(sum(graded.values()) / len(graded))
    assert not set(entry.get("categoryStatus") or {}) & set(graded)


# -- the API answers: the overall average, per-category grades and the failed categories ------------------------------------------------


def _checked(scores: dict[str, int], failed: list[str]):
    from app.leveling.score_levels import overall_of_graded_categories
    from app.leveling.scoring import ScoredText

    rows = [{"category": name, "verdict": "fail" if name in failed else "pass"} for name in scores]
    return ScoredText((overall_of_graded_categories(scores), [], scores, None, None), rows, None, failed)


def test_a_comparison_of_check_graded_texts_compares_each_category_and_the_overall_average(monkeypatch) -> None:
    from tests.test_rewrite_compare import BODY, _patch, client

    _patch(monkeypatch, lambda request: None)
    monkeypatch.setattr(
        "app.main.score_texts_together",
        lambda *a, **k: {"before": _checked({"Traceable": 50, "Clear": 100}, ["Traceable"]), "after": _checked({"Traceable": 100, "Clear": 100}, [])},
    )
    answer = client.post("/rewrite/compare", json=BODY).json()

    assert answer["before"]["score"] == 75 and answer["after"]["score"] == 100
    assert answer["delta"] == 25  # after - before
    assert answer["categoryDeltas"] == {"Traceable": 50, "Clear": 0}
    assert answer["before"]["failedCategories"] == ["Traceable"] and answer["after"]["failedCategories"] == []
    assert answer["before"]["checks"][0] == {"category": "Traceable", "verdict": "fail"}


def test_a_rescore_of_a_check_graded_item_answers_its_failed_categories_and_its_average(monkeypatch) -> None:
    from tests.test_rewrite_compare import _patch, client

    _patch(monkeypatch, lambda request: None)
    monkeypatch.setattr("app.main.score_single_requirement_text", lambda *a, **k: _checked({"Traceable": 50}, ["Traceable"]))
    answer = client.post("/score-item", json={"description": "The PSU shall deliver 28 V.", "user_id": "u1"}).json()

    assert answer["quality_score"] == 50
    assert answer["quality_failed_categories"] == ["Traceable"]
    assert answer["quality_category_weights"] is None


# -- the rubric view: each category's conditions with their documents; no weights -------------------------------------------------------


def test_the_rubric_view_lists_each_condition_with_its_documents_the_check_testing_it_and_no_weight() -> None:
    from app.kb.rubric import rubric_view
    from app.leveling.checks.model import MAX_CHECKS, checks_for_conditions

    many = [
        Condition(id=f"c{i}", text=f"Condition {i} holds.", quotes=[ConditionQuote(quote=f"Condition {i} holds.", source="Guide.pptx")])
        for i in range(MAX_CHECKS + 1)
    ]
    category = Category(name="Traceable", sources=["Guide.pptx"], conditions=many, weight=30)
    category = category.model_copy(update={"checks": checks_for_conditions([], many)})
    profile = KbProfile(version="v", built_with="m", categories=[category])

    (shown,) = rubric_view(profile, profile, None)["categories"]

    assert shown["conditions"][0] == {
        "id": "c0",
        "text": "Condition 0 holds.",
        "origin": "condition",
        "quotes": [{"quote": "Condition 0 holds.", "source": "Guide.pptx"}],
        "checked": True,
    }
    assert shown["conditions"][-1]["checked"] is False  # past the limit: listed, not graded
    assert shown["checks"][0]["conditionId"] == "c0"
    assert not {"weight", "weightPinned", "baseWeight"} & set(shown)
